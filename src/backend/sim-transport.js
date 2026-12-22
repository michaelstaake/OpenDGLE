'use strict';
// Fake Coyote for developing the UI without hardware (npm run sim).
// Implements the same interface as the Bluetooth transport.

const { EventEmitter } = require('node:events');
const { MODE } = require('./protocol');

class SimTransport extends EventEmitter {
  constructor() {
    super();
    this.connected = false;
    this.strength = [0, 0];
    this.limits = [200, 200];
    this.packets = [];
  }

  scan({ autoSelectId } = {}) {
    this.emit('status', { status: 'scanning' });
    setTimeout(() => {
      this.emit('devices', [{ id: 'SIM:00:00:01', name: '47L121000 (simulated)' }]);
      if (autoSelectId === 'SIM:00:00:01') this.select(autoSelectId);
    }, 300);
  }

  select(id) {
    this.emit('status', { status: 'connecting', name: '47L121000 (simulated)', id });
    setTimeout(() => {
      this.connected = true;
      this.strength = [0, 0];
      this.emit('status', { status: 'connected', name: '47L121000 (simulated)', id });
      this.emit('battery', 87);
    }, 400);
  }

  cancelScan() {
    this.emit('status', { status: 'disconnected' });
  }

  disconnect() {
    this.connected = false;
    this.emit('status', { status: 'disconnected' });
  }

  write(buf) {
    if (!this.connected) return;
    this.packets.push(Buffer.from(buf));
    if (this.packets.length > 100) this.packets.shift();
    if (buf[0] === 0xbf) {
      this.limits = [buf[1], buf[2]];
    } else if (buf[0] === 0xb0) {
      const seq = buf[1] >> 4;
      const modes = [(buf[1] >> 2) & 3, buf[1] & 3];
      let changed = false;
      modes.forEach((m, k) => {
        const v = buf[2 + k];
        const before = this.strength[k];
        let next = before;
        if (m === MODE.SET) next = v;
        else if (m === MODE.INC) next = before + v;
        else if (m === MODE.DEC) next = before - v;
        next = Math.max(0, Math.min(this.limits[k], next));
        if (m !== MODE.KEEP) changed = true;
        this.strength[k] = next;
      });
      if (changed) {
        setTimeout(() => this.emit('notify', Buffer.from([0xb1, seq, ...this.strength])), 30);
      }
    }
  }
}

module.exports = { SimTransport };
