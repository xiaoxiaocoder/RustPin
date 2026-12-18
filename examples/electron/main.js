'use strict';

const path = require('path');
const { app, BrowserWindow, clipboard, ipcMain, nativeImage, dialog } = require('electron');

const { loadNative } = require('./native');

let native = null;
let mainWindow = null;
let overlayWindows = [];
let pendingSelection = null;

function ensureNative() {
  if (!native) native = loadNative();
  return native;
}

/**
 * 原生模块返回 BGRA8888，和 Electron `nativeImage.createFromBitmap` 要求的排布完全一致，
 * 因此这里不需要任何通道重排，也不经过 PNG 编解码。
 */
function toNativeImage(image) {
  return nativeImage.createFromBitmap(Buffer.from(image.data), {
    width: image.width,
    height: image.height,
    scaleFactor: image.scaleFactor,
  });
}

function imagePayload(image) {
  const bitmap = toNativeImage(image);
  return {
    x: image.x,
    y: image.y,
    width: image.width,
    height: image.height,
    scaleFactor: image.scaleFactor,
    dataUrl: bitmap.toDataURL(),
  };
}

function closeOverlays() {
  for (const win of overlayWindows) {
    if (!win.isDestroyed()) win.close();
  }
  overlayWindows = [];
}

function openRegionSelector() {
  closeOverlays();
  const api = ensureNative();

  // 先把每块屏幕的画面抓下来，再创建蒙层：否则蒙层本身会被截进背景图。
  const snapshots = api.displays().map((display) => {
    const image = api.captureDisplay(display.index);
    return { display, dataUrl: toNativeImage(image).toDataURL() };
  });

  return new Promise((resolve, reject) => {
    pendingSelection = { resolve, reject, remaining: snapshots.length };

    for (const { display, dataUrl } of snapshots) {
      const scale = display.scaleFactor || 1;
      const win = new BrowserWindow({
        x: Math.round(display.x / scale),
        y: Math.round(display.y / scale),
        width: Math.round(display.width / scale),
        height: Math.round(display.height / scale),
        frame: false,
        transparent: true,
        resizable: false,
        movable: false,
        hasShadow: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        fullscreenable: false,
        webPreferences: {
          preload: path.join(__dirname, 'preload.js'),
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false,
        },
      });
      win.setAlwaysOnTop(true, 'screen-saver');
      win.loadFile(path.join(__dirname, 'renderer', 'overlay.html'));
      win.once('ready-to-show', () => {
        win.showInactive();
        win.focus();
        win.webContents.send('overlay:init', { display, screenshot: dataUrl });
      });
      win.once('closed', () => {
        if (!pendingSelection) return;
        pendingSelection.remaining -= 1;
        if (pendingSelection.remaining <= 0) {
          const { reject: fail } = pendingSelection;
          pendingSelection = null;
          fail(new Error('region selection cancelled'));
        }
      });
      overlayWindows.push(win);
    }
  });
}

ipcMain.handle('rustpin:info', () => {
  const api = ensureNative();
  return {
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    backend: api.backend(),
    hasPermission: api.hasScreenCapturePermission(),
  };
});

ipcMain.handle('rustpin:displays', () => ensureNative().displays());

ipcMain.handle('rustpin:capture-display', (_event, index) =>
  imagePayload(ensureNative().captureDisplay(index)),
);

ipcMain.handle('rustpin:capture-region', (_event, rect) =>
  imagePayload(
    ensureNative().captureRegion(rect.x, rect.y, rect.width, rect.height),
  ),
);

ipcMain.handle('rustpin:capture-all', () => imagePayload(ensureNative().captureAll()));

ipcMain.handle('rustpin:copy', (_event, image) => {
  clipboard.writeImage(toNativeImage(image));
  return true;
});

ipcMain.handle('rustpin:save', async (_event, image) => {
  const target = await dialog.showSaveDialog(mainWindow, {
    title: '保存截图',
    defaultPath: path.join(app.getPath('pictures'), `RustPin-${Date.now()}.png`),
    filters: [{ name: 'PNG', extensions: ['png'] }],
  });
  if (target.canceled || !target.filePath) return null;
  return ensureNative().savePng(image, target.filePath);
});

ipcMain.handle('rustpin:select-region', async () => {
  const image = await openRegionSelector();
  return imagePayload(image);
});

// 蒙层里的拖拽结果：CSS 像素 → 物理像素，再调原生区域截图。
ipcMain.handle('overlay:selection', (_event, payload) => {
  if (!pendingSelection) return null;
  const { resolve, reject } = pendingSelection;
  pendingSelection = null;
  closeOverlays();

  const scale = payload.display.scaleFactor || 1;
  const x = Math.round(payload.display.x + payload.rect.x * scale);
  const y = Math.round(payload.display.y + payload.rect.y * scale);
  const width = Math.max(1, Math.round(payload.rect.width * scale));
  const height = Math.max(1, Math.round(payload.rect.height * scale));

  try {
    resolve(ensureNative().captureRegion(x, y, width, height));
  } catch (err) {
    reject(err);
  }
  return true;
});

ipcMain.handle('overlay:cancel', () => {
  if (pendingSelection) {
    const { reject } = pendingSelection;
    pendingSelection = null;
    closeOverlays();
    reject(new Error('region selection cancelled'));
  }
  return true;
});

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 960,
    height: 680,
    title: 'RustPin · Electron 22 示例',
    backgroundColor: '#0f1115',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(() => {
  ensureNative();
  createMainWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

module.exports = { ensureNative, toNativeImage };
