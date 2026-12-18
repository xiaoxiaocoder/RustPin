//! 跨平台采集后端。
//!
//! 统一契约：所有坐标与输出分辨率都是**物理像素**，且 `CapturedFrame::bounds`
//! 使用全局虚拟桌面坐标（主屏左上角为原点，允许负值）。Electron 侧可以直接把
//! `bounds` 除以 `scaleFactor` 换算成 DIP/CSS 像素做框选蒙层。
//!
//! | 平台 | 后端 | 多屏 | 窗口 | 备注 |
//! | --- | --- | --- | --- | --- |
//! | Windows | GDI BitBlt（Win7 可用） | 支持 | PrintWindow | DXGI 仅在桌面 App 内使用 |
//! | macOS | CoreGraphics | 逐屏采集后合成 | CGWindowListCreateImage | 需屏幕录制权限 |
//! | Linux | X11 XGetImage + RandR | 支持 | 窗口 drawable | Wayland 走 portal，暂未实现 |

use rustpin_core::{CapturedFrame, PhysicalRect};

use crate::error::CaptureError;

#[cfg(windows)]
pub mod windows;
#[cfg(windows)]
pub use windows as platform;

#[cfg(target_os = "macos")]
pub mod macos;
#[cfg(target_os = "macos")]
pub use macos as platform;

#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(target_os = "linux")]
pub use linux as platform;

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
pub mod unsupported;
#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
pub use unsupported as platform;

/// 后端能力声明，供 Electron 侧做功能探测（避免在不同机器上盲目调窗口截图）。
#[derive(Debug, Clone, Copy)]
pub struct BackendCapabilities {
    /// 后端标识，例如 `gdi` / `coregraphics` / `x11`。
    pub backend: &'static str,
    /// 目标平台，例如 `windows` / `macos` / `linux`。
    pub platform: &'static str,
    pub supports_display: bool,
    pub supports_region: bool,
    pub supports_window: bool,
    /// 是否能把系统鼠标光标画进截图。
    pub supports_cursor: bool,
    /// 需要用户/系统配合的额外说明（权限、Wayland、远程桌面等）。
    pub notes: &'static str,
}

pub use platform::{
    backend_name, capabilities, capture_all, capture_display, capture_window, enumerate_displays,
};

/// 区域截图（全局物理像素坐标）。
pub fn capture_region(rect: PhysicalRect) -> Result<CapturedFrame, CaptureError> {
    let monitors = enumerate_displays()?;
    let bounds = rustpin_core::virtual_bounds(&monitors).ok_or(CaptureError::NoMonitors)?;
    let clipped = rect
        .intersect(&bounds)
        .ok_or(CaptureError::InvalidRegion(rect))?;
    if clipped.is_empty() {
        return Err(CaptureError::InvalidRegion(rect));
    }
    platform::capture_region_raw(clipped)
}

/// 主屏截图。
pub fn capture_primary() -> Result<CapturedFrame, CaptureError> {
    capture_display(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capabilities_are_consistent_across_backends() {
        let caps = capabilities();
        assert!(!caps.backend.is_empty());
        assert!(!caps.platform.is_empty());
        // 桌面采集至少要有整屏或区域能力之一。
        assert!(caps.supports_display || caps.supports_region);
    }
}
