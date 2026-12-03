'use strict';

const assert = require('node:assert/strict');
const M = require('../model.js');

const CACHE = M.CACHE;
const addr = (blocks) => blocks.map((block) => block * 4);
const victimsOf = (result) => result.events.filter((event) => event.victim).map((event) => event.victim.line.block);
const seed = 12345;

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
  } catch (error) {
    failed += 1;
    failures.push({ name, error });
    console.error(`not ok ${passed + failed} - ${name}`);
    console.error(`  ${error.message}`);
  }
}

/* ------------------------------------------------------------------ */
/* Fixed cache                                                        */
/* ------------------------------------------------------------------ */

test('the cache is fixed at four lines and four-byte blocks', () => {
  assert.deepEqual({ ...CACHE }, {
    lines: 4,
    blockSize: 4,
    sets: 1,
    ways: 4,
    offsetBits: 2,
    indexBits: 0,
    tagBits: 6,
  });
  assert.deepEqual(M.geometry(), CACHE);
  const cache = M.createCache('lru');
  assert.equal(cache.lines.length, 4);
  assert.equal(cache.config.lines, 4);
  assert.equal(cache.config.blockSize, 4);
});

test('decode uses block number as the tag', () => {
  const d = M.decode(0x0c);
  assert.equal(d.block, 3);
  assert.equal(d.tag, 3);
  assert.equal(d.offset, 0);
  assert.equal(d.set, 0);
  const d2 = M.decode(0x0e);
  assert.equal(d2.block, 3);
  assert.equal(d2.tag, 3);
  assert.equal(d2.offset, 2);
});

test('the fixed cache rejects 8-bit addresses outside memory', () => {
  assert.throws(() => M.decode(256), /8-bit/);
  assert.throws(() => M.decode(-1), /8-bit/);
  assert.throws(() => M.decode(1.5), /8-bit/);
});

/* ------------------------------------------------------------------ */
/* Known victim sequences for every named policy.                      */
/* ------------------------------------------------------------------ */

test('all eight policies produce their known victim sequence on one trace', () => {
  const trace = addr([0, 1, 2, 3, 0, 4, 0, 1, 5, 2]);
  const expected = {
    fifo: [0, 1, 2, 3, 4],
    lru: [1, 2, 3, 4],
    lfu: [1, 2, 3, 4],
    random: [0, 4, 2, 5],
    mru: [0, 4, 1],
    optimal: [3, 0],
    plru: [2, 3, 0],
    arc: [1, 2, 3, 0],
  };
  for (const policy of M.POLICIES) {
    const result = M.simulate(policy, trace, { seed });
    assert.deepEqual(victimsOf(result), expected[policy], `${policy} victim sequence`);
    assert.equal(result.stats.hits + result.stats.misses, trace.length, `${policy} request accounting`);
  }
});

test('hit counts differ for the default trace, so policies are not aliases', () => {
  const trace = addr([0, 1, 2, 3, 0, 4, 0, 1, 5, 2]);
  const hits = {};
  for (const policy of M.POLICIES) hits[policy] = M.simulate(policy, trace, { seed }).stats.hits;
  assert.deepEqual(hits, { fifo: 1, lru: 2, lfu: 2, random: 2, mru: 3, optimal: 4, plru: 3, arc: 2 });
});

test('FIFO and LRU choose different victims after a hit', () => {
  const trace = addr([0, 1, 2, 3, 0, 4]);
  const fifo = M.simulate('fifo', trace);
  const lru = M.simulate('lru', trace);
  assert.deepEqual(victimsOf(fifo), [0]);
  assert.deepEqual(victimsOf(lru), [1]);
  assert.match(fifo.events.at(-1).decision.detail, /insertion/);
  assert.match(lru.events.at(-1).decision.detail, /last used/);
});

test('MRU evicts the most recently used line, not the coldest one', () => {
  const trace = addr([0, 1, 2, 3, 0, 4]);
  const result = M.simulate('mru', trace);
  assert.deepEqual(victimsOf(result), [0]);
  assert.match(result.events.at(-1).decision.detail, /most recently used/);
});

/* ------------------------------------------------------------------ */
/* LFU counting and ties.                                              */
/* ------------------------------------------------------------------ */

test('LFU breaks equal counts with the least recently used line', () => {
  const first = M.simulate('lfu', addr([0, 1, 2, 3, 0, 1, 4]));
  assert.deepEqual(victimsOf(first), [2], 'C and D tie at one use; C was used earlier');
  assert.match(first.events.at(-1).decision.detail, /tie-break/i);

  const second = M.simulate('lfu', addr([0, 1, 2, 3, 0, 2, 4]));
  assert.deepEqual(victimsOf(second), [1], 'B and D tie at one use; B was used earlier');
});

test('LFU removes a uniquely cold line even when another line is older', () => {
  const result = M.simulate('lfu', addr([0, 1, 2, 3, 0, 1, 2, 4]));
  assert.deepEqual(victimsOf(result), [3], 'D has one use while A, B, and C have two');
});

/* ------------------------------------------------------------------ */
/* Optimal and Random.                                                 */
/* ------------------------------------------------------------------ */

test('Optimal uses future references and changes victim from FIFO', () => {
  const trace = addr([0, 1, 2, 3, 0, 4, 0, 1, 5, 2]);
  const result = M.simulate('optimal', trace);
  assert.deepEqual(victimsOf(result), [3, 0]);
  assert.match(result.events[5].decision.detail, /future|never used again/);
});

test('Optimal tie-breaks never-used-again lines by lowest line number', () => {
  const result = M.simulate('optimal', addr([0, 1, 2, 3, 4]));
  assert.equal(result.events[4].victim.way, 0);
  assert.equal(result.events[4].victim.line.block, 0);
  assert.equal(result.events[4].candidates[0].meta.nextUse, null);
});

test('Random is deterministic for a seed and changes with a new seed', () => {
  const trace = addr([0, 1, 2, 3, 0, 4, 0, 1, 5, 2]);
  const a = M.simulate('random', trace, { seed: 12345 });
  const b = M.simulate('random', trace, { seed: 12345 });
  const c = M.simulate('random', trace, { seed: 999 });
  assert.deepEqual(victimsOf(a), [0, 4, 2, 5]);
  assert.deepEqual(victimsOf(b), victimsOf(a));
  assert.notDeepEqual(victimsOf(c), victimsOf(a));
  const first = a.events.find((event) => event.random);
  assert.equal(first.random.before, 12345);
  assert.equal(first.random.after, 87628868);
  assert.equal(first.random.roll, 0);
});

test('the default seed reproduces the lab-default Random sequence', () => {
  const trace = addr([0, 1, 2, 3, 0, 4, 0, 1, 5, 2, 6, 8]);
  const result = M.simulate('random', trace, { seed: M.DEFAULT_SEED });
  assert.deepEqual(victimsOf(result), [1, 3, 0, 1, 2]);
  assert.equal(result.stats.hits, 3);
  assert.equal(result.stats.evictions, 5);
});

/* ------------------------------------------------------------------ */
/* PLRU tree bits.                                                     */
/* ------------------------------------------------------------------ */

test('PLRU flips tree bits on access and selects the tree leaf', () => {
  const result = M.simulate('plru', addr([0, 1, 2, 3, 0]));
  assert.deepEqual(result.cache.sets[0].plru, [1, 1, 0]);
  const next = M.probe(result.cache, 4 * 4, { future: [] });
  assert.equal(next.victim.way, 2);
  assert.equal(next.victim.line.block, 2);
  assert.equal(next.candidates[2].meta.path, 'RL');
});

test('PLRU tree helper follows 0 left and 1 right', () => {
  const set = { plru: [0, 1, 1] };
  assert.equal(M.plruVictim(set, 4), 1);
  assert.deepEqual(M.pathBits(3, 4), [1, 1]);
  assert.equal(M.pathLabel(3, 4), 'RR');
});

/* ------------------------------------------------------------------ */
/* Fills and counts.                                                   */
/* ------------------------------------------------------------------ */

test('a miss with a free line never counts as an eviction', () => {
  const result = M.simulate('lru', addr([0, 1, 2, 3]));
  assert.equal(result.stats.misses, 4);
  assert.equal(result.stats.evictions, 0);
  assert.equal(result.events[0].decision.kind, 'empty');
});

test('hits and misses are counted only when the access commits', () => {
  const cache = M.createCache('lru');
  const trace = addr([0, 1, 2, 3, 0, 0, 1]);
  let current = cache;
  for (const address of trace) current = M.access(current, address).cache;
  assert.equal(current.stats.hits, 3);
  assert.equal(current.stats.misses, 4);
  assert.equal(current.stats.evictions, 0);

  const probe = M.probe(cache, 0, { future: [4, 8] });
  assert.equal(probe.decision.kind, 'empty');
  assert.deepEqual(cache.stats, { hits: 0, misses: 0, evictions: 0 }, 'probe must not commit');
  assert.equal(M.commit(cache, probe).cache.stats.misses, 1);

  const full = M.simulate('lru', addr([0, 1, 2, 3]));
  const hit = M.probe(full.cache, 0);
  assert.equal(hit.decision.kind, 'hit');
  const eviction = M.probe(full.cache, 4 * 4);
  assert.equal(eviction.decision.kind, 'victim');
  assert.equal(eviction.needVictim, true);
});

test('decision panels use cache-line language and state the exact rule', () => {
  const trace = addr([0, 1, 2, 3, 0, 4]);
  for (const policy of M.POLICIES) {
    const result = M.simulate(policy, trace, { seed });
    const event = result.events.at(-1);
    assert.equal(event.decision.kind, 'victim');
    assert.match(event.decision.title, new RegExp(`line`, 'i'));
    assert.match(event.decision.title, new RegExp(M.POLICY_INFO[policy].label, 'i'));
    assert.match(event.decision.rule, /victim|evict/i);
    assert.ok(event.decision.tie.length > 5);
    const visible = `${event.decision.title} ${event.decision.detail} ${event.decision.rule} ${event.decision.tie}`;
    assert.doesNotMatch(visible, /\bway\b/i, `${policy} should use line wording`);
    assert.doesNotMatch(visible, /\btarget set\b/i, `${policy} should not mention a target set`);
  }
});

/* ------------------------------------------------------------------ */
/* ARC.                                                               */
/* ------------------------------------------------------------------ */

test('ARC promotes a T1 hit to T2', () => {
  const result = M.simulate('arc', addr([0, 1, 0]));
  const zero = result.cache.lines.find((line) => line.block === 0);
  const one = result.cache.lines.find((line) => line.block === 1);
  assert.equal(zero.arcList, 'T2');
  assert.equal(one.arcList, 'T1');
});

test('ARC ghost hits adjust p and its known victim sequence is stable', () => {
  const trace = addr([0, 1, 2, 3, 0, 4, 0, 1, 5, 2]);
  const result = M.simulate('arc', trace, { seed });
  assert.deepEqual(victimsOf(result), [1, 2, 3, 0]);
  const ghost = result.events.find((event) => event.arc && event.arc.ghostHit === 'B1');
  assert.ok(ghost, 'trace should produce a B1 ghost hit');
  assert.ok(ghost.arc.pAfter > ghost.arc.pBefore, 'B1 hit raises p');
});

test('ARC keeps resident and ghost invariants on every access', () => {
  let cache = M.createCache('arc', { seed: 7 });
  let rng = 7;
  for (let i = 0; i < 160; i++) {
    rng = (Math.imul(1664525, rng) + 1013904223) >>> 0;
    const address = (rng % 32) * 4;
    const result = M.access(cache, address, { future: [] });
    cache = result.cache;
    const residents = cache.lines.filter((line) => line.valid);
    const t1 = residents.filter((line) => line.arcList === 'T1');
    const t2 = residents.filter((line) => line.arcList === 'T2');
    const arc = cache.sets[0].arc;
    assert.equal(t1.length + t2.length, residents.length, 'every resident line has a list');
    assert.ok(t1.length + t2.length <= CACHE.lines, 'resident capacity');
    assert.ok(t1.length + arc.b1.length <= CACHE.lines, 'T1+B1 capacity');
    assert.ok(arc.b1.length + arc.b2.length + t1.length + t2.length <= 2 * CACHE.lines, 'total ARC capacity');
    assert.ok(arc.p >= 0 && arc.p <= CACHE.lines, 'p range');
    const all = [
      ...t1.map((line) => line.tag),
      ...t2.map((line) => line.tag),
      ...arc.b1.map((x) => x.tag),
      ...arc.b2.map((x) => x.tag),
    ];
    assert.equal(new Set(all).size, all.length, 'a tag is in exactly one ARC list');
  }
});

/* ------------------------------------------------------------------ */
/* Immutable snapshots.                                                */
/* ------------------------------------------------------------------ */

test('probe and access never mutate the input cache snapshot', () => {
  const cache = M.simulate('lru', addr([0, 1, 2, 3, 0])).cache;
  const before = JSON.stringify(cache);
  const probe = M.probe(cache, 4 * 4, { future: [0, 4, 8] });
  assert.equal(JSON.stringify(cache), before, 'probe must not mutate');
  assert.equal(probe.victim.line.block, 1);
  const result = M.access(cache, 4 * 4, { future: [0, 4, 8] });
  assert.equal(JSON.stringify(cache), before, 'access must not mutate');
  assert.notStrictEqual(result.cache, cache);
  assert.notStrictEqual(result.cache.lines[1], cache.lines[1]);
  assert.equal(result.cache.stats.misses, cache.stats.misses + 1);
});

test('cloneCache is a deep, independent snapshot', () => {
  const cache = M.simulate('arc', addr([0, 1, 0, 2])).cache;
  const copy = M.cloneCache(cache);
  copy.lines[0].block = 99;
  copy.sets[0].arc.b1.push({ tag: 99, block: 99 });
  assert.notEqual(cache.lines[0].block, 99);
  assert.equal(cache.sets[0].arc.b1.some((x) => x.tag === 99), false);
});

test('simulate does not mutate its request array', () => {
  const requests = addr([0, 1, 2, 3, 0, 4]);
  const before = JSON.stringify(requests);
  M.simulate('lru', requests);
  assert.equal(JSON.stringify(requests), before);
});

/* ------------------------------------------------------------------ */
/* Input helpers and data.                                             */
/* ------------------------------------------------------------------ */

test('trace parsing accepts hex and decimal and rejects bad input', () => {
  assert.deepEqual(M.parseRequests('0x00, 4 0x08; 12'), [0, 4, 8, 12]);
  assert.deepEqual(M.parseRequests('0 → 4 → 8'), [0, 4, 8]);
  assert.throws(() => M.parseRequests(''), /at least one/);
  assert.throws(() => M.parseRequests('256'), /8-bit/);
  assert.throws(() => M.parseRequests('A'), /Invalid/);
});

test('block data is deterministic and block letters are stable', () => {
  assert.equal(M.dataForBlock(0, 4), '00 01 02 03');
  assert.equal(M.dataForBlock(3, 4), '0C 0D 0E 0F');
  assert.equal(M.blockLetter(0), 'A');
  assert.equal(M.blockLetter(25), 'Z');
  assert.equal(M.blockLetter(26), 'A');
});

/* ------------------------------------------------------------------ */
/* RRIP: SRRIP and BRRIP.                                             */
/* ------------------------------------------------------------------ */

test('SRRIP inserts every new block at the farthest interval', () => {
  const result = M.simulate('srrip', addr([0, 1, 2, 3]));
  assert.deepEqual(result.cache.lines.map((line) => line.rrpv), [3, 3, 3, 3]);
  assert.equal(M.MAX_RRPV, 3);
  assert.equal(M.isRrip('srrip'), true);
  assert.equal(M.isRrip('lru'), false);
  const filled = M.simulate('srrip', addr([0, 0, 1]));
  assert.equal(filled.cache.lines.filter((line) => line.valid)[1].rrpv, 3, 'a free line still inserts at 3');
});

test('SRRIP drops a hit to the near interval', () => {
  const result = M.simulate('srrip', addr([0, 1, 2, 3, 1, 1]));
  const hit = result.cache.lines.find((line) => line.block === 1);
  assert.equal(hit.rrpv, 0);
  const repeat = M.simulate('srrip', addr([0, 0]));
  assert.equal(repeat.cache.lines[0].rrpv, 0);
  assert.match(result.events[4].decision.detail, /RRPV 0/);
});

test('SRRIP ages every line when no line is at the farthest interval', () => {
  const trace = addr([0, 1, 2, 3, 0, 1, 2, 3, 4]);
  const result = M.simulate('srrip', trace);
  const event = result.events.at(-1);
  assert.equal(event.needVictim, true);
  assert.deepEqual(event.rrip.rrpvBefore, [0, 0, 0, 0]);
  assert.deepEqual(event.rrip.rrpvAfter, [3, 3, 3, 3]);
  assert.equal(event.rrip.increments, 3);
  assert.equal(event.victim.way, 0);
  assert.equal(event.victim.line.block, 0);
  assert.match(event.decision.title, /SRRIP evicts line 0/);
  assert.match(event.decision.detail, /aged one step at a time/);
  assert.deepEqual(result.cache.lines.map((line) => line.rrpv), [3, 3, 3, 3]);
});

test('SRRIP keeps every RRPV at or below the maximum', () => {
  const cache = M.createCache('srrip');
  const plan = (values) => {
    cache.lines.forEach((line, way) => {
      line.valid = true;
      line.rrpv = values[way];
    });
    return M.rripPlan(cache, cache.config, 0, M.MAX_RRPV);
  };
  assert.deepEqual([plan([3, 3, 3, 3]).increments, plan([3, 3, 3, 3]).victimWay], [0, 0]);
  const near = plan([2, 2, 2, 2]);
  assert.deepEqual([near.increments, near.victimWay, ...near.rrpvAfter], [1, 0, 3, 3, 3, 3]);

  let state = M.createCache('srrip', { seed: 7 });
  let rng = 7;
  for (let i = 0; i < 240; i++) {
    rng = (Math.imul(1664525, rng) + 1013904223) >>> 0;
    state = M.access(state, (rng % 32) * 4, { future: [] }).cache;
    for (const line of state.lines) {
      if (!line.valid) continue;
      assert.ok(Number.isInteger(line.rrpv) && line.rrpv >= 0 && line.rrpv <= M.MAX_RRPV, `rrpv ${line.rrpv}`);
    }
  }
});

test('BRRIP inserts from the seeded roll and replays deterministically', () => {
  const trace = addr(Array.from({ length: 24 }, (_, i) => (i * 7 + 3) % 12));
  const first = M.simulate('brrip', trace, { seed: M.DEFAULT_SEED });
  const second = M.simulate('brrip', trace, { seed: M.DEFAULT_SEED });
  assert.deepEqual(victimsOf(first), victimsOf(second));
  assert.deepEqual(first.events.map((event) => event.insertRrpv), second.events.map((event) => event.insertRrpv));

  for (const event of first.events) {
    if (event.hit) continue;
    assert.equal(event.insertRrpv, event.random.value < 1 / 32 ? M.MAX_RRPV : M.MAX_RRPV - 1, 'insert follows the roll');
  }
  let previous = null;
  for (const event of first.events) {
    if (event.random) {
      if (previous != null) assert.equal(event.random.before, previous, 'the LCG advances once per miss');
      previous = event.random.after;
    }
  }

  const other = M.simulate('brrip', trace, { seed: 99 });
  assert.notDeepEqual(victimsOf(other), victimsOf(first));

  const insertValues = new Set();
  for (let seed = 0; seed < 20; seed++) {
    const result = M.simulate('brrip', trace, { seed });
    result.events.forEach((event) => { if (!event.hit) insertValues.add(event.insertRrpv); });
  }
  assert.deepEqual([...insertValues].sort(), [2, 3], 'both insert intervals appear');
});

test('the eight classic policies are unchanged by the RRIP addition', () => {
  assert.deepEqual(M.POLICIES, ['fifo', 'lru', 'lfu', 'random', 'mru', 'optimal', 'plru', 'arc']);
  assert.deepEqual(M.RRIP_POLICIES, ['srrip', 'brrip']);
  assert.deepEqual(M.ALL_POLICIES, [...M.POLICIES, 'srrip', 'brrip']);

  const trace = addr([0, 1, 2, 3, 0, 4, 0, 1, 5, 2]);
  const expected = {
    fifo: [0, 1, 2, 3, 4],
    lru: [1, 2, 3, 4],
    lfu: [1, 2, 3, 4],
    random: [0, 4, 2, 5],
    mru: [0, 4, 1],
    optimal: [3, 0],
    plru: [2, 3, 0],
    arc: [1, 2, 3, 0],
  };
  for (const policy of M.POLICIES) {
    const result = M.simulate(policy, trace, { seed });
    assert.deepEqual(victimsOf(result), expected[policy], `${policy} victim sequence`);
    assert.equal(result.events.every((event) => event.insertRrpv == null), true, `${policy} has no RRPV`);
    assert.equal(result.cache.lines.every((line) => line.rrpv == null), true, `${policy} lines carry no RRPV`);
  }

  assert.equal(M.comparePolicies(trace).length, 8, 'the default comparison stays the eight classic policies');
  const all = M.comparePolicies(trace, { policies: M.ALL_POLICIES });
  assert.deepEqual(all.map((entry) => entry.policy), M.ALL_POLICIES);
  assert.deepEqual(all.slice(0, 8).map((entry) => entry.stats.hits), M.comparePolicies(trace).map((entry) => entry.stats.hits));
  assert.equal(all[8].label, 'SRRIP');
  assert.equal(all[9].label, 'BRRIP');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  for (const failure of failures) {
    console.error(`\n${failure.name}\n${failure.error.stack}`);
  }
  process.exitCode = 1;
}
