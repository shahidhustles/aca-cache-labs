/* Cache replacement model. Pure functions, no DOM.
 *
 * The cache is fixed: 4 cache lines, 4-byte blocks, 8-bit addresses. Every
 * resident line is a possible victim, so replacement is the only variable.
 */
(function (root) {
  'use strict';

  const POLICIES = ['fifo', 'lru', 'lfu', 'random', 'mru', 'optimal', 'plru', 'arc'];
  const RRIP_POLICIES = ['srrip', 'brrip'];
  const ALL_POLICIES = [...POLICIES, ...RRIP_POLICIES];
  const MAX_RRPV = 3;
  const BRRIP_FAR_PROBABILITY = 1 / 32;
  const DEFAULT_SEED = 0x5eed1234;

  const POLICY_INFO = {
    fifo: {
      label: 'FIFO',
      full: 'First-In, First-Out',
      summary: 'Removes the block that has been in the cache the longest.',
      rule: 'Victim = the resident line with the smallest insertion tick.',
      tie: 'Insertion ticks are unique: every fill gets a new tick, and hits do not change it.',
      metadata: 'insertion tick',
    },
    lru: {
      label: 'LRU',
      full: 'Least Recently Used',
      summary: 'Removes the block that has not been accessed for the longest time.',
      rule: 'Victim = the resident line with the smallest last-use tick.',
      tie: 'Last-use ticks are unique: every hit and every fill refreshes the tick.',
      metadata: 'last-use tick',
    },
    lfu: {
      label: 'LFU',
      full: 'Least Frequently Used',
      summary: 'Removes the block with the fewest accesses.',
      rule: 'Victim = the resident line with the smallest access count.',
      tie: 'Tie-break: least recently used among the lines with the same count (smallest last-use tick).',
      metadata: 'access count',
    },
    random: {
      label: 'Random',
      full: 'Random Replacement',
      summary: 'Evicts a randomly selected block.',
      rule: 'Victim = ticket floor(r × 4), where r is the next value from a seeded 32-bit LCG.',
      tie: 'No tie: one roll per eviction. The seed is reset with the run, so a trace replays identically.',
      metadata: 'ticket',
    },
    mru: {
      label: 'MRU',
      full: 'Most Recently Used',
      summary: 'Removes the most recently accessed block.',
      rule: 'Victim = the resident line with the largest last-use tick.',
      tie: 'Last-use ticks are unique: every hit and every fill refreshes the tick.',
      metadata: 'last-use tick',
    },
    optimal: {
      label: 'Optimal',
      full: "Belady's Optimal",
      summary: 'Replaces the block that will not be used for the longest time in the future.',
      rule: 'Victim = the valid line whose next future reference is farthest away; never-used-again counts as infinity.',
      tie: 'Tie-break: lowest line number. This is an offline benchmark, not an implementable online policy.',
      metadata: 'next use',
    },
    plru: {
      label: 'PLRU',
      full: 'Pseudo-LRU (tree)',
      summary: 'Approximates LRU using fewer hardware bits.',
      rule: 'Victim = the line selected by walking the 4-line tree bits: 0 goes left, 1 goes right.',
      tie: 'Every access flips the bits on its root-to-leaf path, pointing away from the line just used.',
      metadata: 'tree path',
    },
    arc: {
      label: 'ARC',
      full: 'Adaptive Replacement Cache',
      summary: 'Combines LRU and LFU, adapting between recency and frequency with resident and ghost lists.',
      rule: 'If |T1| > p, or the request is in B2 and |T1| = p, evict LRU of T1; otherwise evict LRU of T2.',
      tie: 'Within T1 or T2, the least recently used line goes first; a ghost hit adjusts p before the choice.',
      metadata: 'T1/T2 list and p',
    },
    srrip: {
      label: 'SRRIP',
      full: 'Static Re-Reference Interval Prediction',
      summary: 'Gives every line a predicted re-reference distance: a new block starts far away and a hit pulls it back to the near interval.',
      rule: 'Victim = the first resident line with RRPV 3; if no line is at 3, increment every line by one (saturating at 3), then scan again.',
      tie: `RRPV saturates at ${MAX_RRPV}. A new block enters at ${MAX_RRPV} and a hit drops the line to 0, so distance only shrinks.`,
      metadata: 'RRPV',
    },
    brrip: {
      label: 'BRRIP',
      full: 'Bimodal Re-Reference Interval Prediction',
      summary: 'Like SRRIP, but it usually inserts at a middle distance and rarely at the farthest one, so a streaming scan cannot fill the cache with far lines.',
      rule: 'Victim = the first resident line with RRPV 3; if no line is at 3, increment every line by one (saturating at 3), then scan again.',
      tie: `A new block enters at ${MAX_RRPV} with probability 1/32 and at ${MAX_RRPV - 1} otherwise, drawn from the seeded LCG. A hit drops the line to 0.`,
      metadata: 'RRPV',
    },
  };

  const hex = (n, width = 2) => '0x' + Number(n).toString(16).toUpperCase().padStart(width, '0');
  const blockLetter = (block) => {
    if (!Number.isInteger(block) || block < 0) return '?';
    return String.fromCharCode(65 + (block % 26));
  };

  const CACHE = Object.freeze({
    lines: 4,
    blockSize: 4,
    sets: 1,
    ways: 4,
    offsetBits: 2,
    indexBits: 0,
    tagBits: 6,
  });

  function geometry() {
    return { ...CACHE };
  }

  function decode(address) {
    const g = geometry();
    if (!Number.isInteger(address) || address < 0 || address > 255) throw new Error('Addresses are 8-bit: 0 to 255.');
    const block = Math.floor(address / g.blockSize);
    const offset = address % g.blockSize;
    const set = 0;
    const tag = block;
    return {
      ...g,
      address,
      block,
      offset,
      set,
      tag,
      blockStart: block * g.blockSize,
      letter: blockLetter(block),
    };
  }

  function dataForBlock(block, bytes) {
    return Array.from({ length: bytes }, (_, i) => ((block * bytes + i) & 0xff).toString(16).toUpperCase().padStart(2, '0')).join(' ');
  }

  function makeLine() {
    return {
      valid: false,
      dirty: false,
      tag: null,
      block: null,
      data: '',
      insertedAt: null,
      lastUsed: null,
      frequency: 0,
      arcList: null,
      rrpv: null,
    };
  }

  function createCache(policy, options = {}) {
    const g = geometry();
    if (!ALL_POLICIES.includes(policy)) throw new Error('Unknown replacement policy.');
    const seed = options.seed == null ? DEFAULT_SEED : Number(options.seed) >>> 0;
    return {
      config: g,
      policy,
      lines: Array.from({ length: g.lines }, makeLine),
      sets: Array.from({ length: g.sets }, () => ({
        plru: Array(g.ways - 1).fill(0),
        arc: { p: 0, b1: [], b2: [] },
      })),
      clock: 0,
      accessCount: 0,
      rng: seed,
      seed,
      stats: { hits: 0, misses: 0, evictions: 0 },
    };
  }

  function cloneCache(cache) {
    return {
      config: { ...cache.config },
      policy: cache.policy,
      lines: cache.lines.map((line) => ({ ...line })),
      sets: cache.sets.map((set) => ({
        plru: set.plru.slice(),
        arc: {
          p: set.arc.p,
          b1: set.arc.b1.map((x) => ({ ...x })),
          b2: set.arc.b2.map((x) => ({ ...x })),
        },
      })),
      clock: cache.clock,
      accessCount: cache.accessCount,
      rng: cache.rng,
      seed: cache.seed,
      stats: { ...cache.stats },
    };
  }

  function setStart(g, setIndex) {
    return setIndex * g.ways;
  }

  function lineAt(cache, g, way) {
    return cache.lines[setStart(g, way.set) + way.way];
  }

  function randomStep(rng) {
    const after = (Math.imul(1664525, rng) + 1013904223) >>> 0;
    return { before: rng >>> 0, after, value: after / 4294967296 };
  }

  const isRrip = (policy) => RRIP_POLICIES.includes(policy);

  // RRIP keeps two bits per line. The scan takes the first line at the farthest
  // interval; when no line is that far, every line ages by one and the scan
  // repeats. Values saturate at MAX_RRPV, so the loop is bounded.
  function rripPlan(cache, g, setIndex, insertRrpv) {
    const start = setStart(g, setIndex);
    const rrpvBefore = [];
    for (let way = 0; way < g.ways; way++) {
      const value = cache.lines[start + way].rrpv;
      rrpvBefore.push(value == null ? 0 : value);
    }
    const rrpvAfter = rrpvBefore.slice();
    let increments = 0;
    let victimWay = rrpvAfter.indexOf(MAX_RRPV);
    while (victimWay < 0 && increments < MAX_RRPV) {
      for (let way = 0; way < g.ways; way++) rrpvAfter[way] = Math.min(MAX_RRPV, rrpvAfter[way] + 1);
      increments += 1;
      victimWay = rrpvAfter.indexOf(MAX_RRPV);
    }
    if (victimWay < 0) victimWay = 0;
    return { victimWay, increments, insert: insertRrpv, rrpvBefore, rrpvAfter };
  }

  function pathBits(way, ways) {
    const bits = [];
    let start = 0;
    let span = ways;
    while (span > 1) {
      const half = span / 2;
      if (way < start + half) {
        bits.push(0);
        span = half;
      } else {
        bits.push(1);
        start += half;
        span = half;
      }
    }
    return bits;
  }

  function pathLabel(way, ways) {
    return pathBits(way, ways).map((b) => (b ? 'R' : 'L')).join('') || '·';
  }

  function updatePlru(setState, way, ways) {
    let node = 0;
    let start = 0;
    let span = ways;
    while (span > 1) {
      const half = span / 2;
      if (way < start + half) {
        setState.plru[node] = 1;
        node = node * 2 + 1;
        span = half;
      } else {
        setState.plru[node] = 0;
        node = node * 2 + 2;
        start += half;
        span = half;
      }
    }
  }

  function plruVictim(setState, ways) {
    let node = 0;
    let start = 0;
    let span = ways;
    while (span > 1) {
      const bit = setState.plru[node];
      const half = span / 2;
      if (bit === 0) {
        node = node * 2 + 1;
        span = half;
      } else {
        node = node * 2 + 2;
        start += half;
        span = half;
      }
    }
    return start;
  }

  function nextUse(block, future, blockSize) {
    for (let i = 0; i < future.length; i++) {
      if (Math.floor(future[i] / blockSize) === block) return i + 1;
    }
    return null;
  }

  function residentWays(cache, g, setIndex) {
    const start = setStart(g, setIndex);
    return cache.lines
      .slice(start, start + g.ways)
      .map((line, way) => ({ line, way }))
      .filter(({ line }) => line.valid);
  }

  function arcResidentLists(cache, g, setIndex) {
    const residents = residentWays(cache, g, setIndex);
    return {
      t1: residents.filter(({ line }) => line.arcList === 'T1'),
      t2: residents.filter(({ line }) => line.arcList === 'T2'),
    };
  }

  function ghostHas(list, tag) {
    return list.some((entry) => entry.tag === tag);
  }

  function arcPlan(cache, g, setIndex, tag, full) {
    const set = cache.sets[setIndex];
    const arc = set.arc;
    const inB1 = ghostHas(arc.b1, tag);
    const inB2 = ghostHas(arc.b2, tag);
    let pAfter = arc.p;
    let delta = 0;
    if (inB1 && !inB2) {
      delta = Math.max(1, Math.floor(arc.b2.length / Math.max(1, arc.b1.length)));
      pAfter = Math.min(g.ways, pAfter + delta);
    } else if (inB2 && !inB1) {
      delta = Math.max(1, Math.floor(arc.b1.length / Math.max(1, arc.b2.length)));
      pAfter = Math.max(0, pAfter - delta);
    }
    const { t1, t2 } = arcResidentLists(cache, g, setIndex);
    let evictList = null;
    let victim = null;
    if (full) {
      const preferT1 = t1.length > 0 && (t1.length > pAfter || (inB2 && t1.length === pAfter));
      evictList = preferT1 ? 'T1' : 'T2';
      let pool = evictList === 'T1' ? t1 : t2;
      if (!pool.length) {
        evictList = evictList === 'T1' ? 'T2' : 'T1';
        pool = evictList === 'T1' ? t1 : t2;
      }
      if (pool.length) {
        victim = pool.reduce((best, current) => {
          if (current.line.lastUsed < best.line.lastUsed) return current;
          if (current.line.lastUsed === best.line.lastUsed && current.way < best.way) return current;
          return best;
        }, pool[0]);
      }
    }
    return {
      pBefore: arc.p,
      pAfter,
      delta,
      inB1,
      inB2,
      ghostHit: inB1 ? 'B1' : inB2 ? 'B2' : null,
      t1: t1.map(({ line, way }) => ({ way, tag: line.tag, block: line.block, lastUsed: line.lastUsed })),
      t2: t2.map(({ line, way }) => ({ way, tag: line.tag, block: line.block, lastUsed: line.lastUsed })),
      b1: arc.b1.map((x) => ({ ...x })),
      b2: arc.b2.map((x) => ({ ...x })),
      evictList,
      insertList: inB1 || inB2 ? 'T2' : 'T1',
      victim,
    };
  }

  function metaFor(cache, g, setIndex, line, way, policy, tick, future) {
    const base = {
      way,
      index: setStart(g, setIndex) + way,
      valid: line.valid,
      dirty: line.dirty,
      tag: line.tag,
      block: line.block,
      data: line.data,
      letter: line.valid ? blockLetter(line.block) : '·',
      insertedAt: line.insertedAt,
      lastUsed: line.lastUsed,
      frequency: line.frequency,
      arcList: line.arcList,
      rrpv: line.rrpv,
      path: pathLabel(way, g.ways),
    };
    if (!line.valid) {
      return { ...base, meta: { kind: 'free', label: 'state', value: 'free', display: 'free' } };
    }
    switch (policy) {
      case 'fifo':
        return { ...base, meta: { kind: 'fifo', insertedAt: line.insertedAt, age: tick - line.insertedAt, label: 'inserted', value: `#${line.insertedAt}`, display: `inserted #${line.insertedAt}` } };
      case 'lru':
        return { ...base, meta: { kind: 'lru', lastUsed: line.lastUsed, age: tick - line.lastUsed, label: 'last use', value: `#${line.lastUsed}`, display: `last #${line.lastUsed} · age ${tick - line.lastUsed}` } };
      case 'lfu':
        return { ...base, meta: { kind: 'lfu', frequency: line.frequency, lastUsed: line.lastUsed, label: 'frequency', value: `${line.frequency} ${line.frequency === 1 ? 'use' : 'uses'}`, display: `${line.frequency} ${line.frequency === 1 ? 'use' : 'uses'} · last #${line.lastUsed}` } };
      case 'random':
        return { ...base, meta: { kind: 'random', ticket: way, label: 'ticket', value: String(way), display: `ticket ${way}` } };
      case 'mru':
        return { ...base, meta: { kind: 'mru', lastUsed: line.lastUsed, age: tick - line.lastUsed, label: 'last use', value: `#${line.lastUsed}`, display: `last #${line.lastUsed} · age ${tick - line.lastUsed}` } };
      case 'optimal': {
        const n = nextUse(line.block, future, g.blockSize);
        return { ...base, meta: { kind: 'optimal', nextUse: n, label: 'next use', value: n == null ? 'never' : `+${n}`, display: n == null ? 'never used again' : `next in ${n} request${n === 1 ? '' : 's'}` } };
      }
      case 'plru':
        return { ...base, meta: { kind: 'plru', path: pathLabel(way, g.ways), pathBits: pathBits(way, g.ways), label: 'tree path', value: pathLabel(way, g.ways), display: `path ${pathLabel(way, g.ways)}` } };
      case 'arc':
        return { ...base, meta: { kind: 'arc', list: line.arcList, lastUsed: line.lastUsed, age: tick - line.lastUsed, label: 'ARC list', value: line.arcList || '—', display: `${line.arcList || '—'} · last #${line.lastUsed}` } };
      case 'srrip':
      case 'brrip':
        return { ...base, meta: { kind: 'rrip', rrpv: line.rrpv, max: MAX_RRPV, label: 'RRPV', value: String(line.rrpv), display: `RRPV ${line.rrpv} of ${MAX_RRPV}` } };
      default:
        return { ...base, meta: { kind: 'plain', label: 'state', value: line.valid ? 'valid' : 'free', display: line.valid ? 'valid' : 'free' } };
    }
  }

  function policyRule(policy) {
    return POLICY_INFO[policy].rule;
  }

  function policyTie(policy) {
    return POLICY_INFO[policy].tie;
  }

  function buildDecision(context) {
    const { policy, g, d, hit, way, victim, emptyWay, candidates, tick, future, arc, rrip, insertRrpv } = context;
    const info = POLICY_INFO[policy];
    const base = { policy, rule: info.rule, tie: info.tie };
    if (hit) {
      const line = candidates[way];
      let update;
      switch (policy) {
        case 'fifo': update = 'FIFO does not change insertion order on a hit.'; break;
        case 'lru': update = 'LRU refreshes this line to most recently used.'; break;
        case 'lfu': update = `LFU raises its count from ${line.frequency} to ${line.frequency + 1}; the last-use tick is refreshed for the tie-break.`; break;
        case 'random': update = 'Random has nothing to choose on a hit; no ticket is consumed.'; break;
        case 'mru': update = 'MRU refreshes this line to most recently used, making it the next likely victim.'; break;
        case 'optimal': update = 'Optimal has future knowledge but still evicts nothing on a hit.'; break;
        case 'plru': update = 'PLRU flips the tree bits on this path, pointing away from this line.'; break;
        case 'arc':
          update = line.arcList === 'T1'
            ? 'ARC promotes this line from T1 (recent) to T2 (frequent).'
            : 'ARC keeps this line in T2 and refreshes its recency.';
          break;
        case 'srrip':
          update = `SRRIP drops this line to RRPV 0, the near interval, so it is now the last line a later victim scan would take.`;
          break;
        case 'brrip':
          update = `BRRIP drops this line to RRPV 0 as well; only insertion is bimodal.`;
          break;
        default: update = '';
      }
      return {
        ...base,
        kind: 'hit',
        title: `Hit in line ${way} — no victim`,
        detail: `Tag ${d.tag} matches block ${d.block} (${d.letter}). ${update}`,
        meta: 'A hit never runs the victim rule.',
      };
    }
    if (emptyWay != null) {
      let insert = 'The new block gets a fresh insertion tick, last-use tick, and a frequency of 1.';
      if (policy === 'arc') insert = `ARC inserts the new block into ${arc.insertList}${arc.ghostHit ? ` after a ${arc.ghostHit} ghost hit` : ''}.`;
      if (policy === 'srrip') insert = `The new block enters at RRPV ${MAX_RRPV}, the farthest interval; a later hit pulls it to 0.`;
      if (policy === 'brrip') insert = `The new block enters at RRPV ${insertRrpv}, ${insertRrpv === MAX_RRPV ? 'the 1/32 roll came up short' : 'the usual entry value'}; a later hit pulls it to 0.`;
      return {
        ...base,
        kind: 'empty',
        title: `Miss — line ${emptyWay} is free`,
        detail: `The cache is not full, so no line has to be evicted. ${insert}`,
        meta: 'Replacement runs only when all four lines are valid.',
      };
    }

    const v = victim;
    const line = candidates[v.way];
    const others = candidates.filter((c) => c.valid && c.way !== v.way);
    const otherText = others.map((c) => `block ${c.block} (${c.meta.display})`).join(', ');
    let detail;
    switch (policy) {
      case 'fifo':
        detail = `Block ${line.block} (${line.letter}) entered at access #${line.insertedAt}, earlier than ${otherText}. A hit does not reset insertion order, so reuse cannot rescue an old line.`;
        break;
      case 'lru':
        detail = `Block ${line.block} (${line.letter}) was last used at access #${line.lastUsed}. The other resident lines were used later: ${otherText}. Hits refresh recency, so the coldest line leaves.`;
        break;
      case 'lfu': {
        const min = Math.min(...candidates.filter((c) => c.valid).map((c) => c.frequency));
        const tied = candidates.filter((c) => c.valid && c.frequency === min);
        const tieText = tied.length > 1
          ? ` It tied at ${min} access${min === 1 ? '' : 'es'} with ${tied.filter((c) => c.way !== v.way).map((c) => `block ${c.block}`).join(', ')}; the LRU tie-break picked the oldest last use (#${line.lastUsed}).`
          : '';
        detail = `Block ${line.block} (${line.letter}) has ${line.frequency} access${line.frequency === 1 ? '' : 'es'}, the fewest in the cache.${tieText}`;
        break;
      }
      case 'random': {
        const r = context.random;
        detail = `The seeded LCG advanced from ${r.before} to ${r.after} and produced r = ${r.value.toFixed(6)}. Ticket floor(r × ${g.lines}) = ${r.roll}, so line ${line.way} is evicted. The same seed reproduces this choice.`;
        break;
      }
      case 'mru':
        detail = `Block ${line.block} (${line.letter}) is the most recently used line, last touched at access #${line.lastUsed}. MRU deliberately evicts the newest line; ${otherText} stay despite being colder.`;
        break;
      case 'optimal':
        detail = `Using the remaining trace as future knowledge, block ${line.block} (${line.letter}) is ${line.meta.nextUse == null ? 'never used again' : `next used after ${line.meta.nextUse} request${line.meta.nextUse === 1 ? '' : 's'}`}. That is the farthest next use, so Belady evicts it. This is an offline benchmark, not an online policy.`;
        {
          const far = line.meta.nextUse == null ? Infinity : line.meta.nextUse;
          const tied = candidates.filter((c) => c.valid && (c.meta.nextUse == null ? Infinity : c.meta.nextUse) === far && c.way !== line.way);
          if (tied.length) detail += ` It tied with ${tied.map((c) => `block ${c.block}`).join(', ')}; the lowest line number breaks the tie.`;
        }
        break;
      case 'plru': {
        const bits = cachePlruBits(context);
        const path = pathBits(line.way, g.ways);
        const directions = path.map((b, i) => `${i === 0 ? 'root' : `level ${i}`} bit ${b} → ${b ? 'right' : 'left'}`).join(', ');
        detail = `The 4-line tree bits are [${bits.join(', ')}]. Walking them gives ${directions} and lands on line ${line.way} (block ${line.block}). Every access flips the bits on its path, so this is an approximation, not true LRU.`;
        break;
      }
      case 'arc': {
        const a = arc;
        const before = `${a.b1.length} B1 + ${a.t1.length} T1 + ${a.t2.length} T2 + ${a.b2.length} B2`;
        const ghost = a.ghostHit ? `The request is in ghost ${a.ghostHit}, so p moves from ${a.pBefore} to ${a.pAfter}. ` : `No ghost hit, so p stays at ${a.pBefore}. `;
        const why = a.evictList === 'T1'
          ? `|T1| = ${a.t1.length} and p = ${a.pAfter}${a.inB2 && a.t1.length === a.pAfter ? ', with the request in B2' : ''}, so ARC takes the LRU line from T1.`
          : `|T1| = ${a.t1.length} is not above p = ${a.pAfter}, so ARC takes the LRU line from T2.`;
        detail = `Lists before the fill: ${before}. ${ghost}${why} Block ${line.block} (${line.letter}) is the LRU member of ${a.evictList}, so it leaves and the new block enters ${a.insertList}.`;
        break;
      }
      case 'srrip':
      case 'brrip': {
        const r = rrip || { increments: 0, rrpvBefore: candidates.map((c) => c.rrpv), rrpvAfter: candidates.map((c) => c.rrpv) };
        const transitions = candidates.map((c) => `${c.letter} ${r.rrpvBefore[c.way]}→${r.rrpvAfter[c.way]}`).join(', ');
        const aged = r.increments === 0
          ? `The first scan found a line already at RRPV ${MAX_RRPV}, so nothing aged. `
          : `No line was at RRPV ${MAX_RRPV}. Every resident line aged one step at a time, ${r.increments} pass${r.increments === 1 ? '' : 'es'}, until one reached ${MAX_RRPV}: ${transitions}. `;
        const why = `Block ${line.block} (${line.letter}) is the first line at RRPV ${MAX_RRPV}, the farthest re-reference interval, so it leaves. `;
        const scale = `RRPV counts distance from the next reference: 0 is the near interval and ${MAX_RRPV} is the farthest. A hit drops a line to 0, so only blocks nobody touches drift out to ${MAX_RRPV}. `;
        const mode = policy === 'brrip'
          ? `BRRIP inserts at ${MAX_RRPV} with probability 1/32 and at ${MAX_RRPV - 1} otherwise; SRRIP always inserts at ${MAX_RRPV}. `
          : '';
        const rest = candidates
          .filter((c) => c.valid && c.way !== v.way)
          .map((c) => `block ${c.block}: ${r.rrpvBefore[c.way]} → ${r.rrpvAfter[c.way]}`)
          .join(', ');
        detail = `${aged}${why}${scale}${mode}Other lines after aging: ${rest}.`;
        break;
      }
      default:
        detail = `Block ${line.block} was selected by ${info.label}.`;
    }
    return {
      ...base,
      kind: 'victim',
      title: `${info.label} evicts line ${v.way} (block ${line.block})`,
      detail,
      meta: `Victim rule: ${info.rule}`,
    };
  }

  function cachePlruBits(context) {
    return context.plru ? context.plru.slice() : [];
  }

  function probe(cache, address, context = {}) {
    const g = geometry();
    const d = decode(address);
    const policy = cache.policy;
    const tick = cache.clock + 1;
    const future = Array.isArray(context.future) ? context.future : [];
    const start = setStart(g, d.set);
    const setState = cache.sets[d.set];
    let hitWay = -1;
    let emptyWay = -1;
    const candidates = [];
    for (let way = 0; way < g.ways; way++) {
      const line = cache.lines[start + way];
      if (line.valid && line.tag === d.tag) hitWay = way;
      if (!line.valid && emptyWay < 0) emptyWay = way;
      candidates.push(metaFor(cache, g, d.set, line, way, policy, tick, future));
    }
    const full = candidates.every((c) => c.valid);
    let victim = null;
    let random = null;
    let arc = null;
    let plruBits = null;
    let rrip = null;
    let insertRrpv = null;

    // The insert interval is the only difference between SRRIP and BRRIP:
    // SRRIP always inserts far, BRRIP draws it from the policy's LCG.
    if (isRrip(policy) && hitWay < 0) {
      if (policy === 'brrip') {
        const r = randomStep(cache.rng);
        insertRrpv = r.value < BRRIP_FAR_PROBABILITY ? MAX_RRPV : MAX_RRPV - 1;
        random = r;
      } else {
        insertRrpv = MAX_RRPV;
      }
    }

    if (hitWay >= 0) {
      // No victim.
    } else if (emptyWay >= 0) {
      if (policy === 'arc') arc = arcPlan(cache, g, d.set, d.tag, false);
      if (policy === 'plru') plruBits = setState.plru.slice();
    } else if (policy === 'random') {
      const r = randomStep(cache.rng);
      const roll = Math.floor(r.value * g.ways);
      random = { ...r, roll };
      victim = { way: roll, meta: candidates[roll].meta, line: candidates[roll] };
    } else if (policy === 'plru') {
      const way = plruVictim(setState, g.ways);
      plruBits = setState.plru.slice();
      victim = { way, meta: candidates[way].meta, line: candidates[way] };
    } else if (policy === 'optimal') {
      let best = 0;
      let far = -1;
      candidates.forEach((c, way) => {
        const n = c.meta.nextUse;
        const distance = n == null ? Infinity : n;
        if (distance > far) {
          far = distance;
          best = way;
        }
      });
      victim = { way: best, meta: candidates[best].meta, line: candidates[best] };
    } else if (policy === 'arc') {
      arc = arcPlan(cache, g, d.set, d.tag, true);
      if (arc.victim) {
        const v = arc.victim;
        victim = { way: v.way, meta: candidates[v.way].meta, line: candidates[v.way] };
      }
    } else if (isRrip(policy)) {
      rrip = rripPlan(cache, g, d.set, insertRrpv);
      // The board shows the value the rule actually compared, so an aged line
      // reports its post-aging interval rather than its stored one.
      candidates.forEach((c) => {
        const value = rrip.rrpvAfter[c.way];
        c.meta = { ...c.meta, rrpv: value, value: String(value), display: `RRPV ${value} of ${MAX_RRPV}` };
      });
      victim = { way: rrip.victimWay, meta: candidates[rrip.victimWay].meta, line: candidates[rrip.victimWay] };
    } else {
      let best = 0;
      const before = (way) => cache.lines[start + way];
      for (let way = 1; way < g.ways; way++) {
        const current = before(way);
        const incumbent = before(best);
        if (policy === 'fifo') {
          if (current.insertedAt < incumbent.insertedAt) best = way;
        } else if (policy === 'lfu') {
          if (current.frequency < incumbent.frequency) best = way;
          else if (current.frequency === incumbent.frequency && current.lastUsed < incumbent.lastUsed) best = way;
        } else if (policy === 'mru') {
          if (current.lastUsed > incumbent.lastUsed) best = way;
        } else if (current.lastUsed < incumbent.lastUsed) {
          best = way;
        }
      }
      victim = { way: best, meta: candidates[best].meta, line: candidates[best] };
    }

    // Attach candidate metadata and the chosen flags.
    candidates.forEach((c) => {
      c.isHit = c.way === hitWay;
      c.isVictim = !!victim && c.way === victim.way;
      c.isFree = !c.valid && c.way === emptyWay;
      c.isTarget = c.isHit || c.isVictim || c.isFree;
    });

    const targetWay = hitWay >= 0 ? hitWay : victim ? victim.way : emptyWay;
    const decision = buildDecision({
      policy,
      g,
      d,
      hit: hitWay >= 0,
      way: hitWay,
      victim,
      emptyWay: hitWay >= 0 ? null : emptyWay >= 0 ? emptyWay : null,
      candidates,
      tick,
      future,
      arc,
      random,
      plru: plruBits,
      rrip,
      insertRrpv,
    });

    return {
      policy,
      config: g,
      address,
      block: d.block,
      blockStart: d.blockStart,
      offset: d.offset,
      set: d.set,
      tag: d.tag,
      letter: d.letter,
      tagBits: g.tagBits,
      hit: hitWay >= 0,
      way: hitWay >= 0 ? hitWay : null,
      hitWay: hitWay >= 0 ? hitWay : null,
      emptyWay: hitWay >= 0 ? null : emptyWay,
      targetWay,
      full,
      victim,
      candidates,
      decision,
      clock: tick,
      random,
      arc,
      plru: plruBits,
      rrip,
      insertRrpv,
      future,
      needVictim: hitWay < 0 && emptyWay < 0,
    };
  }

  function cloneGhost(list) {
    return list.map((x) => ({ ...x }));
  }

  function trimArc(setState, cache, g, setIndex) {
    const arc = setState.arc;
    let t1 = 0;
    let t2 = 0;
    const start = setStart(g, setIndex);
    for (let way = 0; way < g.ways; way++) {
      const line = cache.lines[start + way];
      if (line.valid && line.arcList === 'T1') t1++;
      if (line.valid && line.arcList === 'T2') t2++;
    }
    arc.b1 = arc.b1.filter((x) => !arc.b2.some((y) => y.tag === x.tag));
    while (arc.b1.length + t1 > g.ways) arc.b1.shift();
    while (arc.b1.length + arc.b2.length + t1 + t2 > 2 * g.ways) {
      if (arc.b2.length) arc.b2.shift();
      else arc.b1.shift();
    }
  }

  function applyArcMiss(next, p) {
    if (p.policy !== 'arc' || !p.arc) return;
    const set = next.sets[p.set];
    const plan = p.arc;
    set.arc.p = plan.pAfter;
    const strip = (list) => list.filter((x) => x.tag !== p.tag);
    set.arc.b1 = strip(set.arc.b1);
    set.arc.b2 = strip(set.arc.b2);
    if (p.victim) {
      const victimLine = next.lines[p.targetWay];
      const ghostEntry = { tag: victimLine.tag, block: victimLine.block };
      if (victimLine.arcList === 'T1') {
        set.arc.b1 = set.arc.b1.filter((x) => x.tag !== ghostEntry.tag);
        set.arc.b1.push(ghostEntry);
      } else if (victimLine.arcList === 'T2') {
        set.arc.b2 = set.arc.b2.filter((x) => x.tag !== ghostEntry.tag);
        set.arc.b2.push(ghostEntry);
      }
    }
  }

  function commit(cache, p, context = {}) {
    if (!p || p.policy !== cache.policy) throw new Error('Probe does not belong to this cache.');
    const next = cloneCache(cache);
    const g = next.config;
    const start = setStart(g, p.set);
    next.clock = p.clock;
    next.accessCount += 1;
    if (p.random) next.rng = p.random.after;

    if (p.hit) {
      const line = next.lines[start + p.hitWay];
      line.lastUsed = p.clock;
      line.frequency += 1;
      if (p.policy === 'plru') updatePlru(next.sets[p.set], p.hitWay, g.ways);
      if (p.policy === 'arc') line.arcList = 'T2';
      if (isRrip(p.policy)) line.rrpv = 0;
      next.stats.hits += 1;
    } else {
      next.stats.misses += 1;
      if (p.victim) next.stats.evictions += 1;
      if (p.policy === 'arc') applyArcMiss(next, p);
      // RRIP ages every resident line before the fill, so the new block starts
      // from the aged state rather than from the pre-scan one.
      if (p.rrip && p.rrip.increments) {
        for (let way = 0; way < g.ways; way++) {
          const resident = next.lines[start + way];
          if (!resident.valid) continue;
          const value = resident.rrpv == null ? 0 : resident.rrpv;
          resident.rrpv = Math.min(MAX_RRPV, value + p.rrip.increments);
        }
      }
      const data = context.data != null ? String(context.data) : dataForBlock(p.block, g.blockSize);
      const old = next.lines[start + p.targetWay];
      const evicted = old.valid
        ? { way: p.targetWay, tag: old.tag, block: old.block, data: old.data, arcList: old.arcList }
        : null;
      next.lines[start + p.targetWay] = {
        valid: true,
        dirty: false,
        tag: p.tag,
        block: p.block,
        data,
        insertedAt: p.clock,
        lastUsed: p.clock,
        frequency: 1,
        arcList: p.policy === 'arc' ? (p.arc ? p.arc.insertList : 'T1') : null,
        rrpv: isRrip(p.policy) ? p.insertRrpv : null,
      };
      if (p.policy === 'plru') updatePlru(next.sets[p.set], p.targetWay, g.ways);
      if (p.policy === 'arc') trimArc(next.sets[p.set], next, g, p.set);
      p.evicted = evicted;
    }
    p.stats = { ...next.stats };
    p.filledWay = p.hit ? null : p.targetWay;
    p.filledLine = { ...next.lines[start + p.targetWay] };
    p.cache = next;
    return { cache: next, event: p };
  }

  function access(cache, address, context = {}) {
    const p = probe(cache, address, context);
    return commit(cache, p, context);
  }

  function simulate(policy, requests, options = {}) {
    let cache = createCache(policy, { seed: options.seed });
    const events = [];
    requests.forEach((address, index) => {
      const data = options.dataForBlock ? options.dataForBlock(Math.floor(address / cache.config.blockSize)) : undefined;
      const result = access(cache, address, {
        future: requests.slice(index + 1),
        data,
      });
      cache = result.cache;
      events.push(result.event);
    });
    return { cache, events, stats: { ...cache.stats }, config: cache.config, policy };
  }

  function comparePolicies(requests, options = {}) {
    const policies = Array.isArray(options.policies) ? options.policies : POLICIES;
    return policies.map((policy) => {
      const result = simulate(policy, requests, options);
      return {
        policy,
        label: POLICY_INFO[policy].label,
        stats: result.stats,
        hitRate: requests.length ? result.stats.hits / requests.length : 0,
        victims: result.events
          .filter((event) => event.victim)
          .map((event) => ({
            block: event.victim.line.block,
            letter: event.victim.line.letter,
            way: event.victim.way,
            request: event.block,
          })),
        events: result.events,
      };
    });
  }

  function parseRequests(text, max = 24) {
    const tokens = String(text || '').trim().split(/[\s,;→]+/).filter(Boolean);
    if (!tokens.length) throw new Error('Add at least one CPU request.');
    if (tokens.length > max) throw new Error(`Use at most ${max} requests.`);
    return tokens.map((token) => {
      if (!/^(0x[\da-f]+|\d+)$/i.test(token)) throw new Error(`Invalid request “${token}”. Use 0x10 or 16.`);
      const n = /^0x/i.test(token) ? parseInt(token, 16) : Number(token);
      if (!Number.isInteger(n) || n < 0 || n > 255) throw new Error('Requests are 8-bit addresses: 0 to 255.');
      return n;
    });
  }

  function parseAddress(text) {
    const value = String(text || '').trim();
    if (!/^(0x[\da-f]+|\d+)$/i.test(value)) throw new Error('Use a decimal address or a 0x-prefixed hex address.');
    const n = /^0x/i.test(value) ? parseInt(value, 16) : Number(value);
    if (!Number.isInteger(n) || n < 0 || n > 255) throw new Error('Addresses are 8-bit: 0 to 255.');
    return n;
  }

  const api = {
    POLICIES,
    RRIP_POLICIES,
    ALL_POLICIES,
    MAX_RRPV,
    POLICY_INFO,
    CACHE,
    DEFAULT_SEED,
    geometry,
    decode,
    createCache,
    cloneCache,
    probe,
    commit,
    access,
    simulate,
    comparePolicies,
    dataForBlock,
    nextUse,
    pathBits,
    pathLabel,
    updatePlru,
    plruVictim,
    blockLetter,
    parseRequests,
    parseAddress,
    hex,
    randomStep,
    isRrip,
    rripPlan,
  };

  Object.assign(root, { CacheReplacementModel: api });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
