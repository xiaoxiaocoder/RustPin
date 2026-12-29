# 更新日志

## [Unreleased] — Electron 原生模块与跨平台截图后端

### ✨ 新增功能
- **Electron 示例接入第三方截图插件**：`examples/electron/libs/screenshot/` 提供 `screencapture.node`（Qt 蒙层 + 标注）的适配层，按 `electron-v<主次版本>-<platform>-<arch>/` 自动挑产物，剥掉原工程对 `@electron/remote` / `BrowserWindow.mainWindow` / 私有 `utils.js` 的依赖；新增 IPC `screenshot:info`、`screenshot:capture` 与渲染进程桥 `window.rustpinScreenshot`，结果从系统剪贴板取回。适配层带三重保护：并发拒绝、5s 启动守卫、超时报错附最近一次抓屏尺寸。同时**移除**示例自带的 HTML 蒙层（`renderer/overlay.html`、`overlay.js`、`test/overlay-preview.js` 及 `rustpin:select-region` / `overlay:commit` / `overlay:cancel` 三个 IPC）。
- **原生蒙层：Electron 里调起 RustPin 桌面版的框选层**：`rustpin.exe --capture-overlay --output <png> [--copy] [--no-snap]` 新增一次性截图模式（不抢单实例锁、不建托盘、不注册热键），`.node` 侧对应 `captureNativeOverlay` / `captureNativeOverlayAsync`，返回合成好标注的 PNG，退出码区分 `0` 成功 / `2` 取消 / `3` 失败 / `5` 只取色；Electron 示例加「框选截图（原生蒙层）」入口并默认先隐藏宿主窗口。
- **新增 `rustpin-napi` 原生模块**：把截图内核编译成 Node-API 8 的 `.node`，Electron 22.3.24 ~ 22.3.27 可直接 `require`，无需 `electron-rebuild`；提供 `displays` / `captureDisplay` / `captureRegion` / `captureWindow` / `captureAll` / `crop` / `encodePng` / `savePng` 及对应 `*Async` 线程池版本。
- **macOS 采集后端（CoreGraphics）**：枚举显示器、逐屏采集后按全局坐标合成跨屏选区，窗口截图走 `CGWindowListCreateImage`，并暴露屏幕录制权限探测/申请接口。
- **Linux / 信创采集后端（X11）**：基于纯 Rust 的 `x11rb`，RandR 1.5 枚举显示器，`GetImage` 抓屏；线程内复用 X11 连接，框选高频采样不再重复握手。
- **Electron 示例与自动化测试**：`examples/electron` 提供整屏、框选蒙层、复制、保存示例，以及纯 Node 冒烟（含 BGRA 通道顺序断言）与真实 Electron 进程测试。
- **多架构构建流水线**：新增 `node-addon.yml`（Win x64/x86、macOS x64/arm64、Linux x64/arm64）与 `node-addon-xinchuang.yml`（loongarch64 / mips64el 自建 runner），tag 构建自动附加产物到 GitHub Release。
- **龙芯产物分新旧世界两版**：`linux-loong64-gnu`（新世界，zigbuild 交叉，glibc 2.36）与 `linux-loong64-legacy-gnu`（旧世界，QEMU 里用龙芯 rustup 原生编译，glibc 2.28，覆盖麒麟 V10 SP3 2403 / Loongnix 20.x）。旧世界不能用官方 rustup（其 std 基线是 2.36），构建脚本 `scripts/build-loong64-legacy.sh` 会断言产物 GLIBC 需求不超过 2.28。
- **信创架构改为 zigbuild 交叉构建**：`node-addon.yml` 新增 `build-linux-xinchuang` job，在托管 x86_64 runner 上用 `cargo-zigbuild` 直接产出 `linux-loong64-gnu`（glibc 2.36 基线）与 `linux-mips64el-gnu`（glibc 2.23 基线），不再依赖自建机器；构建后断言产物真实引用的 GLIBC 版本不超过声明基线。`node-addon-xinchuang.yml` 保留给 glibc 2.28 的 LoongArch 原生编译。

### 🚀 优化与性能
- **采集层与平台解耦**：`rustpin-capture` 拆出 `backends` 模块，统一 `enumerate_displays` / `capture_display` / `capture_region` / `capture_window` 契约，Windows 桌面 App 的 DXGI 链路保持原样。
- **`CapturedFrame` 零冗余拷贝**：新增 `pixels()`、`write_rgba8_into()`、`zeroed()`、`blit()`，PNG 编码复用调用方缓冲区；`is_likely_black_frame` 改为直接遍历切片，去掉采样数组分配。
- **`.node` 专用构建 profile**：新增 `node-release`（`panic=unwind` + `opt-level=3` + `lto=thin`），避免 `release` 的 `panic=abort` 把整个 Electron 进程带走。
- **`build.rs` 支持交叉编译**：改用 `CARGO_CFG_TARGET_OS` 判断目标平台（原来用宿主 `cfg`，在 Linux/CI 上交叉构建 Windows App 时会漏掉清单与图标），并在缺少 `rc.exe` 时降级为告警。

### 🐛 问题修复
- **Win7 DPI 兼容**：`GetDpiForMonitor` 改为 `GetProcAddress` 动态解析（Win8.1+ 才存在），Win7 回退 `GetDeviceCaps`，避免 `.node` 在 Win7 上因缺符号加载失败。
- **X11 DPI 抖动**：显示器 DPI 吸附到 96/120/144 等常见档位，不再把 1.04 这类 `scaleFactor` 传给前端。

### 🔧 工程与构建
- Rust 1.77.2 + `Cargo.lock` v3：Windows 产物固定用最后一个支持 Win7 的工具链，依赖钉版（`napi-build 2.1.3`、`unicode-segmentation 1.12`）。
- 移除 `rustpin-core` / `rustpin-capture` 中的 `slice::as_chunks`（需 Rust 1.88），改用 `chunks_exact`。

### 📝 文档
- `docs/electron-addon.md` 增加「原生蒙层」小节（CLI 契约、退出码、`extraResources` 分发写法、前台权限说明）
- 新增 `docs/runner-setup.md`（自建 runner 注册、标签对齐、切换自建 Mac runner、验收与排错）
- 新增 `docs/electron-addon.md`（接入、API、平台差异、性能与排错），并记录实测兼容性基线（Win7 导入表、glibc 2.17、macOS minos 12）、`docs/cross-build.md`（交叉编译、glibc 基线、自建 runner）、`docs/roadmap-addon.md`（OCR / 录屏 / Wayland 等待办）。

### 🧭 已知限制
- macOS 产物部署目标钉在 **12.0（Monterey）**，macOS 11 及以下不可用（`otool -l` 的 `minos` 已由 CI 校验）。
- 纯 Wayland 会话暂不支持（需 `xdg-desktop-portal`）；Windows 7 仅 GDI 路径（DXGI 需要 Win8+）；`.node` 不含托盘、全局快捷键、贴图、OCR 与录屏。

## [v0.4.1] - 2026-12-15 — 快捷键录制、长截图流畅度与图标细节修复

### 🚀 优化与性能
- **图像编辑器拖拽流畅度大幅提升**：引入持久化 GDI 双缓冲位图、`CanvasOnly` 增量重绘与视口滚动像素复用，消除长截图平移、条带裁切与框选裁剪拖动时的掉帧卡顿。
- **长截图悬浮工具栏拖动防卡顿**：拖动长截图悬浮工具栏期间自动暂停 80ms 同步 GDI 抓屏定时器，避免抓屏阻塞拖拽消息循环。

### 🐛 问题修复
- **支持录制 `PrintScreen` 快捷键**：修复 Windows 下 `PrintScreen`（`VK_SNAPSHOT`）仅触发 `WM_KEYUP` / `WM_SYSKEYUP` 导致设置页无法录制该按键的问题。
- **统一图像编辑器标题栏图标**：将图像编辑器左上角图标替换为真实的 RustPin 应用图标，与调色板及任务栏保持一致。

### 📦 下载与校验
- CNB 国内高速源：`https://cnb.cool/rustpin.cnb/RustPin/-/releases/tag/v0.4.1`
- GitHub Releases：`https://github.com/just4pepsi/RustPin/releases/tag/v0.4.1`
- 产物清单：`rustpin.exe`（Windows x64 单文件便携版）与 `rustpin.exe.sha256`（SHA-256 校验文件）
