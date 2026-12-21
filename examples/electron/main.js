'use strict';

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, clipboard, ipcMain, nativeImage, dialog } = require('electron');

const { loadNative } = require('./native');

// 让 .node 模块能找到 artifacts/rustpin.exe：先显式传进来，找不到时设环境变量兜底。
(function autoLocateRustpinApp() {
  const candidates = [
    path.join(__dirname, '..', '..', 'artifacts', 'rustpin.exe'),
    path.join(__dirname, '..', 'artifacts', 'rustpin.exe'),
  ];
  for (const p of candidates) {
    try {
      if (fs.statSync(p).isFile()) {
        // 不覆盖用户自己设的。
        if (!process.env.RUSTPIN_APP_PATH) process.env.RUSTPIN_APP_PATH = p;
        return p;
      }
    } catch {
      // 不存在就试下一个
    }
  }
  return null;
})();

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

ipcMain.handle('rustpin:copy-png', (_event, payload) => {
  clipboard.writeImage(nativeImage.createFromDataURL(payload.dataUrl));
  return true;
});

ipcMain.handle('rustpin:save-png', async (_event, payload) => {
  const target = await dialog.showSaveDialog(mainWindow, {
    title: '保存截图',
    defaultPath: path.join(app.getPath('pictures'), `RustPin-${Date.now()}.png`),
    filters: [{ name: 'PNG', extensions: ['png'] }],
  });
  if (target.canceled || !target.filePath) return null;
  fs.writeFileSync(target.filePath, pngBuffer(payload.dataUrl));
  return target.filePath;
});

/**
 * 原生蒙层截图：Windows 上调起 `rustpin.exe --capture-overlay`，
 * 由 RustPin 桌面版自己的 Win32 蒙层完成框选 + 标注，这里只把 PNG 读回来。
 * 其它平台会直接抛错（宿主应退回 `selectRegion` 的 HTML 蒙层）。
 */
ipcMain.handle('rustpin:capture-native-overlay', async (_event, options = {}) => {
  const api = ensureNative();
  if (typeof api.captureNativeOverlayAsync !== 'function') {
    throw new Error('当前原生模块版本不支持原生蒙层');
  }
  const hideMain = options.hideMainWindow !== false;
  if (hideMain && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.hide();
    // 让隐藏动作先落到屏幕上，否则蒙层的桌面快照里还会留下示例窗口。
    await new Promise((resolve) => setTimeout(resolve, 120));
  }

  try {
    console.log('[capture-native-overlay] invoking with appPath=', options.appPath || '(auto)');
    const result = await api.captureNativeOverlayAsync({
      appPath: options.appPath,
      output: options.output,
      copy: options.copy === true,
      snapWindows: options.snapWindows !== false,
      timeoutMs: options.timeoutMs,
    });
    console.log('[capture-native-overlay] N-API returned:', JSON.stringify(result));
    if (result.cancelled) return { cancelled: true };
    if (result.color) return { cancelled: false, color: result.color };
    if (!result.path) throw new Error(`原生蒙层没有返回 PNG（退出码 ${result.exitCode}）`);

    const dataUrl = `data:image/png;base64,${fs.readFileSync(result.path).toString('base64')}`;
    // 没指定 output 时是模块自己造的临时文件，读回来就删掉。
    if (!options.output) {
      try {
        fs.unlinkSync(result.path);
      } catch (e) {
        console.warn('[capture-native-overlay] unlinkSync failed:', result.path, e.message);
      }
    }
    const payload = {
      cancelled: false,
      dataUrl,
      width: result.width,
      height: result.height,
      x: 0,
      y: 0,
      scaleFactor: 1,
      png: true,
      nativeOverlay: true,
      appPath: result.appPath,
    };
    console.log('[capture-native-overlay] returning payload:', JSON.stringify({
      cancelled: payload.cancelled,
      width: payload.width,
      height: payload.height,
      dataUrlPrefix: dataUrl.slice(0, 40) + '...',
    }));
    return payload;
  } catch (err) {
    console.error('[capture-native-overlay] caught error:', err.message, err.stack);
    throw err;
  } finally {
    if (hideMain && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  }
});

ipcMain.handle('rustpin:select-region', async () => {
  const image = await openRegionSelector();
  return imagePayload(image);
});

// 蒙层提交：选区和标注已经在渲染进程合成为物理分辨率 PNG，
// 这里只负责写剪贴板/落盘，并把结果回传给主窗口预览。
function pngBuffer(dataUrl) {
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
}

ipcMain.handle('overlay:commit', async (_event, payload) => {
  const { action, png } = payload;
  const result = {
    dataUrl: png,
    width: payload.width,
    height: payload.height,
    x: payload.display.x + payload.x,
    y: payload.display.y + payload.y,
    scaleFactor: payload.display.scaleFactor,
    png: true,
    savedPath: null,
  };

  if (action === 'copy') {
    clipboard.writeImage(nativeImage.createFromDataURL(png));
  } else if (action === 'save') {
    const target = await dialog.showSaveDialog(mainWindow, {
      title: '保存截图',
      defaultPath: path.join(app.getPath('pictures'), `RustPin-${Date.now()}.png`),
      filters: [{ name: 'PNG', extensions: ['png'] }],
    });
    if (!target.canceled && target.filePath) {
      fs.writeFileSync(target.filePath, pngBuffer(png));
      result.savedPath = target.filePath;
    }
  }

  if (pendingSelection) {
    const { resolve } = pendingSelection;
    pendingSelection = null;
    resolve(result);
  }
  closeOverlays();
  return result;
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
