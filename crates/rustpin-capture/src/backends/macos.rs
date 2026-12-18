//! macOS 采集后端（CoreGraphics）。
//!
//! 直接声明 CoreGraphics / CoreFoundation 的 C 符号，而不是拉一整套 `objc2` 依赖：
//! `.node` 只需要「枚举显示器 → 抓图 → 转 BGRA」，保持依赖面最小对交叉编译与
//! 打包体积都更友好。
//!
//! 坐标换算说明：`CGDisplayBounds` 返回点（point，逻辑像素），`CGDisplayPixelsWide`
//! 返回物理像素。这里以主屏缩放比把所有显示器的原点换算到统一的物理像素坐标系；
//! 混插不同 DPI 显示器时原点可能有一两个像素误差，但**单屏内**的像素映射始终精确。

use std::ffi::c_void;
use std::ptr::null_mut;

use rustpin_core::{CapturedFrame, MonitorInfo, PhysicalRect};
use tracing::warn;

use crate::backends::BackendCapabilities;
use crate::error::CaptureError;

type CGDirectDisplayID = u32;

#[repr(C)]
#[derive(Clone, Copy, Default, Debug)]
struct CGPoint {
    x: f64,
    y: f64,
}

#[repr(C)]
#[derive(Clone, Copy, Default, Debug)]
struct CGSize {
    width: f64,
    height: f64,
}

#[repr(C)]
#[derive(Clone, Copy, Default, Debug)]
struct CGRect {
    origin: CGPoint,
    size: CGSize,
}

const K_CG_IMAGE_ALPHA_PREMULTIPLIED_FIRST: u32 = 2;
const K_CG_BITMAP_BYTE_ORDER_32_LITTLE: u32 = 2 << 12;
const K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY: u32 = 1 << 3;
const K_CG_WINDOW_LIST_OPTION_INCLUDING_WINDOW: u32 = 1 << 3;
const K_CG_WINDOW_IMAGE_BOUNDS_IGNORE_FRAMING: u32 = 1 << 0;
const K_CG_WINDOW_IMAGE_BEST_RESOLUTION: u32 = 1 << 3;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGGetActiveDisplayList(
        max_displays: u32,
        active_displays: *mut CGDirectDisplayID,
        display_count: *mut u32,
    ) -> i32;
    fn CGMainDisplayID() -> CGDirectDisplayID;
    fn CGDisplayBounds(display: CGDirectDisplayID) -> CGRect;
    fn CGDisplayPixelsWide(display: CGDirectDisplayID) -> usize;
    fn CGDisplayPixelsHigh(display: CGDirectDisplayID) -> usize;
    fn CGDisplayCreateImage(display: CGDirectDisplayID) -> *mut c_void;
    fn CGDisplayIsMain(display: CGDirectDisplayID) -> i32;
    fn CGImageGetWidth(image: *mut c_void) -> usize;
    fn CGImageGetHeight(image: *mut c_void) -> usize;
    fn CGImageRelease(image: *mut c_void);
    fn CGColorSpaceCreateDeviceRGB() -> *mut c_void;
    fn CGColorSpaceRelease(space: *mut c_void);
    fn CGBitmapContextCreate(
        data: *mut c_void,
        width: usize,
        height: usize,
        bits_per_component: usize,
        bytes_per_row: usize,
        space: *mut c_void,
        bitmap_info: u32,
    ) -> *mut c_void;
    fn CGContextDrawImage(context: *mut c_void, rect: CGRect, image: *mut c_void);
    fn CGContextRelease(context: *mut c_void);
    fn CGContextTranslateCTM(context: *mut c_void, tx: f64, ty: f64);
    fn CGContextScaleCTM(context: *mut c_void, sx: f64, sy: f64);
    fn CGWindowListCreateImage(
        screen_bounds: CGRect,
        list_option: u32,
        window_id: u32,
        image_option: u32,
    ) -> *mut c_void;
}

#[link(name = "System")]
extern "C" {
    fn dlsym(handle: *mut c_void, symbol: *const std::os::raw::c_char) -> *mut c_void;
}

// RTLD_DEFAULT
const RTLD_DEFAULT: *mut c_void = -2isize as *mut c_void;

pub fn backend_name() -> &'static str {
    "coregraphics"
}

pub fn capabilities() -> BackendCapabilities {
    BackendCapabilities {
        backend: "coregraphics",
        platform: "macos",
        supports_display: true,
        supports_region: true,
        supports_window: true,
        supports_cursor: false,
        notes: "需要「屏幕录制」权限；系统光标不参与采集（可叠加 Renderer 侧光标）",
    }
}

/// 是否已获得「屏幕录制」权限；macOS 10.14 及更早系统没有该 API，直接视为可用。
pub fn has_screen_capture_permission() -> bool {
    type FnPreflight = unsafe extern "C" fn() -> bool;
    unsafe {
        let symbol = b"CGPreflightScreenCaptureAccess\0";
        let ptr = dlsym(RTLD_DEFAULT, symbol.as_ptr() as *const std::os::raw::c_char);
        if ptr.is_null() {
            return true;
        }
        let preflight: FnPreflight = std::mem::transmute(ptr);
        preflight()
    }
}

/// 主动弹一次系统授权窗口（macOS 10.15+），返回用户是否已授权。
pub fn request_screen_capture_permission() -> bool {
    type FnRequest = unsafe extern "C" fn() -> bool;
    unsafe {
        let symbol = b"CGRequestScreenCaptureAccess\0";
        let ptr = dlsym(RTLD_DEFAULT, symbol.as_ptr() as *const std::os::raw::c_char);
        if ptr.is_null() {
            return true;
        }
        let request: FnRequest = std::mem::transmute(ptr);
        request()
    }
}

fn active_displays() -> Vec<CGDirectDisplayID> {
    unsafe {
        let mut count: u32 = 0;
        if CGGetActiveDisplayList(0, null_mut(), &mut count) != 0 || count == 0 {
            return Vec::new();
        }
        let mut ids = vec![0u32; count as usize];
        if CGGetActiveDisplayList(count, ids.as_mut_ptr(), &mut count) != 0 {
            return Vec::new();
        }
        ids.truncate(count as usize);
        ids
    }
}

fn display_scale(id: CGDirectDisplayID) -> f64 {
    let bounds = unsafe { CGDisplayBounds(id) };
    if bounds.size.width <= 0.0 {
        return 1.0;
    }
    unsafe { CGDisplayPixelsWide(id) as f64 / bounds.size.width }
}

pub fn enumerate_displays() -> Result<Vec<MonitorInfo>, CaptureError> {
    let ids = active_displays();
    if ids.is_empty() {
        return Err(CaptureError::NoMonitors);
    }

    let main_id = unsafe { CGMainDisplayID() };
    let main_bounds = unsafe { CGDisplayBounds(main_id) };
    let main_scale = display_scale(main_id).max(1.0);

    #[allow(unused_mut)]
    let mut monitors: Vec<MonitorInfo> = ids
        .iter()
        .map(|&id| {
            let bounds = unsafe { CGDisplayBounds(id) };
            let scale = display_scale(id);
            let width = unsafe { CGDisplayPixelsWide(id) } as u32;
            let height = unsafe { CGDisplayPixelsHigh(id) } as u32;
            let x = ((bounds.origin.x - main_bounds.origin.x) * main_scale).round() as i32;
            let y = ((bounds.origin.y - main_bounds.origin.y) * main_scale).round() as i32;
            MonitorInfo {
                // macOS 上保留真实 CGDirectDisplayID，避免再反查一次。
                id: id as usize,
                name: format!("Display {id}"),
                bounds: PhysicalRect::new(x, y, width.max(1), height.max(1)),
                dpi: (96.0 * scale).round() as u32,
                is_primary: unsafe { CGDisplayIsMain(id) } != 0,
            }
        })
        .collect();

    if !monitors.iter().any(|m| m.is_primary) {
        if let Some(first) = monitors.first_mut() {
            first.is_primary = true;
        }
    }
    monitors.sort_by_key(|m| (!m.is_primary, m.bounds.x, m.bounds.y));
    Ok(monitors)
}

pub fn capture_all() -> Result<CapturedFrame, CaptureError> {
    let monitors = enumerate_displays()?;
    let bounds = rustpin_core::virtual_bounds(&monitors).ok_or(CaptureError::NoMonitors)?;
    capture_region_raw(bounds)
}

pub fn capture_display(index: Option<usize>) -> Result<CapturedFrame, CaptureError> {
    let monitors = enumerate_displays()?;
    let monitor = match index {
        Some(idx) => monitors.get(idx).ok_or(CaptureError::NoMonitors)?,
        None => monitors
            .iter()
            .find(|m| m.is_primary)
            .or_else(|| monitors.first())
            .ok_or(CaptureError::NoMonitors)?,
    };

    if !has_screen_capture_permission() {
        return Err(CaptureError::PermissionDenied(
            "请在「系统设置 → 隐私与安全性 → 屏幕录制」中授权当前 Electron 应用，然后重启".into(),
        ));
    }

    // macOS 上 `MonitorInfo::id` 保留的是真实 CGDirectDisplayID。
    let target = monitor.id as CGDirectDisplayID;

    let image = unsafe { CGDisplayCreateImage(target) };
    if image.is_null() {
        return Err(CaptureError::PermissionDenied(
            "CGDisplayCreateImage 返回空，通常是屏幕录制权限未授权".into(),
        ));
    }
    image_to_frame(image, monitor.bounds)
}

pub fn capture_region_raw(rect: PhysicalRect) -> Result<CapturedFrame, CaptureError> {
    let monitors = enumerate_displays()?;
    let mut canvas = CapturedFrame::zeroed(rect)?;
    let mut painted = false;

    for monitor in &monitors {
        if monitor.bounds.intersect(&rect).is_none() {
            continue;
        }
        let image = unsafe { CGDisplayCreateImage(monitor.id as CGDirectDisplayID) };
        if image.is_null() {
            return Err(CaptureError::PermissionDenied(
                "CGDisplayCreateImage 返回空，通常是屏幕录制权限未授权".into(),
            ));
        }
        let full = image_to_frame(image, monitor.bounds)?;
        if let Some(cropped) = full.crop_global(rect) {
            painted |= canvas.blit(&cropped);
        }
    }

    if painted {
        Ok(canvas)
    } else {
        Err(CaptureError::InvalidRegion(rect))
    }
}

pub fn capture_window(id: i64) -> Result<CapturedFrame, CaptureError> {
    if !has_screen_capture_permission() {
        return Err(CaptureError::PermissionDenied(
            "请在「系统设置 → 隐私与安全性 → 屏幕录制」中授权当前 Electron 应用，然后重启".into(),
        ));
    }

    let null_rect = CGRect {
        origin: CGPoint {
            x: f64::INFINITY,
            y: f64::INFINITY,
        },
        size: CGSize {
            width: 0.0,
            height: 0.0,
        },
    };
    let image = unsafe {
        CGWindowListCreateImage(
            null_rect,
            K_CG_WINDOW_LIST_OPTION_INCLUDING_WINDOW,
            id as u32,
            K_CG_WINDOW_IMAGE_BOUNDS_IGNORE_FRAMING | K_CG_WINDOW_IMAGE_BEST_RESOLUTION,
        )
    };
    if image.is_null() {
        return Err(CaptureError::Platform(format!(
            "CGWindowListCreateImage failed for window {id}"
        )));
    }
    let _ = K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY;
    image_to_frame(image, PhysicalRect::new(0, 0, 1, 1))
}

/// 把 `CGImageRef` 画进自建的 BGRA 位图上下文，得到和 Win32 DIB 完全一致的排布。
fn image_to_frame(image: *mut c_void, bounds: PhysicalRect) -> Result<CapturedFrame, CaptureError> {
    unsafe {
        let width = CGImageGetWidth(image);
        let height = CGImageGetHeight(image);
        if width == 0 || height == 0 {
            CGImageRelease(image);
            return Err(CaptureError::Platform("empty CGImage".into()));
        }

        let mut bgra = vec![0u8; width * height * 4];
        let space = CGColorSpaceCreateDeviceRGB();
        if space.is_null() {
            CGImageRelease(image);
            return Err(CaptureError::Platform(
                "CGColorSpaceCreateDeviceRGB failed".into(),
            ));
        }

        let bitmap_info = K_CG_IMAGE_ALPHA_PREMULTIPLIED_FIRST | K_CG_BITMAP_BYTE_ORDER_32_LITTLE;
        let context = CGBitmapContextCreate(
            bgra.as_mut_ptr() as *mut c_void,
            width,
            height,
            8,
            width * 4,
            space,
            bitmap_info,
        );
        CGColorSpaceRelease(space);
        if context.is_null() {
            CGImageRelease(image);
            return Err(CaptureError::Platform(
                "CGBitmapContextCreate failed".into(),
            ));
        }

        // CoreGraphics 原点在左下角，翻转一次让第 0 行对应屏幕顶部。
        CGContextTranslateCTM(context, 0.0, height as f64);
        CGContextScaleCTM(context, 1.0, -1.0);
        CGContextDrawImage(
            context,
            CGRect {
                origin: CGPoint { x: 0.0, y: 0.0 },
                size: CGSize {
                    width: width as f64,
                    height: height as f64,
                },
            },
            image,
        );
        CGContextRelease(context);
        CGImageRelease(image);

        let frame_bounds = PhysicalRect::new(bounds.x, bounds.y, width as u32, height as u32);
        Ok(CapturedFrame::new(frame_bounds, bgra)?)
    }
}

/// 供上层在日志里提示「权限不足」而不是静默返回黑图。
pub fn permission_hint() -> Option<String> {
    if has_screen_capture_permission() {
        None
    } else {
        warn!("macOS screen recording permission missing");
        Some("macOS 未授予屏幕录制权限".to_string())
    }
}
