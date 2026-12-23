'use strict';
// Paired Pawprints and what they do. A Pawprint is
//   { id, device, name, color, motion, threshold, tolerance, range, rules: [...] }
// and a rule says "when <trigger>, do <action>":
//   { id, trigger, action, chance, channel?, until?, seconds?, amount?, source? }
//
// Rules that can start or raise output only run while Pawprints are switched on.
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
const MAX_RULES = 20;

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

function sanitizeRule(input, hasSource) {
  const { trigger, action } = input ?? {};
  if (!TRIGGERS.includes(trigger)) throw new Error('Unknown Pawprint trigger');
  if (!ACTIONS.includes(action)) throw new Error('Unknown Pawprint action');
  const rule = {
    id: /^r_[0-9a-f]{12}$/.test(input.id) ? input.id : newRuleId(),
    trigger, action, chance: whole(input.chance ?? 100, 1, 100, 'chance'),
  };
  if (action !== 'session' && action !== 'stopAll') {
    if (!Object.hasOwn(CHANNELS, input.channel)) throw new Error('Unknown channel');
    rule.channel = input.channel;
  }
  if (action === 'level') {
    rule.amount = whole(input.amount, -100, 100, 'level change');
    if (!rule.amount) throw new Error('A level change cannot be 0');
  }
  if (action === 'boost') rule.amount = whole(input.amount, 1, 100, 'boost');
  if (action === 'play' || action === 'boost') {
    const allowed = ['time'];
    if (action === 'play') allowed.push('stopped');
    if (trigger !== 'release' && trigger !== 'still') allowed.push('end'); // those have no end to wait for
    if (!allowed.includes(input.until)) throw new Error('That action needs a different ending for this trigger');
    rule.until = input.until;
    if (rule.until === 'time') rule.seconds = Math.round(num(input.seconds, 0.1, 600, 'number of seconds') * 10) / 10;
  }
  if (action === 'source') {
    const { type, id } = input.source ?? {};
    if (!hasSource(type, id)) throw new Error('A rule uses something that no longer exists');
    rule.source = type === 'sensation' || type === 'timeline' ? { type, id } : { type };
  }
  return rule;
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
    this.items = store.load('pawprints', []).filter((p) => p && p.id && Array.isArray(p.rules));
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

  _saved() {
    this.store.save('pawprints', this.items);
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

  /** Add a rule to a Pawprint, or change the one with the same id, wherever it is now. */
  saveRule({ pawprint, rule }) {
    const p = this._get(pawprint);
    const clean = sanitizeRule(rule, (type, id) => this._hasSource(type, id));
    const k = p.rules.findIndex((r) => r.id === clean.id);
    if (k < 0 && p.rules.length >= MAX_RULES) throw new Error(`A Pawprint can have at most ${MAX_RULES} rules`);
    if (k < 0) {
      this._dropRule(clean.id);
      p.rules.push(clean);
    } else {
      this._letGo(p, clean.id);
      p.rules[k] = clean;
    }
    this._saved();
    return { id: clean.id };
  }

  deleteRule({ id }) {
    if (!this._dropRule(id)) throw new Error('Unknown rule');
    this._saved();
  }

  _dropRule(id) {
    const p = this.items.find((x) => x.rules.some((r) => r.id === id));
    if (!p) return false;
    this._letGo(p, id);
    p.rules = p.rules.filter((r) => r.id !== id);
    return true;
  }

  /** Anything a rule is still holding on would never be let go of once it has changed. */
  _letGo(p, ruleId) {
    this.live.get(p.id).waiting = false;
    this.engine._endHolds((key) => key.startsWith(`${p.id}|`) && key.endsWith(`|${ruleId}`));
  }

  forget({ id }) {
    const p = this._get(id);
    this._endPress(id);
    this._endMotion(id);
    this.engine._endHolds((key) => key.startsWith(`${id}|`));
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

  /** Drop rules that switch to a sensation or timeline that was just deleted. */
  dropSource(type, id) {
    let touched = false;
    for (const p of this.items) {
      const rules = p.rules.filter((r) => !(r.source?.type === type && r.source.id === id));
      if (rules.length !== p.rules.length) { p.rules = rules; touched = true; }
    }
    if (touched) this._saved();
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
        motion: 'off', threshold: 60, tolerance: 15, range: null, rules: [],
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
    const has = (t) => p.rules.some((r) => r.trigger === t);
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
    // Stopping, and anything that lasts while held, never waits.
    const canWait = has('double') || has('hold');
    const waits = (r) => canWait && r.until !== 'end' && !ALWAYS_ALLOWED.includes(r.action);
    l.waiting = p.rules.some((r) => r.trigger === 'press' && waits(r));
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
      const has = (t) => p.rules.some((r) => r.trigger === t);
      if (l.pressed && !l.held && now - l.pressAt >= HOLD_TICKS && has('hold')) {
        l.held = true;
        l.waiting = false;
        this._fire(p, l, 'hold');
      }
      if (l.waiting && (!has('double') || now - l.pressAt > DOUBLE_TICKS) && (!has('hold') || !l.pressed)) {
        l.waiting = false;
        this._fire(p, l, 'press', (r) => r.until !== 'end' && !ALWAYS_ALLOWED.includes(r.action));
      }
    }
  }

  _fire(p, l, trigger, filter = () => true) {
    const kind = MOTION_TRIGGERS.includes(trigger) ? 'motion' : 'button';
    for (const r of p.rules.filter((x) => x.trigger === trigger && filter(x))) {
      const allowed = ALWAYS_ALLOWED.includes(r.action) || (this.armed && this.engine.conn.status === 'connected');
      if (!allowed || (r.chance < 100 && this.engine.rng() * 100 >= r.chance)) continue;
      l.fired = r.id;
      l.firedCount++;
      try {
        this._run(r, `${p.id}|${kind}|${r.id}`);
      } catch (err) {
        this.engine.emit('notice', `${p.name}: ${err.message}`);
      }
    }
  }

  _run(r, key) {
    const e = this.engine;
    const cmd = (name, args) => e.commands[name].call(e, args);
    if (r.action === 'stopAll') { cmd('stopAll'); return; }
    if (r.action === 'session') { cmd(e.timer.running ? 'timerStop' : 'timerStart'); return; }
    const ticks = r.until === 'time' ? Math.round(r.seconds * 10) : null;
    for (const channel of CHANNELS[r.channel]) {
      const ch = e.ch[channel];
      if (r.action === 'play' && r.until !== 'stopped') e._hold(ch, key, { kind: 'play', ticks });
      else if (r.action === 'play') cmd('play', { channel });
      else if (r.action === 'stop') cmd('stop', { channel });
      else if (r.action === 'toggle') cmd(ch.playing ? 'stop' : 'play', { channel });
      else if (r.action === 'level') cmd('nudge', { channel, delta: r.amount });
      else if (r.action === 'boost') e._hold(ch, key, { kind: 'boost', amount: r.amount, ticks });
      else if (r.action === 'source') cmd('setSource', { channel, ...r.source });
      else if (r.action === 'next' && ch.cur && ch.mode !== 'sensation') ch.cur.left = 0;
    }
    e._syncAudio();
  }
}

module.exports = { Pawprints };
