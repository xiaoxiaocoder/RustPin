'use strict';

/**
 * `libs/screenshot` 适配层。
 *
 * 这里放的是别人编译好的 `screencapture.node`（Qt 5.12 写的整屏截图 + 标注窗口），
 * 只认「Electron 版本 + 平台 + 架构」三者完全匹配的产物，目录约定是：
 *
 *   libs/screenshot/electron-v<Electron 主次版本>-<platform>-<arch>/screencapture.node
 *   e.g. electron-v22.3-win32-ia32 / electron-v22.3-darwin-arm64
 *
 * 原始代码（`screenshot.main.js` / `screenshot.render.js`）是某个项目内部的模块，
 * 依赖 `../../utils.js`、`../../config`、`BrowserWindow.mainWindow` 等宿主私有能力，
 * 直接照抄过来跑不起来；所以这里只保留它的核心用法：
 *
 *   const instance = new capture.Main();
 *   instance.screenCapture('', (result) => {
 *     // result === 'image' 表示成功，此时图已经在系统剪贴板里
 *   });
 *
 * 这个文件刻意不 require('electron')，方便在纯 Node 下做单测。
 */

const fs = require('fs');
const path = require('path');

/** `22.3.27` → `22.3`：目录名只带主次版本。 */
function majorMinor(version) {
  const parts = String(version || '').split('.');
  if (parts.length < 2) return String(version || '');
  return `${parts[0]}.${parts[1]}`;
}

class ScreenshotAddon {
  /**
   * @param {object} [options]
   * @param {string} [options.rootDir]       产物根目录，默认就是本文件所在目录
   * @param {string} [options.electronVersion]
   * @param {string} [options.platform]
   * @param {string} [options.arch]
   * @param {Function} [options.captureFactory] 测试注入点：() => { screenCapture, [deleteScreenCapture] }
   */
  constructor(options = {}) {
    this.rootDir = options.rootDir || __dirname;
    this.electronVersion = options.electronVersion || process.versions.electron || '';
    this.platform = options.platform || process.platform;
    this.arch = options.arch || process.arch;
    this.captureFactory = options.captureFactory || null;

    this.instance = null;
    this.busy = false;
  }

  get folderName() {
    return `electron-v${majorMinor(this.electronVersion)}-${this.platform}-${this.arch}`;
  }

  /** 本机该架构对应的 .node 绝对路径（不管存不存在）。 */
  resolveBinaryPath() {
    return path.join(this.rootDir, this.folderName, 'screencapture.node');
  }

  /** 目录里实际带了哪些架构的产物。 */
  listBundles() {
    let entries = [];
    try {
      entries = fs.readdirSync(this.rootDir, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('electron-v'))
      .filter((entry) => fs.existsSync(path.join(this.rootDir, entry.name, 'screencapture.node')))
      .map((entry) => entry.name)
      .sort();
  }

  /**
   * 不加载 .node，只报告「本机能不能用」以及缺的是哪一份。
   * 渲染进程拿这个信息决定按钮是否可点、提示什么。
   */
  probe() {
    const binaryPath = this.resolveBinaryPath();
    const available = fs.existsSync(binaryPath);
    return {
      available,
      binaryPath,
      folderName: this.folderName,
      electronVersion: this.electronVersion,
      platform: this.platform,
      arch: this.arch,
      bundles: this.listBundles(),
      reason: available
        ? null
        : `没有 ${this.folderName}/screencapture.node：这个插件按「Electron 主次版本 + 平台 + 架构」编译，` +
          `仓库里现有的产物是 ${this.listBundles().join(' / ') || '(空)'}，` +
          `需要按本机 ${this.platform}-${this.arch} 重新编译后再放进同目录。`,
    };
  }

  /** 懒加载 .node；失败时给出能直接照着做的错误信息。 */
  load() {
    if (this.instance) return this.instance;

    if (this.captureFactory) {
      this.instance = this.captureFactory();
      return this.instance;
    }

    const info = this.probe();
    if (!info.available) throw new Error(info.reason);

    let mod;
    try {
      // eslint-disable-next-line import/no-dynamic-require, global-require
      mod = require(info.binaryPath);
    } catch (err) {
      throw new Error(
        `加载 ${info.binaryPath} 失败：${err.message}。常见原因：Electron 版本/架构与该产物不匹配，` +
          '或缺少 Qt 运行库（这是 Nan + ABI 绑定的插件，不是 N-API）。',
      );
    }
    if (!mod || typeof mod.Main !== 'function') {
      throw new Error(`${info.binaryPath} 没有导出 Main 构造函数，和预期的截图插件接口不符`);
    }
    this.instance = new mod.Main();
    return this.instance;
  }

  /**
   * 调起插件的截图窗口。
   *
   * **签名必须是三个参数**：`screenCapture(name, isHideWindow, callback)`。
   * 这是排查了很久才确认的点——只传两个参数（`screenCapture('', cb)`）时，
   * 回调会被当成 `isHideWindow`（布尔位），真正的回调位是空的：
   * 插件照常打印 `MainWindow init` / `startWinScreen`，但**永远不回调、窗口也不出**，
   * 看起来就像"插件在裸 Electron 里跑不起来"。原工程 `screenshot.render.js` 里
   * `take()` 用的正是三参数版本，而同文件里的 `captureScreen()` 是两参数——
   * 后者同样调不出来，属于原工程的遗留 bug。
   *
   * 实测（`electron-v22.3-win32-ia32` + Electron 22.3.27 ia32）：
   *   - `screenCapture('', false, cb)` → 回调 `'image'`，`getImage()` 得到整块虚拟桌面
   *     （本机 2879×1720），同时创建一个 `Qt5QWindowIcon`（标题 `Diagramscene`）的框选窗口；
   *   - `screenCapture('', true, cb)` → 回调 `'image'`，`getImage()` 只框住宿主窗口那一块
   *     （本机 940×541），即"隐藏宿主窗口后再抓"；
   *   - 同步返回值是 `'./'` 这样的相对目录串，不是结果，别拿它当成功标志。
   *
   * @param {object} [options]
   * @param {string} [options.name]        插件里的「场景名」，示例固定为空串
   * @param {boolean} [options.hideWindow] 对应 `isHideWindow`；默认 false
   * @param {number} [options.timeoutMs]   兜底超时（要留够人框选的时间）
   * @param {number} [options.startGuardMs] 启动守卫：这么久连抓屏都没有就认定没起来
   * @returns {Promise<{result: string, elapsedMs: number}>}
   */
  capture(options = {}) {
    const name = typeof options.name === 'string' ? options.name : '';
    const hideWindow = Boolean(options.hideWindow);
    // 现在是真能出窗口的，默认给足一分钟让人框选；"根本没启动"由启动守卫 6s 拦下。
    const timeoutMs = options.timeoutMs || 60 * 1000;
    const startGuardMs = options.startGuardMs === undefined ? 6000 : options.startGuardMs;

    if (this.busy) {
      return Promise.reject(new Error('上一次截图还没结束：这个插件不能并发调用'));
    }

    let instance;
    try {
      instance = this.load();
    } catch (err) {
      return Promise.reject(err);
    }
    if (!instance || typeof instance.screenCapture !== 'function') {
      return Promise.reject(new Error('截图插件实例没有 screenCapture 方法'));
    }

    this.busy = true;
    const startedAt = Date.now();

    return new Promise((resolve, reject) => {
      let settled = false;
      let guard = null;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(guard);
        this.busy = false;
        fn(value);
      };

      const timer = setTimeout(() => {
        const seen = this.lastImage();
        const hint =
          seen && seen.width > 0
            ? `插件已经抓过屏（最近一次 ${seen.width}×${seen.height}），但一直没等到回调：` +
              '通常是框选窗口还开着没确认（Esc 可取消）。'
            : '连抓屏都没有发生（getImage() 返回 0×0），多半是这份 .node 与当前 Electron 位数/版本不匹配。';
        finish(reject, new Error(`截图插件超过 ${Math.round(timeoutMs / 1000)}s 没有回调。${hint}`));
      }, timeoutMs);

      try {
        // 三参数是唯一的正确签名：name、isHideWindow、callback。
        const returned = instance.screenCapture(name, hideWindow, (result) => {
          finish(resolve, { result: String(result), elapsedMs: Date.now() - startedAt });
        });
        // 插件同步返回 undefined 是正常的（异步回调）；返回 Promise 的话也接住。
        if (returned && typeof returned.then === 'function') {
          returned.catch((err) => finish(reject, err));
        }
        // 启动守卫：几秒内连抓屏都没有，说明这套环境下插件根本没起来，别让用户干等。
        if (startGuardMs > 0) {
          guard = setTimeout(() => {
            if (this.lastImage()) return;
            finish(
              reject,
              new Error(
                `截图插件 ${startGuardMs} ms 内没有抓屏：` +
                  '多半是缺少 Qt 运行库、或这份 .node 与当前 Electron 位数/版本不匹配。',
              ),
            );
          }, startGuardMs);
        }
      } catch (err) {
        finish(reject, new Error(`调用 screenshot.node 抛错：${err.message}`));
      }
    });
  }

  /** 最近一次抓屏的尺寸 `{width, height}`；插件没抓过时返回 null。 */
  lastImage() {
    if (!this.instance || typeof this.instance.getImage !== 'function') return null;
    try {
      const image = this.instance.getImage();
      if (image && typeof image.width === 'number' && typeof image.height === 'number') return image;
    } catch {
      // 拿不到就当没有，调用方只用来排障
    }
    return null;
  }

  /** 释放插件内部资源（Qt 窗口句柄之类）；该产物没有 deleteScreenCapture 时是空操作。 */
  dispose() {
    if (!this.instance) return;
    try {
      if (typeof this.instance.deleteScreenCapture === 'function') {
        this.instance.deleteScreenCapture();
      }
    } catch (err) {
      console.warn('[screenshot] deleteScreenCapture 失败：', err.message);
    }
    this.instance = null;
  }
}

module.exports = { ScreenshotAddon, majorMinor };
