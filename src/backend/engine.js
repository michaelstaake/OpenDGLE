'use strict';
// The engine owns all device state. It is UI-agnostic and transport-agnostic:
// the UI talks to it through command(), and it talks to the Coyote through a
// transport object (Web Bluetooth bridge, simulator, ...).

const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const P = require('./protocol');
const { PRESETS, sanitize, frameAt } = require('./sensations');
const { sanitizeTimeline, cleanRandom } = require('./timelines');
const { Pawprints } = require('./pawprints');
const { BANDS, MAX_BOOST, analyze, toPoint, packPoints } = require('./audio');

const CHANNELS = ['A', 'B'];
const MODES = ['sensation', 'timeline', 'random', 'audio']; // what a channel plays
const RAMP_BY = ['time', 'section']; // auto-ramp every rampEverySec, or each time the channel's section starts over
const SECTIONS = ['timer', 'audio', 'pawprints', 'rules', 'timelines', 'customSensations', 'presetSensations'];
const SOFT_START_STEP = 3; // strength levels per 100 ms while ramping up to the target
const ACK_TIMEOUT_TICKS = 6;
const AUTO_CONNECT_TIMEOUT_MS = 15000;
const AUDIO_STALE_TICKS = 3; // no spectrum for this long: go quiet instead of holding the last sound

const int = (v, lo, hi, what) => {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Invalid ${what}`);
  return P.clamp(Math.round(n), lo, hi);
};

class Engine extends EventEmitter {
  /**
   * audioSource (optional): start(), stop(), and 'status' and 'spectrum' events.
   * pawprints (optional): the transport for Pawprints, see electron/pawprint-transport.js.
   */
  constructor({ transport, store, rng = Math.random, audioSource = null, pawprints = null }) {
    super();
    this.transport = transport;
    this.audioSource = audioSource;
    this.store = store;
    this.rng = rng;

    const saved = store.load('settings', {});
    this.custom = store.load('sensations', []).filter((s) => s && s.id && Array.isArray(s.points));
    this.timelines = store.load('timelines', []).filter((t) => t && t.id && Array.isArray(t.steps) && t.steps.length);

    this.conn = { status: 'disconnected', name: null, id: null, battery: null, error: null };
    this.scan = { devices: [] };
    this.lastDevice = saved.lastDevice ?? null;
    this.settings = {
      softStart: saved.settings?.softStart ?? true,
      autoConnect: saved.settings?.autoConnect ?? true,
      pawprintsDisabled: saved.settings?.pawprintsDisabled ?? false,
      freqBalance: saved.settings?.freqBalance ?? 160,
      intBalance: saved.settings?.intBalance ?? 0,
    };
    this.audio = {
      status: 'off', error: null,
      sensitivity: P.clamp(Math.round(Number(saved.audio?.sensitivity) || 0), -MAX_BOOST, MAX_BOOST),
    };
    this._audioOn = false;
    this.ch = {};
    for (const c of CHANNELS) {
      const s = saved.channels?.[c] ?? {};
      const limit = P.clamp(s.limit ?? 50, 0, P.MAX_STRENGTH);
      this.ch[c] = {
        level: P.clamp(s.level ?? 0, 0, limit),
        limit,
        mode: MODES.includes(s.mode) && (s.mode !== 'timeline' || this._timeline(s.timelineId))
          && (s.mode !== 'audio' || audioSource) ? s.mode : 'sensation',
        sensationId: this._sensation(s.sensationId) ? s.sensationId : PRESETS[0].id,
        timelineId: this._timeline(s.timelineId) ? s.timelineId : null,
        random: cleanRandom(s.random),
        band: Object.hasOwn(BANDS, s.band) ? s.band : 'all', // what live audio listens to
        live: { points: [], hz: null, frame: null, age: 0 }, // live audio since the last packet
        playing: false,
        cur: null,    // the segment being played: { sid, pos, left, elapsed, tlId, step }
        startedOver: false, // the section started over this tick
        holds: new Map(), // temporary plays and boosts from Pawprints: key -> { kind, amount, ticks }
        heldPlay: false,  // playing only because of a hold, so it stops when the last one ends
        out: 0,       // strength we currently want on the device (after soft start)
        actual: null, // strength the device last reported
      };
    }
    this.timer = {
      running: false,
      elapsed: 0, // ticks
      config: {
        durationSec: 600, mode: 'constant', rampBy: 'time', rampEverySec: 30, rampStep: 1,
        channels: { A: true, B: true },
        ...(saved.timer ?? {}),
      },
    };

    // Sections of the main page that are folded away. Kept here rather than in the
    // browser because the port, and with it the browser's storage, can change.
    this.collapsed = Array.isArray(saved.collapsed) ? saved.collapsed.filter((x) => SECTIONS.includes(x)) : [];
    this.paw = new Pawprints({ engine: this, transport: pawprints, store });

    this.seq = 0;
    this.pending = null;
    this.tickNo = 0;
    this._lastState = '';
    this._autoTimer = null;

    transport.on('status', (s) => this._onStatus(s));
    transport.on('devices', (list) => { this.scan.devices = list; this._changed(); });
    transport.on('notify', (data) => this._onNotify(data));
    transport.on('battery', (v) => { this.conn.battery = v; this._changed(); });
    audioSource?.on('status', (s) => this._onAudioStatus(s));
    audioSource?.on('spectrum', (bins, sampleRate) => this._onSpectrum(bins, sampleRate));
  }

  start() {
    this._syncAudio();
    const startAt = Date.now();
    let n = 0;
    const loop = () => {
      n++;
      this._tick();
      // Self-correcting timer so the 100 ms cadence does not drift.
      this._loop = setTimeout(loop, Math.max(0, startAt + (n + 1) * P.TICK_MS - Date.now()));
    };
    this._loop = setTimeout(loop, P.TICK_MS);
    this.paw.start(this.settings.autoConnect);
    if (this.settings.autoConnect && this.lastDevice) {
      this.transport.scan({ showAll: false, autoSelectId: this.lastDevice.id });
      this._autoTimer = setTimeout(() => {
        if (this.conn.status === 'scanning') this.transport.cancelScan();
      }, AUTO_CONNECT_TIMEOUT_MS);
    }
  }

  /** Zero the output, then drop the connection. Used on quit. */
  async shutdown() {
    clearTimeout(this._loop);
    clearTimeout(this._autoTimer);
    this._stopEverything();
    this.audioSource?.stop();
    if (this.conn.status === 'connected') {
      this.transport.write(P.buildZero());
      await new Promise((r) => setTimeout(r, 200));
      this.transport.write(P.buildZero());
      await new Promise((r) => setTimeout(r, 150));
    }
    this.transport.disconnect();
    this.paw.transport?.shutdown();
    this.store.flush();
  }

  // ---------------------------------------------------------------- state

  sensations() {
    return [...PRESETS, ...this.custom];
  }

  _sensation(id) {
    return PRESETS.find((s) => s.id === id) ?? this.custom?.find((s) => s.id === id) ?? null;
  }

  _timeline(id) {
    return this.timelines.find((t) => t.id === id) ?? null;
  }

  state() {
    const channels = {};
    for (const c of CHANNELS) {
      const { level, limit, mode, sensationId, timelineId, random, band, playing, cur, out, actual } = this.ch[c];
      // "now" is what is actually coming out, which in timeline and random mode changes by itself.
      const now = playing && cur
        ? { sensationId: cur.sid, timelineId: cur.tlId, step: cur.step, elapsed: cur.elapsed, pos: cur.pos }
        : null;
      channels[c] = { level, limit, mode, sensationId, timelineId, random, band, playing, now, out, actual, boost: this._boost(this.ch[c]) };
    }
    return {
      conn: { ...this.conn },
      scan: this.scan,
      lastDevice: this.lastDevice,
      channels,
      timer: { running: this.timer.running, elapsedSec: Math.floor(this.timer.elapsed / 10), config: this.timer.config },
      settings: this.settings,
      audio: { ...this.audio, available: !!this.audioSource },
      pawprints: this.paw.state(),
      collapsed: this.collapsed,
    };
  }

  _changed() {
    const s = JSON.stringify(this.state());
    if (s === this._lastState) return;
    this._lastState = s;
    this.emit('state', s);
  }

  _persist() {
    const channels = {};
    for (const c of CHANNELS) {
      const { level, limit, mode, sensationId, timelineId, random, band } = this.ch[c];
      channels[c] = { level, limit, mode, sensationId, timelineId, random, band };
    }
    this.store.save('settings', {
      channels, timer: this.timer.config, settings: this.settings, lastDevice: this.lastDevice,
      audio: { sensitivity: this.audio.sensitivity }, collapsed: this.collapsed,
    });
  }

  // ------------------------------------------------------------- commands

  /** actor: who asks, see access.js. Code that runs inside the app has full rights. */
  command(name, args = {}, actor = { admin: true }) {
    if (!Object.hasOwn(this.commands, name)) throw new Error(`Unknown command: ${name}`);
    const result = this.commands[name].call(this, args ?? {}, actor);
    this._syncAudio();
    this._changed();
    return result;
  }

  _chan(args) {
    const c = this.ch[args.channel];
    if (!c) throw new Error('Unknown channel');
    return c;
  }

  _requireConnected() {
    if (this.conn.status !== 'connected') throw new Error('Connect the Coyote first');
  }

  _stopEverything() {
    for (const c of CHANNELS) this._halt(this.ch[c]);
    this.timer.running = false;
    this.paw.disarm();
  }

  _halt(ch) {
    ch.playing = false;
    ch.out = 0;
    ch.heldPlay = false;
    ch.holds.clear();
  }

  /** Start playing to stay: no longer tied to a Pawprint letting go. */
  _begin(ch) {
    ch.heldPlay = false;
    if (!ch.playing) { ch.playing = true; ch.cur = null; }
  }

  // --------------------------------------------------------------- holds

  /** Play or boost for a while: for h.ticks, or until _endHolds() when that is null. */
  _hold(ch, key, h) {
    if (h.kind === 'play' && !ch.playing) { this._begin(ch); ch.heldPlay = true; }
    ch.holds.set(key, h);
  }

  _endHolds(match) {
    for (const c of CHANNELS) {
      const ch = this.ch[c];
      for (const [key, h] of ch.holds) if (match(key, h)) ch.holds.delete(key);
      if (ch.heldPlay && ![...ch.holds.values()].some((h) => h.kind === 'play')) {
        ch.heldPlay = false;
        ch.playing = false;
        ch.out = 0;
      }
    }
  }

  _boost(ch) {
    let sum = 0;
    for (const h of ch.holds.values()) if (h.kind === 'boost') sum += h.amount;
    return sum;
  }

  /** The strength a playing channel should reach. Never above its limit. */
  _target(ch) {
    return Math.min(ch.level + this._boost(ch), ch.limit);
  }

  // ------------------------------------------------------------- playback

  /** The sensation to send this tick, moving on to the next segment when one runs out. */
  _current(ch) {
    for (let tries = 0; tries < 128; tries++) {
      if (!ch.cur || ch.cur.left <= 0) {
        const prev = ch.cur;
        ch.cur = this._nextSegment(ch);
        // Moving on to a later timeline step is not a new section; anything else is.
        if (prev && ch.cur && ch.cur.step <= 0) ch.startedOver = true;
      }
      if (!ch.cur) return null;
      const s = this._sensation(ch.cur.sid);
      if (s) return s;
      ch.cur.left = 0; // the sensation is gone: skip this segment
      if (ch.mode === 'sensation') return null;
    }
    return null;
  }

  _nextSegment(ch) {
    const prev = ch.cur;
    const seg = (sid, left, tlId = null, step = -1) => ({ sid, pos: 0, left, elapsed: 0, tlId, step });
    const stepOf = (tl, k) => seg(tl.steps[k].sensationId, Math.round(tl.steps[k].durationSec * 10), tl.id, k);

    if (ch.mode === 'sensation') return seg(ch.sensationId, Infinity);
    if (ch.mode === 'timeline') {
      const tl = this._timeline(ch.timelineId);
      if (!tl) return null;
      return stepOf(tl, prev && prev.tlId === tl.id ? (prev.step + 1) % tl.steps.length : 0);
    }

    // Random. A randomly chosen timeline is played through once before the next pick.
    if (prev?.tlId) {
      const tl = this._timeline(prev.tlId);
      if (tl && prev.step + 1 < tl.steps.length) return stepOf(tl, prev.step + 1);
    }
    const last = prev ? prev.tlId ?? prev.sid : null;
    const pick = (list) => {
      const pool = list.length > 1 ? list.filter((x) => x.id !== last) : list; // no immediate repeats
      return pool[Math.min(pool.length - 1, Math.floor(this.rng() * pool.length))];
    };
    const { pool, minSec, maxSec } = ch.random;
    // With no saved timelines, random falls back to sensations.
    const useTimeline = this.timelines.length > 0 && (pool === 'timelines' || (pool === 'both' && this.rng() < 0.5));
    if (useTimeline) return stepOf(pick(this.timelines), 0);
    const lo = minSec * 10, hi = maxSec * 10;
    return seg(pick(this.sensations()).id, lo + Math.floor(this.rng() * (hi - lo + 1)));
  }

  /** Make channels restart their segment if what they are playing was edited or removed. */
  _resetPlayback(match) {
    for (const c of CHANNELS) {
      if (this.ch[c].cur && match(this.ch[c].cur)) this.ch[c].cur = null;
    }
  }

  get commands() {
    return COMMANDS;
  }

  _removeTimeline(id) {
    this.timelines = this.timelines.filter((t) => t.id !== id);
    for (const c of CHANNELS) {
      const ch = this.ch[c];
      if (ch.timelineId !== id) continue;
      if (ch.mode === 'timeline') { this._halt(ch); ch.mode = 'sensation'; }
      ch.timelineId = null;
    }
    this._resetPlayback((cur) => cur.tlId === id);
    this.paw.dropSource('timeline', id);
  }

  // ----------------------------------------------------------- live audio

  /** Listen only while a channel is set to live audio. */
  _syncAudio() {
    const on = CHANNELS.some((c) => this.ch[c].mode === 'audio');
    if (!this.audioSource || on === this._audioOn) return;
    this._audioOn = on;
    if (on) this.audioSource.start();
    else this.audioSource.stop();
  }

  _clearLive(ch) {
    ch.live = { points: [], hz: null, frame: null, age: 0 };
  }

  _onAudioStatus({ status, error = null }) {
    this.audio.status = status;
    this.audio.error = error;
    if (status !== 'listening') for (const c of CHANNELS) this._clearLive(this.ch[c]);
    this._changed();
  }

  _onSpectrum(bins, sampleRate) {
    if (!this._audioOn) return;
    const { bands, spectrum } = analyze(bins, sampleRate);
    const points = {};
    for (const c of CHANNELS) {
      const ch = this.ch[c];
      if (ch.mode !== 'audio') continue;
      const p = toPoint(bands[ch.band], ch.band, this.audio.sensitivity, ch.live.hz);
      ch.live.hz = p.hz;
      ch.live.points.push(p);
      if (ch.live.points.length > 2 * P.SUBFRAMES) ch.live.points.shift();
      points[c] = { i: Math.round(p.i), hz: Math.round(p.hz) };
    }
    this.emit('audio', JSON.stringify({ spectrum, points }));
  }

  /** The sound since the last packet, or null when there is none to play. */
  _audioFrame({ live }) {
    if (live.points.length) {
      live.frame = packPoints(live.points);
      live.points = [];
      live.age = 0;
    } else if (++live.age >= AUDIO_STALE_TICKS) {
      live.frame = null;
    }
    return live.frame;
  }

  // ------------------------------------------------------------ transport

  _onStatus({ status, name = null, id = null, error = null }) {
    const was = this.conn.status;
    this.conn.status = status;
    this.conn.error = error;
    if (status === 'scanning') {
      if (was !== 'scanning') this.scan.devices = [];
    } else {
      clearTimeout(this._autoTimer);
    }
    if (name) this.conn.name = name;
    if (id) this.conn.id = id;
    if (status === 'connected') {
      this.pending = null;
      for (const c of CHANNELS) this.ch[c].actual = null; // unknown: forces an absolute set
      this._sendLimits();
      this.lastDevice = { id: this.conn.id, name: this.conn.name };
      this._persist();
    } else if (was === 'connected') {
      // Never resume output by itself after a dropped link.
      this._stopEverything();
      for (const c of CHANNELS) this.ch[c].actual = null;
    }
    if (status === 'disconnected') {
      this.conn.battery = null;
    }
    this._changed();
  }

  _sendLimits() {
    if (this.conn.status !== 'connected') return;
    this.transport.write(P.buildBF({
      limitA: this.ch.A.limit, limitB: this.ch.B.limit,
      freqBalanceA: this.settings.freqBalance, freqBalanceB: this.settings.freqBalance,
      intBalanceA: this.settings.intBalance, intBalanceB: this.settings.intBalance,
    }));
  }

  _onNotify(data) {
    const msg = P.parseNotification(data);
    if (msg.type !== 'strength') return;
    this.ch.A.actual = msg.a;
    this.ch.B.actual = msg.b;
    if (this.pending && msg.seq === this.pending.seq) {
      this.pending = null;
    } else if (msg.seq === 0 && !this.pending) {
      // Changed on the device itself (the wheels). While a channel is playing
      // and settled, follow the wheel instead of fighting it.
      for (const c of CHANNELS) {
        const ch = this.ch[c];
        const settled = ch.out === this._target(ch);
        if (ch.playing && settled && ch.actual !== ch.out) {
          // Turned below a boost: the boost is over, otherwise it would push back up.
          if (ch.actual < this._boost(ch)) for (const [key, h] of ch.holds) if (h.kind === 'boost') ch.holds.delete(key);
          ch.level = P.clamp(ch.actual - this._boost(ch), 0, ch.limit);
          ch.out = this._target(ch);
          this._persist();
        }
      }
    }
    this._changed();
  }

  // ----------------------------------------------------------------- tick

  _tick() {
    this.tickNo++;
    this.paw.tick();
    if (this.conn.status !== 'connected') { this._changed(); return; }
    this._timerTick();
    this._endHolds((_key, h) => h.ticks !== null && h.ticks-- <= 0);

    const frames = {};
    for (const c of CHANNELS) {
      const ch = this.ch[c];
      frames[c] = null;
      ch.startedOver = false;
      if (ch.mode === 'audio') {
        const frame = this._audioFrame(ch);
        if (ch.playing) frames[c] = frame;
      } else if (ch.playing) {
        const s = this._current(ch);
        if (!s) {
          this._halt(ch);
        } else {
          const cur = ch.cur;
          cur.pos %= s.points.length;
          if (ch.mode === 'sensation' && cur.elapsed > 0 && cur.pos === 0) ch.startedOver = true;
          if (ch.startedOver) this._sectionRamp(c);
          frames[c] = frameAt(s, cur.pos);
          cur.pos = (cur.pos + 1) % s.points.length;
          cur.left--;
          cur.elapsed++;
        }
      }
      const target = ch.playing ? this._target(ch) : 0;
      if (ch.out > target) ch.out = target; // going down is always immediate
      else if (ch.out < target) ch.out = this.settings.softStart ? Math.min(target, ch.out + SOFT_START_STEP) : target;
    }

    // Strength sync: one acknowledged change at a time, as the protocol asks.
    let seq = 0, modeA = P.MODE.KEEP, modeB = P.MODE.KEEP;
    if (this.pending && this.tickNo - this.pending.at > ACK_TIMEOUT_TICKS) this.pending = null;
    if (!this.pending) {
      const needA = this.ch.A.actual !== this.ch.A.out;
      const needB = this.ch.B.actual !== this.ch.B.out;
      if (needA || needB) {
        this.seq = (this.seq % 15) + 1;
        seq = this.seq;
        if (needA) modeA = P.MODE.SET;
        if (needB) modeB = P.MODE.SET;
        this.pending = { seq, at: this.tickNo };
      }
    }

    this.transport.write(P.buildB0({
      seq, modeA, modeB, strengthA: this.ch.A.out, strengthB: this.ch.B.out, a: frames.A, b: frames.B,
    }));
    this._changed();
  }

  _ramp(c) {
    const ch = this.ch[c];
    ch.level = Math.min(ch.limit, ch.level + this.timer.config.rampStep);
    this._persist();
  }

  /** Channel c just started its section over: a sensation loop, a timeline, or a random pick. */
  _sectionRamp(c) {
    const { running, config: cfg } = this.timer;
    if (running && cfg.mode === 'ramp' && cfg.rampBy === 'section' && cfg.channels[c]) this._ramp(c);
  }

  _timerTick() {
    const t = this.timer;
    if (!t.running) return;
    const cfg = t.config;
    const active = CHANNELS.filter((c) => cfg.channels[c] && this.ch[c].playing);
    if (active.length === 0) { t.running = false; return; }
    t.elapsed++;
    const done = cfg.durationSec > 0 && t.elapsed >= cfg.durationSec * 10;
    if (!done && cfg.mode === 'ramp' && cfg.rampBy === 'time' && t.elapsed % (cfg.rampEverySec * 10) === 0) {
      for (const c of active) this._ramp(c);
    }
    if (done) {
      for (const c of active) this._halt(this.ch[c]);
      t.running = false;
      this.emit('notice', 'Session complete');
    }
  }
}

const COMMANDS = {
  scan({ showAll }) {
    if (['connected', 'connecting', 'reconnecting'].includes(this.conn.status)) throw new Error('Already connected');
    this.scan.devices = [];
    this.transport.scan({ showAll: !!showAll });
  },
  selectDevice({ id }) {
    this.transport.select(String(id));
  },
  cancelScan() {
    this.transport.cancelScan();
  },
  disconnect() {
    const wasConnected = this.conn.status === 'connected';
    this._stopEverything();
    if (wasConnected) {
      this.transport.write(P.buildZero());
      setTimeout(() => this.transport.disconnect(), 250);
    } else {
      this.transport.disconnect();
    }
  },

  setLevel(args) {
    const ch = this._chan(args);
    ch.level = int(args.value, 0, ch.limit, 'level');
    this._persist();
  },
  nudge(args) {
    const ch = this._chan(args);
    ch.level = P.clamp(ch.level + int(args.delta, -P.MAX_STRENGTH, P.MAX_STRENGTH, 'delta'), 0, ch.limit);
    this._persist();
  },
  setLimit(args, actor) {
    const ch = this._chan(args);
    const limit = int(args.value, 0, P.MAX_STRENGTH, 'limit');
    if (limit > ch.limit && !actor.admin) throw new Error('Only an admin can raise a limit');
    ch.limit = limit;
    ch.level = Math.min(ch.level, ch.limit);
    this._sendLimits();
    this._persist();
  },
  /** Choose what a channel plays: one sensation, a timeline, random, or live audio. */
  setSource(args) {
    const ch = this._chan(args);
    if (args.type === 'sensation') {
      if (!this._sensation(args.id)) throw new Error('Unknown sensation');
      ch.sensationId = args.id;
    } else if (args.type === 'timeline') {
      if (!this._timeline(args.id)) throw new Error('Unknown timeline');
      ch.timelineId = args.id;
    } else if (args.type === 'audio') {
      if (!this.audioSource) throw new Error('Live audio is not available here');
    } else if (args.type !== 'random') {
      throw new Error('Unknown source');
    }
    ch.mode = args.type;
    ch.cur = null;
    this._clearLive(ch);
    this._persist();
  },
  setRandom(args) {
    const ch = this._chan(args);
    ch.random = cleanRandom(args, ch.random);
    this._persist();
  },
  setAudio(args) {
    if (args.sensitivity !== undefined) this.audio.sensitivity = int(args.sensitivity, -MAX_BOOST, MAX_BOOST, 'sensitivity');
    if (args.channel !== undefined) {
      const ch = this._chan(args);
      if (!Object.hasOwn(BANDS, args.band)) throw new Error('Unknown frequency range');
      ch.band = args.band;
      this._clearLive(ch);
    }
    this._persist();
  },
  play(args) {
    const ch = this._chan(args);
    this._requireConnected();
    this._begin(ch);
  },
  stop(args) {
    this._halt(this._chan(args));
  },
  stopAll() {
    this._stopEverything();
    if (this.conn.status === 'connected') this.transport.write(P.buildZero());
  },

  timerConfig(args) {
    const cur = this.timer.config;
    const mode = args.mode ?? cur.mode;
    if (!['constant', 'ramp'].includes(mode)) throw new Error('Invalid timer mode');
    const rampBy = args.rampBy ?? cur.rampBy;
    if (!RAMP_BY.includes(rampBy)) throw new Error('Invalid ramp interval type');
    this.timer.config = {
      durationSec: int(args.durationSec ?? cur.durationSec, 0, 24 * 3600, 'duration'),
      mode,
      rampBy,
      rampEverySec: int(args.rampEverySec ?? cur.rampEverySec, 1, 3600, 'ramp interval'),
      rampStep: int(args.rampStep ?? cur.rampStep, 1, 50, 'ramp step'),
      channels: {
        A: !!(args.channels?.A ?? cur.channels.A),
        B: !!(args.channels?.B ?? cur.channels.B),
      },
    };
    this._persist();
  },
  timerStart() {
    this._requireConnected();
    const cfg = this.timer.config;
    const chans = CHANNELS.filter((c) => cfg.channels[c]);
    if (chans.length === 0) throw new Error('Select at least one channel for the session');
    for (const c of chans) this._begin(this.ch[c]);
    this.timer.elapsed = 0;
    this.timer.running = true;
  },
  timerStop() {
    if (!this.timer.running) return;
    for (const c of CHANNELS) {
      if (this.timer.config.channels[c]) this._halt(this.ch[c]);
    }
    this.timer.running = false;
  },

  saveSensation({ sensation }) {
    const clean = sanitize(sensation);
    const existing = this.custom.find((s) => s.id === sensation.id);
    let saved;
    if (existing) {
      Object.assign(existing, clean);
      saved = existing;
    } else {
      saved = { id: `c_${crypto.randomBytes(6).toString('hex')}`, builtin: false, ...clean };
      this.custom.push(saved);
    }
    this.store.save('sensations', this.custom);
    this._resetPlayback((cur) => cur.sid === saved.id);
    this.emit('sensations');
    return { id: saved.id };
  },
  deleteSensation({ id }) {
    const idx = this.custom.findIndex((s) => s.id === id);
    if (idx < 0) throw new Error('Only custom sensations can be deleted');
    this.custom.splice(idx, 1);
    for (const c of CHANNELS) {
      const ch = this.ch[c];
      if (ch.sensationId !== id) continue;
      if (ch.mode === 'sensation') this._halt(ch);
      ch.sensationId = PRESETS[0].id;
    }
    // Timelines lose the steps that used it; a timeline left with no steps goes too.
    const emptied = [];
    let touched = false;
    for (const tl of this.timelines) {
      const steps = tl.steps.filter((s) => s.sensationId !== id);
      if (steps.length === tl.steps.length) continue;
      touched = true;
      tl.steps = steps;
      this._resetPlayback((cur) => cur.tlId === tl.id);
      if (!steps.length) emptied.push(tl.id);
    }
    for (const tlId of emptied) this._removeTimeline(tlId);
    this._resetPlayback((cur) => cur.sid === id);
    this.paw.dropSource('sensation', id);
    this.store.save('sensations', this.custom);
    if (touched) { this.store.save('timelines', this.timelines); this.emit('timelines'); }
    this._persist();
    this.emit('sensations');
  },

  saveTimeline({ timeline }) {
    const clean = sanitizeTimeline(timeline, (id) => !!this._sensation(id));
    const existing = this._timeline(timeline.id);
    let saved;
    if (existing) {
      Object.assign(existing, clean);
      saved = existing;
      this._resetPlayback((cur) => cur.tlId === saved.id);
    } else {
      saved = { id: `t_${crypto.randomBytes(6).toString('hex')}`, ...clean };
      this.timelines.push(saved);
    }
    this.store.save('timelines', this.timelines);
    this.emit('timelines');
    return { id: saved.id };
  },
  deleteTimeline({ id }) {
    if (!this._timeline(id)) throw new Error('Unknown timeline');
    this._removeTimeline(id);
    this.store.save('timelines', this.timelines);
    this._persist();
    this.emit('timelines');
  },

  pawScan() { this.paw.startScan(); },
  pawCancelScan() { this.paw.cancelScan(); },
  pawSelect(args) { this.paw.select(args); },
  pawArm(args) { this.paw.arm(args); },
  pawConnect(args) { this.paw.connect(args); },
  pawSave(args) { this.paw.save(args); },
  pawSaveRule(args) { return this.paw.saveRule(args); },
  pawDeleteRule(args) { this.paw.deleteRule(args); },
  pawForget(args) { this.paw.forget(args); },
  pawFlash(args) { this.paw.flash(args); },
  pawCalibrate(args) { this.paw.calibrate(args); },

  /** Fold a section of the main page away, or open it again. */
  setCollapsed({ section, collapsed }) {
    if (!SECTIONS.includes(section)) throw new Error('Unknown section');
    this.collapsed = this.collapsed.filter((x) => x !== section);
    if (collapsed) this.collapsed.push(section);
    this._persist();
  },

  setSettings(args) {
    const s = this.settings;
    if (args.softStart !== undefined) s.softStart = !!args.softStart;
    if (args.autoConnect !== undefined) s.autoConnect = !!args.autoConnect;
    if (args.pawprintsDisabled !== undefined && !!args.pawprintsDisabled !== s.pawprintsDisabled) {
      s.pawprintsDisabled = !!args.pawprintsDisabled;
      if (s.pawprintsDisabled) this.paw.shutOff();
      else this.paw.start(s.autoConnect);
    }
    if (args.freqBalance !== undefined) s.freqBalance = int(args.freqBalance, 0, 255, 'frequency balance');
    if (args.intBalance !== undefined) s.intBalance = int(args.intBalance, 0, 255, 'intensity balance');
    this._sendLimits();
    this._persist();
  },
};

module.exports = { Engine, CHANNELS };
