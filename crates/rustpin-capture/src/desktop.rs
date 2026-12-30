//! 「按显示器 / 按窗口 / 全屏合成」的取景接口（`.node` 与 Electron 示例使用）。
//!
//! 底座仍是 `xcap`，与本 crate 的 [`crate::capture_region`] 共用同一套拼屏逻辑：
//! 单屏直采、跨屏自动裁剪拼接，因此 `capture_all` 与 `capture_display` 不需要各自
//! 再写一份合成代码。

use rustpin_core::{virtual_bounds, CapturedFrame, MonitorInfo, PhysicalRect};
use xcap::{Monitor, Window};

use crate::backends::BackendCapabilities;
use crate::error::CaptureError;
use crate::{capture_region, copy_rgba_to_bgra};

/// 当前后端能力描述。
pub fn capabilities() -> BackendCapabilities {
    BackendCapabilities {
        backend: "xcap",
        platform: std::env::consts::OS,
        supports_display: true,
        supports_region: true,
        supports_window: true,
        // xcap 不提供「是否绘制光标」开关，光标由系统合成，这里如实标 false。
        supports_cursor: false,
        notes: "跨平台统一后端（xcap）：Windows 走 Desktop Duplication/GDI，macOS 走 CoreGraphics，Linux 走 X11/DBus",
    }
}

/// 枚举当前所有活动显示器（坐标为全局物理像素，主屏左上角为原点）。
pub fn enumerate_displays() -> Result<Vec<MonitorInfo>, CaptureError> {
    let mut out = Vec::new();
    for monitor in Monitor::all()? {
        let width = monitor.width()?;
        let height = monitor.height()?;
        if width == 0 || height == 0 {
            continue;
        }
        let scale = monitor.scale_factor().unwrap_or(1.0).max(1.0);
        out.push(MonitorInfo {
            id: monitor.id()? as usize,
            name: monitor.name().unwrap_or_else(|_| "Display".to_string()),
            bounds: PhysicalRect::new(monitor.x()?, monitor.y()?, width, height),
            dpi: (scale * 96.0).round() as u32,
            is_primary: monitor.is_primary()?,
        });
    }
    if out.is_empty() {
        return Err(CaptureError::NoMonitors);
    }
    Ok(out)
}

/// 抓取单块显示器；`index` 为 [`enumerate_displays`] 返回列表里的序号，`None` 表示主屏。
pub fn capture_display(index: Option<usize>) -> Result<CapturedFrame, CaptureError> {
    let monitors = enumerate_displays()?;
    let target = match index {
        Some(i) => monitors.get(i).ok_or(CaptureError::NoSuchDisplay)?,
        None => monitors
            .iter()
            .find(|m| m.is_primary)
            .or_else(|| monitors.first())
            .ok_or(CaptureError::NoMonitors)?,
    };
    capture_region(target.bounds)
}

/// 抓取覆盖所有显示器的完整虚拟桌面（多屏按全局坐标合成一张图）。
pub fn capture_all() -> Result<CapturedFrame, CaptureError> {
    let monitors = enumerate_displays()?;
    let bounds = virtual_bounds(&monitors).ok_or(CaptureError::NoMonitors)?;
    capture_region(bounds)
}

/// 按系统原生窗口句柄/ID 抓取单个窗口。
///
/// * Windows：`id` 即 `HWND`；
/// * macOS：`id` 即 `CGWindowID`；
/// * Linux：`id` 即 X11 `Window`。
pub fn capture_window(id: i64) -> Result<CapturedFrame, CaptureError> {
    let mut target = None;
    for window in Window::all()? {
        if window.id().map(|value| value as i64 == id).unwrap_or(false) {
            target = Some(window);
            break;
        }
    }
    let window = target.ok_or(CaptureError::WindowNotFound)?;

    let x = window.x()?;
    let y = window.y()?;
    let width = window.width()?;
    let height = window.height()?;
    if width == 0 || height == 0 {
        return Err(CaptureError::WindowNotFound);
    }

    let img = window.capture_image()?;
    let (img_w, img_h) = (img.width(), img.height());
    let needed = (img_w as usize)
        .checked_mul(img_h as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or(CaptureError::InvalidRegion)?;
    let mut bgra = vec![0u8; needed];
    copy_rgba_to_bgra(img.as_raw(), &mut bgra);

    CapturedFrame::new(PhysicalRect::new(x, y, img_w, img_h), bgra).map_err(CaptureError::Core)
}
