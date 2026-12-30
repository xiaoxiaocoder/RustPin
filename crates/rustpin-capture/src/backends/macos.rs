//! macOS 屏幕录制（Screen Recording）授权查询与请求。
//!
//! 直接声明 `CoreGraphics` 的两个授权接口，不额外引入 `objc2` / `core-graphics` 依赖：
//! `xcap` 抓屏在未授权时会拿到黑帧，`.node` 侧需要先探测再提示用户去「系统设置 →
//! 隐私与安全性 → 屏幕录制」里勾选宿主 App。

#[cfg(target_os = "macos")]
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
}

/// 是否已经拿到屏幕录制权限（不会弹窗）。
#[cfg(target_os = "macos")]
pub fn has_screen_capture_permission() -> bool {
    unsafe { CGPreflightScreenCaptureAccess() }
}

/// 触发系统授权弹窗；已授权时直接返回 `true`。
#[cfg(target_os = "macos")]
pub fn request_screen_capture_permission() -> bool {
    unsafe { CGRequestScreenCaptureAccess() }
}

/// 非 macOS 平台恒为已授权，便于上层统一调用。
#[cfg(not(target_os = "macos"))]
pub fn has_screen_capture_permission() -> bool {
    true
}

#[cfg(not(target_os = "macos"))]
pub fn request_screen_capture_permission() -> bool {
    true
}
