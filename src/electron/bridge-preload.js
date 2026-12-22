'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('host', {
  emit: (evt) => ipcRenderer.send('ble:evt', evt),
  onWrite: (fn) => ipcRenderer.on('ble:write', (_e, bytes) => fn(bytes)),
});
