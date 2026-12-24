'use strict';
// OpenDGLE UI. Plain DOM, no framework. Everything it knows comes from the
// backend over one WebSocket, so it runs the same in Electron or a browser.

const $ = (sel, root = document) => root.querySelector(sel);
const CHANNELS = ['A', 'B'];
const COLORS = { A: '#f5a400', B: '#19b5fe' };
const MAX_STRENGTH = 200;

let state = null;
let sensations = [];
let timelines = [];
let pawprints = [];
let rules = [];
let ws = null;
let nextId = 1;
const waiting = new Map();

// ------------------------------------------------------------ connection

function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'state') { state = msg.state; render(); }
    else if (msg.type === 'sensations') { sensations = msg.sensations; renderLibrary(); renderTimelines(); renderPawprints(); fillSelects(); if (state) render(); }
    else if (msg.type === 'timelines') { timelines = msg.timelines; renderTimelines(); renderPawprints(); fillSelects(); if (state) render(); }
    else if (msg.type === 'pawprints') { pawprints = msg.pawprints; rules = msg.rules; renderPawprints(); }
    else if (msg.type === 'access') onAccess(msg);
    else if (msg.type === 'audio') onAudio(msg.audio);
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
    setTimeout(reconnect, 1000);
  };
}

async function reconnect() {
  // From another device the login may have ended, which only a normal request can tell.
  if (location.protocol === 'https:') {
    const res = await fetch('/session').catch(() => null);
    if (res?.status === 401) { location.reload(); return; }
  }
  connect();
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

const timelineById = (id) => timelines.find((t) => t.id === id);
const tlTotal = (tl) => tl.steps.reduce((sum, s) => sum + s.durationSec, 0);
const fmtSec = (sec) => `${Math.round(sec * 10) / 10} s`;

/** A whole timeline: each step's sensation repeated for the step's time, with a divider between steps. */
function drawTimeline(canvas, tl, { color = '#e8e8ea', playheadSec = -1, dimmed = false } = {}) {
  const ctx = fit(canvas);
  const { width: w, height: h } = canvas;
  ctx.clearRect(0, 0, w, h);
  if (!tl || !tl.steps.length) return;
  const total = tlTotal(tl);
  const dpr = window.devicePixelRatio || 1;
  const col = Math.max(1, Math.round(2 * dpr));
  let start = 0;
  tl.steps.forEach((step, k) => {
    const s = sensationById(step.sensationId);
    const x0 = Math.round((start / total) * w), x1 = Math.round(((start + step.durationSec) / total) * w);
    if (s) {
      ctx.globalAlpha = dimmed ? 0.45 : 1;
      ctx.fillStyle = color;
      for (let x = x0; x < x1; x += col) {
        const p = s.points[Math.floor(((x - x0) / w) * total * 10) % s.points.length];
        const bh = (p.i / 100) * (h - 2);
        ctx.fillRect(x, h - bh, Math.min(col, x1 - x), bh);
      }
      ctx.globalAlpha = 1;
    }
    if (k > 0) {
      ctx.fillStyle = '#5a5a62';
      ctx.fillRect(x0, 0, Math.max(1, Math.round(dpr)), h);
    }
    start += step.durationSec;
  });
  if (playheadSec >= 0) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(Math.min(w - 2, Math.floor((playheadSec / total) * w)), 0, Math.max(2, dpr), h);
  }
}

// ------------------------------------------------------------ channels

const POOL_LABEL = { sensations: 'Sensations', timelines: 'Timelines', both: 'Both' };
const BAND_LABEL = { all: 'Everything', lows: 'Lows', highs: 'Highs' };
const sourceValue = (ch) => (ch.mode === 'random' || ch.mode === 'audio' ? ch.mode : ch.mode === 'timeline' ? `timeline:${ch.timelineId}` : `sensation:${ch.sensationId}`);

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
        <div class="level-meta">LEVEL / <span data-r="limitText" title="This channel's limit. Change it in Settings.">${MAX_STRENGTH}</span><br>OUTPUT <b data-r="actual">–</b> <span data-r="boost" title="Temporarily raised by a Pawprint, never above the limit"></span></div>
        <div class="nudge">
          <button data-nudge="-5">−5</button><button data-nudge="-1">−1</button><button data-nudge="1">+1</button><button data-nudge="5">+5</button>
        </div>
      </div>
      <div class="meter"><div class="fill" data-r="fill"></div></div>
      <input type="range" min="0" max="${MAX_STRENGTH}" step="1" data-r="slider" aria-label="Channel ${c} level">
      <div class="ch-row"><span class="lbl">Play</span><select data-r="source" aria-label="Channel ${c}: what to play"></select></div>
      <div class="ch-row" data-r="randomRow">
        <span class="lbl">Pick from</span>
        <span class="seg" data-r="pool">${Object.entries(POOL_LABEL).map(([k, v]) => `<button data-pool="${k}">${v}</button>`).join('')}</span>
        <span class="inline small" title="How long a randomly picked sensation plays. A randomly picked timeline plays through once.">
          <input type="number" min="1" max="600" step="1" data-r="rMin" aria-label="Channel ${c} random minimum seconds"> to
          <input type="number" min="1" max="600" step="1" data-r="rMax" aria-label="Channel ${c} random maximum seconds"> s each
        </span>
      </div>
      <div class="ch-row" data-r="bandRow">
        <span class="lbl">Listen to</span>
        <span class="seg" data-r="band">${Object.entries(BAND_LABEL).map(([k, v]) => `<button data-band="${k}">${v}</button>`).join('')}</span>
      </div>
      <canvas class="preview" data-r="preview"></canvas>
      <div class="now dim small" data-r="now"></div>
      <div class="ch-actions"><button class="primary big" data-r="play">Play</button></div>`;
    root.appendChild(el);
    const r = (name) => $(`[data-r="${name}"]`, el);

    el.querySelectorAll('[data-nudge]').forEach((b) => {
      b.onclick = () => send('nudge', { channel: c, delta: Number(b.dataset.nudge) });
    });
    r('slider').oninput = (e) => send('setLevel', { channel: c, value: Number(e.target.value) });
    r('source').onchange = (e) => {
      const v = e.target.value, cut = v.indexOf(':');
      send('setSource', cut < 0 ? { channel: c, type: v } : { channel: c, type: v.slice(0, cut), id: v.slice(cut + 1) });
    };
    r('pool').onclick = (e) => { if (e.target.dataset.pool) send('setRandom', { channel: c, pool: e.target.dataset.pool }); };
    r('band').onclick = (e) => { if (e.target.dataset.band) send('setAudio', { channel: c, band: e.target.dataset.band }); };
    r('rMin').onchange = (e) => send('setRandom', { channel: c, minSec: Number(e.target.value), maxSec: Math.max(Number(e.target.value), Number(r('rMax').value)) });
    r('rMax').onchange = (e) => send('setRandom', { channel: c, maxSec: Number(e.target.value), minSec: Math.min(Number(e.target.value), Number(r('rMin').value)) });
    r('play').onclick = () => send(state?.channels[c].playing ? 'stop' : 'play', { channel: c });
  }
}

function fillSelects() {
  for (const c of CHANNELS) {
    const sel = $(`.channel[data-ch="${c}"] [data-r="source"]`);
    const current = state ? sourceValue(state.channels[c]) : sel.value;
    sel.textContent = '';
    sel.appendChild(new Option('Random', 'random'));
    sel.appendChild(new Option('Live audio', 'audio'));
    appendGroup(sel, 'Timelines', timelines, 'timeline:');
    appendSensationGroups(sel, 'sensation:');
    sel.value = current;
  }
}

function appendGroup(sel, label, list, prefix = '') {
  if (!list.length) return;
  const group = document.createElement('optgroup');
  group.label = label;
  for (const item of list) group.appendChild(new Option(item.name, prefix + item.id));
  sel.appendChild(group);
}

function appendSensationGroups(sel, prefix = '') {
  appendGroup(sel, 'Preset sensations', sensations.filter((s) => s.builtin), prefix);
  appendGroup(sel, 'Custom sensations', sensations.filter((s) => !s.builtin), prefix);
}

/** Draw what the channel is playing (or would play) and describe it in one line. */
function renderNow(c, ch, r) {
  if (ch.mode === 'audio') { renderLive(c, ch, r); return; }
  const now = ch.now;
  const opts = { color: COLORS[c], dimmed: !ch.playing };
  const tl = timelineById(now ? now.timelineId : ch.mode === 'timeline' ? ch.timelineId : null);
  const random = ch.mode === 'random';
  let text = '';
  if (tl) {
    let playheadSec = -1;
    if (now && tl.steps[now.step]) {
      const step = tl.steps[now.step];
      playheadSec = tl.steps.slice(0, now.step).reduce((sum, s) => sum + s.durationSec, 0) + now.elapsed / 10;
      const left = Math.max(0, step.durationSec - now.elapsed / 10);
      text = `${random ? 'Random · ' : ''}${tl.name} · step ${now.step + 1}/${tl.steps.length} · ${sensationById(step.sensationId)?.name ?? '?'} · ${Math.ceil(left)} s left`;
    } else {
      text = `${tl.steps.length} step${tl.steps.length === 1 ? '' : 's'} · ${fmtSec(tlTotal(tl))}, then it repeats`;
    }
    drawTimeline(r('preview'), tl, { ...opts, playheadSec });
  } else if (now || !random) {
    const s = sensationById(now ? now.sensationId : ch.sensationId);
    drawSensation(r('preview'), s, { ...opts, playhead: now ? now.pos : -1 });
    if (s) text = random ? `Random · ${s.name}` : `${s.name} · ${fmtSec(s.points.length / 10)} loop`;
  } else {
    drawSensation(r('preview'), null);
    const each = `${ch.random.minSec}–${ch.random.maxSec} s each`;
    text = { sensations: `Random sensations, ${each}`, timelines: 'Random timelines, each played once', both: `Random sensations (${each}) and timelines` }[ch.random.pool];
    if (ch.random.pool !== 'sensations' && !timelines.length) text = `No timelines saved yet — random sensations, ${each}`;
  }
  r('now').textContent = text;
}

// ------------------------------------------------------------ live audio

const LIVE_POINTS = 200; // 5 s on screen, one point per 25 ms
const live = { spectrum: [], points: { A: [], B: [] }, queued: false };

function onAudio({ spectrum, points }) {
  live.spectrum = spectrum;
  for (const c of CHANNELS) {
    if (!points[c]) { live.points[c] = []; continue; }
    live.points[c].push(points[c]);
    if (live.points[c].length > LIVE_POINTS) live.points[c].shift();
  }
  if (live.queued) return;
  live.queued = true;
  requestAnimationFrame(() => {
    live.queued = false;
    if (!state) return;
    drawSpectrum();
    for (const c of CHANNELS) {
      const el = $(`.channel[data-ch="${c}"]`);
      if (state.channels[c].mode === 'audio') renderLive(c, state.channels[c], (name) => $(`[data-r="${name}"]`, el));
    }
  });
}

/** The last few seconds of what this channel hears, newest on the right. */
function renderLive(c, ch, r) {
  const points = live.points[c];
  const last = points[points.length - 1];
  const pad = Array.from({ length: LIVE_POINTS - points.length }, () => ({ i: 0, hz: 1 }));
  drawSensation(r('preview'), last ? { points: [...pad, ...points] } : null, { color: COLORS[c], dimmed: !ch.playing });
  const { status, error } = state.audio;
  r('now').textContent = status === 'error' ? error
    : last ? `Live audio · ${BAND_LABEL[ch.band]} · ${last.i} % · ${last.hz} Hz` : 'Live audio · starting…';
}

function drawSpectrum() {
  const canvas = $('#auSpectrum');
  const ctx = fit(canvas);
  const { width: w, height: h } = canvas;
  ctx.clearRect(0, 0, w, h);
  const n = live.spectrum.length, bw = w / n;
  ctx.fillStyle = '#e8e8ea';
  live.spectrum.forEach((v, k) => {
    const x0 = Math.round(k * bw), x1 = Math.round((k + 1) * bw);
    const bh = (v / 100) * h;
    ctx.fillRect(x0, h - bh, Math.max(1, x1 - x0 - 1), bh);
  });
  // Where lows end and highs begin (500 Hz), on the same log scale as the bars (20 Hz to 16 kHz).
  ctx.fillStyle = '#5a5a62';
  ctx.fillRect(Math.round((Math.log(500 / 20) / Math.log(16000 / 20)) * w), 0, 1, h);
}

function renderAudio() {
  const { status, error, sensitivity, available } = state.audio;
  if (status !== 'listening') { live.spectrum = []; live.points = { A: [], B: [] }; }
  const tag = $('#auStatus');
  tag.textContent = { off: 'OFF', starting: 'STARTING', listening: 'LISTENING', error: 'ERROR' }[status];
  tag.classList.toggle('live', status === 'listening');
  setIfIdle($('#auSens'), sensitivity);
  $('#auSensText').textContent = `${sensitivity > 0 ? '+' : ''}${sensitivity} dB`;
  for (const c of CHANNELS) $(`#auTo${c}`).disabled = !available;
  $('#auHint').textContent = error ? `${error}. Trying again…`
    : 'Plays the sound coming out of this computer: louder is stronger, higher-pitched is faster. It is used live and never recorded.';
  drawSpectrum();
}
$('#auSens').oninput = (e) => send('setAudio', { sensitivity: Number(e.target.value) });
for (const c of CHANNELS) $(`#auTo${c}`).onclick = () => send('setSource', { channel: c, type: 'audio' });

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
  r('boost').textContent = ch.playing && ch.boost ? `BOOST +${ch.boost}` : '';
  // The meter and slider span 0 to the channel's limit, which may itself be 0.
  const actual = connected ? ch.actual ?? 0 : 0;
  r('fill').style.width = `${ch.limit ? Math.min(1, actual / ch.limit) * 100 : 0}%`;
  const slider = r('slider');
  // Check before changing max: the browser clamps the value to the new max.
  const syncSlider = document.activeElement !== slider || Number(slider.value) > ch.limit;
  slider.max = ch.limit;
  if (syncSlider) slider.value = ch.level;
  r('limitText').textContent = ch.limit;
  setIfIdle($(`#sLimit${c}`), ch.limit);
  $(`#sLimit${c}`).max = me?.admin ? MAX_STRENGTH : ch.limit;
  if (document.activeElement !== r('source')) r('source').value = sourceValue(ch);
  r('randomRow').classList.toggle('hidden', ch.mode !== 'random');
  r('bandRow').classList.toggle('hidden', ch.mode !== 'audio');
  r('band').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.band === ch.band));
  r('pool').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.pool === ch.random.pool));
  setIfIdle(r('rMin'), ch.random.minSec);
  setIfIdle(r('rMax'), ch.random.maxSec);

  const status = r('status');
  status.textContent = ch.playing ? 'PLAYING' : 'IDLE';
  status.classList.toggle('live', ch.playing);

  const play = r('play');
  play.textContent = ch.playing ? 'Stop' : 'Play';
  play.className = ch.playing ? 'stop big' : 'primary big';
  play.disabled = !connected && !ch.playing;

  renderNow(c, ch, r);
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
  renderBattery($('#battery'), conn.status === 'connected' ? conn.battery : null);
  // Esc sends the stop even while the button is gray.
  $('#btnStopAll').disabled = !state.timer.running
    && CHANNELS.every((c) => !state.channels[c].playing && !(conn.status === 'connected' && state.channels[c].actual > 0));
  const btn = $('#btnConnect');
  btn.textContent = conn.status === 'disconnected' ? 'Connect' : conn.status === 'scanning' ? 'Scanning…' : 'Disconnect';
  btn.className = conn.status === 'disconnected' ? 'primary' : '';
  btn.disabled = conn.status === 'scanning';
}

/** Four bars, one for each quarter of charge that is at least partly left. */
function renderBattery(el, percent) {
  el.classList.toggle('hidden', percent == null);
  if (percent == null) return;
  const bars = Math.min(4, Math.max(1, Math.ceil(percent / 25)));
  el.dataset.bars = bars;
  el.title = `Battery ${percent}%`;
  el.setAttribute('aria-label', el.title);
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

// Clicking outside a dialog does the same as its Cancel or Close button. The press has to start
// outside too, so that dragging out of a text field or a drawing lane does not close it.
document.querySelectorAll('.modal').forEach((modal) => {
  let pressedOutside = false;
  modal.addEventListener('pointerdown', (e) => { pressedOutside = e.target === modal; });
  modal.addEventListener('click', (e) => {
    if (pressedOutside && e.target === modal) $('[data-close]', modal).click();
  });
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

/** How often a channel's section starts over, for the section duration auto-ramp. */
function sectionText(c) {
  const ch = state.channels[c];
  if (ch.mode === 'random') return `${c}: each random pick`;
  if (ch.mode === 'audio') return `${c}: no ramp, live audio has no sections`;
  const tl = ch.mode === 'timeline' ? timelineById(ch.timelineId) : null;
  const s = sensationById(ch.sensationId);
  const sec = ch.mode === 'timeline' ? tl && tlTotal(tl) : s && s.points.length / 10;
  return sec ? `${c}: ${fmtSec(sec)}` : '';
}

function renderTimer() {
  const t = state.timer, cfg = t.config;
  const connected = state.conn.status === 'connected';
  setIfIdle($('#tDuration'), Math.round(cfg.durationSec / 60 * 100) / 100);
  setIfIdle($('#tStep'), cfg.rampStep);
  setIfIdle($('#tEvery'), cfg.rampEverySec);
  const bySection = cfg.rampBy === 'section';
  $('#tRampBy').value = cfg.rampBy;
  $('#tEveryWrap').classList.toggle('hidden', bySection);
  const sections = bySection ? CHANNELS.filter((c) => cfg.channels[c]).map(sectionText).filter(Boolean) : [];
  $('#tRampHint').textContent = [...sections, "up to each channel's limit"].join(' · ');
  $('#tChA').checked = cfg.channels.A;
  $('#tChB').checked = cfg.channels.B;
  $('#tMode').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.mode === cfg.mode));
  $('#tRampRow').classList.toggle('hidden', cfg.mode !== 'ramp');
  $('#timer').querySelectorAll('.timer-form input, .timer-form select, .timer-form button').forEach((el) => { el.disabled = t.running; });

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
      sub += atLimit ? ' · at limit' : ` · +${cfg.rampStep} ${bySection ? 'each section' : `in ${next}s`}`;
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
$('#tRampBy').onchange = (e) => timerCfg({ rampBy: e.target.value });
$('#tChA').onchange = (e) => timerCfg({ channels: { A: e.target.checked } });
$('#tChB').onchange = (e) => timerCfg({ channels: { B: e.target.checked } });
$('#tMode').onclick = (e) => { if (e.target.dataset.mode) timerCfg({ mode: e.target.dataset.mode }); };
$('#tStart').onclick = () => send(state?.timer.running ? 'timerStop' : 'timerStart');

// ------------------------------------------------------------ library

const svgIcon = (body) => `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true">${body}</svg>`;
const ICONS = {
  copy: svgIcon('<path d="M5.5 5.5h8v8h-8z"/><path d="M3.5 10.5h-1v-8h8v1"/>'),
  edit: svgIcon('<path d="M2.5 13.5l.7-3.2 7.8-7.8 2.5 2.5-7.8 7.8z"/><path d="M9.2 4.3l2.5 2.5"/>'),
  delete: svgIcon('<path d="M2.5 4.5h11M6 4.5v-2h4v2M4 4.5l.5 9h7l.5-9M6.7 7v4M9.3 7v4"/>'),
};

/** A sensation or timeline row: name over details, preview canvas, buttons added with btn(). */
function libraryRow(name, details) {
  const div = (className, text = '') => {
    const d = document.createElement('div');
    d.className = className;
    d.textContent = text;
    return d;
  };
  const row = div('lib-row');
  const title = div('lib-title');
  const nameEl = div('name', name);
  nameEl.title = name;
  title.append(nameEl, div('lib-meta', details));
  const canvas = document.createElement('canvas');
  const acts = div('acts');
  row.append(title, canvas, acts);
  const btn = (label, fn, icon) => {
    const b = document.createElement('button');
    b.className = 'ghost';
    if (icon) {
      b.classList.add('icon');
      b.innerHTML = icon;
      b.title = label;
      b.setAttribute('aria-label', `${label} ${name}`);
    } else {
      b.textContent = label;
    }
    b.onclick = fn;
    acts.appendChild(b);
  };
  return { row, canvas, btn };
}

function renderLibrary() {
  const custom = sensations.filter((s) => !s.builtin);
  renderSensationList($('#customList'), custom);
  renderSensationList($('#presetList'), sensations.filter((s) => s.builtin));
  if (!custom.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-note';
    empty.textContent = 'No custom sensations yet. Create a new one, or copy a preset to start from it.';
    $('#customList').appendChild(empty);
  }
}

function renderSensationList(root, list) {
  root.textContent = '';
  for (const s of list) {
    const { row, canvas, btn } = libraryRow(s.name, `${(s.points.length / 10).toFixed(1)} s`);
    btn('To A', () => send('setSource', { channel: 'A', type: 'sensation', id: s.id }));
    btn('To B', () => send('setSource', { channel: 'B', type: 'sensation', id: s.id }));
    btn('Copy', () => openEditor({ ...s, id: null, name: `${s.name} copy`.slice(0, 40) }), ICONS.copy);
    if (!s.builtin) {
      btn('Edit', () => openEditor(s), ICONS.edit);
      btn('Delete', () => {
        const used = timelines.filter((t) => t.steps.some((st) => st.sensationId === s.id)).length;
        const note = used ? `\n\nIt is used in ${used} timeline${used === 1 ? '' : 's'}; those steps will be removed too.` : '';
        if (confirm(`Delete "${s.name}"?${note}`)) send('deleteSensation', { id: s.id });
      }, ICONS.delete);
    }
    root.appendChild(row);
    drawSensation(canvas, s, { color: '#8b8b93' });
  }
}
$('#btnNew').onclick = () => openEditor({
  id: null, name: 'My sensation', smooth: false,
  points: Array.from({ length: 20 }, () => ({ hz: 50, i: 50 })),
});

// ------------------------------------------------------------ timelines

function renderTimelines() {
  const root = $('#timelineList');
  root.textContent = '';
  if (!timelines.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-note';
    empty.textContent = 'No timelines yet. A timeline plays several sensations one after another — presets, your own, or the same one more than once.';
    root.appendChild(empty);
    return;
  }
  for (const t of timelines) {
    const { row, canvas, btn } = libraryRow(t.name, `${t.steps.length} step${t.steps.length === 1 ? '' : 's'} · ${fmtSec(tlTotal(t))}`);
    btn('To A', () => send('setSource', { channel: 'A', type: 'timeline', id: t.id }));
    btn('To B', () => send('setSource', { channel: 'B', type: 'timeline', id: t.id }));
    btn('Copy', () => openTimeline({ ...t, id: null, name: `${t.name} copy`.slice(0, 40) }), ICONS.copy);
    btn('Edit', () => openTimeline(t), ICONS.edit);
    btn('Delete', () => { if (confirm(`Delete timeline "${t.name}"?`)) send('deleteTimeline', { id: t.id }); }, ICONS.delete);
    root.appendChild(row);
    drawTimeline(canvas, t, { color: '#8b8b93' });
  }
}
$('#btnNewTl').onclick = () => openTimeline({
  id: null, name: 'My timeline', steps: [{ sensationId: sensations[0]?.id, durationSec: 10 }],
});

let tled = null;

function openTimeline(t) {
  tled = { id: t.id ?? null, name: t.name, steps: t.steps.map((s) => ({ ...s })) };
  $('#tlTitle').textContent = tled.id ? 'Edit timeline' : 'New timeline';
  $('#tlName').value = tled.name;
  $('#tlSave').classList.toggle('hidden', !tled.id);
  $('#tlSaveNew').className = tled.id ? '' : 'primary';
  $('#tlSaveNew').textContent = tled.id ? 'Save as new' : 'Save';
  $('#modalTimeline').classList.remove('hidden');
  renderTlSteps();
  $('#tlName').select();
}

function closeTimeline() {
  tled = null;
  $('#modalTimeline').classList.add('hidden');
}

function drawTlEditor() {
  if (!tled) return;
  drawTimeline($('#tlPreview'), tled);
  $('#tlTotal').textContent = `${tled.steps.length} step${tled.steps.length === 1 ? '' : 's'} · ${fmtSec(tlTotal(tled))}`;
}

function renderTlSteps() {
  const root = $('#tlSteps');
  root.textContent = '';
  tled.steps.forEach((step, k) => {
    const row = document.createElement('div');
    row.className = 'tl-step';
    const num = document.createElement('span');
    num.className = 'num';
    num.textContent = k + 1;
    const sel = document.createElement('select');
    sel.setAttribute('aria-label', `Step ${k + 1} sensation`);
    appendSensationGroups(sel);
    sel.value = step.sensationId;
    sel.onchange = () => { step.sensationId = sel.value; drawTlEditor(); };
    const dur = document.createElement('span');
    dur.className = 'inline';
    const input = document.createElement('input');
    input.type = 'number';
    input.min = '0.1';
    input.max = '600';
    input.step = '0.5';
    input.value = step.durationSec;
    input.setAttribute('aria-label', `Step ${k + 1} seconds`);
    input.onchange = () => {
      step.durationSec = Math.min(600, Math.max(0.1, Math.round(Number(input.value) * 10) / 10 || 0.1));
      input.value = step.durationSec;
      drawTlEditor();
    };
    dur.append('for ', input, ' s');
    const acts = document.createElement('div');
    acts.className = 'acts';
    const btn = (label, title, fn, disabled = false) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.title = title;
      b.className = 'ghost';
      b.disabled = disabled;
      b.onclick = () => { fn(); renderTlSteps(); };
      acts.appendChild(b);
    };
    const swap = (a, b) => { [tled.steps[a], tled.steps[b]] = [tled.steps[b], tled.steps[a]]; };
    btn('↑', 'Move up', () => swap(k, k - 1), k === 0);
    btn('↓', 'Move down', () => swap(k, k + 1), k === tled.steps.length - 1);
    btn('Duplicate', 'Add a copy of this step below', () => tled.steps.splice(k + 1, 0, { ...step }), tled.steps.length >= 100);
    btn('Remove', 'Remove this step', () => tled.steps.splice(k, 1), tled.steps.length === 1);
    row.append(num, sel, dur, acts);
    root.appendChild(row);
  });
  $('#tlAdd').disabled = tled.steps.length >= 100;
  drawTlEditor();
}

$('#tlAdd').onclick = () => {
  const last = tled.steps[tled.steps.length - 1];
  tled.steps.push({ sensationId: last?.sensationId ?? sensations[0]?.id, durationSec: last?.durationSec ?? 10 });
  renderTlSteps();
  $('#tlSteps').scrollTop = $('#tlSteps').scrollHeight;
};

async function saveTimeline(asNew) {
  const timeline = { id: asNew ? null : tled.id, name: $('#tlName').value, steps: tled.steps };
  try {
    await send('saveTimeline', { timeline });
    toast(`Saved "${timeline.name.trim()}"`);
    closeTimeline();
  } catch { /* toast already shown */ }
}
$('#tlSave').onclick = () => saveTimeline(false);
$('#tlSaveNew').onclick = () => saveTimeline(true);
$('#tlCancel').onclick = closeTimeline;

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
  $('#sPawOff').checked = s.pawprintsDisabled;
  $('#sFreqBal').value = s.freqBalance;
  $('#sIntBal').value = s.intBalance;
  if (me?.admin) send('getNetwork').then(renderNetwork); // the addresses may have changed
  $('#modalSettings').classList.remove('hidden');
};
$('#sClose').onclick = () => $('#modalSettings').classList.add('hidden');
$('#sSoft').onchange = (e) => send('setSettings', { softStart: e.target.checked });
$('#sAuto').onchange = (e) => send('setSettings', { autoConnect: e.target.checked });
$('#sPawOff').onchange = (e) => send('setSettings', { pawprintsDisabled: e.target.checked });
$('#sFreqBal').onchange = (e) => send('setSettings', { freqBalance: Number(e.target.value) });
$('#sIntBal').onchange = (e) => send('setSettings', { intBalance: Number(e.target.value) });
for (const c of CHANNELS) {
  $(`#sLimit${c}`).onchange = (e) => send('setLimit', { channel: c, value: Number(e.target.value) })
    .catch(() => { if (state) e.target.value = state.channels[c].limit; });
}

// ------------------------------------------------------------ main

function render() {
  if (!state) return;
  renderTop();
  renderScan();
  renderAudio();
  for (const c of CHANNELS) renderChannel(c);
  renderTimer();
  renderPawLive();
  renderFolds();
}

// ------------------------------------------------------------ folding sections

function renderFolds() {
  let opened = false;
  document.querySelectorAll('main > .panel').forEach((panel) => {
    const folded = state.collapsed.includes(panel.id);
    if (panel.classList.contains('folded') === folded) return;
    panel.classList.toggle('folded', folded);
    $('.fold', panel).setAttribute('aria-expanded', String(!folded));
    if (!folded) opened = true;
  });
  // Canvases have no size while folded away, so draw them now.
  if (opened) { renderLibrary(); renderTimelines(); drawSpectrum(); }
}
document.querySelectorAll('main > .panel .fold').forEach((b) => {
  const section = b.closest('.panel').id;
  b.onclick = () => { if (state) send('setCollapsed', { section, collapsed: !state.collapsed.includes(section) }); };
});

window.addEventListener('resize', () => { render(); renderLibrary(); renderTimelines(); drawEditor(); drawTlEditor(); });

buildChannels();
window.addEventListener('DOMContentLoaded', connect); // once the other scripts are loaded too
