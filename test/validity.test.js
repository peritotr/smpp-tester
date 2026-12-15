// schedule_delivery_time and validity_period: sent exactly as typed, not sent when empty; the vendor lists them.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startVendor, runLoad, freePort } = require('./helpers');

const BASE = { src: 'TEST', dst: '4477009XXXXX', dstTon: 1, dstNpi: 1, encoding: 'auto', dlr: false, dlrWait: 1, respTimeout: 5, ramp: 0, sessions: 1, window: 10, tps: 50, total: 4 };
const cfg = port => ({ host: '127.0.0.1', port, bindMode: 'trx', connectTimeout: 2 });
const listMsgs = v => new Promise(res => { const h = m => { if (m.type === 'msgs') { v.proc.off('message', h); res(m.data.list); } }; v.proc.on('message', h); v.proc.send({ type: 'msgs', rid: 1, q: '', limit: 100 }); });

for (const [name, validity, schedule, text] of [
  ['relative validity_period', '000001000000000R', '', 'Validity relative'],
  ['absolute validity_period and schedule_delivery_time, long message in parts', '261231235959000+', '261215143000000+', 'x'.repeat(300)],
  ['empty: neither field is sent', '', '', 'No validity'],
]) test(name, async t => {
  const port = freePort();
  const v = await startVendor({ port, dlrDelay: 50, metricsPort: 0 });
  t.after(() => v.kill());
  const r = await runLoad(cfg(port), { ...BASE, validity, schedule, text });
  assert.ok(r.done.totals.ok > 0);
  const L = await listMsgs(v);
  assert.equal(L.length, r.done.totals.sent);
  for (const m of L) { assert.equal(m.valid, validity); assert.equal(m.sched, schedule); }
});
