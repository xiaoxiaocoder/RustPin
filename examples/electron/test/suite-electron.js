'use strict';

/**
 * Electron 集成测试：跑在真实 Electron 22 主进程里，驱动的是 `main.js` 真实注册的
 * IPC handler 与 `renderer/` 真实界面，而不是另起一套 mock。
 *
 * 覆盖三层：
 *   1. 契约层：preload 暴露什么、IPC 返回什么、错误怎么传；
 *   2. 数据层：BGRA→nativeImage 零重排、已知颜色的通道顺序、PNG 落盘尺寸；
 *   3. 交互层：主窗口按钮点击、框选蒙层的打开/取消清理、原生蒙层失败后的降级。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { readIhdr } = require('./lib/png');
const { buildStubOverlay } = require('./lib/stub-overlay');

const EXPECTED_BRIDGE = [
  'captureAll',
  'captureDisplay',
  'captureNativeOverlay',
  'captureRegion',
  'copy',
  'copyPng',
  'displays',
  'info',
  'save',
  'savePng',
];

const EXPECTED_SCREENSHOT_BRIDGE = ['capture', 'info'];

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function poll(check, timeoutMs, message, intervalMs) {
  const deadline = Date.now() + timeoutMs;
  const step = intervalMs || 100;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    if (await check()) return true;
    if (Date.now() > deadline) throw new Error(message);
    // eslint-disable-next-line no-await-in-loop
    await delay(step);
  }
}

module.exports = function registerElectronSuite(suite, ctx) {
  const { app, win, native, screen, clipboard, nativeImage, dialog, BrowserWindow } = ctx;

  const evaluate = (code) => win.webContents.executeJavaScript(code, true);
  const primary = native.displays().find((d) => d.isPrimary);

  suite.test('主窗口已加载示例界面', async () => {
    assert.ok(win && !win.isDestroyed(), '主窗口不存在');
    const url = win.webContents.getURL();
    assert.ok(url.endsWith('/renderer/index.html'), `主窗口加载的不是示例页面：${url}`);
    const title = await evaluate('document.title');
    assert.ok(title.includes('RustPin'), `页面标题异常：${title}`);
    return title;
  });

  suite.test('preload 只暴露两个桥，不泄漏 Node 能力', async () => {
    const surface = await evaluate(`(() => ({
      keys: Object.keys(window.rustpin).sort(),
      screenshotKeys: Object.keys(window.rustpinScreenshot).sort(),
      legacyOverlay: typeof window.rustpinOverlay,
      requireType: typeof window.require,
      processType: typeof window.process,
      moduleType: typeof window.module,
      globalType: typeof window.global,
    }))()`);

    assert.deepStrictEqual(surface.keys, EXPECTED_BRIDGE, 'preload 暴露的 API 与约定不一致');
    assert.deepStrictEqual(
      surface.screenshotKeys,
      EXPECTED_SCREENSHOT_BRIDGE,
      '截图插件的桥与约定不一致',
    );
    assert.strictEqual(surface.legacyOverlay, 'undefined', 'HTML 蒙层的桥应该已经移除');
    assert.strictEqual(surface.requireType, 'undefined', 'contextIsolation 下不应有 window.require');
    assert.strictEqual(surface.moduleType, 'undefined', '不应暴露 CommonJS module');
    assert.strictEqual(surface.processType, 'undefined', '不应暴露 window.process');
    return `${surface.keys.length} + ${surface.screenshotKeys.length} 个 API`;
  });

  suite.test('rustpin:info 返回 Electron 与后端信息', async () => {
    const info = await evaluate('window.rustpin.info()');
    assert.strictEqual(info.electron, process.versions.electron, 'Electron 版本不一致');
    assert.strictEqual(info.node, process.versions.node, 'Node 版本不一致');
    assert.strictEqual(info.backend.napiVersion, 8, 'N-API 版本必须是 8');
    assert.strictEqual(info.backend.name, native.backend().name, '后端名称不一致');
    assert.strictEqual(info.hasPermission, true, 'Windows / Linux 不应报告缺少屏幕录制权限');
    assert.strictEqual(info.version, app.getVersion(), '应用版本不一致');
    return `Electron ${info.electron} / Node ${info.node} / ${info.backend.name}`;
  });

  suite.test('rustpin:displays 与原生枚举完全一致', async () => {
    const viaIpc = await evaluate('window.rustpin.displays()');
    assert.deepStrictEqual(viaIpc, JSON.parse(JSON.stringify(native.displays())), 'IPC 与原生枚举结果不一致');
    return `${viaIpc.length} 块屏`;
  });

  suite.test('rustpin:capture-display 返回可直接上屏的 data URL', async () => {
    const payload = await evaluate(`window.rustpin.captureDisplay(${primary.index})`);
    assert.strictEqual(payload.width, primary.width, '宽度与主屏不一致');
    assert.strictEqual(payload.height, primary.height, '高度与主屏不一致');
    assert.strictEqual(payload.x, primary.x);
    assert.strictEqual(payload.y, primary.y);
    assert.strictEqual(payload.scaleFactor, primary.scaleFactor);
    assert.ok(payload.dataUrl.startsWith('data:image/png;base64,'), 'dataUrl 前缀不对');

    const png = Buffer.from(payload.dataUrl.slice(payload.dataUrl.indexOf(',') + 1), 'base64');
    assert.deepStrictEqual(readIhdr(png), { width: primary.width, height: primary.height });
    return `${primary.width}x${primary.height}, ${(png.length / 1024).toFixed(0)}KB PNG`;
  });

  suite.test('rustpin:capture-region 尺寸精确', async () => {
    const rect = { x: primary.x + 40, y: primary.y + 30, width: 160, height: 100 };
    const payload = await evaluate(`window.rustpin.captureRegion(${JSON.stringify(rect)})`);
    assert.deepStrictEqual(
      { x: payload.x, y: payload.y, width: payload.width, height: payload.height },
      rect,
      '区域截图的坐标/尺寸被改写',
    );
    const png = Buffer.from(payload.dataUrl.split(',')[1], 'base64');
    assert.deepStrictEqual(readIhdr(png), { width: 160, height: 100 });
    return '160x100';
  });

  suite.test('BGRA 直通：已知颜色窗口的通道顺序正确', async () => {
    const display = screen.getPrimaryDisplay();
    if (display.bounds.x !== 0 || display.bounds.y !== 0) return '主屏原点不是 (0,0)，DIP→物理像素无可靠映射，跳过';

    // Electron 是 per-monitor DPI aware 的：主屏 DIP×scale 就是物理像素，
    // 只要探针窗口完全落在主屏内，混合 DPI 也不影响换算。
    const scale = display.scaleFactor;
    const physical = native.displays().find((d) => d.isPrimary);
    const expectedWidth = Math.round(display.bounds.width * scale);
    if (Math.abs(expectedWidth - physical.width) > 2) {
      return `主屏 DIP×${scale}=${expectedWidth} 与物理 ${physical.width} 不一致，跳过`;
    }

    const dipX = 120;
    const dipY = 120;
    const dipW = 360;
    const dipH = 240;
    if (dipX + dipW > display.bounds.width || dipY + dipH > display.bounds.height) {
      return '主屏太小放不下探针窗口，跳过';
    }

    const probe = new BrowserWindow({
      x: dipX,
      y: dipY,
      width: dipW,
      height: dipH,
      frame: false,
      show: false,
      resizable: false,
      movable: false,
      skipTaskbar: true,
      backgroundColor: '#112233',
      webPreferences: { contextIsolation: true, nodeIntegration: false },
    });

    try {
      await probe.loadURL('data:text/html,<body style="margin:0;background:%23112233"></body>');
      probe.setAlwaysOnTop(true, 'screen-saver');
      probe.showInactive();
      await delay(250);

      const bounds = probe.getBounds();
      const cx = Math.round((bounds.x + bounds.width / 2) * scale);
      const cy = Math.round((bounds.y + bounds.height / 2) * scale);

      let actual = null;
      const deadline = Date.now() + 4000;
      for (;;) {
        const image = native.captureRegion(cx, cy, 1, 1);
        actual = Array.from(image.data);
        if (actual[0] === 0x33 && actual[1] === 0x22 && actual[2] === 0x11) break;
        if (Date.now() > deadline) {
          throw new Error(
            `#112233 窗口在 (${cx},${cy})（DIP ${bounds.x},${bounds.y} ×${scale}）的像素应为 [B,G,R]=[51,34,17]，实际 [${actual.join(',')}]`,
          );
        }
        await delay(150);
      }
      assert.ok(actual[3] === 255 || actual[3] === 0, `alpha 异常：${actual[3]}`);
      return `BGR=[${actual.slice(0, 3).join(',')}] @ ${cx},${cy}`;
    } finally {
      if (!probe.isDestroyed()) probe.destroy();
    }
  });

  suite.test('nativeImage.createFromBitmap 直通且可编码 PNG', () => {
    const image = native.captureRegion(primary.x, primary.y, 200, 150);
    const bitmap = nativeImage.createFromBitmap(Buffer.from(image.data), {
      width: image.width,
      height: image.height,
      scaleFactor: image.scaleFactor,
    });
    assert.ok(!bitmap.isEmpty(), 'nativeImage 不应为空');
    const size = bitmap.getSize();
    assert.strictEqual(size.width, Math.round(200 / image.scaleFactor), `nativeImage 宽度异常：${size.width}`);
    assert.strictEqual(size.height, Math.round(150 / image.scaleFactor), 'nativeImage 高度异常');

    const png = bitmap.toPNG();
    assert.deepStrictEqual(readIhdr(png), { width: 200, height: 150 });
    return `${png.length}B`;
  });

  suite.test('rustpin:copy 把截图写入剪贴板', async () => {
    const size = await evaluate(`(async () => {
      const img = await window.rustpin.captureRegion({ x: ${primary.x + 5}, y: ${primary.y + 5}, width: 96, height: 64 });
      const ok = await window.rustpin.copy(img);
      return ok ? { width: img.width, height: img.height } : null;
    })()`);
    assert.ok(size, 'copy 应返回 true');
    const clipboardImage = clipboard.readImage();
    assert.ok(!clipboardImage.isEmpty(), '剪贴板里没有图像');
    const actual = clipboardImage.getSize();
    assert.strictEqual(actual.width, size.width, `剪贴板图像宽度 ${actual.width} != ${size.width}`);
    assert.strictEqual(actual.height, size.height, `剪贴板图像高度 ${actual.height} != ${size.height}`);
    return `${actual.width}x${actual.height}`;
  });

  suite.test('rustpin:save 走保存对话框并按区域尺寸落盘', async () => {
    const target = path.join(os.tmpdir(), `rustpin-e2e-save-${process.pid}.png`);
    const original = dialog.showSaveDialog;
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
    try {
      const saved = await evaluate(`(async () => {
        const img = await window.rustpin.captureRegion({ x: ${primary.x}, y: ${primary.y}, width: 110, height: 70 });
        return window.rustpin.save(img);
      })()`);
      assert.strictEqual(saved, target, `save 返回路径异常：${saved}`);
      const png = fs.readFileSync(target);
      assert.deepStrictEqual(readIhdr(png), { width: 110, height: 70 });
      return `${png.length}B`;
    } finally {
      dialog.showSaveDialog = original;
      fs.rmSync(target, { force: true });
    }
  });

  suite.test('rustpin:save-png 直接落盘 PNG', async () => {
    const target = path.join(os.tmpdir(), `rustpin-e2e-savepng-${process.pid}.png`);
    const original = dialog.showSaveDialog;
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
    try {
      const saved = await evaluate(`(async () => {
        const img = await window.rustpin.captureRegion({ x: ${primary.x + 2}, y: ${primary.y + 2}, width: 84, height: 52 });
        return window.rustpin.savePng(img);
      })()`);
      assert.strictEqual(saved, target);
      assert.deepStrictEqual(readIhdr(fs.readFileSync(target)), { width: 84, height: 52 });
      return '84x52';
    } finally {
      dialog.showSaveDialog = original;
      fs.rmSync(target, { force: true });
    }
  });

  suite.test('screenshot:info 指向本机该用的插件产物', async () => {
    const info = await evaluate('window.rustpinScreenshot.info()');
    const expectedFolder = `electron-v${process.versions.electron.split('.').slice(0, 2).join('.')}-${process.platform}-${process.arch}`;

    assert.strictEqual(info.folderName, expectedFolder, `目录名应为 ${expectedFolder}，实际 ${info.folderName}`);
    assert.strictEqual(info.platform, process.platform);
    assert.strictEqual(info.arch, process.arch);
    assert.ok(
      info.binaryPath.endsWith(`${expectedFolder}\\screencapture.node`) ||
        info.binaryPath.endsWith(`${expectedFolder}/screencapture.node`),
      `产物路径不对：${info.binaryPath}`,
    );
    assert.strictEqual(
      info.available,
      fs.existsSync(info.binaryPath),
      'available 应该和文件系统一致',
    );
    assert.ok(Array.isArray(info.bundles) && info.bundles.length > 0, 'bundles 应列出仓库自带的产物');
    assert.ok(
      info.bundles.every((name) => name.startsWith('electron-v')),
      `bundles 内容不像产物目录：${info.bundles.join(', ')}`,
    );
    if (!info.available) {
      assert.ok(/screencapture\.node/.test(info.reason), `不可用时应说明缺哪个文件：${info.reason}`);
    }
    return `${info.folderName} ${info.available ? '可用' : '缺产物'}，自带 ${info.bundles.length} 份`;
  });

  suite.test('screenshot:capture 缺产物时报错可照做，且主窗口恢复', async () => {
    const info = await evaluate('window.rustpinScreenshot.info()');
    if (info.available) {
      return `本机有 ${info.folderName} 产物，跳过「缺产物」用例`;
    }

    const message = await evaluate(`(async () => {
      try {
        await window.rustpinScreenshot.capture({ hideMainWindow: false });
        return null;
      } catch (err) {
        return String(err && err.message ? err.message : err);
      }
    })()`);

    assert.ok(message, '缺产物时应该 reject，而不是静默返回');
    assert.ok(message.includes(info.folderName), `报错应点名缺失的目录，实际：${message}`);
    assert.ok(/screencapture\.node/.test(message), `报错应点名缺失的文件，实际：${message}`);
    assert.ok(/electron/i.test(message), `报错应解释是按 Electron 版本编译的，实际：${message}`);
    await delay(150);
    assert.ok(win.isVisible(), '失败后主窗口必须仍然可见');
    return '缺产物的报错文案完整';
  });

  suite.test('captureNativeOverlay 找不到 rustpin.exe 时明确报错并恢复主窗口', async () => {
    if (process.platform !== 'win32') return '原生蒙层只在 Windows 可用，跳过';
    const missing = 'C:\\rustpin-e2e-missing\\rustpin.exe';
    const message = await evaluate(`(async () => {
      try {
        await window.rustpin.captureNativeOverlay({ appPath: ${JSON.stringify(missing)} });
        return null;
      } catch (err) {
        return String(err && err.message ? err.message : err);
      }
    })()`);

    assert.ok(message, '应该 reject 而不是静默成功');
    assert.ok(/启动|找不到/.test(message), `错误信息应说明启动失败/找不到可执行文件，实际：${message}`);
    await delay(200);
    assert.ok(win.isVisible(), '失败后主窗口必须恢复显示');
    const alive = await evaluate('1 + 1');
    assert.strictEqual(alive, 2, '主进程在异常后应仍可用');
    return message;
  });

  suite.test('原生蒙层：PNG 落盘即恢复主窗口，不等子进程退出', async () => {
    if (process.platform !== 'win32') return '原生蒙层只在 Windows 可用，跳过';
    const stub = buildStubOverlay();
    if (!stub) return '没有 csc.exe，无法编译桩进程，跳过';

    // 桩进程写出 2x2 PNG 后会 sleep 5s 才退出，模拟真实 rustpin.exe 的慢收尾。
    const result = await evaluate(`(async () => {
      const t0 = performance.now();
      const payload = await window.rustpin.captureNativeOverlay({
        appPath: ${JSON.stringify(stub)},
      });
      return {
        elapsed: Math.round(performance.now() - t0),
        earlyReveal: payload.earlyReveal === true,
        width: payload.width,
        height: payload.height,
        prefix: String(payload.dataUrl).slice(0, 22),
      };
    })()`);

    assert.strictEqual(result.width, 2, `宽应为 2，实际 ${result.width}`);
    assert.strictEqual(result.height, 2, `高应为 2，实际 ${result.height}`);
    assert.ok(result.prefix.startsWith('data:image/png'), `返回的不是 PNG：${result.prefix}`);
    assert.ok(result.earlyReveal, '应走「PNG 落盘即返回」的快速路径（earlyReveal）');
    assert.ok(
      result.elapsed < 3000,
      `桩进程要睡 5s 才退出，若返回耗时 ${result.elapsed}ms 说明仍在等子进程`,
    );
    assert.ok(win.isVisible(), '返回时主窗口必须已经恢复显示');
    return `${result.elapsed}ms 返回，窗口已恢复`;
  });

  suite.test('原生蒙层：上一次子进程还在收尾时，下一次截图照样能出图', async () => {
    if (process.platform !== 'win32') return '原生蒙层只在 Windows 可用，跳过';
    const stub = buildStubOverlay();
    if (!stub) return '没有 csc.exe，无法编译桩进程，跳过';

    const result = await evaluate(`(async () => {
      const call = async () => {
        const t0 = performance.now();
        const payload = await window.rustpin.captureNativeOverlay({
          appPath: ${JSON.stringify(stub)},
        });
        return { ms: Math.round(performance.now() - t0), w: payload.width };
      };
      const first = await call();
      const second = await call();
      return { first, second };
    })()`);

    assert.strictEqual(result.first.w, 2, `第一次宽度异常：${result.first.w}`);
    assert.strictEqual(result.second.w, 2, `第二次宽度异常：${result.second.w}`);
    assert.ok(result.second.ms < 3000, `第二次耗时 ${result.second.ms}ms，仍在等子进程退出`);
    return `第一次 ${result.first.ms}ms / 第二次 ${result.second.ms}ms`;
  });

  suite.test('UI：点击“主屏整屏”后预览可见', async () => {
    await evaluate(`document.getElementById('btn-primary').click()`);
    await poll(
      async () => (await evaluate(`document.getElementById('preview').style.display`)) === 'block',
      20000,
      '点击后预览区域没有显示截图',
    );
    const sizeText = await evaluate(`document.getElementById('size').textContent`);
    assert.ok(sizeText.includes('×'), `尺寸文案异常：${sizeText}`);
    const src = await evaluate(`document.getElementById('preview').src.slice(0, 30)`);
    assert.ok(src.startsWith('data:image/png;base64'), `预览图不是 PNG data URL：${src}`);
    const info = await evaluate(`document.getElementById('info').textContent`);
    assert.ok(info.includes('Electron'), `顶部信息栏未初始化：${info}`);
    return sizeText;
  });

  suite.test('UI：复制按钮给出状态反馈', async () => {
    await evaluate(`document.getElementById('btn-copy').click()`);
    await poll(
      async () => (await evaluate(`document.getElementById('size').textContent`)).includes('已复制'),
      15000,
      '点击复制后状态文案没有更新（说明 copy 通道失败）',
    );
    assert.ok(!clipboard.readImage().isEmpty(), '剪贴板里没有图像');
    return '已复制到剪贴板';
  });
};
