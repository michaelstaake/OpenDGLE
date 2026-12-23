'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('host', {
  emit: (evt) => ipcRenderer.send('audio:evt', evt),
});
