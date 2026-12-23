'use strict';
// Main-process side of the Pawprint links. Unlike the Coyote there can be several,
// and they sleep and wake as they please, so this keeps looking for every wanted one.
//
//   setWanted(ids)  keep these connected     scan() / cancelScan() / select(id)  pairing
//   write(id, buf)  disconnect(id)           shutdown()
// Events: 'scan' { active, error }, 'devices' [{ id, name }], 'status' { id, name, status, error },
//         'notify' id, bytes.  status is searching, connecting, connected or disconnected.
//
// Bluetooth only handles one search at a time here, so one loop does everything in turn.

const { EventEmitter } = require('node:events');
const path = require('node:path');
const { BrowserWindow, ipcMain } = require('electron');

const SEARCH_MS = 25000; // Chromium stops scanning by itself after a minute; start over well before that
const REST_MS = 3000;

class PawprintTransport extends EventEmitter {
  constructor() {
    super();
    this._wanted = new Set();
    this._links = new Map(); // Bluetooth address -> { key, name }, connected ones only
    this._pairing = false;   // the user is choosing from the list
    this._choose = null;
    this._chosen = null;
    this._picking = false;
    this._cancelled = false;
    this._connecting = null;
    this._wake = null;
    this._closed = false;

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
      if (this._cancelled) { callback(''); return; }
      this._choose = callback;
      const free = devices.filter((d) => !this._links.has(d.deviceId));
      if (this._pairing) {
        this.emit('devices', free.map((d) => ({ id: d.deviceId, name: d.deviceName || 'Unknown device' })));
        return;
      }
      const found = free.find((d) => this._wanted.has(d.deviceId));
      if (found) this._pickDevice(found.deviceId);
    });

    this._onEvt = (e, evt) => {
      if (e.sender !== wc || !evt) return;
      if (evt.type === 'ready') { this._run(); return; }
      const [id, link] = [...this._links].find(([, l]) => l.key === evt.key) ?? [];
      if (!id) return;
      if (evt.type === 'notify') this.emit('notify', id, Buffer.from(evt.bytes));
      else if (evt.type === 'dropped') {
        this._links.delete(id);
        this._idle(id, link.name);
        this._nudge();
      }
    };
    ipcMain.on('ble:evt', this._onEvt);
    this.win.loadFile(path.join(__dirname, 'pawprint-bridge.html'));
  }

  // ----------------------------------------------------------- interface

  setWanted(ids) {
    const before = this._wanted;
    this._wanted = new Set(ids);
    for (const id of new Set([...before, ...ids])) {
      if (before.has(id) !== this._wanted.has(id) && !this._links.has(id) && this._connecting !== id) this._idle(id);
    }
    if (!this._pairing) this._cancelPick(); // start over with the new list
    this._nudge();
  }

  scan() {
    this._cancelPick();
    this._pairing = true;
    this.emit('scan', { active: true });
    this._nudge();
  }

  cancelScan() {
    if (!this._pairing) return;
    this._endPairing();
    this._cancelPick();
  }

  select(id) {
    if (!this._pairing || !this._choose) return;
    this._endPairing();
    this._pickDevice(id);
  }

  disconnect(id) {
    const link = this._links.get(id);
    if (!link) return; // one that is still connecting is dropped once that is done
    this._links.delete(id);
    this._exec(`window.bridge.drop(${JSON.stringify(link.key)})`);
    this._idle(id, link.name);
  }

  write(id, buf) {
    const link = this._links.get(id);
    if (link && !this.win.isDestroyed()) this.win.webContents.send('ble:write', { key: link.key, bytes: Array.from(buf) });
  }

  shutdown() {
    this._closed = true;
    this._cancelPick();
    for (const id of [...this._links.keys()]) this.disconnect(id);
  }

  destroy() {
    this._closed = true;
    ipcMain.removeListener('ble:evt', this._onEvt);
    if (!this.win.isDestroyed()) this.win.destroy();
  }

  // ---------------------------------------------------------------- loop

  async _run() {
    while (!this._closed) {
      const missing = [...this._wanted].some((id) => !this._links.has(id));
      if (!this._pairing && !missing) { await this._sleep(); continue; }
      const res = await this._pick();
      if (this._closed) return;
      const id = this._chosen;
      this._chosen = null;
      if (res?.key && id) {
        if (!await this._connect(id, res)) await this._sleep(REST_MS);
      } else if (res?.key) {
        this._exec(`window.bridge.drop(${JSON.stringify(res.key)})`);
      } else if (this._pairing && !this._cancelled) {
        // The search ended by itself: Bluetooth is off or missing, or Chromium gave up.
        this._endPairing(res?.error ?? 'Could not search for Pawprints. Is Bluetooth switched on?');
      } else if (!this._cancelled) {
        await this._sleep(REST_MS);
      }
    }
  }

  async _pick() {
    this._cancelled = false;
    this._choose = null;
    this._chosen = null;
    this._picking = true;
    // A background search restarts now and then. One the user is looking at does not.
    const timer = this._pairing ? null : setTimeout(() => this._cancelPick(), SEARCH_MS);
    const res = await this._exec('window.bridge.pick()');
    clearTimeout(timer);
    this._picking = false;
    this._choose = null;
    return res;
  }

  _pickDevice(id) {
    const choose = this._choose;
    this._choose = null;
    this._chosen = id;
    choose(id);
  }

  _cancelPick() {
    if (!this._picking || this._chosen) return;
    this._cancelled = true;
    const choose = this._choose;
    this._choose = null;
    choose?.('');
  }

  async _connect(id, { key, name }) {
    this._connecting = id;
    this.emit('status', { id, name, status: 'connecting' });
    const wasWanted = this._wanted.has(id);
    const error = await this._exec(`window.bridge.connect(${JSON.stringify(key)})`);
    this._connecting = null;
    if (this._closed) return false;
    if (error !== null) {
      // Only worth a message when the user just asked for it; otherwise it is simply tried again.
      this._idle(id, name, wasWanted ? null : `Could not connect the Pawprint: ${error?.error ?? error ?? 'unknown error'}`);
      return false;
    }
    if (wasWanted && !this._wanted.has(id)) { // disconnected or forgotten meanwhile
      this._exec(`window.bridge.drop(${JSON.stringify(key)})`);
      this._idle(id, name);
      return true;
    }
    this._links.set(id, { key, name });
    this.emit('status', { id, name, status: 'connected' });
    return true;
  }

  _idle(id, name = null, error = null) {
    this.emit('status', { id, name, error, status: this._wanted.has(id) ? 'searching' : 'disconnected' });
  }

  _endPairing(error = null) {
    this._pairing = false;
    this.emit('scan', { active: false, error });
  }

  /** Wait for ms, or until something changes. */
  _sleep(ms = null) {
    return new Promise((resolve) => {
      const timer = ms === null ? null : setTimeout(resolve, ms);
      this._wake = () => { clearTimeout(timer); resolve(); };
    });
  }

  _nudge() {
    this._wake?.();
    this._wake = null;
  }

  async _exec(js) {
    if (this.win.isDestroyed()) return undefined;
    try {
      // userGesture=true: requestDevice() refuses to run without one.
      return await this.win.webContents.executeJavaScript(js, true);
    } catch (err) {
      return { error: err.message };
    }
  }
}

module.exports = { PawprintTransport };
