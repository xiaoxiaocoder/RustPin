//! 全屏截屏蒙层窗口宿主（Windows 原生 GDI 复用池 / 其它平台 Slint 跨平台实现）。

#[cfg(not(target_os = "windows"))]
mod slint_overlay;
#[cfg(target_os = "windows")]
mod win;

/// macOS：进程一起手就把自己降级为无 Dock 图标的后台应用（Windows 无需处理）。
#[cfg(target_os = "macos")]
pub(crate) use slint_overlay::suppress_dock_icon_at_startup;
#[cfg(not(target_os = "macos"))]
pub(crate) fn suppress_dock_icon_at_startup() {}

#[cfg(not(target_os = "windows"))]
pub(in crate::settings_ui) use slint_overlay::{
    close_overlay_on_slint_thread, open_overlay_on_slint_thread,
    release_idle_overlay_buffers_on_slint_thread, wake_overlay_on_slint_thread, OverlaySlot,
    PooledOverlayWindow,
};
#[cfg(target_os = "windows")]
pub(in crate::settings_ui) use win::{
    close_overlay_on_slint_thread, open_overlay_on_slint_thread,
    release_idle_overlay_buffers_on_slint_thread, wake_overlay_on_slint_thread, OverlaySlot,
    PooledOverlayWindow,
};
