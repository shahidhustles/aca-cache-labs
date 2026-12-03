'use strict';

const M = window.CacheReplacementModel;

const CACHE = { ...M.CACHE };
const DEFAULT_REQUESTS = [0x00, 0x04, 0x08, 0x0c, 0x00, 0x10, 0x00, 0x04, 0x14, 0x08, 0x18, 0x20];
const DEFAULT_POLICY = 'lru';
const DEFAULT_MEMORY_BLOCKS = 10;

const $ = (id) => document.getElementById(id);
const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const reducedMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const META_HEADER = {
  fifo: 'Inserted',
  lru: 'Last use',
  lfu: 'Freq · last',
  random: 'Ticket',
  mru: 'Last use',
  optimal: 'Next use',
  plru: 'Tree path',
  arc: 'ARC list',
  srrip: 'RRPV',
  brrip: 'RRPV',
};

const PHASE_COPY = {
  idle: { tag: 'Ready', title: 'Press play to start', detail: 'Watch the victim decision happen before the line is filled from main memory.' },
  lookup: { tag: 'Lookup', title: 'CPU request', detail: 'Compare the tag with every valid cache line.' },
  victim: { tag: 'Victim selection', title: 'Choose a victim', detail: 'The cache is full. The policy chooses a line before main memory is asked for the new block.' },
  memrequest: { tag: 'Fetch', title: 'Read the missing block', detail: 'The victim is identified, but the fill has not happened yet. Fetch the block from main memory.' },
  hitreturn: { tag: 'Return', title: 'Return data to the CPU', detail: 'The requested block is available. Send the data back to the CPU.' },
  hold: { tag: 'Complete', title: 'Request complete', detail: 'The next request starts from the updated cache.' },
  done: { tag: 'Complete', title: 'Trace complete', detail: 'Reset or edit the trace to run another experiment.' },
};

let state = null;
let timer = null;
let packetRaf = 0;
let wireRaf = 0;
let toastTimer = null;

function defaultMemory(blockSize = 4) {
  return Array.from({ length: DEFAULT_MEMORY_BLOCKS }, (_, block) => ({
    address: block * blockSize,
    data: M.dataForBlock(block, blockSize),
  }));
}

function createState() {
  return {
    config: { ...CACHE },
    policy: DEFAULT_POLICY,
    seed: M.DEFAULT_SEED,
    requests: [...DEFAULT_REQUESTS],
    memory: defaultMemory(CACHE.blockSize),
    cache: M.createCache(DEFAULT_POLICY, { seed: M.DEFAULT_SEED }),
    reqIndex: 0,
    phase: 'idle',
    probe: null,
    lastEvent: null,
    playing: false,
    fast: false,
    log: [],
    compare: [],
    justFilled: null,
  };
}

function log(tag, message) {
  state.log.push({ tag, message, at: new Date() });
  if (state.log.length > 40) state.log.shift();
}

function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.add('is-on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('is-on'), 2200);
}

/* ------------------------------------------------------------------ */
/* Simulation                                                         */
/* ------------------------------------------------------------------ */

function clearTimer() {
  clearTimeout(timer);
  timer = null;
}

function schedule() {
  clearTimer();
  if (!state.playing) return;
  const base = {
    lookup: 860,
    victim: 1650,
    memrequest: 900,
    hitreturn: 650,
    hold: 500,
  }[state.phase] || 800;
  const speed = state.fast ? 4 : Number($('speed').value) || 0.5;
  timer = setTimeout(() => {
    if (!state.playing) return;
    advance();
    if (state.playing) schedule();
  }, base / speed);
}

function updateCompare() {
  try {
    state.compare = M.comparePolicies(state.requests, { seed: state.seed, policies: M.ALL_POLICIES });
  } catch (error) {
    state.compare = [];
    toast(error.message);
  }
}

function resetRun(options = {}) {
  clearTimer();
  cancelPacket();
  state.cache = M.createCache(state.policy, { seed: state.seed });
  state.reqIndex = 0;
  state.phase = 'idle';
  state.probe = null;
  state.lastEvent = null;
  state.playing = false;
  state.fast = false;
  state.justFilled = null;
  state.log = [];
  updateCompare();
  renderAll();
  if (!options.silent) toast('Run reset');
}

function beginRequest() {
  if (state.reqIndex >= state.requests.length) {
    finishRun();
    return;
  }
  const address = state.requests[state.reqIndex];
  const future = state.requests.slice(state.reqIndex + 1);
  const probe = M.probe(state.cache, address, { future });
  state.probe = probe;
  state.lastEvent = null;
  state.phase = 'lookup';
  state.justFilled = null;
  const info = M.POLICY_INFO[state.policy];
  log('REQ', `CPU asks for ${M.hex(address)} · block ${probe.block} (${probe.letter}) · tag ${probe.tag}.`);
  if (probe.hit) {
    log('HIT', `Tag ${probe.tag} matches line ${probe.hitWay}.`);
  } else {
    log('MISS', `Tag ${probe.tag} is not resident.`);
    if (probe.needVictim) log('FULL', `All ${state.config.lines} cache lines are valid. ${info.label} must choose a victim before the fetch.`);
    else log('FREE', `Line ${probe.emptyWay} is free; no victim is needed.`);
  }
  setWire('lookup');
  animatePacket('wireCpuCache', false, 'cyan', 620);
  renderAll();
}

function advance() {
  if (state.phase === 'done') {
    resetRun();
    return;
  }
  if (state.phase === 'idle') {
    beginRequest();
    return;
  }
  const probe = state.probe;
  if (!probe) return;

  if (state.phase === 'lookup') {
    if (probe.hit) {
      const result = M.commit(state.cache, probe, {});
      state.cache = result.cache;
      state.lastEvent = result.event;
      state.phase = 'hitreturn';
      setWire('data');
      animatePacket('wireCpuCache', true, 'cyan', 620);
      log('DATA', `Hit in line ${probe.hitWay}; return block ${probe.block} (${probe.letter}) to the CPU.`);
    } else if (probe.needVictim) {
      state.phase = 'victim';
      setWire(null);
      log('VICTIM', `${M.POLICY_INFO[state.policy].label} selects line ${probe.victim.way} (block ${probe.victim.line.block}, ${probe.victim.line.letter}).`);
    } else {
      state.phase = 'memrequest';
      setWire('read');
      animatePacket('wireMemCache', false, 'amber', 700);
      log('MEM', `Fetch block ${probe.block} (${probe.letter}) into free line ${probe.emptyWay}.`);
    }
    renderAll();
    return;
  }

  if (state.phase === 'victim') {
    state.phase = 'memrequest';
    setWire('read');
    animatePacket('wireMemCache', false, 'amber', 700);
    log('MEM', `The victim is line ${probe.victim.way}; fetch block ${probe.block} (${probe.letter}) before overwriting it.`);
    renderAll();
    return;
  }

  if (state.phase === 'memrequest') {
    const data = memoryData(probe.block);
    const result = M.commit(state.cache, probe, { data });
    state.cache = result.cache;
    state.lastEvent = result.event;
    state.phase = 'hitreturn';
    state.justFilled = { line: probe.targetWay };
    setWire('fill');
    animatePacket('wireMemCache', true, 'green', 700);
    log('FILL', `Write block ${probe.block} (${probe.letter}) into line ${probe.targetWay}${probe.victim ? `, replacing block ${probe.victim.line.block}` : ''}.`);
    renderAll();
    return;
  }

  if (state.phase === 'hitreturn') {
    state.phase = 'hold';
    setWire(null);
    log('DATA', `Block ${probe.block} (${probe.letter}) returns to the CPU.`);
    renderAll();
    return;
  }

  if (state.phase === 'hold') {
    state.reqIndex += 1;
    if (state.reqIndex >= state.requests.length) finishRun();
    else beginRequest();
  }
}

function finishRun() {
  state.phase = 'done';
  state.playing = false;
  clearTimer();
  cancelPacket();
  setWire(null);
  log('DONE', `Trace complete: ${state.cache.stats.hits} hits, ${state.cache.stats.misses} misses, ${state.cache.stats.evictions} evictions.`);
  renderAll();
}

function play() {
  if (state.phase === 'done') resetRun({ silent: true });
  state.playing = true;
  if (state.phase === 'idle') beginRequest();
  else renderChrome();
  schedule();
}

function pause() {
  state.playing = false;
  clearTimer();
  cancelPacket();
  renderChrome();
}

function togglePlay() {
  if (state.playing) pause();
  else play();
}

function step() {
  if (state.playing) pause();
  if (state.phase === 'done') resetRun({ silent: true });
  advance();
  state.playing = false;
  clearTimer();
  renderAll();
}

function toggleFast() {
  state.fast = !state.fast;
  renderChrome();
  if (state.playing) schedule();
}

function selectPolicy(policy) {
  if (!M.ALL_POLICIES.includes(policy)) return;
  state.policy = policy;
  resetRun({ silent: true });
  toast(`${M.POLICY_INFO[policy].label} selected · trace reset`);
}

/* ------------------------------------------------------------------ */
/* Data helpers                                                       */
/* ------------------------------------------------------------------ */

function memoryData(block) {
  const row = state.memory.find((entry) => Math.floor(entry.address / state.config.blockSize) === block);
  if (row && row.data.trim()) return row.data.trim();
  return M.dataForBlock(block, state.config.blockSize);
}

function normalizeData(text, bytes, block) {
  const tokens = String(text || '').toUpperCase().match(/[0-9A-F]{2}/g) || [];
  if (!tokens.length) return M.dataForBlock(block, bytes);
  return Array.from({ length: bytes }, (_, i) => tokens[i] || '00').join(' ');
}

function parseSeed(text) {
  const value = String(text || '').trim();
  if (!/^(0x[\da-f]+|\d+)$/i.test(value)) throw new Error('Seed must be a decimal or 0x-prefixed number.');
  const n = /^0x/i.test(value) ? parseInt(value, 16) : Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new Error('Seed must fit in 32 bits.');
  return n >>> 0;
}

function seedLabel(seed) {
  return '0x' + (seed >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

function phaseFlow(phase) {
  if (phase === 'lookup') return 'lookup';
  if (phase === 'victim') return 'victim';
  if (phase === 'memrequest' || phase === 'hitreturn') return 'fetch';
  if (phase === 'hold' || phase === 'done') return 'return';
  return null;
}

/* ------------------------------------------------------------------ */
/* Rendering                                                          */
/* ------------------------------------------------------------------ */

function renderAll() {
  renderPolicyBar();
  renderRunstate();
  renderChrome();
  renderQueue();
  renderCache();
  renderMemory();
  renderVictim();
  renderDecision();
  renderCompare();
  renderLog();
  renderTheory();
  scheduleDrawWires();
}

function renderPolicyBar() {
  const info = M.POLICY_INFO[state.policy];
  document.querySelectorAll('#policyTabs button').forEach((button) => {
    const active = button.dataset.policy === state.policy;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  $('policyFull').textContent = info.full;
  $('policyName').textContent = info.label;
  $('policySummary').textContent = info.summary;
  $('policyRuleInline').textContent = info.rule;
  $('cacheMetaHeader').textContent = META_HEADER[state.policy] || 'Metadata';
  $('cacheRule').textContent = `${info.label} · ${info.metadata}`;
  $('cacheGeom').textContent = `${state.config.lines} cache lines`;
  $('cacheHint').textContent = `${state.config.blockSize} B blocks · dirty fixed 0`;
  $('victimPolicyBadge').textContent = info.label;
  $('compareMeta').textContent = `seed ${seedLabel(state.seed)}`;
  $('memoryBadge').textContent = `${state.memory.length} blocks`;
}

function renderRunstate() {
  const copy = PHASE_COPY[state.phase] || PHASE_COPY.idle;
  const probe = state.probe;
  const info = M.POLICY_INFO[state.policy];
  let tag = copy.tag;
  let title = copy.title;
  let detail = copy.detail;

  if (state.phase === 'lookup' && probe) {
    title = `CPU requests ${M.hex(probe.address)}`;
    detail = probe.hit
      ? `Tag ${probe.tag} matches line ${probe.hitWay}. No victim is chosen on a hit.`
      : probe.needVictim
        ? `Tag ${probe.tag} misses. All ${state.config.lines} lines are valid, so ${info.label} must choose a victim.`
        : `Tag ${probe.tag} misses, but line ${probe.emptyWay} is free. No victim is needed.`;
  } else if (state.phase === 'victim' && probe) {
    tag = 'Victim selection';
    title = `${info.label} chooses line ${probe.victim.way}`;
    detail = probe.decision.detail;
  } else if (state.phase === 'memrequest' && probe) {
    title = probe.needVictim ? `Fetch block ${probe.block} (${probe.letter})` : `Fill free line ${probe.emptyWay}`;
    detail = probe.needVictim
      ? `The victim is line ${probe.victim.way}. Read the replacement block from main memory, then overwrite the victim.`
      : `Read block ${probe.block} (${probe.letter}) from main memory. The cache was not full, so nothing is evicted.`;
  } else if (state.phase === 'hitreturn' && probe) {
    title = probe.hit ? 'Hit — data returns from cache' : `Fill complete in line ${probe.targetWay}`;
    detail = probe.hit
      ? `Block ${probe.block} (${probe.letter}) is already resident. Return it to the CPU.`
      : `Block ${probe.block} (${probe.letter}) is now in line ${probe.targetWay}. Return it to the CPU.`;
  } else if (state.phase === 'hold' && probe) {
    title = `Request ${state.reqIndex + 1} complete`;
    detail = `${probe.hit ? 'Hit' : 'Miss'} for block ${probe.block} (${probe.letter}). The next request starts from the updated cache.`;
  } else if (state.phase === 'done') {
    title = 'Trace complete';
    detail = `${state.cache.stats.hits} hits, ${state.cache.stats.misses} misses, ${state.cache.stats.evictions} evictions. The comparison below keeps the same trace.`;
  }

  $('phaseTag').textContent = tag;
  $('phaseTitle').textContent = title;
  $('phaseDetail').textContent = detail;
  $('reqCounter').textContent = state.phase === 'done'
    ? `Request ${state.requests.length} of ${state.requests.length}`
    : `Request ${state.reqIndex + (state.phase === 'idle' ? 0 : 1)} of ${state.requests.length}`;

  const progressed = state.phase === 'done'
    ? state.requests.length
    : state.reqIndex + (state.phase === 'hold' ? 1 : 0);
  $('progressBar').style.width = `${Math.min(100, (progressed / Math.max(1, state.requests.length)) * 100)}%`;
  $('statHits').textContent = state.cache.stats.hits;
  $('statMisses').textContent = state.cache.stats.misses;
  $('statEvictions').textContent = state.cache.stats.evictions;

  const flow = phaseFlow(state.phase);
  document.querySelectorAll('.flowsteps span').forEach((el) => {
    el.classList.toggle('is-active', el.dataset.flow === flow);
  });

  $('nodeCpu').classList.toggle('is-active', state.phase === 'lookup');
  $('nodeCache').classList.toggle('is-active', ['lookup', 'victim', 'memrequest', 'hitreturn'].includes(state.phase));
  $('nodeCache').classList.toggle('is-hit', !!(probe && probe.hit && ['lookup', 'hitreturn', 'hold'].includes(state.phase)));
  $('nodeCache').classList.toggle('is-victim', !!(probe && probe.needVictim && state.phase === 'victim'));
  $('nodeMemory').classList.toggle('is-active', ['memrequest', 'hitreturn'].includes(state.phase));

  const current = probe;
  $('cpuAddress').textContent = current ? M.hex(current.address) : '—';
  $('cpuMeta').textContent = current
    ? `block ${current.block} (${current.letter}) · tag ${current.tag}`
    : 'No request yet';
  $('cpuBadge').textContent = state.playing ? 'running' : current ? 'requesting' : 'requests';
  $('memoryBadge').textContent = `${state.memory.length} blocks`;
}

function renderChrome() {
  const playing = state.playing;
  $('playLabel').textContent = playing ? 'Pause' : (state.phase === 'idle' ? 'Play' : state.phase === 'done' ? 'Replay' : 'Resume');
  $('playBtn').setAttribute('aria-pressed', String(playing));
  $('playIcon').innerHTML = playing
    ? '<path d="M4.5 3h2.5v10H4.5zM9 3h2.5v10H9z" fill="currentColor"/>'
    : '<path d="M5 3.5 12 8l-7 4.5z" fill="currentColor"/>';
  $('ffBtn').classList.toggle('is-on', state.fast);
  $('ffBtn').setAttribute('aria-pressed', String(state.fast));
  $('speed').disabled = false;
}

function renderQueue() {
  $('queue').innerHTML = state.requests.map((address, index) => {
    const block = Math.floor(address / state.config.blockSize);
    const done = index < state.reqIndex || state.phase === 'done';
    const active = index === state.reqIndex && state.phase !== 'done' && state.phase !== 'idle';
    return `<li class="${active ? 'active' : ''} ${done ? 'done' : ''}" title="Request ${index + 1}: ${M.hex(address)}, block ${block}">${M.hex(address)} <small>${M.blockLetter(block)}</small></li>`;
  }).join('');
}

function metaCell(line, index) {
  if (!line.valid) return '—';
  switch (state.policy) {
    case 'fifo': return `#${line.insertedAt}`;
    case 'lru': return `#${line.lastUsed}`;
    case 'lfu': return `${line.frequency} / #${line.lastUsed}`;
    case 'random': return `t${index}`;
    case 'mru': return `#${line.lastUsed}`;
    case 'optimal': {
      const future = state.requests.slice(state.reqIndex + 1);
      const next = M.nextUse(line.block, future, state.config.blockSize);
      return next == null ? 'never' : `+${next}`;
    }
    case 'plru': return M.pathLabel(index, state.config.lines);
    case 'arc': return `${line.arcList || '—'} · #${line.lastUsed}`;
    case 'srrip': return `RRPV ${line.rrpv} of ${M.MAX_RRPV}`;
    case 'brrip': return `RRPV ${line.rrpv} of ${M.MAX_RRPV}`;
    default: return `#${line.lastUsed}`;
  }
}

function renderCache() {
  const probe = state.probe;
  const rows = state.cache.lines.map((line, index) => {
    const isVictim = !!(probe && probe.needVictim && probe.victim && index === probe.victim.way && state.phase === 'victim');
    const isHit = !!(probe && probe.hit && index === probe.hitWay && ['lookup', 'hitreturn', 'hold'].includes(state.phase));
    const isFilled = !!(state.justFilled && state.justFilled.line === index && ['hitreturn', 'hold'].includes(state.phase));
    const isFree = !!(probe && !probe.hit && !probe.needVictim && index === probe.emptyWay && state.phase === 'lookup');
    const classes = [
      isVictim ? 'is-victim' : '',
      isHit ? 'is-hit' : '',
      isFilled ? 'is-filled' : '',
      isFree ? 'is-free' : '',
      (isHit || isVictim || isFilled) ? 'is-target' : '',
    ].filter(Boolean).join(' ');
    return `<tr class="${classes}">
      <td>${index}</td>
      <td><span class="pill ${line.valid ? 'on' : ''}">${line.valid ? 1 : 0}</span></td>
      <td><span class="pill dirty ${line.dirty ? 'on' : ''}">${line.dirty ? 1 : 0}</span></td>
      <td>${line.valid ? `<span class="pill tag">${line.tag}</span>` : '—'}</td>
      <td>${line.valid ? `${line.block} <span class="hint">${M.blockLetter(line.block)}</span>` : '—'}</td>
      <td title="${line.valid ? esc(line.data) : ''}">${line.valid ? esc(line.data) : '—'}</td>
      <td>${metaCell(line, index)}</td>
    </tr>`;
  }).join('');
  $('cacheBody').innerHTML = rows;
}

function renderMemory() {
  const probe = state.probe;
  const rows = state.memory.map((entry, index) => {
    const block = Math.floor(entry.address / state.config.blockSize);
    const active = probe && block === probe.block;
    return `<tr class="${active ? 'is-target' : ''}">
      <td><input class="cell-input addr-input" data-mem-index="${index}" data-field="address" value="${esc(M.hex(entry.address))}" aria-label="Memory address row ${index + 1}" spellcheck="false"></td>
      <td>${block} <span class="hint">${M.blockLetter(block)}</span></td>
      <td><input class="cell-input data-input" data-mem-index="${index}" data-field="data" value="${esc(entry.data)}" aria-label="Data for block ${block}" spellcheck="false"></td>
      <td><button type="button" class="row-del" data-remove="${index}" aria-label="Delete memory row ${index + 1}">×</button></td>
    </tr>`;
  }).join('');
  $('memoryBody').innerHTML = rows;
}

function policyOrderChips(probe) {
  if (!probe) return '';
  const info = M.POLICY_INFO[state.policy];
  return `<span class="aux-chip">policy <b>${esc(info.label)}</b></span><span class="aux-chip">clock <b>#${probe.clock}</b></span>`;
}

function renderVictim() {
  const probe = state.probe;
  const lineCount = state.config.lines;
  const info = M.POLICY_INFO[state.policy];
  const candidates = probe ? probe.candidates : Array.from({ length: lineCount }, (_, index) => {
    const line = state.cache.lines[index] || { valid: false, tag: null, block: null, data: '' };
    return { way: index, valid: line.valid, tag: line.tag, block: line.block, letter: line.valid ? M.blockLetter(line.block) : '·', data: line.data, meta: { label: 'state', display: 'free', value: 'free' }, isFree: !line.valid, isVictim: false, isHit: false };
  });

  $('victimHeading').textContent = `${lineCount} cache lines`;
  $('victimPolicyBadge').textContent = info.label;

  let sub;
  if (!probe) {
    sub = 'The victim board will populate after the first lookup. A victim is chosen only when all four lines are valid.';
  } else if (state.phase === 'victim') {
    sub = `The cache is full. ${info.label} chooses one line before block ${probe.block} (${probe.letter}) is fetched from main memory.`;
  } else if (state.phase === 'lookup' && probe.hit) {
    sub = `Tag ${probe.tag} matches line ${probe.hitWay}. A hit never runs the victim rule.`;
  } else if (state.phase === 'lookup' && !probe.needVictim) {
    sub = `Line ${probe.emptyWay} is free, so the block can be filled without evicting anything. The policy is not consulted for a victim.`;
  } else if (state.phase === 'lookup') {
    sub = `The cache is full. Step once more to run the ${info.label} victim rule before the fetch.`;
  } else if (state.phase === 'memrequest') {
    sub = probe.needVictim
      ? `Victim chosen: line ${probe.victim.way} (block ${probe.victim.line.block}, ${probe.victim.line.letter}). The fill has not happened yet.`
      : `Line ${probe.emptyWay} is free. Block ${probe.block} (${probe.letter}) is being fetched without a victim.`;
  } else if (state.phase === 'hitreturn' || state.phase === 'hold') {
    sub = probe.hit
      ? `Hit in line ${probe.hitWay}. No victim; the data returns from cache.`
      : `Block ${probe.block} (${probe.letter}) is being filled into line ${probe.targetWay}${probe.victim ? `; the victim was line ${probe.victim.way}` : ''}.`;
  } else {
    sub = 'The trace is complete. Reset to watch the victim rule again, or switch policy to compare the decision.';
  }
  $('victimSub').textContent = sub;

  $('victimLines').innerHTML = candidates.map((candidate) => {
    const lineNumber = candidate.way;
    const isVictim = !!(probe && probe.needVictim && candidate.isVictim && ['victim', 'memrequest', 'hitreturn', 'hold'].includes(state.phase));
    const isHit = !!(probe && probe.hit && candidate.isHit && ['lookup', 'hitreturn', 'hold'].includes(state.phase));
    const isFree = !!(probe && candidate.isFree && !probe.hit && state.phase === 'lookup');
    const status = isVictim ? 'EVICT' : isHit ? 'HIT' : isFree ? 'FREE' : candidate.valid ? 'KEEP' : 'FREE';
    const classes = [
      candidate.valid ? '' : 'is-free',
      isVictim ? 'is-victim' : '',
      isHit ? 'is-hit' : '',
      isFree ? 'is-target' : '',
    ].filter(Boolean).join(' ');
    const metaValue = candidate.meta ? candidate.meta.value : '—';
    const metaLabel = candidate.meta ? candidate.meta.label : 'state';
    return `<article class="line-card ${classes}">
      <header><span>Line ${lineNumber}</span><span class="line-tag">${status}</span></header>
      <div class="line-block"><strong>${candidate.valid ? esc(candidate.letter) : '—'}</strong><small>${candidate.valid ? `block ${candidate.block} · tag ${candidate.tag}` : 'invalid'}</small></div>
      <div class="line-data">${candidate.valid ? esc(candidate.data) : 'empty line'}</div>
      <div class="line-meta"><span>${esc(metaLabel)}</span><strong>${esc(metaValue)}</strong></div>
    </article>`;
  }).join('');

  $('victimAux').innerHTML = victimAux(probe, info);
}

function victimAux(probe, info) {
  const lineCount = state.config.lines;
  const set = state.cache.sets[0];
  const chips = [];

  if (state.policy === 'plru') {
    const bits = probe && probe.plru ? probe.plru : set.plru;
    bits.forEach((bit, index) => {
      chips.push(`<span class="aux-chip">b${index} <b>${bit}</b></span>`);
    });
    chips.push('<span class="aux-chip accent">0 → left · 1 → right</span>');
  } else if (state.policy === 'arc') {
    const arc = probe && probe.arc ? probe.arc : null;
    const p = arc ? arc.pAfter : set.arc.p;
    const t1 = arc ? arc.t1.length : state.cache.lines.filter((l) => l.valid && l.arcList === 'T1').length;
    const t2 = arc ? arc.t2.length : state.cache.lines.filter((l) => l.valid && l.arcList === 'T2').length;
    const b1 = arc ? arc.b1 : set.arc.b1;
    const b2 = arc ? arc.b2 : set.arc.b2;
    const ghosts = (list) => list.length ? list.map((g) => `${M.blockLetter(g.block)}`).join(' ') : 'empty';
    chips.push(`<span class="aux-chip violet">p <b>${p}</b> / ${lineCount}</span>`);
    chips.push(`<span class="aux-meter"><span class="aux-chip">T1 <b>${t1}</b></span><i><b style="width:${lineCount ? (p / lineCount) * 100 : 0}%"></b></i><span class="aux-chip">T2 <b>${t2}</b></span></span>`);
    chips.push(`<span class="aux-chip">B1 ghosts <b>${esc(ghosts(b1))}</b></span>`);
    chips.push(`<span class="aux-chip">B2 ghosts <b>${esc(ghosts(b2))}</b></span>`);
    if (arc && arc.ghostHit) chips.push(`<span class="aux-chip amber">ghost hit <b>${arc.ghostHit}</b></span>`);
  } else if (state.policy === 'random') {
    const r = probe && probe.random;
    chips.push(`<span class="aux-chip">seed <b>${seedLabel(state.seed)}</b></span>`);
    chips.push(`<span class="aux-chip ${r ? 'amber' : ''}">roll <b>${r ? r.roll : 'next eviction'}</b></span>`);
    chips.push('<span class="aux-chip">one ticket per line</span>');
  } else if (state.policy === 'optimal') {
    const future = probe ? probe.future.length : Math.max(0, state.requests.length - state.reqIndex - 1);
    chips.push(`<span class="aux-chip">lookahead <b>${future}</b> requests</span>`);
    chips.push('<span class="aux-chip">never = <b>∞</b></span>');
    chips.push('<span class="aux-chip amber">offline benchmark</span>');
  } else if (state.policy === 'lfu') {
    chips.push('<span class="aux-chip">count includes the fill</span>');
    chips.push('<span class="aux-chip">tie → <b>oldest last use</b></span>');
  } else if (M.isRrip(state.policy)) {
    chips.push(`<span class="aux-chip">max RRPV <b>${M.MAX_RRPV}</b></span>`);
    if (state.policy === 'brrip') {
      const roll = probe && probe.random;
      chips.push(`<span class="aux-chip ${roll ? 'amber' : ''}">insert roll <b>${roll ? `${roll.value.toFixed(6)} → ${probe.insertRrpv}` : '1/32 → 3'}</b></span>`);
    } else {
      chips.push(`<span class="aux-chip">insert <b>${M.MAX_RRPV}</b></span>`);
    }
    chips.push(`<span class="aux-chip ${probe && probe.rrip && probe.rrip.increments ? 'amber' : ''}">aged <b>${probe && probe.rrip ? probe.rrip.increments : 0}</b></span>`);
  } else {
    chips.push(policyOrderChips(probe));
    if (!probe) chips.push('<span class="aux-chip">waiting for a full cache</span>');
  }

  if (probe && probe.hit) chips.push('<span class="aux-chip accent">hit · no victim</span>');
  if (probe && !probe.hit && !probe.needVictim) chips.push('<span class="aux-chip accent">free line · no victim</span>');
  return chips.join('');
}

function renderDecision() {
  const probe = state.probe;
  const info = M.POLICY_INFO[state.policy];
  const panel = document.querySelector('.decision-panel');
  panel.classList.toggle('is-victim', !!(probe && probe.decision.kind === 'victim'));
  panel.classList.toggle('is-hit', !!(probe && probe.decision.kind === 'hit'));

  if (!probe) {
    $('decisionTitle').textContent = 'Waiting for a full cache';
    $('decisionDetail').textContent = 'Select a policy, then run the trace. On the first eviction the victim rule will be shown here in plain language, before the fill.';
    $('decisionRule').textContent = info.rule;
    $('decisionTie').textContent = info.tie;
    $('decisionMeta').textContent = 'A hit never runs the victim rule. A miss with a free line does not run it either.';
    return;
  }

  $('decisionTitle').textContent = probe.decision.title;
  $('decisionDetail').textContent = probe.decision.detail;
  $('decisionRule').textContent = probe.decision.rule;
  $('decisionTie').textContent = probe.decision.tie;
  $('decisionMeta').textContent = probe.decision.meta;
}

function renderCompare() {
  const active = state.policy;
  const rows = (state.compare || []).map((entry) => {
    const info = M.POLICY_INFO[entry.policy];
    const victimText = entry.victims.length
      ? entry.victims.map((victim) => `<span title="block ${victim.block}, line ${victim.way}"><b>${M.blockLetter(victim.block)}</b></span>`).join(' → ')
      : '—';
    const rate = Math.round(entry.hitRate * 1000) / 10;
    return `<tr class="${entry.policy === active ? 'is-current' : ''}" data-policy="${entry.policy}">
      <td><strong>${info.label}</strong><br><span class="hint">${info.full}</span></td>
      <td>${entry.stats.hits}</td>
      <td>${entry.stats.misses}</td>
      <td><span class="rate"><span>${rate}%</span><i class="rate-bar"><i style="width:${Math.min(100, rate)}%"></i></i></span></td>
      <td class="victim-seq">${victimText}</td>
      <td><button type="button" class="pick-btn" data-pick="${entry.policy}" aria-label="Run ${info.label}">${entry.policy === active ? 'active' : 'run'}</button></td>
    </tr>`;
  }).join('');
  $('compareBody').innerHTML = rows || '<tr><td colspan="6" class="hint">No trace.</td></tr>';
}

function renderLog() {
  if (!state.log.length) {
    $('log').innerHTML = '<li class="log-empty">No events yet. Press play or step through the trace.</li>';
    return;
  }
  const tagClass = {
    REQ: 'tag-req',
    HIT: 'tag-hit',
    MISS: 'tag-miss',
    FULL: 'tag-miss',
    FREE: 'tag-mem',
    VICTIM: 'tag-evict',
    MEM: 'tag-mem',
    FILL: 'tag-fill',
    DATA: 'tag-hit',
    DONE: 'tag-done',
  };
  $('log').innerHTML = state.log.slice().reverse().map((entry) => `<li><span class="log-tag ${tagClass[entry.tag] || ''}">${esc(entry.tag)}</span><span class="log-msg">${esc(entry.message)}</span></li>`).join('');
}

function renderTheory() {
  const body = $('theoryBody');
  if (!body || body.dataset.built === '1') return;
  body.innerHTML = M.ALL_POLICIES.map((policy) => {
    const info = M.POLICY_INFO[policy];
    return `<tr>
      <td>${esc(info.label)}<br><span class="hint">${esc(info.full)}</span></td>
      <td>${esc(info.rule)}</td>
      <td>${esc(info.tie)}</td>
      <td>${esc(info.metadata)}</td>
    </tr>`;
  }).join('');
  body.dataset.built = '1';
}

/* ------------------------------------------------------------------ */
/* Wires and packets                                                  */
/* ------------------------------------------------------------------ */

function scheduleDrawWires() {
  if (wireRaf) return;
  wireRaf = requestAnimationFrame(() => {
    wireRaf = 0;
    drawWires();
  });
}

function drawWires() {
  if (window.innerWidth <= 920) return;
  const stage = $('stage');
  const sr = stage.getBoundingClientRect();
  const cpu = $('nodeCpu').getBoundingClientRect();
  const cache = $('nodeCache').getBoundingClientRect();
  const memory = $('nodeMemory').getBoundingClientRect();
  if (!sr.width) return;

  const x1 = cpu.right - sr.left - 1;
  const y1 = cpu.top - sr.top + 92;
  const x2 = cache.left - sr.left + 1;
  const y2 = cache.top - sr.top + 110;
  const x3 = cache.right - sr.left - 1;
  const y3 = cache.top - sr.top + 110;
  const x4 = memory.left - sr.left + 1;
  const y4 = memory.top - sr.top + 96;

  const path1 = `M ${x1} ${y1} C ${x1 + 30} ${y1}, ${x2 - 30} ${y2}, ${x2} ${y2}`;
  const path2 = `M ${x3} ${y3} C ${x3 + 24} ${y3}, ${x4 - 24} ${y4}, ${x4} ${y4}`;
  $('wireCpuCache').setAttribute('d', path1);
  $('wireMemCache').setAttribute('d', path2);

  const l1 = $('labelCpuCache');
  l1.setAttribute('x', (x1 + x2) / 2);
  l1.setAttribute('y', (y1 + y2) / 2 - 7);
  const l2 = $('labelMemCache');
  l2.setAttribute('x', (x3 + x4) / 2);
  l2.setAttribute('y', (y3 + y4) / 2 - 7);
}

function setWire(kind) {
  const cpu = $('wireCpuCache');
  const mem = $('wireMemCache');
  [cpu, mem].forEach((path) => path.classList.remove('is-active', 'is-lookup', 'is-data', 'is-read', 'is-fill'));
  const cpuLabel = $('labelCpuCache');
  const memLabel = $('labelMemCache');
  cpuLabel.classList.remove('is-active', 'is-cyan', 'is-amber');
  memLabel.classList.remove('is-active', 'is-cyan', 'is-amber');
  if (kind === 'lookup') {
    cpu.classList.add('is-active', 'is-lookup');
    cpuLabel.classList.add('is-active', 'is-cyan');
    cpuLabel.textContent = 'tag lookup';
    memLabel.textContent = 'fetch / fill';
  } else if (kind === 'data') {
    cpu.classList.add('is-active', 'is-data');
    cpuLabel.classList.add('is-active', 'is-cyan');
    cpuLabel.textContent = 'data return';
  } else if (kind === 'read') {
    mem.classList.add('is-active', 'is-read');
    memLabel.classList.add('is-active', 'is-amber');
    memLabel.textContent = 'fetch';
    cpuLabel.textContent = 'lookup';
  } else if (kind === 'fill') {
    mem.classList.add('is-active', 'is-fill');
    memLabel.classList.add('is-active', 'is-amber');
    memLabel.textContent = 'fill';
    cpuLabel.textContent = 'lookup';
  } else {
    cpuLabel.textContent = 'lookup';
    memLabel.textContent = 'fetch / fill';
  }
}

function cancelPacket() {
  if (packetRaf) cancelAnimationFrame(packetRaf);
  packetRaf = 0;
  const packet = $('packet');
  if (packet) packet.style.display = 'none';
}

function animatePacket(pathId, reverse, tone, duration) {
  if (reducedMotion() || window.innerWidth <= 920) return;
  drawWires();
  const path = $(pathId);
  const packet = $('packet');
  const length = path.getTotalLength();
  if (!length) return;
  cancelPacket();
  packet.style.display = '';
  packet.setAttribute('class', `packet${tone === 'cyan' ? ' is-cyan' : tone === 'amber' ? ' is-amber' : ''}`);
  const start = performance.now();
  function frame(now) {
    const t = Math.min(1, (now - start) / duration);
    const distance = reverse ? length * (1 - t) : length * t;
    const point = path.getPointAtLength(distance);
    packet.setAttribute('transform', `translate(${point.x}, ${point.y})`);
    if (t < 1) packetRaf = requestAnimationFrame(frame);
    else {
      packetRaf = 0;
      packet.style.display = 'none';
    }
  }
  packetRaf = requestAnimationFrame(frame);
}

/* ------------------------------------------------------------------ */
/* Events                                                             */
/* ------------------------------------------------------------------ */

function fillSettingsFields() {
  $('cfgSeed').value = String(state.seed);
  $('cfgRequests').value = state.requests.map((address) => M.hex(address)).join(', ');
  $('cfgError').textContent = '';
}

function openSettings() {
  fillSettingsFields();
  $('settingsDialog').showModal();
}

function applySettings() {
  try {
    const requests = M.parseRequests($('cfgRequests').value, 24);
    const seed = parseSeed($('cfgSeed').value);
    state.requests = requests;
    state.seed = seed;
    $('settingsDialog').close();
    resetRun({ silent: true });
    toast(`Applied trace and seed · ${state.requests.length} requests`);
  } catch (error) {
    $('cfgError').textContent = error.message;
  }
}

function resetDemoData() {
  state.config = { ...CACHE };
  state.policy = DEFAULT_POLICY;
  state.seed = M.DEFAULT_SEED;
  state.requests = [...DEFAULT_REQUESTS];
  state.memory = defaultMemory(CACHE.blockSize);
  if ($('settingsDialog').open) fillSettingsFields();
  resetRun({ silent: true });
  toast('Demo data restored');
}

function addMemoryRow() {
  if (state.memory.length >= 24) {
    toast('Memory table is limited to 24 rows in this lab.');
    return;
  }
  const used = new Set(state.memory.map((entry) => Math.floor(entry.address / state.config.blockSize)));
  let block = 0;
  while (used.has(block) && block < 64) block++;
  if (block >= 64) {
    toast('No free block address left in 8-bit memory.');
    return;
  }
  state.memory.push({
    address: block * state.config.blockSize,
    data: M.dataForBlock(block, state.config.blockSize),
  });
  resetRun({ silent: true });
  toast(`Added block ${block}`);
}

function setMemoryAddress(index, value) {
  const row = state.memory[index];
  if (!row) return;
  let address;
  try {
    address = M.parseAddress(value);
  } catch (error) {
    toast(error.message);
    renderMemory();
    return;
  }
  const block = Math.floor(address / state.config.blockSize);
  if (state.memory.some((entry, i) => i !== index && Math.floor(entry.address / state.config.blockSize) === block)) {
    toast(`Block ${block} is already in the memory table.`);
    renderMemory();
    return;
  }
  row.address = block * state.config.blockSize;
  row.data = normalizeData(row.data, state.config.blockSize, block);
  state.memory.sort((a, b) => a.address - b.address);
  resetRun({ silent: true });
}

function setMemoryData(index, value) {
  const row = state.memory[index];
  if (!row) return;
  const block = Math.floor(row.address / state.config.blockSize);
  row.data = normalizeData(value, state.config.blockSize, block);
  resetRun({ silent: true });
}

function applyUrlState() {
  const params = new URLSearchParams(window.location.search);
  const requestedPolicy = params.get('policy');
  if (requestedPolicy && M.ALL_POLICIES.includes(requestedPolicy)) state.policy = requestedPolicy;
  if (params.get('state') === 'victim' && state.requests.length > 5) {
    const prefix = state.requests.slice(0, 5);
    const sim = M.simulate(state.policy, prefix, { seed: state.seed });
    state.cache = sim.cache;
    state.reqIndex = 5;
    beginRequest();
    if (state.phase === 'lookup' && state.probe && !state.probe.hit && state.probe.needVictim) {
      state.phase = 'victim';
      setWire(null);
      log('VICTIM', `${M.POLICY_INFO[state.policy].label} selects line ${state.probe.victim.way} (block ${state.probe.victim.line.block}, ${state.probe.victim.line.letter}).`);
      renderAll();
    }
  }
}

/* ------------------------------------------------------------------ */
/* Boot                                                               */
/* ------------------------------------------------------------------ */

function bindEvents() {
  $('playBtn').addEventListener('click', togglePlay);
  $('stepBtn').addEventListener('click', step);
  $('resetBtn').addEventListener('click', () => resetRun());
  $('ffBtn').addEventListener('click', toggleFast);
  $('editBtn').addEventListener('click', openSettings);
  $('editTraceBtn').addEventListener('click', openSettings);
  $('clearLog').addEventListener('click', () => { state.log = []; renderLog(); });
  $('addMemory').addEventListener('click', addMemoryRow);

  $('policyTabs').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-policy]');
    if (button) selectPolicy(button.dataset.policy);
  });

  $('compareBody').addEventListener('click', (event) => {
    const pick = event.target.closest('[data-pick]');
    if (pick) {
      selectPolicy(pick.dataset.pick);
      return;
    }
    const row = event.target.closest('tr[data-policy]');
    if (row) selectPolicy(row.dataset.policy);
  });

  $('speed').addEventListener('change', () => {
    if (state.playing) schedule();
  });

  $('applySettings').addEventListener('click', applySettings);
  $('resetDemo').addEventListener('click', resetDemoData);

  $('memoryBody').addEventListener('change', (event) => {
    const input = event.target.closest('input[data-mem-index]');
    if (!input) return;
    const index = Number(input.dataset.memIndex);
    if (input.dataset.field === 'address') setMemoryAddress(index, input.value);
    else setMemoryData(index, input.value);
  });
  $('memoryBody').addEventListener('click', (event) => {
    const remove = event.target.closest('[data-remove]');
    if (!remove) return;
    state.memory.splice(Number(remove.dataset.remove), 1);
    resetRun({ silent: true });
  });

  document.addEventListener('keydown', (event) => {
    if (event.target.matches('input, textarea, select')) return;
    if (event.code === 'Space') {
      event.preventDefault();
      togglePlay();
    } else if (event.code === 'ArrowRight') {
      event.preventDefault();
      step();
    }
  });

  window.addEventListener('resize', scheduleDrawWires);
  if (window.ResizeObserver) {
    const observer = new ResizeObserver(scheduleDrawWires);
    observer.observe($('stage'));
    observer.observe($('nodeCache'));
    observer.observe($('nodeMemory'));
  }

  setWire(null);
}

function init() {
  state = createState();
  bindEvents();
  resetRun({ silent: true });
  applyUrlState();
  renderAll();
  scheduleDrawWires();
}

init();
