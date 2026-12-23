// Load test engine: N parallel binds, windowing, token-bucket rate control,
// back-off on throttling, latency histograms. Runs in its own process (load-worker.js).
//
// User-facing messages are English templates ({key, p}) so the UI can translate them.
const EventEmitter = require('events');
const { monitorEventLoopDelay, performance } = require('perf_hooks');
const smpp = require('smpp');
const { PDU } = require('smpp/lib/pdu');
const defs = require('smpp/lib/defs');
const { analyze } = require('./smpp-core');

const STATUS_NAME = {}; for (const [k, v] of Object.entries(defs.errors)) STATUS_NAME[v] = k;
const sname = s => STATUS_NAME[s] || '0x' + s.toString(16).padStart(8, '0');
const THROTTLE = new Set([0x58, 0x14]); // ESME_RTHROTTLED, ESME_RMSGQFUL

// Split text into submit_sm parts. GSM-7 counts septets (an extension character is 2), UCS-2 counts 2 bytes per
// UTF-16 unit (a surrogate pair is 4 and never split). tail (the end-to-end marker) is one unit that is never split.
// One part: GSM-7 160, UCS-2 70, Latin-1 140. Parts: GSM-7 153 / UCS-2 67 with an 8-bit reference or SAR, 152 / 66 with 16-bit.
function splitParts(body, tail, enc, mode) {
  const encode = require('./smpp-core').__encodeText;
  const len = x => encode(x, enc).length;
  const all = body + tail;
  if (mode === 'payload' || len(all) <= (enc === 'gsm7' ? 160 : 140)) return [all];
  const max = mode === 'udh16' ? (enc === 'gsm7' ? 152 : 132) : (enc === 'gsm7' ? 153 : 134);
  const units = Array.from(body); if (tail) units.push(tail);
  const parts = []; let cur = '', curLen = 0;
  for (const u of units) {
    const l = len(u);
    if (curLen + l > max && cur) { parts.push(cur); cur = ''; curLen = 0; }
    cur += u; curLen += l;
  }
  if (cur) parts.push(cur);
  return parts;
}

// Min-heap on .due (throttled submits waiting for their retry)
class DueHeap {
  constructor() { this.a = []; }
  get size() { return this.a.length; }
  top() { return this.a[0]; }
  push(x) { const a = this.a; a.push(x); let i = a.length - 1; while (i) { const p = (i - 1) >> 1; if (a[p].due <= a[i].due) break; [a[p], a[i]] = [a[i], a[p]]; i = p; } }
  pop() {
    const a = this.a; if (!a.length) return undefined;
    const top = a[0], last = a.pop();
    if (a.length) { a[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < a.length && a[l].due < a[m].due) m = l; if (r < a.length && a[r].due < a[m].due) m = r; if (m === i) break; [a[m], a[i]] = [a[i], a[m]]; i = m; } }
    return top;
  }
}
const now = () => performance.now();
// Wall clock with sub-ms resolution, the same in every thread (DLR matching across worker threads)
const epoch = t => performance.timeOrigin + t;
const fill = (s, p) => p ? s.replace(/\{(\w+)\}/g, (m, k) => p[k] !== undefined ? p[k] : m) : s;
const msg = (key, p) => ({ key, p, text: fill(key, p) });
const err = (key, p) => Object.assign(new Error(fill(key, p)), { key, p });

const { Hist } = require('./hist');
const { Recorder } = require('./records');
// UTC time with ms, as in toISOString(), without a Date object per call (per-message records at high rates)
let isoSec = -1, isoPre = '';
const iso = ms => {
  const t = Math.floor(ms), sec = Math.floor(t / 1000);
  if (sec !== isoSec) { isoSec = sec; isoPre = new Date(sec * 1000).toISOString().slice(0, 20); }
  const r = t - sec * 1000; return isoPre + (r < 10 ? '00' : r < 100 ? '0' : '') + r + 'Z';
};
const hex8 = n => '0x' + (n >>> 0).toString(16).padStart(8, '0');

class LoadEngine extends EventEmitter {
  constructor() { super(); this.running = false; }

  async start(cfg, t) {
    if (this.running) throw err('A test is already running');
    this.running = true; this.stopping = false;
    this.cfg = cfg;
    this.t = {
      sessions: Math.max(1, Math.min(64, Number(t.sessions) || 4)),
      window: Math.max(1, Math.min(5000, Number(t.window) || 100)),
      tps: Math.max(1, Math.min(100000, Number(t.tps) || 1000)),
      total: Math.max(0, Number(t.total) || 0),
      duration: Math.max(0, Number(t.duration) || 0),
      ramp: Math.max(0, Number(t.ramp) || 0),
      respTimeout: Math.max(1, Number(t.respTimeout) || 10) * 1000,
      dlrWait: Math.max(0, Number(t.dlrWait ?? 10)) * 1000,
      // Also end the DLR wait once no DLR has come for this long (0 = off). With it, a DLR wait of 0 means no fixed limit.
      dlrIdle: Math.max(0, Number(t.dlrIdle) || 0) * 1000,
      retryThrottle: t.retryThrottle !== false,
      // After the test time, throttled messages are retried for this long at most (s); a platform that keeps
      // throttling would otherwise keep the test running for ever
      retryGrace: Math.max(0, Number(t.retryGrace ?? 15)),
      // Throttled submit: the same PDU again after 200, 400, 800 … ms (±20 %), up to retryMaxDelay; retryMaxAttempts 0 = no limit
      retryBase: Math.max(10, Number(t.retryBase) || 200), retryMaxDelay: Math.max(10, Number(t.retryMaxDelay) || 5000), retryMaxAttempts: Math.max(0, Number(t.retryMaxAttempts) || 0),
      dlr: !!t.dlr,
      // Test option: answer every Nth DLR with an error (e.g. 0x14 ESME_RMSGQFUL), like a gateway under pressure
      dlrRejectEvery: Math.max(0, Math.floor(Number(t.dlrRejectEvery) || 0)),
      // Answer DLRs late, to test the platform resending a DLR whose deliver_sm_resp did not come in time:
      // deliver_sm_resp after dlrRespDelay ms for dlrRespDelayPct % of DLRs (the first time a message_id comes; a resend is answered at once)
      dlrRespDelay: Math.max(0, Number(t.dlrRespDelay) || 0), dlrRespDelayPct: t.dlrRespDelayPct == null || t.dlrRespDelayPct === '' ? 100 : Math.max(0, Math.min(100, Number(t.dlrRespDelayPct) || 0)),
      dlrRejectStatus: Number(t.dlrRejectStatus ?? 0x14) >>> 0,
      e2e: !!t.e2e,
      // Per-session window allowed by the gateway account (0 = not given); used in the window advice
      gwWindow: Math.max(0, Math.floor(Number(t.gwWindow) || 0)),
      // Routing test: client number 1–9, written into the end-to-end marker so each vendor knows which client a message came from
      clientTag: Math.max(0, Math.min(9, Math.floor(Number(t.clientTag) || 0))),
      // Worker thread number 1–8 (several engines in one test, see load-cluster.js): keeps end-to-end markers unique
      shardTag: Math.max(0, Math.min(9, Math.floor(Number(t.shardTag) || 0))),
      // Run as one of several engines: DLRs matched by the coordinator, raw histograms in each row, wait for "go" after binding
      shard: !!t.shard, waitGo: !!t.waitGo,
      // Extra receiver binds that only take DLRs; the sending binds are then transmitters
      rxSessions: Math.max(0, Math.min(32, Math.floor(Number(t.rxSessions) || 0))),
      // Per-message records (records.js): folder, test id, worker number, and where this engine's session numbers start
      record: !!(t.record && t.recordDir && t.recordRun), recordDir: t.recordDir || '', recordRun: t.recordRun || '', recordPart: Math.max(1, Number(t.recordPart) || 1),
      // A session that is lost (TCP close, unbind from the platform, no enquire_link_resp) binds again with back-off
      // 1, 2, 4 … s up to reconnectMaxBackoff, with jitter; reconnectMaxAttempts 0 = no limit
      reconnect: t.reconnect !== false, reconnectMaxBackoff: Math.max(1, Number(t.reconnectMaxBackoff) || 30), reconnectMaxAttempts: Math.max(0, Number(t.reconnectMaxAttempts) || 0),
      enquireTimeout: Math.max(2, Number(t.enquireTimeout) || 10) * 1000,
      sessionBase: Math.max(0, Math.floor(Number(t.sessionBase) || 0)),
      criteria: t.criteria || {},
    };
    // Step test: from the start TPS to the target TPS, fixed duration per step
    const st = t.steps;
    if (st && Number(st.inc) > 0 && Number(st.dur) > 0) {
      const start = Math.max(1, Number(st.start) || Number(st.inc)), inc = Number(st.inc), max = this.t.tps, dur = Number(st.dur);
      this.t.steps = [];
      for (let v = start; v < max + inc * 0.001 && this.t.steps.length < 100; v += inc) this.t.steps.push(Math.min(v, max));
      if (this.t.steps.at(-1) < max) this.t.steps.push(max);
      this.t.stepDur = dur; this.t.duration = this.t.steps.length * dur; this.t.total = 0;
    } else this.t.steps = null;
    if (!this.t.total && !this.t.duration) this.t.duration = 60;
    this.events = []; this.flags = {};

    this._buildTemplates(t);
    this.rec = null; this.sid = String(cfg.systemId || '');
    // Failed submits are always written (when there is a folder); every submit and DLR only with per-message records on
    this.perMsg = this.t.record;
    if (this.t.recordDir && this.t.recordRun) {
      try { this.rec = new Recorder(this.t.recordDir, this.t.recordRun, this.t.recordPart); }
      catch (e) { this.emit('log', msg('Per-message records not written: {msg}', { msg: e.message })); }
    }
    this.sessions = []; this.rr = 0;
    this.G = { sent: 0, msgs: 0, ok: 0, err: 0, timeouts: 0, sessionClosed: 0, lateResp: 0, disconnects: 0, reconnects: 0, fails: {}, throttled: 0, retries: 0, dlr: 0, dlrOk: 0, dlrFail: 0, dlrUnmatched: 0, windowFullMs: 0, errs: {}, dlrStats: {}, okByDst: {} };
    this.unmatchedIds = [];
    this.S = this._emptySec();
    this.latAll = new Hist(); this.dlrAll = new Hist(); this.qAll = new Hist();
    this.batch = { sub: [], dlr: [] }; this.remoteDone = false;
    this.loop = monitorEventLoopDelay({ resolution: 10 }); this.loop.enable(); this.elu = performance.eventLoopUtilization();
    this.loopAll = { p99Max: 0, eluSum: 0, eluN: 0, eluMax: 0, busySecs: 0 };
    this.pendingDlr = new Map(); this.earlyDlr = new Map(); this.dlrSeenIds = this.t.dlrRespDelay ? new Map() : null;
    this.retryQ = new DueHeap(); this.rateFactor = 1;
    this.series = [];

    this.emit('phase', { phase: 'binding', ...msg('Binding {n} sessions…', { n: this.t.sessions }) });
    // Binds have a response deadline; if some fail, the test continues with the ones that bound
    this.binding = true; this.aborted = false; this.allSessions = [];
    this.rxList = [];
    const nAll = this.t.sessions + this.t.rxSessions;
    const res = await Promise.allSettled(Array.from({ length: nAll }, (_, i) =>
      new Promise(r => setTimeout(r, i * 100)).then(() => this.aborted ? Promise.reject(err('Stopped')) : this._openSession(i, i >= this.t.sessions))));
    if (this.rxList.length < this.t.rxSessions && this.t.rxSessions) this.emit('log', msg('{ok} of {n} DLR receiver sessions bound', { ok: this.rxList.length, n: this.t.rxSessions }));
    this.binding = false;
    if (this.aborted) return;
    const failedErr = res.filter(r => r.status === 'rejected').map(r => r.reason || {});
    const failed = failedErr.map(e => e.message);
    if (!this.sessions.length) {
      this._closeAll(); this.running = false; if (this.rec) { this.rec.close(); this.rec = null; }
      const e0 = failedErr[0];
      this.emit('phase', { phase: 'error', ...(e0 && e0.key ? msg(e0.key, e0.p) : e0 && e0.message ? { text: e0.message } : msg('No session could bind')) }); return;
    }
    // One of several engines: wait until every engine has bound, so they all start together
    // Routing test client (waitGo): likewise, every client binds before any of them sends
    if (this.t.shard || this.t.waitGo) {
      this.emit('ready', { bound: this.sessions.length, failed: failed.length, reason: failed[0] });
      await new Promise(r => { this._go = r; });
      if (this.aborted) return;
    }
    this.emit('phase', { phase: 'running', ...msg('Sending') });
    this.startedAt = Date.now();
    this.t0 = now(); this.curStep = -1;
    this._event('start', '{n} sessions bound, sending started', { n: this.sessions.length });
    if (this.t.gwWindow && this.t.window > this.t.gwWindow) this._event('window', "The window ({window}) is above the gateway account's window ({gw}): the gateway may hold back or reject what is above its limit.", { window: this.t.window, gw: this.t.gwWindow });
    if (failed.length) this._event('bindfail', '{failed}/{total} sessions could not bind; the test continued with {ok}.', { failed: failed.length, total: this.t.sessions, ok: this.sessions.length, reason: failed[0] }); this.lastTick = this.t0; this.allow = 0; this.secT = this.t0;
    // Steady-state TPS counts from the end of the ramp-up (no ramp-up: from the start)
    this.rampEnd = this.t.ramp && !this.t.steps ? null : { t: this.t0, sent: 0 }; this.winSecs = 0;
    this.tick = setInterval(() => this._pump(), 2);
    this.secTimer = setInterval(() => this._second(), 1000);
    if (this.t.shard) this.batchTimer = setInterval(() => this._sendBatch(), 50);
    this.loop.reset(); this.elu = performance.eventLoopUtilization();
  }
  go() { if (this._go) { const g = this._go; this._go = null; g(); } }
  // Coordinator: every DLR is in, the engine may finish once its responses are in too
  dlrDone() { this.remoteDone = true; }

  // Sharded run: submit_sm_resp message_ids and DLRs go to the coordinator, which matches them across engines
  _sendBatch() {
    const B = this.batch; if (!B.sub.length && !B.dlr.length) return;
    this.batch = { sub: [], dlr: [] }; this.emit('dlrBatch', B);
  }

  _buildTemplates(t) {
    const a = analyze(t.text || 'Load test', t.encoding || 'auto');
    if (a.error) throw err(a.error);
    // Recipients, optionally weighted: "9053XXXXXXXX:70, 9054XXXXXXXX:30" (no weight = 1)
    const parsed = String(t.dst || '').split(/[\s,;]+/).filter(Boolean).map(x => { const m = /^(.*?)(?::(\d+(?:\.\d+)?))?$/.exec(x); return { dst: m[1], w: m[2] == null ? 1 : Number(m[2]) }; }).filter(x => x.dst && x.w > 0);
    if (!parsed.length) throw err('Recipient is empty');
    const dsts = parsed.map(x => x.dst);
    this.dsts = dsts;
    // Smooth weighted round-robin over at most 1,000 slots, so a 70/30 mix is also 70/30 within any short stretch
    const W = parsed.map(x => Math.round(x.w * 100)), sumW = W.reduce((a, b) => a + b, 0);
    const gcd = (a, b) => b ? gcd(b, a % b) : a, slots = Math.max(1, Math.min(1000, sumW / W.reduce(gcd)));
    const cur = W.map(() => 0); this.order = [];
    for (let k = 0; k < slots; k++) { let b = 0; for (let i = 0; i < W.length; i++) { cur[i] += W[i]; if (cur[i] > cur[b]) b = i; } cur[b] -= sumW; this.order.push(b); }
    this.oIdx = 0;
    const enc = a.enc;
    const PDU = smpp.PDU;
    const encode = require('./smpp-core').__encodeText;
    // End-to-end measurement: #T<13-digit epoch ms><7-digit counter> is appended; the vendor side picks it up
    const ZERO = '#T' + '0'.repeat(20);
    const body = t.text || 'Load test';
    this.e2eCounter = 0;
    // Long text: one submit_sm per part with a UDH (8- or 16-bit reference) or SAR TLVs, or one submit_sm with
    // message_payload. The marker always stays whole, in the last part.
    const mode = { udh16: 'udh16', sar: 'sar', payload: 'payload' }[t.multipart] || 'udh';
    const P = splitParts(body, t.e2e ? ' ' + ZERO : '', enc, mode);
    this.partsPerMsg = P.length; this.multiMode = P.length > 1 || mode === 'payload' ? mode : null; this.dcs = a.dcs;
    this.mref = ((Number(this.t.shardTag) || 0) * 4099 + (Number(this.t.clientTag) || 0) * 257) & 0xffff;
    const UDH_SENT = 0xab, SAR_SENT = 0xabcd;
    this.templates = dsts.map(dst => {
      const parts = P.map((txt, k) => {
        const data = encode(txt, enc);
        const params = {
          source_addr_ton: Number(t.srcTon || 0), source_addr_npi: Number(t.srcNpi || 0), source_addr: t.src || '',
          dest_addr_ton: Number(t.dstTon || 1), dest_addr_npi: Number(t.dstNpi || 1), destination_addr: dst,
          registered_delivery: t.dlr ? 1 : 0, data_coding: a.dcs, esm_class: 0,
        };
        // SMPP 3.4 times as typed; empty = not sent
        if (String(t.schedule || '').trim()) params.schedule_delivery_time = String(t.schedule).trim();
        if (String(t.validity || '').trim()) params.validity_period = String(t.validity).trim();
        let udh = null;
        if (mode === 'payload') { params.short_message = Buffer.alloc(0); params.message_payload = data; }
        else if (P.length === 1) params.short_message = data;
        else if (mode === 'sar') { params.short_message = data; params.sar_msg_ref_num = SAR_SENT; params.sar_total_segments = P.length; params.sar_segment_seqnum = k + 1; }
        else {
          udh = mode === 'udh16' ? Buffer.from([6, 8, 4, UDH_SENT, UDH_SENT, P.length, k + 1]) : Buffer.from([5, 0, 3, UDH_SENT, P.length, k + 1]);
          params.short_message = Buffer.concat([udh, data]); params.esm_class = 0x40;
        }
        const pdu = new PDU('submit_sm', params); pdu.sequence_number = 1;
        const buf = pdu.toBuffer();
        // Where the reference number goes, per message
        let refAt = -1;
        if (udh) refAt = buf.indexOf(Buffer.concat([udh, data.subarray(0, 4)]), 16) + 3;
        else if (mode === 'sar' && P.length > 1) refAt = buf.indexOf(Buffer.from([0x02, 0x0c, 0x00, 0x02, 0xab, 0xcd]), 16) + 4;
        // Offsets of the X characters in the recipient, randomised per message (the same digits in every part)
        const xs = [];
        const dstAt = buf.indexOf(Buffer.from(dst + '\0', 'latin1'), 16);
        if (dstAt > 0) for (let i = 0; i < dst.length; i++) if (dst[i] === 'X' || dst[i] === 'x') xs.push(dstAt + i);
        let tagOff = -1;
        if (t.e2e && k === P.length - 1) {
          tagOff = buf.lastIndexOf(encode(ZERO, enc));
          if (tagOff > 0) tagOff += enc === 'ucs2' ? 4 : 2; // first digit after '#T'
        }
        return { buf, xs, tagOff, refAt, ucs2: enc === 'ucs2', dstAt, dstLen: dst.length };
      });
      return { parts, dstAt: parts[0].dstAt, dstLen: dst.length };
    });
  }

  _openSession(i, rx) {
    const st = { i, rx, inflight: 0, bound: false, sent: new Map(), out: [], outRecs: [], flushQ: false, wblocked: false, binds: 0, timedOut: new Map() };
    return this._connect(st, true);
  }

  // Connect and bind st (a new session, or one that was lost and binds again)
  _connect(st, first) {
    const cfg = this.cfg, i = st.i, rx = st.rx;
    return new Promise((resolve, reject) => {
      const s = smpp.connect({
        host: String(cfg.host).trim(), port: Number(cfg.port) || 2775, tls: !!cfg.tls,
        rejectUnauthorized: !!cfg.verifyCert, connectTimeout: (Number(cfg.connectTimeout) || 10) * 1000,
        auto_enquire_link_period: 0, // the engine sends its own and notices a missing enquire_link_resp
      });
      st.s = s; st.bound = false;
      this.allSessions.push(s);
      let settled = false;
      // Don't wait forever if the platform never answers the bind (typically when its bind limit is reached)
      const bindLimit = (Number(cfg.connectTimeout) || 10) * 1000 + 10000;
      const timer = setTimeout(() => { if (!settled) { settled = true; try { s.close(); } catch {} reject(err('Session {n}: no bind response within {s} s (the platform bind limit may be reached)', { n: i + 1, s: bindLimit / 1000 })); } }, bindLimit);
      s.on('error', e => {
        if (!settled) { settled = true; clearTimeout(timer); reject(err('Session {n}: {msg}', { n: i + 1, msg: e.message })); }
        else { st.lastErr = e.message; this.emit('log', msg('Session {n} error: {msg}', { n: i + 1, msg: e.message })); }
      });
      s.on('close', () => {
        if (st.s !== s) return;
        const was = st.bound; st.bound = false;
        if (was) this._lost(st, st.lostReason || (st.lastErr ? 'tcp_close (' + st.lastErr + ')' : 'tcp_close'));
      });
      s.on('enquire_link', p => s.send(p.response()));
      // The platform unbinds: answer, close, and (with reconnect on) bind again
      s.on('unbind', p => { if (st.s !== s) return; st.lostReason = 'unbind'; try { s.send(p.response()); } catch {} setTimeout(() => { try { s.close(); } catch {} }, 100); });
      // Before the fast reader takes over (right after the bind) a deliver_sm still comes from the library
      s.on('deliver_sm', p => { const m = p.short_message && p.short_message.message; this._onDeliver(st, { seq: p.sequence_number, esm: p.esm_class, src: p.source_addr, dst: p.destination_addr, rid: p.receipted_message_id || '', state: p.message_state, sm: Buffer.isBuffer(m) ? m : Buffer.from(String(m || ''), 'latin1') }); });
      s.on(cfg.tls ? 'secureConnect' : 'connect', () => {
        // With DLR receiver sessions: those bind as receivers, the sending ones as transmitters
        const fn = rx ? 'bind_receiver' : this.t.rxSessions ? 'bind_transmitter' : { trx: 'bind_transceiver', tx: 'bind_transmitter', rx: 'bind_transceiver' }[cfg.bindMode || 'trx'];
        s[fn]({
          system_id: cfg.systemId || '', password: cfg.password || '', system_type: cfg.systemType || '',
          interface_version: Number(cfg.interfaceVersion || 0x34), addr_ton: Number(cfg.addrTon || 0), addr_npi: Number(cfg.addrNpi || 0),
          address_range: cfg.addressRange || '',
        }, r => {
          if (settled) return; settled = true; clearTimeout(timer);
          if (this.aborted || (!first && (!this.running || this.stopping))) { s.close(); return reject(err('Stopped')); }
          if (r.command_status === 0) {
            st.bound = true; st.binds++; st.enq = null; st.lastEnq = now(); st.lostReason = null; st.lastErr = null;
            if (first) (rx ? this.rxList : this.sessions).push(st);
            // From here on PDUs are read by the engine's own decoder (stop the library's read loop first)
            s.paused = true; setImmediate(() => this._fastRead(st));
            resolve();
          }
          else { s.close(); reject(err('Session {n} bind rejected: {status}', { n: i + 1, status: sname(r.command_status) })); }
        });
      });
    });
  }

  // A bound session is gone. Submits still waiting for a response are counted as session_closed (not as timeouts:
  // the platform may or may not have read them). Messages not sent yet simply wait for a bound session, and the
  // DLRs still expected stay expected: they may come on another session or after the bind is back.
  _lost(st, reason) {
    if (!this.running || this.stopping) return;
    const n = this.t.sessionBase + st.i + 1, k = st.sent.size;
    for (const [seq, rec] of st.sent) {
      this._fail(st, seq, rec, 'session_closed');
      this.G.sessionClosed++; this.G.err++; this.S.err++; this.G.errs.SESSION_CLOSED = (this.G.errs.SESSION_CLOSED || 0) + 1;
    }
    st.sent.clear(); st.inflight = 0; st.out = []; st.outRecs.length = 0; st.wblocked = false; st.enq = null; st.timedOut.clear();
    this.G.disconnects++;
    this._event('session', 'Session {n} lost at {utc} ({reason}); {k} submits without a response counted as session_closed', { n, utc: new Date().toISOString(), reason, k });
    if (this.t.reconnect) this._reconnectLater(st);
  }

  // Bind again after 1, 2, 4 … s (up to reconnectMaxBackoff), ±20 % jitter
  _reconnectLater(st) {
    const n = this.t.sessionBase + st.i + 1;
    st.attempt = (st.attempt || 0) + 1; st.downSince = st.downSince || Date.now(); st.reconnecting = true;
    if (this.t.reconnectMaxAttempts && st.attempt > this.t.reconnectMaxAttempts) {
      st.reconnecting = false;
      this._event('reconnectGiveUp', 'Session {n}: no more reconnect attempts after {k} ({utc})', { n, k: st.attempt - 1, utc: new Date().toISOString() });
      return;
    }
    const cap = this.t.reconnectMaxBackoff * 1000;
    const delay = Math.min(cap, Math.min(cap, 1000 * 2 ** (st.attempt - 1)) * (0.8 + 0.4 * Math.random()));
    st.rtimer = setTimeout(async () => {
      st.rtimer = null;
      if (!this.running || this.stopping) return;
      try {
        await this._connect(st, false);
        this.G.reconnects++;
        this._event('reconnect', 'Session {n} bound again at {utc} after {k} attempt(s), {s} s without a bind', { n, utc: new Date().toISOString(), k: st.attempt, s: Math.round((Date.now() - st.downSince) / 100) / 10 });
        st.attempt = 0; st.downSince = 0; st.reconnecting = false;
      } catch (e) {
        if (!this.running || this.stopping) return;
        this.emit('log', msg('Session {n}: reconnect attempt {k} failed at {utc}: {msg}', { n, k: st.attempt, utc: new Date().toISOString(), msg: e.key ? msg(e.key, e.p).text : e.message }));
        this._reconnectLater(st);
      }
    }, delay);
  }

  // One row per failed submit (rejected, timeout, session_closed, or a response that came after the timeout)
  _fail(st, seq, rec, result, o = {}) {
    this.G.fails[result] = (this.G.fails[result] || 0) + 1;
    if (!this.rec) return;
    const n = this.t.sessionBase + st.i + 1, sent = rec.tw || rec.tq;
    const att = rec.att || 1;
    this.rec.fail([iso(epoch(sent)), this.sid, n, `${n}#${st.binds}`, seq, rec.ref || '', rec.dst || '', result, o.cs == null ? '' : hex8(o.cs), att > 1 ? 1 : '', o.resp ? iso(epoch(o.resp)) : '', o.resp ? Math.round(o.resp - sent) : '', o.messageId || '', att, iso(epoch(rec.first || sent))]);
  }
  // Timed-out submits are remembered for a while, so a response that still comes is recorded as late_resp
  _lateKeep(st, seq, rec) {
    st.timedOut.set(seq, rec);
    if (st.timedOut.size > 50000) st.timedOut.delete(st.timedOut.keys().next().value);
  }
  _lateResp(st, seq, cs, messageId) {
    const rec = st.timedOut.get(seq); if (!rec) return;
    st.timedOut.delete(seq);
    const t = now();
    this.G.lateResp++;
    this._fail(st, seq, rec, 'late_resp', { cs, resp: t, messageId });
    // Accepted after all: its DLR may still come, so it is expected like any other
    if (cs === 0 && messageId && this.t.dlr) {
      if (this.t.shard) this.batch.sub.push(messageId, epoch(rec.tw || rec.tq));
      else this.pendingDlr.set(messageId, rec.tw || rec.tq);
    }
  }

  // Fast PDU reader: submit_sm_resp, deliver_sm and enquire_link are decoded straight from the bytes (the library
  // builds a full PDU object per message and reads the socket once per PDU); anything else goes the library's way.
  _fastRead(st) {
    const sock = st.s.socket; if (!sock || st.s.closed) return;
    sock.removeAllListeners('readable');
    let buf = null;
    const onData = chunk => {
      buf = buf ? Buffer.concat([buf, chunk]) : chunk;
      let o = 0;
      while (buf.length - o >= 16) {
        const len = buf.readUInt32BE(o);
        if (len < 16 || len > 70000) { this.emit('log', msg('Session {n}: invalid PDU length {len}, closing', { n: st.i + 1, len })); sock.destroy(); return; }
        if (buf.length - o < len) break;
        try { this._pdu(st, buf, o, len); } catch (e) { this.emit('log', msg('Session {n} error: {msg}', { n: st.i + 1, msg: e.message })); }
        o += len;
      }
      buf = o >= buf.length ? null : buf.subarray(o);
    };
    let c; while ((c = sock.read()) !== null) onData(c);   // what the library left in the stream buffer
    sock.on('data', onData); sock.resume();
  }

  _pdu(st, b, o, len) {
    const cmd = b.readUInt32BE(o + 4), status = b.readUInt32BE(o + 8), seq = b.readUInt32BE(o + 12), end = o + len;
    switch (cmd) {
      case 0x80000004: { // submit_sm_resp
        let id = '';
        if (status === 0 && len > 16) { const z = b.indexOf(0, o + 16); id = b.toString('latin1', o + 16, z < 0 || z > end ? end : z); }
        return this._onResp(st, seq, status, id);
      }
      case 0x00000005: return this._onDeliver(st, this._decodeDeliver(b, o + 16, end, seq));
      case 0x00000015: { const r = Buffer.alloc(16); r.writeUInt32BE(16, 0); r.writeUInt32BE(0x80000015, 4); r.writeUInt32BE(seq, 12); return this._queueRaw(st, r); }
      case 0x80000015: if (st.enq && st.enq.seq === seq) st.enq = null; st.lastRx = now(); return;
      default: {
        const s = st.s, pdu = PDU.fromBuffer(Buffer.from(b.subarray(o, end)));
        if (!pdu) return;
        s.emit('pdu', pdu); s.emit(pdu.command, pdu);
        if (pdu.isResponse() && s._callbacks[seq]) { const f = s._callbacks[seq]; delete s._callbacks[seq]; f(pdu); }
      }
    }
  }

  // deliver_sm fields the engine needs: esm_class, receipted_message_id (0x001E), message_state (0x0427), text
  _decodeDeliver(b, p, end, seq) {
    const cs = () => { const z = b.indexOf(0, p); const v = b.toString('latin1', p, z < 0 || z >= end ? end : z); p = (z < 0 || z >= end ? end : z) + 1; return v; };
    cs(); p += 2; const src = cs(); p += 2; const dst = cs(); // service_type, source, destination
    const esm = b[p]; p += 3; cs(); cs(); p += 2;          // esm, protocol, priority, schedule, validity, registered, replace
    const dcs = b[p]; p += 2; const smLen = b[p++]; let sm = b.subarray(p, Math.min(end, p + smLen)); p += smLen;
    let rid = '', state = null;
    while (p + 4 <= end) {
      const tag = b.readUInt16BE(p), l = b.readUInt16BE(p + 2), v = p + 4;
      if (tag === 0x001e) { const z = b.indexOf(0, v); rid = b.toString('latin1', v, z < 0 || z > v + l ? v + l : z); }
      else if (tag === 0x0427) state = b[v];
      else if (tag === 0x0424 && !smLen) sm = b.subarray(v, v + l);
      p = v + l;
    }
    return { seq, esm, dcs, src, dst, rid, state, sm };
  }

  _queueRaw(st, r) { st.out.push(r); if (!st.flushQ) { st.flushQ = true; setImmediate(() => { st.flushQ = false; this._flush(st); }); } }

  _emptySec() { return { sent: 0, msgs: 0, ok: 0, err: 0, thr: 0, dlr: 0, bp: 0, lat: new Hist(), q: new Hist(), dlrLat: new Hist() }; }

  // Token bucket: accrue permits every 2 ms and send while the window has room
  _pump() {
    if (this.stopping) return;
    const t = now(); const el = t - this.lastTick; this.lastTick = t;
    const elapsed = t - this.t0;
    const rampF = this.t.ramp ? Math.min(1, Math.max(0.02, elapsed / (this.t.ramp * 1000))) : 1;
    if (this.rateFactor < 1) this.rateFactor = Math.min(1, this.rateFactor + el / 3000); // back to full speed within 3 s
    const target = this._target(elapsed);
    const rate = target * rampF * this.rateFactor;
    if (!this.rampEnd && rampF >= 1) this.rampEnd = { t, sent: this.G.sent };
    // Up to 200 ms of permits carry over, so a short stall of the event loop is made up afterwards
    this.allow = Math.min(this.allow + rate * el / 1000, Math.max(this.partsPerMsg, rate * 0.2));

    const doneNew = (this.t.total && this.G.msgs >= this.t.total) || (this.t.duration && elapsed >= this.t.duration * 1000);
    if (doneNew && this.retryQ.size && this.t.retryThrottle) {
      if (!this.doneAt) this.doneAt = t;
      else if (t - this.doneAt > this.t.retryGrace * 1000) {
        const n = this.retryQ.size;
        this.G.retryDropped = (this.G.retryDropped || 0) + n;
        this._event('retryGiveUp', '{n} throttled messages were not retried: the test time was over and the platform was still throttling after {s} s', { n, s: this.t.retryGrace });
        for (let it; (it = this.retryQ.pop());) this._retryFinal(it);
      }
    }
    if (doneNew && !this.retryQ.size) return this._finishSending();

    // The rate counts submit_sm PDUs: a message of k parts takes k permits, and all its parts go on one session, in order
    const n = this.sessions.length, np = this.partsPerMsg; let blocked = false;
    while (this.allow >= 1) {
      const due = this.retryQ.size && this.retryQ.top().due <= t;
      const need = due ? 1 : np;
      if (!due && (doneNew || this.allow < np)) break;
      let st = null;
      for (let k = 0; k < n; k++) { const c = this.sessions[(this.rr + k) % n]; if (c.bound && !c.wblocked && (c.inflight + need <= this.t.window || (!c.inflight && need > this.t.window))) { st = c; this.rr = (this.rr + k + 1) % n; break; } }
      if (!st) { blocked = true; break; }
      // A throttled submit whose wait is over goes first; it may go out on another session (also after a reconnect)
      if (due) { this.G.retries++; this._send(st, this.retryQ.pop()); this.allow--; continue; }
      if (this.t.total && this.G.msgs >= this.t.total) break;
      this._send(st); this.allow -= np;
    }
    if (blocked) this.G.windowFullMs += el;
    for (const st of this.sessions) this._flush(st);
  }

  // Current target TPS (per step in a step test)
  // quiet = true: just compute (used for per-second stats), don't advance the step or log an event
  _target(elapsedMs, quiet) {
    if (!this.t.steps) return this.t.tps;
    const i = Math.min(this.t.steps.length - 1, Math.floor(elapsedMs / 1000 / this.t.stepDur));
    if (quiet) return this.t.steps.at(i);
    if (i !== this.curStep) { this.curStep = i; this._event('step', 'Step {i}/{n}: {tps} TPS', { i: i + 1, n: this.t.steps.length, tps: this.t.steps.at(i) }); }
    return this.t.steps.at(i);
  }

  // Timeline event stored in the report; key/p let the UI translate the text
  _event(type, key, p) {
    const t = this.t0 ? (now() - this.t0) / 1000 : 0;
    const m = msg(key, p);
    this.events.push({ t: Math.round(t * 10) / 10, type, ...m });
    if (this.events.length > 2000) this.events.splice(1000, 1);
    this.emit('log', m);
  }

  _send(st, retry) {
    if (retry) return this._resend(st, retry);
    const ti = this.order[this.oIdx]; this.oIdx = (this.oIdx + 1) % this.order.length;
    // Client message reference: the end-to-end marker when there is one, otherwise worker-counter
    let ref = this.t.recordPart + '-' + (this.G.msgs + 1);
    const T = this.templates[ti], P = T.parts, np = P.length;
    const mref = np > 1 ? (this.mref = (this.mref + 1) & (this.multiMode === 'udh' ? 0xff : 0xffff)) : 0;
    const digitsX = P[0].xs.map(() => 48 + ((Math.random() * 10) | 0));
    let digits = null;
    if (P[np - 1].tagOff > 0) {
      // 7 digits: [client tag][worker tag] + counter, so markers stay unique across clients and worker threads
      const sh = this.t.shardTag, c = this.e2eCounter++;
      const ctr = this.t.clientTag ? this.t.clientTag * 1e6 + (sh ? sh * 1e5 + c % 1e5 : c % 1e6) : (sh ? sh * 1e6 + c % 1e6 : c % 1e7);
      digits = String(Date.now()).padStart(13, '0') + String(ctr).padStart(7, '0'); ref = 'T' + digits;
    }
    const tq = now();
    for (let k = 0; k < np; k++) {
      const tp = P[k], b = Buffer.from(tp.buf);
      for (let i = 0; i < tp.xs.length; i++) b[tp.xs[i]] = digitsX[i];
      if (tp.refAt > 0) { if (this.multiMode === 'udh') b[tp.refAt] = mref; else b.writeUInt16BE(mref, tp.refAt); }
      if (digits && tp.tagOff > 0) {
        if (tp.ucs2) for (let i = 0; i < 20; i++) b[tp.tagOff + i * 2 + 1] = digits.charCodeAt(i);
        else b.write(digits, tp.tagOff, 'latin1');
      }
      let seq = ++st.s.sequence; if (seq > 0x7ffffff0) { st.s.sequence = 1; seq = 1; }
      b.writeUInt32BE(seq, 12);
      // tq: queued now; tw: set when the bytes are handed to the socket (_flush)
      const rec = { tq, tw: 0, ti, att: 1 };
      if (this.t.retryThrottle) rec.b = b;
      if (this.rec) { rec.seq = seq; rec.ref = ref; rec.dst = tp.dstAt > 0 ? b.toString('latin1', tp.dstAt, tp.dstAt + tp.dstLen) : this.dsts[ti]; if (np > 1) { rec.mref = mref; rec.part = k + 1; rec.parts = np; } }
      st.inflight++; st.sent.set(seq, rec);
      st.out.push(b); st.outRecs.push(rec);
    }
    this.G.sent += np; this.S.sent += np; this.G.msgs++; this.S.msgs++;
  }
  _resend(st, it) {
    const b = Buffer.from(it.b);
    let seq = ++st.s.sequence; if (seq > 0x7ffffff0) { st.s.sequence = 1; seq = 1; }
    b.writeUInt32BE(seq, 12);
    const rec = { tq: now(), tw: 0, ti: it.ti, att: it.att + 1, first: it.first, b };
    if (this.rec) { rec.seq = seq; rec.ref = it.ref; rec.dst = it.dst; if (it.parts) { rec.mref = it.mref; rec.part = it.part; rec.parts = it.parts; } }
    st.inflight++; st.sent.set(seq, rec);
    st.out.push(b); st.outRecs.push(rec);
    this.G.sent++; this.S.sent++;
  }

  // A throttled submit waits 200, 400, 800 … ms before it goes again
  _retryLater(rec, cs) {
    const d = Math.min(this.t.retryMaxDelay, this.t.retryBase * 2 ** (rec.att - 1)) * (0.8 + 0.4 * Math.random());
    this.retryQ.push({ due: now() + d, b: rec.b, ti: rec.ti, att: rec.att, first: rec.first || rec.tw || rec.tq, tw: rec.tw, tq: rec.tq, resp: rec.resp, ref: rec.ref, dst: rec.dst, mref: rec.mref, part: rec.part, parts: rec.parts, cs, st: rec.st, seq: rec.seq });
  }
  // No more retries for this one: it ends with its last error
  _retryFinal(it, st, seq, t) {
    const n = sname(it.cs);
    this.G.err++; this.S.err++; this.G.errs[n] = (this.G.errs[n] || 0) + 1;
    this._fail(st || it.st, seq ?? it.seq, it, n, { cs: it.cs, resp: t || it.resp, final: true });
  }

  _flush(st) {
    if (!st.out.length) return;
    const w = now(); for (const r of st.outRecs) r.tw = w; st.outRecs.length = 0;
    const sock = st.s.socket;
    if (sock && !st.s.closed && !sock.destroyed) {
      // Backpressure: the socket's buffer is full, so this session takes no new messages until it drains
      if (!sock.write(st.out.length === 1 ? st.out[0] : Buffer.concat(st.out)) && !st.wblocked) {
        st.wblocked = true; this.S.bp++; sock.once('drain', () => { st.wblocked = false; });
      }
    }
    st.out = [];
  }

  // Two latencies: client queue (queued → written to the socket) and server (written → response read)
  _onResp(st, seq, cs, messageId) {
    const rec = st.sent.get(seq);
    if (!rec) { this._lateResp(st, seq, cs, messageId); return; } // already counted as a timeout
    st.sent.delete(seq); st.inflight--;
    const t = now(), tw = rec.tw || t, lat = t - tw, q = tw - rec.tq, t0 = tw;
    this.S.lat.add(lat); this.latAll.add(lat); this.S.q.add(q); this.qAll.add(q);
    if (this.perMsg) this.rec.submit([iso(epoch(tw)), this.sid, this.t.sessionBase + st.i + 1, rec.dst, messageId, iso(epoch(t)), hex8(cs), seq, rec.ref || '', rec.parts ? rec.mref : '', rec.part || 1, rec.parts || 1, this.dcs]);
    if (cs === 0) {
      this.G.ok++; this.S.ok++;
      if (rec.att > 1) this._fail(st, seq, rec, 'ok_after_retry', { cs, resp: t, messageId });
      const d = this.dsts[rec.ti]; this.G.okByDst[d] = (this.G.okByDst[d] || 0) + 1;
      if (this.t.dlr && messageId) {
        if (this.t.shard) { this.batch.sub.push(messageId, epoch(t0)); return; }
        // The DLR may arrive before submit_sm_resp (happens on queue-based platforms)
        const early = this.earlyDlr.get(messageId);
        if (early !== undefined) { this.earlyDlr.delete(messageId); const l = Math.max(0, early - t0); this.S.dlrLat.add(l); this.dlrAll.add(l); this.G.dlrEarly = (this.G.dlrEarly || 0) + 1; return; }
        this.pendingDlr.set(messageId, t0);
        if (this.pendingDlr.size > 2000000) { const k = this.pendingDlr.keys().next().value; this.pendingDlr.delete(k); }
      }
    } else if (THROTTLE.has(cs)) {
      if (!this.flags.thr) { this.flags.thr = true; this._event('throttle', 'First throttle ({status})', { status: sname(cs) }); }
      this.G.throttled++; this.S.thr++;
      const tn = now(); if (!this.lastDec || tn - this.lastDec > 200) { this.lastDec = tn; this.rateFactor = Math.max(0.1, this.rateFactor * 0.85); }
      if (this.t.retryThrottle && (!this.t.retryMaxAttempts || rec.att <= this.t.retryMaxAttempts)) { rec.st = st; rec.seq = seq; rec.resp = t; this._retryLater(rec, cs); }
      else if (this.t.retryThrottle) { rec.cs = cs; this._retryFinal(rec, st, seq, t); }
      else { this.G.err++; this.S.err++; const n = sname(cs); this.G.errs[n] = (this.G.errs[n] || 0) + 1; this._fail(st, seq, rec, n, { cs, resp: t }); }
    } else {
      this.G.err++; this.S.err++; const n = sname(cs); this.G.errs[n] = (this.G.errs[n] || 0) + 1;
      this._fail(st, seq, rec, n, { cs, resp: t });
      if (!this.flags['e' + n]) { this.flags['e' + n] = true; this._event('error', 'First {status} error', { status: n }); }
    }
  }

  // d: { seq, esm, src, rid, state, sm } from _decodeDeliver
  _onDeliver(st, d) {
    // deliver_sm_resp as raw bytes
    const isDlr = (d.esm & 0x3c) === 0x04 || d.rid;
    // The test is closing its records: leave this one unanswered, so the platform sends it again (to the next test)
    // instead of getting a deliver_sm_resp for a DLR that would never reach the CSV
    if (this.recClosing) { this.G.dlrNotAcked = (this.G.dlrNotAcked || 0) + 1; return; }
    const reject = isDlr && this.t.dlrRejectEvery && (this.dlrSeen = (this.dlrSeen || 0) + 1) % this.t.dlrRejectEvery === 0;
    const ack = () => { const r = Buffer.alloc(17); r.writeUInt32BE(17, 0); r.writeUInt32BE(0x80000005, 4); r.writeUInt32BE(reject ? this.t.dlrRejectStatus : 0, 8); r.writeUInt32BE(d.seq, 12); this._queueRaw(st, r); };
    if (reject) { ack(); this.G.dlrRejected = (this.G.dlrRejected || 0) + 1; return; } // the vendor will send it again
    if (!isDlr) { ack(); this.emit('log', msg('MO received from {from}', { from: d.src })); return; }
    let id = d.rid, stat;
    const txt = d.sm.toString('latin1');
    const m1 = /stat:(\w+)/i.exec(txt); stat = m1 ? m1[1].toUpperCase() : (d.state === 2 ? 'DELIVRD' : 'STATE' + d.state);
    const m2 = /id:(\S+)/i.exec(txt), textId = m2 ? m2[1] : '';
    if (!id) id = textId;
    if (this.perMsg) {
      const f = re => { const m = re.exec(txt); return m ? m[1] : ''; };
      this.rec.dlr([iso(epoch(now())), this.sid, this.t.sessionBase + st.i + 1, d.rid || '', textId, d.state ?? '', m1 ? m1[1].toUpperCase() : '', f(/err:(\S+)/i), f(/submit date:(\d+)/i), f(/done date:(\d+)/i), d.src || '', d.dst || '', d.seq]);
    }
    // The CSV line is in the writer's buffer before the deliver_sm_resp goes out
    const seen = this.dlrSeenIds, again = !!(seen && id && seen.has(id));
    if (seen && id) { seen.set(id, (seen.get(id) || 0) + 1); if (seen.size > 3000000) seen.delete(seen.keys().next().value); }
    if (again) this.G.dlrRepeat = (this.G.dlrRepeat || 0) + 1;
    if (this.t.dlrRespDelay && !again && (this.t.dlrRespDelayPct >= 100 || Math.random() * 100 < this.t.dlrRespDelayPct)) {
      this.G.dlrAckDelayed = (this.G.dlrAckDelayed || 0) + 1;
      const s0 = st.s;
      // Late answer on the same connection; if it has closed by then, the DLR stays unanswered (the platform resends it)
      setTimeout(() => { if (st.s === s0 && st.bound) ack(); else this.G.dlrAckLost = (this.G.dlrAckLost || 0) + 1; }, this.t.dlrRespDelay);
    } else ack();
    this.lastDlrAt = now();
    this.G.dlr++; this.S.dlr++;
    // A resent DLR whose message was already matched: counted above, not as unmatched
    if (again) return;
    this.G.dlrStats[stat] = (this.G.dlrStats[stat] || 0) + 1;
    stat === 'DELIVRD' ? this.G.dlrOk++ : this.G.dlrFail++;
    if (this.t.shard) { if (id) this.batch.dlr.push(id, epoch(now())); else this.G.dlrUnmatched++; return; }
    let t0 = id && this.pendingDlr.get(id);
    if (t0 === undefined && id && /^[0-9a-f]+$/i.test(id)) {
      // Some platforms format the id differently in the DLR (letter case, hex ↔ decimal)
      const alts = [id.toUpperCase(), id.toLowerCase()];
      if (/^\d+$/.test(id)) { const h = BigInt(id).toString(16); alts.push(h, h.toUpperCase()); }
      const alt = alts.find(a => this.pendingDlr.has(a));
      if (alt) { t0 = this.pendingDlr.get(alt); id = alt; }
    }
    if (t0 !== undefined) { this.pendingDlr.delete(id); const l = now() - t0; this.S.dlrLat.add(l); this.dlrAll.add(l); }
    else if (id) { this.earlyDlr.set(id, now()); if (this.earlyDlr.size > 500000) { const k = this.earlyDlr.keys().next().value; this.earlyDlr.delete(k); this.G.dlrUnmatched++; this._unmatched(k); } }
    else this.G.dlrUnmatched++;
  }

  _second() {
    const t = now();
    // enquire_link on every bound session; no enquire_link_resp within enquireTimeout = the session is lost
    const period = (Number(this.cfg.enquireLink) || 30) * 1000;
    for (const st of [...this.sessions, ...this.rxList]) {
      if (!st.bound) continue;
      if (st.enq) { if (t - st.enq.at > this.t.enquireTimeout) { st.lostReason = 'enquire_link timeout'; st.enq = null; try { st.s.socket.destroy(); } catch {} } }
      else if (t - (st.lastEnq || 0) >= period) {
        let seq = ++st.s.sequence; if (seq > 0x7ffffff0) { st.s.sequence = 1; seq = 1; }
        const r = Buffer.alloc(16); r.writeUInt32BE(16, 0); r.writeUInt32BE(0x00000015, 4); r.writeUInt32BE(seq, 12);
        st.enq = { seq, at: t }; st.lastEnq = t; this._queueRaw(st, r);
      }
    }
    // Every sending session is gone for good (reconnect off or out of attempts): stop sending instead of waiting forever
    if (this.sessions.length && !this.drainUntil && !this.sessions.some(s => s.bound || s.reconnecting)) {
      this._event('session', 'No session is bound and none is reconnecting: sending stopped', {});
      this._finishSending();
    }
    // Response timeouts
    for (const st of this.sessions) if (st.bound) for (const [seq, rec] of st.sent) {
      if (t - rec.tq < this.t.respTimeout) break; // Map insertion order = time order
      if (!this.flags.to) { this.flags.to = true; this._event('timeout', 'First response timeout'); }
      if (this.perMsg) this.rec.submit([iso(epoch(rec.tw || rec.tq)), this.sid, this.t.sessionBase + st.i + 1, rec.dst, '', '', 'TIMEOUT', seq, rec.ref || '', rec.parts ? rec.mref : '', rec.part || 1, rec.parts || 1, this.dcs]);
      this._fail(st, seq, rec, 'timeout');
      this._lateKeep(st, seq, rec);
      st.sent.delete(seq); delete st.s._callbacks[seq]; st.inflight--; this.G.timeouts++; this.G.err++; this.S.err++; this.S.to = (this.S.to || 0) + 1;
      this.G.errs['TIMEOUT'] = (this.G.errs['TIMEOUT'] || 0) + 1;
    }
    // Early DLRs whose submit_sm_resp never arrived within 30 s count as unmatched
    for (const [k, at] of this.earlyDlr) { if (t - at < 30000) break; this.earlyDlr.delete(k); this.G.dlrUnmatched++; this._unmatched(k); }
    const dt = (t - this.secT) / 1000; this.secT = t;
    const S = this.S, l = S.lat.summary(), d = S.dlrLat.summary(), q = S.q.summary();
    // Event loop: delay p99 and how busy it was (this engine's thread)
    // (the monitor samples every 10 ms, so its raw figures include those 10 ms)
    const loopP99 = this.loop.count ? Math.max(0, this.loop.percentile(99) / 1e6 - 10) : 0, loopMax = this.loop.count ? Math.max(0, this.loop.max / 1e6 - 10) : 0; this.loop.reset();
    const eluNow = performance.eventLoopUtilization(), elu = performance.eventLoopUtilization(eluNow, this.elu).utilization; this.elu = eluNow;
    const LA = this.loopAll; LA.p99Max = Math.max(LA.p99Max, loopP99); LA.eluSum += elu; LA.eluN++; LA.eluMax = Math.max(LA.eluMax, elu); if (elu > 0.9 || loopP99 > 50) LA.busySecs++;
    const el = t - this.t0;
    const wf = Math.min(1, (this.G.windowFullMs - (this.lastWf || 0)) / (dt * 1000)); this.lastWf = this.G.windowFullMs;
    const row = {
      // Target at the middle of the second (TPS values are averages over that second)
      target: this.tick ? Math.round(this._target(Math.max(0, el - dt * 500), true) * (this.t.ramp ? Math.min(1, Math.max(0, el - dt * 500) / (this.t.ramp * 1000)) : 1)) : 0,
      step: this.t.steps && this.tick ? Math.min(this.t.steps.length, Math.floor(Math.max(0, el - dt * 500) / 1000 / this.t.stepDur) + 1) : null,
      bound: this.sessions.filter(s => s.bound).length, windowFull: Math.round(wf * 100) / 100, toTps: (S.to || 0) / dt,
      t: Math.round((t - this.t0) / 1000), sentTps: S.sent / dt, msgTps: S.msgs / dt, okTps: S.ok / dt, errTps: S.err / dt, thrTps: S.thr / dt, dlrTps: S.dlr / dt,
      inflight: this.sessions.reduce((a, s) => a + s.inflight, 0), rate: this.rateFactor,
      p50: l.p50, p95: l.p95, p99: l.p99, max: l.max, dlrP50: d.p50, dlrP95: d.p95,
      qP50: q.p50, qP95: q.p95, qP99: q.p99, loopP99: Math.round(loopP99 * 10) / 10, loopMax: Math.round(loopMax * 10) / 10, elu: Math.round(elu * 100) / 100, bp: S.bp,
    };
    // One of several engines: raw histograms, so the coordinator can merge percentiles exactly
    if (this.t.shard) row.h = { lat: S.lat.toJSON(), q: S.q.toJSON() };
    this.series.push(row);
    this._windowCheck(row, l);
    this.S = this._emptySec();
    if (this.t.shard) this._sendBatch();
    this.emit('tick', { row, totals: this._totals() });
    // Routing test: count only DLRs matched to this client's own messages (others may be another client's, sent here by mistake)
    const dlrIn = this.t.clientTag ? this.G.ok - this.pendingDlr.size : this.G.dlr;
    // One of several engines: the coordinator says when every DLR is in
    const dlrAllIn = !this.t.dlr || (this.t.shard ? this.remoteDone : dlrIn >= this.G.ok);
    const idle = this.t.dlrIdle && this.t.dlr && t - Math.max(this.lastDlrAt || 0, this.sendEnd || 0) >= this.t.dlrIdle;
    if (this.drainUntil && (t >= this.drainUntil || (row.inflight === 0 && dlrAllIn) || idle)) {
      if (idle && !(row.inflight === 0 && dlrAllIn)) this._event('dlrIdle', 'No DLR for {s} s: the DLR wait ends', { s: this.t.dlrIdle / 1000 });
      this._finish();
    }
  }

  // Sending held back by the window: below the target while every session had `window` submit_sm waiting for a
  // response. Three such seconds in a row → one event with the window needed for the target, from the measured
  // response time: target × p95 ÷ sessions, +20% headroom. Also compared with the gateway account's window.
  _windowCheck(row, l) {
    if (!this.tick || !this.rampEnd || row.target < 10) { this.winSecs = 0; this.cpuSecs = 0; return; }
    // The test machine itself is the limit: its event loop is (nearly) always busy. Then the latency it measures
    // includes its own delay in reading responses, and a bigger window would not help.
    const behind = row.sentTps < row.target * 0.98 && !row.thrTps;
    const busy = row.elu >= 0.9 || row.loopP99 > 50;
    this.cpuSecs = behind && busy ? (this.cpuSecs || 0) + 1 : 0;
    if (this.cpuSecs >= 3) {
      if (!this.G.cpuLimit) {
        this.G.cpuLimit = { t: row.t, sent: Math.round(row.sentTps), target: row.target, elu: Math.round(row.elu * 100), loopP99: row.loopP99 };
        this._event('cpu', 'The test machine is the limit: {sent} of {target} TPS while its event loop was {elu}% busy (delay p99 {ms} ms). The window is not the cause; use more worker threads or a bigger machine.', { sent: this.G.cpuLimit.sent, target: row.target, elu: this.G.cpuLimit.elu, ms: row.loopP99 });
      }
      this.winSecs = 0; return;
    }
    const held = row.windowFull >= 0.1 && behind && !busy;
    this.winSecs = held ? this.winSecs + 1 : 0;
    if (this.winSecs < 3 || !l.p95) return;
    const sessions = row.bound || this.sessions.length, w = this.t.window, gw = this.t.gwWindow;
    const byLatency = row.target * l.p95 / 1000 / sessions * 1.2;
    const byRate = w * row.target / Math.max(1, row.sentTps);   // what the measured rate says
    const need = Math.ceil(Math.max(byLatency, byRate, w + 1) / 10) * 10;
    const a = { t: row.t, target: row.target, sent: Math.round(row.sentTps), sessions, window: w, p95: Math.round(l.p95), need, gwWindow: gw || null, gwTooLow: !!(gw && need > gw) };
    const prev = this.G.windowAdvice;
    if (!prev || need > prev.need) this.G.windowAdvice = a;
    if (prev) return;
    const p = { sent: a.sent, target: a.target, sessions, window: w, p95: a.p95, need, gw };
    this._event('window', 'Rate held back by the window: {sent} of {target} TPS, all {sessions} sessions had {window} submit_sm waiting (response p95 {p95} ms). Window needed ≈ {need} per session.', p);
    if (a.gwTooLow) this._event('window', "That is above the gateway account's window ({gw}): raise the gateway account's window setting too.", p);
    else if (!gw) this._event('window', "Check that the gateway account's window allows {need} per session as well.", p);
  }

  _unmatched(id) { if (this.unmatchedIds.length < 100000) this.unmatchedIds.push(id); }

  _totals() {
    const end = this.sendEnd || now(), secs = (end - this.t0) / 1000;
    const bound = this.boundAtEnd ?? this.sessions.filter(s => s.bound).length;
    const rs = this.rampEnd && end - this.rampEnd.t >= 1000 ? (end - this.rampEnd.t) / 1000 : 0;
    return { ...this.G, bound, secs, avgTps: this.G.sent / Math.max(secs, 0.001), avgMsgTps: this.G.msgs / Math.max(secs, 0.001), partsPerMsg: this.partsPerMsg, multipart: this.multiMode, dataCoding: this.dcs,
      // Steady-state TPS: after the ramp-up (= avgTps without ramp-up); not for step tests
      steadyTps: rs && !this.t.steps ? (this.G.sent - this.rampEnd.sent) / rs : null, steadySecs: rs || 0, lat: this.latAll.summary(), dlrLat: this.dlrAll.summary(), pendingDlr: this.pendingDlr.size,
      qLat: this.qAll.summary(), loop: { p99Max: Math.round(this.loopAll.p99Max * 10) / 10, eluAvg: this.loopAll.eluN ? Math.round(this.loopAll.eluSum / this.loopAll.eluN * 100) / 100 : null, eluMax: Math.round(this.loopAll.eluMax * 100) / 100, busySecs: this.loopAll.busySecs },
      ...(this.t.shard ? { h: { lat: this.latAll.toJSON(), q: this.qAll.toJSON() } } : {}) };
  }

  _finishSending() {
    if (this.drainUntil) return;
    this._event('sendEnd', 'Sending finished, waiting for responses and DLRs');
    this.sendEnd = now();
    clearInterval(this.tick); this.tick = null;
    for (const st of this.sessions) this._flush(st);
    this.drainUntil = now() + Math.max(this.t.respTimeout, this.t.dlr ? (this.t.dlrIdle && !this.t.dlrWait ? 7 * 24 * 3600e3 : this.t.dlrWait) : 0);
    this.emit('phase', { phase: 'draining', ...msg(this.t.dlr ? 'Waiting for responses and DLRs…' : 'Waiting for responses…') });
  }

  async _finish() {
    if (this.finishing) return; this.finishing = true;
    clearInterval(this.secTimer); this.secTimer = null;
    clearInterval(this.batchTimer); this.batchTimer = null; if (this.t.shard) this._sendBatch();
    try { this.loop.disable(); } catch {}
    const open = [...(this.sessions || []), ...(this.rxList || [])];
    this.boundAtEnd = (this.sessions || []).filter(s => s.bound).length;
    this._closeAll();
    // DLRs keep coming until the unbind is answered: they are still recorded (and only then acknowledged).
    // Wait until every session is closed (at most 3 s) before the records are closed and the totals taken.
    for (let i = 0; i < 30 && open.some(st => st.s && st.s.socket && !st.s.socket.destroyed); i++) await new Promise(r => setTimeout(r, 100));
    this.recClosing = true;
    if (this.t.shard) this._sendBatch();
    this.G.dlrUnmatched += this.earlyDlr.size; for (const k of this.earlyDlr.keys()) this._unmatched(k); this.earlyDlr.clear();
    const totals = this._totals();
    // Routing test: ids of DLRs nobody here sent, and of messages still waiting for a DLR, so the test can tell
    // whether a DLR went to the wrong client
    const ids = this.t.clientTag ? { unmatched: this.unmatchedIds, pending: [...this.pendingDlr.keys()].slice(0, 300000) } : undefined;
    // Per-message records: wait until everything is on disk
    let records;
    let failures;
    if (this.rec) { const rows = this.rec.rows; await this.rec.close(); if (this.perMsg) records = { dir: this.t.recordDir, run: this.t.recordRun, rows: { submits: rows.submits, dlrs: rows.dlrs } }; failures = { run: this.t.recordRun, rows: rows.failures }; this.rec = null; }
    this.running = false; this.drainUntil = null; this.sendEnd = null; this.finishing = false; this.recClosing = false; this.boundAtEnd = null;
    this._event('done', 'Test finished');
    this.emit('done', { totals, ids, records, failures, series: this.series, events: this.events, startedAt: this.startedAt, endedAt: Date.now(),
      test: { ...this.t, respTimeout: this.t.respTimeout / 1000, dlrWait: this.t.dlrWait / 1000, dlrIdle: this.t.dlrIdle / 1000 } });
    this.emit('phase', { phase: 'done', ...msg('Done') });
  }

  stop() {
    if (!this.running) return;
    if (this._go) { this.aborted = true; this.go(); this._closeAll(); this.running = false; if (this.rec) { this.rec.close(); this.rec = null; } this.emit('phase', { phase: 'error', ...msg('Stopped while binding') }); return; }
    if (this.binding) {
      // Stop during binding: close open connections and cancel the test
      this.aborted = true;
      for (const c of this.allSessions || []) { try { c.close(); } catch {} }
      this.sessions = []; this.running = false; this.binding = false;
      this.emit('phase', { phase: 'error', ...msg('Stopped while binding') }); return;
    }
    if (this.tick) this._finishSending();
    else this.drainUntil = now(); // second press: finish without waiting
  }

  _closeAll() {
    this.stopping = true;
    for (const st of [...(this.sessions || []), ...(this.rxList || [])]) if (st.rtimer) { clearTimeout(st.rtimer); st.rtimer = null; }
    for (const st of [...(this.sessions || []), ...(this.rxList || [])]) { try { st.bound ? st.s.unbind(() => st.s.close()) : st.s.close(); setTimeout(() => { try { st.s.close(); } catch {} }, 1500); } catch {} }
    this.sessions = [];
  }
}

module.exports = { LoadEngine, Hist, splitParts };
