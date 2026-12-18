// Routing test: 2 vendors, 2 clients (different customers) through a small prefix router (tools/mini-router.js).
// Clean routing passes; misroutes, lost messages and DLRs sent to the wrong customer are counted exactly.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { fork } = require('child_process');
const { RoutingRun } = require('../routing-run');
const { miniRouter } = require('../tools/mini-router');
const fs = require('fs');
const os = require('os');
const zlib = require('zlib');
const { freePort, sleep } = require('./helpers');

const spawn = (file, onMsg) => {
  const p = fork(path.join(__dirname, '..', file), [], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  p.on('message', onMsg);
  return { post: m => p.connected && p.send(m), kill: () => p.kill(), onExit: f => p.on('exit', f) };
};

async function run(faults) {
  const rp = freePort(), va = freePort(), vb = freePort();
  const router = miniRouter({ port: rp, routes: [{ prefix: '9053', to: `127.0.0.1:${va}:vendA:pw` }, { prefix: '9054', to: `127.0.0.1:${vb}:vendB:pw` }], ...faults });
  const r = new RoutingRun(spawn);
  const done = new Promise(res => r.on('done', res));
  await r.start({ duration: 4, ramp: 0, dlr: true, dlrWait: 4, respTimeout: 5, text: 'Routing',
    vendors: [{ name: 'A', port: va, systemId: 'vendA', password: 'pw', prefixes: '9053', dlrDelay: 100 }, { name: 'B', port: vb, systemId: 'vendB', password: 'pw', prefixes: '9054', dlrDelay: 100 }],
    clients: [{ name: 'C1', host: '127.0.0.1', port: rp, systemId: 'c1', sessions: 2, window: 100, tps: 300, dst: '9053XXXXXXXX:70, 9054XXXXXXXX:30' },
              { name: 'C2', host: '127.0.0.1', port: rp, systemId: 'c2', sessions: 2, window: 100, tps: 300, dst: '9053XXXXXXXX:30, 9054XXXXXXXX:70' }] });
  const rep = await done; router.close();
  return { rep, router };
}

test('clean routing: every prefix at its vendor, nothing lost, DLRs back at the sender', async () => {
  const { rep } = await run({});
  assert.equal(rep.verdict, 'pass', JSON.stringify(rep.totals));
  assert.equal(rep.matrix.length, 4);
  for (const m of rep.matrix) {
    const k = m.prefix === '9053' ? 0 : 1;
    assert.equal(m.cells[k].n, m.accepted, `C${m.client} ${m.prefix} all at ${rep.vendors[k].name}`);
    assert.ok(!m.cells[1 - k] || m.cells[1 - k].n === 0);
  }
  const c1 = rep.matrix.filter(m => m.client === 1), share = c1.find(m => m.prefix === '9053').accepted / (c1[0].accepted + c1[1].accepted);
  assert.ok(Math.abs(share - 0.7) < 0.02, `70/30 mix: ${share}`);
  assert.equal(rep.totals.received, rep.totals.accepted);
});

test('faults are found and counted: misroutes, lost messages, DLRs at the wrong customer', async () => {
  const { rep, router } = await run({ misrouteEvery: 50, wrongDlrEvery: 40, dropEvery: 97 });
  assert.equal(rep.verdict, 'fail');
  assert.equal(rep.totals.misroute, router.stats.misrouted);
  assert.equal(rep.totals.lost, router.stats.dropped);
  assert.equal(rep.totals.wrongDlr, router.stats.wrongDlr);
  assert.ok(rep.totals.misroute > 0 && rep.totals.lost > 0 && rep.totals.wrongDlr > 0);
  assert.ok(rep.vendors.some(v => v.samples.length));
});

test('vendors started ahead stay up between tests; a wrong vendor login is reported', async () => {
  const rp = freePort(), va = freePort(), vb = freePort();
  const r = new RoutingRun(spawn);
  const vlog = []; r.on('vlog', m => vlog.push(m.msg.key));
  const V = [{ name: 'A', port: va, systemId: 'vendA', password: 'pw', prefixes: '9053', dlrDelay: 50 }, { name: 'B', port: vb, systemId: 'vendB', password: 'pw', prefixes: '9054', dlrDelay: 50 }];
  await r.startVendors({ vendors: V });
  assert.equal(r.vendorsUp, true);
  // A platform with the wrong password for B first, then the right one
  const bad = miniRouter({ port: freePort(), routes: [{ prefix: '9054', to: `127.0.0.1:${vb}:vendB:nope` }] });
  await new Promise(res => setTimeout(res, 800)); bad.close();
  assert.ok(vlog.some(k => /^Bind rejected/.test(k)), vlog.join(' | '));
  const router = miniRouter({ port: rp, routes: [{ prefix: '9053', to: `127.0.0.1:${va}:vendA:pw` }, { prefix: '9054', to: `127.0.0.1:${vb}:vendB:pw` }] });
  await router.ready;
  const procs = r.vendors.map(v => v.proc);
  const spec = { vendors: V, duration: 2, ramp: 0, dlr: true, dlrWait: 3, respTimeout: 5, text: 'Routing',
    clients: [{ name: 'C1', host: '127.0.0.1', port: rp, systemId: 'c1', sessions: 1, window: 50, tps: 200, dst: '9053XXXXXXXX, 9054XXXXXXXX' }] };
  for (let k = 0; k < 2; k++) {
    const done = new Promise(res => r.once('done', res));
    await r.start(spec);
    const rep = await done;
    assert.equal(rep.verdict, 'pass', JSON.stringify(rep.totals));
    assert.ok(rep.totals.received > 300 && rep.totals.received < 500, `counters start from zero each test: ${rep.totals.received}`);
  }
  assert.equal(r.vendorsUp, true, 'still up after the tests');
  assert.deepEqual(r.vendors.map(v => v.proc), procs, 'same vendor processes: the platform stayed bound');
  r.stopVendors(); router.close();
  assert.equal(r.vendorsUp, false);
});

test('content check: marker, text and data_coding per message, with an evidence CSV per vendor', async () => {
  const rp = freePort(), va = freePort(), vb = freePort(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-ev-'));
  const router = miniRouter({ port: rp, routes: [{ prefix: '9053', to: `127.0.0.1:${va}:vendA:pw` }, { prefix: '9054', to: `127.0.0.1:${vb}:vendB:pw` }], textEvery: 60, stripEvery: 70, dcsEvery: 80 });
  const r = new RoutingRun(spawn); r.evidenceDir = dir;
  const done = new Promise(res => r.on('done', res));
  await r.start({ duration: 3, ramp: 0, dlr: false, dlrWait: 1, respTimeout: 5, text: 'Routing check',
    vendors: [{ name: 'A', port: va, systemId: 'vendA', password: 'pw', prefixes: '9053' }, { name: 'B', port: vb, systemId: 'vendB', password: 'pw', prefixes: '9054' }],
    clients: [{ name: 'C1', host: '127.0.0.1', port: rp, systemId: 'c1', sessions: 1, window: 50, tps: 300, dst: '9053XXXXXXXX, 9054XXXXXXXX' }] });
  const rep = await done; router.close();
  const T = rep.totals, S = router.stats;
  assert.equal(rep.verdict, 'fail');
  assert.equal(T.textChanged, S.textChanged, 'text changed');
  assert.equal(T.unmarked, S.stripped, 'marker removed');
  assert.equal(T.dcsChanged, S.dcsChanged, 'data_coding changed');
  assert.equal(T.broken, 0);
  assert.equal(T.marked + T.unmarked, T.received);
  assert.deepEqual(rep.expected, { text: 'Routing check', dcs: 0 });
  assert.ok(rep.vendors.some(v => v.content.samples.some(x => x.kind === 'text')));
  let rows = 0;
  for (const v of rep.vendors) {
    const csv = zlib.gunzipSync(fs.readFileSync(path.join(dir, v.evidence.file))).toString().trim().split('\n');
    assert.match(csv[0], /^vendor,client,prefix,destination,source,vendor_message_id,marker/);
    assert.equal(csv.length - 1, v.evidence.rows);
    rows += v.evidence.rows;
  }
  assert.equal(rows, T.received, 'one row per message received');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('failover: one vendor taken down and brought back during the test', async () => {
  const rp = freePort(), va = freePort(), vb = freePort();
  const router = miniRouter({ port: rp, failover: true, routes: [{ prefix: '9053', to: `127.0.0.1:${va}:vendA:pw` }, { prefix: '9054', to: `127.0.0.1:${vb}:vendB:pw` }] });
  const r = new RoutingRun(spawn);
  const done = new Promise(res => r.on('done', res));
  await r.start({ duration: 8, ramp: 0, dlr: false, dlrWait: 1, respTimeout: 3, text: 'Failover',
    vendors: [{ name: 'A', port: va, systemId: 'vendA', password: 'pw', prefixes: '9053', backup: '9054' }, { name: 'B', port: vb, systemId: 'vendB', password: 'pw', prefixes: '9054', backup: '9053' }],
    clients: [{ name: 'C1', host: '127.0.0.1', port: rp, systemId: 'c1', sessions: 2, window: 50, tps: 300, dst: '9053XXXXXXXX, 9054XXXXXXXX' }] });
  await new Promise(res => setTimeout(res, 2500)); assert.equal(r.vendorDown(1), true);
  await new Promise(res => setTimeout(res, 2500)); assert.equal(r.vendorUp(1), true);
  const rep = await done; router.close();
  const o = rep.outages[0];
  assert.equal(rep.outages.length, 1);
  assert.equal(o.vendor, 'B'); assert.deepEqual(o.prefixes, ['9054']);
  assert.ok(o.failoverAfter != null && o.failoverAfter <= 2, `moved after ${o.failoverAfter}`);
  assert.deepEqual(o.takenBy, ['A']);
  assert.ok(o.deliveredElsewhere > 100, `${o.deliveredElsewhere} at A while B was down`);
  assert.ok(o.backAfter != null && o.backAfter <= 3, `back after ${o.backAfter}`);
  assert.equal(rep.totals.misroute, 0, 'failover traffic at the backup is not a misroute');
  assert.ok(rep.totals.failover > 100);
  assert.equal(rep.matrix.find(m => m.prefix === '9054').fo, rep.totals.failover);
});

test('per-message records: duplicate DLRs found per message, every submit and DLR in the CSV', async () => {
  const rp = freePort(), va = freePort(), vb = freePort(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-rec-'));
  const router = miniRouter({ port: rp, dupDlrEvery: 25, routes: [{ prefix: '9053', to: `127.0.0.1:${va}:vendA:pw` }, { prefix: '9054', to: `127.0.0.1:${vb}:vendB:pw` }] });
  const r = new RoutingRun(spawn); r.recordDir = dir;
  const done = new Promise(res => r.on('done', res));
  await r.start({ duration: 3, ramp: 0, dlr: true, dlrWait: 3, respTimeout: 5, text: 'Records',
    vendors: [{ name: 'A', port: va, systemId: 'vendA', password: 'pw', prefixes: '9053', dlrDelay: 100 }, { name: 'B', port: vb, systemId: 'vendB', password: 'pw', prefixes: '9054', dlrDelay: 100 }],
    clients: [{ name: 'C1', host: '127.0.0.1', port: rp, systemId: 'test-route-1', sessions: 2, window: 50, tps: 300, dst: '9053XXXXXXXX, 9054XXXXXXXX' },
              { name: 'C2', host: '127.0.0.1', port: rp, systemId: 'test-route-2', sessions: 2, window: 50, tps: 300, dst: '9053XXXXXXXX, 9054XXXXXXXX' }] });
  const rep = await done; router.close();
  const R = rep.clients.map(c => c.totals.records);
  assert.ok(R.every(x => x && x.run && !x.error), JSON.stringify(R));
  assert.equal(R[0].duplicateIds + R[1].duplicateIds, router.stats.dupDlr, 'every message that got a second DLR');
  assert.equal(R[0].extraDlrs + R[1].extraDlrs, router.stats.dupDlr);
  for (const [k, x] of R.entries()) {
    const T = rep.clients[k].totals;
    assert.equal(x.submits, T.sent); assert.equal(x.accepted, T.ok); assert.equal(x.dlrs, T.dlr);
    assert.equal(x.uniqueDlrs, T.ok); assert.equal(x.missing, 0); assert.equal(x.unmatched, 0);
    if (x.duplicateIds) { const e = x.examples[0]; assert.equal(e.n, 2); assert.equal(e.at.length, 2); assert.ok(e.sent && e.dst); }
  }
  const lines = zlib.gunzipSync(fs.readFileSync(path.join(dir, `${R[0].run}-w1-dlrs.csv.gz`))).toString().trim().split('\n');
  assert.equal(lines.length, R[0].dlrs);
  const f = lines[0].split(',');
  assert.match(f[0], /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/); assert.equal(f[1], 'test-route-1'); assert.ok(f[3], 'receipted_message_id'); assert.equal(f[6], 'DELIVRD');
  const dup = zlib.gunzipSync(fs.readFileSync(path.join(dir, `${R[0].run}-duplicates.csv.gz`))).toString().trim().split('\n').filter(Boolean);
  assert.equal(dup.length, R[0].duplicateIds);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('routing vendors keep pending DLRs on disk: stopped and started again, they still send them', async () => {
  const smpp = require('smpp');
  const va = freePort(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-state-'));
  const r = new RoutingRun(spawn); r.stateDir = dir;
  const spec = { vendors: [{ name: 'A', port: va, systemId: 'vendA', password: 'pw', prefixes: '9053', dlrDelay: 3000 }] };
  const gw = () => new Promise((res, rej) => {
    const s = smpp.connect({ url: `smpp://127.0.0.1:${va}`, auto_enquire_link_period: 0 }); s.on('error', () => {}); s.got = [];
    s.on('deliver_sm', p => { s.got.push(p.receipted_message_id); s.send(p.response()); });
    s.on('connect', () => s.bind_transceiver({ system_id: 'vendA', password: 'pw' }, p => p.command_status === 0 ? res(s) : rej(new Error('bind'))));
  });
  await r.startVendors(spec);
  let g = await gw();
  const ids = await Promise.all(Array.from({ length: 50 }, (_, i) => new Promise(res => g.submit_sm({ source_addr: 'T', destination_addr: '9053' + String(i).padStart(8, '0'), short_message: 'x', registered_delivery: 1 }, p => res(p.message_id)))));
  assert.equal(g.got.length, 0, 'DLRs not due yet');
  g.destroy(); r.stopVendors();                        // vendor process ends with 50 DLRs pending
  assert.ok(fs.readdirSync(dir).some(f => f === `dlr-queue-${va}.log`), 'journal written');
  await r.startVendors(spec);
  g = await gw();
  const end = Date.now() + 10000; while (g.got.length < 50 && Date.now() < end) await new Promise(res => setTimeout(res, 100));
  g.destroy(); r.stopVendors();
  assert.deepEqual([...new Set(g.got)].sort(), [...ids].sort(), 'every pending DLR sent after the restart, once');
  assert.equal(g.got.length, 50);
});

test('duplicate DLR variants through the platform: counted per variant at the vendor, status / done date changes found at the client', async () => {
  const rp = freePort(), va = freePort(), vb = freePort(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-dupv-'));
  const router = miniRouter({ port: rp, passVendorDups: true, routes: [{ prefix: '9053', to: `127.0.0.1:${va}:vendA:pw` }, { prefix: '9054', to: `127.0.0.1:${vb}:vendB:pw` }] });
  const r = new RoutingRun(spawn); r.recordDir = dir; r.evidenceDir = dir;
  const logs = []; r.on('phase', () => {});
  const done = new Promise(res => r.on('done', res));
  await assert.rejects(r.startVendors({ vendors: [{ name: 'A', port: va, systemId: 'vendA', prefixes: '9053', dupExact: 50, dupDone: 40, dupStatus: 20 }] }), /more than 100%/);
  await r.start({ duration: 3, ramp: 0, dlr: true, dlrWait: 5, respTimeout: 5, text: 'Dup',
    vendors: [{ name: 'A', port: va, systemId: 'vendA', password: 'pw', prefixes: '9053', dlrDelay: 100, dupExact: 10, dupDone: 10, dupStatus: 10, dupDelay: 300 },
              { name: 'B', port: vb, systemId: 'vendB', password: 'pw', prefixes: '9054', dlrDelay: 100 }],
    clients: [{ name: 'C1', host: '127.0.0.1', port: rp, systemId: 'c1', sessions: 2, window: 50, tps: 300, dst: '9053XXXXXXXX' }] });
  const rep = await done; router.close();
  const A = rep.vendors[0], S = A.dupStats, R = rep.clients[0].totals.records;
  assert.deepEqual(A.dupSettings, { exact: 10, done: 10, status: 10, after: 300 });
  assert.ok(S.confirmed.exact > 0 && S.confirmed.done > 0 && S.confirmed.status > 0, JSON.stringify(S));
  assert.equal(rep.vendors[1].dupExport, null, 'no file for a vendor without duplicates');
  const conf = S.confirmed.exact + S.confirmed.done + S.confirmed.status;
  assert.equal(R.extraDlrs, conf, 'every confirmed duplicate reached the client');
  assert.equal(R.statusChanged, S.confirmed.status);
  assert.equal(R.doneChanged, S.confirmed.done + S.confirmed.status);
  const rows = zlib.gunzipSync(fs.readFileSync(path.join(dir, A.dupExport.file))).toString().trim().split('\n');
  assert.equal(rows[0], 'vendor,message_id,variant,original_stat,original_err,original_done_date,duplicate_stat,duplicate_err,duplicate_done_date,sent_utc,confirmed_utc,system_id,session');
  assert.equal(rows.length - 1, conf); assert.equal(A.dupExport.rows, conf);
  const st = rows.slice(1).map(l => l.split(',')).find(f => f[2] === 'status');
  assert.deepEqual([st[3], st[4], st[6], st[7]], ['DELIVRD', '000', 'UNDELIV', '001']); assert.equal(st[0], 'A'); assert.equal(st[11], 'vendA');
  assert.ok(Number(st[8]) > Number(st[5]), 'done date later');
  assert.ok(rep.events.some(e => /dup exact 10% \/ done\+1m 10% \/ UNDELIV 10% after 300 ms/.test(e.p && e.p.dup || '')), 'settings in the events');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a client or vendor process that dies mid-test (e.g. out of memory) does not leave the test hanging', async () => {
  const rp = freePort(), va = freePort(), vb = freePort();
  const router = miniRouter({ port: rp, routes: [{ prefix: '9053', to: `127.0.0.1:${va}:vendA:pw` }, { prefix: '9054', to: `127.0.0.1:${vb}:vendB:pw` }] });
  const procs = []; const sp = (file, onMsg) => { const h = spawn(file, onMsg); procs.push({ file, h }); return h; };
  const r = new RoutingRun(sp);
  const done = new Promise(res => r.on('done', res));
  await r.start({ duration: 8, ramp: 0, dlr: true, dlrWait: 3, respTimeout: 5, text: 'Crash',
    vendors: [{ name: 'A', port: va, systemId: 'vendA', password: 'pw', prefixes: '9053', dlrDelay: 100 }, { name: 'B', port: vb, systemId: 'vendB', password: 'pw', prefixes: '9054', dlrDelay: 100 }],
    clients: [{ name: 'C1', host: '127.0.0.1', port: rp, systemId: 'c1', sessions: 1, window: 20, tps: 50, dst: '9053XXXXXXXX' },
              { name: 'C2', host: '127.0.0.1', port: rp, systemId: 'c2', sessions: 1, window: 20, tps: 50, dst: '9054XXXXXXXX' }] });
  await sleep(2000);
  procs.find(p => p.file === 'load-worker.js').h.kill();  // stands in for a crash: the process just ends
  procs.filter(p => p.file === 'mock-worker.js')[1].h.kill();
  const rep = await Promise.race([done, sleep(60000).then(() => null)]); router.close();
  assert.ok(rep, 'the test finished');  // client 2 keeps getting MSGQFUL for vendor B: it stops retrying after the grace period
  assert.ok(rep.events.some(e => /The client process ended/.test(e.text || '')), 'client crash in the events');
  assert.ok(rep.events.some(e => /B: the vendor process ended/.test(e.text || '')), 'vendor crash in the events');
});

test('vendor submit_sm errors: set per vendor, changed during the test, counted per status in the report', async () => {
  const rp = freePort(), va = freePort(), vb = freePort();
  const router = miniRouter({ port: rp, routes: [{ prefix: '9053', to: `127.0.0.1:${va}:vendA:pw` }, { prefix: '9054', to: `127.0.0.1:${vb}:vendB:pw` }] });
  const r = new RoutingRun(spawn);
  const done = new Promise(res => r.on('done', res));
  await r.start({ duration: 4, ramp: 0, dlr: false, dlrWait: 1, respTimeout: 3, text: 'Errors',
    vendors: [{ name: 'A', port: va, systemId: 'vendA', password: 'pw', prefixes: '9053', submitErr: { status: '0x00000008', pct: 100 } }, { name: 'B', port: vb, systemId: 'vendB', password: 'pw', prefixes: '9054' }],
    clients: [{ name: 'C1', host: '127.0.0.1', port: rp, systemId: 'c1', sessions: 2, window: 50, tps: 200, dst: '9053XXXXXXXX, 9054XXXXXXXX' }] });
  await new Promise(res => setTimeout(res, 2000)); assert.equal(r.vendorSubmitErr(0, null), true);
  const rep = await done; router.close();
  const A = rep.vendors.find(v => v.name === 'A').resp, B = rep.vendors.find(v => v.name === 'B').resp;
  assert.ok(A['0x00000008'] > 100 && A['0x00000000'] > 100, JSON.stringify(A));
  assert.deepEqual(Object.keys(B), ['0x00000000']);
  assert.equal(rep.vendors.find(v => v.name === 'A').received, A['0x00000000'], 'rejected submits are not received messages');
  assert.ok(rep.events.some(e => /submit_sm errors/.test(e.key) && e.p.what === 'off'));
});

test('failover after a reject: messages vendor A rejected (0x08) that arrive at B count as failover, without Backup for', async () => {
  const rp = freePort(), va = freePort(), vb = freePort();
  // The mini router sends 9053 to A and, when A rejects, the same submit to B
  const router = miniRouter({ port: rp, failoverOnError: true, routes: [{ prefix: '9053', to: `127.0.0.1:${va}:vendA:pw` }, { prefix: '9054', to: `127.0.0.1:${vb}:vendB:pw` }] });
  const r = new RoutingRun(spawn);
  const done = new Promise(res => r.on('done', res));
  await r.start({ duration: 3, ramp: 0, dlr: false, dlrWait: 2, respTimeout: 3, text: 'Failover',
    vendors: [{ name: 'A', port: va, systemId: 'vendA', password: 'pw', prefixes: '9053', submitErr: { status: 'SYSERR', pct: 30 } }, { name: 'B', port: vb, systemId: 'vendB', password: 'pw', prefixes: '9054' }],
    clients: [{ name: 'C1', host: '127.0.0.1', port: rp, systemId: 'c1', sessions: 2, window: 50, tps: 200, dst: '9053XXXXXXXX, 9054XXXXXXXX' }] });
  const rep = await done; router.close();
  const A = rep.vendors.find(v => v.name === 'A'), B = rep.vendors.find(v => v.name === 'B');
  const rejected = A.resp['0x00000008'];
  assert.ok(rejected > 50, JSON.stringify(A.resp));
  assert.equal(B.misroute, 0, 'none left as misroute');
  assert.equal(B.failover, rejected); assert.equal(B.failoverAfterReject, rejected);
});

test('routing test: long UCS-2 text in 3 parts, each vendor reassembles it and the text matches', async () => {
  const rp = freePort(), va = freePort(), vb = freePort();
  const router = miniRouter({ port: rp, routes: [{ prefix: '9053', to: `127.0.0.1:${va}:vendA:pw` }, { prefix: '9054', to: `127.0.0.1:${vb}:vendB:pw` }] });
  const r = new RoutingRun(spawn);
  const done = new Promise(res => r.on('done', res));
  await r.start({ duration: 3, ramp: 0, dlr: true, dlrWait: 3, respTimeout: 3, text: 'Merhaba ğüşıöç ĞÜŞİÖÇ dünya. '.repeat(6).slice(0, 150), multipart: 'udh',
    vendors: [{ name: 'A', port: va, systemId: 'vendA', password: 'pw', prefixes: '9053', dlrDelay: 100 }, { name: 'B', port: vb, systemId: 'vendB', password: 'pw', prefixes: '9054', dlrDelay: 100 }],
    clients: [{ name: 'C1', host: '127.0.0.1', port: rp, systemId: 'c1', sessions: 2, window: 30, tps: 60, dst: '9053XXXXXXXX, 9054XXXXXXXX' }] });
  const rep = await done; router.close();
  for (const v of rep.vendors) {
    assert.ok(v.multipart.reassembled > 10, JSON.stringify(v.multipart));
    assert.equal(v.multipart.textOk, v.multipart.reassembled); assert.equal(v.multipart.textBad, 0); assert.equal(v.multipart.dcsBadRoute, 0);
    assert.equal(v.multipart.parts, v.multipart.reassembled * 3);
  }
});

test('routing: every client binds before any traffic starts', async () => {
  const rp = freePort(), va = freePort();
  const router = miniRouter({ port: rp, routes: [{ prefix: '9053', to: `127.0.0.1:${va}:vendA:pw` }] });
  const r = new RoutingRun(spawn);
  const done = new Promise(res => r.on('done', res));
  await r.start({ duration: 2, ramp: 0, dlr: true, dlrWait: 2, respTimeout: 3, text: 'Sync',
    vendors: [{ name: 'A', port: va, systemId: 'vendA', password: 'pw', prefixes: '9053', dlrDelay: 50 }],
    clients: [1, 2, 3, 4].map(i => ({ name: 'test-route-' + i, host: '127.0.0.1', port: rp, systemId: 'c' + i, sessions: 2, window: 20, tps: 40, dst: '9053XXXXXXXX' })) });
  const rep = await done; router.close();
  const ev = rep.events.map(e => e.key + ' ' + JSON.stringify(e.p));
  const go = ev.findIndex(e => /clients bound; traffic starts/.test(e));
  assert.ok(go >= 0, ev.join(' | '));
  assert.ok(/"n":4,"all":4/.test(ev[go]));
  assert.equal(ev.slice(0, go).filter(e => /session\(s\) bound/.test(e)).length, 4, 'all four bound first');
  for (const c of rep.clients) assert.ok(c.totals.sent > 0);
});
