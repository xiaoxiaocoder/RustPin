'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('rustpin', {
  info: () => ipcRenderer.invoke('rustpin:info'),
  displays: () => ipcRenderer.invoke('rustpin:displays'),
  captureDisplay: (index) => ipcRenderer.invoke('rustpin:capture-display', index),
  captureRegion: (rect) => ipcRenderer.invoke('rustpin:capture-region', rect),
  captureAll: () => ipcRenderer.invoke('rustpin:capture-all'),
  selectRegion: () => ipcRenderer.invoke('rustpin:select-region'),
  copy: (image) => ipcRenderer.invoke('rustpin:copy', image),
  save: (image) => ipcRenderer.invoke('rustpin:save', image),
});

contextBridge.exposeInMainWorld('rustpinOverlay', {
  onInit: (handler) => ipcRenderer.on('overlay:init', (_event, payload) => handler(payload)),
  select: (payload) => ipcRenderer.invoke('overlay:selection', payload),
  cancel: () => ipcRenderer.invoke('overlay:cancel'),
});
