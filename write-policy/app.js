'use strict';

const M = window.CacheWriteModel;

const FIXED_CONFIG = Object.freeze({ lines: 4, blockSize: 4, associativity: 'direct' });
const DEFAULT_HIT = 'write-back';
const DEFAULT_MISS = 'write-allocate';
const DEFAULT_TRACE = [
  { op: 'W', address: 0x00, value: 0xaa },
  { op: 'R', address: 0x00 },
  { op: 'W', address: 0x00, value: 0xab },
  { op: 'W', address: 0x04, value: 0xbb },
  { op: 'R', address: 0x04 },
  { op: 'W', address: 0x10, value: 0xcc },
  { op: 'R', address: 0x10 },
  { op: 'W', address: 0x08, value: 0xdd },
];

const HIT_NOTE = {
  'write-through': 'Cache + DRAM updated on every hit. The line stays clean (D=0).',
  'write-back': 'Cache write only, then D=1. DRAM is updated later on eviction.',
};
const MISS_NOTE = {
  'write-allocate': 'Fetch the 4-byte block on a write miss, then write into the line.',
  'no-write-allocate': 'Write around: write straight to DRAM on a write miss. No fill, no valid line.',
};
const PAIR_DETAIL = {
  'write-through|write-allocate': 'Every store updates cache and DRAM. A write miss first fetches the block, fills a line, then writes both copies.',
  'write-through|no-write-allocate': 'Every store updates DRAM. A write miss uses write around: it bypasses the cache entirely, so no line is filled.',
  'write-back|write-allocate': 'Stores stay in cache and set dirty. A write miss fetches the block first; dirty lines flush in full on eviction.',
  'write-back|no-write-allocate': 'Write hits stay dirty in cache. Write misses use write around and go straight to DRAM; dirty cached lines flush only when evicted.',
};
const TRAFFIC_NOTE = {
  'write-through|write-allocate': 'Each store sends one byte to DRAM. A write miss also reads a 4-byte block before the byte write.',
  'write-through|no-write-allocate': 'Each store sends one byte to DRAM. A write miss sends no block fetch and creates no line.',
  'write-back|write-allocate': 'Write hits send nothing to DRAM. A write miss reads 4 bytes; evicting a dirty line writes 4 bytes back.',
  'write-back|no-write-allocate': 'Write hits wait in cache. Bypassed writes go straight to DRAM; dirty lines still flush when a later miss evicts them.',
};
const TONE = {
  REQ: 'req',
  HIT: 'hit',
  DIRTY: 'dirty',
  MEM: 'mem',
  WB: 'wb',
  FETCH: 'fetch',
  FILL: 'fill',
  BYPASS: 'bypass',
  DATA: 'data',
  DONE: 'done',
  RUN: 'done',
  WC: 'mem',
  FLUSH: 'mem',
};

const $ = (id) => document.getElementById(id);
const esc = (value) => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const reducedMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const shortHit = (policy) => (policy === 'write-through' ? 'WT' : 'WB');
const shortMiss = (policy) => (policy === 'write-allocate' ? 'WA' : 'NWA');

const clonedTrace = (trace) => trace.map((access) => ({ ...access }));

let state = {
  config: { ...FIXED_CONFIG },
  trace: clonedTrace(DEFAULT_TRACE),
  baselineMemory: M.makeDefaultMemory(),
  hitPolicy: DEFAULT_HIT,
  missPolicy: DEFAULT_MISS,
  writeCombining: false,
  live: null,
  tx: null,
  txId: 0,
  step: null,
  stepIndex: 0,
  accessIndex: 0,
  mode: 'idle',
  playing: false,
  fast: false,
  log: [],
  lastStepKey: null,
  lastCounters: M.emptyCounters(),
};

let timer = null;
let packetRaf = 0;
let packetToken = 0;
let toastTimer = null;
let wireRaf = 0;
let memInputs = [];
let memRows = [];

function emptyLive() {
  return {
    cache: M.emptyCache(state.config),
    memory: state.baselineMemory.slice(),
    counters: M.emptyCounters(),
    clock: 0,
    buffer: null,
  };
}

function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.add('is-on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('is-on'), 2400);
}

/* ------------------------------------------------------------------ */
/* Simulation and playback                                             */
/* ------------------------------------------------------------------ */

function beginAccess() {
  if (state.accessIndex >= state.trace.length) {
    finishRun();
    return;
  }
  const access = state.trace[state.accessIndex];
  let tx;
  try {
    tx = M.executeAccess(state.live, access, state.config, state.hitPolicy, state.missPolicy, {
      writeCombining: state.writeCombining,
      last: state.accessIndex === state.trace.length - 1,
    });
  } catch (error) {
    state.playing = false;
    updatePlayButton();
    toast(error.message);
    return;
  }
  state.tx = tx;
  state.txId++;
  state.mode = 'running';
  state.step = tx.steps[0];
  state.stepIndex = 0;
  state.lastStepKey = null;
  showStep(0);
}

function showStep(index) {
  if (!state.tx) return;
  const tx = state.tx;
  const step = tx.steps[index];
  if (!step) return;
  state.stepIndex = index;
  state.step = step;
  const key = `${state.txId}:${index}`;
  if (key !== state.lastStepKey) {
    state.lastStepKey = key;
    addLog(step.tag, `${step.title}. ${step.detail}`, TONE[step.tag] || 'req');
    renderLog();
  }
  renderAll();
  animatePacket(step);
  updatePlayButton();
}

function advancePlayback() {
  if (state.mode === 'idle') {
    beginAccess();
    return;
  }
  if (state.mode === 'done') return;
  if (!state.tx) return;

  if (state.stepIndex < state.tx.steps.length - 1) {
    showStep(state.stepIndex + 1);
    return;
  }

  // Commit the transaction's final state, then start the next access.
  const tx = state.tx;
  state.live = {
    cache: M.cloneCache(tx.cache),
    memory: tx.memory.slice(),
    counters: { ...tx.counters },
    clock: tx.clock,
    buffer: tx.buffer ? { block: tx.buffer.block, data: tx.buffer.data.slice() } : null,
  };
  state.tx = null;
  state.step = null;
  state.stepIndex = 0;
  state.accessIndex++;
  if (state.accessIndex >= state.trace.length) {
    finishRun();
    return;
  }
  beginAccess();
}

function finishRun() {
  if (state.mode === 'done') return;
  state.mode = 'done';
  state.playing = false;
  state.tx = null;
  state.step = null;
  state.stepIndex = 0;
  state.accessIndex = state.trace.length;
  clearTimeout(timer);
  timer = null;
  cancelPacket();
  const counters = state.live.counters;
  const dirty = state.live.cache.filter((line) => line.dirty).length;
  addLog(
    'RUN',
    `Trace complete · ${counters.hits} hits, ${counters.misses} misses, ${counters.dirtyWritebacks} dirty writeback${counters.dirtyWritebacks === 1 ? '' : 's'}.` +
      (dirty ? ` ${dirty} dirty line${dirty === 1 ? '' : 's'} remain in cache until eviction.` : ' No dirty lines remain.'),
    'done'
  );
  renderAll();
  renderLog();
  updatePlayButton();
}

function resetRun({ clearLog = true } = {}) {
  clearTimeout(timer);
  timer = null;
  cancelPacket();
  state.playing = false;
  state.tx = null;
  state.step = null;
  state.stepIndex = 0;
  state.accessIndex = 0;
  state.mode = 'idle';
  state.live = emptyLive();
  state.lastCounters = M.emptyCounters();
  state.lastStepKey = null;
  if (clearLog) state.log = [];
  renderAll();
  renderLog();
  updatePlayButton();
}

function play() {
  if (state.playing) {
    pause();
    return;
  }
  if (state.mode === 'done') resetRun({ clearLog: true });
  state.playing = true;
  if (state.mode === 'idle') beginAccess();
  else if (state.step) animatePacket(state.step);
  updatePlayButton();
  schedule();
}

function pause() {
  if (!state.playing) return;
  state.playing = false;
  clearTimeout(timer);
  timer = null;
  cancelPacket();
  updatePlayButton();
}

function togglePlay() {
  if (state.playing) pause();
  else play();
}

function stepOnce() {
  if (state.playing) pause();
  if (state.mode === 'done') resetRun({ clearLog: true });
  if (state.mode === 'idle') {
    beginAccess();
    return;
  }
  advancePlayback();
}

function schedule() {
  clearTimeout(timer);
  if (!state.playing) return;
  const speed = state.fast ? 4 : Number($('speed').value) || 1;
  const base = {
    lookup: 900,
    'write-hit': 900,
    'dirty-mark': 950,
    'write-through': 950,
    writeback: 1150,
    fetch: 1050,
    fill: 850,
    'write-around': 1000,
    'read-hit': 800,
    'read-return': 800,
    complete: 700,
  }[state.step ? state.step.kind : 'lookup'] || 900;
  timer = setTimeout(() => {
    if (!state.playing) return;
    advancePlayback();
    if (state.playing) schedule();
  }, Math.max(180, base / speed));
}

function updatePlayButton() {
  const button = $('playBtn');
  const label = $('playLabel');
  if (!button || !label) return;
  label.textContent = state.playing ? 'Pause' : state.mode === 'done' ? 'Replay' : 'Play';
  button.setAttribute('aria-pressed', state.playing ? 'true' : 'false');
  $('playIconPath').setAttribute('d', state.playing ? 'M4 3h3v10H4zM9 3h3v10H9z' : 'M5 3.5 12 8l-7 4.5z');
  $('ffBtn').classList.toggle('is-on', state.fast);
  $('ffBtn').setAttribute('aria-pressed', state.fast ? 'true' : 'false');
}

/* ------------------------------------------------------------------ */
/* Logging                                                             */
/* ------------------------------------------------------------------ */

function addLog(tag, message, tone = 'req') {
  state.log.push({ tag, message, tone });
  if (state.log.length > 70) state.log.splice(0, state.log.length - 70);
}

function renderLog() {
  const log = $('log');
  if (!state.log.length) {
    log.innerHTML = '<li class="log-empty">No events yet. Press Step or Play.</li>';
    return;
  }
  log.innerHTML = state.log
    .map((entry) => `<li><span class="log-tag tag-${entry.tone}">${esc(entry.tag)}</span><span class="log-msg">${esc(entry.message)}</span></li>`)
    .join('');
  log.scrollTop = log.scrollHeight;
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

function viewState() {
  if (state.step) {
    return {
      cache: state.step.cache,
      memory: state.step.memory,
      counters: state.step.counters,
      decoded: state.step.decoded,
    };
  }
  return {
    cache: state.live.cache,
    memory: state.live.memory,
    counters: state.live.counters,
    decoded: null,
  };
}

function renderAll() {
  renderPolicyUI();
  renderChrome();
  renderCPU();
  renderCache();
  renderMemory();
  renderCounters();
  renderQueue();
  renderAddress();
  applyWire(state.step);
  requestWireDraw();
  updatePlayButton();
}

function renderPolicyUI() {
  document.querySelectorAll('#hitPolicySwitch [data-hit]').forEach((button) => {
    const active = button.dataset.hit === state.hitPolicy;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  document.querySelectorAll('#missPolicySwitch [data-miss]').forEach((button) => {
    const active = button.dataset.miss === state.missPolicy;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  $('activeHit').textContent = M.HIT_LABEL[state.hitPolicy];
  $('activeMiss').textContent = M.MISS_LABEL[state.missPolicy];
  $('hitPolicyNote').textContent = HIT_NOTE[state.hitPolicy];
  $('missPolicyNote').textContent = MISS_NOTE[state.missPolicy];
  $('activeDetail').textContent = PAIR_DETAIL[`${state.hitPolicy}|${state.missPolicy}`];
  $('trafficNote').textContent = TRAFFIC_NOTE[`${state.hitPolicy}|${state.missPolicy}`] +
    (state.writeCombining ? ' Write combining is on: byte stores to DRAM wait in a one-entry buffer, so one transaction can carry up to four bytes.' : '');
  $('writeCombining').checked = state.writeCombining;
  $('trafficPair').textContent = `${shortHit(state.hitPolicy)} + ${shortMiss(state.missPolicy)}`;
  $('activePairing').setAttribute(
    'aria-label',
    `Active pairing: ${M.HIT_LABEL[state.hitPolicy]} plus ${M.MISS_LABEL[state.missPolicy]}`
  );
}

function renderChrome() {
  const step = state.step;
  const phaseTag = $('phaseTag');
  const reqCounter = $('reqCounter');
  const phaseTitle = $('phaseTitle');
  const phaseDetail = $('phaseDetail');
  const progress = $('progressBar');
  const runstate = document.querySelector('.runstate');

  [ $('nodeCpu'), $('nodeCache'), $('nodeMemory') ].forEach((node) => {
    node.classList.remove('is-active', 'is-hot', 'is-writeback');
  });

  if (!step) {
    runstate.dataset.tone = state.mode;
    if (state.mode === 'done') {
      const counters = state.live.counters;
      const dirty = state.live.cache.filter((line) => line.dirty).length;
      phaseTag.textContent = 'COMPLETE';
      reqCounter.textContent = `${state.trace.length} of ${state.trace.length} accesses`;
      phaseTitle.textContent = 'Sequence complete';
      phaseDetail.textContent = `${counters.hits} hits · ${counters.misses} misses · ${counters.dirtyWritebacks} dirty writeback${counters.dirtyWritebacks === 1 ? '' : 's'}. ${dirty ? `${dirty} dirty line${dirty === 1 ? '' : 's'} still sit in cache.` : 'No dirty lines remain.'}`;
      progress.style.width = '100%';
      $('cpuBadge').textContent = 'complete';
    } else {
      phaseTag.textContent = 'READY';
      reqCounter.textContent = `Access 0 of ${state.trace.length}`;
      phaseTitle.textContent = 'Press Play or Step';
      phaseDetail.textContent = 'The default trace starts with a write miss to an empty cache. Choose a hit policy and a miss policy above.';
      progress.style.width = '0%';
      $('cpuBadge').textContent = 'idle';
    }
    return;
  }

  runstate.dataset.tone = step.tone;
  phaseTag.textContent = step.phase;
  const accessLabel = step.access.op === 'W' ? `W ${M.hex(step.access.address)}` : `R ${M.hex(step.access.address)}`;
  reqCounter.textContent = `Access ${state.accessIndex + 1}/${state.trace.length} · ${accessLabel}`;
  phaseTitle.textContent = step.title;
  phaseDetail.textContent = step.detail;
  const steps = state.tx ? state.tx.steps.length : 1;
  const pct = ((state.accessIndex + (state.stepIndex + 1) / steps) / state.trace.length) * 100;
  progress.style.width = `${Math.min(100, pct).toFixed(1)}%`;

  const nodes = step.nodes || [];
  $('nodeCpu').classList.toggle('is-active', nodes.includes('cpu'));
  $('nodeCache').classList.toggle('is-active', nodes.includes('cache'));
  $('nodeMemory').classList.toggle('is-active', nodes.includes('memory'));
  if (step.tone === 'hit' || step.tone === 'fetch') {
    $('nodeCpu').classList.add('is-hot');
    $('nodeCache').classList.add('is-hot');
  }
  if (step.kind === 'writeback') {
    $('nodeCache').classList.add('is-writeback');
    $('nodeMemory').classList.add('is-writeback');
  }

  const badges = {
    lookup: step.tone === 'hit' ? 'hit' : 'miss',
    'write-hit': 'writing',
    'dirty-mark': 'deferred',
    'write-through': 'through',
    writeback: 'writeback',
    fetch: 'fetching',
    fill: 'fill',
    'write-around': 'bypassed',
    'read-hit': 'reading',
    'read-return': 'returning',
    buffer: 'buffered',
    'buffer-flush': 'flush',
    complete: 'done',
  };
  $('cpuBadge').textContent = badges[step.kind] || 'active';
}

function renderCPU() {
  const step = state.step;
  if (!step) {
    $('cpuOp').textContent = '—';
    $('cpuAddress').textContent = '—';
    $('cpuValue').textContent = '';
    $('cpuMeta').textContent = state.mode === 'done' ? 'Trace complete. Dirty lines stay in cache until eviction.' : 'No access yet';
    [ 'decBlock', 'decLine', 'decTag', 'decOffset' ].forEach((id) => { $(id).textContent = '—'; });
    return;
  }
  const d = step.decoded;
  $('cpuOp').textContent = step.access.op;
  $('cpuAddress').textContent = M.hex(step.access.address);
  const displayValue = step.value != null
    ? step.value
    : step.access.op === 'W'
      ? step.access.value
      : null;
  const valueText = displayValue != null
    ? step.access.op === 'W' ? `= ${M.hexByte(displayValue)}` : `← ${M.hexByte(displayValue)}`
    : '';
  $('cpuValue').textContent = valueText;
  $('cpuMeta').textContent = metaForStep(step);
  $('decBlock').textContent = d.block;
  $('decLine').textContent = d.set;
  $('decTag').textContent = M.hex(d.tag, 1);
  $('decOffset').textContent = d.offset;
}

function metaForStep(step) {
  const d = step.decoded;
  switch (step.kind) {
    case 'lookup':
      return step.tone === 'hit'
        ? `Tag ${M.hex(d.tag, 1)} matches line ${step.lineIndex}`
        : `Line ${d.set} is not tagged ${M.hex(d.tag, 1)}`;
    case 'write-hit':
      return `Byte ${d.offset} ← ${M.hexByte(step.value)} in line ${step.lineIndex}`;
    case 'dirty-mark':
      return 'Dirty bit set · DRAM update deferred';
    case 'write-through':
      return `Byte also written to DRAM at ${M.hex(step.access.address)}`;
    case 'writeback':
      return `Line ${step.lineIndex}: full ${M.geometry(state.config).blockSize}-byte block → DRAM`;
    case 'fetch':
      return `Waiting for block ${d.block} from DRAM`;
    case 'fill':
      return `Line ${step.lineIndex} is now valid and clean`;
    case 'write-around':
      return 'CPU → DRAM · cache bypassed, no fill';
    case 'buffer':
      return `Byte ${d.offset} held in the write-combining buffer`;
    case 'buffer-flush':
      return `Block ${d.block}: ${step.data ? step.data.length : 0} buffered bytes → DRAM, one transaction`;
    case 'read-hit':
      return `Byte ${d.offset} = ${M.hexByte(step.value)} from line ${step.lineIndex}`;
    case 'read-return':
      return `Byte ${M.hexByte(step.value)} returned from line ${step.lineIndex}`;
    case 'complete':
      return step.access.op === 'W'
        ? state.hitPolicy === 'write-back' ? 'Write complete · dirty copy waits in cache' : 'Write complete · cache and DRAM agree'
        : 'Read complete';
    default:
      return step.detail;
  }
}

function renderCache() {
  const view = viewState();
  const step = state.step;
  const body = $('cacheBody');
  const dirtyLines = view.cache.filter((line) => line.valid && line.dirty);
  body.innerHTML = view.cache.map((line) => {
    const active = step && step.lineIndex === line.index;
    const writeback = active && step.kind === 'writeback';
    const fetchTarget = active && step.kind === 'fetch';
    const classes = [];
    if (line.valid && line.dirty) classes.push('is-dirty');
    if (active && !writeback) classes.push('is-active');
    if (fetchTarget) classes.push('is-fetch');
    if (writeback) classes.push('is-writeback');
    const lineId = `<strong>L${line.index}</strong><small>line ${line.index}</small>`;
    let data = '<span class="cache-empty">—</span>';
    if (line.valid && line.data) {
      data = `<span class="data-bytes">${line.data.map((byte, offset) => {
        const touched = active && step.activeOffset === offset;
        const wb = writeback;
        return `<span class="byte${touched ? ' is-touched' : ''}${wb ? ' is-wb' : ''}">${M.hexByte(byte)}</span>`;
      }).join('')}</span>`;
    }
    return `<tr class="${classes.join(' ')}">
      <td><span class="line-id">${lineId}</span></td>
      <td><span class="pill${line.valid ? ' on' : ''}">${line.valid ? 1 : 0}</span></td>
      <td><span class="pill dirty${line.dirty ? ' on' : ''}">${line.dirty ? 1 : 0}</span></td>
      <td>${line.valid ? M.hex(line.tag, 1) : '—'}</td>
      <td>${line.valid ? line.block : '—'}</td>
      <td>${data}</td>
    </tr>`;
  }).join('');

  const focus = $('cacheFocus');
  focus.classList.remove('is-dirty', 'is-warn');
  if (step) {
    if (step.kind === 'writeback' && step.lineIndex != null) {
      focus.textContent = `Dirty eviction: line ${step.lineIndex} → DRAM · ${step.data ? M.formatBytes(step.data) : `${g.blockSize} B`}`;
      focus.classList.add('is-warn');
    } else if (step.kind === 'fetch' && step.lineIndex != null) {
      focus.textContent = `Fetching block ${step.decoded.block} into line ${step.lineIndex}`;
    } else if (step.kind === 'buffer-flush' && step.data) {
      focus.textContent = `Write-combining flush: ${step.data.length} B → DRAM`;
    } else if (step.kind === 'write-around') {
      focus.textContent = `${dirtyLines.length} dirty line${dirtyLines.length === 1 ? '' : 's'} · write bypassed cache`;
      if (dirtyLines.length) focus.classList.add('is-dirty');
    } else if (step.lineIndex != null && view.cache[step.lineIndex] && view.cache[step.lineIndex].valid) {
      const line = view.cache[step.lineIndex];
      focus.textContent = line.dirty
        ? `Line ${line.index} dirty · block ${line.block} waits for eviction`
        : `Line ${line.index} clean · block ${line.block}`;
      if (line.dirty) focus.classList.add('is-dirty');
    } else {
      focus.textContent = dirtyLines.length
        ? `${dirtyLines.length} dirty line${dirtyLines.length === 1 ? '' : 's'} in cache`
        : 'No dirty lines in cache';
      if (dirtyLines.length) focus.classList.add('is-dirty');
    }
  } else {
    focus.textContent = dirtyLines.length
      ? `${dirtyLines.length} dirty line${dirtyLines.length === 1 ? '' : 's'} · memory still stale`
      : 'All lines clean or invalid';
    if (dirtyLines.length) focus.classList.add('is-dirty');
  }
}

function renderMemory() {
  const view = viewState();
  const step = state.step;
  const start = step && step.range ? step.range.start : null;
  const end = start == null ? null : start + step.range.length;
  const mode = step ? step.kind : null;
  const rowMode = mode === 'writeback' ? 'is-writeback' : mode === 'fetch' ? 'is-fetch' : (mode === 'write-through' || mode === 'write-around' || mode === 'buffer-flush') ? 'is-write' : '';
  const inputMode = mode === 'writeback' ? 'is-wb' : mode === 'fetch' ? 'is-fetch' : (mode === 'write-through' || mode === 'write-around' || mode === 'buffer-flush') ? 'is-active' : '';

  memRows.forEach((row, rowIndex) => {
    row.classList.remove('is-fetch', 'is-writeback', 'is-write');
    const rowStart = rowIndex * 4;
    const intersects = start != null && rowStart < end && rowStart + 4 > start;
    if (intersects && rowMode) row.classList.add(rowMode);
  });

  memInputs.forEach((input, address) => {
    if (document.activeElement !== input) input.value = M.hexByte(view.memory[address]);
    input.classList.remove('is-active', 'is-wb', 'is-fetch');
    if (start != null && address >= start && address < end && inputMode) {
      input.classList.add(inputMode);
    }
  });

  if (start != null) {
    const blockStart = Math.floor(start / 4) * 4;
    const row = memRows[blockStart / 4];
    if (row) {
      const wrap = document.querySelector('.memory-tablewrap');
      const wr = wrap.getBoundingClientRect();
      const rr = row.getBoundingClientRect();
      if (rr.top < wr.top || rr.bottom > wr.bottom) {
        wrap.scrollTop += rr.top - wr.top - 18;
      }
    }
  }

  const badge = $('memoryBadge');
  if (start != null) {
    if (mode === 'writeback') badge.textContent = `${step.range.length} B writeback`;
    else if (mode === 'fetch') badge.textContent = `${step.range.length} B read`;
    else badge.textContent = `${step.range.length} B write`;
  } else {
    badge.textContent = '256 B';
  }
  $('memNote').textContent = start == null
    ? 'DRAM baseline · editable'
    : mode === 'writeback'
      ? `writeback ${M.hex(start)}–${M.hex(end - 1)}`
      : mode === 'fetch'
        ? `read ${M.hex(start)} · 4 B`
        : `write ${M.hex(start)}`;
}

function renderCounters() {
  const view = viewState();
  const counters = view.counters;
  const keys = ['blockFetches', 'memoryReads', 'memoryWrites', 'dirtyWritebacks', 'bytesFetched', 'bytesWritten', 'coalescedStores', 'bufferFlushes'];
  const ids = {
    blockFetches: 'ctrBlockFetches',
    memoryReads: 'ctrMemoryReads',
    memoryWrites: 'ctrMemoryWrites',
    dirtyWritebacks: 'ctrDirtyWritebacks',
    bytesFetched: 'ctrBytesFetched',
    bytesWritten: 'ctrBytesWritten',
    coalescedStores: 'ctrCoalescedStores',
    bufferFlushes: 'ctrBufferFlushes',
  };
  keys.forEach((key) => {
    const el = $(ids[key]);
    el.textContent = counters[key];
    const previous = state.lastCounters[key] == null ? 0 : state.lastCounters[key];
    if (counters[key] !== previous) {
      const counter = el.closest('.counter');
      counter.classList.remove('is-bump', 'is-bump-red');
      const dark = key === 'dirtyWritebacks';
      counter.classList.add(dark ? 'is-bump-red' : 'is-bump');
      clearTimeout(counter._bumpTimer);
      counter._bumpTimer = setTimeout(() => counter.classList.remove('is-bump', 'is-bump-red'), 1200);
    }
  });
  state.lastCounters = { ...counters };
}

function renderQueue() {
  const queue = $('queue');
  queue.innerHTML = state.trace.map((access, index) => {
    const done = state.mode === 'done' || index < state.accessIndex;
    const active = state.mode === 'running' && index === state.accessIndex;
    const label = M.formatAccess(access);
    return `<li class="${access.op === 'W' ? 'is-write' : ''}${active ? ' active' : ''}${done ? ' done' : ''}" title="${label}">
      <b>${access.op}</b><span>${M.hex(access.address)}</span>
    </li>`;
  }).join('');
  $('traceCount').textContent = `${state.trace.length} access${state.trace.length === 1 ? '' : 'es'}`;
}

function renderAddress() {
  const step = state.step;
  const bitsEl = $('bits');
  const formulas = $('formulas');
  if (!step) {
    $('addrValue').textContent = '—';
    bitsEl.innerHTML = `<span class="bits-empty">${state.mode === 'done' ? 'Trace complete. Reset to decode another address.' : 'Play the trace to decode an address.'}</span>`;
    formulas.innerHTML = '';
    return;
  }
  const d = step.decoded;
  const b = M.bits(d.address, state.config);
  const segments = [];
  segments.push(`<span class="bit-seg bit-tag" style="flex:${Math.max(2, b.tagBits)}"><b>Tag · ${b.tagBits} b</b><code>${b.tagBin}</code></span>`);
  if (b.indexBits) {
    segments.push(`<span class="bit-seg bit-index" style="flex:${Math.max(1, b.indexBits)}"><b>Line · ${b.indexBits} b</b><code>${b.indexBin}</code></span>`);
  } else {
    segments.push('<span class="bit-seg bit-index" style="flex:1"><b>Line · 0 b</b><code>0</code></span>');
  }
  segments.push(`<span class="bit-seg bit-offset" style="flex:${Math.max(1, b.offsetBits)}"><b>Offset · ${b.offsetBits} b</b><code>${b.offsetBin}</code></span>`);
  bitsEl.innerHTML = segments.join('');
  $('addrValue').textContent = M.hex(d.address);

  const rows = [
    ['block', `floor(${M.hex(d.address)} / ${b.blockSize}) = <b>${d.block}</b>`],
    ['line', `${d.block} mod ${b.sets} = <b>${d.set}</b>`],
    ['tag', `floor(${d.block} / ${b.sets}) = <b>${M.hex(d.tag, 1)}</b>`],
    ['offset', `${M.hex(d.address)} mod ${b.blockSize} = <b>${d.offset}</b>`],
  ];
  const displayValue = step.value != null
    ? step.value
    : step.access.op === 'W'
      ? step.access.value
      : null;
  if (displayValue != null) {
    rows.push([step.access.op === 'W' ? 'write byte' : 'read byte', `<b>${M.hexByte(displayValue)}</b> at byte ${d.offset}`]);
  }
  formulas.innerHTML = rows
    .map(([label, value], index) => `<div class="calc-line${index === rows.length - 1 && displayValue != null ? ' is-value' : ''}"><span>${label}</span><code>${value}</code></div>`)
    .join('');
}

/* ------------------------------------------------------------------ */
/* Wires and packet                                                    */
/* ------------------------------------------------------------------ */

function pathForStep(step) {
  if (!step || !step.path) return null;
  if (step.path === 'cpu-cache') return step.direction === 'reverse' ? $('wireCacheCpu') : $('wireCpuCache');
  if (step.path === 'cache-memory') return step.direction === 'reverse' ? $('wireMemCache') : $('wireCacheMem');
  if (step.path === 'bypass') return $('wireBypass');
  return null;
}

function wireColor(step) {
  if (!step) return 'accent';
  if (step.wire === 'lookup' || step.wire === 'fetch' || step.wire === 'read' || step.wire === 'buffer') return 'cyan';
  if (step.wire === 'write-through' || step.wire === 'buffer-flush') return 'amber';
  if (step.wire === 'writeback' || step.wire === 'bypass') return 'red';
  return 'accent';
}

function wireLabel(step) {
  switch (step.wire) {
    case 'lookup': return step.tone === 'hit' ? 'lookup hit' : 'lookup miss';
    case 'write': return 'byte write';
    case 'write-through': return 'DRAM byte';
    case 'writeback': return 'flush 4B';
    case 'fetch': return 'fetch 4 B';
    case 'read': return 'byte return';
    case 'bypass': return 'write around';
    case 'buffer': return 'buffered';
    case 'buffer-flush': return 'flush to DRAM';
    default: return '';
  }
}

function applyWire(step) {
  const paths = [$('wireCpuCache'), $('wireCacheCpu'), $('wireCacheMem'), $('wireMemCache'), $('wireBypass')];
  const labels = [$('labelCpuCache'), $('labelCacheMem'), $('labelBypass')];
  paths.forEach((path) => {
    path.classList.remove('is-active', 'is-cyan', 'is-amber', 'is-red');
    path.removeAttribute('marker-end');
  });
  labels.forEach((label) => {
    label.classList.remove('is-active', 'is-cyan', 'is-amber', 'is-red');
    label.textContent = label.id === 'labelCpuCache' ? 'CPU ↔ cache' : label.id === 'labelCacheMem' ? 'cache ↔ memory' : '';
  });
  const packet = $('packet');
  packet.style.display = 'none';
  if (!step || !step.path) return;

  const path = pathForStep(step);
  if (!path) return;
  const color = wireColor(step);
  path.classList.add('is-active', `is-${color}`);
  const marker = { accent: 'arrowAccent', cyan: 'arrowCyan', amber: 'arrowAmber', red: 'arrowRed' }[color];
  path.setAttribute('marker-end', `url(#${marker})`);
  const label = step.path === 'cpu-cache'
    ? $('labelCpuCache')
    : step.path === 'cache-memory'
      ? $('labelCacheMem')
      : $('labelBypass');
  label.textContent = wireLabel(step);
  label.classList.add('is-active', `is-${color}`);
  packet.classList.remove('is-cyan', 'is-amber', 'is-red');
  if (color !== 'accent') packet.classList.add(`is-${color}`);
}

function animatePacket(step) {
  cancelPacket();
  if (!step || !step.path || reducedMotion()) return;
  const path = pathForStep(step);
  if (!path) return;
  const length = path.getTotalLength();
  if (!length) return;
  const packet = $('packet');
  const label = $('packetLabel');
  const color = wireColor(step);
  packet.classList.remove('is-cyan', 'is-amber', 'is-red');
  if (color !== 'accent') packet.classList.add(`is-${color}`);
  label.textContent = step.wire === 'buffer-flush'
    ? `${step.data ? step.data.length : 0}B`
    : step.wire === 'writeback' || step.wire === 'fetch'
      ? '4B'
      : step.value != null
        ? M.hexByte(step.value)
        : '';
  packet.style.display = '';
  const token = ++packetToken;
  const speed = state.fast ? 4 : Number($('speed').value) || 1;
  const duration = Math.min(1400, Math.max(240, 900 / speed));
  const start = performance.now();
  const frame = (now) => {
    if (token !== packetToken) return;
    const t = Math.min(1, (now - start) / duration);
    const point = path.getPointAtLength(length * t);
    packet.setAttribute('transform', `translate(${point.x} ${point.y})`);
    if (t < 1) packetRaf = requestAnimationFrame(frame);
    else packet.style.display = 'none';
  };
  packetRaf = requestAnimationFrame(frame);
}

function cancelPacket() {
  packetToken++;
  if (packetRaf) cancelAnimationFrame(packetRaf);
  packetRaf = 0;
  const packet = $('packet');
  if (packet) packet.style.display = 'none';
}

function requestWireDraw() {
  if (wireRaf) return;
  wireRaf = requestAnimationFrame(() => {
    wireRaf = 0;
    drawWires();
  });
}

function drawWires() {
  const stage = $('stage');
  const wires = $('wires');
  if (!stage || !wires || !$('nodeCpu')) return;
  if (getComputedStyle(wires).display === 'none') return;
  const sr = stage.getBoundingClientRect();
  const cpu = $('nodeCpu').getBoundingClientRect();
  const cache = $('nodeCache').getBoundingClientRect();
  const mem = $('nodeMemory').getBoundingClientRect();
  const rel = (rect) => ({
    left: rect.left - sr.left,
    right: rect.right - sr.left,
    top: rect.top - sr.top,
    bottom: rect.bottom - sr.top,
    width: rect.width,
    height: rect.height,
  });
  const c = rel(cpu);
  const ca = rel(cache);
  const m = rel(mem);

  const y1 = c.top + Math.min(150, c.height * 0.43);
  const y2 = ca.top + Math.min(150, ca.height * 0.43);
  const y3 = ca.top + Math.min(150, ca.height * 0.56);
  const y4 = m.top + Math.min(150, m.height * 0.45);
  const dx1 = Math.max(16, (ca.left - c.right) * 0.55);
  const dx2 = Math.max(16, (m.left - ca.right) * 0.55);
  const ccStart = c.right + 4;
  const ccEnd = ca.left - 6;
  const cmStart = ca.right + 4;
  const cmEnd = m.left - 6;
  const cpuCache = `M ${ccStart} ${y1} C ${ccStart + dx1} ${y1}, ${ccEnd - dx1} ${y2}, ${ccEnd} ${y2}`;
  const cacheCpu = `M ${ccEnd} ${y2} C ${ccEnd - dx1} ${y2}, ${ccStart + dx1} ${y1}, ${ccStart} ${y1}`;
  const cacheMem = `M ${cmStart} ${y3} C ${cmStart + dx2} ${y3}, ${cmEnd - dx2} ${y4}, ${cmEnd} ${y4}`;
  const memCache = `M ${cmEnd} ${y4} C ${cmEnd - dx2} ${y4}, ${cmStart + dx2} ${y3}, ${cmStart} ${y3}`;

  const bottom = stage.clientHeight - 12;
  const cpuX = c.left + c.width / 2;
  const memX = m.left + m.width / 2;
  const startY = c.bottom - 1;
  const endY = m.bottom + 5;
  const bypass = `M ${cpuX} ${startY} L ${cpuX} ${bottom - 8} Q ${cpuX} ${bottom} ${cpuX + 8} ${bottom} L ${memX - 8} ${bottom} Q ${memX} ${bottom} ${memX} ${bottom - 8} L ${memX} ${endY}`;

  $('wireCpuCache').setAttribute('d', cpuCache);
  $('wireCacheCpu').setAttribute('d', cacheCpu);
  $('wireCacheMem').setAttribute('d', cacheMem);
  $('wireMemCache').setAttribute('d', memCache);
  $('wireBypass').setAttribute('d', bypass);

  const place = (label, path, fraction, dy) => {
    const len = path.getTotalLength();
    if (!len) return;
    const point = path.getPointAtLength(len * fraction);
    label.setAttribute('x', point.x);
    label.setAttribute('y', point.y + dy);
  };
  place($('labelCpuCache'), $('wireCpuCache'), 0.5, -8);
  place($('labelCacheMem'), $('wireCacheMem'), 0.5, -8);
  place($('labelBypass'), $('wireBypass'), 0.5, 11);

  if (state.step && state.step.path) {
    const path = pathForStep(state.step);
    if (path) {
      const label = state.step.path === 'cpu-cache'
        ? $('labelCpuCache')
        : state.step.path === 'cache-memory'
          ? $('labelCacheMem')
          : $('labelBypass');
      if (label && label.getAttribute('x') == null) {
        place(label, path, 0.5, state.step.path === 'bypass' ? 11 : -8);
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* Memory table and editing                                            */
/* ------------------------------------------------------------------ */

function buildMemoryTable() {
  const body = $('memoryBody');
  const fragment = document.createDocumentFragment();
  memInputs = [];
  memRows = [];
  for (let base = 0; base < 256; base += 4) {
    const tr = document.createElement('tr');
    tr.dataset.block = String(base / 4);
    const blockCell = document.createElement('td');
    blockCell.textContent = base / 4;
    const addrCell = document.createElement('td');
    addrCell.textContent = M.hex(base);
    tr.append(blockCell, addrCell);
    for (let offset = 0; offset < 4; offset++) {
      const address = base + offset;
      const td = document.createElement('td');
      const input = document.createElement('input');
      input.className = 'mem-byte';
      input.dataset.address = String(address);
      input.maxLength = 2;
      input.spellcheck = false;
      input.autocomplete = 'off';
      input.setAttribute('aria-label', `Memory byte ${M.hex(address)}`);
      td.append(input);
      tr.append(td);
      memInputs[address] = input;
    }
    fragment.append(tr);
    memRows[base / 4] = tr;
  }
  body.append(fragment);
  renderMemory();
}

function handleMemoryEdit(input) {
  const address = Number(input.dataset.address);
  const shownMemory = state.step ? state.step.memory : state.live.memory;
  let value;
  try {
    value = M.parseByte(input.value);
  } catch (error) {
    input.value = M.hexByte(shownMemory[address]);
    toast(error.message);
    return;
  }
  input.value = M.hexByte(value);
  if (value === state.baselineMemory[address] && value === shownMemory[address]) return;
  state.baselineMemory[address] = value;
  resetRun({ clearLog: true });
  toast(`Memory ${M.hex(address)} = ${M.hexByte(value)} · run reset`);
}

/* ------------------------------------------------------------------ */
/* Trace dialog                                                        */
/* ------------------------------------------------------------------ */

function openTraceDialog() {
  if (state.playing) pause();
  $('traceText').value = M.formatTrace(state.trace);
  $('traceError').textContent = '';
  $('traceDialog').showModal();
  setTimeout(() => $('traceText').focus(), 20);
}

function applyTrace() {
  try {
    const trace = M.parseTrace($('traceText').value, 24);
    state.trace = trace;
    resetRun({ clearLog: true });
    $('traceDialog').close();
    toast(`Trace applied · ${trace.length} accesses`);
  } catch (error) {
    $('traceError').textContent = error.message;
    $('traceText').focus();
  }
}

/* ------------------------------------------------------------------ */
/* Events and start-up                                                 */
/* ------------------------------------------------------------------ */

function bindEvents() {
  $('playBtn').addEventListener('click', togglePlay);
  $('stepBtn').addEventListener('click', stepOnce);
  $('resetBtn').addEventListener('click', () => resetRun({ clearLog: true }));
  $('ffBtn').addEventListener('click', () => {
    state.fast = !state.fast;
    updatePlayButton();
    if (state.playing) schedule();
  });
  $('speed').addEventListener('change', () => {
    if (state.playing) schedule();
  });

  $('hitPolicySwitch').addEventListener('click', (event) => {
    const button = event.target.closest('[data-hit]');
    if (!button) return;
    const policy = button.dataset.hit;
    if (policy === state.hitPolicy) return;
    state.hitPolicy = policy;
    resetRun({ clearLog: true });
    toast(`Write-hit policy: ${M.HIT_LABEL[policy]}`);
  });

  $('writeCombining').addEventListener('change', (event) => {
    state.writeCombining = event.target.checked;
    resetRun({ clearLog: true });
    toast(`Write combining ${state.writeCombining ? 'on' : 'off'}`);
  });

  $('missPolicySwitch').addEventListener('click', (event) => {
    const button = event.target.closest('[data-miss]');
    if (!button) return;
    const policy = button.dataset.miss;
    if (policy === state.missPolicy) return;
    state.missPolicy = policy;
    resetRun({ clearLog: true });
    toast(`Write-miss policy: ${M.MISS_LABEL[policy]}`);
  });

  $('memoryBody').addEventListener('focusin', (event) => {
    if (event.target.classList.contains('mem-byte') && state.playing) pause();
  });
  $('memoryBody').addEventListener('change', (event) => {
    if (event.target.classList.contains('mem-byte')) handleMemoryEdit(event.target);
  });

  $('editTraceBtn').addEventListener('click', openTraceDialog);
  $('editTraceBtn2').addEventListener('click', openTraceDialog);
  $('applyTrace').addEventListener('click', applyTrace);
  $('loadDemoTrace').addEventListener('click', () => {
    $('traceText').value = M.formatTrace(DEFAULT_TRACE);
    $('traceError').textContent = '';
  });
  $('restoreMemory').addEventListener('click', () => {
    state.baselineMemory = M.makeDefaultMemory();
    resetRun({ clearLog: true });
    toast('Demo memory restored');
  });

  $('clearLog').addEventListener('click', () => {
    state.log = [];
    renderLog();
  });

  document.addEventListener('keydown', (event) => {
    const tag = event.target.tagName;
    if (/^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(tag) || $('traceDialog').open) return;
    if (event.code === 'Space') {
      event.preventDefault();
      togglePlay();
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      stepOnce();
    }
  });

  window.addEventListener('resize', requestWireDraw);
}

function init() {
  state.live = emptyLive();
  buildMemoryTable();
  bindEvents();
  renderPolicyUI();
  resetRun({ clearLog: true });
  requestWireDraw();
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(requestWireDraw);
}

init();
