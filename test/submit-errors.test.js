// Vendor simulator: submit_sm_resp errors on purpose (status, share, first N), changed while it runs, counted per status.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startVendor, runLoad, freePort, sleep } = require('./helpers');

const BASE = { src: 'TEST', srcTon: 5, srcNpi: 0, dst: '4477009XXXXX', dstTon: 1, dstNpi: 1, text: 'Errors', encoding: 'auto', dlr: true, dlrWait: 2, respTimeout: 5, ramp: 0, sessions: 1, window: 20 };
const cfg = port => ({ host: '127.0.0.1', port, bindMode: 'trx', connectTimeout: 2 });
const waitStats = async (v, f) => { for (let i = 0; i < 40 && !f(v.stats); i++) await sleep(100); return v.stats; };

test('SYSERR for 100 %: every submit rejected, no message_id, no DLR, counted per status', async t => {
  const port = freePort();
  const v = await startVendor({ port, dlrDelay: 100, metricsPort: 0, submitErr: { status: 'SYSERR', pct: 100 } });
  t.after(() => v.kill());
  const r = await runLoad(cfg(port), { ...BASE, tps: 100, total: 50 });
  const T = r.done.totals;
  assert.equal(T.ok, 0); assert.equal(T.errs.ESME_RSYSERR, 50); assert.equal(T.dlr, 0);
  const S = await waitStats(v, s => s && s.respByStatus && s.respByStatus['0x00000008'] === 50);
  assert.deepEqual(S.respByStatus, { '0x00000008': 50 });
  assert.equal(S.dlrPending, 0, 'nothing queued for a DLR');
});

test('first N get the error, then OK; changed while the vendor runs; custom hex', async t => {
  const port = freePort();
  const v = await startVendor({ port, dlrDelay: 50, metricsPort: 0, submitErr: { status: '0x45', firstN: 20 } });
  t.after(() => v.kill());
  let r = await runLoad(cfg(port), { ...BASE, tps: 100, total: 100 });
  assert.equal(r.done.totals.errs.ESME_RSUBMITFAIL, 20); assert.equal(r.done.totals.ok, 80); assert.equal(r.done.totals.dlr, 80);
  // Live: 0x58 for the next 10, then custom 0x0B for everything, then off
  v.proc.send({ type: 'submitErr', submitErr: { status: 'THROTTLED', firstN: 10 } });
  r = await runLoad(cfg(port), { ...BASE, tps: 100, total: 30, retryThrottle: false });
  assert.equal(r.done.totals.errs.ESME_RTHROTTLED, 10); assert.equal(r.done.totals.ok, 20);
  v.proc.send({ type: 'submitErr', submitErr: { status: '0x0000000B', pct: 100 } });
  r = await runLoad(cfg(port), { ...BASE, tps: 100, total: 10 });
  assert.equal(r.done.totals.errs.ESME_RINVDSTADR, 10);
  v.proc.send({ type: 'submitErr', submitErr: null });
  r = await runLoad(cfg(port), { ...BASE, tps: 100, total: 10 });
  assert.equal(r.done.totals.ok, 10);
  const S = await waitStats(v, s => s && s.respByStatus && s.respByStatus['0x00000000'] === 110);
  assert.deepEqual(S.respByStatus, { '0x00000045': 20, '0x00000000': 110, '0x00000058': 10, '0x0000000b': 10 });
});

test('partial failure: about the given share gets the error', async t => {
  const port = freePort();
  const v = await startVendor({ port, dlrDelay: 50, metricsPort: 0, submitErr: { status: 'MSGQFUL', pct: 20 } });
  t.after(() => v.kill());
  const r = await runLoad(cfg(port), { ...BASE, tps: 500, total: 2000, window: 100, dlr: false, retryThrottle: false });
  const n = r.done.totals.errs.ESME_RMSGQFUL;
  assert.ok(n > 300 && n < 500, String(n));
  assert.equal(r.done.totals.ok + n, 2000);
});
