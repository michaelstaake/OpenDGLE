'use strict';
// The engine owns all device state. It is UI-agnostic and transport-agnostic:
// the UI talks to it through command(), and it talks to the Coyote through a
// transport object (Web Bluetooth bridge, simulator, ...).

const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const P = require('./protocol');
const { PRESETS, sanitize, frameAt } = require('./sensations');

const CHANNELS = ['A', 'B'];
const SOFT_START_STEP = 3; // strength levels per 100 ms while ramping up to the target
const ACK_TIMEOUT_TICKS = 6;
const AUTO_CONNECT_TIMEOUT_MS = 15000;

const int = (v, lo, hi, what) => {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Invalid ${what}`);
  return P.clamp(Math.round(n), lo, hi);
};

class Engine extends EventEmitter {
  constructor({ transport, store }) {
    super();
    this.transport = transport;
    this.store = store;

    const saved = store.load('settings', {});
    this.custom = store.load('sensations', []).filter((s) => s && s.id && Array.isArray(s.points));

    this.conn = { status: 'disconnected', name: null, id: null, battery: null, error: null };
    this.scan = { devices: [] };
    this.lastDevice = saved.lastDevice ?? null;
    this.settings = {
      softStart: saved.settings?.softStart ?? true,
      autoConnect: saved.settings?.autoConnect ?? true,
      freqBalance: saved.settings?.freqBalance ?? 160,
      intBalance: saved.settings?.intBalance ?? 0,
    };
    this.ch = {};
    for (const c of CHANNELS) {
      const s = saved.channels?.[c] ?? {};
      const limit = P.clamp(s.limit ?? 50, 0, P.MAX_STRENGTH);
      this.ch[c] = {
        level: P.clamp(s.level ?? 0, 0, limit),
        limit,
        sensationId: this._sensation(s.sensationId) ? s.sensationId : PRESETS[0].id,
        playing: false,
        pos: 0,
        out: 0,       // strength we currently want on the device (after soft start)
        actual: null, // strength the device last reported
      };
    }
    this.timer = {
      running: false,
      elapsed: 0, // ticks
      config: {
        durationSec: 600, mode: 'constant', rampEverySec: 30, rampStep: 1,
        channels: { A: true, B: true },
        ...(saved.timer ?? {}),
      },
    };

    this.seq = 0;
    this.pending = null;
    this.tickNo = 0;
    this._lastState = '';
    this._autoTimer = null;

    transport.on('status', (s) => this._onStatus(s));
    transport.on('devices', (list) => { this.scan.devices = list; this._changed(); });
    transport.on('notify', (data) => this._onNotify(data));
    transport.on('battery', (v) => { this.conn.battery = v; this._changed(); });
  }

  start() {
    const startAt = Date.now();
    let n = 0;
    const loop = () => {
      n++;
      this._tick();
      // Self-correcting timer so the 100 ms cadence does not drift.
      this._loop = setTimeout(loop, Math.max(0, startAt + (n + 1) * P.TICK_MS - Date.now()));
    };
    this._loop = setTimeout(loop, P.TICK_MS);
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
    if (this.conn.status === 'connected') {
      this.transport.write(P.buildZero());
      await new Promise((r) => setTimeout(r, 200));
      this.transport.write(P.buildZero());
      await new Promise((r) => setTimeout(r, 150));
    }
    this.transport.disconnect();
    this.store.flush();
  }

  // ---------------------------------------------------------------- state

  sensations() {
    return [...PRESETS, ...this.custom];
  }

  _sensation(id) {
    return PRESETS.find((s) => s.id === id) ?? this.custom?.find((s) => s.id === id) ?? null;
  }

  state() {
    const channels = {};
    for (const c of CHANNELS) {
      const { level, limit, sensationId, playing, pos, out, actual } = this.ch[c];
      channels[c] = { level, limit, sensationId, playing, pos, out, actual };
    }
    return {
      conn: { ...this.conn },
      scan: this.scan,
      lastDevice: this.lastDevice,
      channels,
      timer: { running: this.timer.running, elapsedSec: Math.floor(this.timer.elapsed / 10), config: this.timer.config },
      settings: this.settings,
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
      const { level, limit, sensationId } = this.ch[c];
      channels[c] = { level, limit, sensationId };
    }
    this.store.save('settings', {
      channels, timer: this.timer.config, settings: this.settings, lastDevice: this.lastDevice,
    });
  }

  // ------------------------------------------------------------- commands

  command(name, args = {}) {
    const fn = this.commands[name];
    if (!fn) throw new Error(`Unknown command: ${name}`);
    const result = fn.call(this, args ?? {});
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
    for (const c of CHANNELS) { this.ch[c].playing = false; this.ch[c].out = 0; }
    this.timer.running = false;
  }

  get commands() {
    return COMMANDS;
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
        const settled = ch.out === Math.min(ch.level, ch.limit);
        if (ch.playing && settled && ch.actual !== ch.out) {
          ch.level = Math.min(ch.actual, ch.limit);
          ch.out = ch.level;
          this._persist();
        }
      }
    }
    this._changed();
  }

  // ----------------------------------------------------------------- tick

  _tick() {
    this.tickNo++;
    if (this.conn.status !== 'connected') return;
    this._timerTick();

    const frames = {};
    for (const c of CHANNELS) {
      const ch = this.ch[c];
      frames[c] = null;
      if (ch.playing) {
        const s = this._sensation(ch.sensationId);
        if (!s) {
          ch.playing = false;
        } else {
          ch.pos %= s.points.length;
          frames[c] = frameAt(s, ch.pos);
          ch.pos = (ch.pos + 1) % s.points.length;
        }
      }
      const target = ch.playing ? Math.min(ch.level, ch.limit) : 0;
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

  _timerTick() {
    const t = this.timer;
    if (!t.running) return;
    const cfg = t.config;
    const active = CHANNELS.filter((c) => cfg.channels[c] && this.ch[c].playing);
    if (active.length === 0) { t.running = false; return; }
    t.elapsed++;
    const done = cfg.durationSec > 0 && t.elapsed >= cfg.durationSec * 10;
    if (!done && cfg.mode === 'ramp' && t.elapsed % (cfg.rampEverySec * 10) === 0) {
      for (const c of active) {
        const ch = this.ch[c];
        ch.level = Math.min(ch.limit, ch.level + cfg.rampStep);
      }
      this._persist();
    }
    if (done) {
      for (const c of active) { this.ch[c].playing = false; }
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
  setLimit(args) {
    const ch = this._chan(args);
    ch.limit = int(args.value, 0, P.MAX_STRENGTH, 'limit');
    ch.level = Math.min(ch.level, ch.limit);
    this._sendLimits();
    this._persist();
  },
  setSensation(args) {
    const ch = this._chan(args);
    if (!this._sensation(args.id)) throw new Error('Unknown sensation');
    ch.sensationId = args.id;
    ch.pos = 0;
    this._persist();
  },
  play(args) {
    const ch = this._chan(args);
    this._requireConnected();
    if (!ch.playing) { ch.playing = true; ch.pos = 0; }
  },
  stop(args) {
    const ch = this._chan(args);
    ch.playing = false;
    ch.out = 0;
  },
  stopAll() {
    this._stopEverything();
    if (this.conn.status === 'connected') this.transport.write(P.buildZero());
  },

  timerConfig(args) {
    const cur = this.timer.config;
    const mode = args.mode ?? cur.mode;
    if (!['constant', 'ramp'].includes(mode)) throw new Error('Invalid timer mode');
    this.timer.config = {
      durationSec: int(args.durationSec ?? cur.durationSec, 0, 24 * 3600, 'duration'),
      mode,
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
    for (const c of chans) {
      if (!this.ch[c].playing) { this.ch[c].playing = true; this.ch[c].pos = 0; }
    }
    this.timer.elapsed = 0;
    this.timer.running = true;
  },
  timerStop() {
    if (!this.timer.running) return;
    for (const c of CHANNELS) {
      if (this.timer.config.channels[c]) { this.ch[c].playing = false; this.ch[c].out = 0; }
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
    this.emit('sensations');
    return { id: saved.id };
  },
  deleteSensation({ id }) {
    const idx = this.custom.findIndex((s) => s.id === id);
    if (idx < 0) throw new Error('Only custom sensations can be deleted');
    this.custom.splice(idx, 1);
    for (const c of CHANNELS) {
      if (this.ch[c].sensationId === id) {
        this.ch[c].playing = false;
        this.ch[c].out = 0;
        this.ch[c].sensationId = PRESETS[0].id;
      }
    }
    this.store.save('sensations', this.custom);
    this._persist();
    this.emit('sensations');
  },

  setSettings(args) {
    const s = this.settings;
    if (args.softStart !== undefined) s.softStart = !!args.softStart;
    if (args.autoConnect !== undefined) s.autoConnect = !!args.autoConnect;
    if (args.freqBalance !== undefined) s.freqBalance = int(args.freqBalance, 0, 255, 'frequency balance');
    if (args.intBalance !== undefined) s.intBalance = int(args.intBalance, 0, 255, 'intensity balance');
    this._sendLimits();
    this._persist();
  },
};

module.exports = { Engine, CHANNELS };
