//! macOS 显示器枚举实现（复用跨平台 `xcap::Monitor`）。
//!
//! `xcap` 按 point 报显示器几何、却按物理像素返回图像（Retina 1440×900 pt → 2880×1800 px），
//! 这里统一换算成物理像素，与 `rustpin_capture` / Windows 侧语义一致。

use rustpin_core::{MonitorInfo, PhysicalRect};
use xcap::Monitor;

use crate::error::PlatformError;

pub fn enumerate_monitors() -> Result<Vec<MonitorInfo>, PlatformError> {
    let all = Monitor::all().map_err(|e| PlatformError::Native(e.to_string()))?;
    let mut monitors = Vec::with_capacity(all.len());
    for monitor in all {
        let scale = monitor.scale_factor().unwrap_or(1.0).max(1.0);
        let x = monitor
            .x()
            .map_err(|e| PlatformError::Native(e.to_string()))?;
        let y = monitor
            .y()
            .map_err(|e| PlatformError::Native(e.to_string()))?;
        let width = monitor
            .width()
            .map_err(|e| PlatformError::Native(e.to_string()))?;
        let height = monitor
            .height()
            .map_err(|e| PlatformError::Native(e.to_string()))?;
        if width == 0 || height == 0 {
            continue;
        }
        let name = monitor.name().unwrap_or_default();
        let is_primary = monitor.is_primary().unwrap_or(false);
        monitors.push(MonitorInfo {
            id: 0,
            name,
            bounds: PhysicalRect::new(
                (x as f32 * scale).round() as i32,
                (y as f32 * scale).round() as i32,
                (width as f32 * scale).round() as u32,
                (height as f32 * scale).round() as u32,
            ),
            dpi: (scale * 96.0).round() as u32,
            is_primary,
        });
    }
    monitors.sort_by_key(|m| (!m.is_primary, m.bounds.x, m.bounds.y));
    for (idx, monitor) in monitors.iter_mut().enumerate() {
        monitor.id = idx;
    }
    Ok(monitors)
}
