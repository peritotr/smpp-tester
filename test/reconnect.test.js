// Lost sessions: reconnect with backoff, session_closed vs timeout, late responses, and the failed-submits CSV.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const smpp = require('smpp');
const { runLoad, freePort } = require('./helpers');
const { runFiles } = require('../records');

const BASE = { src: 'TEST', srcTon: 5, srcNpi: 0, dst: '4477009XXXXX', dstTon: 1, dstNpi: 1, text: 'Reconnect test', encoding: 'auto', dlr: false, dlrWait: 1, respTimeout: 5, ramp: 0 };

// A small platform whose behaviour each test sets: how to answer submit_sm, and hooks on bind
function platform(port, o = {}) {
  const st = { binds: 0, submits: 0, sessions: new Set() };
  const srv = smpp.createServer(s => {
    st.sessions.add(s);
    s.on('close', () => st.sessions.delete(s));
    s.on('error', () => {});
    s.on('bind_transceiver', p => { st.binds++; s.send(p.response()); if (o.onBind) o.onBind(s, st.binds); });
    s.on('enquire_link', p => { if (!(o.ignoreEnquire && o.ignoreEnquire(st.binds))) s.send(p.response()); });
    s.on('unbind', p => { s.send(p.response()); s.close(); });
    s.on('submit_sm', p => {
      const n = ++st.submits;
      const a = o.answer ? o.answer(n, s, p) : 0;
      if (a === 'none') return;
      if (a && typeof a === 'object') return s.send(p.response({ command_status: a.status }));
      const send = () => { if (!s.closed) s.send(p.response({ message_id: 'M' + n })); };
      a ? setTimeout(send, a) : send();
    });
  });
  srv.listen(port);
  st.close = () => { for (const s of st.sessions) try { s.close(); } catch {} srv.close(); };
  st.drop = () => { for (const s of st.sessions) try { s.socket.destroy(); } catch {} };
  return st;
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'smpp-rec-'));
function failRows(dir, run) {
  const rows = [];
  for (const f of runFiles(dir, run, 'failures')) rows.push(...zlib.gunzipSync(fs.readFileSync(f)).toString().trim().split('\n').filter(Boolean).map(l => l.split(',')));
  return rows;
}
const C = { sent_utc: 0, system_id: 1, session: 2, bind: 3, sequence: 4, client_ref: 5, dest: 6, result: 7, status: 8, retried: 9, resp_utc: 10, resp_ms: 11, message_id: 12 };

test('platform drops the connection: submits without a response are session_closed (not timeouts), the session binds again and the run completes', async t => {
  const port = freePort(), dir = tmp();
  let silent = false;
  const p = platform(port, { answer: () => silent ? 'none' : 0 });
  t.after(() => p.close());
  // After 1 s: stop answering, then drop every connection; answer normally after the reconnect
  setTimeout(() => { silent = true; setTimeout(() => { p.drop(); silent = false; }, 500); }, 1000);
  const r = await runLoad({ host: '127.0.0.1', port, bindMode: 'trx', connectTimeout: 2, systemId: 'acc1' },
    { ...BASE, sessions: 2, window: 100, tps: 200, total: 800, record: false, recordDir: dir });
  const T = r.done.totals;
  assert.ok(T.sessionClosed > 0, 'some submits had no response when the session closed');
  assert.equal(T.timeouts, 0, 'none of them counted as a timeout');
  assert.equal(T.fails.session_closed, T.sessionClosed);
  assert.equal(T.disconnects, 2); assert.equal(T.reconnects, 2);
  assert.equal(T.sent, 800, 'the whole run was sent');
  assert.equal(T.ok + T.sessionClosed, 800);
  assert.ok(p.binds >= 4, 'both sessions bound again');
  const ev = r.done.events;
  assert.ok(ev.some(e => e.type === 'session' && /tcp_close/.test(JSON.stringify(e))), 'disconnect logged with the reason');
  assert.ok(ev.some(e => e.type === 'reconnect' && /\d{4}-\d\d-\d\dT/.test(JSON.stringify(e))), 'reconnect logged with a UTC time');
  // The failed-submits CSV: one row per session_closed submit, from the first bind
  assert.equal(T.failures.rows, T.sessionClosed);
  const rows = failRows(dir, T.failures.run);
  assert.equal(rows.length, T.sessionClosed);
  for (const x of rows) {
    assert.equal(x[C.result], 'session_closed'); assert.equal(x[C.system_id], 'acc1');
    assert.match(x[C.bind], /^[12]#1$/); assert.match(x[C.sent_utc], /^\d{4}-\d\d-\d\dT.*Z$/);
    assert.ok(Number(x[C.sequence]) > 0); assert.match(x[C.client_ref], /^\d+-\d+$/);
  }
});

test('a late submit_sm_resp is a timeout and then late_resp with its message_id; session still bound', async t => {
  const port = freePort(), dir = tmp();
  // Every 20th submit is answered after 2.5 s; the response limit is 1 s
  const p = platform(port, { answer: n => n % 20 === 0 ? 2500 : 0 });
  t.after(() => p.close());
  const r = await runLoad({ host: '127.0.0.1', port, bindMode: 'trx', connectTimeout: 2 },
    { ...BASE, sessions: 1, window: 50, tps: 100, total: 200, respTimeout: 1, dlr: true, dlrWait: 4, record: false, recordDir: dir });
  const T = r.done.totals;
  assert.equal(T.timeouts, 10); assert.equal(T.lateResp, 10); assert.equal(T.sessionClosed, 0);
  assert.equal(T.fails.timeout, 10); assert.equal(T.fails.late_resp, 10);
  const rows = failRows(dir, T.failures.run);
  const late = rows.filter(x => x[C.result] === 'late_resp'), to = rows.filter(x => x[C.result] === 'timeout');
  assert.equal(late.length, 10); assert.equal(to.length, 10);
  for (const x of late) { assert.match(x[C.message_id], /^M\d+$/); assert.ok(Number(x[C.resp_ms]) >= 2000, x[C.resp_ms]); assert.equal(x[C.status], '0x00000000'); }
  assert.deepEqual(new Set(late.map(x => x[C.sequence])), new Set(to.map(x => x[C.sequence])), 'the same submits');
});

test('rejected submits get a row with their ESME code', async t => {
  const dir = tmp();
  const srv = smpp.createServer(s => {
    s.on('error', () => {});
    s.on('bind_transceiver', q => s.send(q.response()));
    s.on('submit_sm', q => s.send(q.response({ command_status: 0x0b }))); // ESME_RINVDSTADR
  });
  const port2 = freePort(); srv.listen(port2); t.after(() => srv.close());
  const r = await runLoad({ host: '127.0.0.1', port: port2, bindMode: 'trx', connectTimeout: 2 },
    { ...BASE, sessions: 1, window: 10, tps: 50, total: 20, record: false, recordDir: dir });
  const T = r.done.totals;
  assert.equal(T.fails.ESME_RINVDSTADR, 20);
  const rows = failRows(dir, T.failures.run);
  assert.equal(rows.length, 20);
  assert.ok(rows.every(x => x[C.result] === 'ESME_RINVDSTADR' && x[C.status] === '0x0000000b' && x[C.resp_ms] !== ''));
});

test('unbind from the platform and a missing enquire_link_resp both lead to a reconnect', async t => {
  const port = freePort();
  // First bind: unbound by the platform after 0.8 s. Second bind: enquire_link is never answered.
  const p = platform(port, { onBind: (s, k) => { if (k === 1) setTimeout(() => s.unbind(), 800); }, ignoreEnquire: binds => binds === 2 });
  t.after(() => p.close());
  const r = await runLoad({ host: '127.0.0.1', port, bindMode: 'trx', connectTimeout: 2, enquireLink: 1 },
    { ...BASE, sessions: 1, window: 10, tps: 20, duration: 14, enquireTimeout: 2 });
  const ev = r.done.events.filter(e => e.type === 'session' || e.type === 'reconnect').map(e => JSON.stringify(e));
  assert.ok(ev.some(e => /unbind/.test(e)), 'unbind logged: ' + ev.join(' | '));
  assert.ok(ev.some(e => /enquire_link timeout/.test(e)), 'enquire_link timeout logged: ' + ev.join(' | '));
  assert.ok(r.done.totals.reconnects >= 2 && p.binds >= 3);
});

test('reconnect off, platform gone: the run stops instead of waiting forever', async t => {
  const port = freePort();
  const p = platform(port);
  setTimeout(() => p.close(), 800);
  const r = await runLoad({ host: '127.0.0.1', port, bindMode: 'trx', connectTimeout: 1 },
    { ...BASE, sessions: 2, window: 10, tps: 50, total: 100000, reconnect: false }, 30000);
  assert.ok(r.done, 'finished');
  assert.ok(r.done.events.some(e => /No session is bound/.test(JSON.stringify(e))));
  assert.equal(r.done.totals.reconnects, 0);
});

test('reconnect gives up after max attempts', async t => {
  const port = freePort();
  const p = platform(port);
  setTimeout(() => p.close(), 800);
  const r = await runLoad({ host: '127.0.0.1', port, bindMode: 'trx', connectTimeout: 1 },
    { ...BASE, sessions: 1, window: 10, tps: 50, total: 100000, reconnectMaxAttempts: 2, reconnectMaxBackoff: 1 }, 30000);
  assert.ok(r.done.events.some(e => e.type === 'reconnectGiveUp'));
  assert.ok(r.logs.filter(l => /reconnect attempt/.test(JSON.stringify(l))).length >= 2, 'each failed attempt logged');
});

test('worker threads: session_closed, reconnects and failure rows add up across workers', async t => {
  const port = freePort(), dir = tmp();
  let silent = false;
  const p = platform(port, { answer: () => silent ? 'none' : 0 });
  t.after(() => p.close());
  setTimeout(() => { silent = true; setTimeout(() => { p.drop(); silent = false; }, 500); }, 1000);
  const r = await runLoad({ host: '127.0.0.1', port, bindMode: 'trx', connectTimeout: 2 },
    { ...BASE, sessions: 4, workers: 2, window: 50, tps: 400, total: 1600, record: false, recordDir: dir });
  const T = r.done.totals;
  assert.equal(T.workers, 2);
  assert.equal(T.disconnects, 4); assert.equal(T.reconnects, 4);
  assert.ok(T.sessionClosed > 0); assert.equal(T.fails.session_closed, T.sessionClosed);
  assert.equal(T.sent, 1600); assert.equal(T.ok + T.sessionClosed, 1600);
  assert.equal(failRows(dir, T.failures.run).length, T.sessionClosed);
  assert.equal(new Set(failRows(dir, T.failures.run).map(x => x[C.session])).size > 1, true);
});

const marker = p => { const m = String(p.short_message && p.short_message.message || '').match(/T(\d{20})/); return m && m[1]; };

test('gateway draining for a restart: 0x58 submits are retried with backoff (same message), across the reconnect, with the final outcome and attempt count', async t => {
  const port = freePort(), dir = tmp();
  let draining = false;
  const seen = new Map(); // marker -> arrival times
  const p = platform(port, { answer: (n, s, q) => {
    const k = marker(q); if (k) { if (!seen.has(k)) seen.set(k, []); seen.get(k).push(Date.now()); }
    return draining ? { status: 0x58 } : 0;
  } });
  t.after(() => p.close());
  // 1 s in: the gateway drains (0x58 for 1.5 s), restarts (drops every session), then accepts again
  setTimeout(() => { draining = true; setTimeout(() => { p.drop(); draining = false; }, 1500); }, 1000);
  const r = await runLoad({ host: '127.0.0.1', port, bindMode: 'trx', connectTimeout: 2 },
    { ...BASE, sessions: 2, window: 50, tps: 100, total: 400, e2e: true, record: false, recordDir: dir });
  const T = r.done.totals;
  assert.ok(T.throttled > 0 && T.retries > 0);
  assert.equal(T.ok + T.sessionClosed, 400, 'every message ends accepted, apart from the ones in flight at the restart');
  assert.equal(T.err, T.sessionClosed, 'no throttled message is lost');
  const rows = failRows(dir, T.failures.run);
  const okr = rows.filter(x => x[C.result] === 'ok_after_retry');
  assert.equal(okr.length, T.fails.ok_after_retry);
  assert.ok(okr.length > 20, String(okr.length));
  for (const x of okr) {
    assert.equal(x[C.retried], '1'); assert.ok(Number(x[13]) >= 2, 'attempts'); assert.match(x[C.message_id], /^M\d+$/);
    assert.ok(x[14] < x[C.sent_utc], 'first_sent_utc before the last attempt');
    const k = x[C.client_ref].slice(1), at = seen.get(k);
    assert.equal(at.length, Number(x[13]), 'the platform got the same message once per attempt');
    const gaps = at.slice(1).map((v, i) => v - at[i]);
    // waits of at least 200, 400, 800 … ms −20 % jitter (more when the rate or a reconnect holds it back)
    gaps.forEach((g, i) => assert.ok(g >= Math.min(5000, 200 * 2 ** i) * 0.8 - 20, 'backoff: ' + gaps.join(',')));
    assert.ok(gaps.every(g => g < 5000 * 1.2 + 500), 'capped: ' + gaps.join(','));
  }
  // Some were throttled before the restart and accepted after it, on a later bind
  assert.ok(okr.some(x => /#2$/.test(x[C.bind])), 'retried across the reconnect');
});

test('retry limit: a submit throttled every time ends as ESME_RTHROTTLED with its attempt count', async t => {
  const port = freePort(), dir = tmp();
  const p = platform(port, { answer: () => ({ status: 0x58 }) });
  t.after(() => p.close());
  const r = await runLoad({ host: '127.0.0.1', port, bindMode: 'trx', connectTimeout: 2 },
    { ...BASE, sessions: 1, window: 10, tps: 20, total: 10, retryMaxAttempts: 3, retryBase: 50, record: false, recordDir: dir });
  const T = r.done.totals;
  assert.equal(T.sent, 40); assert.equal(T.retries, 30); assert.equal(T.err, 10); assert.equal(T.errs.ESME_RTHROTTLED, 10);
  const rows = failRows(dir, T.failures.run);
  assert.equal(rows.length, 10);
  assert.ok(rows.every(x => x[C.result] === 'ESME_RTHROTTLED' && x[13] === '4' && x[C.retried] === '1' && x[C.status] === '0x00000058'));
});
