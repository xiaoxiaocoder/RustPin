'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('rustpin', {
  info: () => ipcRenderer.invoke('rustpin:info'),
  displays: () => ipcRenderer.invoke('rustpin:displays'),
  captureDisplay: (index) => ipcRenderer.invoke('rustpin:capture-display', index),
  captureRegion: (rect) => ipcRenderer.invoke('rustpin:capture-region', rect),
  captureAll: () => ipcRenderer.invoke('rustpin:capture-all'),
  selectRegion: () => ipcRenderer.invoke('rustpin:select-region'),
  captureNativeOverlay: (options) => ipcRenderer.invoke('rustpin:capture-native-overlay', options),
  copy: (image) => ipcRenderer.invoke('rustpin:copy', image),
  save: (image) => ipcRenderer.invoke('rustpin:save', image),
  copyPng: (payload) => ipcRenderer.invoke('rustpin:copy-png', payload),
  savePng: (payload) => ipcRenderer.invoke('rustpin:save-png', payload),
});

contextBridge.exposeInMainWorld('rustpinOverlay', {
  onInit: (handler) => ipcRenderer.on('overlay:init', (_event, payload) => handler(payload)),
  commit: (payload) => ipcRenderer.invoke('overlay:commit', payload),
  cancel: () => ipcRenderer.invoke('overlay:cancel'),
});
