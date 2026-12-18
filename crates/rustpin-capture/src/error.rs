use thiserror::Error;

/// 跨平台采集错误。
///
/// Windows 专有分支保持在 `cfg(windows)` 内，确保 macOS / Linux（含信创 loongarch64、
/// mips64el）不会因为引入 `windows` crate 类型而编译失败。
#[derive(Debug, Error)]
pub enum CaptureError {
    #[error("no active display monitors found")]
    NoMonitors,

    #[error("capture backend does not support this operation: {0}")]
    Unsupported(&'static str),

    #[error("screen capture permission denied: {0}")]
    PermissionDenied(String),

    #[error("capture backend error: {0}")]
    Platform(String),

    #[error("invalid capture region {0:?}")]
    InvalidRegion(rustpin_core::PhysicalRect),

    #[cfg(windows)]
    #[error("DXGI desktop duplication unavailable: {0}")]
    DxgiUnavailable(String),

    #[cfg(windows)]
    #[error("Win32 capture error: {0}")]
    Win32(#[from] windows::core::Error),

    #[error("core error: {0}")]
    Core(#[from] rustpin_core::CoreError),
}
