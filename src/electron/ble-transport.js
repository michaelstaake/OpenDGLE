'use strict';
// Main-process side of the Bluetooth transport. Owns the hidden bridge window
// and turns Electron's device chooser into events the engine understands.

const { EventEmitter } = require('node:events');
const path = require('node:path');
const { BrowserWindow, ipcMain } = require('electron');

class BleTransport extends EventEmitter {
  constructor() {
    super();
    this._choose = null;
    this._autoSelectId = null;
    this._selectedId = null;
    this._ready = new Promise((resolve) => { this._markReady = resolve; });

    this.win = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'bridge-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    const wc = this.win.webContents;

    // Fires repeatedly while Chromium scans; nothing is chosen until we call back.
    wc.on('select-bluetooth-device', (event, devices, callback) => {
      event.preventDefault();
      this._choose = callback;
      if (this._autoSelectId && devices.some((d) => d.deviceId === this._autoSelectId)) {
        this.select(this._autoSelectId);
        return;
      }
      this.emit('devices', devices.map((d) => ({ id: d.deviceId, name: d.deviceName || 'Unknown device' })));
    });

    ipcMain.on('ble:evt', (e, evt) => {
      if (e.sender !== wc || !evt) return;
      if (evt.type === 'ready') this._markReady();
      else if (evt.type === 'status') {
        if (evt.status !== 'scanning') this._choose = null;
        if (evt.id && this._selectedId) evt.id = this._selectedId;
        this.emit('status', evt);
      } else if (evt.type === 'notify') this.emit('notify', Buffer.from(evt.bytes));
      else if (evt.type === 'battery') this.emit('battery', evt.value);
    });

    this.win.loadFile(path.join(__dirname, 'bridge.html'));
  }

  _exec(js) {
    // userGesture=true: requestDevice() refuses to run without one.
    return this._ready.then(() => this.win.webContents.executeJavaScript(js, true)).catch((err) => {
      this.emit('status', { status: 'disconnected', error: err.message });
    });
  }

  scan({ showAll = false, autoSelectId = null } = {}) {
    this._cancelChooser();
    this._autoSelectId = autoSelectId;
    this._exec(`void window.bridge.request(${showAll ? 'true' : 'false'})`);
  }

  select(id) {
    const choose = this._choose;
    this._choose = null;
    this._autoSelectId = null;
    if (choose) { this._selectedId = id; choose(id); }
  }

  cancelScan() {
    this._autoSelectId = null;
    this._cancelChooser();
  }

  _cancelChooser() {
    const choose = this._choose;
    this._choose = null;
    if (choose) choose(''); // rejects requestDevice() in the bridge
  }

  disconnect() {
    this._cancelChooser();
    if (this.win.isDestroyed()) return;
    this._exec('window.bridge.disconnect()');
  }

  write(buf) {
    if (this.win.isDestroyed()) return;
    this.win.webContents.send('ble:write', Array.from(buf));
  }

  destroy() {
    if (!this.win.isDestroyed()) this.win.destroy();
  }
}

module.exports = { BleTransport };
