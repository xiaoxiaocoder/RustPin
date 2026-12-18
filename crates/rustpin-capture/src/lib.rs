//! 屏幕采集层。
//!
//! 上层有两类调用方：
//!
//! 1. Windows 桌面 App（`rustpin-app`）：走 [`capture_desktop`] / [`RecordingCapturer`]，
//!    DXGI Desktop Duplication 优先、GDI 回落，追求 30/60FPS 录屏吞吐；
//! 2. Electron `.node` 原生模块（`rustpin-napi`）：走 [`backends`] 里的统一接口，
//!    要求 **Windows 7 可用** 且覆盖 macOS(arm64/x64) 与信创 Linux(loongarch64/mips64el)。
//!
//! 两条路径共享 `rustpin_core::CapturedFrame`（自顶向下 32bpp BGRA），因此同一份
//! 图像处理、PNG 编码与 IPC 传输代码可以直接复用。

// 本项目 Windows 产物需支持 Win7，MSRV 固定为 1.77，因此不能用 `as_chunks`（需 1.88）。
// 新版 clippy 会建议替换 `chunks_exact`，这里显式关闭该 lint。
#![allow(clippy::chunks_exact_to_as_chunks)]

pub mod backends;
pub mod error;

#[cfg(windows)]
pub mod dxgi;
#[cfg(windows)]
pub mod dxgi_region;
#[cfg(windows)]
pub mod gdi;

#[cfg(windows)]
use rustpin_core::{virtual_bounds, CapturedFrame, MonitorInfo, PhysicalRect};
#[cfg(windows)]
use tracing::{debug, warn};

pub use error::CaptureError;

pub use backends::{
    backend_name, capabilities, capture_all, capture_display, capture_primary, capture_region,
    capture_window, enumerate_displays, BackendCapabilities,
};

/// 录屏专用的常驻采集器：优先 DXGI 持久复制会话，初始化失败时回落 GDI。
///
/// 仅 Windows 桌面 App 使用；`.node` 侧不暴露录屏（见 `docs/roadmap-addon.md`）。
#[cfg(windows)]
pub enum RecordingCapturer {
    Dxgi(dxgi_region::DxgiRegionCapturer),
    Gdi(gdi::GdiRegionCapturer),
}

#[cfg(windows)]
impl RecordingCapturer {
    /// 建立采集器；DXGI 不可用时只告警并回落 GDI。
    pub fn new(bounds: PhysicalRect) -> Result<Self, CaptureError> {
        match dxgi_region::DxgiRegionCapturer::new(bounds) {
            Ok(capturer) => Ok(Self::Dxgi(capturer)),
            Err(err) => {
                warn!("DXGI recording capture unavailable ({err}), falling back to GDI BitBlt");
                gdi::GdiRegionCapturer::new(bounds).map(Self::Gdi)
            }
        }
    }

    /// 当前生效的采集后端，用于日志与完成卡片。
    pub const fn backend(&self) -> &'static str {
        match self {
            Self::Dxgi(_) => "dxgi",
            Self::Gdi(_) => "gdi",
        }
    }

    /// DXGI 后端覆盖的输出数量（跨屏选区 > 1）；GDI 恒为 1。
    pub fn output_count(&self) -> usize {
        match self {
            Self::Dxgi(capturer) => capturer.output_count(),
            Self::Gdi(_) => 1,
        }
    }

    /// 抓一帧到 `dst`。返回 `true` 表示有新内容；
    /// 返回 `false` 表示这一拍画面没有变化（DXGI 静止语义），`dst` 保持上一帧内容。
    pub fn capture_into(
        &mut self,
        dst: &mut CapturedFrame,
        draw_cursor: bool,
    ) -> Result<bool, CaptureError> {
        match self {
            Self::Dxgi(capturer) => capturer.capture_into(dst, draw_cursor),
            Self::Gdi(capturer) => capturer.capture_into(dst, draw_cursor).map(|()| true),
        }
    }
}

/// 优先走 DXGI GPU 抓屏（HDR 显示器才做 FP16 色调映射，SDR 显示器原样直出），远程桌面、受限环境或驱动返回全黑帧时自动降级到 GDI BitBlt。
///
/// 与 [`RecordingCapturer`] 分开，避免影响截图 / 贴图 / 长截图链路。
#[cfg(windows)]
pub fn capture_desktop(monitors: &[MonitorInfo]) -> Result<CapturedFrame, CaptureError> {
    let bounds = virtual_bounds(monitors).ok_or(CaptureError::NoMonitors)?;

    match dxgi::capture_dxgi(bounds) {
        Ok(frame) if !is_likely_black_frame(&frame) => {
            debug!(
                width = frame.width(),
                height = frame.height(),
                "captured desktop via DXGI"
            );
            Ok(frame)
        }
        Ok(_) => {
            warn!("DXGI returned an uninitialized black frame, falling back to GDI BitBlt");
            gdi::capture_gdi(bounds)
        }
        Err(err) => {
            warn!("DXGI capture unavailable ({err}), falling back to GDI BitBlt");
            gdi::capture_gdi(bounds)
        }
    }
}

/// 均匀采样 64 个像素点，快速识别部分显卡驱动在新建 DXGI 复制会话时返回的未初始化全黑帧。
#[cfg(windows)]
fn is_likely_black_frame(frame: &CapturedFrame) -> bool {
    let total = frame.bgra.len() / 4;
    if total == 0 {
        return true;
    }
    let step = (total / 64).max(1);
    // 直接遍历切片，不额外分配采样数组。
    frame
        .pixels()
        .step_by(step)
        .all(|[_, g, r, _]| r == 0 && g == 0)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn black_frame_detection() {
        let bounds = rustpin_core::PhysicalRect::new(0, 0, 8, 8);
        let black = CapturedFrame::new(bounds, vec![0u8; 8 * 8 * 4]).unwrap();
        assert!(is_likely_black_frame(&black));

        let mut colored = vec![0u8; 8 * 8 * 4];
        colored[3] = 0xFF;
        colored[2] = 0x40;
        let frame = CapturedFrame::new(bounds, colored).unwrap();
        assert!(!is_likely_black_frame(&frame));
    }
}
