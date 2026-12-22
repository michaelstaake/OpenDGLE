'use strict';
// OpenDGLE UI. Plain DOM, no framework. Everything it knows comes from the
// backend over one WebSocket, so it runs the same in Electron or a browser.

const $ = (sel, root = document) => root.querySelector(sel);
const CHANNELS = ['A', 'B'];
const COLORS = { A: '#f5a400', B: '#19b5fe' };
const MAX_STRENGTH = 200;

let state = null;
let sensations = [];
let ws = null;
let nextId = 1;
const waiting = new Map();

// ------------------------------------------------------------ connection

function connect() {
  ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'state') { state = msg.state; render(); }
    else if (msg.type === 'sensations') { sensations = msg.sensations; renderLibrary(); fillSelects(); if (state) render(); }
    else if (msg.type === 'notice') toast(msg.message);
    else if (msg.type === 'reply') {
      const w = waiting.get(msg.id);
      waiting.delete(msg.id);
      if (msg.error) { toast(msg.error, true); w?.reject(new Error(msg.error)); }
      else w?.resolve(msg.result);
    }
  };
  ws.onclose = () => {
    state = null;
    $('#led').className = 'led error';
    $('#connText').textContent = 'Backend offline — retrying';
    setTimeout(connect, 1000);
  };
}

function send(cmd, args = {}) {
  if (!ws || ws.readyState !== 1) return Promise.reject(new Error('offline'));
  const id = nextId++;
  const p = new Promise((resolve, reject) => waiting.set(id, { resolve, reject }));
  p.catch(() => {}); // errors are already surfaced as toasts
  ws.send(JSON.stringify({ id, cmd, args }));
  return p;
}

let toastTimer = null;
function toast(text, isError = false) {
  const el = $('#toast');
  el.textContent = text;
  el.className = isError ? 'error' : '';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), isError ? 5000 : 3000);
}

// ------------------------------------------------------------ drawing

const sensationById = (id) => sensations.find((s) => s.id === id);
const hzToY = (hz) => Math.log10(Math.max(1, hz)) / 2; // 1..100 Hz on a log scale -> 0..1

function fit(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(canvas.clientWidth * dpr));
  const h = Math.max(1, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  return canvas.getContext('2d');
}

/** Intensity as bars, pulse rate as a thin line, optional playhead. */
function drawSensation(canvas, s, { color = '#e8e8ea', playhead = -1, dimmed = false } = {}) {
  const ctx = fit(canvas);
  const { width: w, height: h } = canvas;
  ctx.clearRect(0, 0, w, h);
  if (!s) return;
  const n = s.points.length;
  const bw = w / n;
  ctx.globalAlpha = dimmed ? 0.45 : 1;
  ctx.fillStyle = color;
  for (let k = 0; k < n; k++) {
    const bh = (s.points[k].i / 100) * (h - 2);
    const x0 = Math.round(k * bw), x1 = Math.round((k + 1) * bw);
    ctx.fillRect(x0, h - bh, Math.max(1, x1 - x0 - (bw > 4 ? 1 : 0)), bh);
  }
  ctx.globalAlpha = 1;
  ctx.strokeStyle = '#e8e8ea';
  ctx.lineWidth = Math.max(1, (window.devicePixelRatio || 1));
  ctx.beginPath();
  for (let k = 0; k < n; k++) {
    const y = h - 2 - hzToY(s.points[k].hz) * (h - 4);
    ctx.moveTo(k * bw, y);
    ctx.lineTo((k + 1) * bw, y);
  }
  ctx.stroke();
  if (playhead >= 0) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(Math.floor(((playhead % n) + 0.5) * bw), 0, Math.max(2, ctx.lineWidth), h);
  }
}

// ------------------------------------------------------------ channels

function buildChannels() {
  const root = $('#channels');
  for (const c of CHANNELS) {
    const el = document.createElement('section');
    el.className = 'panel channel';
    el.dataset.ch = c;
    el.innerHTML = `
      <div class="panel-head"><h2>Channel ${c}</h2><span class="tag" data-r="status">IDLE</span></div>
      <div class="level-row">
        <div class="level-num" data-r="level">0</div>
        <div class="level-meta">LEVEL / ${MAX_STRENGTH}<br>OUTPUT <b data-r="actual">–</b></div>
        <div class="nudge">
          <button data-nudge="-5">−5</button><button data-nudge="-1">−1</button><button data-nudge="1">+1</button><button data-nudge="5">+5</button>
        </div>
      </div>
      <div class="meter"><div class="fill" data-r="fill"></div><div class="limit" data-r="limitMark"></div></div>
      <input type="range" min="0" max="${MAX_STRENGTH}" step="1" data-r="slider" aria-label="Channel ${c} level">
      <div class="ch-row"><span class="lbl">Limit</span><input type="number" min="0" max="${MAX_STRENGTH}" step="1" data-r="limit" aria-label="Channel ${c} limit"><span class="dim small">the level can never go above this</span></div>
      <div class="ch-row"><span class="lbl">Sensation</span><select data-r="sensation" aria-label="Channel ${c} sensation"></select></div>
      <canvas class="preview" data-r="preview"></canvas>
      <div class="ch-actions"><button class="primary big" data-r="play">Play</button></div>`;
    root.appendChild(el);
    const r = (name) => $(`[data-r="${name}"]`, el);

    el.querySelectorAll('[data-nudge]').forEach((b) => {
      b.onclick = () => send('nudge', { channel: c, delta: Number(b.dataset.nudge) });
    });
    r('slider').oninput = (e) => send('setLevel', { channel: c, value: Number(e.target.value) });
    r('limit').onchange = (e) => send('setLimit', { channel: c, value: Number(e.target.value) });
    r('sensation').onchange = (e) => send('setSensation', { channel: c, id: e.target.value });
    r('play').onclick = () => send(state?.channels[c].playing ? 'stop' : 'play', { channel: c });
  }
}

function fillSelects() {
  for (const c of CHANNELS) {
    const sel = $(`.channel[data-ch="${c}"] [data-r="sensation"]`);
    const current = state?.channels[c].sensationId ?? sel.value;
    sel.textContent = '';
    for (const [label, list] of [['Presets', sensations.filter((s) => s.builtin)], ['Custom', sensations.filter((s) => !s.builtin)]]) {
      if (!list.length) continue;
      const group = document.createElement('optgroup');
      group.label = label;
      for (const s of list) group.appendChild(new Option(s.name, s.id));
      sel.appendChild(group);
    }
    sel.value = current;
  }
}

const setIfIdle = (input, value) => {
  if (document.activeElement !== input && String(input.value) !== String(value)) input.value = value;
};

function renderChannel(c) {
  const el = $(`.channel[data-ch="${c}"]`);
  const r = (name) => $(`[data-r="${name}"]`, el);
  const ch = state.channels[c];
  const connected = state.conn.status === 'connected';

  r('level').textContent = ch.level;
  r('actual').textContent = connected && ch.actual != null ? ch.actual : '–';
  r('fill').style.width = `${((connected ? ch.actual ?? 0 : 0) / MAX_STRENGTH) * 100}%`;
  r('limitMark').style.left = `${(ch.limit / MAX_STRENGTH) * 100}%`;
  const slider = r('slider');
  if (document.activeElement !== slider || Number(slider.value) > ch.limit) slider.value = ch.level;
  setIfIdle(r('limit'), ch.limit);
  if (document.activeElement !== r('sensation')) r('sensation').value = ch.sensationId;

  const status = r('status');
  status.textContent = ch.playing ? 'PLAYING' : 'IDLE';
  status.classList.toggle('live', ch.playing);

  const play = r('play');
  play.textContent = ch.playing ? 'Stop' : 'Play';
  play.className = ch.playing ? 'stop big' : 'primary big';
  play.disabled = !connected && !ch.playing;

  drawSensation(r('preview'), sensationById(ch.sensationId), {
    color: COLORS[c], playhead: ch.playing ? ch.pos : -1, dimmed: !ch.playing,
  });
}

// ------------------------------------------------------------ top bar

const STATUS_TEXT = {
  disconnected: 'Not connected', scanning: 'Scanning…', connecting: 'Connecting…',
  reconnecting: 'Connection lost — reconnecting…', connected: 'Connected',
};

function renderTop() {
  const { conn } = state;
  const led = $('#led');
  led.className = `led ${conn.status === 'connected' ? 'connected' : conn.status === 'disconnected' ? (conn.error ? 'error' : '') : 'busy'}`;
  let text = STATUS_TEXT[conn.status] ?? conn.status;
  if (conn.status !== 'disconnected' && conn.status !== 'scanning' && conn.name) text += ` · ${conn.name}`;
  if (conn.status === 'disconnected' && conn.error) text = conn.error;
  $('#connText').textContent = text;
  $('#battery').textContent = conn.status === 'connected' && conn.battery != null ? `Battery ${conn.battery}%` : '';
  const btn = $('#btnConnect');
  btn.textContent = conn.status === 'disconnected' ? 'Connect' : conn.status === 'scanning' ? 'Scanning…' : 'Disconnect';
  btn.className = conn.status === 'disconnected' ? 'primary' : '';
  btn.disabled = conn.status === 'scanning';
}

$('#btnConnect').onclick = () => {
  if (!state) return;
  if (state.conn.status === 'disconnected') send('scan', { showAll: $('#scanAll').checked });
  else send('disconnect');
};
$('#btnStopAll').onclick = () => send('stopAll');
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  send('stopAll');
  if (!$('#modalSettings').classList.contains('hidden')) $('#modalSettings').classList.add('hidden');
});

// ------------------------------------------------------------ scan dialog

function renderScan() {
  const scanning = state.conn.status === 'scanning';
  $('#modalScan').classList.toggle('hidden', !scanning);
  if (!scanning) return;
  const list = $('#scanList');
  list.textContent = '';
  if (!state.scan.devices.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'Looking for devices…';
    list.appendChild(empty);
    return;
  }
  for (const d of state.scan.devices) {
    const b = document.createElement('button');
    const name = document.createElement('span');
    name.textContent = d.name;
    const id = document.createElement('span');
    id.className = 'dim mono small';
    id.textContent = (state.lastDevice?.id === d.id ? 'LAST USED · ' : '') + d.id;
    b.append(name, id);
    b.onclick = () => send('selectDevice', { id: d.id });
    list.appendChild(b);
  }
}
$('#scanCancel').onclick = () => send('cancelScan');
$('#scanAll').onchange = (e) => {
  if (state?.conn.status === 'scanning') send('scan', { showAll: e.target.checked });
};

// ------------------------------------------------------------ timer

const fmtClock = (sec) => {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const mm = String(m).padStart(2, '0'), ss = String(r).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};

function renderTimer() {
  const t = state.timer, cfg = t.config;
  const connected = state.conn.status === 'connected';
  setIfIdle($('#tDuration'), Math.round(cfg.durationSec / 60 * 100) / 100);
  setIfIdle($('#tStep'), cfg.rampStep);
  setIfIdle($('#tEvery'), cfg.rampEverySec);
  $('#tChA').checked = cfg.channels.A;
  $('#tChB').checked = cfg.channels.B;
  $('#tMode').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.mode === cfg.mode));
  $('#tRampRow').classList.toggle('hidden', cfg.mode !== 'ramp');
  $('#timer').querySelectorAll('.timer-form input, .timer-form button').forEach((el) => { el.disabled = t.running; });

  const status = $('#timerStatus');
  status.textContent = t.running ? 'RUNNING' : 'IDLE';
  status.classList.toggle('live', t.running);

  const timed = cfg.durationSec > 0;
  $('#timerClock').textContent = t.running
    ? fmtClock(timed ? cfg.durationSec - t.elapsedSec : t.elapsedSec)
    : fmtClock(cfg.durationSec);
  let sub = timed ? 'ready' : 'runs until stopped';
  if (t.running) {
    sub = timed ? 'remaining' : 'elapsed';
    if (cfg.mode === 'ramp') {
      const next = cfg.rampEverySec - (t.elapsedSec % cfg.rampEverySec);
      const atLimit = CHANNELS.filter((c) => cfg.channels[c] && state.channels[c].playing)
        .every((c) => state.channels[c].level >= state.channels[c].limit);
      sub += atLimit ? ' · at limit' : ` · +${cfg.rampStep} in ${next}s`;
    }
  }
  $('#timerSub').textContent = sub;
  $('#timerBar').style.width = t.running && timed ? `${Math.min(100, (t.elapsedSec / cfg.durationSec) * 100)}%` : '0';

  const start = $('#tStart');
  start.textContent = t.running ? 'Stop session' : 'Start session';
  start.className = t.running ? 'stop big' : 'primary big';
  start.disabled = !t.running && !connected;
}

const timerCfg = (patch) => send('timerConfig', patch);
$('#tDuration').onchange = (e) => timerCfg({ durationSec: Math.round(Number(e.target.value) * 60) });
$('#tStep').onchange = (e) => timerCfg({ rampStep: Number(e.target.value) });
$('#tEvery').onchange = (e) => timerCfg({ rampEverySec: Number(e.target.value) });
$('#tChA').onchange = (e) => timerCfg({ channels: { A: e.target.checked } });
$('#tChB').onchange = (e) => timerCfg({ channels: { B: e.target.checked } });
$('#tMode').onclick = (e) => { if (e.target.dataset.mode) timerCfg({ mode: e.target.dataset.mode }); };
$('#tStart').onclick = () => send(state?.timer.running ? 'timerStop' : 'timerStart');

// ------------------------------------------------------------ library

function renderLibrary() {
  const root = $('#libraryList');
  root.textContent = '';
  for (const s of sensations) {
    const row = document.createElement('div');
    row.className = 'lib-row';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = s.name;
    name.title = s.name;
    const meta = document.createElement('div');
    meta.className = 'lib-meta';
    const tag = document.createElement('span');
    tag.className = `tag ${s.builtin ? '' : 'custom'}`;
    tag.textContent = s.builtin ? 'PRESET' : 'CUSTOM';
    const len = document.createElement('span');
    len.textContent = `${(s.points.length / 10).toFixed(1)} s`;
    meta.append(tag, len);
    const canvas = document.createElement('canvas');
    const acts = document.createElement('div');
    acts.className = 'acts';
    const btn = (label, fn, cls = 'ghost') => {
      const b = document.createElement('button');
      b.textContent = label;
      b.className = cls;
      b.onclick = fn;
      acts.appendChild(b);
    };
    btn('To A', () => send('setSensation', { channel: 'A', id: s.id }));
    btn('To B', () => send('setSensation', { channel: 'B', id: s.id }));
    if (s.builtin) {
      btn('Customize', () => openEditor({ ...s, id: null, name: `${s.name} copy` }));
    } else {
      btn('Edit', () => openEditor(s));
      btn('Duplicate', () => openEditor({ ...s, id: null, name: `${s.name} copy`.slice(0, 40) }));
      btn('Delete', () => { if (confirm(`Delete "${s.name}"?`)) send('deleteSensation', { id: s.id }); });
    }
    row.append(name, meta, canvas, acts);
    root.appendChild(row);
    drawSensation(canvas, s, { color: '#8b8b93' });
  }
}
$('#btnNew').onclick = () => openEditor({
  id: null, name: 'My sensation', smooth: false,
  points: Array.from({ length: 20 }, () => ({ hz: 50, i: 50 })),
});

// ------------------------------------------------------------ editor

let ed = null;

function openEditor(s) {
  ed = { id: s.id ?? null, name: s.name, smooth: !!s.smooth, points: s.points.map((p) => ({ ...p })) };
  $('#edTitle').textContent = ed.id ? 'Edit sensation' : 'New sensation';
  $('#edName').value = ed.name;
  $('#edLen').value = (ed.points.length / 10).toFixed(1);
  $('#edSmooth').checked = ed.smooth;
  $('#edSave').classList.toggle('hidden', !ed.id);
  $('#edSaveNew').className = ed.id ? '' : 'primary';
  $('#edSaveNew').textContent = ed.id ? 'Save as new' : 'Save';
  $('#edNote').textContent = 'One point is 0.1 s. Intensity is a percentage of the channel level.';
  $('#modalEditor').classList.remove('hidden');
  drawEditor();
  $('#edName').select();
}

function closeEditor() {
  ed = null;
  $('#modalEditor').classList.add('hidden');
}

function drawLane(canvas, values01, color) {
  const ctx = fit(canvas);
  const { width: w, height: h } = canvas;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#1c1c1f';
  for (let g = 1; g < 4; g++) ctx.fillRect(0, Math.round((h * g) / 4), w, 1);
  const n = values01.length, bw = w / n;
  ctx.fillStyle = color;
  for (let k = 0; k < n; k++) {
    const bh = Math.max(1, values01[k] * h);
    const x0 = Math.round(k * bw), x1 = Math.round((k + 1) * bw);
    ctx.fillRect(x0, h - bh, Math.max(1, x1 - x0 - (bw > 4 ? 1 : 0)), bh);
  }
}

function drawEditor() {
  if (!ed) return;
  drawLane($('#edInt'), ed.points.map((p) => p.i / 100), '#e8e8ea');
  drawLane($('#edHz'), ed.points.map((p) => hzToY(p.hz)), '#8b8b93');
}

function attachLane(canvas, apply, describe) {
  let last = null;
  const at = (e) => {
    const r = canvas.getBoundingClientRect();
    const idx = Math.min(ed.points.length - 1, Math.max(0, Math.floor(((e.clientX - r.left) / r.width) * ed.points.length)));
    const v = Math.min(1, Math.max(0, 1 - (e.clientY - r.top) / r.height));
    return { idx, v };
  };
  const paint = (e) => {
    const cur = at(e);
    const from = last ?? cur;
    const steps = Math.abs(cur.idx - from.idx);
    // Fill every point between the previous and the current pointer position.
    for (let k = 0; k <= steps; k++) {
      const t = steps ? k / steps : 1;
      apply(ed.points[Math.round(from.idx + (cur.idx - from.idx) * t)], from.v + (cur.v - from.v) * t);
    }
    last = cur;
    drawEditor();
  };
  canvas.addEventListener('pointerdown', (e) => { if (!ed) return; canvas.setPointerCapture(e.pointerId); last = null; paint(e); });
  canvas.addEventListener('pointermove', (e) => {
    if (!ed) return;
    if (e.buttons & 1 && canvas.hasPointerCapture(e.pointerId)) paint(e);
    const { idx } = at(e);
    $('#edHover').textContent = `${(idx / 10).toFixed(1)} s · ${describe(ed.points[idx])}`;
  });
  canvas.addEventListener('pointerup', () => { last = null; });
  canvas.addEventListener('pointerleave', () => { $('#edHover').textContent = ''; });
}

attachLane($('#edInt'), (p, v) => { p.i = Math.round(v * 100); }, (p) => `${p.i} % · ${p.hz} Hz`);
attachLane($('#edHz'), (p, v) => { p.hz = Math.min(100, Math.max(1, Math.round(10 ** (v * 2)))); }, (p) => `${p.i} % · ${p.hz} Hz`);

$('#edLen').onchange = (e) => {
  const n = Math.min(600, Math.max(1, Math.round(Number(e.target.value) * 10) || 1));
  const pts = ed.points;
  while (pts.length < n) pts.push({ ...pts[pts.length - 1] });
  pts.length = n;
  e.target.value = (n / 10).toFixed(1);
  drawEditor();
};
$('#edShapes').onclick = (e) => {
  const shape = e.target.dataset.shape;
  if (!shape || !ed) return;
  const n = ed.points.length;
  const f = {
    full: () => 100,
    clear: () => 0,
    up: (k) => (n > 1 ? (100 * k) / (n - 1) : 100),
    down: (k) => (n > 1 ? 100 - (100 * k) / (n - 1) : 100),
    sine: (k) => 50 - 50 * Math.cos((2 * Math.PI * k) / n),
    pulse: (k) => (k < n / 2 ? 100 : 0),
  }[shape];
  ed.points.forEach((p, k) => { p.i = Math.round(f(k)); });
  drawEditor();
};
$('#edHzApply').onclick = () => {
  const hz = Math.min(100, Math.max(1, Math.round(Number($('#edHzAll').value) || 50)));
  ed.points.forEach((p) => { p.hz = hz; });
  drawEditor();
};

async function saveEditor(asNew) {
  const sensation = {
    id: asNew ? null : ed.id,
    name: $('#edName').value,
    smooth: $('#edSmooth').checked,
    points: ed.points,
  };
  try {
    await send('saveSensation', { sensation });
    toast(`Saved "${sensation.name.trim()}"`);
    closeEditor();
  } catch { /* toast already shown */ }
}
$('#edSave').onclick = () => saveEditor(false);
$('#edSaveNew').onclick = () => saveEditor(true);
$('#edCancel').onclick = closeEditor;

// ------------------------------------------------------------ settings

$('#btnSettings').onclick = () => {
  if (!state) return;
  const s = state.settings;
  $('#sSoft').checked = s.softStart;
  $('#sAuto').checked = s.autoConnect;
  $('#sFreqBal').value = s.freqBalance;
  $('#sIntBal').value = s.intBalance;
  $('#sAddr').textContent = `Local control address: http://${location.host}/ — this computer only.`;
  $('#modalSettings').classList.remove('hidden');
};
$('#sClose').onclick = () => $('#modalSettings').classList.add('hidden');
$('#sSoft').onchange = (e) => send('setSettings', { softStart: e.target.checked });
$('#sAuto').onchange = (e) => send('setSettings', { autoConnect: e.target.checked });
$('#sFreqBal').onchange = (e) => send('setSettings', { freqBalance: Number(e.target.value) });
$('#sIntBal').onchange = (e) => send('setSettings', { intBalance: Number(e.target.value) });

// ------------------------------------------------------------ main

function render() {
  if (!state) return;
  renderTop();
  renderScan();
  for (const c of CHANNELS) renderChannel(c);
  renderTimer();
}

window.addEventListener('resize', () => { render(); renderLibrary(); drawEditor(); });

buildChannels();
connect();
