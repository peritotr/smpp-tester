// Late deliver_sm_resp: the tester answers DLRs late, the platform resends them; resends are counted, answered at once,
// and still written to the DLR CSV.
const test = require('node:test');
const assert = require('node:assert/strict');
const smpp = require('smpp');
const { runLoad, freePort } = require('./helpers');

const BASE = { src: 'TEST', dst: '4477009XXXXX', dstTon: 1, dstNpi: 1, text: 'Late ack', encoding: 'auto', dlr: true, respTimeout: 2, ramp: 0, sessions: 1, window: 20, tps: 20, total: 20, dlrWait: 6 };
const cfg = port => ({ host: '127.0.0.1', port, bindMode: 'trx', connectTimeout: 2 });

// A platform that sends a DLR per submit and sends it again if deliver_sm_resp does not come within 1 s
function resender(port) {
  const st = { sent: 0, resent: 0, ackMs: [] };
  const srv = smpp.createServer(s => {
    s.on('error', () => {});
    s.on('bind_transceiver', p => s.send(p.response()));
    s.on('submit_sm', p => {
      const id = 'M' + (++st.sent);
      s.send(p.response({ message_id: id }));
      const send = (first) => {
        const t0 = Date.now(); let done = false;
        s.deliver_sm({ source_addr: '4477', destination_addr: 'TEST', esm_class: 4, receipted_message_id: id, message_state: 2,
          short_message: `id:${id} sub:001 dlvrd:001 submit date:2612230000 done date:2612230000 stat:DELIVRD err:000 text:x` }, () => { done = true; st.ackMs.push({ id, first, ms: Date.now() - t0 }); });
        setTimeout(() => { if (!done && first) { st.resent++; send(false); } }, 1000);
      };
      setTimeout(() => send(true), 50);
    });
  });
  srv.listen(port);
  st.close = () => srv.close();
  return st;
}

test('deliver_sm_resp after 2 s: the platform resends every DLR once; resends are answered at once and counted', async t => {
  const port = freePort(), p = resender(port);
  t.after(() => p.close());
  const r = await runLoad(cfg(port), { ...BASE, dlrRespDelay: 2000, dlrRespDelayPct: 100 });
  const T = r.done.totals;
  assert.equal(p.resent, 20);
  assert.equal(T.dlrAckDelayed, 20); assert.equal(T.dlrRepeat, 20); assert.equal(T.dlr, 40);
  assert.equal(T.dlrUnmatched || 0, 0, 'a resend is not an unmatched DLR');
  const firsts = p.ackMs.filter(a => a.first), again = p.ackMs.filter(a => !a.first);
  assert.ok(firsts.every(a => a.ms >= 1900), 'first answers late');
  assert.ok(again.every(a => a.ms < 500), 'resends answered at once');
});

test('without the delay nothing is resent', async t => {
  const port = freePort(), p = resender(port);
  t.after(() => p.close());
  const r = await runLoad(cfg(port), { ...BASE, dlrWait: 3 });
  assert.equal(p.resent, 0); assert.equal(r.done.totals.dlr, 20); assert.ok(!r.done.totals.dlrRepeat);
});
