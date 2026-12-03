/* Cache placement model. Pure functions, no DOM. */
(function (root) {
  'use strict';

  const MAPPINGS = ['direct', 'set', 'full'];
  const INDEXES = ['modulo', 'hashed'];
  const isPow2 = (n) => Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;

  // The index function is a second, independent geometry choice. It has a
  // default, so a config that never mentions it decodes exactly as before.
  function indexOf(config) {
    const index = config.index == null ? 'modulo' : config.index;
    if (!INDEXES.includes(index)) throw new Error('Index function must be modulo or hashed.');
    return index;
  }

  // modulo: set = block mod sets (a contiguous slice of the block number).
  // hashed: fold the block number back on itself before masking, so nearby
  // blocks that would share a set are spread out.
  function setOf(block, sets, index) {
    if (index === 'hashed') return (block ^ (block >>> Math.log2(sets))) & (sets - 1);
    return block % sets;
  }

  function geometry(config) {
    const lines = Number(config.lines);
    const blockSize = Number(config.blockSize);
    const mapping = config.mapping;
    if (!MAPPINGS.includes(mapping)) throw new Error('Choose direct, set associative, or fully associative mapping.');
    indexOf(config);
    if (!isPow2(lines) || lines < 2 || lines > 64) throw new Error('Cache lines must be a power of two from 2 to 64.');
    if (!isPow2(blockSize) || blockSize < 2 || blockSize > 16) throw new Error('Block size must be a power of two from 2 to 16 bytes.');
    let ways = mapping === 'direct' ? 1 : mapping === 'full' ? lines : Math.min(Number(config.ways) || 2, lines);
    if (!isPow2(ways) || ways < 1) throw new Error('Associativity must be a power of two.');
    const sets = lines / ways;
    if (!Number.isInteger(sets)) throw new Error('Associativity must divide the line count.');
    return { lines, ways, sets, blockSize, mapping };
  }

  function decode(address, config) {
    const g = geometry(config);
    if (!Number.isInteger(address) || address < 0 || address > 255) throw new Error('Addresses are 8-bit: 0 to 255.');
    const index = indexOf(config);
    const block = Math.floor(address / g.blockSize);
    const offset = address % g.blockSize;
    const set = setOf(block, g.sets, index);
    // A hashed index is not a field of the address, so the block number cannot
    // be split. The tag becomes the whole block number instead.
    const tag = index === 'hashed' ? block : Math.floor(block / g.sets);
    return { address, block, offset, set, tag, index, ...g };
  }

  function bits(address, config) {
    const d = decode(address, config);
    const width = 8;
    const offsetBits = Math.log2(d.blockSize);
    const indexBits = Math.log2(d.sets);
    const hashed = d.index === 'hashed';
    const tagBits = hashed ? width - offsetBits : width - offsetBits - indexBits;
    if (tagBits < 0) throw new Error('This geometry has no tag bits left.');
    const bin = address.toString(2).padStart(width, '0');
    return {
      ...d,
      width,
      offsetBits,
      indexBits,
      tagBits,
      hashed,
      tagBin: bin.slice(0, tagBits),
      indexBin: hashed || !indexBits ? '' : bin.slice(tagBits, tagBits + indexBits),
      offsetBin: bin.slice(width - offsetBits),
    };
  }

  function emptyCache(config) {
    const g = geometry(config);
    return Array.from({ length: g.lines }, () => ({
      valid: false,
      dirty: false,
      tag: null,
      block: null,
      data: null,
    }));
  }

  function locate(cache, config, d) {
    const g = geometry(config);
    const start = d.set * g.ways;
    const end = start + g.ways;
    let hit = -1;
    let empty = -1;
    for (let i = start; i < end; i++) {
      const line = cache[i];
      if (line.valid && line.tag === d.tag) {
        hit = i;
        break;
      }
      if (!line.valid && empty < 0) empty = i;
    }
    return {
      hit: hit >= 0,
      line: hit >= 0 ? hit : empty >= 0 ? empty : start,
      start,
      end,
      empty: empty >= 0 ? empty : null,
      replacement: hit < 0 && empty < 0,
    };
  }

  function place(cache, config, d, data) {
    const loc = locate(cache, config, d);
    const old = cache[loc.line];
    const evicted = old.valid && old.tag !== d.tag
      ? { tag: old.tag, block: old.block, data: old.data, line: loc.line }
      : null;
    cache[loc.line] = {
      valid: true,
      dirty: false,
      tag: d.tag,
      block: d.block,
      data: data == null ? '' : String(data),
    };
    return { line: loc.line, hit: loc.hit, evicted, replaced: !!evicted };
  }

  function makeData(address, bytes, salt = 0) {
    let x = (Math.imul(address + 1, 73) + Math.imul(salt + 1, 41) + 19) >>> 0;
    const out = [];
    for (let i = 0; i < bytes; i++) {
      x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
      out.push(((x >>> 16) & 0xff).toString(16).toUpperCase().padStart(2, '0'));
    }
    return out.join(' ');
  }

  function normalizeData(text, bytes, address = 0) {
    const tokens = String(text || '').toUpperCase().match(/[0-9A-F]{2}/g) || [];
    if (!tokens.length) return makeData(address, bytes);
    return Array.from({ length: bytes }, (_, i) => tokens[i] || '00').join(' ');
  }

  function parseAddress(text) {
    const s = String(text || '').trim();
    if (!/^(0x[\da-f]+|\d+)$/i.test(s)) throw new Error('Use a decimal address or a 0x-prefixed hex address.');
    const n = /^0x/i.test(s) ? parseInt(s, 16) : Number(s);
    if (!Number.isInteger(n) || n < 0 || n > 255) throw new Error('Addresses are 8-bit: 0 to 255.');
    return n;
  }

  function parseRequests(text, max = 12) {
    const tokens = String(text || '').trim().split(/[\s,;]+/).filter(Boolean);
    if (!tokens.length) throw new Error('Add at least one CPU request.');
    if (tokens.length > max) throw new Error(`Use at most ${max} requests.`);
    return tokens.map((token) => {
      if (!/^(0x[\da-f]+|\d+)$/i.test(token)) throw new Error(`Invalid request “${token}”. Use 0x10 or 16.`);
      const n = /^0x/i.test(token) ? parseInt(token, 16) : Number(token);
      if (!Number.isInteger(n) || n < 0 || n > 255) throw new Error('Requests are 8-bit addresses: 0 to 255.');
      return n;
    });
  }

  const hex = (n, width = 2) => '0x' + Number(n).toString(16).toUpperCase().padStart(width, '0');

  const api = {
    MAPPINGS,
    INDEXES,
    geometry,
    indexOf,
    setOf,
    decode,
    bits,
    emptyCache,
    locate,
    place,
    makeData,
    normalizeData,
    parseAddress,
    parseRequests,
    hex,
  };

  Object.assign(root, { CachePlacementModel: api });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
