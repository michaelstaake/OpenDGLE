'use strict';
// The Pawprints and Rules sections and their dialogs. Shares the page's globals with app.js.

const PAW_COLORS = [['Yellow', '#f2cf3b'], ['Red', '#e5484d'], ['Purple', '#a45cf0'], ['Blue', '#3b78f5'], ['Cyan', '#2fd3dd'], ['Green', '#3ecf6e']];
const PAW_TRIGGERS = {
  press: 'Pressed', double: 'Pressed twice', hold: 'Held down', release: 'Let go',
  move: { move: 'Movement starts', tilt: 'Position left', mixed: 'Motion starts', off: 'Motion starts' },
  still: { move: 'Movement ends', tilt: 'Position regained', mixed: 'Motion ends', off: 'Motion ends' },
};
const PAW_ACTIONS = {
  play: 'Play', stop: 'Stop', toggle: 'Play or stop', level: 'Change level', boost: 'Boost level',
  source: 'Switch to', next: 'Skip ahead', session: 'Start or stop session', stopAll: 'Stop everything',
};
const PAW_CHANNELS = { A: 'A', B: 'B', both: 'A and B' };
const isMotion = (trigger) => trigger === 'move' || trigger === 'still';
const triggerLabel = (trigger, motion) => (isMotion(trigger) ? PAW_TRIGGERS[trigger][motion] : PAW_TRIGGERS[trigger]);
const endLabel = (trigger, motion) => (!isMotion(trigger) ? 'until let go'
  : { tilt: 'until position regained', mixed: 'until motion ends' }[motion] ?? 'until movement ends');
/** How the Pawprints of a rule sense motion: 'move' or 'tilt', 'mixed' if they differ, 'off' if none does. */
function ruleMotion(r) {
  const used = new Set(pawprints.filter((p) => r.pawprints.includes(p.id) && p.motion !== 'off').map((p) => p.motion));
  return used.size > 1 ? 'mixed' : [...used][0] ?? 'off';
}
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

function describeAction(a, trigger, motion) {
  const on = a.channel ? ` ${PAW_CHANNELS[a.channel]}` : '';
  const until = a.until === 'time' ? ` for ${a.seconds} s` : a.until === 'end' ? ` ${endLabel(trigger, motion)}` : '';
  if (a.action === 'play' || a.action === 'stop' || a.action === 'next') return PAW_ACTIONS[a.action] + on + until;
  if (a.action === 'toggle') return `Play or stop${on}`;
  if (a.action === 'level') return `Level${on} ${signed(a.amount)}`;
  if (a.action === 'boost') return `Boost${on} by ${a.amount}${until}`;
  if (a.action === 'source') {
    const { type, id } = a.source;
    const name = type === 'random' ? 'Random' : type === 'audio' ? 'Live audio' : (type === 'timeline' ? timelineById(id) : sensationById(id))?.name ?? '?';
    return `Switch${on} to ${name}`;
  }
  return PAW_ACTIONS[a.action];
}

function describeRule(r) {
  const motion = ruleMotion(r);
  const what = r.actions.map((a) => describeAction(a, r.trigger, motion)).join(' + ');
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
    const battery = make('span', 'battery hidden');
    battery.dataset.r = 'battery';
    battery.setAttribute('role', 'img');
    for (let k = 0; k < 4; k++) battery.append(make('i'));
    const line = make('div', 'paw-status');
    line.append(status, battery);
    left.append(name, line);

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
    btn('forget', 'Forget', () => { if (confirm(`Forget "${p.name}"? Rules that use only this Pawprint are deleted too.`)) send('pawForget', { id: p.id }); }, ICONS.delete);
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
  if (!rules.length) {
    root.appendChild(make('div', 'empty-note', pawprints.length
      ? 'No rules yet. A rule decides what happens when a Pawprint is pressed or moved.'
      : 'Pair a Pawprint first, then add rules for what happens when it is pressed or moved.'));
  }
  for (const r of rules) {
    const row = make('div', 'paw');
    const users = pawprints.filter((p) => r.pawprints.includes(p.id));
    const names = make('div');
    for (const p of users) {
      const name = make('div', 'name');
      name.append(swatch(p.color), make('span', '', p.name));
      names.appendChild(name);
    }
    const text = describeRule(r);
    const full = `${users.map((p) => p.name).join(', ')}: ${text}`;
    const line = make('div', 'paw-rule', text);
    line.dataset.rule = r.id;
    const deaf = isMotion(r.trigger) ? users.filter((p) => p.motion === 'off') : [];
    if (deaf.length === users.length) { line.classList.add('dim'); line.textContent += ' — motion is ignored'; }
    else if (deaf.length) line.append(make('span', 'dim', ` — motion is ignored on ${deaf.map((p) => p.name).join(', ')}`));
    const acts = make('div', 'acts');
    const btn = (label, icon, fn) => {
      const b = make('button', 'ghost icon');
      b.innerHTML = icon;
      b.title = label;
      b.setAttribute('aria-label', `${label} rule: ${full}`);
      b.onclick = fn;
      acts.appendChild(b);
    };
    btn('Edit', ICONS.edit, () => openRule(r));
    btn('Delete', ICONS.delete, () => { if (confirm(`Delete the rule "${full}"?`)) send('pawDeleteRule', { id: r.id }); });
    row.append(names, line, acts);
    root.appendChild(row);
  }
  if (ruEd) {
    // One of its Pawprints may just have been forgotten.
    const left = ruEd.pawprints.filter((id) => pawprints.some((p) => p.id === id));
    if (!pawprints.length || (!left.length && ruEd.pawprints.length)) closeRule();
    else { ruEd.pawprints = left; renderRuleEditor(); }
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
  tag.textContent = armed ? 'ENABLED' : 'DISABLED';
  tag.classList.toggle('live', armed);
  const arm = $('#btnPawArm');
  arm.textContent = armed ? 'Disable' : 'Enable';
  arm.className = armed ? 'stop' : '';
  arm.disabled = !armed && (!connected || !pawprints.length);
  $('#btnPawPair').disabled = !available;
  $('#pawHint').textContent = armed ? 'Pawprints are controlling the channels. STOP ALL disables them.'
    : connected || !pawprints.length ? 'While disabled, Pawprints can stop a channel but not start or raise anything.'
      : 'Connect the Coyote to enable Pawprints.';

  for (const row of $('#pawList').querySelectorAll('.paw')) {
    const l = live[row.dataset.id];
    if (!l) continue;
    const r = (name) => $(`[data-r="${name}"]`, row);
    r('status').textContent = PAW_STATUS[l.status] + (l.calibrating ? ' · measuring position' : '');
    renderBattery(r('battery'), l.status === 'connected' ? l.battery : null);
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

const MAX_ACTIONS = 10; // same as the backend
const newAction = () => ({ action: 'play', channel: 'A' });

let ruEd = null; // the rule being edited

function openRule(rule) {
  ruEd = structuredClone(rule);
  $('#ruTitle').textContent = rule.id ? 'Edit rule' : 'New rule';
  $('#modalRule').classList.remove('hidden');
  renderRuleEditor();
}

function closeRule() {
  ruEd = null;
  $('#modalRule').classList.add('hidden');
}

/** Fill in what a changed trigger or action needs, and nothing it does not. */
function fixAction(a, trigger) {
  if (a.action !== 'session' && a.action !== 'stopAll') a.channel ??= 'A';
  if (a.action === 'play' || a.action === 'boost') {
    const noEnd = trigger === 'release' || trigger === 'still';
    if (!a.until || (a.until === 'end' && noEnd) || (a.until === 'stopped' && a.action === 'boost')) a.until = noEnd ? 'time' : 'end';
    a.seconds ??= 5;
  }
  if (a.action === 'level') a.amount ||= 1;
  if (a.action === 'boost') a.amount = Math.abs(a.amount || 5);
  if (a.action === 'source') a.source ??= { type: 'random' };
}

function renderRuleEditor() {
  const r = ruEd;
  const motion = ruleMotion(r);
  const root = $('#ruBody');
  const focused = root.contains(document.activeElement) ? document.activeElement.getAttribute('aria-label') : null;
  root.textContent = '';

  let line;
  const field = (label) => {
    const el = make('div', 'field');
    line = make('span', 'inline');
    el.append(make('span', '', label), line);
    root.appendChild(el);
    return el;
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
  const number = (label, target, key, min, max, step = 1) => {
    const el = make('input');
    Object.assign(el, { type: 'number', min, max, step, value: target[key] });
    el.setAttribute('aria-label', label);
    el.onchange = () => {
      target[key] = Math.min(max, Math.max(min, Number(el.value) || (step < 1 ? min : 1)));
      el.value = target[key];
    };
    line.appendChild(el);
  };

  field('Pawprints').classList.add('checks');
  for (const p of pawprints) {
    const label = make('label', 'check');
    const box = make('input');
    box.type = 'checkbox';
    box.checked = r.pawprints.includes(p.id);
    box.setAttribute('aria-label', `Pawprint ${p.name}`);
    box.onchange = () => {
      r.pawprints = pawprints.map((x) => x.id).filter((id) => (id === p.id ? box.checked : r.pawprints.includes(id)));
      renderRuleEditor();
    };
    label.append(box, swatch(p.color), make('span', '', p.name));
    line.appendChild(label);
  }

  field('When');
  const when = Object.keys(PAW_TRIGGERS).filter((t) => !isMotion(t) || motion !== 'off' || t === r.trigger);
  select('What happens', when.map((t) => [t, triggerLabel(t, motion)]), r.trigger, (v) => { r.trigger = v; });
  if (r.pawprints.length > 1) line.append(make('span', 'dim small', 'on any of them'));
  const deaf = pawprints.filter((p) => r.pawprints.includes(p.id) && p.motion === 'off').map((p) => p.name);
  if (deaf.length && (motion === 'off' || isMotion(r.trigger))) {
    const who = `${deaf.join(', ')} ${deaf.length > 1 ? 'ignore' : 'ignores'} motion`;
    line.append(make('span', 'dim small', isMotion(r.trigger)
      ? `${who}, so ${motion === 'off' ? 'this never runs' : 'only the others trigger this'}. Edit the Pawprint to change that.`
      : `${who}. Edit the Pawprint to use movement in rules.`));
  }

  r.actions.forEach((a, k) => {
    fixAction(a, r.trigger);
    const nth = r.actions.length > 1 ? `, action ${k + 1}` : '';
    const row = field(k ? 'And' : 'Do');
    select(`What to do${nth}`, Object.entries(PAW_ACTIONS), a.action, (v) => { a.action = v; });
    if (a.action !== 'session' && a.action !== 'stopAll') select(`Channel${nth}`, Object.entries(PAW_CHANNELS), a.channel, (v) => { a.channel = v; });
    if (a.action === 'level') { line.append('by'); number(`Level change${nth}`, a, 'amount', -100, 100); }
    if (a.action === 'boost') { line.append('by'); number(`Boost${nth}`, a, 'amount', 1, 100); }
    if (a.action === 'play' || a.action === 'boost') {
      const ends = [['time', 'for a set time']];
      if (r.trigger !== 'release' && r.trigger !== 'still') ends.unshift(['end', endLabel(r.trigger, motion)]);
      if (a.action === 'play') ends.push(['stopped', 'until stopped']);
      select(`For how long${nth}`, ends, a.until, (v) => { a.until = v; });
      if (a.until === 'time') { number(`Seconds${nth}`, a, 'seconds', 0.1, 600, 0.1); line.append('s'); }
    }
    if (a.action === 'source') {
      const value = a.source.id ? `${a.source.type}:${a.source.id}` : a.source.type;
      const el = select(`Switch to${nth}`, [['random', 'Random'], ['audio', 'Live audio']], value, (v) => {
        const cut = v.indexOf(':');
        a.source = cut < 0 ? { type: v } : { type: v.slice(0, cut), id: v.slice(cut + 1) };
      });
      appendGroup(el, 'Timelines', timelines, 'timeline:');
      appendSensationGroups(el, 'sensation:');
      el.value = value;
    }
    if (r.actions.length > 1) {
      const b = make('button', 'ghost icon');
      b.innerHTML = ICONS.delete;
      b.title = 'Remove';
      b.setAttribute('aria-label', `Remove action ${k + 1}`);
      b.onclick = () => { r.actions.splice(k, 1); renderRuleEditor(); };
      row.appendChild(b);
    }
  });

  field('');
  const add = make('button', '', 'Add action');
  add.setAttribute('aria-label', 'Add action');
  add.disabled = r.actions.length >= MAX_ACTIONS;
  add.onclick = () => {
    r.actions.push(newAction());
    renderRuleEditor();
    $(`[aria-label="What to do, action ${r.actions.length}"]`, root).focus();
  };
  line.appendChild(add);

  field('Chance');
  number('Chance in percent', r, 'chance', 1, 100);
  line.append('%');

  if (focused) [...root.querySelectorAll('[aria-label]')].find((el) => el.getAttribute('aria-label') === focused)?.focus();
}

$('#btnNewRule').onclick = () => openRule({ pawprints: [pawprints[0].id], trigger: 'press', chance: 100, actions: [newAction()] });
$('#ruCancel').onclick = closeRule;
$('#ruSave').onclick = async () => {
  try {
    await send('pawSaveRule', { rule: ruEd });
    toast('Saved the rule');
    closeRule();
  } catch { /* toast already shown */ }
};
