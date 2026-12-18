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

// 本 crate 不做 Rust 单测：napi 符号由 Node 运行时提供，单测二进制无法链接。
// `frame_to_image` / `image_to_frame` 的往返正确性由以下两处在真实运行时验证：
//   - examples/electron/test/smoke.js（含 BGRA 通道顺序断言）
//   - examples/electron/test/electron-main.js（nativeImage.createFromBitmap 直通）
