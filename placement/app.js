'use strict';

const M = window.CachePlacementModel;

const DEMO_CONFIG = { mapping: 'direct', lines: 4, blockSize: 4, ways: 2, index: 'modulo' };
const DEMO_MEMORY = [
  [0x00, '1A 2B 3C 4D'],
  [0x04, '5E 6F 70 81'],
  [0x08, '92 A3 B4 C5'],
  [0x0c, 'D6 E7 F8 09'],
  [0x10, '11 22 33 44'],
  [0x14, '55 66 77 88'],
  [0x18, '99 AA BB CC'],
  [0x1c, 'DD EE FF 00'],
];
const DEMO_REQUESTS = [0x00, 0x10, 0x08, 0x08, 0x18];
const PHASE_LABEL = { request: 'CPU request', transfer: 'Transfer', place: 'Write line', hold: 'Request complete' };

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const reduced = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

let state = null;
let timer = null;
let packetRaf = 0;
let packetToken = 0;
let fillToken = 0;
let toastTimer = null;

function freshMemory() {
  return DEMO_MEMORY.map(([address, data]) => ({ address, data }));
}

function initState() {
  state = {
    config: { ...DEMO_CONFIG },
    memory: freshMemory(),
    requests: [...DEMO_REQUESTS],
    cache: [],
    reqIndex: 0,
    phase: 'idle',
    current: null,
    lastAddress: null,
    playing: false,
    fast: false,
    hits: 0,
    misses: 0,
    evictions: 0,
    filledLine: null,
    log: [],
  };
  state.cache = M.emptyCache(state.config);
}

function log(tag, msg) {
  state.log.push({ tag, msg, at: new Date() });
  if (state.log.length > 40) state.log.shift();
}

function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('is-on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('is-on'), 2200);
}

/* ---------- simulation ---------- */

function schedule() {
  clearTimeout(timer);
  if (!state.playing) return;
  const base = state.phase === 'hold' ? 560 : 880;
  const speed = state.fast ? 4 : Number($('speed').value) || 1;
  timer = setTimeout(tick, base / speed);
}

function tick() {
  if (!state.playing) return;
  advance();
  if (state.playing) schedule();
}

function play() {
  if (state.phase === 'done') resetRun();
  state.playing = true;
  if (state.phase === 'idle') startRequest();
  renderChrome();
  schedule();
}

function pause() {
  if (!state.playing) return;
  state.playing = false;
  clearTimeout(timer);
  cancelPacket();
  renderChrome();
}

function togglePlay() {
  if (state.playing) pause();
  else play();
}

function toggleFast() {
  state.fast = !state.fast;
  renderChrome();
  if (state.playing) schedule();
}

function startRequest() {
  if (state.reqIndex >= state.requests.length) {
    finishRun();
    return;
  }
  const address = state.requests[state.reqIndex];
  const blockSize = state.config.blockSize;
  const blockStart = Math.floor(address / blockSize) * blockSize;
  const d = M.decode(address, state.config);
  const loc = M.locate(state.cache, state.config, d);
  const cachedData = loc.hit ? state.cache[loc.line].data : null;
  state.current = {
    address,
    blockStart,
    d,
    data: cachedData,
    hit: loc.hit,
    target: loc.line,
    start: loc.start,
    end: loc.end,
    replacement: loc.replacement,
    old: state.cache[loc.line].valid ? { ...state.cache[loc.line] } : null,
    evicted: null,
  };
  state.phase = 'lookup';
  state.filledLine = null;
  state.lastAddress = address;
  log('REQ', `CPU asks the cache for ${M.hex(address)} · block ${d.block}, set ${d.set}.`);
  if (loc.hit) {
    state.hits++;
    log('HIT', `Tag ${M.hex(d.tag)} matches line ${loc.line}.`);
  } else {
    state.misses++;
    log('MISS', `Block ${d.block} is not in set ${d.set}.`);
  }
  setWire('lookup');
  renderAll();
}

function advance() {
  if (state.phase === 'done') {
    resetRun();
  }
  if (state.phase === 'idle') {
    startRequest();
    return;
  }
  const c = state.current;
  if (!c) return;

  if (state.phase === 'lookup') {
    if (c.hit) {
      state.phase = 'hitreturn';
      log('HIT', `Cache returns ${c.data} to the CPU.`);
      setWire('data');
    } else {
      state.phase = 'memrequest';
      log('MEM', `Cache asks main memory for block ${c.d.block}.`);
      setWire('read');
    }
    renderAll();
    return;
  }

  if (state.phase === 'hitreturn') {
    state.phase = 'hold';
    log('SYS', `CPU received block ${c.d.block} from the cache.`);
    setWire(null);
    renderAll();
    return;
  }

  if (state.phase === 'memrequest') {
    const row = ensureMemory(c.address);
    c.data = row.data;
    state.phase = 'fill';
    log('MEM', `Memory sends ${c.data} to the cache.`);
    setWire('fill');
    renderAll();
    return;
  }

  if (state.phase === 'fill') {
    const res = M.place(state.cache, state.config, c.d, c.data);
    c.target = res.line;
    c.hit = res.hit;
    c.evicted = res.evicted;
    state.filledLine = res.line;
    if (res.evicted) {
      state.evictions++;
      log('EVICT', `Line ${res.line} replaces block ${res.evicted.block} (tag ${M.hex(res.evicted.tag)}).`);
    }
    log('FILL', `Line ${res.line} ← valid 1 · tag ${M.hex(c.d.tag)} · ${c.data}`);
    state.phase = 'write';
    setWire(null);
    renderAll();
    const token = ++fillToken;
    setTimeout(() => {
      if (token === fillToken) {
        state.filledLine = null;
        renderCache();
      }
    }, 900);
    return;
  }

  if (state.phase === 'write') {
    state.phase = 'return';
    log('SYS', `Cache returns block ${c.d.block} to the CPU.`);
    setWire('data');
    renderAll();
    return;
  }

  if (state.phase === 'return') {
    state.phase = 'hold';
    log('SYS', `CPU received block ${c.d.block} from line ${c.target}.`);
    setWire(null);
    renderAll();
    return;
  }

  if (state.phase === 'hold') {
    state.reqIndex++;
    state.current = null;
    state.filledLine = null;
    if (state.reqIndex >= state.requests.length) {
      finishRun();
      return;
    }
    state.phase = 'idle';
    startRequest();
  }
}

function finishRun() {
  state.playing = false;
  state.phase = 'done';
  state.current = null;
  state.filledLine = null;
  setWire(null);
  log('SYS', `Run complete · ${state.hits} hits, ${state.misses} misses, ${state.evictions} evictions.`);
  renderAll();
}

function resetRun() {
  clearTimeout(timer);
  cancelPacket();
  state.playing = false;
  state.cache = M.emptyCache(state.config);
  state.reqIndex = 0;
  state.phase = 'idle';
  state.current = null;
  state.lastAddress = null;
  state.hits = 0;
  state.misses = 0;
  state.evictions = 0;
  state.filledLine = null;
  state.log = [];
  setWire(null);
  renderAll();
}

function ensureMemory(address) {
  const blockSize = state.config.blockSize;
  const blockStart = Math.floor(address / blockSize) * blockSize;
  let row = state.memory.find((r) => r.address === blockStart);
  if (!row) {
    row = { address: blockStart, data: M.makeData(blockStart, blockSize, state.memory.length) };
    state.memory.push(row);
    state.memory.sort((a, b) => a.address - b.address);
    log('MEM', `Added block ${Math.floor(blockStart / blockSize)} at ${M.hex(blockStart)} to main memory.`);
  }
  return row;
}

/* ---------- rendering ---------- */

function renderAll() {
  renderChrome();
  renderQueue();
  renderMemory();
  renderCache();
  renderBits();
  renderFormulas();
  renderTransfer();
  renderLog();
  requestAnimationFrame(drawWires);
}

function placementRule(g) {
  const hashed = (state.config.index || 'modulo') === 'hashed' && g.mapping !== 'full';
  if (!hashed) {
    return g.mapping === 'direct' ? `line = block mod ${g.lines}` : g.mapping === 'set' ? `set = block mod ${g.sets} · ${g.ways} ways` : `any of ${g.lines} ways`;
  }
  const hash = `(block ^ (block >>> ${Math.log2(g.sets)})) & ${g.sets - 1}`;
  return g.mapping === 'direct' ? `line = ${hash}` : `set = ${hash} · ${g.ways} ways`;
}

function phaseCopy() {
  const n = state.requests.length;
  const c = state.current;
  if (state.phase === 'done') {
    return {
      tag: 'Complete',
      title: 'Run complete',
      detail: `${state.hits} hits, ${state.misses} misses, ${state.evictions} evictions across ${n} requests.`,
      counter: `All ${n} done`,
    };
  }
  if (!c) {
    return {
      tag: 'Ready',
      title: 'Press play to start',
      detail: 'The CPU will ask the cache first. Main memory is only read on a miss.',
      counter: `Request 0 of ${n}`,
    };
  }
  const base = { counter: `Request ${state.reqIndex + 1} of ${n}` };
  if (state.phase === 'lookup') {
    return {
      ...base,
      tag: 'Cache lookup',
      title: `CPU asks the cache for block ${c.d.block}`,
      detail: `${M.hex(c.address)} goes to set ${c.d.set}. Compare tag ${M.hex(c.d.tag)} with the ways in that set.`,
    };
  }
  if (state.phase === 'hitreturn') {
    return {
      ...base,
      tag: 'Hit · data return',
      title: `Line ${c.target} already has block ${c.d.block}`,
      detail: `Tag matches. The cache sends ${c.data} back to the CPU; main memory is not read.`,
    };
  }
  if (state.phase === 'memrequest') {
    return {
      ...base,
      tag: 'Miss · memory request',
      title: `Block ${c.d.block} is not in set ${c.d.set}`,
      detail: `The cache asks main memory for block ${c.d.block}.`,
    };
  }
  if (state.phase === 'fill') {
    return {
      ...base,
      tag: 'Memory → cache',
      title: `Fetching block ${c.d.block}`,
      detail: `Main memory sends ${c.data} to set ${c.d.set}. The block is about to be written.`,
    };
  }
  if (state.phase === 'write') {
    return {
      ...base,
      tag: 'Write line',
      title: `Line ${c.target} is updated`,
      detail: `Valid ← 1 · tag ← ${M.hex(c.d.tag)} · block ← ${c.d.block} · data ← ${c.data}`,
    };
  }
  if (state.phase === 'return') {
    return {
      ...base,
      tag: 'Data return',
      title: `Cache sends block ${c.d.block} to the CPU`,
      detail: `Line ${c.target} now holds the block. The CPU receives ${c.data}.`,
    };
  }
  return {
    ...base,
    tag: 'Request complete',
    title: `Block ${c.d.block} is in line ${c.target}`,
    detail: c.hit
      ? 'The CPU read the data from the cache. The next request starts after a pause.'
      : 'The miss was filled from main memory. The CPU has the data. The next request starts after a pause.',
  };
}

function renderChrome() {
  const copy = phaseCopy();
  $('phaseTag').textContent = copy.tag;
  $('phaseTitle').textContent = copy.title;
  $('phaseDetail').textContent = copy.detail;
  $('reqCounter').textContent = copy.counter;

  const n = Math.max(1, state.requests.length);
  const within = { lookup: 0.12, hitreturn: 0.55, memrequest: 0.3, fill: 0.55, write: 0.78, return: 0.92, hold: 0.98 }[state.phase] || 0;
  const pct = state.phase === 'done' ? 100 : state.phase === 'idle' ? 0 : Math.min(100, ((state.reqIndex + within) / n) * 100);
  $('progressBar').style.width = pct + '%';

  $('playLabel').textContent = state.playing ? 'Pause' : state.phase === 'done' ? 'Replay' : state.phase === 'idle' ? 'Play' : 'Resume';
  $('playBtn').setAttribute('aria-pressed', String(state.playing));
  $('playIcon').innerHTML = state.playing
    ? '<path d="M4 3h3v10H4zM9 3h3v10H9z" fill="currentColor"/>'
    : '<path d="M5 3.5 12 8l-7 4.5z" fill="currentColor"/>';
  $('ffBtn').classList.toggle('is-on', state.fast);
  $('ffBtn').setAttribute('aria-pressed', String(state.fast));

  const c = state.current;
  $('cpuBadge').textContent = state.phase === 'done' ? 'done' : c
    ? (state.phase === 'lookup' ? 'requesting' : state.phase === 'hitreturn' || state.phase === 'return' ? 'receiving' : state.phase === 'hold' ? 'ready' : 'waiting')
    : 'idle';
  $('cpuAddress').textContent = c ? M.hex(c.address) : '—';
  $('cpuMeta').textContent = c ? `block ${c.d.block} · offset ${c.d.offset} · tag ${M.hex(c.d.tag)}` : 'No request yet';
  $('memoryBadge').textContent = `${state.memory.length} entries`;

  const g = M.geometry(state.config);
  $('cacheGeom').textContent = g.mapping === 'direct'
    ? `${g.lines} lines · direct`
    : g.mapping === 'full'
      ? `${g.lines} lines · fully associative`
      : `${g.lines} lines · ${g.sets} ${g.sets === 1 ? 'set' : 'sets'} · ${g.ways}-way`;
  $('cacheSetHeader').textContent = g.mapping === 'direct' ? 'Line' : 'Set';
  $('cacheHint').textContent = `${g.lines * g.blockSize} B cache / ${g.blockSize} B blocks = ${g.lines} lines · dirty 0`;
  $('cacheRule').textContent = placementRule(g);
  const flow = { lookup: 'lookup', hitreturn: 'transfer', memrequest: 'transfer', fill: 'transfer', write: 'transfer', return: 'return' }[state.phase];
  document.querySelectorAll('[data-flow]').forEach((el) => el.classList.toggle('is-active', el.dataset.flow === flow));

  const cpuOn = !!(c && ['lookup', 'hitreturn', 'return'].includes(state.phase));
  const memOn = !!(c && ['memrequest', 'fill'].includes(state.phase));
  const cacheOn = !!(c && state.phase !== 'done');
  $('nodeCpu').classList.toggle('is-active', cpuOn);
  $('nodeMemory').classList.toggle('is-active', memOn);
  $('nodeCache').classList.toggle('is-active', cacheOn);
  $('nodeCache').classList.toggle('is-hit', !!(c && c.hit && ['hitreturn', 'return', 'hold'].includes(state.phase)));
}

function renderQueue() {
  const bs = state.config.blockSize;
  $('queue').innerHTML = state.requests.map((address, i) => {
    const cls = i < state.reqIndex ? 'done' : i === state.reqIndex && state.phase !== 'done' ? 'active' : '';
    return `<li class="${cls}"><span>${M.hex(address)}</span><small>blk ${Math.floor(address / bs)}</small></li>`;
  }).join('');
}

function renderMemory() {
  const bs = state.config.blockSize;
  const current = state.current && !state.current.hit && ['memrequest', 'fill'].includes(state.phase)
    ? state.current.blockStart
    : null;
  const rows = [...state.memory].sort((a, b) => a.address - b.address);
  $('memoryBody').innerHTML = rows.map((row) => {
    const isCurrent = row.address === current;
    return `<tr data-address="${row.address}" class="${isCurrent ? 'is-requested' : ''}">
      <td><input class="cell-input addr-input" data-act="addr" value="${M.hex(row.address)}" aria-label="Address for block ${Math.floor(row.address / bs)}" spellcheck="false"></td>
      <td>${Math.floor(row.address / bs)}</td>
      <td><input class="cell-input data-input" data-act="data" value="${esc(row.data)}" aria-label="Data for block ${Math.floor(row.address / bs)}" spellcheck="false"></td>
      <td><button type="button" class="row-del" data-act="delete" aria-label="Delete entry at ${M.hex(row.address)}">×</button></td>
    </tr>`;
  }).join('');

  const active = $('memoryBody').querySelector('tr.is-requested');
  if (active) {
    const wrap = active.closest('.tablewrap');
    const top = active.offsetTop - wrap.offsetTop;
    if (top < wrap.scrollTop || top + active.offsetHeight > wrap.scrollTop + wrap.clientHeight) {
      wrap.scrollTop = Math.max(0, top - 4);
    }
  }
}

function renderCache() {
  const g = M.geometry(state.config);
  const c = state.current;
  const target = c ? c.target : null;
  const rows = [];
  for (let i = 0; i < g.lines; i++) {
    const line = state.cache[i];
    const set = Math.floor(i / g.ways);
    const way = i % g.ways;
    const isTarget = i === target && state.phase !== 'done';
    const inSet = !!(c && Math.floor(i / g.ways) === c.d.set && state.phase !== 'done');
    const isFilled = i === state.filledLine;
    const tag = line.valid ? M.hex(line.tag) : '—';
    const block = line.valid ? line.block : '—';
    const data = line.valid && line.data ? esc(line.data) : '—';
    rows.push(`<tr data-line="${i}" class="${inSet ? 'is-set' : ''} ${isTarget ? 'is-target' : ''} ${isFilled ? 'is-filled' : ''}">
      <td>${set}</td>
      <td>${way}</td>
      <td><span class="pill ${line.valid ? 'on' : ''}">${line.valid ? 1 : 0}</span></td>
      <td><span class="pill dirty ${line.dirty ? 'on' : ''}">${line.dirty ? 1 : 0}</span></td>
      <td>${tag}</td>
      <td>${block}</td>
      <td title="${line.valid ? esc(line.data) : ''}">${data}</td>
    </tr>`);
  }
  $('cacheBody').innerHTML = rows.join('');
}

function currentAddress() {
  if (state.current) return state.current.address;
  if (state.phase === 'done' && state.lastAddress != null) return state.lastAddress;
  if (state.requests.length) return state.requests[0];
  return 0;
}

function renderBits() {
  const address = currentAddress();
  let b;
  try {
    b = M.bits(address, state.config);
  } catch (err) {
    $('bits').innerHTML = `<div class="bits-empty">${esc(err.message)}</div>`;
    return;
  }
  $('addrValue').textContent = `${M.hex(address)} · ${b.width}-bit`;
  const segs = [];
  if (b.tagBits) {
    segs.push(`<div class="bit-seg bit-tag" style="flex:${b.tagBits}"><b>TAG · ${b.tagBits}</b><code>${b.tagBin}</code></div>`);
  } else {
    segs.push('<div class="bit-seg bit-tag bit-empty" style="flex:1"><b>TAG · 0</b><code>none</code></div>');
  }
  if (b.indexBits) {
    if (b.hashed) {
      segs.push(`<div class="bit-seg bit-index" style="flex:${b.indexBits}"><b>INDEX · HASHED</b><code>set ${b.set}</code></div>`);
    } else {
      segs.push(`<div class="bit-seg bit-index" style="flex:${b.indexBits}"><b>INDEX · ${b.indexBits}</b><code>${b.indexBin}</code></div>`);
    }
  } else {
    segs.push('<div class="bit-seg bit-index bit-empty" style="flex:1"><b>INDEX · 0</b><code>none</code></div>');
  }
  segs.push(`<div class="bit-seg bit-offset" style="flex:${b.offsetBits}"><b>OFFSET · ${b.offsetBits}</b><code>${b.offsetBin}</code></div>`);
  $('bits').innerHTML = segs.join('');
}

function renderFormulas() {
  const address = currentAddress();
  let d, loc;
  try {
    d = M.decode(address, state.config);
    loc = M.locate(state.cache, state.config, d);
  } catch (err) {
    $('formulas').innerHTML = `<div class="calc-line"><span>Geometry</span><code>${esc(err.message)}</code></div>`;
    return;
  }
  const preview = !state.current;
  const lines = [];
  const hashed = d.index === 'hashed' && d.sets > 1;
  const hash = `(${d.block} ^ (${d.block} >>> ${Math.log2(d.sets)})) & ${d.sets - 1}`;
  const wholeTag = `<code><b>${d.tag}</b> (the whole block number)</code>`;
  lines.push(`<div class="calc-line"><span>Block</span><code>⌊${M.hex(address)} / ${d.blockSize}⌋ = <b>${d.block}</b></code></div>`);
  if (d.mapping === 'direct') {
    lines.push(hashed
      ? `<div class="calc-line"><span>Line</span><code>${hash} = <b>${d.set}</b></code></div>`
      : `<div class="calc-line"><span>Line</span><code>${d.block} mod ${d.lines} = <b>${d.set}</b></code></div>`);
    lines.push(`<div class="calc-line"><span>Tag</span>${hashed ? wholeTag : `<code>⌊${d.block} / ${d.lines}⌋ = <b>${d.tag}</b></code>`}</div>`);
  } else if (d.mapping === 'set') {
    lines.push(hashed
      ? `<div class="calc-line"><span>Set</span><code>${hash} = <b>${d.set}</b></code></div>`
      : `<div class="calc-line"><span>Set</span><code>${d.block} mod ${d.sets} = <b>${d.set}</b></code></div>`);
    lines.push(`<div class="calc-line"><span>Tag</span>${hashed ? wholeTag : `<code>⌊${d.block} / ${d.sets}⌋ = <b>${d.tag}</b></code>`}</div>`);
    lines.push(`<div class="calc-line"><span>Ways in set</span><code>${d.ways}</code></div>`);
  } else {
    lines.push(`<div class="calc-line"><span>Line</span><code>any of <b>${d.lines}</b> ways</code></div>`);
    lines.push(`<div class="calc-line"><span>Tag</span><code><b>${d.tag}</b> (the whole block number)</code></div>`);
  }
  lines.push(`<div class="calc-line"><span>Offset</span><code>${M.hex(address)} mod ${d.blockSize} = <b>${d.offset}</b></code></div>`);

  if (preview) {
    lines.push(`<div class="calc-line"><span>${state.phase === 'done' ? 'Last' : 'Preview'}</span><code>line ${loc.line} · ${loc.hit ? (state.phase === 'done' ? 'hit' : 'would hit') : loc.replacement ? 'would replace' : 'empty'}</code></div>`);
  } else if (state.current) {
    const c = state.current;
    if (['write', 'return', 'hold'].includes(state.phase)) {
      lines.push(`<div class="calc-line ${c.hit ? 'hit' : ''}"><span>Result</span><code>${c.hit ? `hit on line ${c.target}` : `block ${c.d.block} written to line ${c.target}`}</code></div>`);
    } else if (c.hit) {
      lines.push(`<div class="calc-line hit"><span>Lookup</span><code>tag ${M.hex(c.d.tag)} hit in line ${c.target}</code></div>`);
    } else if (c.replacement) {
      lines.push(`<div class="calc-line"><span>Victim</span><code>line ${c.target} holds block ${c.old ? c.old.block : '—'}</code></div>`);
    } else {
      lines.push(`<div class="calc-line"><span>Lookup</span><code>line ${c.target} is empty</code></div>`);
    }
  }
  $('formulas').innerHTML = lines.join('');
}

function renderTransfer() {
  const c = state.current;
  if (!c) {
    $('transferTarget').textContent = 'line —';
    $('transferGrid').innerHTML = `<div class="transfer-empty">${state.phase === 'done' ? 'Run complete. Reset or replay to inspect another transfer.' : 'Run a request to see the valid bit, tag, and data that move.'}</div>`;
    return;
  }
  const g = M.geometry(state.config);
  $('transferTarget').textContent = `line ${c.target} · set ${c.d.set} · way ${c.target % g.ways}`;
  const stateText = {
    lookup: c.hit ? 'checking · hit' : 'checking',
    hitreturn: 'hit',
    memrequest: 'miss · requesting',
    fill: 'in transit',
    write: 'written',
    return: 'returning',
    hold: c.hit ? 'hit' : 'written',
  }[state.phase] || 'waiting';
  const cells = [
    ['Valid', '1', 'accent'],
    ['Tag', M.hex(c.d.tag), ''],
    ['Block', String(c.d.block), ''],
    ['Set / way', `${c.d.set} / ${c.target % g.ways}`, ''],
    ['Data', c.data || 'pending', 'wide'],
    ['State', stateText, 'accent'],
  ];
  $('transferGrid').innerHTML = cells.map(([label, value, cls]) => `<div class="transfer-cell ${cls}"><span>${label}</span><b>${esc(value)}</b></div>`).join('');
}

function renderLog() {
  if (!state.log.length) {
    $('log').innerHTML = '<li class="log-empty">No events yet. Press play or step.</li>';
    return;
  }
  $('log').innerHTML = state.log.map((entry) => {
    const tag = entry.tag.toLowerCase();
    return `<li><span class="log-tag tag-${tag}">${entry.tag}</span><span class="log-msg">${esc(entry.msg)}</span></li>`;
  }).join('');
  const el = $('log');
  el.scrollTop = el.scrollHeight;
}

/* ---------- wires ---------- */

function relRect(id, stageRect) {
  const r = $(id).getBoundingClientRect();
  return { x: r.left - stageRect.left, y: r.top - stageRect.top, w: r.width, h: r.height };
}

function horizontal(a, b) {
  const x1 = a.x + a.w;
  const y1 = a.y + a.h / 2;
  const x2 = b.x;
  const y2 = b.y + b.h / 2;
  const mx = (x1 + x2) / 2;
  return { d: `M${x1} ${y1} C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}`, vertical: false };
}

function vertical(a, b) {
  const x1 = a.x + a.w / 2;
  const y1 = a.y + a.h;
  const x2 = b.x + b.w / 2;
  const y2 = b.y;
  const my = (y1 + y2) / 2;
  return { d: `M${x1} ${y1} C${x1} ${my} ${x2} ${my} ${x2} ${y2}`, vertical: true };
}

function labelFor(id, path, vertical) {
  const el = $(id);
  const len = path.getTotalLength();
  if (!len) {
    el.style.display = 'none';
    return;
  }
  el.style.display = '';
  const p = path.getPointAtLength(len / 2);
  el.setAttribute('x', p.x + (vertical ? 10 : 0));
  el.setAttribute('y', p.y + (vertical ? 3 : -7));
  el.setAttribute('text-anchor', vertical ? 'start' : 'middle');
}

function drawWires() {
  const stage = $('stage');
  const svg = $('wires');
  if (!stage || !svg) return;
  const sr = stage.getBoundingClientRect();
  if (!sr.width || !sr.height) return;
  svg.setAttribute('viewBox', `0 0 ${sr.width} ${sr.height}`);
  const cpu = relRect('nodeCpu', sr);
  const cache = relRect('nodeCache', sr);
  const mem = relRect('nodeMemory', sr);

  const cpuCache = cache.y >= cpu.y + cpu.h - 4 ? vertical(cpu, cache) : horizontal(cpu, cache);
  const cacheMem = mem.y >= cache.y + cache.h - 4 ? vertical(cache, mem) : horizontal(cache, mem);

  const p1 = $('wireCpuCache');
  p1.setAttribute('d', cpuCache.d);
  p1.style.display = '';
  labelFor('labelCpuCache', p1, cpuCache.vertical);

  const p2 = $('wireMemCache');
  p2.setAttribute('d', cacheMem.d);
  p2.style.display = '';
  labelFor('labelMemCache', p2, cacheMem.vertical);
}

function cancelPacket() {
  packetToken++;
  cancelAnimationFrame(packetRaf);
  $('packet').style.display = 'none';
}

function animatePacket(path, reverse = false, colorClass = '') {
  if (reduced()) return;
  const len = path.getTotalLength();
  if (!len) return;
  const packet = $('packet');
  const token = ++packetToken;
  packet.setAttribute('class', `packet ${colorClass}`.trim());
  packet.style.display = '';
  const started = performance.now();
  const duration = 720;
  const frame = (now) => {
    if (token !== packetToken) return;
    const k = Math.min(1, (now - started) / duration);
    const at = reverse ? 1 - k : k;
    const p = path.getPointAtLength(len * at);
    packet.setAttribute('transform', `translate(${p.x} ${p.y})`);
    if (k < 1) packetRaf = requestAnimationFrame(frame);
    else setTimeout(() => { if (token === packetToken) packet.style.display = 'none'; }, 120);
  };
  packetRaf = requestAnimationFrame(frame);
}

function setWire(kind) {
  const paths = ['wireCpuCache', 'wireMemCache'];
  const labels = ['labelCpuCache', 'labelMemCache'];
  paths.forEach((id) => $(id).classList.remove('is-active', 'is-lookup', 'is-data', 'is-read', 'is-fill'));
  labels.forEach((id) => $(id).classList.remove('is-active', 'is-cyan', 'is-amber'));
  cancelPacket();
  $('labelCpuCache').textContent = 'lookup / data';
  $('labelMemCache').textContent = 'request / fill';
  if (!kind) return;
  const map = {
    lookup: { path: 'wireCpuCache', label: 'labelCpuCache', text: 'lookup', reverse: false, color: 'is-cyan', labelColor: 'is-cyan' },
    data: { path: 'wireCpuCache', label: 'labelCpuCache', text: 'data', reverse: true, color: 'is-cyan', labelColor: 'is-cyan' },
    read: { path: 'wireMemCache', label: 'labelMemCache', text: 'request', reverse: false, color: 'is-amber', labelColor: 'is-amber' },
    fill: { path: 'wireMemCache', label: 'labelMemCache', text: 'fill', reverse: true, color: '', labelColor: '' },
  };
  const cfg = map[kind];
  if (!cfg) return;
  const path = $(cfg.path);
  const label = $(cfg.label);
  if (!path || !path.getAttribute('d')) return;
  path.classList.add('is-active', `is-${kind}`);
  label.classList.add('is-active');
  if (cfg.labelColor) label.classList.add(cfg.labelColor);
  label.textContent = cfg.text;
  animatePacket(path, cfg.reverse, cfg.color);
}

/* ---------- controls ---------- */

function syncWays() {
  document.querySelectorAll('[data-ways]').forEach((btn) => {
    const on = Number(btn.dataset.ways) === Number(state.config.ways);
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-pressed', String(on));
  });
  $('waysSwitch').hidden = state.config.mapping !== 'set';
}

function syncMapping() {
  document.querySelectorAll('[data-mapping]').forEach((btn) => {
    const on = btn.dataset.mapping === state.config.mapping;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-pressed', String(on));
  });
  syncWays();
}

function syncIndex() {
  document.querySelectorAll('[data-index]').forEach((btn) => {
    const on = btn.dataset.index === (state.config.index || 'modulo');
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-pressed', String(on));
  });
}

function setMapping(mapping) {
  if (!M.MAPPINGS.includes(mapping)) return;
  if (state.playing) pause();
  state.config.mapping = mapping;
  resetRun();
  syncMapping();
  toast(`Mapping: ${mapping === 'full' ? 'fully associative' : mapping}. Run reset.`);
}

function setWays(ways) {
  if (![2, 4].includes(ways)) return;
  if (state.playing) pause();
  state.config.ways = ways;
  resetRun();
  syncWays();
  toast(`${ways}-way set associative. Run reset.`);
}

function setIndex(index) {
  if (!M.INDEXES.includes(index)) return;
  if (state.playing) pause();
  state.config.index = index;
  resetRun();
  syncIndex();
  toast(index === 'hashed' ? 'Hashed index. Run reset.' : 'Modulo index. Run reset.');
}

function reblock(memory, blockSize) {
  const map = new Map();
  for (const row of memory) {
    const start = Math.floor(row.address / blockSize) * blockSize;
    if (!map.has(start)) map.set(start, M.normalizeData(row.data, blockSize, start));
  }
  return [...map.entries()]
    .map(([address, data]) => ({ address, data }))
    .sort((a, b) => a.address - b.address);
}

function applySettings() {
  try {
    const config = {
      mapping: $('cfgMapping').value,
      lines: Number($('cfgLines').value),
      blockSize: Number($('cfgBlock').value),
      ways: Number($('cfgWays').value),
      index: state.config.index || 'modulo',
    };
    const g = M.geometry(config);
    if (g.blockSize !== Number($('cfgBlock').value)) throw new Error('Block size is invalid.');
    const requests = M.parseRequests($('cfgRequests').value);
    state.config = config;
    state.requests = requests;
    state.memory = reblock(state.memory, config.blockSize);
    if (!state.memory.length) state.memory = reblock(freshMemory(), config.blockSize);
    resetRun();
    syncMapping();
    syncIndex();
    $('cfgError').textContent = '';
    $('settingsDialog').close();
    toast('Demo applied. Run reset.');
  } catch (err) {
    $('cfgError').textContent = err.message;
  }
}

function openSettings() {
  if (state.playing) pause();
  $('cfgLines').value = String(state.config.lines);
  $('cfgBlock').value = String(state.config.blockSize);
  $('cfgWays').value = String(state.config.ways);
  $('cfgMapping').value = state.config.mapping;
  $('cfgRequests').value = state.requests.map((a) => M.hex(a)).join(', ');
  $('cfgError').textContent = '';
  $('settingsDialog').showModal();
}

function restoreDemo() {
  state.config = { ...DEMO_CONFIG };
  state.memory = freshMemory();
  state.requests = [...DEMO_REQUESTS];
  resetRun();
  syncMapping();
  syncIndex();
  $('settingsDialog').close();
  toast('Demo data restored.');
}

/* ---------- memory editing ---------- */

$('memoryBody').addEventListener('focusin', () => {
  if (state.playing) pause();
});

$('memoryBody').addEventListener('change', (event) => {
  const input = event.target.closest('.cell-input');
  if (!input) return;
  const tr = input.closest('tr');
  const row = state.memory.find((r) => r.address === Number(tr.dataset.address));
  if (!row) return;
  try {
    if (input.dataset.act === 'addr') {
      const address = M.parseAddress(input.value);
      const blockSize = state.config.blockSize;
      const aligned = Math.floor(address / blockSize) * blockSize;
      if (state.memory.some((r) => r !== row && r.address === aligned)) {
        throw new Error('That block already exists in main memory.');
      }
      row.address = aligned;
      row.data = M.normalizeData(row.data, blockSize, aligned);
    } else {
      row.data = M.normalizeData(input.value, state.config.blockSize, row.address);
    }
    state.memory.sort((a, b) => a.address - b.address);
    resetRun();
    toast('Memory updated. Run reset.');
  } catch (err) {
    toast(err.message);
    renderMemory();
  }
});

$('memoryBody').addEventListener('click', (event) => {
  const btn = event.target.closest('[data-act="delete"]');
  if (!btn) return;
  const tr = btn.closest('tr');
  const address = Number(tr.dataset.address);
  state.memory = state.memory.filter((r) => r.address !== address);
  resetRun();
  toast('Memory entry removed.');
});

$('addMemory').addEventListener('click', () => {
  const bs = state.config.blockSize;
  let address = 0;
  while (state.memory.some((r) => r.address === address) && address <= 255) address += bs;
  if (address > 255) {
    toast('No free block left in the 8-bit address space.');
    return;
  }
  state.memory.push({ address, data: M.makeData(address, bs, state.memory.length) });
  state.memory.sort((a, b) => a.address - b.address);
  resetRun();
  toast(`Added block ${Math.floor(address / bs)} at ${M.hex(address)}.`);
});

/* ---------- events ---------- */

$('playBtn').addEventListener('click', togglePlay);
$('ffBtn').addEventListener('click', toggleFast);
$('stepBtn').addEventListener('click', () => {
  if (state.playing) pause();
  advance();
  syncMapping();
});
$('resetBtn').addEventListener('click', () => {
  resetRun();
  toast('Run reset.');
});
$('speed').addEventListener('change', () => {
  if (state.playing) schedule();
});
document.querySelectorAll('[data-mapping]').forEach((btn) => {
  btn.addEventListener('click', () => setMapping(btn.dataset.mapping));
});
document.querySelectorAll('[data-ways]').forEach((btn) => {
  btn.addEventListener('click', () => setWays(Number(btn.dataset.ways)));
});
document.querySelectorAll('[data-index]').forEach((btn) => {
  btn.addEventListener('click', () => setIndex(btn.dataset.index));
});
$('settingsBtn').addEventListener('click', openSettings);
$('applySettings').addEventListener('click', applySettings);
$('resetDemo').addEventListener('click', restoreDemo);
$('clearLog').addEventListener('click', () => {
  state.log = [];
  renderLog();
});
$('settingsDialog').addEventListener('click', (event) => {
  if (event.target === $('settingsDialog')) $('settingsDialog').close();
});
document.addEventListener('keydown', (event) => {
  if (event.target.matches('input, textarea, select, button, a')) return;
  if (event.code === 'Space') {
    event.preventDefault();
    togglePlay();
  } else if (event.code === 'ArrowRight') {
    event.preventDefault();
    if (state.playing) pause();
    advance();
  }
});

const ro = 'ResizeObserver' in window ? new ResizeObserver(() => requestAnimationFrame(drawWires)) : null;
if (ro) {
  ro.observe($('stage'));
  ro.observe($('nodeCpu'));
  ro.observe($('nodeMemory'));
  ro.observe($('nodeCache'));
}
window.addEventListener('resize', () => requestAnimationFrame(drawWires));

initState();
syncMapping();
syncIndex();
renderAll();
requestAnimationFrame(drawWires);
if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => requestAnimationFrame(drawWires));
