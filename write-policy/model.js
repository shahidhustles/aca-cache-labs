/* Cache write-policy model. Pure functions, no DOM.
 *
 * Two independent choices:
 *   write-hit policy  : write-through | write-back
 *   write-miss policy : write-allocate | no-write-allocate (write around)
 *
 * Geometry (direct, 2-way, 4-way, full) is deliberately secondary. It only
 * decides where a fetched block can live and which candidate LRU picks.
 */
(function (root) {
  'use strict';

  const HIT_POLICIES = ['write-through', 'write-back'];
  const MISS_POLICIES = ['write-allocate', 'no-write-allocate'];
  const ASSOCIATIVITIES = ['direct', '2-way', '4-way', 'full'];
  const OPS = ['R', 'W'];

  const HIT_LABEL = {
    'write-through': 'Write-through',
    'write-back': 'Write-back',
  };
  const MISS_LABEL = {
    'write-allocate': 'Write allocate',
    'no-write-allocate': 'No-write allocate',
  };
  const ASSOC_LABEL = {
    direct: 'Direct-mapped',
    '2-way': '2-way set associative',
    '4-way': '4-way set associative',
    full: 'Fully associative',
  };

  const isPow2 = (n) => Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
  const log2 = (n) => Math.round(Math.log2(n));

  function normalizeAssociativity(value) {
    if (value === 1 || value === 'direct' || value === '1-way') return 'direct';
    if (value === 2 || value === '2' || value === '2-way') return '2-way';
    if (value === 4 || value === '4' || value === '4-way') return '4-way';
    if (value === 'full' || value === 'fully' || value === 'fully-associative') return 'full';
    throw new Error('Associativity must be direct, 2-way, 4-way, or full.');
  }

  function geometry(config = {}) {
    const lines = config.lines == null ? 4 : Number(config.lines);
    const blockSize = config.blockSize == null ? 4 : Number(config.blockSize);
    const associativity = normalizeAssociativity(config.associativity == null ? 'direct' : config.associativity);
    if (!isPow2(lines) || lines < 2 || lines > 16) {
      throw new Error('Cache lines must be a power of two from 2 to 16.');
    }
    if (!isPow2(blockSize) || blockSize < 2 || blockSize > 16) {
      throw new Error('Block size must be a power of two from 2 to 16 bytes.');
    }
    let ways;
    if (associativity === 'direct') ways = 1;
    else if (associativity === 'full') ways = lines;
    else ways = Number(associativity.split('-')[0]);
    if (ways < 1 || ways > lines || lines % ways !== 0) {
      throw new Error('Associativity must divide the number of cache lines.');
    }
    const sets = lines / ways;
    const offsetBits = log2(blockSize);
    const indexBits = log2(sets);
    const tagBits = 8 - offsetBits - indexBits;
    if (tagBits < 1) {
      throw new Error('This geometry leaves no tag bits in an 8-bit address.');
    }
    return {
      lines,
      blockSize,
      associativity,
      ways,
      sets,
      offsetBits,
      indexBits,
      tagBits,
      fullEquivalent: ways === lines,
      label: ASSOC_LABEL[associativity],
    };
  }

  function normalizePolicy(hitPolicy, missPolicy) {
    if (!HIT_POLICIES.includes(hitPolicy)) {
      throw new Error('Write-hit policy must be write-through or write-back.');
    }
    if (!MISS_POLICIES.includes(missPolicy)) {
      throw new Error('Write-miss policy must be write-allocate or no-write-allocate.');
    }
    return { hitPolicy, missPolicy };
  }

  function pairingName(hitPolicy, missPolicy) {
    return `${HIT_LABEL[hitPolicy]} + ${MISS_LABEL[missPolicy]}`;
  }

  function addressByte(address) {
    if (!Number.isInteger(address) || address < 0 || address > 255) {
      throw new Error('Addresses are 8-bit: 0 to 255.');
    }
    return address;
  }

  function decode(address, config) {
    const g = geometry(config);
    addressByte(address);
    const block = Math.floor(address / g.blockSize);
    const offset = address % g.blockSize;
    const set = block % g.sets;
    const tag = Math.floor(block / g.sets);
    return {
      address,
      block,
      blockStart: block * g.blockSize,
      offset,
      set,
      tag,
      ...g,
    };
  }

  function bits(address, config) {
    const d = decode(address, config);
    const bin = address.toString(2).padStart(8, '0');
    const tagBin = bin.slice(0, d.tagBits);
    const indexBin = d.indexBits ? bin.slice(d.tagBits, d.tagBits + d.indexBits) : '';
    const offsetBin = bin.slice(8 - d.offsetBits);
    return { ...d, width: 8, tagBin, indexBin, offsetBin };
  }

  function emptyCache(config) {
    const g = geometry(config);
    const cache = [];
    for (let i = 0; i < g.lines; i++) {
      const set = Math.floor(i / g.ways);
      const way = i % g.ways;
      cache.push({
        index: i,
        set,
        way,
        valid: false,
        dirty: false,
        tag: null,
        block: null,
        data: null,
        lastUsed: 0,
      });
    }
    return cache;
  }

  function cloneLine(line) {
    return {
      ...line,
      data: line.data ? line.data.slice() : null,
    };
  }

  function cloneCache(cache) {
    return cache.map(cloneLine);
  }

  function validateMemory(memory) {
    if (!Array.isArray(memory) || memory.length !== 256) {
      throw new Error('Memory must contain exactly 256 byte values.');
    }
    for (let i = 0; i < memory.length; i++) {
      if (!Number.isInteger(memory[i]) || memory[i] < 0 || memory[i] > 255) {
        throw new Error(`Memory byte at 0x${i.toString(16).padStart(2, '0').toUpperCase()} is invalid.`);
      }
    }
  }

  function validateCache(cache, g) {
    if (!Array.isArray(cache) || cache.length !== g.lines) {
      throw new Error('Cache line count does not match the selected geometry.');
    }
  }

  function locate(cache, config, d) {
    const g = geometry(config);
    const start = d.set * g.ways;
    const end = start + g.ways;
    let hit = -1;
    let empty = -1;
    let victim = start;
    let oldest = Infinity;
    for (let i = start; i < end; i++) {
      const line = cache[i];
      if (line.valid && line.tag === d.tag) {
        hit = i;
        break;
      }
      if (!line.valid && empty < 0) empty = i;
      if (line.valid && line.lastUsed < oldest) {
        oldest = line.lastUsed;
        victim = i;
      }
    }
    const replacement = hit < 0 && empty < 0;
    const lineIndex = hit >= 0 ? hit : empty >= 0 ? empty : victim;
    return {
      hit: hit >= 0,
      lineIndex,
      line: cache[lineIndex],
      start,
      end,
      empty: empty >= 0 ? empty : null,
      replacement,
      victim: replacement ? cache[victim] : null,
      victimIndex: replacement ? victim : null,
    };
  }

  function emptyCounters() {
    return {
      accesses: 0,
      reads: 0,
      writes: 0,
      hits: 0,
      misses: 0,
      writeHits: 0,
      writeMisses: 0,
      blockFetches: 0,
      memoryReads: 0,
      memoryWrites: 0,
      dirtyWritebacks: 0,
      bytesFetched: 0,
      bytesWritten: 0,
    };
  }

  function cloneCounters(counters) {
    return { ...counters };
  }

  function makeDefaultMemory() {
    const prefix = [
      0x1a, 0x2b, 0x3c, 0x4d,
      0x5e, 0x6f, 0x70, 0x81,
      0x92, 0xa3, 0xb4, 0xc5,
      0xd6, 0xe7, 0xf8, 0x09,
      0x11, 0x22, 0x33, 0x44,
      0x55, 0x66, 0x77, 0x88,
      0x99, 0xaa, 0xbb, 0xcc,
      0xdd, 0xee, 0xff, 0x00,
    ];
    return Array.from({ length: 256 }, (_, i) =>
      i < prefix.length ? prefix[i] : ((Math.imul(i + 1, 37) + 0x5a) & 0xff)
    );
  }

  const hex = (n, width = 2) => '0x' + Number(n).toString(16).toUpperCase().padStart(width, '0');
  const hexByte = (n) => Number(n).toString(16).toUpperCase().padStart(2, '0');
  const formatBytes = (bytes) => bytes.map(hexByte).join(' ');

  function parseAddress(text) {
    const s = String(text == null ? '' : text).trim();
    if (!/^(0x[\da-f]+|\d+)$/i.test(s)) {
      throw new Error('Use a decimal address or a 0x-prefixed hex address.');
    }
    const n = /^0x/i.test(s) ? parseInt(s, 16) : Number(s);
    if (!Number.isInteger(n) || n < 0 || n > 255) {
      throw new Error('Addresses are 8-bit: 0 to 255.');
    }
    return n;
  }

  function parseByte(text) {
    const s = String(text == null ? '' : text).trim();
    if (!/^(0x)?[\da-f]{1,2}$/i.test(s)) {
      throw new Error('Bytes are one or two hexadecimal digits, for example 0A or FF.');
    }
    const n = parseInt(s.replace(/^0x/i, ''), 16);
    if (!Number.isInteger(n) || n < 0 || n > 255) {
      throw new Error('A byte must be between 00 and FF.');
    }
    return n;
  }

  function parseTrace(text, max = 24) {
    let source = String(text == null ? '' : text).trim();
    if (!source) throw new Error('Add at least one read or write.');
    // Allow spaces between operations on one line, as well as commas and newlines.
    source = source.replace(/\s+(?=[WR]\s*:)/gi, '\n');
    const tokens = source.split(/[\n,;]+/).map((t) => t.trim()).filter(Boolean);
    if (!tokens.length) throw new Error('Add at least one read or write.');
    if (tokens.length > max) throw new Error(`Use at most ${max} operations.`);
    return tokens.map((token, index) => {
      const m = token.match(/^([WR])\s*:\s*(0x[\da-f]+|\d+)(?:\s*=\s*([\da-f]{1,2}))?$/i);
      if (!m) {
        throw new Error(`Cannot read “${token}”. Use W:0x00=AA or R:0x00.`);
      }
      const op = m[1].toUpperCase();
      if (!OPS.includes(op)) throw new Error(`Operation ${index + 1} must be R or W.`);
      const address = parseAddress(m[2]);
      if (op === 'R' && m[3] != null) {
        throw new Error(`Read “${token}” should not have a value.`);
      }
      if (op === 'W' && m[3] == null) {
        throw new Error(`Write “${token}” needs a hex byte value, for example W:0x00=AA.`);
      }
      return op === 'W'
        ? { op, address, value: parseByte(m[3]) }
        : { op, address };
    });
  }

  function formatAccess(access) {
    return access.op === 'W'
      ? `W:${hex(access.address)}=${hexByte(access.value)}`
      : `R:${hex(access.address)}`;
  }

  function formatTrace(trace) {
    return trace.map(formatAccess).join('\n');
  }

  const TAGS = {
    lookup: 'REQ',
    'write-hit': 'HIT',
    'dirty-mark': 'DIRTY',
    'write-through': 'MEM',
    writeback: 'WB',
    fetch: 'FETCH',
    fill: 'FILL',
    'write-around': 'BYPASS',
    'read-hit': 'HIT',
    'read-return': 'DATA',
    complete: 'DONE',
  };

  const PHASES = {
    lookup: 'LOOKUP',
    'write-hit': 'CACHE WRITE',
    'dirty-mark': 'DIRTY BIT',
    'write-through': 'MEMORY WRITE',
    writeback: 'DIRTY EVICTION',
    fetch: 'MEMORY READ',
    fill: 'CACHE FILL',
    'write-around': 'WRITE AROUND',
    'read-hit': 'CACHE READ',
    'read-return': 'DATA RETURN',
    complete: 'COMPLETE',
  };

  function executeAccess(input, access, config, hitPolicy, missPolicy) {
    const g = geometry(config);
    normalizePolicy(hitPolicy, missPolicy);
    if (!access || !OPS.includes(access.op)) throw new Error('An access must be a read (R) or a write (W).');
    addressByte(access.address);
    if (access.op === 'W' && (!Number.isInteger(access.value) || access.value < 0 || access.value > 255)) {
      throw new Error('A write needs a byte value from 0 to 255.');
    }
    if (!input || !Array.isArray(input.cache) || !Array.isArray(input.memory)) {
      throw new Error('The simulator needs cache and memory state.');
    }
    validateCache(input.cache, g);
    validateMemory(input.memory);
    const beforeCounters = input.counters ? { ...emptyCounters(), ...input.counters } : emptyCounters();
    const memory = input.memory.slice();
    const cache = cloneCache(input.cache);
    const counters = cloneCounters(beforeCounters);
    let clock = Number.isFinite(input.clock) ? input.clock : 0;
    const d = decode(access.address, g);
    const loc = locate(cache, config, d);
    const accessCopy = access.op === 'W'
      ? { op: 'W', address: access.address, value: access.value }
      : { op: 'R', address: access.address };
    const steps = [];

    counters.accesses++;
    if (access.op === 'W') counters.writes++;
    else counters.reads++;
    if (loc.hit) counters.hits++;
    else counters.misses++;
    if (access.op === 'W') {
      if (loc.hit) counters.writeHits++;
      else counters.writeMisses++;
    }

    function addStep(kind, title, detail, opts = {}) {
      const lineIndex = opts.lineIndex == null ? (opts.showLine == null ? null : opts.showLine) : opts.lineIndex;
      const step = {
        kind,
        phase: PHASES[kind] || kind.toUpperCase(),
        tag: TAGS[kind] || 'INFO',
        tone: opts.tone || 'neutral',
        title,
        detail,
        access: accessCopy,
        decoded: d,
        lineIndex,
        activeOffset: opts.activeOffset == null ? null : opts.activeOffset,
        path: opts.path || null,
        direction: opts.direction || 'forward',
        wire: opts.wire || null,
        value: opts.value == null ? null : opts.value,
        data: opts.data ? opts.data.slice() : null,
        range: opts.range ? { ...opts.range } : null,
        nodes: opts.nodes || [],
        counters: cloneCounters(counters),
        cache: cloneCache(cache),
        memory: memory.slice(),
        clock,
      };
      steps.push(step);
      return step;
    }

    function readMemoryBlock(block) {
      const start = block * g.blockSize;
      return memory.slice(start, start + g.blockSize);
    }

    function fetchBlock(block, lineIndex, reason) {
      const data = readMemoryBlock(block);
      counters.blockFetches++;
      counters.memoryReads++;
      counters.bytesFetched += g.blockSize;
      addStep('fetch', `Fetch block ${block}`, `${reason} DRAM returns ${g.blockSize} bytes: ${formatBytes(data)}.`, {
        lineIndex,
        data,
        range: { start: block * g.blockSize, length: g.blockSize },
        path: 'cache-memory',
        direction: 'reverse',
        wire: 'fetch',
        nodes: ['cache', 'memory'],
        tone: 'fetch',
      });
      return data;
    }

    function fillLine(data, block) {
      const line = cache[loc.lineIndex];
      line.valid = true;
      line.dirty = false;
      line.tag = d.tag;
      line.block = block;
      line.data = data.slice();
      line.lastUsed = ++clock;
      addStep('fill', `Allocate line ${line.index}`, `Block ${block}, tag ${d.tag} and ${g.blockSize} bytes are now in line ${line.index}. V=1, D=0.`, {
        lineIndex: line.index,
        data,
        nodes: ['cache'],
        tone: 'fill',
      });
      return line;
    }

    function writeBackVictim(line) {
      const start = line.block * g.blockSize;
      for (let i = 0; i < g.blockSize; i++) memory[start + i] = line.data[i];
      counters.memoryWrites++;
      counters.dirtyWritebacks++;
      counters.bytesWritten += g.blockSize;
      addStep(
        'writeback',
        `Dirty eviction · block ${line.block}`,
        `Line ${line.index} is dirty. The whole ${g.blockSize}-byte block is written back before reuse: ${formatBytes(line.data)}.`,
        {
          lineIndex: line.index,
          data: line.data,
          range: { start, length: g.blockSize },
          path: 'cache-memory',
          direction: 'forward',
          wire: 'writeback',
          nodes: ['cache', 'memory'],
          tone: 'writeback',
        }
      );
    }

    addStep(
      'lookup',
      loc.hit
        ? `${access.op === 'W' ? 'Write' : 'Read'} hit · line ${loc.lineIndex}`
        : `${access.op === 'W' ? 'Write' : 'Read'} miss · set ${d.set}`,
      `${access.op === 'W' ? `CPU writes 0x${hexByte(access.value)} at` : 'CPU reads'} ${hex(d.address)} → block ${d.block}, set ${d.set}, tag ${d.tag}, byte offset ${d.offset}. ` +
        (loc.hit
          ? `Tag ${d.tag} matches line ${loc.lineIndex}.`
          : `Tag ${d.tag} is not in set ${d.set}.`),
      {
        lineIndex: loc.lineIndex,
        activeOffset: d.offset,
        value: access.op === 'W' ? access.value : null,
        path: 'cpu-cache',
        direction: 'forward',
        wire: 'lookup',
        nodes: ['cpu', 'cache'],
        tone: loc.hit ? 'hit' : 'miss',
      }
    );

    if (access.op === 'R') {
      if (loc.hit) {
        const line = cache[loc.lineIndex];
        line.lastUsed = ++clock;
        const value = line.data[d.offset];
        addStep('read-hit', `Read hit · line ${loc.lineIndex}`, `Byte ${d.offset} of block ${line.block} is ${hexByte(value)}. The line stays ${line.dirty ? 'dirty' : 'clean'}.`, {
          lineIndex: line.index,
          activeOffset: d.offset,
          value,
          path: 'cpu-cache',
          direction: 'reverse',
          wire: 'read',
          nodes: ['cpu', 'cache'],
          tone: 'hit',
        });
        addStep('complete', `Read complete`, `${hex(d.address)} returns ${hexByte(value)} from cache. No memory read or write is needed.`, {
          lineIndex: line.index,
          value,
          tone: 'complete',
        });
      } else {
        if (loc.replacement && loc.victim.dirty) writeBackVictim(loc.victim);
        const data = fetchBlock(d.block, loc.lineIndex, `Read miss in set ${d.set}.`);
        const line = fillLine(data, d.block);
        const value = line.data[d.offset];
        addStep('read-return', `Return byte ${d.offset}`, `${hexByte(value)} travels from line ${line.index} to the CPU. Read misses allocate a line regardless of the write-miss policy.`, {
          lineIndex: line.index,
          activeOffset: d.offset,
          value,
          path: 'cpu-cache',
          direction: 'reverse',
          wire: 'read',
          nodes: ['cpu', 'cache'],
          tone: 'hit',
        });
        addStep('complete', `Read complete`, `${hex(d.address)} returns ${hexByte(value)} from the newly allocated line.`, {
          lineIndex: line.index,
          activeOffset: d.offset,
          value,
          tone: 'complete',
        });
      }
      const tx = {
        access: accessCopy,
        decoded: d,
        hit: loc.hit,
        lineIndex: loc.hit ? loc.lineIndex : loc.lineIndex,
        steps,
        cache: cloneCache(cache),
        memory: memory.slice(),
        counters: cloneCounters(counters),
        clock,
        hitPolicy,
        missPolicy,
      };
      return tx;
    }

    // Write access.
    if (loc.hit) {
      const line = cache[loc.lineIndex];
      line.data[d.offset] = access.value;
      line.lastUsed = ++clock;
      if (hitPolicy === 'write-through') line.dirty = false;
      addStep('write-hit', `Write into line ${line.index}`, `Byte offset ${d.offset} ← ${hexByte(access.value)}. ${hitPolicy === 'write-back' ? 'The cache copy changes; DRAM is left alone for now.' : 'The cache copy changes; write-through will update DRAM next.'}`, {
        lineIndex: line.index,
        activeOffset: d.offset,
        value: access.value,
        path: 'cpu-cache',
        direction: 'forward',
        wire: 'write',
        nodes: ['cpu', 'cache'],
        tone: 'hit',
      });
      if (hitPolicy === 'write-back') {
        line.dirty = true;
        addStep('dirty-mark', `Dirty bit ← 1`, `Line ${line.index} now differs from DRAM, so D=1. The ${g.blockSize}-byte block will be written back only when this line is evicted.`, {
          lineIndex: line.index,
          activeOffset: d.offset,
          value: access.value,
          nodes: ['cache'],
          tone: 'dirty',
        });
      } else {
        memory[d.address] = access.value;
        counters.memoryWrites++;
        counters.bytesWritten += 1;
        addStep('write-through', `Write through to DRAM`, `Byte ${hex(d.address)} ← ${hexByte(access.value)} in memory too. The line remains clean (D=0).`, {
          lineIndex: line.index,
          activeOffset: d.offset,
          value: access.value,
          range: { start: d.address, length: 1 },
          path: 'cache-memory',
          direction: 'forward',
          wire: 'write-through',
          nodes: ['cache', 'memory'],
          tone: 'memory',
        });
      }
      addStep('complete', `Write complete`, `${hex(d.address)} = ${hexByte(access.value)}. ${hitPolicy === 'write-back' ? `DRAM still holds the old block until line ${line.index} is evicted.` : 'Cache and DRAM agree.'}`, {
        lineIndex: line.index,
        activeOffset: d.offset,
        value: access.value,
        nodes: [],
        tone: 'complete',
      });
    } else if (missPolicy === 'write-allocate') {
      if (loc.replacement && loc.victim.dirty) writeBackVictim(loc.victim);
      const data = fetchBlock(d.block, loc.lineIndex, `Write allocate fetches block ${d.block} before the write.`);
      const line = fillLine(data, d.block);
      line.data[d.offset] = access.value;
      line.lastUsed = ++clock;
      if (hitPolicy === 'write-back') line.dirty = true;
      addStep(
        'write-hit',
        `Write allocated byte ${d.offset}`,
        `After the fill, line ${line.index} byte ${d.offset} ← ${hexByte(access.value)}. ` +
          (hitPolicy === 'write-back' ? 'The line is marked dirty; the write is deferred.' : 'The line stays clean; write-through updates DRAM next.'),
        {
          lineIndex: line.index,
          activeOffset: d.offset,
          value: access.value,
          path: 'cpu-cache',
          direction: 'forward',
          wire: 'write',
          nodes: ['cpu', 'cache'],
          tone: 'hit',
        }
      );
      if (hitPolicy === 'write-through') {
        memory[d.address] = access.value;
        counters.memoryWrites++;
        counters.bytesWritten += 1;
        addStep('write-through', `Write through to DRAM`, `Byte ${hex(d.address)} ← ${hexByte(access.value)} in memory. The newly filled line stays clean.`, {
          lineIndex: line.index,
          activeOffset: d.offset,
          value: access.value,
          range: { start: d.address, length: 1 },
          path: 'cache-memory',
          direction: 'forward',
          wire: 'write-through',
          nodes: ['cache', 'memory'],
          tone: 'memory',
        });
      }
      addStep('complete', `Write complete`, `${hex(d.address)} = ${hexByte(access.value)}. ${hitPolicy === 'write-back' ? 'The dirty line will flush on eviction.' : 'Cache and DRAM agree.'}`, {
        lineIndex: line.index,
        activeOffset: d.offset,
        value: access.value,
        nodes: [],
        tone: 'complete',
      });
    } else {
      memory[d.address] = access.value;
      counters.memoryWrites++;
      counters.bytesWritten += 1;
      addStep(
        'write-around',
        `Write around · no fill`,
        `No-write allocate writes ${hexByte(access.value)} straight to DRAM at ${hex(d.address)}. The cache is not filled: no valid line is created and no eviction happens.`,
        {
          lineIndex: null,
          value: access.value,
          range: { start: d.address, length: 1 },
          path: 'bypass',
          direction: 'forward',
          wire: 'bypass',
          nodes: ['cpu', 'memory'],
          tone: 'bypass',
        }
      );
      addStep('complete', `Write complete`, `${hex(d.address)} = ${hexByte(access.value)} in DRAM. The cache still has no copy of block ${d.block}.`, {
        lineIndex: null,
        value: access.value,
        nodes: [],
        tone: 'complete',
      });
    }

    return {
      access: accessCopy,
      decoded: d,
      hit: loc.hit,
      lineIndex: loc.lineIndex,
      steps,
      cache: cloneCache(cache),
      memory: memory.slice(),
      counters: cloneCounters(counters),
      clock,
      hitPolicy,
      missPolicy,
    };
  }

  function runTrace(options = {}) {
    const config = geometry(options.config || {});
    const { hitPolicy, missPolicy } = normalizePolicy(
      options.hitPolicy || 'write-back',
      options.missPolicy || 'write-allocate'
    );
    if (!Array.isArray(options.trace) || options.trace.length === 0) {
      throw new Error('Add at least one read or write.');
    }
    if (options.trace.length > 24) throw new Error('Use at most 24 operations.');
    let memory = options.memory ? options.memory.slice() : makeDefaultMemory();
    validateMemory(memory);
    let state = {
      cache: emptyCache(config),
      memory,
      counters: emptyCounters(),
      clock: 0,
    };
    const transactions = [];
    for (const access of options.trace) {
      const tx = executeAccess(state, access, config, hitPolicy, missPolicy);
      transactions.push(tx);
      state = {
        cache: tx.cache,
        memory: tx.memory,
        counters: tx.counters,
        clock: tx.clock,
      };
    }
    return {
      config,
      hitPolicy,
      missPolicy,
      pairing: pairingName(hitPolicy, missPolicy),
      trace: options.trace.map((a) => ({ ...a })),
      memory: state.memory,
      cache: state.cache,
      counters: state.counters,
      transactions,
    };
  }

  const api = {
    HIT_POLICIES,
    MISS_POLICIES,
    ASSOCIATIVITIES,
    HIT_LABEL,
    MISS_LABEL,
    ASSOC_LABEL,
    normalizeAssociativity,
    geometry,
    normalizePolicy,
    pairingName,
    decode,
    bits,
    emptyCache,
    cloneLine,
    cloneCache,
    emptyCounters,
    makeDefaultMemory,
    locate,
    executeAccess,
    runTrace,
    parseAddress,
    parseByte,
    parseTrace,
    formatAccess,
    formatTrace,
    hex,
    hexByte,
    formatBytes,
  };

  Object.assign(root, { CacheWriteModel: api });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
