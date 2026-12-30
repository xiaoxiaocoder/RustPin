# RustPin · Electron 示例

演示如何把 RustPin 的截图内核当成原生模块用起来，同时是一份可执行的回归测试。

## 目录

```
native.js                 原生模块解析（artifacts → target/node-release → 同目录）
index.d.ts                API 类型声明
main.js / preload.js      主进程：截图、原生蒙层、第三方截图插件、剪贴板、保存
renderer/                 示例界面
libs/screenshot/          第三方截图插件（screencapture.node）与适配层
test/smoke.js             纯 Node 冒烟（CI 用）
test/electron-main.js     在真实 Electron 22 里验证 ABI 与 nativeImage 直通
scripts/build-native.mjs  cargo 构建 + 改名成 .node + sha256
```

## 命令

```bash
npm install              # electron 22.3.27
npm run build:native     # 产出 ../../artifacts/<平台>-<架构>/rustpin.<platform>-<arch>.node
npm run build:all:ia32   # 上面那份 + 同架构 rustpin.exe（--app），落到 artifacts/win32-ia32/
npm start                # 打开示例窗口（不自动构建，用现有产物）
npm start:ia32           # 先构建 ia32 .node + rustpin.exe 再启动
npm start:x64            # 先构建 x64 .node + rustpin.exe 再启动
npm test                 # 纯 Node 冒烟（Linux: xvfb-run node test/smoke.js）
npm run test:electron    # 在 Electron 里跑一遍
```

`npm start` 只启动窗口，不会每次重新编译。产物已经在 `artifacts/<平台>-<架构>/` 里就直接用；
改完 Rust 再手动跑 `npm run build:native`（或 `build:all:ia32` / `build:all:x64`）。

产物按「平台-架构」分目录：`artifacts/win32-ia32/`、`artifacts/win32-x64/`、`artifacts/darwin-arm64/`……
每个目录里放同架构的 `.node`，Windows 下还会放一份同架构的 `rustpin.exe`。
**不要**把不同位数的产物混在一个目录里：x64 的 exe 配 ia32 的 `.node`，报错只会说
「找不到入口点」，看不出是配对错了。

Windows / macOS 直接 `npm test`；Linux 无桌面环境时：

```bash
xvfb-run --auto-servernum --server-args="-screen 0 1280x800x24" node test/smoke.js
```

## 自动化测试

`test/` 下是一整套可重复执行的回归测试，不依赖 mocha / jest / playwright：

| 文件 | 作用 |
| --- | --- |
| `test/lib/harness.js` | 极简 runner：用例注册、超时、失败隔离、JSON / JUnit 报告（Electron 22 的 Node 16 没有 `node:test`） |
| `test/suite-native.js` | 原生模块契约：后端能力、显示器枚举、整屏/区域/窗口截图、裁剪、PNG、异步接口、错误路径、重复截图稳定性，外加 `libs/screenshot` 适配层 |
| `test/suite-electron.js` | Electron 集成：preload 边界（两个桥）、IPC handler、BGRA→`nativeImage` 零重排、已知颜色通道顺序、剪贴板、落盘、原生蒙层打开/取消/失败降级、截图插件探测与报错、界面按钮 |
| `test/e2e-entry.js` | Electron 入口：加载**真实** `main.js`，先跑契约套件再跑集成套件 |
| `test/lib/stub-overlay.js` | 桩 `rustpin.exe`：写出 2x2 PNG 后故意再睡 5s，用来验证「主窗口不等子进程退出」 |
| `test/run-all.js` | 编排器：预检产物、按需构建、依次执行、汇总报告 |

```bash
npm run test:contract     # 只跑纯 Node 契约（最快，1s）
npm run test:e2e          # 只跑真实 Electron 22 集成（约 6s）
npm run test:auto         # 全部跑一遍并出报告
npm run test:auto:build   # 先 cargo 构建 .node 再跑
RUSTPIN_TEST_FILTER=剪贴板 npm run test:e2e   # 只跑名字匹配的用例
```

产物在 `test/reports/`：`latest.md`（人看）、`rustpin-electron-<时间戳>.json`（结构化）、
`.junit.xml`（Jenkins / Actions 直接吃）。Linux 无 `DISPLAY` 时编排器会自动套 `xvfb-run`。

唯一需要人参与的是**原生蒙层真实框选**（会全屏冻结桌面等你拖框），默认不跑：

```bash
RUSTPIN_NATIVE_OVERLAY_E2E=1 npm run test:native-overlay
```

## 这个示例做了什么

1. **整屏截图**：`captureDisplay()` → BGRA → `nativeImage.createFromBitmap()` 零重排上屏；
2. **多屏合成**：`captureAll()`；
3. **框选截图**：`captureNativeOverlay()` 调起 RustPin 桌面版的原生蒙层（Windows），
   或用 `libs/screenshot` 插件自带的 Qt 蒙层（见下一节）；
4. **复制 / 保存**：`clipboard.writeImage()` 与 `savePng()`。

> 注意：`native.js` 会把 cargo 产出的 `librustpin_napi.so/.dylib/dll` 复制成临时 `.node` 再加载，
> 因为 Node 只认 `.node` 扩展名。打包发布时直接用 `artifacts/` 里已改名的文件即可。
>
> 原生产物是按架构编译的：把 Electron 从 x64 换成 ia32（或反过来）后 `.node` 会加载失败，
> 这种时候示例界面**仍然会打开**，只是 RustPin 相关按钮置灰、把原因写在顶部；
> `libs/screenshot` 插件不受影响，照常可用。

## 龙芯（loongarch64）的两份产物别拿错

同一台龙芯机器只吃其中一份，装错会直接 `GLIBC_2.x not found`：

| 机器 | 用哪个文件 | 基线 |
| --- | --- | --- |
| 新世界：Loongnix 2023+ / Debian loong64 | `rustpin.linux-loong64-gnu.node` | glibc ≥ 2.36 |
| 旧世界：麒麟 V10 SP3 2403 / Loongnix 20.x | `rustpin.linux-loong64-legacy-gnu.node` | glibc 2.28，ABI 1.0 |

`native.js` 自动探测只认新世界那个名字，装旧世界那份要显式指定路径：

```bash
RUSTPIN_NATIVE_PATH=/path/to/rustpin.linux-loong64-legacy-gnu.node npm test
```


## 三个截图入口

| 入口 | 实现 | 平台 | 特点 |
| --- | --- | --- | --- |
| `rustpin.captureNativeOverlay()` | 调起 `rustpin.exe --capture-overlay` | 仅 Windows | 与桌面版像素级一致：窗口吸附、取色、长截图入口等 |
| `rustpinScreenshot.capture()` | `libs/screenshot` 里的 `screencapture.node`（Qt 窗口） | 按产物：`win32-ia32` / `darwin-x64` / `darwin-arm64` | 第三方插件，自带蒙层与标注；结果落在系统剪贴板 |
| `rustpin.captureDisplay/Region/All()` | `.node` 直接取像素 | 全平台 | 只给像素，蒙层和标注要宿主自己画 |

原生蒙层需要能找 `rustpin.exe`：同目录、`PATH`，或设置 `RUSTPIN_APP_PATH`。
命令行等价写法：

```bat
rustpin.exe --capture-overlay --output C:\Temp\shot.png
```

只想给用户留一部分工具时传 `hideTools`（黑名单，隐藏后工具栏自动重排，至少保留 1 个按钮）：

```js
await window.rustpin.captureNativeOverlay({ hideTools: ['ocr', 'pin'] });
// 等价 CLI：rustpin.exe --capture-overlay --output shot.png --hide-tools ocr,pin
```

不传 `hideTools` 时，示例工程的 `main.js` 会给一份默认黑名单 `['ocr','pin','long','record','save','translate']`
（一次性模式把长截图/录屏/贴图/保存这类后续会话交给宿主自己处理）；要全部显示就传 `[]`。
`rustpin.exe` 自身不设默认：不传 `--hide-tools` 就全部显示。
可用键见 `docs/electron-addon.md` 的按钮键表（`ocr`→`copy_text`、`long`→`long_screenshot`、`record`→`record_screen`），
未知键只告警不失败，且不会写回用户配置。

界面上的「截图时隐藏当前窗口」勾选（默认勾选）对应 `hideMainWindow`：勾上时先藏宿主窗口再调起蒙层，
否则宿主会把自己的窗口拍进去；这个开关只影响宿主，不传给 N-API。

蒙层里的快捷键引导（Esc 取消 / Enter 确认那栏）在宿主集成场景默认隐藏：
本示例工程（`main.js`）默认按 `hideShortcutGuide: true` 调起（等价 CLI 加 `--no-guide`），
不再跟随桌面版用户在 `config.toml` 里的 `show_shortcut_guide`。

宿主想恢复「跟随桌面版配置」就显式传 `hideShortcutGuide: false`：

```js
// 默认（示例工程）：隐藏引导
await window.rustpin.captureNativeOverlay({});
// 等价 CLI：rustpin.exe --capture-overlay --output shot.png --no-guide

// 想跟随用户在桌面版的设置：显式关掉这个默认
await window.rustpin.captureNativeOverlay({ hideShortcutGuide: false });
```

`.node` 本身只做显式传参：不传则跟随用户配置，传 `true` 补 `--no-guide`，
传 `false` 一个参数也不加；这条默认策略落在宿主层，`rustpin.exe` 直接运行时行为不变。

只想留极少几个按键时用 `allowKeys`（**白名单**，未列出的快捷键在蒙层里一律吞掉）：

```js
// 只保留 Esc 与复制（Ctrl+C 和 Enter 都算「复制」）
await window.rustpin.captureNativeOverlay({ allowKeys: ['esc', 'copy'] });
// 等价 CLI：rustpin.exe --capture-overlay --output shot.png --allow-keys esc,copy
```

可用键：`esc` `copy` `undo` `redo` `save` `pin` `select-all` `snap` `ruler` `translate`
`long-screenshot` `record` `whiteboard` `color` `history` `nudge` `tools`；
不传或传 `['all']` 表示不限制。`esc` 始终可用（避免退不出蒙层），
调色板 / 尺寸编辑 / 文字标注这类输入不受影响。未知键名只告警不失败。

顶部徽标条里的「实时刷新」（按住持续抓屏预览）可以用 `hideRefreshBadge: true` 隐藏，
不传则保持显示；对应 CLI `--no-refresh`：

```js
await window.rustpin.captureNativeOverlay({ hideRefreshBadge: true });
```

退出码：`0` 成功、`2` 取消、`3` 失败、`5` 只取色。详见 `docs/electron-addon.md`。

### 为什么不要等子进程退出再恢复主窗口

`rustpin.exe --capture-overlay` 写完 PNG 之后，进程还要释放渲染设备，实测**再磨 3~15 秒**才真正 `exit`，
而且收尾阶段会撞上栈保护，退出码变成 `2170`（`STATUS_STACK_BUFFER_OVERRUN`）——成功和取消都会被吃成 `2170`。

所以 `main.js` 的判断依据是**产物**而不是退出码：

1. 自己指定输出路径，`write_png` 是「先写 `.part` 再 rename」，所以看到目标文件 + PNG 签名就代表截图结束；
2. PNG 一落盘立刻 `show()` 主窗口，再把 base64 回给渲染进程；子进程的收尾留在后台，只记一行日志；
3. 没有 PNG 且退出码是 `2170` → 按用户取消处理（原本会当成错误抛给界面）。

本机（1920x1080 主屏 @2x，桌面内容近乎纯色）实测：

| 指标 | 修复前 | 修复后 |
| --- | --- | --- |
| 松开鼠标 → 主窗口可见 | 3.5~14.6 s（等进程退出） | 0.19~2.9 s（PNG 落盘即回） |
| PNG 落盘 → 主窗口可见 | — | 61~64 ms |
| 主窗口可见 → 图片上屏 | 40~50 ms | 19~34 ms |

剩下的 0.13~2.8 s 全部花在 `rustpin.exe` 内部（松手 → PNG 落盘），与 Electron 无关。
其中大头是「合成窗口缩略图」的 UIA 线程：`snapWindows: false` 时同一操作 `136 ms` 出图，
默认（`--snap`）则是 `652 ms ~ 2.8 s`。需要彻底解决要改 Rust 侧（在 `take_result` 里先 cancel 再 join 那个线程）。

## libs/screenshot 插件示例

`libs/screenshot/` 放的是一份第三方预编译插件（Qt 5.12 写的整屏截图 + 标注窗口）。
它**不是 N-API**，是按「Electron 版本 + 平台 + 架构」编的 Nan 模块，目录约定：

```
libs/screenshot/electron-v<主次版本>-<platform>-<arch>/screencapture.node
```

仓库里现有 `electron-v22.3-win32-ia32`、`electron-v22.3-darwin-x64`、`electron-v22.3-darwin-arm64`。
Electron 的位数必须和产物一致：x64 的 Electron 加载不了 `win32-ia32` 的产物，反过来也一样。

### 用法

原始代码（`screenshot.main.js` / `screenshot.render.js`）依赖宿主私有的
`utils.js`、`config`、`BrowserWindow.mainWindow`、`@electron/remote`，拷进别的工程跑不起来。
`libs/screenshot/index.js` 把那套壳剥掉，只留最小调用面：

```js
const { ScreenshotAddon } = require('./libs/screenshot');
const addon = new ScreenshotAddon();        // 自动按当前 Electron/平台/架构找产物

addon.probe();          // { available, binaryPath, folderName, bundles, reason }
await addon.capture();  // 回调 'image' → 结果图在系统剪贴板里；其它值 = 取消
addon.lastImage();      // 最近一次抓屏的 { width, height }，排障用
addon.dispose();
```

示例里对应两个 IPC：`screenshot:info`（探测）与 `screenshot:capture`（截图），
渲染进程通过 `window.rustpinScreenshot` 调用，和 RustPin 的 `window.rustpin` 完全分开。

### 实测行为（`electron-v22.3-win32-ia32` + Electron 22.3.27 / ia32）

- 产物能正常 `require`，导出 `Main`，实例方法：`screenCapture` / `getImage` /
  `getFilePathFromClipboard` / `setClipboardUrl`（**没有** `deleteScreenCapture`）；
- `screenCapture('', cb)` 立即返回 `undefined`，结果走回调；
- `getImage()` 立刻返回 `{ width: 2880, height: 1800 }`——抓屏这一步是成功的；
- 但交互窗口在裸 Electron 里不出现，回调也不触发。缺的是原工程宿主的 Qt 初始化，
  所以适配层给了两重兜底：启动 5 s 内连抓屏都没有 → 直接报「插件没起来」；
  抓过屏但回调不来 → 超时报错里带上最近一次的尺寸，方便定位。
- 更深一层实测（结论：**这份产物在裸 Electron 里跑不起来**）：
  - 调用时 Qt 确实起来了（`MainWindow init` / `startWinScreen` 日志、`QApplication` 加载了翻译），
    但用 `EnumWindows` + `EnumChildWindows` 把该进程整棵窗口树遍历一遍，只有 `Chrome_*` 与 `IME`，
    **没有任何 `Qt5QWindow*` 窗口**——不是「窗口在屏幕外/透明」，而是窗口根本没创建出来；
  - 三种宿主都试过：Electron 主进程（无窗口）、`ELECTRON_RUN_AS_NODE`（`getImage()` 恒为 0×0，抓屏都没开始）、
    纯 Node（ABI 不符：插件 `NODE_MODULE_VERSION 110`，Node 16 要 93）；
  - 渲染进程也不行：Electron 22 禁止加载 non-context-aware 原生模块
    （`Loading non-context-aware native module in renderer`），`allowRendererProcessReuse=false` 已失效；
  - 结论：它在等工作线程里的那套宿主初始化（原工程 `@electron/remote` + `BrowserWindow.mainWindow` +
    私有 `utils/config`），纯黑盒补不出来。要用它就得拿到 `screencapture` 的源码或完整原工程。
- 所以适配层给了三重兜底：启动 5 s 内连抓屏都没有 → 报「插件没起来」；抓过屏但回调不来 →
  15 s 超时，报错里带上最近一次尺寸并提示改用原生蒙层；并发调用直接拒绝。


### 架构不对时怎么跑回归

原生产物按架构编译，机器上装着 ia32 Electron 时 x64 的 `rustpin.*.node` 必然加载不了。
用现成的另一份 Electron 就能跑回归，不用动 `node_modules`：

```bash
RUSTPIN_ELECTRON_BIN="$TEMP/electron-x64-22.3.27/electron.exe" node test/run-all.js
```

要给 32 位 Electron 配一份真 ia32 的 RustPin（只有 `win32-ia32` 插件时就是这种情况）：

```bash
rustup target add i686-pc-windows-msvc        # 国内可先设 RUSTUP_DIST_SERVER=https://rsproxy.cn
npm run build:native                          # 自动检测：ia32 Node + x64 工具链 → 自动加 --target i686
```

`build-native.mjs` 的判断顺序：`--arch` 参数 → `CARGO_BUILD_TARGET` → `rustc -vV` 的宿主三元组与
`process.arch` 比对（不一致就自动交叉编译，并先确认该 target 已安装）。落盘前读 PE/ELF/Mach-O 头核对架构，
**不符拒绝写入**；`native.js` 加载前也核对，文件名对不上内容时会直说「这份文件实际是 x64 产物」，
而不是丢一句 `is not a valid Win32 application`。

要在两种位数之间来回切（Electron 与 `.node` 必须同架构）：

```bash
npm run switch:electron:ia32   # 装 ia32 版 Electron + 产 ia32 .node
npm run switch:electron:x64    # 装 x64 版 Electron + 产 x64 .node
npm run build:native:ia32      # 只产指定架构的 .node，不动 Electron
```


