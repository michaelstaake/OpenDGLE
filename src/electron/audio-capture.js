'use strict';
// Main-process side of live audio. Owns a hidden window that listens to the
// computer's sound output (WASAPI loopback) and forwards one spectrum every 25 ms.
// The window exists only while a channel uses live audio.

const { EventEmitter } = require('node:events');
const path = require('node:path');
const { BrowserWindow, ipcMain, session } = require('electron');

const RETRY_MS = 3000;

class AudioCapture extends EventEmitter {
  constructor() {
    super();
    this.win = null;
    this._retry = null;
    // Its own in-memory session: no other window can capture through this handler.
    this.session = session.fromPartition('audio-capture');
    this.session.setDisplayMediaRequestHandler((request, callback) => {
      // A video source is mandatory, so give the hidden page itself rather than the screen.
      callback({ video: request.frame, audio: 'loopback' });
    });
    ipcMain.on('audio:evt', (e, evt) => {
      if (!this.win || this.win.isDestroyed() || e.sender !== this.win.webContents || !evt) return;
      if (evt.type === 'spectrum') this.emit('spectrum', evt.bins, evt.sampleRate);
      else if (evt.type === 'listening') this.emit('status', { status: 'listening' });
      else if (evt.type === 'restart') this._open();
      else if (evt.type === 'error') this._fail(evt.message);
    });
  }

  start() {
    if (this.win || this._retry) return;
    this.emit('status', { status: 'starting' });
    this._open();
  }

  stop() {
    this._close();
    this.emit('status', { status: 'off' });
  }

  _close() {
    clearTimeout(this._retry);
    this._retry = null;
    const win = this.win;
    this.win = null;
    if (win && !win.isDestroyed()) win.destroy();
  }

  /** Report the problem and keep trying: the output device may come back. */
  _fail(message) {
    this._close();
    this.emit('status', { status: 'error', error: message });
    this._retry = setTimeout(() => { this._retry = null; this._open(); }, RETRY_MS);
  }

  _open() {
    this._close();
    const win = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'audio-preload.js'),
        session: this.session,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        autoplayPolicy: 'no-user-gesture-required',
      },
    });
    this.win = win;
    win.webContents.on('render-process-gone', () => { if (this.win === win) this._fail('Audio capture stopped unexpectedly'); });
    win.loadFile(path.join(__dirname, 'audio.html'))
      // userGesture=true: getDisplayMedia() refuses to run without one.
      .then(() => win.webContents.executeJavaScript('void window.capture()', true))
      .catch((err) => { if (this.win === win) this._fail(err.message); });
  }
}

module.exports = { AudioCapture };
