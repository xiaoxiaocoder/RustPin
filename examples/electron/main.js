'use strict';

const fs = require('fs');
const path = require('path');
const {
  app,
  BrowserWindow,
  clipboard,
  ipcMain,
  nativeImage,
  dialog,
  screen,
} = require('electron');

const { loadNative, artifactDir, artifactExe, readBinaryArch } = require('./native');
const { ScreenshotAddon } = require('./libs/screenshot');

// 关掉 GPU 合成：这台机器上 GPU 进程会周期性 exit_code=34，渲染进程跟着挂，
// 表现为「截图完窗口没了」。示例本身不靠 GPU 出图，关掉更稳（E2E 入口也这么做）。
app.disableHardwareAcceleration();

/**
 * 找到 exe 后顺手核对一次位数：exe 与 Electron 位数不一致不会致命
 * （子进程独立于宿主架构），但和 `.node` 混用时现象会很怪，先提示一句。
 */
function noteExeArch(file) {
  const actual = readBinaryArch(file);
  if (!actual || actual === 'unknown' || actual === 'fat') return;
  if (actual !== process.arch) {
    console.warn(
      `[rustpin] rustpin.exe 是 ${actual} 产物，当前 Electron 是 ${process.arch}；` +
        '两者按架构分目录存放（artifacts/win32-ia32、artifacts/win32-x64），请确认配对正确。',
    );
  }
}

/**
 * 宿主侧默认的截图工具栏黑名单：一次性模式服务的是宿主应用，
 * 长截图 / 录屏 / 贴图 / 保存这类「接管后续会话或另弹窗口」的能力交给宿主自己处理更稳。
 *
 * 调用方显式传 `hideTools` 就按传入的来，传 `[]` 表示一个也不隐藏（全部显示）。
 */
const DEFAULT_HIDE_TOOLS = ['ocr', 'pin', 'long', 'record', 'save', 'translate'];

/**
 * 把调用方给的「隐藏工具栏按钮」参数收敛成纯字符串数组。
 *
 * 传进来的可能是 `['ocr']`、`'ocr,pin'` 或 `undefined`；这里只做归一化，键名合法性由
 * `rustpin.exe` 自己校验（未知键会被忽略并在日志里告警）。
 *
 * 语义：`undefined` 取 [`DEFAULT_HIDE_TOOLS`]；`[]`（显式空数组）表示全部显示。
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
function normalizeHideTools(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : DEFAULT_HIDE_TOOLS;
  return list
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((key) => key !== '');
}

/**
 * 原生蒙层要 spawn `rustpin.exe`，所以宿主要负责把它的路径交出去。
 *
 * 原生模块自己的解析顺序是「显式 appPath → 环境变量 RUSTPIN_APP_PATH → PATH」，
 * 开发机上 `artifacts/<平台-架构>/rustpin.exe` 通常不在 PATH 里，光靠它必然找不到。
 * 这里按「当前架构产物目录 → 老布局 → 打包布局 → 兜底扫描 → PATH」的顺序找，
 * 找到就同时写回环境变量（给别的调用方复用），并显式传给 N-API。
 *
 * 产物按架构分目录存放（`artifacts/win32-ia32/`、`artifacts/win32-x64/`），
 * 为的是让 `rustpin.exe` 与 `.node` 严格同架构配对：x64 的 exe 配 ia32 的 `.node`
 * 时，报错会以「找不到入口点」这种指不到根因的形式出现。
 *
 * @param {string} [explicit] 调用方指定的路径，最高优先级
 * @returns {{ path: string|null, searched: string[], explicitMissing?: string }}
 */
function resolveRustpinApp(explicit) {
  const searched = [];
  const repoRoot = path.resolve(__dirname, '..', '..');

  // 调用方明确给了路径就只认它：给了却不存在属于配置错误，静默换成别的
  // 可执行文件会让「找不到 exe 要报错」这类测试和现场排查都失去意义。
  if (typeof explicit === 'string' && explicit.trim()) {
    const wanted = explicit.trim();
    searched.push(wanted);
    try {
      if (fs.statSync(wanted).isFile()) {
        if (!process.env.RUSTPIN_APP_PATH) process.env.RUSTPIN_APP_PATH = wanted;
        return { path: wanted, searched };
      }
    } catch {
      // 落到下面统一报错
    }
    return { path: null, searched, explicitMissing: wanted };
  }

  const candidates = [];
  if (process.env.RUSTPIN_APP_PATH) candidates.push(process.env.RUSTPIN_APP_PATH);
  // 首选：当前架构的产物目录，保证 exe 与 .node 同架构
  candidates.push(artifactExe());
  // 兼容老布局（产物平铺在 artifacts/ 根下）
  candidates.push(
    path.join(repoRoot, 'artifacts', 'rustpin.exe'),
    path.join(repoRoot, 'target', 'release', 'rustpin.exe'),
    path.join(repoRoot, 'target', 'debug', 'rustpin.exe'),
    path.join(__dirname, '..', 'artifacts', 'rustpin.exe'),
  );
  // 打包布局：exe 与 Electron 可执行文件同级，或放在 resources 下
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'rustpin.exe'));
  try {
    candidates.push(path.join(path.dirname(app.getPath('exe')), 'rustpin.exe'));
  } catch {
    // app 还没 ready 时跳过
  }

  for (const candidate of candidates) {
    searched.push(candidate);
    try {
      if (fs.statSync(candidate).isFile()) {
        if (!process.env.RUSTPIN_APP_PATH) process.env.RUSTPIN_APP_PATH = candidate;
        noteExeArch(candidate);
        return { path: candidate, searched };
      }
    } catch {
      // 不存在就试下一个
    }
  }

  // 兜底：产物被改过名（例如 `0000…rustpin.exe`）时，按后缀在产物目录里扫一遍
  const artifactDirs = [
    artifactDir(),
    path.join(repoRoot, 'artifacts'),
    path.join(__dirname, '..', 'artifacts'),
  ];
  for (const dir of artifactDirs) {
    searched.push(path.join(dir, '*rustpin.exe'));
    try {
      const hit = fs
        .readdirSync(dir)
        .filter((name) => /rustpin\.exe$/i.test(name))
        .map((name) => path.join(dir, name))
        .find((file) => {
          try {
            return fs.statSync(file).isFile();
          } catch {
            return false;
          }
        });
      if (hit) {
        if (!process.env.RUSTPIN_APP_PATH) process.env.RUSTPIN_APP_PATH = hit;
        return { path: hit, searched };
      }
    } catch {
      // 目录不存在
    }
  }

  // 最后看一眼 PATH
  for (const dir of (process.env.PATH || '').split(';')) {
    if (!dir.trim()) continue;
    const candidate = path.join(dir, 'rustpin.exe');
    searched.push(candidate);
    try {
      if (fs.statSync(candidate).isFile()) {
        if (!process.env.RUSTPIN_APP_PATH) process.env.RUSTPIN_APP_PATH = candidate;
        return { path: candidate, searched };
      }
    } catch {
      // 继续
    }
  }

  return { path: null, searched };
}

// 启动时先探一次，把结果写进环境变量，界面上也能提前提示。
const initialRustpinApp = resolveRustpinApp();

let native = null;
let mainWindow = null;
// 第三方截图插件（libs/screenshot/screencapture.node），懒加载 + 单实例
const screenshotAddon = new ScreenshotAddon();

function ensureNative() {
  if (!native) native = loadNative();
  return native;
}

/**
 * 原生模块返回 BGRA8888，和 Electron `nativeImage.createFromBitmap` 要求的排布完全一致，
 * 因此这里不需要任何通道重排，也不经过 PNG 编解码。
 *
 * 但渲染进程拿到的 `imagePayload` 只有 `dataUrl`（像素数据没法经 IPC 高效回传），
 * 用户点“复制 / 保存”时会把这份 payload 送回来，这里必须同时接住两种形态。
 */
function toNativeImage(image) {
  if (image && typeof image === 'object' && typeof image.dataUrl === 'string') {
    return nativeImage.createFromDataURL(image.dataUrl);
  }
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

ipcMain.handle('rustpin:info', () => {
  const api = ensureNative();
  return {
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    backend: api.backend(),
    hasPermission: api.hasScreenCapturePermission(),
    rustpinApp: initialRustpinApp.path,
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
  // 渲染进程回传的是 PNG dataUrl，直接落盘；主进程本地截图才走原生 savePng。
  if (image && typeof image.dataUrl === 'string') {
    fs.writeFileSync(target.filePath, pngBuffer(image.dataUrl));
    return target.filePath;
  }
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

const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex');

// ───────────────────────── libs/screenshot 插件示例 ─────────────────────────
// 这条路和 captureNativeOverlay 是两套完全独立的实现：
//   captureNativeOverlay → 调起 rustpin.exe，标注能力来自 RustPin 桌面版；
//   screenshot:capture    → 就地加载 libs/screenshot 的 screencapture.node，
//                           标注能力来自插件自带的 Qt 窗口，结果直接落在系统剪贴板。
// 插件的 .node 是 Nan + ABI 绑定的，必须「Electron 主次版本 + 平台 + 架构」完全匹配。

ipcMain.handle('screenshot:info', () => screenshotAddon.probe());

ipcMain.handle('screenshot:capture', async (_event, options = {}) => {
  const info = screenshotAddon.probe();
  if (!info.available) {
    // 把「缺哪一份产物」原样传出去，比一句「不可用」有用得多。
    throw new Error(info.reason);
  }

  const hideMain = options.hideMainWindow !== false;
  if (hideMain && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.hide();
    // 插件会自己抓一帧桌面当底图，宿主窗口必须先真的消失。
    await new Promise((resolve) => setTimeout(resolve, 120));
  }

  try {
    console.log('[screenshot] 调起截图插件：', info.binaryPath);
    // hideWindow 是插件的第三个参数位（isHideWindow）。这里自己已经把主窗口藏了，
    // 所以传 false；否则插件会再按"隐藏宿主窗口"的方式去裁一次图。
    const outcome = await screenshotAddon.capture({
      hideWindow: Boolean(options.hideWindow),
      timeoutMs: options.timeoutMs,
    });
    console.log('[screenshot] 插件回调：', outcome.result, `${outcome.elapsedMs}ms`);
    if (outcome.result !== 'image') {
      return { cancelled: true, result: outcome.result, elapsedMs: outcome.elapsedMs };
    }

    // 插件不走返回值，而是把结果图写进系统剪贴板。
    const image = clipboard.readImage();
    if (image.isEmpty()) {
      throw new Error('插件回调说成功了，但系统剪贴板里没有图像（可能被别的程序立刻覆盖了）');
    }
    const size = image.getSize();
    const primary = screen.getPrimaryDisplay();
    // 整屏截图的物理像素宽 / 主屏 DIP 宽 ≈ 缩放比；多屏拼图时按下限 1 处理。
    const scaleFactor =
      primary.size.width > 0 ? Math.max(1, Math.round(size.width / primary.size.width)) : 1;

    return {
      cancelled: false,
      dataUrl: image.toDataURL(),
      width: size.width,
      height: size.height,
      x: 0,
      y: 0,
      scaleFactor,
      png: true,
      plugin: 'libs/screenshot',
      elapsedMs: outcome.elapsedMs,
    };
  } finally {
    if (hideMain && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  }
});

/** 只读 PNG 头：文件完整落盘（前 24 字节可读且签名正确）才算可用。 */
function isCompletePng(file) {
  try {
    if (fs.statSync(file).size < 24) return false;
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(8);
      fs.readSync(fd, head, 0, 8, 0);
      return head.equals(PNG_MAGIC);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function readPngSize(buffer) {
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error('原生蒙层返回的文件不是合法 PNG');
  }
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

/**
 * 等 PNG 落盘。`rustpin.exe` 的 `write_png` 是「先写 .part 再 rename」，
 * 所以看到目标文件且签名正确，就说明框选、标注、编码、写盘全部完成了。
 */
function waitForPng(file, timeoutMs) {
  let stopped = false;
  let timer = null;
  let settle = () => {};
  const promise = new Promise((resolve) => {
    settle = resolve;
  });
  const startedAt = Date.now();

  const tick = () => {
    if (stopped) return;
    if (isCompletePng(file)) {
      stopped = true;
      settle(true);
      return;
    }
    if (Date.now() - startedAt > timeoutMs) {
      stopped = true;
      settle(false);
      return;
    }
    timer = setTimeout(tick, 40);
  };
  timer = setTimeout(tick, 40);

  return {
    promise,
    stop() {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      settle(false);
    },
  };
}

/**
 * 原生蒙层截图：Windows 上调起 `rustpin.exe --capture-overlay`，
 * 由 RustPin 桌面版自己的 Win32 蒙层完成框选 + 标注，这里只把 PNG 读回来。
 * 其它平台会直接抛错（macOS / 信创上请用 `libs/screenshot` 插件那条链路）。
 *
 * 关键点：**不要等子进程退出再恢复主窗口**。rustpin.exe 关掉蒙层后还要释放
 * 渲染设备，实测要 3~15 秒才真正 exit；PNG 一旦落盘就代表截图结束，
 * 主窗口必须立刻回来，图片随后再贴上去。
 */
ipcMain.handle('rustpin:capture-native-overlay', async (_event, options = {}) => {
  const api = ensureNative();
  if (typeof api.captureNativeOverlayAsync !== 'function') {
    throw new Error('当前原生模块版本不支持原生蒙层');
  }
  // 排障：谁点的、传了什么。
  console.log(
    '[capture-native-overlay] ipc from',
    _event?.sender?.getURL?.() || '(unknown)',
    'options=',
    JSON.stringify(options),
  );

  // 先把 exe 找出来：这一步失败属于配置错误，必须在隐藏主窗口之前就抛，
  // 否则用户只会看到一个消失的窗口和一条后台报错。
  // 原生模块自己只认 appPath / RUSTPIN_APP_PATH / PATH，不会去猜 artifacts 目录。
  const resolved = resolveRustpinApp(options.appPath);
  if (!resolved.path) {
    throw new Error(
      (resolved.explicitMissing
        ? `找不到 rustpin.exe：调用方指定的 ${resolved.explicitMissing} 不是文件。`
        : '找不到 rustpin.exe。') +
        '\n已查找：\n  ' +
        resolved.searched.join('\n  ') +
        '\n请设置环境变量 RUSTPIN_APP_PATH，或执行 cargo build --release -p rustpin-app 生成 artifacts/rustpin.exe',
    );
  }
  console.log('[capture-native-overlay] invoking with appPath=', resolved.path);

  const hideMain = options.hideMainWindow !== false;
  const timeoutMs = options.timeoutMs || 10 * 60 * 1000;
  // 自己指定输出路径，才能盯着它判断「截图完成」；否则路径由原生模块临时生成。
  const explicitOutput = typeof options.output === 'string' && options.output.trim() !== '';
  const outputPath = explicitOutput
    ? options.output
    : path.join(app.getPath('temp'), `rustpin-overlay-${process.pid}-${Date.now()}.png`);

  if (hideMain && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.hide();
    // 让隐藏动作先落到屏幕上，否则蒙层的桌面快照里还会留下示例窗口。
    await new Promise((resolve) => setTimeout(resolve, 120));
  }

  let revealed = false;
  const pngWatcher = waitForPng(outputPath, timeoutMs + 5000);
  const revealMain = () => {
    if (revealed) return;
    revealed = true;
    pngWatcher.stop();
    if (hideMain && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  };

  const invokedAt = Date.now();
  const overlayPromise = api.captureNativeOverlayAsync({
    appPath: resolved.path,
    output: outputPath,
    copy: options.copy === true,
    snapWindows: options.snapWindows !== false,
    hideTools: normalizeHideTools(options.hideTools),
    // 蒙层里的快捷键引导在宿主集成场景默认隐藏；传 hideShortcutGuide: false
    // 才回到「跟随桌面版配置」。.node 只做显式传参：true 补 --no-guide，未传则跟随 config。
    hideShortcutGuide: options.hideShortcutGuide !== false,
    // 内置快捷键白名单与刷新按钮显隐只做显式透传：不传就不限制 / 保持显示。
    allowKeys: Array.isArray(options.allowKeys) ? options.allowKeys : undefined,
    hideRefreshBadge: options.hideRefreshBadge === true,
    timeoutMs: options.timeoutMs,
  });

  const buildPngPayload = (filePath, appPath, early) => {
    revealMain();
    const png = fs.readFileSync(filePath);
    const { width, height } = readPngSize(png);
    if (!explicitOutput) {
      try {
        fs.unlinkSync(filePath);
      } catch (e) {
        console.warn('[capture-native-overlay] unlinkSync failed:', filePath, e.message);
      }
    }
    return {
      cancelled: false,
      dataUrl: `data:image/png;base64,${png.toString('base64')}`,
      width,
      height,
      x: 0,
      y: 0,
      scaleFactor: 1,
      png: true,
      nativeOverlay: true,
      appPath: appPath || '(auto)',
      earlyReveal: early,
    };
  };

  try {
    const winner = await Promise.race([
      pngWatcher.promise.then((ready) => ({ type: ready ? 'png' : 'timeout' })),
      overlayPromise.then(
        (result) => ({ type: 'result', result }),
        (error) => ({ type: 'error', error }),
      ),
    ]);

    // 正常路径：PNG 已就绪，先恢复窗口，再把图交给渲染进程。
    if (winner.type === 'png') {
      console.log('[capture-native-overlay] PNG 就绪，耗时', Date.now() - invokedAt, 'ms');
      await new Promise((resolve) => setImmediate(resolve));
      // 子进程的收尾还在后台跑，这里只记账，不能再抛到渲染进程。
      overlayPromise.then(
        (result) => {
          console.log(
            '[capture-native-overlay] rustpin.exe 收尾完成，退出码',
            result.exitCode,
            '总耗时',
            Date.now() - invokedAt,
            'ms（窗口已提前恢复）',
          );
        },
        (err) =>
          console.warn(
            '[capture-native-overlay] 子进程收尾时以异常码结束（截图已返回，可忽略）：',
            err.message,
          ),
      );
      return buildPngPayload(outputPath, resolved.path, true);
    }

    if (winner.type === 'error') {
      // 子进程收尾时崩在 2170（STATUS_STACK_BUFFER_OVERRUN），退出码已经不可信，
      // 只认产物：有 PNG 就是成功，没有就是用户取消了。
      if (isCompletePng(outputPath)) {
        console.log('[capture-native-overlay] 退出码异常但 PNG 已落盘，按成功处理');
        return buildPngPayload(outputPath, resolved.path, true);
      }
      if (/退出码\s*2170/.test(winner.error.message)) {
        console.warn(
          '[capture-native-overlay] 子进程以 2170 结束且没有产出 PNG（收尾崩溃吃掉了取消码），按用户取消处理',
        );
        if (!explicitOutput) {
          try {
            fs.unlinkSync(outputPath);
          } catch {}
        }
        return { cancelled: true, normalizedFromExitCode: 2170 };
      }
      console.error('[capture-native-overlay] caught error:', winner.error.message);
      throw winner.error;
    }
    if (winner.type === 'timeout') {
      throw new Error('等待原生蒙层输出 PNG 超时');
    }

    const result = winner.result;
    console.log('[capture-native-overlay] N-API returned:', JSON.stringify(result));
    if (result.cancelled) return { cancelled: true };
    if (result.color) return { cancelled: false, color: result.color };
    if (!result.path) throw new Error(`原生蒙层没有返回 PNG（退出码 ${result.exitCode}）`);

    const dataUrl = `data:image/png;base64,${fs.readFileSync(result.path).toString('base64')}`;
    // 没指定 output 时是模块自己造的临时文件，读回来就删掉。
    if (!explicitOutput) {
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
      earlyReveal: false,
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
    revealMain();
  }
});

// PNG data URL → Buffer，写盘和剪贴板都走这里。
function pngBuffer(dataUrl) {
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
}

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
  // 排障：把渲染进程的 console 转到主进程 stdout（--log-renderer 时开启）。
  if (process.argv.includes('--log-renderer')) {
    mainWindow.webContents.on('console-message', (_e, level, message) => {
      console.log('[renderer-console]', message);
    });
  }
}

app.whenReady().then(() => {
  // 原生产物是按架构编译的：换了 Electron 位数（x64 ↔ ia32）就加载不了。
  // 这种情况下界面要能照常打开，让用户看到具体原因，而不是白屏退出。
  try {
    ensureNative();
  } catch (err) {
    console.error('[main] RustPin 原生模块不可用：', err.message);
  }
  createMainWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// 插件里挂着 Qt 窗口/应用对象，退出前给它一次释放机会。
app.on('will-quit', () => screenshotAddon.dispose());

module.exports = { ensureNative, toNativeImage, screenshotAddon, resolveRustpinApp };
