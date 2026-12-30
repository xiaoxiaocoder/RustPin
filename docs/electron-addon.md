# Electron 原生模块（`.node`）接入指南

RustPin 的截图内核（`rustpin-core` + `rustpin-capture`）被编译成 Node-API 原生模块，
可以直接被 Electron 主进程 `require`，不需要 `electron-rebuild`，也不需要用户安装任何运行库
（Windows 上的 VC++/UCRT 除外，见下文「Windows 7」一节）。

| 项 | 取值 |
| --- | --- |
| N-API 版本 | 8（Node 16 的上限） |
| 已验证 Electron | 22.3.24 ~ 22.3.27（内嵌 Node 16.17），更高版本同样可用 |
| 像素格式 | `bgra`，每像素 4 字节，行紧密排布，第 0 行在顶部 |
| 线程模型 | 同步接口在主线程执行；`*Async` 走 libuv 线程池 |

## 一、产物矩阵

| 平台 | 目标 triple | 文件名 | 构建环境 | 说明 |
| --- | --- | --- | --- | --- |
| Windows x64 | `x86_64-pc-windows-msvc` | `rustpin.win32-x64-msvc.node` | windows-2022 + Rust 1.77.2 | Win7 SP1+ 可用 |
| Windows x86 | `i686-pc-windows-msvc` | `rustpin.win32-ia32-msvc.node` | windows-2022 + Rust 1.77.2 | 32 位 Electron 22 |
| macOS Intel | `x86_64-apple-darwin` | `rustpin.darwin-x64.node` | macos-15-intel | macOS 12+，需屏幕录制权限 |
| macOS Apple Silicon | `aarch64-apple-darwin` | `rustpin.darwin-arm64.node` | macos-15 | macOS 12+，同上 |
| Linux x64 | `x86_64-unknown-linux-gnu` | `rustpin.linux-x64-gnu.node` | Debian bullseye 容器 | 实测 glibc ≥ 2.17 |
| Linux arm64 | `aarch64-unknown-linux-gnu` | `rustpin.linux-arm64-gnu.node` | Debian bullseye arm64 容器 | 鲲鹏 / 飞腾 |
| 龙芯 loongarch64（新世界） | `loongarch64-unknown-linux-gnu` | `rustpin.linux-loong64-gnu.node` | ubuntu-22.04 + cargo-zigbuild | 3A5000/3A6000；glibc 基线 **2.36**（Loongnix 2023+ / Debian loong64） |
| 龙芯 loongarch64（旧世界） | `loongarch64-unknown-linux-gnu` | `rustpin.linux-loong64-legacy-gnu.node` | QEMU + `cr.loongnix.cn/library/debian:buster` | glibc 基线 **2.28**，ABI 1.0（麒麟 V10 SP3 2403 / Loongnix 20.x） |
| 龙芯/申威 mips64el | `mips64el-unknown-linux-gnuabi64` | `rustpin.linux-mips64el-gnu.node` | ubuntu-22.04 + cargo-zigbuild + nightly | Tier 3，需 `-Z build-std`；glibc 基线 **2.23**，产物实际只要求 2.18 |

> darwin 两个产物默认不在 push 流水线里构建（本账号拿不到托管 macOS runner），
> 需要时设仓库变量 `RUSTPIN_BUILD_MACOS=true`，或在 Mac 上 `npm run build:native`；
> **没有 Apple Silicon Mac 时**见第五节前的「没有 Apple Silicon Mac 时怎么出 darwin 产物」，
> 也可看 `docs/cross-build.md` 第 3 节。
| Linux x64 | `x86_64-unknown-linux-gnu` | `rustpin.linux-x64-gnu.node` | Debian bullseye 容器 | 实测 glibc ≥ 2.17 |
| Linux arm64 | `aarch64-unknown-linux-gnu` | `rustpin.linux-arm64-gnu.node` | Debian bullseye arm64 容器 | 鲲鹏 / 飞腾 |
| 龙芯 loongarch64 | `loongarch64-unknown-linux-gnu` | `rustpin.linux-loong64-gnu.node` | 自建 runner | 3A5000/3A6000 |
| 龙芯/申威 mips64el | `mips64el-unknown-linux-gnuabi64` | `rustpin.linux-mips64el-gnu.node` | 自建 runner + nightly | Tier 3，需 `-Z build-std` |

## 二、快速开始

```bash
# 1. 构建当前平台的原生模块 → artifacts/<平台>-<架构>/rustpin.<platform>-<arch>.node
cd examples/electron
npm install          # 只为 electron 22.3.27
npm run build:native

# 2. 纯 Node 冒烟（Linux 需要 Xvfb）
npm test

# 3. 启动示例应用 / 在真实 Electron 里跑一遍
npm start
npm run test:electron
```

最小可用代码：

```js
const { loadNative } = require('./native'); // 见 examples/electron/native.js
const native = loadNative();

const [primary] = native.displays();
const image = native.captureDisplay(primary.index); // { x, y, width, height, scaleFactor, data }

const { nativeImage } = require('electron');
const bitmap = nativeImage.createFromBitmap(Buffer.from(image.data), {
  width: image.width,
  height: image.height,
  scaleFactor: image.scaleFactor,
});
```

> `nativeImage.createFromBitmap` 要的正是 BGRA（Chromium `SkBitmap` 小端排布），
> 和原生模块的输出完全一致，因此**不需要任何通道重排或 PNG 往返**。

## 三、API

| 函数 | 返回 | 说明 |
| --- | --- | --- |
| `version()` | `string` | 内核版本 |
| `backend()` | `BackendInfo` | 后端名、平台、架构、能力位、N-API 版本 |
| `displays()` | `DisplayInfo[]` | 显示器列表，全部为物理像素坐标 |
| `captureDisplay(index?)` | `ImageData` | 指定序号（缺省主屏）整屏 |
| `captureAll()` | `ImageData` | 虚拟桌面合并（macOS 内部逐屏采集后合成） |
| `captureRegion(x, y, w, h)` | `ImageData` | 全局物理像素矩形 |
| `captureWindow(id)` | `ImageData` | Win32 `HWND` / macOS `CGWindowID` / X11 window id |
| `crop(image, x, y, w, h)` | `ImageData` | 从已有图像裁剪，零拷贝输入 |
| `encodePng(image)` | `Buffer` | PNG 编码 |
| `savePng(image, path)` | `string` | 直接落盘（自动建目录） |
| `hasScreenCapturePermission()` | `boolean` | 仅 macOS 有实际判断，其他平台恒 `true` |
| `requestScreenCapturePermission()` | `boolean` | macOS 弹系统授权框 |
| `captureDisplayAsync / captureAllAsync / captureRegionAsync / captureWindowAsync` | `Promise<ImageData>` | 线程池执行，主进程不卡 |
| `captureNativeOverlay(options)` | `NativeOverlayResult` | **Windows**：调起 RustPin 桌面版的原生框选蒙层，返回合成好标注的 PNG 路径 |
| `captureNativeOverlayAsync(options)` | `Promise<NativeOverlayResult>` | 同上，子进程等待在 libuv 线程池 |

### 坐标与缩放

- 所有 `x/y/width/height` 都是**物理像素**，与 `screen.getAllDisplays()` 的 DIP 坐标不同。
- 换算：`dipX = physicalX / scaleFactor`；多屏时 `scaleFactor` 可能各不相同，务必按屏换算。
- `ImageData.x/y` 是该图的全局左上角（负值表示主屏左侧的副屏）。

### 像素格式

```
低地址                                   高地址
[B, G, R, A] [B, G, R, A] ...  （每行 width*4 字节，无 padding）
```

渲染进程可以直接画到 canvas：

```js
const rgba = new Uint8ClampedArray(image.data.length);
for (let i = 0; i < rgba.length; i += 4) {
  rgba[i] = image.data[i + 2];
  rgba[i + 1] = image.data[i + 1];
  rgba[i + 2] = image.data[i];
  rgba[i + 3] = 255;
}
ctx.putImageData(new ImageData(rgba, image.width, image.height), 0, 0);
```


### 原生蒙层：和桌面版完全一致的框选体验（Windows）

`.node` 里的 `captureDisplay / captureRegion` 只解决"把像素取回来"，蒙层和标注要宿主自己画。
如果你希望用户看到的框选层**就是 RustPin 桌面版那一套**（窗口吸附、8 向手柄、放大镜取色、
矩形/椭圆/箭头/画笔/文字/马赛克、快捷键面板、撤销），可以直接调起 `rustpin.exe` 的原生蒙层：

```js
const rustpin = require('./artifacts/win32-x64/rustpin.win32-x64-msvc.node');

const result = await rustpin.captureNativeOverlayAsync({
  // 不传则依次尝试 RUSTPIN_APP_PATH、PATH
  appPath: 'C:/Program Files/RustPin/rustpin.exe',
  output: 'C:/Temp/shot.png',   // 不传则写系统临时目录
  copy: false,                  // true 会额外写剪贴板
  snapWindows: true,            // 窗口吸附
  hideTools: ['ocr', 'pin'],    // 隐藏工具栏按钮（不传则用默认黑名单；传 [] 全部显示）
  hideShortcutGuide: true,      // 隐藏蒙层里的快捷键引导（不传则跟随桌面版设置）
  timeoutMs: 10 * 60 * 1000,
});

if (result.cancelled) return;              // 用户按 Esc
if (result.color) return result.color;     // 只取了颜色：'#rrggbb'
console.log(result.path, result.width, result.height);
```

`rustpin.exe` 本身走的是**一次性截图模式**，可以直接命令行验证：

```bat
rustpin.exe --capture-overlay --output C:\Temp\shot.png [--copy] [--no-snap] [--no-guide] [--hide-tools ocr,pin]
```

`--hide-tools` 的按钮键与桌面版"工具栏自定义"里的稳定键一一对应：

| 键名 | 按钮 | 键名 | 按钮 |
| --- | --- | --- | --- |
| `shape` | 形状 | `long_screenshot` | 长截图 |
| `pen` | 画笔 | `record_screen` | 录屏 |
| `arrow` | 箭头 / 折线 | `copy_text` | 文字识别（别名 `ocr`） |
| `text` | 文本 / 水印 | `translate` | 翻译 |
| `step` | 序列号 | `pin` | 贴图 |
| `mosaic` | 马赛克 | `save` | 保存 |
| `eraser` | 橡皮擦 | `cancel` | 取消 |
| `undo` | 撤销 | `copy` | 复制 |

别名：`ocr` → `copy_text`、`long` → `long_screenshot`、`record` → `record_screen`。
未知键**不会**导致失败：`rustpin.exe` 会打一条告警并忽略；隐藏后至少保留 1 个按钮（兜底 `copy`）。
隐藏只影响本次调起，不写回用户配置。

**默认值**：`rustpin.exe` 自己不设默认隐藏项——不传 `--hide-tools` 就全部显示，隐藏策略留在宿主侧。
示例工程（`examples/electron`）在调用方不传 `hideTools` 时会给一份黑名单：一次性模式是给宿主应用用的，
长截图/录屏/贴图/保存这些「接管后续会话或另弹窗口」的能力交给宿主更稳：

```js
['ocr', 'pin', 'long', 'record', 'save', 'translate']
```

要**全部显示**就显式传空数组（此时不会给 `rustpin.exe` 加 `--hide-tools`）：

```js
await rustpin.captureNativeOverlayAsync({ appPath, output, hideTools: [] });
```

示例工程里还提供了一个宿主侧开关 `hideMainWindow`（界面上是「截图时隐藏当前窗口」勾选框，默认勾选）：
勾选时先把宿主窗口藏起来再调起蒙层，否则宿主窗口会出现在自己的截图里。它只影响宿主，不传给 N-API。

`--no-guide` 是蒙层里那条快捷键引导（Esc 取消 / Enter 确认那栏）的按次开关：不传就跟随用户配置
`config.toml` 的 `show_shortcut_guide`（桌面版设置中心 → 系统 →「截图时显示快捷键引导」），
传了则强制隐藏。N-API 侧对应 `hideShortcutGuide: true`。

默认策略落在宿主层：示例 `main.js` 默认按 `hideShortcutGuide: true` 调起（宿主集成里默认不显示这条引导），
宿主想跟随桌面版配置就显式传 `false`；`rustpin.exe` 直接运行不受影响。

`--allow-keys <key,key>` 是**内置快捷键白名单**：只有列出的语义快捷键生效，其余一律吞掉
（不执行，也不透传给蒙层下面的窗口）。语义键名而不是物理键，因为同一个语义可能对应多个键：

| 键名 | 覆盖的按键 |
| --- | --- |
| `esc` | Esc（取消框选 / 逐层关闭弹层；**始终可用**，即使没写进白名单） |
| `copy` | `Ctrl+C` **与** `Enter`（确认并复制） |
| `undo` / `redo` / `save` / `pin` / `select-all` / `snap` / `ruler` / `translate` / `long-screenshot` / `record` / `whiteboard` / `color` | 对应的 `SystemShortcuts` 配置项（`select-all` 同时放行“恢复/重复上次选区”） |
| `history` | `,` / `.` / `，` / `。` 打开历史 |
| `nudge` | 方向键与 `W` / `S` / `A` / `D` 像素微调 |
| `tools` | 数字与符号切换工具 |

不传或传 `all` 表示不限制（默认行为）；多次 `--allow-keys` 会合并，其中出现 `all` 即整体不限制。
未知键名打一条告警后忽略。调色板输入、尺寸编辑、文字标注、折线绘制、贴图视口滚动等**上下文输入不受影响**。
N-API 侧对应 `allowKeys: ['esc', 'copy']`；`examples/electron/main.js` 只做显式透传（不传就不限制）。

`--no-refresh` 隐藏选区顶部徽标条里的「实时刷新」按钮（按住持续抓屏预览）：不画、不参与命中测试，
徽标条宽度自动收缩为「尺寸 + 圆角」。N-API 侧对应 `hideRefreshBadge: true`，不传保持显示。

| 退出码 | 含义 | `NativeOverlayResult` |
| --- | --- | --- |
| `0` | 已写出 PNG | `path` / `width` / `height` 有值 |
| `2` | 用户取消 | `cancelled: true` |
| `3` | 采集或写盘失败 | 抛错，附退出码 |
| `5` | 只取了颜色（蒙层里确认取色） | `color` 有值，旁边 `<output>.txt` 存色值 |

几个要点：

- 一次性模式**不抢单实例锁**，桌面版常驻托盘时也能调起；但它不建托盘、不注册全局热键、
  不改写用户配置（只读取标注样式与上次选区作为初始偏好）。
- 子进程用 `CREATE_NO_WINDOW` 启动，不会弹黑色控制台。
- Windows 允许"由前台进程启动的子进程"抢前台，所以从 Electron 调起后蒙层能直接拿到键鼠；
  如果宿主在调起前把自己的窗口隐藏（示例里默认这样做），记得留 ~100 ms 让隐藏落到屏幕上，
  否则桌面快照里会留下宿主窗口。
- 分发时把 `rustpin.exe` 一起带上，Electron 侧用 `extraResources` 放到 `resources/`：

```json
{
  "build": {
    "extraResources": [
      { "from": "vendor/rustpin/rustpin.exe", "to": "rustpin/rustpin.exe" }
    ]
  }
}
```

```js
const appPath = path.join(process.resourcesPath, 'rustpin', 'rustpin.exe');
```

- 其它平台调用会直接抛错（提示只在 Windows 可用），宿主应退回 `captureRegion` + 自绘蒙层，
  或者接一份平台自己的截图插件：示例里 `examples/electron/libs/screenshot/` 就是这种接法的完整样本
  （第三方 `screencapture.node`，带 Qt 蒙层与标注，结果落系统剪贴板）。

## 四、平台差异与坑

### Windows 7 / 8 / 10 / 11

1. **工具链必须停在 Rust 1.77.2**。Rust 1.78 起 `std` 要求 Windows 10，产物在 Win7 上直接无法启动。
   CI 里 `win32-*` 两个 job 固定 `1.77.2`，并且把 `Cargo.lock` 归一化成 v3（1.77 的 cargo 只认 v3）。
2. **只走 GDI**。`Desktop Duplication` 是 Windows 8 才有的 API，Win7 上必然失败；
   原生模块用 `BitBlt` 抓屏、`PrintWindow` 抓窗口，都是 Win7 可用的老 API。
3. **DPI 动态探测**。`shcore!GetDpiForMonitor` 在 Win7 上不存在，模块用 `GetProcAddress`
   动态解析，失败则回退 `GetDeviceCaps`，避免加载期缺符号导致 `.node` 载入失败。
4. **运行库**。Win7 需要 UCRT（KB2999226）与 VC++ 2015-2022 运行库；
   Electron 22 本身也要求 Win7 SP1 + 该补丁。
5. 窗口截图传的是 `HWND`（`BrowserWindow.getNativeWindowHandle()` 拿到的 buffer 转整数）。

#### Win7 兼容性核验（可复现）

CI 产出的 `rustpin.win32-x64-msvc.node` / `win32-ia32-msvc.node` 实测结果：

```bash
objdump -p rustpin.win32-x64-msvc.node | grep -iE "DLL Name|SubsystemVersion"
# PE32+ DLL (x86-64)，MajorSubsystemVersion 6.0 → Vista 及以上可加载（Win7 是 6.1）
# 依赖：kernel32 / user32 / gdi32 / advapi32 / oleaut32 / bcrypt / ntdll
#       + api-ms-win-crt-*（UCRT，Win7 需 KB2999226）+ VCRUNTIME140.dll
```

关键点：整个模块只导入 92 个符号，且**没有** `GetDpiForMonitor`、`SetThreadDpiAwarenessContext`、
`GetSystemMetricsForDpi`、`WaitOnAddress` 等 Win8+/Win10+ API 的静态导入（DPI 相关全部走
`GetProcAddress`），截图链路只用到 `EnumDisplayMonitors` / `GetMonitorInfoW` / `BitBlt` /
`PrintWindow`，都是 Win7 自带能力。

### macOS

0. **最低 macOS 12（Monterey）**。构建时必须设 `MACOSX_DEPLOYMENT_TARGET=12.0`
   （CI 已钉住并校验 `minos`；`npm run build:native` 在 macOS 上会自动补）。
   检查现成产物：`otool -l rustpin.darwin-arm64.node | grep -A4 LC_BUILD_VERSION`。
1. 必须在「系统设置 → 隐私与安全性 → 屏幕录制」里授权应用，否则 `CGDisplayCreateImage`
   返回 `NULL`，模块会抛 `PermissionDenied`。开发期每次重编译 Electron 都可能需要重新授权。
2. 未签名/未公证的 Electron 应用在分发给用户后，权限弹窗可能不出现，需要代码签名。
3. 不支持系统光标合成（`supportsCursor=false`），需要时在渲染层叠加。
4. 混插不同 DPI 显示器时，跨屏区域的**全局原点**可能有 1~2 像素误差；
   单屏内映射精确。

### Linux / 信创

1. 只支持 **X11**。纯 Wayland 会话返回 `Unsupported`，需要 `xdg-desktop-portal` 实现（见 roadmap）。
   XWayland 下能抓 X11 窗口，但抓不到原生 Wayland 窗口内容。
2. glibc 基线：CI 用 Debian bullseye 构建，产物的强依赖最高只到 `GLIBC_2.17`，
   麒麟 V10（2.28）/ UOS 20（2.31）可直接用；`objdump -T` 里那些 2.18~2.30 的符号
   都是弱符号，老系统上会自动降级（见 `docs/cross-build.md` 第 4 节）。
3. `vsync`/合成器关闭时抓取结果可能包含残影，属 X11 的既有行为。
4. `mips64el` 由 `build-linux-xinchuang` job 在托管 x86_64 runner 上用 `cargo-zigbuild` 交叉产出
   （**2.23** 基线，产物实际只引用到 `GLIBC_2.18`），不需要自建机器。
5. **龙芯要选对世界**，两份产物不能互换：
   - 新世界：`rustpin.linux-loong64-gnu.node`，glibc 2.36 基线，供 Loongnix 2023+ / Debian loong64；
   - 旧世界：`rustpin.linux-loong64-legacy-gnu.node`，glibc 2.28 基线 + ABI 1.0，供麒麟 V10 SP3 2403 / Loongnix 20.x。
     它由 QEMU 在 `debian:buster` loong64 镜像里用龙芯 rustup 原生编译（官方 rustup 的 std 基线是 2.36，旧世界用不了）。
   两份产物同名时不会互相覆盖，但 `native.js` 自动探测只会找 `rustpin.linux-loong64-gnu.node`，
   装旧世界那份请显式指定：`RUSTPIN_NATIVE_PATH=/path/to/rustpin.linux-loong64-legacy-gnu.node`。
6. CI 会断言产物真实引用的 GLIBC 版本不超过声明基线（2.36 / 2.28 / 2.23），
   防止「声明低、实际链进高版本符号」这种到了目标机才炸的情况。

### 没有 Apple Silicon Mac 时怎么出 darwin 产物

macOS 的 `.node` 只能在 macOS 上链接（需要 Apple 的链接器与 SDK，`osxcross` 那类方案
要拷 SDK，授权不明，不建议给正式产物用）。所以要么有台 Mac，要么借一台。三条路：

| 方案 | 能出什么 | 代价 | 适合 |
| --- | --- | --- | --- |
| 任一 Mac（含 Intel）、Xcode ≥ 12.2 | arm64 + x64 | 0 | 最省事，Intel Mac 也能交叉编译 arm64 |
| 租按小时的 macOS 云主机 | arm64 + x64 | 按时计费（量级几美元/小时，AWS 的 Mac 实例有最短 24h 计费，以官网为准） | 手上完全没有 Mac 时 |
| GitHub 托管 `macos-15` / `macos-15-intel` | arm64 + x64 | 免费 | 首选，构建机系统版本不影响 minos 12.0 |
| 只发 `darwin-x64`，Apple Silicon 走 Rosetta | x64 | 无需 Mac | 临时过渡 |

**只发 x64 的注意点**：`.node` 的架构必须与宿主 Electron 一致。
Apple Silicon 上安装 x64 版 Electron（`npm i electron --arch=x64`，或 electron-builder 加 `--x64`）
时 `process.arch === 'x64'`，加载 `rustpin.darwin-x64.node` 正常；但 arm64 版 Electron
加载它一定会失败。所以这条路的代价是：**Apple Silicon 用户必须装 x64 版本**。

这个场景下示例代码会给出明确提示而不是一句 `MODULE_NOT_FOUND`：

```
未找到 RustPin 原生模块（darwin-arm64），请先执行 npm run build:native。
发现其他架构的产物：rustpin.darwin-x64.node
当前是 Apple Silicon（arm64），但只有 x64 产物。三种选择：
  1) 用 x64 版 Electron（自动走 Rosetta）加载它…
  2) 在任意 Apple Silicon Mac 上 npm run build:native 生成 darwin-arm64；
  3) 租一台按小时的 macOS 云主机构建。
```

**Mac 上的构建步骤**（Intel 或 Apple Silicon 都能出两个架构；Intel 只能编译 arm64、不能运行它）：

```bash
xcode-select --install
curl https://sh.rustup.rs -sSf | sh
rustup target add aarch64-apple-darwin x86_64-apple-darwin

cd RustPin/examples/electron && npm install
npm run build:native                                          # darwin-arm64
CARGO_BUILD_TARGET=x86_64-apple-darwin npm run build:native    # darwin-x64

# 两个产物都在 ../../artifacts/，校验后拷回本地
otool -l ../../artifacts/darwin-arm64/rustpin.darwin-arm64.node | grep -A4 LC_BUILD_VERSION   # minos 12.0
```

拿到 `artifacts/darwin-*/rustpin.darwin-*.node` 和同名 `.sha256` 后，在 GitHub Release 页面
「Edit → Attach binaries」直接拖上去即可，不需要改 CI。


## 五、性能（参考值）

本地 Xvfb 1920×1080、Linux x64、`node-release` profile（`opt-level=3` + `lto=thin`）：

| 操作 | 平均耗时 |
| --- | --- |
| `captureDisplay` 1920×1080 | ≈ 9.5 ms |
| `captureRegion` 400×300 | ≈ 0.5 ms（复用 X11 连接） |
| `encodePng` 1920×1080 | ≈ 21 ms |
| `savePng` 1920×1080 | ≈ 20 ms |

框选蒙层这种高频采样场景建议用 `captureRegion` + 只抓变化区域；4K 全屏建议走 `*Async`，
避免阻塞主进程的 IPC。

## 六、排错

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `Cannot find module '...node'` | 未构建或后缀不匹配 | `npm run build:native`，确认 `process.platform/arch` |
| `... is not a valid Win32 application` | 32/64 位不匹配 | Electron 是 ia32 就必须用 `win32-ia32-msvc` |
| 图片全黑 | macOS 无权限 / Win7 采到受保护内容 / Wayland | 见各平台说明 |
| `NODE_MODULE_VERSION` 报错 | 用了非 N-API 的模块 | 本模块是 N-API 8，不受 ABI 影响；检查是否混入别的插件 |
| `GLIBC_2.xx not found` | glibc 基线过高 | 在目标发行版上重新构建 |
