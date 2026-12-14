// Per-message records of a load test: one row per submit (with the message_id from submit_sm_resp) and one row
// per DLR received, gzipped CSV in <dir>/<run>-<worker>-submits.csv.gz and …-dlrs.csv.gz. Writing happens in a
// worker thread (record-writer.js); the engine only joins lines and posts them every 250 ms.
// After the test, summarize() reads them back and writes the duplicate-DLR and missing-DLR lists.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const readline = require('readline');
const { Worker } = require('worker_threads');

const SUBMIT_COLS = ['sent_utc', 'system_id', 'session', 'dest_addr', 'message_id', 'resp_utc', 'status', 'sequence', 'client_ref', 'msg_ref', 'part_seq', 'part_total', 'data_coding'];
const DLR_COLS = ['received_utc', 'system_id', 'session', 'receipted_message_id', 'text_id', 'message_state', 'stat', 'err', 'submit_date', 'done_date', 'source_addr', 'dest_addr', 'sequence'];
const DUP_COLS = ['receipted_message_id', 'count', 'arrivals_utc', 'stats', 'done_dates', 'sessions', 'system_id', 'submit_sent_utc', 'submit_dest_addr', 'submit_session', 'status_changed', 'done_date_changed'];
const MISSING_COLS = ['message_id', 'sent_utc', 'system_id', 'session', 'dest_addr'];
const UNMATCHED_COLS = ['receipted_message_id', 'received_utc', 'stat', 'session', 'system_id'];
// One row per failed submit: rejected (ESME_R…), timeout, session_closed, or late_resp (answered after the timeout)
const FAIL_COLS = ['sent_utc', 'system_id', 'session', 'bind', 'sequence', 'client_ref', 'dest_addr', 'result', 'command_status', 'retried', 'resp_utc', 'resp_ms', 'message_id', 'attempts', 'first_sent_utc'];
const HEADERS = { submits: SUBMIT_COLS, dlrs: DLR_COLS, duplicates: DUP_COLS, missing: MISSING_COLS, unmatched: UNMATCHED_COLS, failures: FAIL_COLS };

const csv = v => { if (typeof v === 'number') return String(v); v = v == null ? '' : String(v); return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
const iso = ms => new Date(ms).toISOString();

class Recorder {
  // dir: folder; run: test id; part: worker number (1 for a single engine)
  constructor(dir, run, part) {
    fs.mkdirSync(dir, { recursive: true });
    this.files = { submits: path.join(dir, `${run}-w${part}-submits.csv.gz`), dlrs: path.join(dir, `${run}-w${part}-dlrs.csv.gz`), failures: path.join(dir, `${run}-w${part}-failures.csv.gz`) };
    this.buf = { submits: [], dlrs: [], failures: [] }; this.rows = { submits: 0, dlrs: 0, failures: 0 };
    this.w = new Worker(path.join(__dirname, 'record-writer.js'));
    this.w.unref();
    this.timer = setInterval(() => this.flush(), 250);
  }
  submit(a) { this.buf.submits.push(a.map(csv).join(',') + '\n'); this.rows.submits++; }
  dlr(a) { this.buf.dlrs.push(a.map(csv).join(',') + '\n'); this.rows.dlrs++; }
  fail(a) { this.buf.failures.push(a.map(csv).join(',') + '\n'); this.rows.failures++; }
  flush() {
    for (const k of ['submits', 'dlrs', 'failures']) if (this.buf[k].length) { this.w.postMessage({ t: 'w', file: this.files[k], s: this.buf[k].join('') }); this.buf[k] = []; }
  }
  // Everything written and the files closed
  close() {
    clearInterval(this.timer); this.flush();
    return new Promise(res => {
      const timer = setTimeout(res, 60000);
      this.w.once('message', () => { clearTimeout(timer); this.w.terminate(); res(); });
      this.w.postMessage({ t: 'close' });
    });
  }
}

// Lines of all of a run's files of one kind (submits / dlrs), parsed as arrays
async function* rows(dir, run, kind) {
  const files = fs.readdirSync(dir).filter(f => f.startsWith(run + '-') && f.endsWith(`-${kind}.csv.gz`)).sort();
  for (const f of files) {
    const rl = readline.createInterface({ input: fs.createReadStream(path.join(dir, f)).pipe(zlib.createGunzip()), crlfDelay: Infinity });
    for await (const line of rl) if (line) yield parseCsv(line);
  }
}
function parseCsv(line) {
  if (!line.includes('"')) return line.split(',');
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur); return out;
}

// Ids in DLRs may differ in letter case or be decimal for a hex id: try those forms
function findId(map, id) {
  if (map.has(id)) return id;
  for (const a of [id.toUpperCase(), id.toLowerCase()]) if (map.has(a)) return a;
  if (/^\d+$/.test(id)) { try { const h = BigInt(id).toString(16); for (const a of [h, h.toUpperCase()]) if (map.has(a)) return a; } catch {} }
  return null;
}

// Read a run's records back: duplicates (same receipted_message_id more than once), submits that never got a DLR,
// DLRs that match no submit. Writes <run>-duplicates / -missing / -unmatched .csv.gz and returns the counts.
//
// A long run has tens of millions of messages: far more than fit in memory (and a Map holds at most ~16.7M keys).
// So the rows are first spread over bucket files on disk by message id, and each bucket is checked on its own; a
// bucket holds about BUCKET_ROWS messages. Small runs use one bucket and no temporary files.
const BUCKET_ROWS = 1000000;

// The key a message id is filed under. DLRs may carry the id in another letter case, or in decimal for a hex id:
// which of those a gateway does is decided once per run from a sample (decToHex), so both sides land in the same bucket.
const keyOf = (id, decToHex) => {
  if (decToHex && /^\d+$/.test(id)) { try { return BigInt(id).toString(16); } catch {} }
  return id.toLowerCase();
};
const bucketOf = (key, n) => { let h = 2166136261; for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619); return (h >>> 0) % n; };

async function summarize(dir, run, { dlr = true, rows: expect, bucketRows = BUCKET_ROWS } = {}) {
  const S = col => SUBMIT_COLS.indexOf(col), D = col => DLR_COLS.indexOf(col);
  const est = Math.max(expect && expect.submits || 0, expect && expect.dlrs || 0);
  const nb = Math.min(512, Math.max(1, Math.ceil(est / bucketRows)));

  // Does this gateway send decimal ids in DLRs for hex message_ids? Look at the first rows of the run
  let decToHex = false;
  {
    const sample = new Set(); let n = 0;
    for await (const r of rows(dir, run, 'submits')) { if (r[S('message_id')]) sample.add(r[S('message_id')].toLowerCase()); if (++n >= 200000) break; }
    let direct = 0, hex = 0; n = 0;
    for await (const r of rows(dir, run, 'dlrs')) {
      const raw = r[D('receipted_message_id')] || r[D('text_id')]; if (!raw) continue;
      if (sample.has(raw.toLowerCase())) direct++;
      else if (/^\d+$/.test(raw)) { try { if (sample.has(BigInt(raw).toString(16))) hex++; } catch {} }
      if (++n >= 200000) break;
    }
    decToHex = hex > direct;
  }

  // Spread the rows over the buckets (only when there is more than one)
  let submits = 0, accepted = 0, dlrs = 0;
  const tmp = path.join(dir, `${run}-tmp`);
  const files = [];
  const wr = async (b, line) => { const w = files[b]; if (!w.write(line)) await new Promise(r => w.once('drain', r)); };
  if (nb > 1) {
    fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp, { recursive: true });
    for (let b = 0; b < nb; b++) files.push(fs.createWriteStream(path.join(tmp, `b${b}`), { highWaterMark: 1 << 16 }));
    for await (const r of rows(dir, run, 'submits')) {
      submits++;
      if (r[S('status')] !== '0x00000000' || !r[S('message_id')]) continue;
      accepted++;
      const id = r[S('message_id')];
      await wr(bucketOf(keyOf(id, false), nb), ['S', id, r[S('sent_utc')], r[S('system_id')], r[S('session')], r[S('dest_addr')], r[S('client_ref')] || '', r[S('part_total')] || ''].map(tsv).join('\t') + '\n');
    }
    for await (const r of rows(dir, run, 'dlrs')) {
      dlrs++;
      const raw = r[D('receipted_message_id')] || r[D('text_id')]; if (!raw) continue;
      await wr(bucketOf(keyOf(raw, decToHex), nb), ['D', raw, r[D('received_utc')], r[D('stat')] || r[D('message_state')], r[D('done_date')] || '', r[D('session')], r[D('system_id')]].map(tsv).join('\t') + '\n');
    }
    await Promise.all(files.map(w => new Promise(r => w.end(r))));
  }

  const out = name => { const file = path.join(dir, `${run}-${name}.csv.gz`), g = zlib.createGzip(), w = fs.createWriteStream(file); g.pipe(w); return { g, done: () => { g.end(); return new Promise(r => w.on('close', r)); } }; };
  const U = out('unmatched'), DG = out('duplicates'), MG = out('missing');
  const put = async (o, line) => { if (!o.g.write(line)) await new Promise(r => o.g.once('drain', r)); };
  let unmatchedN = 0, uniqueDlrs = 0, dupIds = 0, extra = 0, statusChanged = 0, doneChanged = 0, missing = 0;
  const examples = [], changed = [], perMsg = new Map();

  // One bucket: its submits, then its DLRs
  const check = async (subRows, dlrRows) => {
    const subs = new Map();
    for await (const f of subRows) subs.set(f[0], [f[1], f[2], f[3], f[4], f[5], f[6]]);
    const seen = new Map();
    for await (const f of dlrRows) {
      const raw = f[0];
      const id = findId(subs, raw) || raw;
      let e = seen.get(id);
      if (!e) seen.set(id, e = { n: 0, at: [], stat: [], done: [], sess: [], sid: f[5] });
      e.n++; e.at.push(f[1]); e.stat.push(f[2]); e.done.push(f[3]); e.sess.push(f[4]);
      if (e.n === 1 && !subs.has(id)) { unmatchedN++; await put(U, [id, f[1], f[2], f[4], f[5]].map(csv).join(',') + '\n'); }
    }
    uniqueDlrs += seen.size;
    // A later DLR for the same message with another stat, or another done date, than the first one
    for (const [id, e] of seen) {
      if (e.n < 2) continue;
      dupIds++; extra += e.n - 1;
      const sc = e.stat.some(x => x !== e.stat[0]), dc = e.done.some(x => x !== e.done[0]);
      if (sc) statusChanged++; if (dc) doneChanged++;
      const s = subs.get(id) || [];
      await put(DG, [id, e.n, e.at.join(' | '), e.stat.join(' | '), e.done.join(' | '), e.sess.join(' | '), e.sid, s[0], s[3], s[2], sc ? 1 : 0, dc ? 1 : 0].map(csv).join(',') + '\n');
      const x = { id, n: e.n, at: e.at, stat: e.stat, done: e.done, sess: e.sess, sent: s[0] || null, dst: s[3] || null, statusChanged: sc, doneChanged: dc };
      if (examples.length < 20) examples.push(x); else if ((sc || dc) && changed.length < 10) changed.push(x);
    }
    // Long messages: accepted parts and parts with a DLR, per message (its parts may sit in other buckets)
    for (const [id, s] of subs) {
      if (!(Number(s[5]) > 1) || !s[4]) continue;
      let m = perMsg.get(s[4]); if (!m) perMsg.set(s[4], m = [Number(s[5]), 0, 0]);
      m[1]++; if (seen.has(id)) m[2]++;
    }
    if (dlr) for (const [id, s] of subs) if (!seen.has(id)) { missing++; await put(MG, [id, s[0], s[1], s[2], s[3]].map(csv).join(',') + '\n'); }
  };

  if (nb === 1) {
    // Everything fits: read the CSVs directly
    const subRows = (async function* () {
      for await (const r of rows(dir, run, 'submits')) {
        submits++;
        if (r[S('status')] !== '0x00000000' || !r[S('message_id')]) continue;
        accepted++;
        yield [r[S('message_id')], r[S('sent_utc')], r[S('system_id')], r[S('session')], r[S('dest_addr')], r[S('client_ref')] || '', r[S('part_total')] || ''];
      }
    })();
    const dlrRows = (async function* () {
      for await (const r of rows(dir, run, 'dlrs')) {
        dlrs++;
        const raw = r[D('receipted_message_id')] || r[D('text_id')]; if (!raw) continue;
        yield [raw, r[D('received_utc')], r[D('stat')] || r[D('message_state')], r[D('done_date')] || '', r[D('session')], r[D('system_id')]];
      }
    })();
    await check(subRows, dlrRows);
  } else {
    try {
      for (let b = 0; b < nb; b++) {
        const lines = () => readline.createInterface({ input: fs.createReadStream(path.join(tmp, `b${b}`)), crlfDelay: Infinity });
        const pick = tag => (async function* () { for await (const l of lines()) if (l[0] === tag) yield l.slice(2).split('\t').map(unTsv); })();
        await check(pick('S'), pick('D'));
        fs.rmSync(path.join(tmp, `b${b}`), { force: true });
      }
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
  // Messages whose status or done date changed are the ones to look at first: keep some among the examples
  if (changed.length) examples.splice(Math.max(0, examples.length - changed.length), changed.length, ...changed);
  await Promise.all([U.done(), DG.done(), MG.done()]);
  // DLRs per long message: how many of its parts got one; complete, some missing, or none
  let multipart = null;
  if (perMsg.size) {
    multipart = { messages: perMsg.size, parts: 0, partsAccepted: 0, partsWithDlr: 0, allPartsDlr: 0, someMissing: 0, noDlr: 0, dlrsPerMessage: {} };
    for (const [, [total, acc, withDlr]] of perMsg) {
      multipart.parts += total; multipart.partsAccepted += acc; multipart.partsWithDlr += withDlr;
      multipart.dlrsPerMessage[withDlr] = (multipart.dlrsPerMessage[withDlr] || 0) + 1;
      if (withDlr >= total) multipart.allPartsDlr++; else if (withDlr) multipart.someMissing++; else multipart.noDlr++;
    }
  }
  return { run, submits, accepted, dlrs, multipart, uniqueDlrs, duplicateIds: dupIds, extraDlrs: extra, statusChanged, doneChanged, missing, unmatched: unmatchedN, examples, buckets: nb };
}
// Bucket files are tab-separated; tabs and newlines inside values are escaped
const tsv = v => String(v == null ? '' : v).replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\n/g, '\\n');
const unTsv = v => v.indexOf('\\') < 0 ? v : v.replace(/\\(.)/g, (_, c) => c === 't' ? '\t' : c === 'n' ? '\n' : c);

// File list of a run for downloads: kind → files (submits/dlrs may be one per worker thread)
function runFiles(dir, run, kind) {
  if (!/^[\w.-]+$/.test(String(run)) || !HEADERS[kind]) return [];
  try { return fs.readdirSync(dir).filter(f => f.startsWith(run + '-') && f.endsWith(`-${kind}.csv.gz`)).sort().map(f => path.join(dir, f)); } catch { return []; }
}
function removeRun(dir, run) {
  if (!/^[\w.-]+$/.test(String(run))) return;
  try { for (const f of fs.readdirSync(dir)) if (f.startsWith(run + '-')) fs.unlinkSync(path.join(dir, f)); } catch {}
}
// Stream a run's files of one kind as one plain CSV (header + rows)
async function pipeCsv(dir, run, kind, out) {
  out.write(HEADERS[kind].join(',') + '\n');
  for (const f of runFiles(dir, run, kind)) {
    await new Promise((res, rej) => { const g = zlib.createGunzip(); fs.createReadStream(f).on('error', rej).pipe(g).on('error', rej); g.on('end', res); g.pipe(out, { end: false }); });
  }
  out.end();
}

module.exports = { Recorder, summarize, runFiles, removeRun, pipeCsv, iso, HEADERS };
