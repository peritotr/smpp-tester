// Per-message records summary: the same answer whether the run is checked in memory or spread over bucket files
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib');
const { summarize, HEADERS } = require('../records');

function makeRun(dir, run, { decimal = false } = {}) {
  const sub = [], dlr = []; const t = i => new Date(1765000000000 + i).toISOString();
  for (let i = 0; i < 6000; i++) {
    const hexId = (0x1000000 + i).toString(16).toUpperCase(), status = i % 97 === 0 ? '0x00000058' : '0x00000000';
    sub.push([t(i), 'c1', 1 + (i % 4), '4477' + i, hexId, t(i + 5), status, i].join(','));
    if (status !== '0x00000000') continue;
    const rid = decimal ? String(parseInt(hexId, 16)) : (i % 3 ? hexId : hexId.toLowerCase());
    if (i % 50 === 7) continue;                                                     // never gets a DLR
    dlr.push([t(i + 900), 'c1', 1, rid, rid, 2, 'DELIVRD', '000', '2612061200', '2612061201', '4477' + i, 'T', i].join(','));
    if (i % 40 === 3) dlr.push([t(i + 1900), 'c1', 2, rid, rid, 2, 'DELIVRD', '000', '2612061200', '2612061201', '4477' + i, 'T', i].join(','));       // exact duplicate
    if (i % 70 === 5) dlr.push([t(i + 2900), 'c1', 2, rid, rid, 5, 'UNDELIV', '001', '2612061200', '2612061202', '4477' + i, 'T', i].join(','));       // status and done date change
  }
  for (let i = 0; i < 25; i++) dlr.push([t(i), 'c1', 1, 'NOPE' + i, '', 2, 'DELIVRD', '000', '', '', '', '', i].join(','));                          // matches nothing
  // two worker files per kind, like a run over two threads
  for (const [kind, lines] of [['submits', sub], ['dlrs', dlr]]) {
    const h = Math.ceil(lines.length / 2);
    fs.writeFileSync(path.join(dir, `${run}-w1-${kind}.csv.gz`), zlib.gzipSync(lines.slice(0, h).join('\n') + '\n'));
    fs.writeFileSync(path.join(dir, `${run}-w2-${kind}.csv.gz`), zlib.gzipSync(lines.slice(h).join('\n') + '\n'));
  }
}
const lines = (dir, run, kind) => zlib.gunzipSync(fs.readFileSync(path.join(dir, `${run}-${kind}.csv.gz`))).toString().trim().split('\n').filter(Boolean).sort();
const strip = r => { const { examples, buckets, ...rest } = r; return rest; };

for (const decimal of [false, true]) {
  test(`bucketed summary equals the in-memory one${decimal ? ' (decimal ids in DLRs)' : ''}`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-'));
    makeRun(dir, 'A', { decimal }); makeRun(dir, 'B', { decimal });
    const a = await summarize(dir, 'A', { dlr: true, rows: { submits: 6000, dlrs: 6000 } });
    const b = await summarize(dir, 'B', { dlr: true, rows: { submits: 6000, dlrs: 6000 }, bucketRows: 700 });
    assert.equal(a.buckets, 1); assert.equal(b.buckets, 9);
    assert.deepEqual({ ...strip(b), run: 'A' }, strip(a));
    assert.ok(a.duplicateIds > 100 && a.statusChanged > 50 && a.missing > 50 && a.unmatched === 25, JSON.stringify(strip(a)));
    for (const k of ['duplicates', 'missing', 'unmatched']) assert.deepEqual(lines(dir, 'B', k), lines(dir, 'A', k), k);
    assert.ok(!fs.existsSync(path.join(dir, 'B-tmp')), 'bucket files removed');
    fs.rmSync(dir, { recursive: true, force: true });
  });
}
