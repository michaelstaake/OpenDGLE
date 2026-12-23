'use strict';
// Electron shell. All real logic lives in src/backend; this file wires the
// backend to a Bluetooth transport and opens a window onto the local server.

const path = require('node:path');
const { app, BrowserWindow, shell } = require('electron');
const { Engine } = require('../backend/engine');
const { Store } = require('../backend/store');
const { Access } = require('../backend/access');
const { createServer } = require('../backend/server');
const { SimTransport } = require('../backend/sim-transport');
const { SimPawprints } = require('../backend/sim-pawprints');
const { BleTransport } = require('./ble-transport');
const { PawprintTransport } = require('./pawprint-transport');
const { AudioCapture } = require('./audio-capture');

const SIMULATE = process.argv.includes('--sim');

let engine, server, transport, pawprints, mainWindow;
let quitting = false;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
  app.whenReady().then(boot);
}

async function boot() {
  const store = new Store(path.join(app.getPath('userData'), SIMULATE ? 'data-sim' : 'data'));
  transport = SIMULATE ? new SimTransport() : new BleTransport();
  pawprints = SIMULATE ? new SimPawprints({ demo: true }) : new PawprintTransport();
  engine = new Engine({ transport, store, audioSource: new AudioCapture(), pawprints });
  server = createServer({ engine, access: new Access({ store }), uiDir: path.join(__dirname, '..', 'ui') });
  const port = await server.listen();
  const url = `http://127.0.0.1:${port}/`;
  console.log(`[opendgle] UI at ${url}${SIMULATE ? ' (simulated device)' : ''}`);
  engine.start();

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#0c0c0d',
    autoHideMenuBar: true,
    title: 'OpenDGLE',
    webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  mainWindow.removeMenu();
  // The UI never navigates away or opens windows; anything else goes to the browser.
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:/.test(target)) shell.openExternal(target);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (e, target) => {
    if (!target.startsWith(url)) e.preventDefault();
  });
  mainWindow.loadURL(url);
  // The hidden Bluetooth and audio windows would otherwise keep the app alive.
  mainWindow.on('closed', () => { mainWindow = null; app.quit(); });
}

app.on('window-all-closed', () => app.quit());

// Always bring the device to zero before the process goes away.
app.on('before-quit', (e) => {
  if (quitting || !engine) return;
  e.preventDefault();
  quitting = true;
  engine.shutdown()
    .catch((err) => console.error('[opendgle] shutdown:', err))
    .finally(() => {
      server?.close();
      transport?.destroy?.();
      pawprints?.destroy?.();
      app.quit();
    });
});
