'use strict';
// Paired Pawprints and what they do. A Pawprint is
//   { id, device, name, color, motion, threshold, tolerance, range }
// and a rule says "when <trigger> happens to any of <pawprints>, do <actions>":
//   { id, pawprints: [id, ...], trigger, chance, actions: [...] }
// where an action is { action, channel?, until?, seconds?, amount?, source? }.
//
// Actions that can start or raise output only run while Pawprints are switched on.
// That always starts off, and STOP ALL or losing the Coyote switches it off again,
// so a sensor being bumped can never restart what was just stopped.
//
// With the pawprintsDisabled setting on, none of them is connected and no rule runs.

const crypto = require('node:crypto');
const { clamp } = require('./protocol');
const PP = require('./pawprint-protocol');

const BUTTON_TRIGGERS = ['press', 'double', 'hold', 'release'];
const MOTION_TRIGGERS = ['move', 'still'];
const TRIGGERS = [...BUTTON_TRIGGERS, ...MOTION_TRIGGERS];
const ACTIONS = ['play', 'stop', 'toggle', 'level', 'boost', 'source', 'next', 'session', 'stopAll'];
const CHANNELS = { A: ['A'], B: ['B'], both: ['A', 'B'] };
const ALWAYS_ALLOWED = ['stop', 'stopAll'];
const MAX_RULES = 100;
const MAX_ACTIONS = 10; // per rule

const DOUBLE_TICKS = 4; // second press within 0.4 s
const HOLD_TICKS = 8; // held for 0.8 s
const MOTION_END_TICKS = 3; // 2.0 only: how long the motion parameter must stay at 0
const CALIBRATE_TICKS = 200; // it takes 13 s; give up after 20
const FLASH_MS = 3000;

const num = (v, lo, hi, what) => {
  const n = Number(v);
  if (v == null || v === '' || !Number.isFinite(n)) throw new Error(`Invalid ${what}`);
  return clamp(n, lo, hi);
};
const whole = (...args) => Math.round(num(...args));
const newRuleId = () => `r_${crypto.randomBytes(6).toString('hex')}`;

/** Stopping, and anything that lasts while held, never waits to see if a press becomes a double or a hold. */
const isUrgent = (rule) => rule.actions.some((a) => a.until === 'end' || ALWAYS_ALLOWED.includes(a.action));

function sanitizeAction(input, trigger, hasSource) {
  const { action } = input ?? {};
  if (!ACTIONS.includes(action)) throw new Error('Unknown Pawprint action');
  const clean = { action };
  if (action !== 'session' && action !== 'stopAll') {
    if (!Object.hasOwn(CHANNELS, input.channel)) throw new Error('Unknown channel');
    clean.channel = input.channel;
  }
  if (action === 'level') {
    clean.amount = whole(input.amount, -100, 100, 'level change');
    if (!clean.amount) throw new Error('A level change cannot be 0');
  }
  if (action === 'boost') clean.amount = whole(input.amount, 1, 100, 'boost');
  if (action === 'play' || action === 'boost') {
    const allowed = ['time'];
    if (action === 'play') allowed.push('stopped');
    if (trigger !== 'release' && trigger !== 'still') allowed.push('end'); // those have no end to wait for
    if (!allowed.includes(input.until)) throw new Error('That action needs a different ending for this trigger');
    clean.until = input.until;
    if (clean.until === 'time') clean.seconds = Math.round(num(input.seconds, 0.1, 600, 'number of seconds') * 10) / 10;
  }
  if (action === 'source') {
    const { type, id } = input.source ?? {};
    if (!hasSource(type, id)) throw new Error('A rule uses something that no longer exists');
    clean.source = type === 'sensation' || type === 'timeline' ? { type, id } : { type };
  }
  return clean;
}

function sanitizeRule(input, { hasPawprint, hasSource }) {
  const { id, pawprints, trigger, chance, actions } = input ?? {};
  if (!Array.isArray(pawprints) || !pawprints.length) throw new Error('Pick at least one Pawprint for the rule');
  if (!pawprints.every(hasPawprint)) throw new Error('Unknown Pawprint');
  if (!TRIGGERS.includes(trigger)) throw new Error('Unknown Pawprint trigger');
  if (!Array.isArray(actions) || !actions.length) throw new Error('A rule needs something to do');
  if (actions.length > MAX_ACTIONS) throw new Error(`A rule can do at most ${MAX_ACTIONS} things`);
  return {
    id: /^r_[0-9a-f]{12}$/.test(id) ? id : newRuleId(),
    pawprints: [...new Set(pawprints)],
    trigger,
    chance: whole(chance ?? 100, 1, 100, 'chance'),
    actions: actions.map((a) => sanitizeAction(a, trigger, hasSource)),
  };
}

class Pawprints {
  /** transport (optional): see electron/pawprint-transport.js for the interface. */
  constructor({ engine, transport, store }) {
    this.engine = engine;
    this.transport = transport;
    this.store = store;
    this.armed = false;
    this.scan = { active: false, devices: [] };
    this.pairing = null; // the device picked from the list, until it connects
    this.items = store.load('pawprints', []).filter((p) => p && p.id);
    this.rules = store.load('rules', []).filter((r) => r && r.id && Array.isArray(r.pawprints) && Array.isArray(r.actions));
    this._adoptOldRules();
    this.live = new Map(this.items.map((p) => [p.id, this._fresh()]));
    if (!transport) return;
    transport.on('scan', ({ active, error = null }) => {
      this.scan = { active, devices: active && this.scan.active ? this.scan.devices : [] };
      if (error) engine.emit('notice', error);
      engine._changed();
    });
    transport.on('devices', (list) => { this.scan.devices = list; engine._changed(); });
    transport.on('status', (s) => this._onStatus(s));
    transport.on('notify', (id, data) => this._onNotify(id, data));
  }

  get disabled() {
    return this.engine.settings.pawprintsDisabled;
  }

  start(autoConnect) {
    for (const l of this.live.values()) l.wanted = autoConnect && !this.disabled;
    this._syncWanted();
  }

  /** The features were disabled: let go of everything and drop every link. */
  shutOff() {
    this.disarm();
    this.pairing = null;
    if (this.scan.active) this.transport.cancelScan();
    for (const l of this.live.values()) l.wanted = false;
    this._syncWanted();
    for (const id of this.live.keys()) this.transport?.disconnect(id);
  }

  _fresh() {
    return {
      wanted: false, status: 'disconnected', battery: null,
      pressed: false, moving: false, calibrating: 0, fired: null, firedCount: 0,
      pressAt: -Infinity, waiting: false, held: false, motionEndAt: 0,
    };
  }

  _get(id) {
    const p = this.items.find((x) => x.id === id);
    if (!p) throw new Error('Unknown Pawprint');
    return p;
  }

  _need() {
    if (!this.transport) throw new Error('Pawprints are not available here');
    if (this.disabled) throw new Error('Pawprints features are disabled in Settings');
  }

  state() {
    const live = {};
    for (const [id, l] of this.live) {
      live[id] = {
        wanted: l.wanted, status: l.status, battery: l.battery, pressed: l.pressed, moving: l.moving,
        calibrating: l.calibrating > 0, fired: l.fired, firedCount: l.firedCount,
      };
    }
    return { available: !!this.transport, armed: this.armed, scan: this.scan, pairing: !!this.pairing, live };
  }

  /** Up to 0.5.3 each Pawprint had its own rules, with one action each. */
  _adoptOldRules() {
    const old = this.items.filter((p) => p.rules);
    if (!old.length) return;
    for (const p of old) {
      for (const { id, trigger, chance, ...action } of p.rules) {
        if (!this.rules.some((r) => r.id === id)) this.rules.push({ id, pawprints: [p.id], trigger, chance, actions: [action] });
      }
      delete p.rules;
    }
    this.store.save('rules', this.rules);
    this.store.save('pawprints', this.items);
  }

  _rulesOf(p, trigger) {
    return this.rules.filter((r) => r.trigger === trigger && r.pawprints.includes(p.id));
  }

  _saved() {
    this.store.save('pawprints', this.items);
    this.store.save('rules', this.rules);
    this.engine.emit('pawprints');
  }

  _syncWanted() {
    this.transport?.setWanted(this.items.filter((p) => this.live.get(p.id).wanted).map((p) => p.id));
  }

  _configure(p) {
    this._endPress(p.id);
    this._endMotion(p.id);
    if (this.live.get(p.id).status === 'connected') this.transport.write(p.id, PP.buildConfig(p));
  }

  // ------------------------------------------------------------- commands

  startScan() {
    this._need();
    this.scan = { active: true, devices: [] };
    this.transport.scan();
  }

  cancelScan() {
    this._need();
    this.transport.cancelScan();
  }

  select({ id }) {
    this._need();
    const d = this.scan.devices.find((x) => x.id === id);
    if (!d) throw new Error('That Pawprint is no longer in range');
    if (PP.modelOf(d.name) === '1.0') {
      throw new Error('This Pawprint has 1.0 firmware. Update it in the DG-LAB app first (Settings, Update Accessory Firmware)');
    }
    this.pairing = { id, name: d.name };
    if (this.live.has(id)) this.live.get(id).wanted = true;
    this._syncWanted();
    this.transport.select(id);
  }

  arm({ on }) {
    if (on) { this._need(); this.engine._requireConnected(); }
    if (on) this.armed = true;
    else this.disarm();
  }

  disarm() {
    this.armed = false;
    for (const l of this.live.values()) l.waiting = false;
    this.engine._endHolds(() => true);
  }

  connect({ id, on }) {
    this._need();
    const l = this.live.get(this._get(id).id);
    l.wanted = !!on;
    this._syncWanted();
    if (!on) this.transport.disconnect(id);
  }

  save({ pawprint }) {
    const p = this._get(pawprint?.id);
    const name = String(pawprint.name ?? '').trim().slice(0, 40);
    if (!name) throw new Error('A Pawprint needs a name');
    if (!PP.MOTIONS.includes(pawprint.motion)) throw new Error('Unknown motion mode');
    const next = {
      name,
      color: whole(pawprint.color, 1, PP.COLORS.length, 'colour'),
      motion: pawprint.motion,
      threshold: whole(pawprint.threshold, 1, PP.MAX_THRESHOLD, 'motion threshold'),
      tolerance: whole(pawprint.tolerance, 2, 90, 'tilt tolerance'),
    };
    const l = this.live.get(p.id);
    const reconfigure = l.calibrating > 0 || ['color', 'motion', 'threshold', 'tolerance'].some((k) => p[k] !== next[k]);
    Object.assign(p, next);
    if (reconfigure) { l.waiting = false; l.calibrating = 0; this._configure(p); }
    this._saved();
  }

  /** Add a rule, or change the one with the same id. */
  saveRule({ rule }) {
    const clean = sanitizeRule(rule, {
      hasPawprint: (id) => this.items.some((p) => p.id === id),
      hasSource: (type, id) => this._hasSource(type, id),
    });
    const k = this.rules.findIndex((r) => r.id === clean.id);
    if (k < 0 && this.rules.length >= MAX_RULES) throw new Error(`There can be at most ${MAX_RULES} rules`);
    if (k < 0) {
      this.rules.push(clean);
    } else {
      this._letGo(this.rules[k]);
      this.rules[k] = clean;
    }
    this._saved();
    return { id: clean.id };
  }

  deleteRule({ id }) {
    const rule = this.rules.find((r) => r.id === id);
    if (!rule) throw new Error('Unknown rule');
    this._letGo(rule);
    this.rules = this.rules.filter((r) => r !== rule);
    this._saved();
  }

  /** Anything a rule is still holding on would never be let go of once it has changed. */
  _letGo(rule) {
    for (const id of rule.pawprints) this.live.get(id).waiting = false;
    this.engine._endHolds((key) => key.includes(`|${rule.id}|`));
  }

  forget({ id }) {
    const p = this._get(id);
    this._endPress(id);
    this._endMotion(id);
    this.engine._endHolds((key) => key.startsWith(`${id}|`));
    for (const r of this.rules) r.pawprints = r.pawprints.filter((x) => x !== id);
    this.rules = this.rules.filter((r) => r.pawprints.length);
    this.items = this.items.filter((x) => x !== p);
    this.live.delete(id);
    this._syncWanted();
    this.transport?.disconnect(id);
    this._saved();
  }

  _requireLink(id) {
    const p = this._get(id);
    if (this.live.get(id).status !== 'connected') throw new Error('That Pawprint is not connected');
    return p;
  }

  /** Blink the shoulder lights, to tell several Pawprints apart. */
  flash({ id }) {
    this._requireLink(id);
    this.transport.write(id, PP.FLASH_ON);
    setTimeout(() => {
      if (this.live.get(id)?.status !== 'connected') return;
      this.transport.write(id, PP.FLASH_STOP);
      this.transport.write(id, PP.LIGHTS_OFF);
    }, FLASH_MS).unref();
  }

  calibrate({ id }) {
    const p = this._requireLink(id);
    this._endPress(id);
    this._endMotion(id);
    this.live.get(id).calibrating = CALIBRATE_TICKS;
    this.transport.write(id, PP.buildCalibrate(PP.modelOf(p.device)));
  }

  _hasSource(type, id) {
    if (type === 'sensation') return !!this.engine._sensation(id);
    if (type === 'timeline') return !!this.engine._timeline(id);
    return type === 'random' || (type === 'audio' && !!this.engine.audioSource);
  }

  /** Drop actions that switch to a sensation or timeline that was just deleted, and rules left with none. */
  dropSource(type, id) {
    const uses = (a) => a.source?.type === type && a.source.id === id;
    const touched = this.rules.filter((r) => r.actions.some(uses));
    if (!touched.length) return;
    for (const r of touched) {
      this._letGo(r);
      r.actions = r.actions.filter((a) => !uses(a));
    }
    this.rules = this.rules.filter((r) => r.actions.length);
    this._saved();
  }

  // ------------------------------------------------------------ transport

  _onStatus({ id, name = null, status, error = null }) {
    if (this.disabled && status === 'connected') { // disabled while it was connecting
      this.transport.disconnect(id);
      return;
    }
    let p = this.items.find((x) => x.id === id);
    if (!p && status === 'connected' && this.pairing?.id === id) {
      const taken = new Set(this.items.map((x) => x.color));
      p = {
        id, device: name ?? this.pairing.name, name: this._newName(),
        color: PP.COLORS.map((_, k) => k + 1).find((k) => !taken.has(k)) ?? 1,
        motion: 'off', threshold: 60, tolerance: 15, range: null,
      };
      this.items.push(p);
      this.live.set(id, { ...this._fresh(), wanted: true });
      this._syncWanted();
      this._saved();
      this.engine.emit('notice', `Paired "${p.name}"`);
    }
    if (this.pairing?.id === id && status !== 'connecting') this.pairing = null;
    if (error) this.engine.emit('notice', error);
    if (!p) {
      if (status === 'connected') this.transport.disconnect(id); // forgotten while it was connecting
      return;
    }
    const l = this.live.get(id);
    if (l.status === 'connected' && status !== 'connected') {
      // A lost sensor counts as let go, so nothing it was holding on stays on.
      this._endPress(id);
      this._endMotion(id);
      l.battery = null;
      l.calibrating = 0;
    }
    l.status = status;
    if (status === 'connected') this._configure(p);
    this.engine._changed();
  }

  _newName() {
    for (let k = 1; ; k++) if (!this.items.some((p) => p.name === `Pawprint ${k}`)) return `Pawprint ${k}`;
  }

  _onNotify(id, data) {
    const p = this.items.find((x) => x.id === id);
    const l = this.live.get(id);
    if (!p || !l) return;
    const msg = PP.parse(data);
    const v2 = PP.modelOf(p.device) === '2.0';
    if (msg.type === 'status') {
      l.battery = msg.battery;
    } else if (msg.type === 'range') {
      if (!l.calibrating) return;
      p.range = msg.range;
      l.calibrating = 0;
      this._configure(p);
      this._saved();
    } else if (!l.calibrating && (msg.type === 'start' || msg.type === 'end' || (msg.type === 'param' && v2))) {
      const on = msg.type === 'start' || (msg.type === 'param' && msg.param > 0);
      if (msg.event === PP.EVENT.BUTTON) {
        if (on) this._press(p, l);
        else this._release(p, l);
      } else if (msg.event === PP.EVENT.MOTION) {
        if (on) this._moveStart(p, l);
        else if (msg.type === 'end') this._moveEnd(p, l);
        else if (l.moving && !l.motionEndAt) l.motionEndAt = this.engine.tickNo + MOTION_END_TICKS;
      }
    }
    this.engine._changed();
  }

  // ------------------------------------------------------------- triggers

  _press(p, l) {
    if (l.pressed) return;
    const now = this.engine.tickNo;
    const has = (t) => this._rulesOf(p, t).length > 0;
    const second = has('double') && now - l.pressAt <= DOUBLE_TICKS;
    l.pressed = true;
    l.held = false;
    l.waiting = false;
    if (second) {
      l.pressAt = -Infinity; // a third press starts over
      l.held = true; // and holding the second one is not also a hold
      this._fire(p, l, 'double');
      return;
    }
    l.pressAt = now;
    // With double or hold in use, a plain press has to wait until it is clear which it is.
    const canWait = has('double') || has('hold');
    const waits = (r) => canWait && !isUrgent(r);
    l.waiting = this._rulesOf(p, 'press').some(waits);
    this._fire(p, l, 'press', (r) => !waits(r));
  }

  _release(p, l) {
    if (!l.pressed) return;
    this._endPress(p.id);
    this._fire(p, l, 'release');
  }

  _moveStart(p, l) {
    l.motionEndAt = 0;
    if (l.moving) return;
    l.moving = true;
    this._fire(p, l, 'move');
  }

  _moveEnd(p, l) {
    if (!l.moving) return;
    this._endMotion(p.id);
    this._fire(p, l, 'still');
  }

  _endPress(id) {
    this.live.get(id).pressed = false;
    this.engine._endHolds((key, h) => h.ticks === null && key.startsWith(`${id}|button|`));
  }

  _endMotion(id) {
    const l = this.live.get(id);
    l.moving = false;
    l.motionEndAt = 0;
    this.engine._endHolds((key, h) => h.ticks === null && key.startsWith(`${id}|motion|`));
  }

  tick() {
    const now = this.engine.tickNo;
    for (const p of this.items) {
      const l = this.live.get(p.id);
      if (l.calibrating && --l.calibrating === 0) {
        this._configure(p);
        this.engine.emit('notice', `Could not measure the position of "${p.name}"`);
      }
      if (l.motionEndAt && now >= l.motionEndAt) this._moveEnd(p, l);
      const has = (t) => this._rulesOf(p, t).length > 0;
      if (l.pressed && !l.held && now - l.pressAt >= HOLD_TICKS && has('hold')) {
        l.held = true;
        l.waiting = false;
        this._fire(p, l, 'hold');
      }
      if (l.waiting && (!has('double') || now - l.pressAt > DOUBLE_TICKS) && (!has('hold') || !l.pressed)) {
        l.waiting = false;
        this._fire(p, l, 'press', (r) => !isUrgent(r));
      }
    }
  }

  _allowed(a) {
    return ALWAYS_ALLOWED.includes(a.action) || (this.armed && this.engine.conn.status === 'connected');
  }

  _fire(p, l, trigger, filter = () => true) {
    const kind = MOTION_TRIGGERS.includes(trigger) ? 'motion' : 'button';
    for (const r of this._rulesOf(p, trigger).filter(filter)) {
      if (!r.actions.some((a) => this._allowed(a))) continue;
      if (r.chance < 100 && this.engine.rng() * 100 >= r.chance) continue; // one roll for the whole rule
      l.fired = r.id;
      l.firedCount++;
      r.actions.forEach((a, k) => {
        if (!this._allowed(a)) return; // checked for each one: stopAll switches Pawprints off
        try {
          this._run(a, `${p.id}|${kind}|${r.id}|${k}`);
        } catch (err) {
          this.engine.emit('notice', `${p.name}: ${err.message}`);
        }
      });
    }
  }

  _run(a, key) {
    const e = this.engine;
    const cmd = (name, args) => e.commands[name].call(e, args);
    if (a.action === 'stopAll') { cmd('stopAll'); return; }
    if (a.action === 'session') { cmd(e.timer.running ? 'timerStop' : 'timerStart'); return; }
    const ticks = a.until === 'time' ? Math.round(a.seconds * 10) : null;
    for (const channel of CHANNELS[a.channel]) {
      const ch = e.ch[channel];
      if (a.action === 'play' && a.until !== 'stopped') e._hold(ch, key, { kind: 'play', ticks });
      else if (a.action === 'play') cmd('play', { channel });
      else if (a.action === 'stop') cmd('stop', { channel });
      else if (a.action === 'toggle') cmd(ch.playing ? 'stop' : 'play', { channel });
      else if (a.action === 'level') cmd('nudge', { channel, delta: a.amount });
      else if (a.action === 'boost') e._hold(ch, key, { kind: 'boost', amount: a.amount, ticks });
      else if (a.action === 'source') cmd('setSource', { channel, ...a.source });
      else if (a.action === 'next' && ch.cur && ch.mode !== 'sensation') ch.cur.left = 0;
    }
    e._syncAudio();
  }
}

module.exports = { Pawprints };
