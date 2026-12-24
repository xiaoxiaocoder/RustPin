'use strict';

/**
 * 原生模块契约测试：只依赖 `.node`，不依赖 Electron。
 *
 * 同一份用例会被两个入口复用：
 *   - `node test/suite-native.js`      —— 纯 Node，CI 里最快的一档；
 *   - `electron test/e2e-entry.js`     —— 真 Electron 22 里再跑一遍，验证 ABI 与线程池。
 *
 * 断言口径统一为「物理像素 + BGRA8888 + 行紧密排布」，
 * 因为这是 Electron `nativeImage.createFromBitmap` 唯一不吃重排的格式。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const harness = require('./lib/harness');
const { assertBgraImage, readIhdr } = require('./lib/png');

const PLATFORM_NAMES = { win32: 'windows', darwin: 'macos', linux: 'linux' };
const ARCH_NAMES = {
  x64: 'x86_64',
  arm64: 'aarch64',
  ia32: 'x86',
  loong64: 'loongarch64',
  mips64el: 'mips64el',
  riscv64: 'riscv64',
};

module.exports = function registerNativeSuite(suite, native, options) {
  const opts = Object.assign({ soakIterations: 20 }, options || {});

  // 用例之间共享的探测结果，避免重复截同一块屏。
  let displays = [];
  let primary = null;
  let primaryImage = null;
  let fullImage = null;

  suite.test('原生产物可加载并报告版本', () => {
    const version = native.version();
    assert.ok(/^\d+\.\d+\.\d+/.test(version), `version 不是 semver：${version}`);
    assert.strictEqual(native.backend().version, version, 'backend().version 与 version() 不一致');
    return { version };
  });

  suite.test('产物文件名与二进制头里的架构一致', () => {
    // 这条守的是「32 位 Node 里跑 x64 cargo，产物被命名成 win32-ia32」那个坑：
    // 当时加载只会报 `is not a valid Win32 application`，完全看不出真正原因。
    // 产物按架构分目录后，同一目录里的 `.node` 与 `rustpin.exe` 也必须同架构。
    const { readBinaryArch, REPO_ROOT } = require('../native.js');
    const dir = path.join(REPO_ROOT, 'artifacts');
    assert.ok(fs.existsSync(dir), `artifacts 目录不存在：${dir}`);

    const found = []; // { dirName, file }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const inner = path.join(dir, entry.name);
        for (const file of fs.readdirSync(inner)) {
          if (file.endsWith('.node') || /rustpin(\.exe)?$/i.test(file)) {
            found.push({ dirName: entry.name, file, full: path.join(inner, file) });
          }
        }
      } else if (entry.name.endsWith('.node')) {
        found.push({ dirName: null, file: entry.name, full: path.join(dir, entry.name) });
      }
    }
    assert.ok(
      found.some((item) => item.file.endsWith('.node')),
      'artifacts 里没有任何 .node',
    );

    const seen = [];
    const wrong = [];
    for (const item of found) {
      const actual = readBinaryArch(item.full);
      const where = item.dirName ? `${item.dirName}/${item.file}` : item.file;
      seen.push(`${where}=${actual}`);
      if (!actual || actual === 'unknown' || actual === 'fat') continue;

      // 目录名（win32-ia32 / darwin-arm64 …）是断言架构的第二来源
      const fromDir = item.dirName ? /^[a-z0-9]+-(.+)$/.exec(item.dirName) : null;
      if (fromDir && fromDir[1] !== actual) {
        wrong.push(`${where} 位于 ${item.dirName}，实际 ${actual}`);
        continue;
      }
      const m = /rustpin\.(?:win32|darwin|linux)-(\w+)/.exec(item.file);
      if (!m) continue;
      if (m[1] !== actual) wrong.push(`${where} 声称 ${m[1]}，实际 ${actual}`);
    }
    assert.deepStrictEqual(wrong, [], `有产物的名字/目录骗人：${wrong.join('；')}`);
    return seen.join(', ');
  });

  suite.test('backend() 固定 N-API 8 且声明当前平台', () => {
    const backend = native.backend();
    assert.strictEqual(backend.napiVersion, 8, `N-API 必须是 8（Electron 22 上限），实际 ${backend.napiVersion}`);
    if (PLATFORM_NAMES[process.platform]) {
      assert.strictEqual(backend.platform, PLATFORM_NAMES[process.platform], 'platform 名称与运行平台不符');
    }
    if (ARCH_NAMES[process.arch]) {
      assert.strictEqual(backend.arch, ARCH_NAMES[process.arch], 'arch 名称与运行架构不符');
    }
    assert.strictEqual(backend.supportsDisplay, true, '当前后端应支持整屏截图');
    assert.ok(backend.name.length > 0, '后端名称不能为空');
    assert.ok(backend.notes.length > 0, '后端 notes 用于排障，不能为空');
    return backend;
  });

  suite.test('artifacts 命名与当前平台/架构一致', () => {
    const { artifactSuffix, artifactDir, REPO_ROOT } = require('../native');
    const arch = process.arch;
    let expected;
    if (process.platform === 'win32') expected = `win32-${arch}-msvc`;
    else if (process.platform === 'darwin') expected = `darwin-${arch}`;
    else expected = `linux-${arch}-gnu`;

    assert.strictEqual(artifactSuffix(), expected, 'artifactSuffix 与 napi-rs 命名规则不符');

    const artifact = path.join(artifactDir(), `rustpin.${expected}.node`);
    const legacy = path.join(REPO_ROOT, 'artifacts', `rustpin.${expected}.node`);
    const envPath = process.env.RUSTPIN_NATIVE_PATH;
    assert.ok(
      fs.existsSync(artifact) || fs.existsSync(legacy) || (envPath && fs.existsSync(envPath)),
      `没有找到可用产物：${artifact}（或老布局 ${legacy}）${envPath ? ` 或 RUSTPIN_NATIVE_PATH=${envPath}` : ''}`,
    );
    return { artifact, exists: fs.existsSync(artifact) };
  });

  suite.test('displays() 字段自洽且至少一块屏', () => {
    displays = native.displays();
    assert.ok(Array.isArray(displays) && displays.length > 0, '至少应枚举到一块屏幕');

    const seen = new Set();
    displays.forEach((display, i) => {
      assert.strictEqual(display.index, i, `显示器的 index 应是 0..n-1 连续值，第 ${i} 项为 ${display.index}`);
      assert.ok(display.width > 0 && display.height > 0, `#${i} 尺寸非法 ${display.width}x${display.height}`);
      assert.ok(display.dpi > 0, `#${i} dpi 非法 ${display.dpi}`);
      assert.ok(display.scaleFactor >= 1, `#${i} scaleFactor 非法 ${display.scaleFactor}`);
      assert.ok(
        Math.abs(display.scaleFactor - display.dpi / 96) < 0.01,
        `#${i} scaleFactor(${display.scaleFactor}) 应等于 dpi/96(${display.dpi / 96})`,
      );
      const key = `${display.x},${display.y},${display.width},${display.height}`;
      assert.ok(!seen.has(key), `#${i} 与其他显示器几何完全重叠：${key}`);
      seen.add(key);
    });

    primary = displays.find((d) => d.isPrimary);
    assert.ok(primary, '必须有一块主屏（isPrimary=true）');
    return displays.map((d) => `${d.name} ${d.width}x${d.height}@${d.x},${d.y} x${d.scaleFactor}`);
  });

  suite.test('captureDisplay() 按索引截图且尺寸与显示器一致', () => {
    for (const display of displays) {
      const image = native.captureDisplay(display.index);
      assertBgraImage(image, `captureDisplay(#${display.index})`, {
        width: display.width,
        height: display.height,
        x: display.x,
        y: display.y,
        scaleFactor: display.scaleFactor,
      });
      if (display.index === primary.index) primaryImage = image;
    }
    return `${displays.length} 块屏`;
  });

  suite.test('captureDisplay(越界索引) 明确报错而不是返回空图', () => {
    let error = null;
    try {
      native.captureDisplay(displays.length + 7);
    } catch (err) {
      error = err;
    }
    assert.ok(error, '越界索引必须抛错');
    assert.ok(String(error.message).length > 0, '错误信息不能为空');
    return error.message;
  });

  suite.test('captureAll() 覆盖整个虚拟桌面', () => {
    const minX = Math.min(...displays.map((d) => d.x));
    const minY = Math.min(...displays.map((d) => d.y));
    const maxX = Math.max(...displays.map((d) => d.x + d.width));
    const maxY = Math.max(...displays.map((d) => d.y + d.height));

    fullImage = native.captureAll();
    assertBgraImage(fullImage, 'captureAll', {
      x: minX,
      y: minY,
      width: maxX - minX,
      height: maxY - minY,
    });
    return `${fullImage.width}x${fullImage.height} @ ${fullImage.x},${fullImage.y}`;
  });

  suite.test('captureRegion() 精确裁出指定物理尺寸', () => {
    const width = 120;
    const height = 80;
    const x = primaryImage.x + Math.floor(primaryImage.width / 3);
    const y = primaryImage.y + Math.floor(primaryImage.height / 3);
    const image = native.captureRegion(x, y, width, height);
    assertBgraImage(image, 'captureRegion', { x, y, width, height });
    return `${width}x${height}`;
  });

  suite.test('captureRegion() 支持 1x1 与副屏负坐标', () => {
    const single = native.captureRegion(primaryImage.x, primaryImage.y, 1, 1);
    assertBgraImage(single, 'captureRegion 1x1', {
      x: primaryImage.x,
      y: primaryImage.y,
      width: 1,
      height: 1,
    });

    const negative = displays.find((d) => d.x < 0 || d.y < 0);
    if (!negative) return '当前只有非负坐标屏幕，跳过负坐标分支';

    const image = native.captureRegion(negative.x + 4, negative.y + 4, 8, 8);
    assertBgraImage(image, 'captureRegion 负坐标', {
      x: negative.x + 4,
      y: negative.y + 4,
      width: 8,
      height: 8,
    });
    return `${negative.name} @ ${negative.x},${negative.y}`;
  });

  suite.test('captureRegion() 空尺寸报错', () => {
    let error = null;
    try {
      native.captureRegion(primaryImage.x, primaryImage.y, 0, 10);
    } catch (err) {
      error = err;
    }
    assert.ok(error, '宽为 0 的区域必须抛错');
    return error.message;
  });

  suite.test('crop() 逐行像素与源图完全一致', () => {
    const width = 64;
    const height = 48;
    const x = primaryImage.x + 10;
    const y = primaryImage.y + 20;
    const cropped = native.crop(primaryImage, x, y, width, height);
    assertBgraImage(cropped, 'crop', { x, y, width, height });

    const expected = Buffer.alloc(width * height * 4);
    const srcX = x - primaryImage.x;
    const srcY = y - primaryImage.y;
    for (let row = 0; row < height; row += 1) {
      const srcOffset = ((srcY + row) * primaryImage.width + srcX) * 4;
      primaryImage.data.copy(expected, row * width * 4, srcOffset, srcOffset + width * 4);
    }
    assert.ok(cropped.data.equals(expected), 'crop 结果与源图对应区域像素不一致（行跨距/坐标换算有误）');
    return `${width}x${height}`;
  });

  suite.test('crop() 与图像不相交时报错', () => {
    let error = null;
    try {
      native.crop(primaryImage, primaryImage.x + primaryImage.width + 100, primaryImage.y, 10, 10);
    } catch (err) {
      error = err;
    }
    assert.ok(error, '不相交的 crop 必须抛错');
    assert.ok(/intersect|相交/i.test(error.message), `错误信息应说明不相交，实际：${error.message}`);
    return error.message;
  });

  suite.test('encodePng() 输出合法 PNG 且 IHDR 尺寸正确', () => {
    const width = 96;
    const height = 54;
    const image = native.captureRegion(primaryImage.x, primaryImage.y, width, height);
    const png = Buffer.from(native.encodePng(image));
    assert.deepStrictEqual(readIhdr(png), { width, height });
    assert.ok(png.length > 100, `PNG 体积异常：${png.length}B`);
    return `${png.length}B`;
  });

  suite.test('savePng() 落盘并自动创建父目录', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rustpin-save-'));
    const target = path.join(dir, 'deep', 'nested', 'shot.png');
    const width = 40;
    const height = 30;
    try {
      const image = native.captureRegion(primaryImage.x, primaryImage.y, width, height);
      const returned = native.savePng(image, target);
      assert.strictEqual(returned, target, 'savePng 应回传落盘路径');
      assert.ok(fs.existsSync(target), `文件未生成：${target}`);
      const png = fs.readFileSync(target);
      assert.deepStrictEqual(readIhdr(png), { width, height });
      return `${png.length}B`;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  suite.test('异步接口返回 Promise 且结果与同步一致', async () => {
    const pending = native.captureDisplayAsync(primary.index);
    assert.strictEqual(typeof pending.then, 'function', 'captureDisplayAsync 应返回 Promise');
    const asyncImage = await pending;
    assertBgraImage(asyncImage, 'captureDisplayAsync', {
      width: primaryImage.width,
      height: primaryImage.height,
      x: primaryImage.x,
      y: primaryImage.y,
    });

    const asyncRegion = await native.captureRegionAsync(primaryImage.x + 2, primaryImage.y + 2, 32, 32);
    assertBgraImage(asyncRegion, 'captureRegionAsync', { width: 32, height: 32 });

    const asyncAll = await native.captureAllAsync();
    assertBgraImage(asyncAll, 'captureAllAsync', {
      width: fullImage.width,
      height: fullImage.height,
      x: fullImage.x,
      y: fullImage.y,
    });
    return 'display / region / all';
  });

  suite.test('异步接口的错误能以 reject 传出', async () => {
    let error = null;
    try {
      await native.captureRegionAsync(primaryImage.x, primaryImage.y, 0, 0);
    } catch (err) {
      error = err;
    }
    assert.ok(error, '空尺寸的异步截图必须 reject');
    return error.message;
  });

  suite.test('无效窗口 id 抛错而不是崩溃', () => {
    if (!native.backend().supportsWindow) return '当前后端不支持窗口截图，跳过';
    let error = null;
    try {
      native.captureWindow(-1);
    } catch (err) {
      error = err;
    }
    assert.ok(error, '无效窗口 id 必须抛错');
    return error.message;
  });

  suite.test(`连续 ${opts.soakIterations} 次整屏截图保持稳定`, () => {
    const rssBefore = process.memoryUsage().rss;
    let last = null;
    for (let i = 0; i < opts.soakIterations; i += 1) {
      last = native.captureDisplay(primary.index);
      assert.strictEqual(last.data.length, last.width * last.height * 4, `第 ${i + 1} 次截图数据长度异常`);
    }
    const growthMb = (process.memoryUsage().rss - rssBefore) / 1024 / 1024;
    assert.ok(growthMb < 512, `重复截图后 RSS 增长 ${growthMb.toFixed(1)}MB，疑似泄漏`);
    return `RSS +${growthMb.toFixed(1)}MB`;
  });

  // ── libs/screenshot 插件适配层（不加载 .node，纯逻辑） ──────────────────
  suite.test('截图插件：产物目录按 Electron 主次版本 + 平台 + 架构拼', () => {
    const { ScreenshotAddon } = require('../libs/screenshot');
    const cases = [
      [{ electronVersion: '22.3.27', platform: 'win32', arch: 'ia32' }, 'electron-v22.3-win32-ia32'],
      [{ electronVersion: '22.3.27', platform: 'darwin', arch: 'arm64' }, 'electron-v22.3-darwin-arm64'],
      [{ electronVersion: '22.3.27', platform: 'darwin', arch: 'x64' }, 'electron-v22.3-darwin-x64'],
      [{ electronVersion: '25.1.0', platform: 'linux', arch: 'loong64' }, 'electron-v25.1-linux-loong64'],
    ];
    for (const [options, expected] of cases) {
      const addon = new ScreenshotAddon(Object.assign({ rootDir: '/tmp/rs' }, options));
      assert.strictEqual(addon.folderName, expected, `目录名应为 ${expected}`);
      assert.ok(
        addon.resolveBinaryPath().replace(/\\/g, '/').endsWith(`${expected}/screencapture.node`),
        `产物路径不对：${addon.resolveBinaryPath()}`,
      );
    }
    return `${cases.length} 种组合`;
  });

  suite.test('截图插件：probe() 报出现有产物并说明缺哪个', () => {
    const { ScreenshotAddon } = require('../libs/screenshot');
    const libDir = path.join(__dirname, '..', 'libs', 'screenshot');
    const bundles = fs
      .readdirSync(libDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith('electron-v'))
      .map((e) => e.name)
      .sort();

    // 故意挑一个一定没有产物的架构：既验证 available=false，又验证文案。
    const addon = new ScreenshotAddon({
      rootDir: libDir,
      electronVersion: '22.3.27',
      platform: 'win32',
      arch: 'x64',
    });
    const info = addon.probe();
    assert.strictEqual(info.available, false, '仓库里不应有 win32-x64 的产物');
    assert.deepStrictEqual(info.bundles, bundles, 'bundles 应等于目录里实际存在的产物');
    assert.ok(info.reason.includes('electron-v22.3-win32-x64'), `说明里应点名缺失目录：${info.reason}`);
    assert.ok(info.reason.includes('screencapture.node'), '说明里应点名缺失文件');
    assert.throws(() => addon.load(), /screencapture\.node/, 'load() 应抛出带文件的错误');
    return `${bundles.length} 份产物`;
  });

  suite.test('截图插件：capture() 串行保护与超时兜底', async () => {
    const { ScreenshotAddon } = require('../libs/screenshot');
    let calls = 0;
    // 注入一个永不回调的假插件，验证 busy 保护与 timeout 兜底（不依赖真实 .node）。
    const addon = new ScreenshotAddon({
      captureFactory: () => ({
        screenCapture() {
          calls += 1;
        },
      }),
    });

    const first = addon.capture({ timeoutMs: 120 });
    await assert.rejects(() => addon.capture({ timeoutMs: 120 }), /不能并发调用/);
    await assert.rejects(() => first, /没有回调/);
    assert.strictEqual(calls, 1, '假插件只应被调起一次');

    // 回调正常返回 'image' 时，结果原样带出并带上耗时。
    // 重点守签名：必须三个参数（name, isHideWindow, callback），少传一个就没回调。
    let seenArgs = null;
    const okAddon = new ScreenshotAddon({
      captureFactory: () => ({
        screenCapture(...args) {
          seenArgs = args;
          const cb = args[2];
          assert.strictEqual(typeof cb, 'function', '回调必须在第三个参数位');
          assert.strictEqual(args[0], '', '示例里固定传空串');
          assert.strictEqual(typeof args[1], 'boolean', '第二个参数必须是布尔');
          setImmediate(() => cb('image'));
        },
      }),
    });
    const outcome = await okAddon.capture({ timeoutMs: 2000 });
    assert.strictEqual(outcome.result, 'image');
    assert.ok(outcome.elapsedMs >= 0, 'elapsedMs 应该是非负数');
    assert.strictEqual(seenArgs.length, 3, '只能传三个参数');
    assert.strictEqual(seenArgs[1], false, '默认 hideWindow 为 false');

    // 启动守卫：几秒内连抓屏都没有 → 直接失败，别让用户干等
    const deadAddon = new ScreenshotAddon({
      captureFactory: () => ({
        screenCapture() {},
        getImage() {
          return null;
        },
      }),
    });
    await assert.rejects(
      () => deadAddon.capture({ timeoutMs: 5000, startGuardMs: 100 }),
      /没有抓屏/,
      '抓屏都没发生时应该被启动守卫拦下',
    );

    // 抓过屏但回调不来 → 超时文案要带现场证据（尺寸），方便排障
    const stuckAddon = new ScreenshotAddon({
      captureFactory: () => ({
        screenCapture() {},
        getImage() {
          return { width: 1920, height: 1080 };
        },
      }),
    });
    await assert.rejects(
      () => stuckAddon.capture({ timeoutMs: 150, startGuardMs: 0 }),
      /抓过屏.*1920×1080/,
      '卡住时应把最近一次抓屏尺寸写进错误里',
    );

    return `1 次调用，耗时 ${outcome.elapsedMs}ms；守卫与超时文案正常`;
  });
};

/** 纯 Node 入口：`node test/suite-native.js [--report out.json]` */
if (require.main === module) {
  const args = harness.parseArgs(process.argv.slice(2));
  const reportPath = typeof args.report === 'string' ? path.resolve(args.report) : '';
  const suite = harness.createSuite({ title: 'RustPin 原生模块契约', timeout: 45000 });

  let native;
  try {
    native = require('../native').loadNative();
  } catch (err) {
    console.error('[contract] 无法加载原生产物：', err.message);
    process.exit(1);
  }

  module.exports(suite, native, { soakIterations: 20 });

  suite
    .run()
    .then((summary) => {
      harness.writeSuiteReport(
        reportPath,
        {
          suite: 'native',
          title: suite.config.title,
          startedAt: new Date().toISOString(),
          node: process.versions.node,
          modules: process.versions.modules,
          platform: process.platform,
          arch: process.arch,
          nativeVersion: native.version(),
          backend: native.backend(),
          displays: native.displays(),
        },
        summary,
      );
      if (reportPath) console.log(`[contract] 报告：${reportPath}`);
      process.exit(summary.failed > 0 ? 1 : 0);
    })
    .catch((err) => {
      console.error('[contract] 运行器异常：', err);
      process.exit(1);
    });
}
