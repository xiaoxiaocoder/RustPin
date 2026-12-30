'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('rustpin', {
  info: () => ipcRenderer.invoke('rustpin:info'),
  displays: () => ipcRenderer.invoke('rustpin:displays'),
  captureDisplay: (index) => ipcRenderer.invoke('rustpin:capture-display', index),
  captureRegion: (rect) => ipcRenderer.invoke('rustpin:capture-region', rect),
  captureAll: () => ipcRenderer.invoke('rustpin:capture-all'),
  captureNativeOverlay: (options) => ipcRenderer.invoke('rustpin:capture-native-overlay', options),
  copy: (image) => ipcRenderer.invoke('rustpin:copy', image),
  save: (image) => ipcRenderer.invoke('rustpin:save', image),
  copyPng: (payload) => ipcRenderer.invoke('rustpin:copy-png', payload),
  savePng: (payload) => ipcRenderer.invoke('rustpin:save-png', payload),
});

// 第三方插件（libs/screenshot/screencapture.node）单独一个桥，和 RustPin 原生模块划清界限：
// 它的产物是按 Electron 版本/平台/架构编译的，未打包时通常只有部分架构可用。
contextBridge.exposeInMainWorld('rustpinScreenshot', {
  info: () => ipcRenderer.invoke('screenshot:info'),
  capture: (options) => ipcRenderer.invoke('screenshot:capture', options),
});
