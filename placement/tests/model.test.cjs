const assert = require('node:assert/strict');
const M = require('../model.js');
let checks = 0;
const check = (name, fn) => { fn(); checks++; console.log('PASS', name); };

check('geometry for direct, set, and fully associative', () => {
  assert.deepEqual(M.geometry({ mapping: 'direct', lines: 4, blockSize: 4, ways: 2 }), { lines: 4, ways: 1, sets: 4, blockSize: 4, mapping: 'direct' });
  assert.deepEqual(M.geometry({ mapping: 'set', lines: 8, blockSize: 4, ways: 2 }), { lines: 8, ways: 2, sets: 4, blockSize: 4, mapping: 'set' });
  assert.deepEqual(M.geometry({ mapping: 'full', lines: 4, blockSize: 4, ways: 2 }), { lines: 4, ways: 4, sets: 1, blockSize: 4, mapping: 'full' });
});

check('direct mapping decodes block, set, tag, offset', () => {
  const d = M.decode(0x10, { mapping: 'direct', lines: 4, blockSize: 4, ways: 2 });
  assert.equal(d.block, 4);
  assert.equal(d.set, 0);
  assert.equal(d.tag, 1);
  assert.equal(d.offset, 0);
});

check('set associative decodes set and tag', () => {
  const d = M.decode(0x10, { mapping: 'set', lines: 4, blockSize: 4, ways: 2 });
  assert.equal(d.block, 4);
  assert.equal(d.set, 0);
  assert.equal(d.tag, 2);
  assert.equal(d.ways, 2);
  assert.equal(d.sets, 2);
});

check('fully associative has no index bits', () => {
  const d = M.decode(0x10, { mapping: 'full', lines: 4, blockSize: 4, ways: 2 });
  assert.equal(d.set, 0);
  assert.equal(d.tag, 4);
  assert.equal(d.sets, 1);
});

check('address bit fields for all three mappings', () => {
  const direct = M.bits(0x10, { mapping: 'direct', lines: 4, blockSize: 4, ways: 2 });
  assert.deepEqual([direct.tagBits, direct.indexBits, direct.offsetBits], [4, 2, 2]);
  assert.deepEqual([direct.tagBin, direct.indexBin, direct.offsetBin], ['0001', '00', '00']);
  const set = M.bits(0x10, { mapping: 'set', lines: 4, blockSize: 4, ways: 2 });
  assert.deepEqual([set.tagBits, set.indexBits, set.offsetBits], [5, 1, 2]);
  const full = M.bits(0x10, { mapping: 'full', lines: 4, blockSize: 4, ways: 2 });
  assert.deepEqual([full.tagBits, full.indexBits, full.offsetBits], [6, 0, 2]);
  assert.equal(full.indexBin, '');
});

check('empty cache has the right number of invalid lines', () => {
  const cache = M.emptyCache({ mapping: 'direct', lines: 8, blockSize: 4, ways: 2 });
  assert.equal(cache.length, 8);
  assert.equal(cache.every((line) => line.valid === false && line.dirty === false), true);
});

check('direct placement fills line 0 and sets valid, tag, data', () => {
  const config = { mapping: 'direct', lines: 4, blockSize: 4, ways: 2 };
  const cache = M.emptyCache(config);
  const d = M.decode(0x00, config);
  const r = M.place(cache, config, d, '1A 2B 3C 4D');
  assert.equal(r.line, 0);
  assert.equal(r.hit, false);
  assert.equal(r.evicted, null);
  assert.equal(cache[0].valid, true);
  assert.equal(cache[0].tag, 0);
  assert.equal(cache[0].block, 0);
  assert.equal(cache[0].data, '1A 2B 3C 4D');
  assert.equal(cache[0].dirty, false);
});

check('direct conflict evicts the old block', () => {
  const config = { mapping: 'direct', lines: 4, blockSize: 4, ways: 2 };
  const cache = M.emptyCache(config);
  M.place(cache, config, M.decode(0x00, config), 'AA AA AA AA');
  const r = M.place(cache, config, M.decode(0x10, config), 'BB BB BB BB');
  assert.equal(r.line, 0);
  assert.equal(r.evicted.block, 0);
  assert.equal(r.evicted.tag, 0);
  assert.equal(cache[0].block, 4);
  assert.equal(cache[0].tag, 1);
});

check('a repeated block is a hit and keeps the line', () => {
  const config = { mapping: 'direct', lines: 4, blockSize: 4, ways: 2 };
  const cache = M.emptyCache(config);
  M.place(cache, config, M.decode(0x00, config), 'AA AA AA AA');
  const r = M.place(cache, config, M.decode(0x00, config), 'AA AA AA AA');
  assert.equal(r.hit, true);
  assert.equal(r.evicted, null);
  assert.equal(cache.filter((line) => line.valid).length, 1);
});

check('2-way set places two blocks in the same set', () => {
  const config = { mapping: 'set', lines: 4, blockSize: 4, ways: 2 };
  const cache = M.emptyCache(config);
  const a = M.place(cache, config, M.decode(0x00, config), 'A0 A0 A0 A0');
  const b = M.place(cache, config, M.decode(0x10, config), 'B0 B0 B0 B0');
  assert.equal(a.line, 0);
  assert.equal(b.line, 1);
  assert.equal(cache[0].tag, 0);
  assert.equal(cache[1].tag, 2);
  assert.equal(cache.filter((line) => line.valid).length, 2);
});

check('2-way set evicts when both ways in the set are full', () => {
  const config = { mapping: 'set', lines: 4, blockSize: 4, ways: 2 };
  const cache = M.emptyCache(config);
  M.place(cache, config, M.decode(0x00, config), 'A0 A0 A0 A0');
  M.place(cache, config, M.decode(0x10, config), 'B0 B0 B0 B0');
  const r = M.place(cache, config, M.decode(0x20, config), 'C0 C0 C0 C0');
  assert.equal(r.line, 0);
  assert.equal(r.replaced, true);
  assert.equal(r.evicted.block, 0);
  assert.equal(cache[0].block, 8);
  assert.equal(cache[0].tag, 4);
});

check('fully associative places anywhere and hits by tag', () => {
  const config = { mapping: 'full', lines: 4, blockSize: 4, ways: 2 };
  const cache = M.emptyCache(config);
  const a = M.place(cache, config, M.decode(0x00, config), 'A0 A0 A0 A0');
  const b = M.place(cache, config, M.decode(0x10, config), 'B0 B0 B0 B0');
  const c = M.place(cache, config, M.decode(0x08, config), 'C0 C0 C0 C0');
  assert.deepEqual([a.line, b.line, c.line], [0, 1, 2]);
  const hit = M.place(cache, config, M.decode(0x10, config), 'B0 B0 B0 B0');
  assert.equal(hit.hit, true);
  assert.equal(hit.line, 1);
});

check('locate reports the next empty way and the replacement state', () => {
  const config = { mapping: 'set', lines: 4, blockSize: 4, ways: 2 };
  const cache = M.emptyCache(config);
  const d = M.decode(0x00, config);
  let loc = M.locate(cache, config, d);
  assert.equal(loc.line, 0);
  assert.equal(loc.empty, 0);
  M.place(cache, config, d, 'A0 A0 A0 A0');
  loc = M.locate(cache, config, M.decode(0x10, config));
  assert.equal(loc.line, 1);
  assert.equal(loc.empty, 1);
  M.place(cache, config, M.decode(0x10, config), 'B0 B0 B0 B0');
  loc = M.locate(cache, config, M.decode(0x20, config));
  assert.equal(loc.replacement, true);
  assert.equal(loc.hit, false);
});

check('data generation and normalization follow the block size', () => {
  const data = M.makeData(0x10, 4);
  assert.match(data, /^[0-9A-F]{2} [0-9A-F]{2} [0-9A-F]{2} [0-9A-F]{2}$/);
  assert.equal(M.makeData(0x10, 4), data);
  assert.equal(M.normalizeData('1a 2b', 4, 0), '1A 2B 00 00');
  assert.equal(M.normalizeData('1A2B3C4D5E', 4, 0), '1A 2B 3C 4D');
  assert.equal(M.normalizeData('', 4, 0), M.makeData(0, 4));
});

check('request and address parsing rejects bad input', () => {
  assert.deepEqual(M.parseRequests('0x00, 16, 0x08'), [0, 16, 8]);
  assert.throws(() => M.parseRequests(''));
  assert.throws(() => M.parseRequests('0x100'));
  assert.throws(() => M.parseRequests('hello'));
  assert.equal(M.parseAddress('0x1C'), 28);
  assert.throws(() => M.parseAddress('256'));
});

check('invalid geometry is rejected', () => {
  assert.throws(() => M.geometry({ mapping: 'direct', lines: 3, blockSize: 4, ways: 2 }));
  assert.throws(() => M.geometry({ mapping: 'set', lines: 4, blockSize: 4, ways: 3 }));
  assert.throws(() => M.geometry({ mapping: 'direct', lines: 4, blockSize: 3, ways: 2 }));
  assert.throws(() => M.decode(256, { mapping: 'direct', lines: 4, blockSize: 4, ways: 2 }));
});

console.log(`${checks} model test groups passed.`);
