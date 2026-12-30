'use strict';

/**
 * Electron 集成测试入口：跑在 `electron test/e2e-entry.js` 里。
 *
 * 它载入的是**真实的** `main.js`（IPC handler、主窗口、蒙层逻辑全都来自示例本体），
 * 然后依次执行：
 *   1. 原生契约套件（同一份用例在 Electron 里再跑一遍，验证 ABI 与线程池）；
 *   2. Electron 集成套件（preload / IPC / 剪贴板 / 落盘 / UI / 降级）。
 *
 * 用法：
 *   electron test/e2e-entry.js
 *   electron test/e2e-entry.js --report test/reports/electron.json
 *   RUSTPIN_TEST_FILTER=剪贴板 electron test/e2e-entry.js
 */

const path = require('path');
const { app, BrowserWindow, clipboard, dialog, nativeImage, screen } = require('electron');

const harness = require('./lib/harness');

// 无 GPU 的机器/远程桌面上更稳定，也避免截图里混进合成器噪声。
app.disableHardwareAcceleration();

const args = harness.parseArgs(process.argv.slice(2));
const reportPath = typeof args.report === 'string' ? path.resolve(args.report) : '';

// 载入真实应用：它会注册全部 ipcMain.handle，并在 whenReady 时创建主窗口。
require('../main.js');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() > deadline) {
      throw new Error(`等待「${label}」超时（${timeoutMs}ms）${lastError ? `：${lastError.message}` : ''}`);
    }
    await delay(100);
  }
}

async function main() {
  const win = await waitFor(() => BrowserWindow.getAllWindows()[0], 20000, '主窗口创建');
  await waitFor(() => win.webContents && !win.webContents.isLoading(), 20000, '渲染进程加载完成');

  const { loadNative } = require('../native');
  const native = loadNative();

  const suite = harness.createSuite({
    title: 'RustPin Electron 集成 E2E',
    timeout: 45000,
  });

  require('./suite-native')(suite, native, { soakIterations: 5 });
  require('./suite-electron')(suite, {
    app,
    win,
    native,
    screen,
    clipboard,
    nativeImage,
    dialog,
    BrowserWindow,
  });

  const summary = await suite.run();
  harness.writeSuiteReport(reportPath, {
    suite: 'electron',
    title: suite.config.title,
    startedAt: new Date().toISOString(),
    appVersion: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
    modules: process.versions.modules,
    platform: process.platform,
    arch: process.arch,
    nativeVersion: native.version(),
    backend: native.backend(),
    displays: native.displays(),
  }, summary);

  if (reportPath) console.log(`[e2e] 报告：${reportPath}`);
  app.exit(summary.failed > 0 ? 1 : 0);
}

app.whenReady().then(main).catch((err) => {
  console.error('[e2e] 启动失败：', err);
  if (reportPath) {
    try {
      harness.writeSuiteReport(reportPath, {
        suite: 'electron',
        title: 'RustPin Electron 集成 E2E',
        startedAt: new Date().toISOString(),
        electron: process.versions.electron,
        node: process.versions.node,
        platform: process.platform,
        arch: process.arch,
      }, harness.summarize([
        { name: '启动 Electron 并加载示例', status: 'failed', durationMs: 0, error: { message: err.message, stack: err.stack } },
      ], 0));
    } catch (writeError) {
      console.error('[e2e] 报告写入失败：', writeError);
    }
  }
  app.exit(1);
});
