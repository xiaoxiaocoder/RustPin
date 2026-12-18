# 原生模块路线图 / TODO

当前 `.node` 只覆盖**截图**这一条主链路（用户主要关注点）。下面按优先级列出待办，
每一项都标了实现位置和已知风险，方便后续单独提 PR。

## P0 — 补齐截图体验

- [ ] **Wayland / xdg-desktop-portal 后端**
  - 位置：`crates/rustpin-capture/src/backends/linux.rs`
  - 方案：`ashpd` 或直接 D-Bus 调 `org.freedesktop.portal.Screenshot`，
    返回的是 PNG 文件 URI，需要解码（`CapturedFrame::decode_png` 已具备）。
  - 风险：Portal 每次调用都会弹系统授权；GNOME 下无法连续高频抓屏。
- [ ] **Windows 侧启用 DXGI（仅 Win8+）做高频预览**
  - 位置：`crates/rustpin-capture/src/backends/windows.rs`
  - 方案：运行时探测 `d3d11.dll` + `IDXGIOutput1::DuplicateOutput`，失败回退 GDI（现有逻辑）。
  - 收益：框选蒙层实时预览从 ~9ms 降到 ~1ms，且能拿到 HDR 正确色彩。
- [ ] **macOS ScreenCaptureKit 后端**（macOS 12.3+）
  - `CGDisplayCreateImage` 在 macOS 14 起 deprecated，且无法排除自身窗口。
  - 方案：ObjC2 绑定 `SCStream`，需要一次性的异步帧回调封装成 sync API。
- [ ] **光标合成**：macOS / Linux 后端目前 `supportsCursor=false`。
- [ ] **窗口列表 API**：`listWindows()` 返回 `{ id, title, app, bounds }`，
  让 Electron 侧能直接「按窗口截图」而不是自己找 id。

## P1 — 与桌面 App 能力对齐

- [ ] **OCR**：桌面端 `rustpin-ocr` 依赖 Windows OCR / PaddleOCR / MMMojo 运行时，
  跨平台需要重做（Tesseract / RapidOCR ONNX）。`.node` 侧建议先只开放
  「传入图片 → 返回文本」的接口，把模型分发交给 JS 层。
- [ ] **长截图（stitch）**：`rustpin-stitch` 是纯 Rust、无平台依赖，
  可以直接暴露 `stitch(frames[])`，难点在自动滚动的驱动（需要注入滚轮事件）。
- [ ] **录屏（recorder）**：Windows 端基于 Media Foundation，跨平台需要
  各自实现（macOS AVFoundation / Linux PipeWire），工作量大，暂不做。
- [ ] **贴图窗口 / 托盘 / 全局快捷键**：本质是 GUI 能力，建议留在 Electron 侧实现，
  `.node` 只提供截图与图像处理。

## P2 — 工程化

- [ ] 发布 npm 包：`rustpin-native` + 按平台的 `optionalDependencies`
  （`@rustpin/native-win32-x64-msvc` 等），沿用 napi-rs 的加载器约定。
- [ ] macOS 代码签名 / 公证，否则屏幕录制授权在分发后不可用。
- [ ] Windows 产物签名（`signtool`），避免 SmartScreen 拦截。
- [ ] 断言「Win7 可运行」：目前靠工具链版本 + API 白名单保证，
  建议加一个 Win7 虚拟机的冒烟 job（自建 runner）。
- [ ] 用 `cargo-deny` 锁定依赖许可与安全公告。
- [ ] 补充 `bench`（`criterion`）覆盖 `capture → encode` 全链路，防止回归。

## 已知限制（不是 bug）

| 限制 | 原因 |
| --- | --- |
| 纯 Wayland 不可用 | 见 P0 |
| Win7 只能是 GDI 路径，帧率上限约 30FPS | DXGI 需要 Win8 |
| macOS 混插 DPI 时跨屏原点可能偏 1~2px | CoreGraphics 只给点坐标，物理原点需推算 |
| `.node` 不含托盘/快捷键/贴图 | 这些属于 GUI 层，由宿主应用负责 |
