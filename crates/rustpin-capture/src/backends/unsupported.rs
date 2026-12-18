//! 未适配平台的占位后端：保持 `rustpin-napi` 在其他 Unix 上也能编译，运行时明确报错。

use rustpin_core::{CapturedFrame, MonitorInfo, PhysicalRect};

use crate::backends::BackendCapabilities;
use crate::error::CaptureError;

pub fn backend_name() -> &'static str {
    "unsupported"
}

pub fn capabilities() -> BackendCapabilities {
    BackendCapabilities {
        backend: "unsupported",
        platform: std::env::consts::OS,
        supports_display: false,
        supports_region: false,
        supports_window: false,
        supports_cursor: false,
        notes: "当前平台还没有实现采集后端（欢迎提 PR）",
    }
}

pub fn enumerate_displays() -> Result<Vec<MonitorInfo>, CaptureError> {
    Err(CaptureError::Unsupported("this platform"))
}

pub fn capture_all() -> Result<CapturedFrame, CaptureError> {
    Err(CaptureError::Unsupported("this platform"))
}

pub fn capture_display(_index: Option<usize>) -> Result<CapturedFrame, CaptureError> {
    Err(CaptureError::Unsupported("this platform"))
}

pub fn capture_region_raw(_rect: PhysicalRect) -> Result<CapturedFrame, CaptureError> {
    Err(CaptureError::Unsupported("this platform"))
}

pub fn capture_window(_id: i64) -> Result<CapturedFrame, CaptureError> {
    Err(CaptureError::Unsupported("this platform"))
}
