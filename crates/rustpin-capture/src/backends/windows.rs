//! Windows 采集后端。
//!
//! 与桌面 App 内的 `capture_desktop`（DXGI 优先 + GDI 回落）不同，这里刻意只使用
//! GDI / user32 这套 Windows 2000 时代就存在的 API：
//!
//! * `Desktop Duplication` 需要 Windows 8+，在 Win7 上直接不可用；
//! * `.node` 会被 Electron 22 加载到 Win7 现场，静态导入（比如 `shcore!GetDpiForMonitor`）
//!   在部分系统上会变成加载期失败，所以 DPI 走 `GetProcAddress` 动态探测 + `GetDeviceCaps` 兜底。

use std::mem::size_of;
use std::ptr::null_mut;
use std::sync::OnceLock;

use rustpin_core::{CapturedFrame, MonitorInfo, PhysicalRect};
use tracing::{debug, warn};
use windows::core::{PCSTR, PCWSTR};
use windows::Win32::Foundation::{BOOL, HWND, LPARAM, RECT};
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, EnumDisplayMonitors, GetDC,
    GetDeviceCaps, GetMonitorInfoW, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
    DIB_RGB_COLORS, HBITMAP, HDC, HGDIOBJ, HMONITOR, LOGPIXELSX, MONITORINFO, MONITORINFOEXW,
};
// windows-rs 把 PrintWindow 放在 Win32_Storage_Xps 命名空间下（API 本身属于 user32）。
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
use windows::Win32::UI::WindowsAndMessaging::{
    GetWindowRect, IsWindow, IsWindowVisible, MONITORINFOF_PRIMARY,
};

use crate::backends::BackendCapabilities;
use crate::error::CaptureError;
use crate::gdi;

pub fn backend_name() -> &'static str {
    "gdi"
}

pub fn capabilities() -> BackendCapabilities {
    BackendCapabilities {
        backend: "gdi",
        platform: "windows",
        supports_display: true,
        supports_region: true,
        supports_window: true,
        supports_cursor: true,
        notes: "Win7+ 走 GDI BitBlt；远程桌面、DirectComposition 窗口可能拿不到完整内容",
    }
}

pub fn enumerate_displays() -> Result<Vec<MonitorInfo>, CaptureError> {
    let mut monitors: Vec<MonitorInfo> = Vec::new();
    let ptr = &mut monitors as *mut Vec<MonitorInfo> as isize;

    unsafe {
        EnumDisplayMonitors(HDC::default(), None, Some(monitor_enum_proc), LPARAM(ptr)).ok()?;
    }

    if monitors.is_empty() {
        return Err(CaptureError::NoMonitors);
    }

    monitors.sort_by_key(|m| (!m.is_primary, m.bounds.x, m.bounds.y));
    for (idx, monitor) in monitors.iter_mut().enumerate() {
        monitor.id = idx;
    }
    Ok(monitors)
}

unsafe extern "system" fn monitor_enum_proc(
    hmonitor: HMONITOR,
    _hdc: HDC,
    _clip: *mut RECT,
    data: LPARAM,
) -> BOOL {
    let monitors = &mut *(data.0 as *mut Vec<MonitorInfo>);

    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
    if !GetMonitorInfoW(
        hmonitor,
        &mut info as *mut MONITORINFOEXW as *mut MONITORINFO,
    )
    .as_bool()
    {
        return BOOL(1);
    }

    let r = info.monitorInfo.rcMonitor;
    let name_len = info
        .szDevice
        .iter()
        .position(|&c| c == 0)
        .unwrap_or(info.szDevice.len());
    let name = String::from_utf16_lossy(&info.szDevice[..name_len]);

    monitors.push(MonitorInfo {
        id: 0,
        name,
        bounds: PhysicalRect::from_ltrb(r.left, r.top, r.right, r.bottom),
        dpi: monitor_dpi(hmonitor),
        is_primary: (info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY) != 0,
    });

    BOOL(1)
}

type FnGetDpiForMonitor =
    unsafe extern "system" fn(HMONITOR, i32, *mut u32, *mut u32) -> windows::core::HRESULT;

fn ansi(text: &str) -> Vec<u8> {
    text.bytes().chain(std::iter::once(0)).collect()
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Win8.1+ 的 `shcore!GetDpiForMonitor` 用 `GetProcAddress` 动态解析，Win7 上自然降级。
///
/// 关键点：不在导入表里静态引用 `shcore.dll`，否则 Win7 上 `LoadLibrary` `.node` 就会失败。
fn get_dpi_for_monitor() -> Option<FnGetDpiForMonitor> {
    static FUNC: OnceLock<Option<FnGetDpiForMonitor>> = OnceLock::new();
    *FUNC.get_or_init(|| unsafe {
        let dll_name = wide("shcore.dll");
        let module = GetModuleHandleW(PCWSTR::from_raw(dll_name.as_ptr())).ok()?;
        let symbol = ansi("GetDpiForMonitor");
        let proc = GetProcAddress(module, PCSTR::from_raw(symbol.as_ptr()))?;
        Some(std::mem::transmute::<
            unsafe extern "system" fn() -> isize,
            FnGetDpiForMonitor,
        >(proc))
    })
}

fn monitor_dpi(hmonitor: HMONITOR) -> u32 {
    // MDT_EFFECTIVE_DPI = 0
    if let Some(get_dpi) = get_dpi_for_monitor() {
        let mut dpi_x = 96u32;
        let mut dpi_y = 96u32;
        let hr = unsafe { get_dpi(hmonitor, 0, &mut dpi_x, &mut dpi_y) };
        if hr.is_ok() && dpi_x >= 96 {
            return dpi_x;
        }
    }

    // Win7 兜底：系统 DPI（Win7 没有 per-monitor DPI 概念，这也正是它的真实语义）。
    unsafe {
        let dc = GetDC(HWND::default());
        if dc.is_invalid() {
            return 96;
        }
        let dpi = GetDeviceCaps(dc, LOGPIXELSX).max(96) as u32;
        let _ = ReleaseDC(HWND::default(), dc);
        dpi
    }
}

pub fn capture_all() -> Result<CapturedFrame, CaptureError> {
    let monitors = enumerate_displays()?;
    let bounds = rustpin_core::virtual_bounds(&monitors).ok_or(CaptureError::NoMonitors)?;
    gdi::capture_gdi_ex(bounds, false)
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
    debug!(monitor = %monitor.name, "capture display via GDI");
    gdi::capture_gdi_ex(monitor.bounds, false)
}

pub fn capture_region_raw(rect: PhysicalRect) -> Result<CapturedFrame, CaptureError> {
    gdi::capture_gdi_ex(rect, false)
}

pub fn capture_window(id: i64) -> Result<CapturedFrame, CaptureError> {
    let hwnd = HWND(id as usize as *mut core::ffi::c_void);
    unsafe {
        if !IsWindow(hwnd).as_bool() {
            return Err(CaptureError::Platform(format!("invalid hwnd {id:#x}")));
        }

        let mut rect = RECT::default();
        GetWindowRect(hwnd, &mut rect)?;
        let bounds = PhysicalRect::from_ltrb(rect.left, rect.top, rect.right, rect.bottom);
        if bounds.is_empty() {
            return Err(CaptureError::Platform(
                "window is minimized or has zero area".into(),
            ));
        }

        match print_window(hwnd, bounds) {
            Ok(frame) => Ok(frame),
            Err(err) => {
                // PrintWindow 对部分加速渲染窗口返回空帧，退回屏幕区域抓取。
                warn!(%err, "PrintWindow failed, falling back to screen region");
                gdi::capture_gdi_ex(bounds, false)
            }
        }
    }
}

fn print_window(hwnd: HWND, bounds: PhysicalRect) -> Result<CapturedFrame, CaptureError> {
    unsafe {
        if !IsWindowVisible(hwnd).as_bool() {
            return Err(CaptureError::Platform("window is not visible".into()));
        }

        let screen_dc = GetDC(HWND::default());
        if screen_dc.is_invalid() {
            return Err(CaptureError::Win32(windows::core::Error::from_win32()));
        }
        let _screen_dc = ScreenDc(screen_dc);

        let mem_dc = CreateCompatibleDC(screen_dc);
        if mem_dc.is_invalid() {
            return Err(CaptureError::Win32(windows::core::Error::from_win32()));
        }
        let _mem_dc = MemDc(mem_dc);

        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: bounds.width as i32,
                biHeight: -(bounds.height as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };

        let mut bits = null_mut();
        let dib = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits, None, 0)?;
        let _dib = OwnedBitmap(dib);
        let prev: HGDIOBJ = SelectObject(mem_dc, dib);
        let printed = PrintWindow(hwnd, mem_dc, PRINT_WINDOW_FLAGS(0));
        SelectObject(mem_dc, prev);

        if !printed.as_bool() {
            return Err(CaptureError::Platform("PrintWindow returned FALSE".into()));
        }

        let byte_len = (bounds.width as usize) * (bounds.height as usize) * 4;
        let mut bgra = vec![0u8; byte_len];
        std::ptr::copy_nonoverlapping(bits as *const u8, bgra.as_mut_ptr(), byte_len);
        Ok(CapturedFrame::new(bounds, bgra)?)
    }
}

struct ScreenDc(HDC);

impl Drop for ScreenDc {
    fn drop(&mut self) {
        unsafe {
            let _ = ReleaseDC(HWND::default(), self.0);
        }
    }
}

struct MemDc(HDC);

impl Drop for MemDc {
    fn drop(&mut self) {
        unsafe {
            let _ = DeleteDC(self.0);
        }
    }
}

struct OwnedBitmap(HBITMAP);

impl Drop for OwnedBitmap {
    fn drop(&mut self) {
        unsafe {
            let _ = DeleteObject(self.0);
        }
    }
}
