//! RustPin 截图能力的 Node-API 绑定。
//!
//! 设计目标是「一个 `.node` 同时伺候 Electron 22 和信创终端」：
//!
//! * **ABI**：固定 N-API 8，对应 Node 16（Electron 22 内嵌 Node 16.17），
//!   因此 Electron 22.3.24 ~ 22.3.27 与 Electron 30+ 都能直接 `require`，不需要 `electron-rebuild`；
//! * **数据面**：统一返回 BGRA8888 像素（与 `CapturedFrame`、Win32 DIB、CGImage、
//!   X11 ZPixmap 的 32bpp 排布一致），渲染进程可以直接 `new ImageData(new Uint8ClampedArray(buf), w, h)` 上屏；
//! * **线程**：所有 `*Async` 接口走 libuv 线程池，主进程不会被 GDI/`XGetImage` 阻塞。

use napi::bindgen_prelude::*;
use napi_derive::napi;
use rustpin_core::{CapturedFrame, PhysicalRect};

/// N-API 版本，与 `Cargo.toml` 里的 `napi8` 特性保持一致。
const NAPI_ABI_VERSION: u32 = 8;

fn map_err(err: rustpin_capture::CaptureError) -> Error {
    Error::from_reason(err.to_string())
}

fn core_err(err: rustpin_core::CoreError) -> Error {
    Error::from_reason(err.to_string())
}

#[napi(object)]
#[derive(Clone)]
pub struct DisplayInfo {
    /// 在当前显示器列表中的序号，用于 `captureDisplay(index)`。
    pub index: u32,
    /// 系统原生显示器标识（Windows HMONITOR / macOS CGDirectDisplayID / X11 无意义时为 -1）。
    pub id: f64,
    pub name: String,
    /// 全局物理像素坐标（主屏左上角为原点，左侧副屏可能为负数）。
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub dpi: u32,
    /// `dpi / 96`，把物理像素换算成 DIP/CSS 像素时使用。
    pub scale_factor: f64,
    pub is_primary: bool,
}

#[napi(object)]
#[derive(Clone)]
pub struct ImageData {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
    /// 目前固定为 `bgra`，即每像素 4 字节、行紧密排布、第 0 行在顶部。
    pub format: String,
    pub data: Buffer,
}

#[napi(object)]
pub struct BackendInfo {
    /// `gdi` / `coregraphics` / `x11`
    pub name: String,
    pub platform: String,
    pub arch: String,
    pub supports_display: bool,
    pub supports_region: bool,
    pub supports_window: bool,
    pub supports_cursor: bool,
    pub notes: String,
    pub napi_version: u32,
    pub version: String,
}

fn scale_factor_for(rect: &PhysicalRect) -> f64 {
    rustpin_capture::enumerate_displays()
        .ok()
        .and_then(|monitors| {
            monitors
                .into_iter()
                .find(|m| m.bounds.intersect(rect).is_some())
                .map(|m| m.scale_factor() as f64)
        })
        .filter(|scale| *scale >= 1.0)
        .unwrap_or(1.0)
}

fn frame_to_image(frame: CapturedFrame) -> ImageData {
    let scale_factor = scale_factor_for(&frame.bounds);
    ImageData {
        x: frame.bounds.x,
        y: frame.bounds.y,
        width: frame.bounds.width,
        height: frame.bounds.height,
        scale_factor,
        format: "bgra".to_string(),
        data: Buffer::from(frame.bgra),
    }
}

fn image_to_frame(image: ImageData) -> Result<CapturedFrame> {
    CapturedFrame::new(
        PhysicalRect::new(image.x, image.y, image.width, image.height),
        image.data.to_vec(),
    )
    .map_err(core_err)
}

#[napi]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[napi]
pub fn backend() -> BackendInfo {
    let caps = rustpin_capture::capabilities();
    BackendInfo {
        name: caps.backend.to_string(),
        platform: caps.platform.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        supports_display: caps.supports_display,
        supports_region: caps.supports_region,
        supports_window: caps.supports_window,
        supports_cursor: caps.supports_cursor,
        notes: caps.notes.to_string(),
        napi_version: NAPI_ABI_VERSION,
        version: env!("CARGO_PKG_VERSION").to_string(),
    }
}

#[napi]
pub fn displays() -> Result<Vec<DisplayInfo>> {
    let monitors = rustpin_capture::enumerate_displays().map_err(map_err)?;
    Ok(monitors
        .into_iter()
        .enumerate()
        .map(|(index, m)| {
            let scale_factor = m.scale_factor() as f64;
            DisplayInfo {
                index: index as u32,
                id: m.id as f64,
                name: m.name,
                x: m.bounds.x,
                y: m.bounds.y,
                width: m.bounds.width,
                height: m.bounds.height,
                dpi: m.dpi,
                scale_factor,
                is_primary: m.is_primary,
            }
        })
        .collect())
}

#[napi]
pub fn capture_display(index: Option<u32>) -> Result<ImageData> {
    let frame = rustpin_capture::capture_display(index.map(|v| v as usize)).map_err(map_err)?;
    Ok(frame_to_image(frame))
}

#[napi]
pub fn capture_all() -> Result<ImageData> {
    Ok(frame_to_image(
        rustpin_capture::capture_all().map_err(map_err)?,
    ))
}

#[napi]
pub fn capture_region(x: i32, y: i32, width: u32, height: u32) -> Result<ImageData> {
    let frame =
        rustpin_capture::capture_region(PhysicalRect::new(x, y, width, height)).map_err(map_err)?;
    Ok(frame_to_image(frame))
}

#[napi]
pub fn capture_window(id: i64) -> Result<ImageData> {
    Ok(frame_to_image(
        rustpin_capture::capture_window(id).map_err(map_err)?,
    ))
}

#[napi]
pub fn encode_png(image: ImageData) -> Result<Buffer> {
    let frame = image_to_frame(image)?;
    let png = frame.encode_png().map_err(core_err)?;
    Ok(Buffer::from(png))
}

/// 直接落盘，省掉「Node 侧再拷一份 Buffer」的开销。
#[napi]
pub fn save_png(image: ImageData, path: String) -> Result<String> {
    let frame = image_to_frame(image)?;
    let mut png = Vec::new();
    frame.encode_png_into(&mut png).map_err(core_err)?;
    if let Some(parent) = std::path::Path::new(&path).parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|err| Error::from_reason(format!("mkdir failed: {err}")))?;
        }
    }
    std::fs::write(&path, &png)
        .map_err(|err| Error::from_reason(format!("write {path} failed: {err}")))?;
    Ok(path)
}

#[napi]
pub fn crop(image: ImageData, x: i32, y: i32, width: u32, height: u32) -> Result<ImageData> {
    let frame = image_to_frame(image)?;
    let cropped = frame
        .crop_global(PhysicalRect::new(x, y, width, height))
        .ok_or_else(|| Error::from_reason("crop region does not intersect image"))?;
    Ok(frame_to_image(cropped))
}

#[napi]
pub fn has_screen_capture_permission() -> bool {
    #[cfg(target_os = "macos")]
    {
        rustpin_capture::backends::macos::has_screen_capture_permission()
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

#[napi]
pub fn request_screen_capture_permission() -> bool {
    #[cfg(target_os = "macos")]
    {
        rustpin_capture::backends::macos::request_screen_capture_permission()
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

#[derive(Clone)]
enum Request {
    Display(Option<usize>),
    All,
    Region(PhysicalRect),
    Window(i64),
}

impl Request {
    fn run(self) -> Result<CapturedFrame> {
        match self {
            Request::Display(index) => rustpin_capture::capture_display(index).map_err(map_err),
            Request::All => rustpin_capture::capture_all().map_err(map_err),
            Request::Region(rect) => rustpin_capture::capture_region(rect).map_err(map_err),
            Request::Window(id) => rustpin_capture::capture_window(id).map_err(map_err),
        }
    }
}

/// libuv 线程池任务：截图在 Node 主线程之外执行。
pub struct CaptureTask {
    request: Request,
}

impl Task for CaptureTask {
    type Output = CapturedFrame;
    type JsValue = ImageData;

    fn compute(&mut self) -> Result<Self::Output> {
        self.request.clone().run()
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(frame_to_image(output))
    }
}

#[napi(ts_return_type = "Promise<ImageData>")]
pub fn capture_display_async(index: Option<u32>) -> AsyncTask<CaptureTask> {
    AsyncTask::new(CaptureTask {
        request: Request::Display(index.map(|v| v as usize)),
    })
}

#[napi(ts_return_type = "Promise<ImageData>")]
pub fn capture_all_async() -> AsyncTask<CaptureTask> {
    AsyncTask::new(CaptureTask {
        request: Request::All,
    })
}

#[napi(ts_return_type = "Promise<ImageData>")]
pub fn capture_region_async(x: i32, y: i32, width: u32, height: u32) -> AsyncTask<CaptureTask> {
    AsyncTask::new(CaptureTask {
        request: Request::Region(PhysicalRect::new(x, y, width, height)),
    })
}

#[napi(ts_return_type = "Promise<ImageData>")]
pub fn capture_window_async(id: i64) -> AsyncTask<CaptureTask> {
    AsyncTask::new(CaptureTask {
        request: Request::Window(id),
    })
}

/* ------------------------------------------------ 调起原生框选蒙层（Windows） */

/// `captureNativeOverlay` 的参数。
#[napi(object)]
#[derive(Clone)]
pub struct NativeOverlayOptions {
    /// `rustpin.exe` 的绝对路径；不传则依次尝试 `RUSTPIN_APP_PATH`、`PATH`。
    pub app_path: Option<String>,
    /// PNG 落盘路径；不传时写系统临时目录，结果里会返回实际路径。
    pub output: Option<String>,
    /// 是否额外把结果写入剪贴板（默认 `false`，由 JS 侧自己写剪贴板更可控）。
    pub copy: Option<bool>,
    /// 是否启用窗口吸附（默认 `true`）。
    pub snap_windows: Option<bool>,
    /// 需要从截图工具栏隐藏的按钮键（黑名单）；键名见 `rustpin.exe --help` 与 README 的工具栏键表。
    pub hide_tools: Option<Vec<String>>,
    /// 等待用户框选的最长毫秒数，默认 10 分钟。
    pub timeout_ms: Option<u32>,
    /// 是否隐藏蒙层里的快捷键引导；不传时跟随用户配置，`true` 会补 `--no-guide`。
    pub hide_shortcut_guide: Option<bool>,
    /// 内置快捷键白名单（语义键名，如 `['esc','copy']`）；不传或传 `['all']` 表示不限制，
    /// 不在名单里的快捷键在蒙层里一律吞掉。`copy` 同时覆盖 `Ctrl+C` 与 `Enter`。
    pub allow_keys: Option<Vec<String>>,
    /// 是否隐藏顶部徽标条里的「实时刷新」按钮；`true` 会补 `--no-refresh`。
    pub hide_refresh_badge: Option<bool>,
}

/// `captureNativeOverlay` 的结果。
#[napi(object)]
pub struct NativeOverlayResult {
    /// 子进程退出码：0 成功、2 取消、3 失败、5 只取了颜色。
    pub exit_code: i32,
    pub cancelled: bool,
    /// PNG 的绝对路径；取消或失败时为 `null`。
    pub path: Option<String>,
    pub width: u32,
    pub height: u32,
    /// 只取颜色时返回的 `#rrggbb`。
    pub color: Option<String>,
    /// 实际使用的 `rustpin.exe` 路径，方便排查。
    pub app_path: String,
}

/// 一次性蒙层子进程的可执行文件名：Windows 是 `rustpin.exe`，macOS 是裸二进制 `rustpin`。
#[cfg(target_os = "windows")]
const OVERLAY_EXE: &str = "rustpin.exe";
#[cfg(target_os = "macos")]
const OVERLAY_EXE: &str = "rustpin";

#[cfg(any(target_os = "windows", target_os = "macos"))]
fn png_size(path: &std::path::Path) -> Option<(u32, u32)> {
    use std::io::Read;
    let mut file = std::fs::File::open(path).ok()?;
    let mut head = [0u8; 24];
    file.read_exact(&mut head).ok()?;
    if &head[..8] != b"\x89PNG\r\n\x1a\n" {
        return None;
    }
    let width = u32::from_be_bytes([head[16], head[17], head[18], head[19]]);
    let height = u32::from_be_bytes([head[20], head[21], head[22], head[23]]);
    Some((width, height))
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
fn resolve_app_path(explicit: Option<String>) -> Option<std::path::PathBuf> {
    use std::path::PathBuf;
    if let Some(path) = explicit {
        if !path.trim().is_empty() {
            return Some(PathBuf::from(path));
        }
    }
    if let Ok(path) = std::env::var("RUSTPIN_APP_PATH") {
        if !path.trim().is_empty() {
            return Some(PathBuf::from(path));
        }
    }
    // `split_paths` 自己处理平台分隔符（Windows `;`、macOS `:`），不用手写。
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let candidate = dir.join(OVERLAY_EXE);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
fn run_native_overlay(options: &NativeOverlayOptions) -> Result<NativeOverlayResult> {
    #[cfg(target_os = "windows")]
    use std::os::windows::process::CommandExt;
    use std::path::PathBuf;
    use std::time::{Duration, Instant};

    /// `CREATE_NO_WINDOW`：不要给 Electron 弹一个黑色控制台（仅 Windows 需要）。
    #[cfg(target_os = "windows")]
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let app = resolve_app_path(options.app_path.clone()).ok_or_else(|| {
        Error::from_reason(
            "找不到 rustpin.exe：请传 appPath、设置环境变量 RUSTPIN_APP_PATH，或把它放进 PATH",
        )
    })?;

    let output = match options.output.clone() {
        Some(path) if !path.trim().is_empty() => PathBuf::from(path),
        _ => {
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0);
            std::env::temp_dir().join(format!(
                "rustpin-overlay-{}-{stamp}.png",
                std::process::id()
            ))
        }
    };
    let _ = std::fs::remove_file(&output);
    let _ = std::fs::remove_file(output.with_extension("txt"));

    let mut command = std::process::Command::new(&app);
    command
        .arg("--capture-overlay")
        .arg("--output")
        .arg(&output);
    // 只有 Windows 需要免控制台；macOS 的 GUI 子进程不弹终端。
    #[cfg(target_os = "windows")]
    command.creation_flags(CREATE_NO_WINDOW);
    if options.copy.unwrap_or(false) {
        command.arg("--copy");
    }
    if !options.snap_windows.unwrap_or(true) {
        command.arg("--no-snap");
    }
    if options.hide_shortcut_guide.unwrap_or(false) {
        command.arg("--no-guide");
    }
    if options.hide_refresh_badge.unwrap_or(false) {
        command.arg("--no-refresh");
    }
    // 内置快捷键白名单：语义键名逗号拼接成单个参数，避免被拆成多个 token。
    if let Some(allow) = options.allow_keys.as_ref() {
        let keys: Vec<&str> = allow
            .iter()
            .map(|key| key.trim())
            .filter(|key| !key.is_empty())
            .collect();
        if !keys.is_empty() {
            command.arg("--allow-keys").arg(keys.join(","));
        }
    }
    // 工具栏按钮黑名单：逗号拼接成单个参数，避免命令行被拆成多个 token。
    if let Some(hide_tools) = options.hide_tools.as_ref() {
        let keys: Vec<&str> = hide_tools
            .iter()
            .map(|key| key.trim())
            .filter(|key| !key.is_empty())
            .collect();
        if !keys.is_empty() {
            command.arg("--hide-tools").arg(keys.join(","));
        }
    }

    let mut child = command
        .spawn()
        .map_err(|err| Error::from_reason(format!("启动 {} 失败：{err}", app.display())))?;

    let timeout = Duration::from_millis(
        options
            .timeout_ms
            .map(u64::from)
            .filter(|ms| *ms > 0)
            .unwrap_or(10 * 60 * 1000),
    );
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = std::fs::remove_file(&output);
                    return Err(Error::from_reason(format!(
                        "原生框选超过 {} ms 未结束，已终止",
                        timeout.as_millis()
                    )));
                }
                std::thread::sleep(Duration::from_millis(30));
            }
            Err(err) => {
                return Err(Error::from_reason(format!("等待子进程失败：{err}")));
            }
        }
    };

    let exit_code = status.code().unwrap_or(-1);
    let app_path = app.to_string_lossy().into_owned();
    let mut result = NativeOverlayResult {
        exit_code,
        cancelled: false,
        path: None,
        width: 0,
        height: 0,
        color: None,
        app_path,
    };

    match exit_code {
        0 => {
            let (width, height) = png_size(&output).ok_or_else(|| {
                Error::from_reason(format!(
                    "rustpin.exe 返回成功，但 {} 不是有效的 PNG",
                    output.display()
                ))
            })?;
            result.path = Some(output.to_string_lossy().into_owned());
            result.width = width;
            result.height = height;
            Ok(result)
        }
        2 => {
            result.cancelled = true;
            let _ = std::fs::remove_file(&output);
            Ok(result)
        }
        5 => {
            let side = output.with_extension("txt");
            result.color = std::fs::read_to_string(&side).ok();
            let _ = std::fs::remove_file(&side);
            Ok(result)
        }
        // 非预期退出码（如 2170 = STATUS_STACK_BUFFER_OVERRUN，GS Cookie 检测到栈破坏）：
        // 先看看 PNG 文件是否已经写出来了——如果子进程崩在 write_png 之后，那就当成功处理。
        other => {
            if let Some((width, height)) = png_size(&output) {
                eprintln!(
                    "capture-native-overlay: rustpin.exe exited with code {other}, \
                     but {} is a valid PNG ({width}x{height}) — treating as success",
                    output.display()
                );
                result.exit_code = 0; // 归一化成成功，避免上层误判
                result.path = Some(output.to_string_lossy().into_owned());
                result.width = width;
                result.height = height;
                Ok(result)
            } else {
                Err(Error::from_reason(format!(
                    "rustpin.exe --capture-overlay 退出码 {other}，详见应用日志"
                )))
            }
        }
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn run_native_overlay(_options: &NativeOverlayOptions) -> Result<NativeOverlayResult> {
    Err(Error::from_reason(
        "captureNativeOverlay 只在 Windows / macOS 上可用：其他平台请直接用 captureDisplay/captureRegion + 自绘蒙层",
    ))
}

/// 调起 RustPin 的**原生**框选蒙层（Windows / macOS），选好并标注后返回 PNG 路径。
///
/// 这是「宿主要和 RustPin 桌面版完全一致的截图体验」时的入口：
/// 蒙层由 `rustpin.exe`（Windows）或 `rustpin`（macOS）的窗口绘制，结果是合成好标注的 PNG。
#[napi]
pub fn capture_native_overlay(options: NativeOverlayOptions) -> Result<NativeOverlayResult> {
    run_native_overlay(&options)
}

/// `captureNativeOverlay` 的异步版：子进程等待在 libuv 线程池里，不阻塞 Electron 主进程。
pub struct NativeOverlayTask {
    options: NativeOverlayOptions,
}

impl Task for NativeOverlayTask {
    type Output = NativeOverlayResult;
    type JsValue = NativeOverlayResult;

    fn compute(&mut self) -> Result<Self::Output> {
        run_native_overlay(&self.options)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi(ts_return_type = "Promise<NativeOverlayResult>")]
pub fn capture_native_overlay_async(options: NativeOverlayOptions) -> AsyncTask<NativeOverlayTask> {
    AsyncTask::new(NativeOverlayTask { options })
}

// 本 crate 不做 Rust 单测：napi 符号由 Node 运行时提供，单测二进制无法链接。
// `frame_to_image` / `image_to_frame` 的往返正确性由以下两处在真实运行时验证：
//   - examples/electron/test/smoke.js（含 BGRA 通道顺序断言）
//   - examples/electron/test/electron-main.js（nativeImage.createFromBitmap 直通）
