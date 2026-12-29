use thiserror::Error;

#[derive(Debug, Error)]
pub enum CaptureError {
    #[error("no active display monitors found")]
    NoMonitors,

    #[error("invalid capture region")]
    InvalidRegion,

    #[error("display index out of range")]
    NoSuchDisplay,

    #[error("window not found or not capturable")]
    WindowNotFound,

    #[cfg(target_os = "windows")]
    #[error("DXGI desktop duplication unavailable: {0}")]
    DxgiUnavailable(String),

    #[cfg(target_os = "windows")]
    #[error("Windows capture error: {0}")]
    Win32(#[from] windows::core::Error),

    // `.node` 的取景接口（desktop.rs）在所有平台都走 xcap，因此这个变体不能只在非 Windows 上定义。
    #[error("xcap capture error: {0}")]
    Xcap(String),

    #[error("core error: {0}")]
    Core(#[from] rustpin_core::CoreError),
}

impl From<xcap::XCapError> for CaptureError {
    fn from(err: xcap::XCapError) -> Self {
        Self::Xcap(err.to_string())
    }
}
