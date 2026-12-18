'use strict';

/**
 * 在真实 Electron 22 进程里验证原生模块：
 * N-API ABI 兼容性、Electron `nativeImage.createFromBitmap` 的 BGRA 直通、异步接口。
 *
 * 用法：electron test/electron-main.js（Windows/macOS 直接跑；Linux 需要 Xvfb）
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, clipboard, nativeImage } = require('electron');

const { loadNative } = require('../native');

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const native = loadNative();
  const report = {
    electron: process.versions.electron,
    node: process.versions.node,
    modules: process.versions.modules,
    backend: native.backend(),
  };

  assert.strictEqual(report.backend.napiVersion, 8, 'N-API 版本必须是 8');

  const displays = native.displays();
  assert.ok(displays.length > 0);
  report.displays = displays.map((d) => `${d.name} ${d.width}x${d.height}`);

  const image = native.captureDisplay();
  assert.strictEqual(image.data.length, image.width * image.height * 4);

  // 关键集成点：BGRA 直通 nativeImage，不经过任何通道重排。
  const bitmap = nativeImage.createFromBitmap(Buffer.from(image.data), {
    width: image.width,
    height: image.height,
    scaleFactor: image.scaleFactor,
  });
  assert.ok(!bitmap.isEmpty(), 'nativeImage 不应为空');
  const pngDataUrl = bitmap.toDataURL();
  assert.ok(pngDataUrl.startsWith('data:image/png;base64,'));
  report.dataUrlLength = pngDataUrl.length;

  clipboard.writeImage(bitmap);
  report.clipboardEmpty = clipboard.readImage().isEmpty();

  const region = await native.captureRegionAsync(image.x, image.y, 32, 32);
  assert.strictEqual(region.width, 32);
  assert.strictEqual(region.height, 32);

  const target = path.join(os.tmpdir(), `rustpin-electron-${process.pid}.png`);
  native.savePng(region, target);
  assert.ok(fs.statSync(target).size > 0);
  report.savedPng = fs.statSync(target).size;

  console.log(`[electron-smoke] OK ${JSON.stringify(report)}`);
  app.exit(0);
}).catch((err) => {
  console.error('[electron-smoke] FAILED', err);
  app.exit(1);
});
