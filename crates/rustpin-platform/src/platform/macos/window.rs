//! macOS 顶层可见窗口枚举实现（复用跨平台 `xcap::Window`）。
//!
//! 两处 macOS 特有的换算/过滤：
//! - `xcap` 按 point 报窗口与显示器几何，而蒙层和冻结帧统一用物理像素
//!   （Retina 1440×900 pt → 2880×1800 px）。这里按窗口所在显示器的 `scale_factor`
//!   把吸附框换算成物理像素；不换算时吸附框只有半边长并贴死在左上角，表现为
//!   「只有屏幕左上四分之一区域能点亮窗口」。
//! - 只保留图层 0 的标准应用窗口。Dock 的全屏窗口（图层 20）、菜单栏（24）、
//!   状态栏图标（25）都排在应用窗口前面，不过滤会让任何位置都先命中 Dock 的
//!   整屏隐形窗口，等于「吸附到整个屏幕」。

use std::collections::HashMap;

use core_foundation::array::CFArray;
use core_foundation::base::{CFType, TCFType};
use core_foundation::dictionary::CFDictionary;
use core_foundation::number::CFNumber;
use core_foundation::string::CFString;
use core_graphics::window::{
    copy_window_info, kCGNullWindowID, kCGWindowLayer, kCGWindowListExcludeDesktopElements,
    kCGWindowListOptionOnScreenOnly, kCGWindowNumber,
};
use rustpin_core::{PhysicalPoint, PhysicalRect};
use xcap::{Monitor, Window};

use crate::traits::SnapWindow;

/// `窗口号 -> 图层` 映射，取自 `CGWindowListCopyWindowInfo`（与 `xcap::Window::id` 同一套编号）。
fn window_layers() -> HashMap<u32, i32> {
    let mut out = HashMap::new();
    let Some(raw) = copy_window_info(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID,
    ) else {
        return out;
    };
    let list: CFArray<CFDictionary<CFString, CFType>> =
        unsafe { CFArray::wrap_under_get_rule(raw.as_concrete_TypeRef()) };
    for dict in list.iter() {
        let number = unsafe {
            dict.find(&CFString::wrap_under_get_rule(kCGWindowNumber))
                .and_then(|value| value.downcast::<CFNumber>())
                .and_then(|value| value.to_i64())
        };
        let layer = unsafe {
            dict.find(&CFString::wrap_under_get_rule(kCGWindowLayer))
                .and_then(|value| value.downcast::<CFNumber>())
                .and_then(|value| value.to_i32())
        };
        if let (Some(number), Some(layer)) = (number, layer) {
            out.insert(number as u32, layer);
        }
    }
    out
}

/// point 空间的显示器矩形与其缩放系数（`xcap::Monitor` 按 point 报几何）。
fn monitor_scales() -> Vec<(PhysicalRect, f32)> {
    let Ok(all) = Monitor::all() else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(all.len());
    for monitor in all {
        let scale = monitor.scale_factor().unwrap_or(1.0).max(1.0);
        let (Ok(x), Ok(y), Ok(width), Ok(height)) =
            (monitor.x(), monitor.y(), monitor.width(), monitor.height())
        else {
            continue;
        };
        if width == 0 || height == 0 {
            continue;
        }
        out.push((PhysicalRect::new(x, y, width, height), scale));
    }
    out
}

/// 按窗口中心所在显示器取缩放系数；中心落在屏幕外时退回列表首个显示器的系数。
fn scale_for(rect: PhysicalRect, scales: &[(PhysicalRect, f32)]) -> f32 {
    let center = PhysicalPoint::new(
        rect.x + rect.width as i32 / 2,
        rect.y + rect.height as i32 / 2,
    );
    if let Some((_, scale)) = scales.iter().find(|(bounds, _)| bounds.contains(center)) {
        return *scale;
    }
    scales.first().map_or(1.0, |(_, scale)| *scale)
}

fn to_physical(raw: PhysicalRect, scale: f32) -> PhysicalRect {
    if (scale - 1.0).abs() < f32::EPSILON {
        return raw;
    }
    PhysicalRect::new(
        (raw.x as f32 * scale).round() as i32,
        (raw.y as f32 * scale).round() as i32,
        (raw.width as f32 * scale).round() as u32,
        (raw.height as f32 * scale).round() as u32,
    )
}

pub fn enumerate_visible_windows(virtual_bounds: PhysicalRect) -> Vec<SnapWindow> {
    let self_pid = std::process::id();
    let Ok(windows) = Window::all() else {
        return Vec::new();
    };
    let scales = monitor_scales();
    let layers = window_layers();
    let mut out = Vec::with_capacity(windows.len());
    for win in windows {
        if win.is_minimized().unwrap_or(true) {
            continue;
        }
        if win.pid().unwrap_or(0) == self_pid {
            continue;
        }
        let (Ok(x), Ok(y), Ok(w), Ok(h)) = (win.x(), win.y(), win.width(), win.height()) else {
            continue;
        };
        let id = win.id().unwrap_or(0);
        // 非标准图层（Dock 整屏窗口、菜单栏、状态栏图标等）不参与吸附。
        if layers.get(&id).is_some_and(|layer| *layer != 0) {
            continue;
        }
        let raw = PhysicalRect::new(x, y, w, h);
        let scaled = to_physical(raw, scale_for(raw, &scales));
        let Some(clipped) = virtual_bounds.intersect(&scaled) else {
            continue;
        };
        if clipped.width >= 16 && clipped.height >= 16 {
            out.push(SnapWindow {
                handle: id as isize,
                bounds: clipped,
                elements: Vec::new(),
            });
        }
    }
    out
}
