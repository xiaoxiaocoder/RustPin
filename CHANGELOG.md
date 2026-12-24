# 更新日志

## [Unreleased] — 跨平台主线合并（dev 基座 + Electron 原生模块）

### ✨ 新增功能
- **主线切到 `dev` 的 Slint 蒙层与 xcap 采集**：`crates/rustpin-app` 全量采用 `dev` 分支（Slint 1.19 全屏无边框蒙层、录屏/拼接/HUD 组件），`crates/rustpin-capture` 沿用 `dev` 的 xcap 统一后端（Windows / macOS / Linux 同一套代码）。
- **移植 `rustpin-napi` 原生模块**：Node-API 8 的 `.node`，Electron 22.3.24 ~ 22.3.27 可直接 `require`，无需 `electron-rebuild`；提供 `displays` / `captureDisplay` / `captureRegion` / `captureWindow` / `captureAll` / `crop` / `encodePng` / `savePng` 及对应 `*Async` 线程池版本。
- **`rustpin-capture::desktop` 取景接口**：在 xcap 之上补齐 `.node` 需要的 `enumerate_displays` / `capabilities` / `capture_display` / `capture_all` / `capture_window`，复用 `capture_region` 的单屏直采与跨屏拼接逻辑，不重复实现合成。
- **macOS 屏幕录制授权探测**：`backends::macos::{has,request}_screen_capture_permission()` 直接声明 `CoreGraphics` 两个 C 接口，未授权时 `xcap` 会拿到黑帧，`.node` 侧可先探测再提示。
- **Electron 示例与自动化回归**：`examples/electron` 迁入本分支，整屏 / 区域 / 窗口 / 裁剪 / PNG / 剪贴板 / 原生蒙层（桩）/ 第三方截图插件全套用例，62 通过 / 0 失败。

### 🚀 优化与性能
- **`CapturedFrame` 复用型转换**：新增 `zeroed()`、`stride()`、`blit()`、`to_rgba8()`、`write_rgba8_into()`、`encode_png_into()`，PNG 编码与多屏合成不再逐帧分配。
- **产物按架构分目录**：`artifacts/<平台>-<架构>/`（`win32-ia32`、`win32-x64`、`darwin-arm64`……），`.node` 与 `rustpin.exe` 同架构配对存放，避免 x64 exe 配 ia32 `.node` 时报「找不到入口点」。
- **`build-native.mjs` 支持 `--app`**：一次产出同架构的 `.node` 与 `rustpin.exe`，落盘前读二进制头校验架构，不符即拒绝写入。
- **`.node` 专用构建 profile**：`node-release`（`panic=unwind` + `opt-level=3` + `lto=thin`），避免 `release` 的 `panic=abort` 把整个 Electron 进程带走。

### 🐛 问题修复
- **`resolveRustpinApp` 分目录查产物**：优先 `artifacts/<平台>-<架构>/rustpin.exe`，再回落老布局与 `target/{release,debug}`；找到后核对位数，不一致给出明确提示。
- **架构断言覆盖目录名**：`suite-native.js` 除文件名外还校验「产物所在目录名」与二进制头是否一致，并顺带校验同目录 exe 的位数。

### 🧭 已知限制
- **`rustpin.exe --capture-overlay` 尚未回到本分支**：`dev` 基座的 `rustpin-app` 没有一次性蒙层入口，`.node` 的 `captureNativeOverlay` 目前只会报错；框选蒙层需按 Slint 版本重写（阶段 2）。
- **`--hide-tools` 等蒙层按钮参数未实现**：Slint 侧应以模型过滤实现，与 CLI / N-API 参数一并落地（阶段 2）。
- 跨平台 CI 与三平台产物矩阵、`win32-ia32` 的 `rustpin.exe` 交叉构建步骤仍待补（阶段 3）。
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
