// End of a test: DLRs that arrive while the sessions close are still written to the CSV before they are acknowledged;
// the idle DLR limit ends the wait once DLRs stop coming.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib');
const smpp = require('smpp');
const { runLoad, freePort } = require('./helpers');
const { runFiles } = require('../records');

const BASE = { src: 'TEST', dst: '4477009XXXXX', dstTon: 1, dstNpi: 1, text: 'Close', encoding: 'auto', dlr: true, respTimeout: 2, ramp: 0, sessions: 2, window: 20, tps: 50 };
const cfg = port => ({ host: '127.0.0.1', port, bindMode: 'trx', connectTimeout: 2 });

// A platform that sends DLRs nonstop (one every 2 ms per session) and counts the deliver_sm_resp it gets back
function dlrStorm(port) {
  const st = { acked: 0, sessions: new Set() };
  const srv = smpp.createServer(s => {
    st.sessions.add(s);
    s.on('error', () => {});
    s.on('bind_transceiver', p => {
      s.send(p.response());
      let n = 0;
      const tick = setInterval(() => {
        if (s.closed) return clearInterval(tick);
        const id = 'D' + port + '-' + (++n) + '-' + Math.random().toString(36).slice(2, 6);
        s.deliver_sm({ source_addr: '4477', destination_addr: 'TEST', esm_class: 4, receipted_message_id: id, message_state: 2,
          short_message: `id:${id} sub:001 dlvrd:001 submit date:2612180000 done date:2612180000 stat:DELIVRD err:000 text:x` }, r => { if (r.command_status === 0) st.acked++; });
      }, 2);
      s.on('close', () => clearInterval(tick));
    });
    s.on('submit_sm', p => s.send(p.response({ message_id: 'M' + Math.random().toString(36).slice(2) })));
    s.on('unbind', p => { setTimeout(() => { try { s.send(p.response()); s.close(); } catch {} }, 300); }); // DLRs keep coming for 300 ms after the unbind
  });
  srv.listen(port);
  st.close = () => { for (const s of st.sessions) try { s.close(); } catch {} srv.close(); };
  return st;
}

test('every DLR the tester acknowledged is in the DLR CSV, also those that arrive while the sessions close', async t => {
  const port = freePort(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smpp-close-'));
  const p = dlrStorm(port);
  t.after(() => p.close());
  const r = await runLoad(cfg(port), { ...BASE, duration: 2, dlrWait: 1, record: true, recordDir: dir });
  await new Promise(res => setTimeout(res, 500));
  const run = r.done.totals.records.run;
  let rows = 0;
  for (const f of runFiles(dir, run, 'dlrs')) rows += zlib.gunzipSync(fs.readFileSync(f)).toString().trim().split('\n').filter(Boolean).length;
  assert.ok(p.acked > 500, String(p.acked));
  assert.equal(rows, p.acked, 'CSV rows = DLRs acknowledged');
  assert.equal(r.done.totals.dlr, p.acked, 'counted = acknowledged');
});

test('DLR idle limit: with no fixed DLR wait, the test ends once no DLR has come for that long', async t => {
  const port = freePort();
  // A platform that accepts submits and never sends a DLR
  const srv = smpp.createServer(s => { s.on('error', () => {}); s.on('bind_transceiver', p => s.send(p.response())); s.on('submit_sm', p => s.send(p.response({ message_id: 'X' + Math.random() }))); });
  srv.listen(port); t.after(() => srv.close());
  const t0 = Date.now();
  const r = await runLoad(cfg(port), { ...BASE, duration: 1, dlrWait: 0, dlrIdle: 3 });
  const secs = (Date.now() - t0) / 1000;
  assert.ok(r.done.events.some(e => e.type === 'dlrIdle'), 'ended by the idle limit');
  assert.ok(secs >= 4 && secs < 12, String(secs));
  assert.equal(r.done.test.dlrIdle, 3);
});
