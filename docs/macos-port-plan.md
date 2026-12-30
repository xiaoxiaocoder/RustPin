# macOS 适配：现状矩阵与分阶段方案

> 分支：`feat/macos-support`（基线 `feat/crossplatform-merge` @ `bb2577a`）
> 目标机型：Intel MacBook Pro（macOS 12.7.6）+ 后续 arm64
> 本文只描述事实与取舍，不含未验证的结论。

## 1. 三句话结论

1. **窗口宿主层的平台隔离已经做完了**——`settings_ui/hosts/overlay/mod.rs` 已经是
   `cfg(windows)` 走 GDI 池化、`cfg(not(windows))` 走 `slint_overlay`，浮动条 / 贴图 / 弹窗 /
   胶囊 / 镂空框 / Toast 都各自带非 Windows 分支；这是之前跨平台移植的成果，不需要再"大改架构"。
2. **真正的缺口在平台层与产品形态**：剪贴板监听、托盘菜单、系统通知三处是空实现或 `Unsupported`；
   长截图实时缩略图、录屏标注层、录屏 MP4/音频是 Windows-only；`.app` 打包与 Info.plist 完全没有。
3. **本仓库从未在 macOS 上编译验证过**，所以第一步不是写代码，而是在 Mac 上跑一次
   `cargo check`，把真实错误清单拿回来，再按错误逐条修。

## 2. 现状矩阵

| 能力 | Windows 实现 | macOS 现状 | 结论 |
| --- | --- | --- | --- |
| 全屏截图蒙层 | `hosts/overlay/win`（CreateDIBSection + 脏区 BitBlt 池） | `hosts/overlay/slint_overlay.rs`（Slint 池化，754 行） | 已有，未真机验证 |
| 浮动控制条（录屏 / 长截图） | `hosts/bars/*`（内嵌 Win32 分支） | 同文件非 Windows 分支 | 已有 |
| 长截图实时缩略图 | `hosts/bars/stitch_preview.rs`（GDI 原生窗） | 整模块 `cfg(windows)`，无替代 | **缺口** |
| 贴图窗口 | `hosts/pin.rs` | 同文件非 Windows 分支 | 已有 |
| 剪贴板弹窗（Alt+V） | `hosts/clipboard_popup.rs` | 同文件非 Windows 分支 | 已有 |
| 顶部胶囊 / 倒计时 / 镂空框 / Toast | `hosts/feedback/*` | 同文件非 Windows 分支 | 已有 |
| 录屏 HUD | `record_ui/hud/state.rs`（CreateWindowEx + GetMessage 泵） | `hud/render.rs` 有非 Windows 分支，窗口宿主待确认 | **待验证** |
| 录屏标注层 | `record_ui/annot_overlay/win.rs` + `wndproc.rs` | 无 | **缺口** |
| 屏幕采集 | `xcap`（Desktop Duplication / GDI） | `xcap`（CoreGraphics） | 已有 |
| 屏幕录制 MP4 + 音频 | `rustpin-recorder`（MediaFoundation + WASAPI） | 占位实现直接返回错误 → 回退 GIF | **缺口（最大）** |
| 显示器枚举 | `platform/windows/monitor.rs` | `platform/macos/display.rs`（xcap） | 已有 |
| 可见窗口枚举（吸附） | UIA + Win32 | `platform/macos/window.rs`（xcap，无控件树） | 已有（元素吸附降级为空） |
| 剪贴板读写 | `arboard` | `arboard` | 已有 |
| 剪贴板监听 | 有 | `Err(Unsupported("clipboard listener"))` | **缺口** |
| 托盘图标 | Win32 | `tray-icon` | 已有（但无菜单） |
| 托盘菜单 | Win32 弹出菜单 | `show_context_menu` 空实现（注释：待 `muda`） | **缺口** |
| 系统通知 | 有 | `show_notification` 返回 `false` | **缺口**（需 `.app` Bundle + UNUserNotificationCenter） |
| 全局热键 | `RegisterHotKey` | `global-hotkey` | 已有，未验证 |
| 单实例 | 有 | `flock` | 已有 |
| 开机自启 | 注册表 | `~/Library/LaunchAgents/com.rustpin.app.plist` | 已有 |
| 保存 / 打开对话框 | Win32 对话框 | `rfd` | 已有 |
| 事件循环 | Slint `run_event_loop_until_quit` | 同（跨平台） | 已有 |
| 屏幕录制授权 | 不适用 | `CGPreflightScreenCaptureAccess` / `CGRequestScreenCaptureAccess` | 已有接口，缺 UI 引导 |
| `.app` 打包 / Info.plist | — | 无 | **缺口** |
| `.node` darwin 产物 | `win32-ia32/x64` | 无 | **缺口** |
| CI 覆盖 | `windows-latest` | `ci.yml` / `release.yml` 有 `macos-latest` 的 check+test 步骤 | 已配，未确认是否通过 |

## 3. 缺口清单（按优先级）

**P0 — 让 macOS 先"能编译、能截一张图"**

1. 在 Mac 上跑 `cargo check -p rustpin-app`，收集真实编译错误
2. 蒙层：全屏覆盖层级（`NSWindow.level = .screenSaver` 等价能力）、跨屏拼接、Retina 2x 坐标换算
3. 屏幕录制授权：未授权时抓屏是黑帧，需要在调起前探测并引导用户去「系统设置 → 隐私与安全性 → 屏幕录制」

**P1 — 常驻形态可用**

4. 托盘菜单：`muda` 菜单 + `MenuEvent` 接到 Slint 事件循环（菜单项与 `CMD_*` 常量一一对应）
5. 系统通知：`.app` Bundle + `UNUserNotificationCenter`（无 Bundle 时降级为静默）
6. 剪贴板监听：`NSPasteboard` `changeCount` 轮询（替代 `Unsupported`）

**P2 — 与 Windows 功能对齐**

7. 长截图的实时缩略图窗口（mac 用 Slint 小窗，不再走 GDI）
8. 录屏标注层（`annot_overlay` 的 Slint 版）
9. 录屏 HUD 的窗口宿主（确认 `hud/state.rs` 是否只在 Windows 下创建窗口）

**P3 — 录屏与分发**

10. MP4 + 系统声音/麦克风：`ScreenCaptureKit`（macOS 12.3+）或 `AVFoundation`；在此之前保持 GIF 回退
11. `.app` 打包：Info.plist（见下）+ 图标 + ad-hoc/开发者签名 + 可选公证
12. `.node` darwin-x64 / darwin-arm64 产物，Electron 示例与 CI 矩阵补齐

## 4. 验收命令（都在 Mac 上跑）

```bash
# 0) 环境
rustup target add x86_64-apple-darwin aarch64-apple-darwin   # 按机器需要
cargo check -p rustpin-app

# 1) 跨平台 crate 的测试（与 CI 的 macOS 任务一致）
cargo test -p rustpin-core -p rustpin-platform -p rustpin-stitch -p rustpin-ocr -p rustpin-app

# 2) 一次性截图模式（不经 Electron，最快验证蒙层）
cargo run -p rustpin-app -- --capture-overlay --output /tmp/shot.png
#   退出码：0 出图 / 2 取消 / 3 失败 / 5 只取色

# 3) 原生模块 + Electron 示例
cd examples/electron && node scripts/build-native.mjs --arch x64 --app && npm start
```

## 5. 打包要点（`.app`）

| Info.plist 键 | 值 | 原因 |
| --- | --- | --- |
| `CFBundleIdentifier` | `com.rustpin.app` | 与 LaunchAgent 标签保持一致，TCC 授权按 bundle id 记账 |
| `CFBundleExecutable` | `rustpin` | |
| `LSUIElement` | `1` | 菜单栏应用，不占 Dock（对齐 Windows 的托盘形态） |
| `NSHighResolutionCapable` | `true` | Retina 正确渲染 |
| `NSMicrophoneUsageDescription` | 文案 | 录屏开麦时必须，否则系统直接拒绝 |
| `CFBundleIconFile` | `.icns` | 菜单栏图标另有 `tray-icon` 的 template image |

注意：屏幕录制属于 TCC 运行时授权，不需要 plist 声明；但**签名不稳定会导致每次重编译后授权被重置**，开发期建议固定一个 ad-hoc 签名身份。

## 6. 需要拍板的决策点

1. **形态**：是否确认 `LSUIElement=1`（纯菜单栏、无 Dock 图标）？
2. **录屏**：这一轮先保持 GIF 回退，还是同步排期 ScreenCaptureKit（工作量大，且需要 macOS 12.3+）？
3. **最低系统**：按你的 Intel Mac 定 macOS 12，还是放到 11？
4. **打包方式**：自写脚本拼 `.app`（可控、无新依赖），还是引入 `cargo-bundle` / `cargo-packager`？
5. **产物目录**：`.node` 用 `darwin-x64` / `darwin-arm64`，与现有 `win32-ia32` / `win32-x64` 并排，是否符合你的 release 规划？

## 7. 明确不做

- 不重写 Windows 的 GDI 蒙层（它解决的是 Windows 合成器下的零闪烁问题，mac 不需要）
- 不为 macOS 复刻 UIA 控件树（元素吸附在 mac 上降级为空列表，功能可用、精度下降）
- 不在 Linux 云主机上尝试交叉编译 macOS（缺 Apple SDK，`cargo check --target *-apple-darwin` 无法进行）

## 8. 范围收敛（已实现，2026-12-30）

按需求确认：**macOS 不需要贴图、文字识别（OCR）、翻译、长截图、录屏**，这些能力整块按「不支持」处理，
不补实现。落地方式是一张能力表加三处拦截：

- `crates/rustpin-app/src/capabilities.rs`：`PIN` / `TEXT_RECOGNITION` / `TRANSLATE` /
  `LONG_SCREENSHOT` / `RECORD_SCREEN` 五个常量（Windows 全 `true`，macOS 全 `false`），
  外加 `UNSUPPORTED_TOOLBAR_KEYS` 与 `unsupported_outcome()`。
- **工具栏**：`config::visible_toolbar_actions_for` 过滤掉能力表里的键，按钮不渲染、不占位，
  也不写回用户配置。macOS 上工具栏因此只剩标注组 + 复制 / 保存 / 取消。
- **框选确认**：`session::pickers` 的 `confirm_pin` / `confirm_copy_text` / `confirm_translate` /
  `confirm_long_screenshot` / `confirm_record_screen` 一律返回 `None`。
- **事件入口**：`app::dispatch` 里的 `RecordScreen` / `PinClipboard` / `TogglePinsVisibility` /
  `RestoreLastPin` 直接拒绝并弹一条「当前平台暂不支持…」的提示；`app::capture` 在结果派发处
  再做一次兜底，任何路径冒出来的不支持结果都只写日志 + 提示，不进实现。
- 蒙层内联 OCR / 翻译（`overlay::actions::start_inline_ocr` / `start_inline_translation`）同样先查能力表。

因此第 3 节里的 P2（长截图缩略图、录屏标注层、录屏 HUD）与 P3 的 MP4 录屏**不再需要做**；
`rustpin-stitch` / `rustpin-recorder` 在 macOS 上保持「能编译、不调用」的状态。

**仍待处理**：`Cargo.toml` 的依赖裁剪（`ort`、MediaFoundation 相关依赖在 macOS 上仍会被编译，
只是不链接进运行路径）留到 mac 编译门通过之后再做——那需要给 `config` / `overlay` 里的
`OcrConfig` 类型加条件编译，在没有编译器的前提下改动风险高于收益。

## 9. 本机验证记录（Intel Mac / macOS 12.7.6 / rustc 1.101.0，2026-12-30）

第 8 节的能力表改动此前只在 Linux 云主机上盲写（云主机缺 `libpipewire`/`libclang`，`cargo check` 跑不动），
这一轮在真机 Intel Mac（x86_64、Xcode 完整）上补齐了编译、测试与运行验证。

**编译与测试**

- `cargo check -p rustpin-app`：通过。26 条 `dead_code` 警告全部是 macOS 下被能力表摘掉的
  `pin` / `record` 分支（`set_pins_topmost_suspended`、`render_record_annot_transparent`、
  `SaveDialogTopmostGuard` 等），无编译错误，能力表方案本身成立。
- `cargo test -p rustpin-core -p rustpin-platform`：全通过。
- `cargo test -p rustpin-app`：56 条全通过，但修掉两个真问题（见下）。

**修掉的两个问题（两者都不是「mac 专属」，Windows/Linux 同样踩得到）**

1. `pin::PinSaveDialogGuard::try_acquire` 同一线程锁重入死锁。原实现
   `set.insert(id).then_some(Self(id))`：`bool::then_some` 是急求值，重复登记时那个临时守卫会
   在 `MutexGuard` 仍存活时被析构，而它的 `Drop` 又要拿同一把 `std::sync::Mutex` ——
   单线程跑 `pin::tests::save_dialog_guards_deduplicate_pin_and_refcount_topmost_suspend`
   直接挂死在 0% CPU（mac 上卡了 15 分钟才靠 `sample` 抓到栈）。改为先在块内登记、释放锁，
   再构造守卫。
2. `config::toolbar::tests::record_and_demo_toolbars_normalize_and_reorder` 的期望值写死了
   `DEFAULT_DEMO_TOOLBAR_ORDER.len() - 1`，没把能力表过滤算进去（macOS 下演示工具栏里的 `pin`
   会被强制隐藏），改为按能力表计算期望数量。

另执行 `cargo fmt --all`，修掉 `capture_once.rs` / `rustpin-capture/src/lib.rs` /
`rustpin-napi/src/lib.rs` / `record_ui/hud/state.rs` 的既有 fmt 偏差（`cargo fmt --all -- --check`
此前在三平台上都红，卡住 Windows 的 exe 打包 job）。

**运行验证（真机）**

- `cargo build --profile node-release -p rustpin-napi` 通过，产出
  `target/node-release/librustpin_napi.dylib`（696 KB，`Mach-O 64-bit x86_64`）；改名为
  `rustpin-darwin-x64.node` 后被 Node v22 正常 `require`，19 个导出齐全。
- 抓屏实测（`CGPreflightScreenCaptureAccess` 返回 `true` 的环境）：`displays()` 报
  1440×900 / `dpi 192` / `scaleFactor 2`；`captureDisplay(0)` 199 ms、`captureRegion(100,100,400,300)`
  9 ms、`savePng` 落盘正确、`captureDisplayAsync` 64 ms。
- `captureNativeOverlay()` 在 mac 上按预期拒绝：「captureNativeOverlay 只在 Windows 上可用」。
- 托盘主程序启动正常（`RustPin ready in system tray hotkey=F1`）；`--capture-overlay --copy`
  成功呈现蒙层（`overlay windows presented monitors=1`）。启动通知在 mac 上失败（`notify` 空实现，
  与第 6 节记录一致）。

**新发现，待决策**

- **抓屏尺寸是逻辑像素（point）不是物理像素**：Retina 屏 `scaleFactor = 2`，但 `captureDisplay`
  返回 1440×900。当前 `rustpin-capture` 的 `enumerate` 也按 point 报宽高、`dpi = scale * 96`，
  内部自洽（框选坐标 → 帧坐标 1:1），所以本轮「框选 + 标注 + 复制/保存」可用；但与 Windows
  「帧=物理像素」的语义不一致，跨端共用蒙层/坐标代码时要显式换算。要么在 `rustpin-capture`
  统一成物理像素（mac 侧按 `scale_factor` 放大帧），要么把 `PhysicalRect` 的语义文档化。
- **CJK 断行缺少分词模型**：为省体积把 `icu_segmenter` 换成
  `new_for_non_complex_scripts`（`patches/parley_engine/src/analysis.rs`），运行时对中文/日文
  持续打印 `ICU4X data error: No segmentation model for complex script: Chinese/Japanese`，
  中文标注文本的换行退化为逐字断行、且日志被刷屏。若要恢复，需用 `new_auto` 并接受约 3 MB
  词典体积；若接受现状，至少要给这条 ICU 报错降噪（或在校验里断言不刷日志）。
