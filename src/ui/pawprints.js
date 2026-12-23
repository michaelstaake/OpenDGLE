'use strict';
// The Pawprints and Rules sections and their dialogs. Shares the page's globals with app.js.

const PAW_COLORS = [['Yellow', '#f2cf3b'], ['Red', '#e5484d'], ['Purple', '#a45cf0'], ['Blue', '#3b78f5'], ['Cyan', '#2fd3dd'], ['Green', '#3ecf6e']];
const PAW_TRIGGERS = {
  press: 'Pressed', double: 'Pressed twice', hold: 'Held down', release: 'Let go',
  move: { move: 'Movement starts', tilt: 'Position left', off: 'Motion starts' },
  still: { move: 'Movement ends', tilt: 'Position regained', off: 'Motion ends' },
};
const PAW_ACTIONS = {
  play: 'Play', stop: 'Stop', toggle: 'Play or stop', level: 'Change level', boost: 'Boost level',
  source: 'Switch to', next: 'Skip ahead', session: 'Start or stop session', stopAll: 'Stop everything',
};
const PAW_CHANNELS = { A: 'A', B: 'B', both: 'A and B' };
const isMotion = (trigger) => trigger === 'move' || trigger === 'still';
const triggerLabel = (trigger, motion) => (isMotion(trigger) ? PAW_TRIGGERS[trigger][motion] : PAW_TRIGGERS[trigger]);
const endLabel = (trigger, motion) => (isMotion(trigger) ? (motion === 'tilt' ? 'until position regained' : 'until movement ends') : 'until let go');
const signed = (n) => `${n > 0 ? '+' : '−'}${Math.abs(n)}`;

function make(tag, className = '', text = '') {
  const el = document.createElement(tag);
  if (className) el.className = className;
  el.textContent = text;
  return el;
}

function swatch(color) {
  const el = make('span', 'swatch');
  el.style.setProperty('--sw', PAW_COLORS[color - 1][1]);
  return el;
}

function describeRule(r, motion) {
  const on = r.channel ? ` ${PAW_CHANNELS[r.channel]}` : '';
  const until = r.until === 'time' ? ` for ${r.seconds} s` : r.until === 'end' ? ` ${endLabel(r.trigger, motion)}` : '';
  let what = PAW_ACTIONS[r.action];
  if (r.action === 'play' || r.action === 'stop' || r.action === 'next') what += on + until;
  else if (r.action === 'toggle') what = `Play or stop${on}`;
  else if (r.action === 'level') what = `Level${on} ${signed(r.amount)}`;
  else if (r.action === 'boost') what = `Boost${on} by ${r.amount}${until}`;
  else if (r.action === 'source') {
    const { type, id } = r.source;
    const name = type === 'random' ? 'Random' : type === 'audio' ? 'Live audio' : (type === 'timeline' ? timelineById(id) : sensationById(id))?.name ?? '?';
    what = `Switch${on} to ${name}`;
  }
  return `${triggerLabel(r.trigger, motion)} → ${what}${r.chance < 100 ? ` (${r.chance}% chance)` : ''}`;
}

// ------------------------------------------------------------ list

const PAW_STATUS = { disconnected: 'Not connected', searching: 'Looking for it…', connecting: 'Connecting…', connected: 'Connected' };
const firedSeen = new Map(); // Pawprint id -> firedCount already shown

function renderPawprints() {
  const root = $('#pawList');
  root.textContent = '';
  if (!pawprints.length) {
    root.appendChild(make('div', 'empty-note', 'No Pawprints paired yet. Pair one, then add rules for what happens when it is pressed or moved.'));
  }
  for (const p of pawprints) {
    const row = make('div', 'paw');
    row.dataset.id = p.id;
    const left = make('div');
    const name = make('div', 'name');
    name.append(swatch(p.color), make('span', '', p.name));
    const sense = make('div', 'sense');
    const tag = (r, text) => { const t = make('span', 'tag live', text); t.dataset.r = r; sense.appendChild(t); };
    tag('pressed', 'PRESSED');
    tag('moving', p.motion === 'tilt' ? 'OUT OF POSITION' : 'MOVING');
    const status = make('div', 'lib-meta');
    status.dataset.r = 'status';
    left.append(name, status);

    const note = make('div', 'dim small', p.motion === 'tilt' && !p.range ? 'Its position has not been set yet. Edit it to do that.' : '');

    const acts = make('div', 'acts');
    const btn = (r, label, fn, icon) => {
      const b = make('button', icon ? 'ghost icon' : 'ghost', label);
      b.dataset.r = r;
      if (icon) { b.innerHTML = icon; b.title = label; b.setAttribute('aria-label', `${label} ${p.name}`); }
      b.onclick = fn;
      acts.appendChild(b);
    };
    btn('connect', 'Connect', () => send('pawConnect', { id: p.id, on: !state?.pawprints.live[p.id]?.wanted }));
    btn('flash', 'Flash', () => send('pawFlash', { id: p.id }));
    btn('edit', 'Edit', () => openPaw(p), ICONS.edit);
    btn('forget', 'Forget', () => { if (confirm(`Forget "${p.name}"? Its rules are deleted too.`)) send('pawForget', { id: p.id }); }, ICONS.delete);
    const mid = make('div');
    mid.append(sense, note);
    row.append(left, mid, acts);
    root.appendChild(row);
  }
  renderRules();
  if (state) renderPawLive();
}

function renderRules() {
  const root = $('#ruleList');
  root.textContent = '';
  $('#btnNewRule').disabled = !pawprints.length;
  if (!pawprints.some((p) => p.rules.length)) {
    root.appendChild(make('div', 'empty-note', pawprints.length
      ? 'No rules yet. A rule decides what happens when a Pawprint is pressed or moved.'
      : 'Pair a Pawprint first, then add rules for what happens when it is pressed or moved.'));
  }
  for (const p of pawprints) {
    for (const r of p.rules) {
      const row = make('div', 'paw');
      const name = make('div', 'name');
      name.append(swatch(p.color), make('span', '', p.name));
      const text = describeRule(r, p.motion);
      const line = make('div', 'paw-rule', text);
      line.dataset.rule = r.id;
      if (isMotion(r.trigger) && p.motion === 'off') { line.classList.add('dim'); line.textContent += ' — motion is ignored'; }
      const acts = make('div', 'acts');
      const btn = (label, icon, fn) => {
        const b = make('button', 'ghost icon');
        b.innerHTML = icon;
        b.title = label;
        b.setAttribute('aria-label', `${label} rule: ${p.name}, ${text}`);
        b.onclick = fn;
        acts.appendChild(b);
      };
      btn('Edit', ICONS.edit, () => openRule(p.id, r));
      btn('Delete', ICONS.delete, () => { if (confirm(`Delete the rule "${p.name}: ${text}"?`)) send('pawDeleteRule', { id: r.id }); });
      row.append(name, line, acts);
      root.appendChild(row);
    }
  }
  if (ruEd) {
    if (pawprints.some((p) => p.id === ruEd.pawprint)) renderRuleEditor();
    else closeRule();
  }
}

function renderPawLive() {
  const { available, armed, scan, pairing, live } = state.pawprints;
  const connected = state.conn.status === 'connected';
  const off = !!state.settings.pawprintsDisabled;
  $('#pawprints').classList.toggle('hidden', off);
  $('#rules').classList.toggle('hidden', off);
  if (off) { closePaw(); closeRule(); }
  const tag = $('#pawStatus');
  tag.textContent = armed ? 'ON' : 'OFF';
  tag.classList.toggle('live', armed);
  const arm = $('#btnPawArm');
  arm.textContent = armed ? 'Switch off' : 'Switch on';
  arm.className = armed ? 'stop' : '';
  arm.disabled = !armed && (!connected || !pawprints.length);
  $('#btnPawPair').disabled = !available;
  $('#pawHint').textContent = armed ? 'Pawprints are controlling the channels. STOP ALL switches them off.'
    : connected || !pawprints.length ? 'While off, Pawprints can stop a channel but not start or raise anything.'
      : 'Connect the Coyote to switch Pawprints on.';

  for (const row of $('#pawList').querySelectorAll('.paw')) {
    const l = live[row.dataset.id];
    if (!l) continue;
    const r = (name) => $(`[data-r="${name}"]`, row);
    r('status').textContent = PAW_STATUS[l.status] + (l.battery != null ? ` · battery ${l.battery}%` : '') + (l.calibrating ? ' · measuring position' : '');
    r('pressed').classList.toggle('hidden', !l.pressed);
    r('moving').classList.toggle('hidden', !l.moving);
    r('connect').textContent = l.wanted ? 'Disconnect' : 'Connect';
    r('flash').disabled = l.status !== 'connected';
    if (firedSeen.has(row.dataset.id) && l.firedCount !== firedSeen.get(row.dataset.id)) {
      const line = $(`#ruleList [data-rule="${l.fired}"]`);
      if (line) { line.classList.remove('fired'); void line.offsetWidth; line.classList.add('fired'); }
    }
    firedSeen.set(row.dataset.id, l.firedCount);
  }

  // Pairing dialog. It stays up while the picked one is connecting.
  $('#modalPawScan').classList.toggle('hidden', !scan.active && !pairing);
  if (scan.active || pairing) {
    $('#pawScanTag').textContent = scan.active ? 'SCANNING' : 'CONNECTING';
    $('#pawScanCancel').disabled = !scan.active;
    const list = $('#pawScanList');
    list.textContent = '';
    if (!scan.active) list.appendChild(make('div', 'empty', 'Connecting…'));
    else if (!scan.devices.length) list.appendChild(make('div', 'empty', 'Looking for Pawprints…'));
    else {
      for (const d of scan.devices) {
        const known = pawprints.find((p) => p.id === d.id);
        const b = make('button');
        b.append(make('span', '', known ? `${known.name} (already paired)` : d.name), make('span', 'dim mono small', d.id));
        b.onclick = () => send('pawSelect', { id: d.id });
        list.appendChild(b);
      }
    }
  }
  renderPawEditorLive();
}

$('#btnPawArm').onclick = () => send('pawArm', { on: !state?.pawprints.armed });
$('#btnPawPair').onclick = () => send('pawScan');
$('#pawScanCancel').onclick = () => send('pawCancelScan');

// ------------------------------------------------------------ Pawprint editor

let pawEd = null;

PAW_COLORS.forEach(([name], k) => {
  const b = make('button');
  b.append(swatch(k + 1), name);
  b.onclick = () => { pawEd.color = k + 1; renderPawEditor(); };
  $('#pwColor').appendChild(b);
});

function openPaw(p) {
  pawEd = structuredClone(p);
  $('#pwName').value = p.name;
  $('#pwThreshold').value = p.threshold;
  $('#pwTolerance').value = p.tolerance;
  $('#modalPaw').classList.remove('hidden');
  renderPawEditor();
  renderPawEditorLive();
}

function closePaw() {
  pawEd = null;
  $('#modalPaw').classList.add('hidden');
}

function renderPawEditor() {
  $('#pwColor').querySelectorAll('button').forEach((b, k) => b.classList.toggle('on', pawEd.color === k + 1));
  $('#pwMotion').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.motion === pawEd.motion));
  $('#pwThresholdRow').classList.toggle('hidden', pawEd.motion !== 'move');
  $('#pwTiltRow').classList.toggle('hidden', pawEd.motion !== 'tilt');
}

function renderPawEditorLive() {
  if (!pawEd) return;
  const saved = pawprints.find((p) => p.id === pawEd.id);
  const l = state?.pawprints.live[pawEd.id];
  if (!saved || !l) { closePaw(); return; }
  $('#pwLive').textContent = l.status !== 'connected' ? PAW_STATUS[l.status] : l.pressed ? 'Pressed' : l.moving ? 'In motion' : 'Connected';
  $('#pwCalibrate').disabled = l.status !== 'connected' || l.calibrating;
  $('#pwCalText').textContent = l.calibrating ? 'Green light: get into position. Yellow light: hold still for 10 s.'
    : l.status !== 'connected' ? 'Connect it to set the position'
      : saved.range ? 'Position set' : 'Not set yet';
}

$('#pwMotion').onclick = (e) => { if (e.target.dataset.motion) { pawEd.motion = e.target.dataset.motion; renderPawEditor(); } };
$('#pwCalibrate').onclick = () => send('pawCalibrate', { id: pawEd.id });
$('#pwCancel').onclick = closePaw;
$('#pwSave').onclick = async () => {
  const pawprint = {
    ...pawEd, name: $('#pwName').value, threshold: Number($('#pwThreshold').value), tolerance: Number($('#pwTolerance').value),
  };
  try {
    await send('pawSave', { pawprint });
    toast(`Saved "${pawprint.name.trim()}"`);
    closePaw();
  } catch { /* toast already shown */ }
};

// ------------------------------------------------------------ rule editor

let ruEd = null; // { pawprint: id, rule }

function openRule(pawprint, rule) {
  ruEd = { pawprint, rule: structuredClone(rule) };
  $('#ruTitle').textContent = rule.id ? 'Edit rule' : 'New rule';
  $('#modalRule').classList.remove('hidden');
  renderRuleEditor();
}

function closeRule() {
  ruEd = null;
  $('#modalRule').classList.add('hidden');
}

/** Fill in what a changed trigger or action needs, and nothing it does not. */
function fixRule(r) {
  if (r.action !== 'session' && r.action !== 'stopAll') r.channel ??= 'A';
  if (r.action === 'play' || r.action === 'boost') {
    const noEnd = r.trigger === 'release' || r.trigger === 'still';
    if (!r.until || (r.until === 'end' && noEnd) || (r.until === 'stopped' && r.action === 'boost')) r.until = noEnd ? 'time' : 'end';
    r.seconds ??= 5;
  }
  if (r.action === 'level') r.amount ||= 1;
  if (r.action === 'boost') r.amount = Math.abs(r.amount || 5);
  if (r.action === 'source') r.source ??= { type: 'random' };
}

function renderRuleEditor() {
  const r = ruEd.rule;
  const { motion } = pawprints.find((p) => p.id === ruEd.pawprint);
  fixRule(r);
  const root = $('#ruBody');
  const focused = root.contains(document.activeElement) ? document.activeElement.getAttribute('aria-label') : null;
  root.textContent = '';

  let line;
  const field = (label) => {
    const el = make('div', 'field');
    line = make('span', 'inline');
    el.append(make('span', '', label), line);
    root.appendChild(el);
  };
  const select = (label, options, value, onchange) => {
    const el = make('select');
    el.setAttribute('aria-label', label);
    for (const [v, text] of options) el.appendChild(new Option(text, v));
    el.value = value;
    el.onchange = () => { onchange(el.value); renderRuleEditor(); };
    line.appendChild(el);
    return el;
  };
  const number = (label, key, min, max, step = 1) => {
    const el = make('input');
    Object.assign(el, { type: 'number', min, max, step, value: r[key] });
    el.setAttribute('aria-label', label);
    el.onchange = () => {
      r[key] = Math.min(max, Math.max(min, Number(el.value) || (step < 1 ? min : 1)));
      el.value = r[key];
    };
    line.appendChild(el);
  };

  field('When');
  select('Pawprint', pawprints.map((p) => [p.id, p.name]), ruEd.pawprint, (v) => { ruEd.pawprint = v; });
  const when = Object.keys(PAW_TRIGGERS).filter((t) => !isMotion(t) || motion !== 'off' || t === r.trigger);
  select('What happens to it', when.map((t) => [t, triggerLabel(t, motion)]), r.trigger, (v) => { r.trigger = v; });
  if (motion === 'off') {
    line.append(make('span', 'dim small', isMotion(r.trigger)
      ? 'This Pawprint ignores motion, so this never runs. Edit the Pawprint to change that.'
      : 'This Pawprint ignores motion. Edit the Pawprint to use movement in rules.'));
  }

  field('Do');
  select('What to do', Object.entries(PAW_ACTIONS), r.action, (v) => { r.action = v; });
  if (r.action !== 'session' && r.action !== 'stopAll') select('Channel', Object.entries(PAW_CHANNELS), r.channel, (v) => { r.channel = v; });
  if (r.action === 'level') { line.append('by'); number('Level change', 'amount', -100, 100); }
  if (r.action === 'boost') { line.append('by'); number('Boost', 'amount', 1, 100); }
  if (r.action === 'play' || r.action === 'boost') {
    const ends = [['time', 'for a set time']];
    if (r.trigger !== 'release' && r.trigger !== 'still') ends.unshift(['end', endLabel(r.trigger, motion)]);
    if (r.action === 'play') ends.push(['stopped', 'until stopped']);
    select('For how long', ends, r.until, (v) => { r.until = v; });
    if (r.until === 'time') { number('Seconds', 'seconds', 0.1, 600, 0.1); line.append('s'); }
  }
  if (r.action === 'source') {
    const value = r.source.id ? `${r.source.type}:${r.source.id}` : r.source.type;
    const el = select('Switch to', [['random', 'Random'], ['audio', 'Live audio']], value, (v) => {
      const cut = v.indexOf(':');
      r.source = cut < 0 ? { type: v } : { type: v.slice(0, cut), id: v.slice(cut + 1) };
    });
    appendGroup(el, 'Timelines', timelines, 'timeline:');
    appendSensationGroups(el, 'sensation:');
    el.value = value;
  }

  field('Chance');
  number('Chance in percent', 'chance', 1, 100);
  line.append('%');

  if (focused) $(`[aria-label="${focused}"]`, root)?.focus();
}

$('#btnNewRule').onclick = () => openRule(pawprints[0].id, { trigger: 'press', action: 'play', channel: 'A', until: 'end', chance: 100 });
$('#ruCancel').onclick = closeRule;
$('#ruSave').onclick = async () => {
  try {
    await send('pawSaveRule', ruEd);
    toast('Saved the rule');
    closeRule();
  } catch { /* toast already shown */ }
};
