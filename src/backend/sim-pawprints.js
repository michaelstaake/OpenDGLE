'use strict';
// Fake Pawprints for developing without hardware (npm run sim) and for the tests.
// Same interface as electron/pawprint-transport.js. With demo on, a connected one
// gets pressed and moved every few seconds by itself.

const { EventEmitter } = require('node:events');
const { EVENT } = require('./pawprint-protocol');

const DEVICES = [
  { id: 'SIM:PAW:01', name: '47L120300' },
  { id: 'SIM:PAW:02', name: '47L120500' },
];

class SimPawprints extends EventEmitter {
  constructor({ demo = false, delay = 300 } = {}) {
    super();
    this.demo = demo;
    this.delay = delay;
    this.wanted = new Set();
    this.connected = new Map(); // id -> { config, timer }
    this.packets = [];
  }

  setWanted(ids) {
    this.wanted = new Set(ids);
    for (const id of ids) if (!this.connected.has(id)) this._connect(id);
  }

  scan() {
    this.emit('scan', { active: true });
    setTimeout(() => this.emit('devices', DEVICES.filter((d) => !this.connected.has(d.id))), this.delay);
  }

  cancelScan() { this.emit('scan', { active: false }); }

  select(id) {
    this.emit('scan', { active: false });
    this._connect(id);
  }

  _connect(id) {
    const { name } = DEVICES.find((d) => d.id === id) ?? {};
    if (!name || this.connected.has(id)) return;
    this.connected.set(id, { config: null, timer: null });
    this.emit('status', { id, name, status: 'connecting' });
    setTimeout(() => {
      const link = this.connected.get(id);
      if (!link) return;
      this.emit('status', { id, name, status: 'connected' });
      if (this.demo) link.timer = setInterval(() => this._demo(id), 5000);
    }, this.delay);
  }

  disconnect(id) {
    const link = this.connected.get(id);
    if (!link) return;
    clearInterval(link.timer);
    this.connected.delete(id);
    this.emit('status', { id, status: 'disconnected' });
  }

  shutdown() { for (const id of [...this.connected.keys()]) this.disconnect(id); }

  write(id, buf) {
    const link = this.connected.get(id);
    if (!link) return;
    this.packets.push(Buffer.from(buf));
    if (buf[0] === 0x50) {
      link.config = Buffer.from(buf);
      this.notify(id, [0x51, buf[1], this._v2(id) ? 5 : 3, 76]);
    } else if (buf[0] === 0x60) {
      setTimeout(() => this.notify(id, [0xf1, 0x61, 0xff, 0xec, 0, 0x28, 0xff, 0xc4, 0, 0x3c, 0xff, 0x81, 0, 0x0a]), this.delay * 4);
    }
  }

  notify(id, bytes) { if (this.connected.has(id)) this.emit('notify', id, Buffer.from(bytes)); }

  _v2(id) { return id === 'SIM:PAW:02'; }

  /** What the real thing sends when the button or motion trigger starts or ends. */
  set(id, event, on) {
    const color = this.connected.get(id)?.config?.[1] ?? 1;
    if (on) this.notify(id, [0x5a, color, event, 255]);
    else if (!this._v2(id)) this.notify(id, [0x5b, color, event]);
    this.notify(id, [0x5c, color, event, on ? 255 : 0]);
  }

  _demo(id) {
    this.set(id, EVENT.BUTTON, true);
    setTimeout(() => this.set(id, EVENT.BUTTON, false), 1200);
    if (!this.connected.get(id)?.config?.[9]) return;
    setTimeout(() => this.set(id, EVENT.MOTION, true), 2500);
    setTimeout(() => this.set(id, EVENT.MOTION, false), 3700);
  }
}

module.exports = { SimPawprints };
