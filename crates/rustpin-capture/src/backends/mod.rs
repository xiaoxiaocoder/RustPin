//! 采集后端描述与平台权限。
//!
//! 采集实现本身统一走 `xcap`（见 [`crate::desktop`]），这里是给 `.node` / 界面上层用的
//! 「后端能力」元信息，以及 macOS 屏幕录制授权查询。

pub mod macos;

/// 当前采集后端的能力描述，供 `renderer` 决定按钮可用性与日志展示。
#[derive(Debug, Clone, Copy)]
pub struct BackendCapabilities {
    pub backend: &'static str,
    pub platform: &'static str,
    pub supports_display: bool,
    pub supports_region: bool,
    pub supports_window: bool,
    pub supports_cursor: bool,
    pub notes: &'static str,
}

/// 是否已获得屏幕采集授权（非 macOS 平台恒为 `true`）。
pub fn has_screen_capture_permission() -> bool {
    #[cfg(target_os = "macos")]
    {
        macos::has_screen_capture_permission()
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

/// 请求屏幕采集授权（非 macOS 平台恒为 `true`）。
pub fn request_screen_capture_permission() -> bool {
    #[cfg(target_os = "macos")]
    {
        macos::request_screen_capture_permission()
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}
