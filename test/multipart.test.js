// Long messages: split into parts (UDH 8/16-bit, SAR TLVs) or sent as message_payload; the vendor puts them back together.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startVendor, runLoad, freePort, sleep } = require('./helpers');
const { splitParts } = require('../load-engine');
const smpp = require('smpp');

const BASE = { src: 'TEST', srcTon: 5, srcNpi: 0, dst: '4477009XXXXX', dstTon: 1, dstNpi: 1, encoding: 'auto', dlr: true, dlrWait: 3, respTimeout: 5, ramp: 0, sessions: 2, window: 30, tps: 60 };
const cfg = port => ({ host: '127.0.0.1', port, bindMode: 'trx', connectTimeout: 2 });
const waitFor = async (f, ms = 5000) => { for (let i = 0; i < ms / 100 && !f(); i++) await sleep(100); };
const GSM400 = 'The quick brown fox jumps over the lazy dog 0123456789. '.repeat(8).slice(0, 400);
const UCS150 = 'Merhaba ğüşıöç ĞÜŞİÖÇ dünya. '.repeat(6).slice(0, 150);

test('splitting: limits, extension characters and surrogate pairs stay whole, the marker stays in the last part', () => {
  assert.equal(splitParts('a'.repeat(160), '', 'gsm7', 'udh').length, 1);
  assert.equal(splitParts('a'.repeat(161), '', 'gsm7', 'udh').length, 2);
  assert.equal(splitParts(GSM400, '', 'gsm7', 'udh').length, 3);
  assert.equal(splitParts('ş'.repeat(70), '', 'ucs2', 'udh').length, 1);
  assert.equal(splitParts('ş'.repeat(71), '', 'ucs2', 'udh').length, 2);
  assert.equal(splitParts(UCS150, '', 'ucs2', 'udh').length, 3);
  // € is 2 septets: 152 a + € does not fit 153, so € opens part 2
  let P = splitParts('a'.repeat(152) + '€' + 'b'.repeat(10), '', 'gsm7', 'udh');
  assert.equal(P[0], 'a'.repeat(152)); assert.ok(P[1].startsWith('€'));
  // 16-bit reference: 152 septets per part
  assert.equal(splitParts('a'.repeat(153 * 2), '', 'gsm7', 'udh16').length, 3);
  // A surrogate pair (😀) is 4 bytes and never split: 66 ş (132 bytes) + 😀 does not fit 134
  P = splitParts('ş'.repeat(66) + '😀' + 'x'.repeat(10), '', 'ucs2', 'udh');
  assert.equal(P[0], 'ş'.repeat(66)); assert.ok(P[1].startsWith('😀'));
  P = splitParts('a'.repeat(150), ' #T' + '0'.repeat(20), 'gsm7', 'udh');
  assert.equal(P.length, 2); assert.ok(P[1].endsWith('#T' + '0'.repeat(20)) && P[1].includes(' #T'));
  assert.deepEqual(splitParts(GSM400, '', 'gsm7', 'payload'), [GSM400]);
});

for (const [name, text, enc, mode, parts, dcs] of [
  ['GSM-7, 400 characters, UDH 8-bit', GSM400, 'auto', 'udh', 3, 0],
  ['UCS-2, 150 characters with Turkish letters, UDH 8-bit', UCS150, 'auto', 'udh', 3, 8],
  ['GSM-7, UDH 16-bit', GSM400, 'gsm7', 'udh16', 3, 0],
  ['UCS-2, SAR TLVs', UCS150, 'ucs2', 'sar', 3, 8],
]) test(`${name}: ${parts} parts per message, reassembled by the vendor`, async t => {
  const port = freePort();
  const v = await startVendor({ port, dlrDelay: 100, metricsPort: 0 });
  t.after(() => v.kill());
  const r = await runLoad(cfg(port), { ...BASE, text, encoding: enc, multipart: mode, total: 40, e2e: true });
  const T = r.done.totals;
  assert.equal(T.msgs, 40); assert.equal(T.sent, 40 * parts); assert.equal(T.ok, 40 * parts); assert.equal(T.partsPerMsg, parts);
  assert.equal(T.dataCoding, dcs);
  assert.equal(T.dlr, 40 * parts, 'one DLR per part from this vendor');
  await waitFor(() => v.stats && v.stats.multipart && v.stats.multipart.reassembled === 40);
  const M = v.stats.multipart;
  assert.equal(M.parts, 40 * parts); assert.equal(M.reassembled, 40); assert.equal(M.dupParts, 0); assert.equal(M.outOfOrder, 0); assert.equal(M.dcsOk, 40); assert.equal(M.open, 0);
  assert.equal(v.stats.e2e.n, 40, 'the marker is found in every reassembled message');
});

test('message_payload: one submit_sm with the whole text, sm_length 0', async t => {
  const port = freePort();
  const v = await startVendor({ port, dlrDelay: 50, metricsPort: 0 });
  t.after(() => v.kill());
  const r = await runLoad(cfg(port), { ...BASE, text: UCS150, multipart: 'payload', total: 20, e2e: true });
  assert.equal(r.done.totals.sent, 20); assert.equal(r.done.totals.msgs, 20); assert.equal(r.done.totals.dlr, 20);
  await waitFor(() => v.stats && v.stats.e2e.n === 20);
  assert.equal(v.stats.multipart.parts, 0);
});

test('vendor flags duplicate, out-of-order and missing parts', async t => {
  const port = freePort();
  const v = await startVendor({ port, dlrDelay: 50, metricsPort: 0 });
  t.after(() => v.kill());
  const s = smpp.connect({ url: `smpp://127.0.0.1:${port}` });
  await new Promise(res => s.on('connect', () => s.bind_transceiver({ system_id: 'x', password: 'x' }, res)));
  const part = (ref, total, seq, txt) => new Promise(res => s.submit_sm({ destination_addr: '4477', esm_class: 0x40, short_message: Buffer.concat([Buffer.from([5, 0, 3, ref, total, seq]), Buffer.from(txt)]) }, res));
  await part(1, 3, 2, 'b'); await part(1, 3, 1, 'a'); await part(1, 3, 1, 'a'); await part(1, 3, 3, 'c'); // out of order + duplicate
  await part(2, 2, 1, 'x'); // never completed
  s.close();
  await waitFor(() => v.stats && v.stats.multipart && v.stats.multipart.reassembled === 1);
  const M = v.stats.multipart;
  assert.equal(M.reassembled, 1); assert.equal(M.dupParts, 1); assert.ok(M.outOfOrder >= 1); assert.equal(M.open, 1);
});


test('per-message records: DLRs per long message, and messages with missing part DLRs', async t => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const port = freePort(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smpp-mp-'));
  // DLRs after 0.5–15.5 s and only 1 s of waiting: some parts' DLRs come too late
  const v = await startVendor({ port, dlrDelay: 8000, dlrDelayMode: 'uniform', dlrDelaySpread: 7500, metricsPort: 0 });
  t.after(() => v.kill());
  const r = await runLoad(cfg(port), { ...BASE, text: GSM400, total: 60, e2e: true, record: true, recordDir: dir, dlrWait: 1 });
  const S = r.done.totals.records;
  assert.ok(S && S.multipart, JSON.stringify(r.done.totals.records));
  const M = S.multipart;
  assert.equal(M.messages, 60); assert.equal(M.parts, 180); assert.equal(M.partsAccepted, 180);
  assert.equal(M.allPartsDlr + M.someMissing + M.noDlr, 60);
  assert.ok(M.someMissing > 0 && M.allPartsDlr > 0, JSON.stringify(M));
  assert.equal(M.partsWithDlr, r.done.totals.dlr);
  assert.equal(Object.values(M.dlrsPerMessage).reduce((a, b) => a + b, 0), 60);
});

test('worker threads: messages and parts add up across workers', async t => {
  const port = freePort();
  const v = await startVendor({ port, dlrDelay: 50, metricsPort: 0 });
  t.after(() => v.kill());
  const r = await runLoad(cfg(port), { ...BASE, text: GSM400, workers: 2, sessions: 4, tps: 120, total: 40, e2e: true });
  const T = r.done.totals;
  assert.equal(T.workers, 2); assert.equal(T.msgs, 40); assert.equal(T.sent, 120); assert.equal(T.partsPerMsg, 3);
  await waitFor(() => v.stats && v.stats.multipart && v.stats.multipart.reassembled === 40);
  assert.equal(v.stats.multipart.reassembled, 40); assert.equal(v.stats.multipart.dupParts, 0);
});
