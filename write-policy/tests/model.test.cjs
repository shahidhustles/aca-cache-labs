const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const M = require('../model.js');

let checks = 0;
const check = (name, fn) => {
  fn();
  checks++;
  console.log('PASS', name);
};

const config = (overrides = {}) => ({
  lines: 4,
  blockSize: 4,
  associativity: 'direct',
  ...overrides,
});

const flatMemory = () => Array.from({ length: 256 }, (_, i) => i & 0xff);
const kinds = (tx) => tx.steps.map((step) => step.kind);
const defaultTrace = [
  { op: 'W', address: 0x00, value: 0xaa },
  { op: 'R', address: 0x00 },
  { op: 'W', address: 0x00, value: 0xab },
  { op: 'W', address: 0x04, value: 0xbb },
  { op: 'R', address: 0x04 },
  { op: 'W', address: 0x10, value: 0xcc },
  { op: 'R', address: 0x10 },
  { op: 'W', address: 0x08, value: 0xdd },
];

check('geometry supports direct, 2-way, 4-way, and fully associative', () => {
  const direct = M.geometry(config());
  assert.deepEqual([direct.ways, direct.sets, direct.blockSize], [1, 4, 4]);
  const twoWay = M.geometry(config({ lines: 4, associativity: '2-way' }));
  assert.deepEqual([twoWay.ways, twoWay.sets], [2, 2]);
  const fourWay = M.geometry(config({ lines: 8, associativity: '4-way' }));
  assert.deepEqual([fourWay.ways, fourWay.sets], [4, 2]);
  const full = M.geometry(config({ lines: 4, associativity: 'full' }));
  assert.deepEqual([full.ways, full.sets], [4, 1]);
  assert.equal(full.fullEquivalent, true);
});

check('address decode and bit split for direct, set, and full geometry', () => {
  const direct = M.bits(0x10, config());
  assert.deepEqual([direct.block, direct.set, direct.tag, direct.offset], [4, 0, 1, 0]);
  assert.deepEqual([direct.tagBits, direct.indexBits, direct.offsetBits], [4, 2, 2]);

  const twoWay = M.bits(0x10, config({ associativity: '2-way' }));
  assert.deepEqual([twoWay.block, twoWay.set, twoWay.tag], [4, 0, 2]);
  assert.deepEqual([twoWay.tagBits, twoWay.indexBits], [5, 1]);

  const fourWay = M.bits(0x10, config({ lines: 8, associativity: '4-way' }));
  assert.deepEqual([fourWay.block, fourWay.set, fourWay.tag], [4, 0, 2]);
  assert.deepEqual([fourWay.tagBits, fourWay.indexBits], [5, 1]);

  const full = M.bits(0x10, config({ associativity: 'full' }));
  assert.deepEqual([full.set, full.tag, full.indexBits], [0, 4, 0]);
  assert.equal(full.indexBin, '');
});

check('2-way and 4-way caches have the right line table shape', () => {
  const two = M.emptyCache(config({ associativity: '2-way' }));
  assert.equal(two.length, 4);
  assert.deepEqual(two.map((line) => [line.set, line.way]), [[0, 0], [0, 1], [1, 0], [1, 1]]);
  const four = M.emptyCache(config({ lines: 8, associativity: '4-way' }));
  assert.equal(four.length, 8);
  assert.deepEqual(four.map((line) => [line.set, line.way]), [
    [0, 0], [0, 1], [0, 2], [0, 3],
    [1, 0], [1, 1], [1, 2], [1, 3],
  ]);
  assert.equal(four.every((line) => !line.valid && !line.dirty), true);
});

check('all four pairings run the default trace and differ visibly', () => {
  const results = {};
  for (const hitPolicy of M.HIT_POLICIES) {
    for (const missPolicy of M.MISS_POLICIES) {
      results[`${hitPolicy}|${missPolicy}`] = M.runTrace({
        config: config(),
        hitPolicy,
        missPolicy,
        trace: defaultTrace,
        memory: flatMemory(),
      });
    }
  }
  assert.equal(Object.keys(results).length, 4);

  const wtWa = results['write-through|write-allocate'];
  const wtNwa = results['write-through|no-write-allocate'];
  const wbWa = results['write-back|write-allocate'];
  const wbNwa = results['write-back|no-write-allocate'];

  // Write-through keeps every line clean, and every write reaches memory.
  for (const result of [wtWa, wtNwa]) {
    assert.equal(result.cache.every((line) => !line.dirty), true);
    assert.equal(result.counters.dirtyWritebacks, 0);
    assert.equal(result.counters.bytesWritten, 5);
    assert.equal(result.counters.memoryWrites, 5);
    assert.equal(result.memory[0], 0xab);
    assert.equal(result.memory[4], 0xbb);
    assert.equal(result.memory[0x10], 0xcc);
    assert.equal(result.memory[0x08], 0xdd);
  }
  assert.equal(wtWa.counters.blockFetches, 4);
  assert.equal(wtWa.counters.bytesFetched, 16);
  assert.equal(wtNwa.counters.blockFetches, 3);
  assert.equal(wtNwa.counters.bytesFetched, 12);

  // Write allocate fetches on a write miss; no-write allocate bypasses.
  assert.equal(kinds(wtWa.transactions[0]).includes('fetch'), true);
  assert.equal(kinds(wtWa.transactions[3]).includes('fetch'), true);
  assert.equal(kinds(wtNwa.transactions[0]).includes('write-around'), true);
  assert.equal(kinds(wtNwa.transactions[0]).includes('fetch'), false);
  assert.equal(kinds(wtNwa.transactions[3]).includes('write-around'), true);
  assert.equal(kinds(wtNwa.transactions[4]).includes('fetch'), true);
  assert.equal(kinds(wtWa.transactions[7]).includes('fetch'), true);
  assert.equal(kinds(wtNwa.transactions[7]).includes('write-around'), true);

  // Write-back defers writes until eviction.
  assert.equal(wbWa.counters.blockFetches, 4);
  assert.equal(wbWa.counters.memoryReads, 4);
  assert.equal(wbWa.counters.memoryWrites, 1);
  assert.equal(wbWa.counters.dirtyWritebacks, 1);
  assert.equal(wbWa.counters.bytesFetched, 16);
  assert.equal(wbWa.counters.bytesWritten, 4);
  assert.deepEqual(wbWa.memory.slice(0, 4), [0xab, 0x01, 0x02, 0x03]);
  assert.equal(wbWa.memory[0x10], 0x10); // CC is still only in the cache.
  assert.equal(wbWa.memory[0x08], 0x08); // DD is still only in the cache.
  assert.equal(wbWa.cache[0].dirty, true);
  assert.equal(wbWa.cache[1].dirty, true);
  assert.equal(wbWa.cache[2].dirty, true);

  // In WB + NWA the dirty line comes from a write hit, not a write miss;
  // a later read miss evicts and flushes it.
  assert.equal(wbNwa.counters.blockFetches, 3);
  assert.equal(wbNwa.counters.memoryReads, 3);
  assert.equal(wbNwa.counters.memoryWrites, 5);
  assert.equal(wbNwa.counters.dirtyWritebacks, 1);
  assert.equal(wbNwa.counters.bytesFetched, 12);
  assert.equal(wbNwa.counters.bytesWritten, 8);
  assert.deepEqual(wbNwa.memory.slice(0, 4), [0xab, 0x01, 0x02, 0x03]);
  assert.equal(wbNwa.memory[4], 0xbb);
  assert.equal(wbNwa.memory[0x10], 0xcc);
  assert.equal(wbNwa.memory[0x08], 0xdd);
  assert.equal(wbNwa.cache[0].dirty, false);
  assert.equal(kinds(wbNwa.transactions[5]).includes('writeback'), false);
  assert.equal(kinds(wbNwa.transactions[6]).includes('writeback'), true);

  const signatures = new Set(Object.values(results).map((result) => JSON.stringify({
    cache: result.cache.map((line) => [line.valid, line.dirty, line.block, line.data]),
    counters: result.counters,
  })));
  assert.equal(signatures.size, 4, 'each pairing should end in a distinct cache/traffic state');
});

check('write-through updates memory on every write hit', () => {
  const result = M.runTrace({
    config: config(),
    hitPolicy: 'write-through',
    missPolicy: 'write-allocate',
    trace: [
      { op: 'W', address: 0x00, value: 0xaa },
      { op: 'W', address: 0x00, value: 0xab },
    ],
    memory: flatMemory(),
  });
  assert.equal(result.memory[0], 0xab);
  assert.equal(result.counters.memoryWrites, 2);
  assert.equal(result.counters.bytesWritten, 2);
  assert.equal(result.transactions[1].steps.some((step) => step.kind === 'write-through'), true);
  assert.equal(result.cache[0].dirty, false);
});

check('write-back defers the memory update until the line is evicted', () => {
  const deferred = M.runTrace({
    config: config(),
    hitPolicy: 'write-back',
    missPolicy: 'write-allocate',
    trace: [
      { op: 'W', address: 0x00, value: 0xaa },
      { op: 'W', address: 0x00, value: 0xab },
    ],
    memory: flatMemory(),
  });
  assert.equal(deferred.memory[0], 0x00);
  assert.equal(deferred.memory[1], 0x01);
  assert.equal(deferred.counters.memoryWrites, 0);
  assert.equal(deferred.counters.bytesWritten, 0);
  assert.equal(deferred.counters.dirtyWritebacks, 0);
  assert.equal(deferred.cache[0].valid, true);
  assert.equal(deferred.cache[0].dirty, true);
  assert.equal(deferred.cache[0].data[0], 0xab);

  const evicted = M.runTrace({
    config: config(),
    hitPolicy: 'write-back',
    missPolicy: 'write-allocate',
    trace: [
      { op: 'W', address: 0x00, value: 0xaa },
      { op: 'W', address: 0x00, value: 0xab },
      { op: 'W', address: 0x10, value: 0xcc },
    ],
    memory: flatMemory(),
  });
  assert.deepEqual(evicted.memory.slice(0, 4), [0xab, 0x01, 0x02, 0x03]);
  assert.equal(evicted.counters.dirtyWritebacks, 1);
  assert.equal(evicted.counters.memoryWrites, 1);
  assert.equal(evicted.counters.bytesWritten, 4);
});

check('write allocate fetches the whole block before writing', () => {
  const result = M.runTrace({
    config: config(),
    hitPolicy: 'write-back',
    missPolicy: 'write-allocate',
    trace: [{ op: 'W', address: 0x04, value: 0xbb }],
    memory: flatMemory(),
  });
  const tx = result.transactions[0];
  const stepKinds = kinds(tx);
  assert.deepEqual(stepKinds.slice(0, 4), ['lookup', 'fetch', 'fill', 'write-hit']);
  assert.equal(tx.counters.blockFetches, 1);
  assert.equal(tx.counters.memoryReads, 1);
  assert.equal(tx.counters.bytesFetched, 4);
  assert.equal(tx.counters.memoryWrites, 0);
  assert.equal(result.cache[1].valid, true);
  assert.equal(result.cache[1].dirty, true);
  assert.equal(result.cache[1].data[0], 0xbb);
  assert.equal(result.memory[0x04], 0x04);
  assert.deepEqual(tx.steps.find((step) => step.kind === 'fetch').data, [0x04, 0x05, 0x06, 0x07]);
});

check('no-write allocate bypasses the cache without creating a valid line', () => {
  const result = M.runTrace({
    config: config(),
    hitPolicy: 'write-back',
    missPolicy: 'no-write-allocate',
    trace: [{ op: 'W', address: 0x04, value: 0xbb }],
    memory: flatMemory(),
  });
  const tx = result.transactions[0];
  assert.deepEqual(kinds(tx), ['lookup', 'write-around', 'complete']);
  assert.equal(tx.counters.blockFetches, 0);
  assert.equal(tx.counters.memoryReads, 0);
  assert.equal(tx.counters.memoryWrites, 1);
  assert.equal(tx.counters.bytesWritten, 1);
  assert.equal(tx.counters.dirtyWritebacks, 0);
  assert.equal(result.memory[0x04], 0xbb);
  assert.equal(result.cache.filter((line) => line.valid).length, 0);
  const bypass = tx.steps.find((step) => step.kind === 'write-around');
  assert.equal(bypass.path, 'bypass');
  assert.equal(bypass.nodes.includes('memory'), true);
});

check('dirty eviction writes the full block, including untouched bytes', () => {
  const result = M.runTrace({
    config: config(),
    hitPolicy: 'write-back',
    missPolicy: 'write-allocate',
    trace: [
      { op: 'W', address: 0x00, value: 0xaa },
      { op: 'W', address: 0x10, value: 0xbb },
    ],
    memory: flatMemory(),
  });
  const tx = result.transactions[1];
  assert.equal(kinds(tx).includes('writeback'), true);
  const writeback = tx.steps.find((step) => step.kind === 'writeback');
  assert.deepEqual(writeback.data, [0xaa, 0x01, 0x02, 0x03]);
  assert.deepEqual(writeback.range, { start: 0, length: 4 });
  assert.deepEqual(result.memory.slice(0, 4), [0xaa, 0x01, 0x02, 0x03]);
  assert.equal(result.counters.dirtyWritebacks, 1);
  assert.equal(result.counters.bytesWritten, 4);
  assert.equal(result.cache[0].block, 4);
  assert.equal(result.cache[0].dirty, true);
});

check('byte writes persist and reads return the cached value', () => {
  const wb = M.runTrace({
    config: config(),
    hitPolicy: 'write-back',
    missPolicy: 'write-allocate',
    trace: [
      { op: 'W', address: 0x00, value: 0xaa },
      { op: 'R', address: 0x00 },
    ],
    memory: flatMemory(),
  });
  const readHit = wb.transactions[1].steps.find((step) => step.kind === 'read-hit');
  assert.equal(readHit.value, 0xaa);
  assert.equal(wb.memory[0], 0x00);

  const wt = M.runTrace({
    config: config(),
    hitPolicy: 'write-through',
    missPolicy: 'write-allocate',
    trace: [
      { op: 'W', address: 0x00, value: 0xaa },
      { op: 'R', address: 0x00 },
    ],
    memory: flatMemory(),
  });
  assert.equal(wt.memory[0], 0xaa);
  assert.equal(wt.transactions[1].steps.find((step) => step.kind === 'read-hit').value, 0xaa);
});

check('2-way associativity fills ways and LRU evicts the older line', () => {
  const result = M.runTrace({
    config: config({ associativity: '2-way' }),
    hitPolicy: 'write-back',
    missPolicy: 'write-allocate',
    trace: [
      { op: 'R', address: 0x00 },
      { op: 'R', address: 0x10 },
      { op: 'R', address: 0x00 },
      { op: 'R', address: 0x20 },
    ],
    memory: flatMemory(),
  });
  const cache = result.cache;
  assert.equal(cache.filter((line) => line.set === 0 && line.valid).length, 2);
  assert.equal(cache.some((line) => line.block === 4), false); // 0x10 was LRU after the hit on 0x00.
  assert.equal(cache.some((line) => line.block === 8), true);
  assert.equal(result.counters.blockFetches, 3);
});

check('4-way associativity uses four ways per set and evicts on the fifth block', () => {
  const result = M.runTrace({
    config: config({ lines: 8, associativity: '4-way' }),
    hitPolicy: 'write-through',
    missPolicy: 'no-write-allocate',
    trace: [
      { op: 'R', address: 0x00 },
      { op: 'R', address: 0x10 },
      { op: 'R', address: 0x20 },
      { op: 'R', address: 0x30 },
      { op: 'R', address: 0x40 },
    ],
    memory: flatMemory(),
  });
  const set0 = result.cache.filter((line) => line.set === 0);
  assert.equal(set0.length, 4);
  assert.equal(set0.every((line) => line.valid), true);
  assert.equal(set0.some((line) => line.block === 0), false);
  assert.equal(set0.some((line) => line.block === 16), true);
  assert.equal(result.counters.blockFetches, 5);
});

check('fully associative placement can use any line and evicts by LRU', () => {
  const result = M.runTrace({
    config: config({ associativity: 'full' }),
    hitPolicy: 'write-back',
    missPolicy: 'write-allocate',
    trace: [
      { op: 'R', address: 0x00 },
      { op: 'R', address: 0x04 },
      { op: 'R', address: 0x08 },
      { op: 'R', address: 0x0c },
      { op: 'R', address: 0x10 },
    ],
    memory: flatMemory(),
  });
  assert.equal(result.cache.filter((line) => line.valid).length, 4);
  assert.equal(result.cache.some((line) => line.block === 0), false);
  assert.equal(result.cache.some((line) => line.block === 4), true);
  assert.equal(result.counters.blockFetches, 5);
});

check('trace parsing accepts the documented syntax and formats it back', () => {
  const parsed = M.parseTrace('W:0x00=AA, R:0x00; W: 0x04 = bb\nR:0X10');
  assert.deepEqual(parsed, [
    { op: 'W', address: 0, value: 0xaa },
    { op: 'R', address: 0 },
    { op: 'W', address: 4, value: 0xbb },
    { op: 'R', address: 0x10 },
  ]);
  assert.equal(M.formatTrace(parsed), 'W:0x00=AA\nR:0x00\nW:0x04=BB\nR:0x10');
  assert.equal(M.parseByte('0A'), 10);
  assert.equal(M.parseByte('0xff'), 255);
  assert.equal(M.parseAddress('0xFF'), 255);
});

check('input validation rejects malformed traces, bytes, geometry, and policies', () => {
  assert.throws(() => M.parseTrace(''), /at least one/i);
  assert.throws(() => M.parseTrace('W:0x00'), /needs a hex byte/i);
  assert.throws(() => M.parseTrace('R:0x00=AA'), /should not have a value/i);
  assert.throws(() => M.parseTrace('X:0x00=AA'), /Cannot read/i);
  assert.throws(() => M.parseTrace('W:0x100=AA'), /8-bit/i);
  assert.throws(() => M.parseTrace('W:0x00=100'), /Cannot read/i);
  assert.throws(() => M.parseTrace('W:0x00=GG'), /Cannot read/i);
  assert.throws(() => M.parseTrace('R:0x00, R:0x01', 1), /at most/i);
  assert.throws(() => M.parseByte('GG'));
  assert.throws(() => M.parseByte('100'));
  assert.throws(() => M.geometry(config({ lines: 3 })));
  assert.throws(() => M.geometry(config({ blockSize: 3 })));
  assert.throws(() => M.geometry(config({ associativity: '3-way' })));
  assert.throws(() => M.geometry(config({ lines: 2, associativity: '4-way' })), /divide/i);
  assert.throws(() => M.normalizePolicy('write-around', 'write-allocate'));
  assert.throws(() => M.normalizePolicy('write-back', 'write-back'));
  assert.throws(() => M.executeAccess(
    { cache: M.emptyCache(config()), memory: flatMemory(), counters: M.emptyCounters(), clock: 0 },
    { op: 'W', address: 0x00 },
    config(),
    'write-back',
    'write-allocate'
  ), /byte value/i);
  assert.throws(() => M.executeAccess(
    { cache: M.emptyCache(config()), memory: flatMemory(), counters: M.emptyCounters(), clock: 0 },
    { op: 'R', address: 256 },
    config(),
    'write-back',
    'write-allocate'
  ), /8-bit/i);
  assert.throws(() => M.runTrace({ trace: [] }), /at least one/i);
  assert.throws(() => M.runTrace({ trace: [{ op: 'R', address: 0 }], memory: [0, 1] }), /256 byte/i);
});

check('dirty lines are not flushed at the end of the trace', () => {
  const result = M.runTrace({
    config: config(),
    hitPolicy: 'write-back',
    missPolicy: 'write-allocate',
    trace: [{ op: 'W', address: 0x00, value: 0xaa }],
    memory: flatMemory(),
  });
  assert.equal(result.cache[0].dirty, true);
  assert.equal(result.memory[0], 0x00);
  assert.equal(result.counters.dirtyWritebacks, 0);
  assert.equal(result.counters.memoryWrites, 0);
});

check('shipped UI is fixed direct-mapped with no placement controls', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.equal(/id="assocSelect"/.test(html), false);
  assert.equal(/id="linesSelect"/.test(html), false);
  assert.equal(/2-way|4-way|fully associative|Fully associative/i.test(html), false);
  assert.match(html, /id="cacheGeom">4 cache lines</);
  assert.match(html, /direct · line = block mod 4/);
  assert.equal(/<b>Set<\/b>/.test(html), false);
  assert.match(html, /<b>Line<\/b>/);
  assert.match(html, /<th scope="col">Line<\/th><th scope="col">V<\/th><th scope="col">D<\/th><th scope="col">Tag<\/th><th scope="col">Block<\/th>/);
});

check('write combining coalesces adjacent bytes of one block', () => {
  const result = M.runTrace({
    config: config(),
    hitPolicy: 'write-through',
    missPolicy: 'no-write-allocate',
    writeCombining: true,
    trace: [
      { op: 'W', address: 0x00, value: 0xaa },
      { op: 'W', address: 0x01, value: 0xbb },
      { op: 'W', address: 0x02, value: 0xcc },
    ],
    memory: flatMemory(),
  });
  const second = result.transactions[1];
  assert.deepEqual(second.buffer, { block: 0, data: [0xaa, 0xbb, null, null] });
  assert.equal(second.counters.coalescedStores, 2);
  assert.equal(second.counters.memoryWrites, 0, 'nothing reaches DRAM until the entry drains');
  assert.equal(second.counters.bytesWritten, 0);
  assert.equal(second.memory[0], 0x00, 'DRAM still holds the old byte');
  assert.deepEqual(kinds(second), ['lookup', 'buffer', 'complete']);

  assert.equal(result.counters.coalescedStores, 3);
  assert.equal(result.counters.bufferFlushes, 1, 'the end of the trace drains the entry');
  assert.equal(result.counters.memoryWrites, 1);
  assert.equal(result.counters.bytesWritten, 3);
  assert.deepEqual(result.memory.slice(0, 4), [0xaa, 0xbb, 0xcc, 0x03]);
  assert.equal(result.buffer, null);
});

check('a completed block issues one memory write transaction', () => {
  const result = M.runTrace({
    config: config(),
    hitPolicy: 'write-through',
    missPolicy: 'no-write-allocate',
    writeCombining: true,
    trace: [
      { op: 'W', address: 0x00, value: 0xaa },
      { op: 'W', address: 0x01, value: 0xbb },
      { op: 'W', address: 0x02, value: 0xcc },
      { op: 'W', address: 0x03, value: 0xdd },
    ],
    memory: flatMemory(),
  });
  assert.equal(result.counters.memoryWrites, 1);
  assert.equal(result.counters.bytesWritten, 4);
  assert.equal(result.counters.coalescedStores, 4);
  assert.equal(result.counters.bufferFlushes, 1);
  assert.deepEqual(result.memory.slice(0, 4), [0xaa, 0xbb, 0xcc, 0xdd]);
  assert.deepEqual(kinds(result.transactions[3]), ['lookup', 'buffer', 'buffer-flush', 'complete']);
  const flush = result.transactions[3].steps.find((step) => step.kind === 'buffer-flush');
  assert.deepEqual(flush.data, [0xaa, 0xbb, 0xcc, 0xdd]);
  assert.deepEqual(flush.range, { start: 0, length: 4 });
});

check('a store to another block flushes the buffer entry first', () => {
  const result = M.runTrace({
    config: config(),
    hitPolicy: 'write-through',
    missPolicy: 'no-write-allocate',
    writeCombining: true,
    trace: [
      { op: 'W', address: 0x00, value: 0xaa },
      { op: 'W', address: 0x04, value: 0xbb },
      { op: 'W', address: 0x08, value: 0xcc },
    ],
    memory: flatMemory(),
  });
  const second = result.transactions[1];
  assert.deepEqual(kinds(second), ['lookup', 'buffer-flush', 'buffer', 'complete']);
  assert.equal(second.steps[1].data.length, 1, 'the old entry drains as one transaction');
  assert.equal(second.steps[1].range.start, 0x00);
  assert.deepEqual(second.buffer, { block: 1, data: [0xbb, null, null, null] });
  assert.equal(second.memory[0], 0xaa);
  assert.equal(second.memory[4], 0x04, 'the second block is still buffered');
  assert.equal(result.counters.memoryWrites, 3, 'one transaction per block');
  assert.equal(result.counters.bytesWritten, 3);
  assert.equal(result.counters.bufferFlushes, 3);
  assert.deepEqual(result.memory.slice(4, 8), [0xbb, 0x05, 0x06, 0x07]);
  assert.equal(result.memory[8], 0xcc, 'the last entry drains at the end of the trace');
});

check('a buffered byte is visible to a later read', () => {
  const result = M.runTrace({
    config: config(),
    hitPolicy: 'write-through',
    missPolicy: 'no-write-allocate',
    writeCombining: true,
    trace: [
      { op: 'W', address: 0x00, value: 0xaa },
      { op: 'R', address: 0x00 },
    ],
    memory: flatMemory(),
  });
  const read = result.transactions[1];
  const fetch = read.steps.find((step) => step.kind === 'fetch');
  const fill = read.steps.find((step) => step.kind === 'fill');
  assert.equal(fetch.data[0], 0x00, 'DRAM still returns the stale byte');
  assert.equal(fill.data[0], 0xaa, 'the fill is patched from the buffer');
  assert.match(fill.detail, /write-combining buffer/);
  assert.equal(read.steps.find((step) => step.kind === 'read-return').value, 0xaa);
  assert.equal(result.counters.coalescedStores, 1);
  assert.equal(result.counters.memoryWrites, 1, 'only the end-of-trace flush reaches DRAM');
  assert.equal(result.memory[0], 0xaa);
});

check('with write combining off the counters match today', () => {
  const expected = {
    'write-through|write-allocate': [4, 4, 5, 0, 16, 5],
    'write-through|no-write-allocate': [3, 3, 5, 0, 12, 5],
    'write-back|write-allocate': [4, 4, 1, 1, 16, 4],
    'write-back|no-write-allocate': [3, 3, 5, 1, 12, 8],
  };
  const keys = ['blockFetches', 'memoryReads', 'memoryWrites', 'dirtyWritebacks', 'bytesFetched', 'bytesWritten'];
  for (const hitPolicy of M.HIT_POLICIES) {
    for (const missPolicy of M.MISS_POLICIES) {
      const options = { config: config(), hitPolicy, missPolicy, trace: defaultTrace, memory: flatMemory() };
      const off = M.runTrace({ ...options, writeCombining: false });
      const unset = M.runTrace(options);
      const pair = `${hitPolicy}|${missPolicy}`;
      assert.deepEqual(keys.map((key) => off.counters[key]), expected[pair], pair);
      assert.deepEqual(keys.map((key) => unset.counters[key]), expected[pair], `${pair} defaults to off`);
      assert.equal(off.counters.coalescedStores, 0);
      assert.equal(off.counters.bufferFlushes, 0);
      assert.equal(off.buffer, null);
      assert.equal(off.writeCombining, false);
      assert.deepEqual(unset.counters, off.counters);
      assert.deepEqual(unset.memory, off.memory);
      assert.deepEqual(unset.cache, off.cache);
      assert.deepEqual(unset.transactions.map(kinds), off.transactions.map(kinds));
    }
  }
});

console.log(`${checks} test groups passed.`);
