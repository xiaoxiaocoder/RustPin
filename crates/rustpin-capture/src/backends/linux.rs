//! Linux / 信创终端采集后端（X11）。
//!
//! 选择 `x11rb`（纯 Rust X11 协议实现）而不是绑定 `libX11`：信创环境里
//! loongarch64 / mips64el 的发行版常常只带运行库、不带开发头文件，纯 Rust 实现可以直接
//! 交叉编译出自包含的 `.node`。
//!
//! 纯 Wayland 会话（`WAYLAND_DISPLAY` 有值且没有 `DISPLAY`）需要走
//! `org.freedesktop.portal.Screenshot`，当前返回 [`CaptureError::Unsupported`]，详见
//! `docs/roadmap-addon.md`。

use std::cell::RefCell;
use std::env;

use rustpin_core::{CapturedFrame, MonitorInfo, PhysicalRect};
use tracing::{debug, warn};
use x11rb::connection::Connection;
use x11rb::protocol::randr::ConnectionExt as RandrConnectionExt;
use x11rb::protocol::xproto::{ConnectionExt, ImageFormat, Window};
use x11rb::rust_connection::RustConnection;

use crate::backends::BackendCapabilities;
use crate::error::CaptureError;

pub fn backend_name() -> &'static str {
    "x11"
}

pub fn capabilities() -> BackendCapabilities {
    BackendCapabilities {
        backend: "x11",
        platform: "linux",
        supports_display: true,
        supports_region: true,
        supports_window: true,
        supports_cursor: false,
        notes: "X11 原生；Wayland 需 portal（未实现），XWayland 下只能抓到 X11 窗口",
    }
}

thread_local! {
    static CONN: RefCell<Option<(RustConnection, usize)>> = const { RefCell::new(None) };
}

fn connect_fresh() -> Result<(RustConnection, usize), CaptureError> {
    if env::var_os("DISPLAY").is_none() && env::var_os("WAYLAND_DISPLAY").is_some() {
        return Err(CaptureError::Unsupported(
            "pure Wayland session: xdg-desktop-portal screenshot backend is not implemented yet",
        ));
    }
    let (conn, screen_num) = x11rb::connect(None)
        .map_err(|err| CaptureError::Platform(format!("connect to X11 failed: {err}")))?;
    Ok((conn, screen_num))
}

/// 复用线程内的 X11 连接：框选蒙层一次拖拽会产生几十次采样，
/// 每次重新握手（`connect` + 鉴权）会带来 3~8ms 的固定开销。
fn with_connection<T>(
    f: impl Fn(&RustConnection, usize) -> Result<T, CaptureError>,
) -> Result<T, CaptureError> {
    CONN.with(|cell| {
        {
            let mut guard = cell.borrow_mut();
            if guard.is_none() {
                *guard = Some(connect_fresh()?);
            }
            let (conn, screen_num) = guard.as_ref().expect("connection initialized above");
            match f(conn, *screen_num) {
                Ok(value) => return Ok(value),
                Err(err) => {
                    // 连接可能已断（X server 重启 / 会话切换），丢弃后重试一次。
                    warn!(%err, "X11 capture failed, reconnecting");
                }
            }
            *guard = None;
        }
        let fresh = connect_fresh()?;
        let result = f(&fresh.0, fresh.1);
        cell.borrow_mut().replace(fresh);
        result
    })
}

fn screen_dpi(conn: &RustConnection, screen_num: usize) -> u32 {
    let screen = &conn.setup().roots[screen_num];
    if screen.width_in_millimeters == 0 {
        return 96;
    }
    let inches = screen.width_in_millimeters as f32 / 25.4;
    snap_dpi((screen.width_in_pixels as f32 / inches).round() as u32)
}

/// X server 给的毫米尺寸经常是估值（Xvfb 尤其离谱），这里吸附到常见缩放档位，
/// 避免把 1.04 这种奇怪的 scaleFactor 丢给前端做 CSS 换算。
fn snap_dpi(raw: u32) -> u32 {
    const LADDER: [u32; 6] = [96, 120, 144, 168, 192, 240];
    if let Some(hit) = LADDER
        .iter()
        .find(|&&d| (raw as f32 - d as f32).abs() / d as f32 <= 0.1)
    {
        return *hit;
    }
    ((raw.max(96) as f32 / 24.0).round() as u32 * 24).max(96)
}

fn display_name(conn: &RustConnection, atom: u32) -> String {
    conn.get_atom_name(atom)
        .ok()
        .and_then(|cookie| cookie.reply().ok())
        .map(|reply| String::from_utf8_lossy(&reply.name).to_string())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| format!("X11-{atom}"))
}

pub fn enumerate_displays() -> Result<Vec<MonitorInfo>, CaptureError> {
    with_connection(|conn, screen_num| {
        let screen = &conn.setup().roots[screen_num];
        let root: Window = screen.root;
        let dpi = screen_dpi(conn, screen_num);

        let monitors = conn
            .randr_query_version(1, 5)
            .ok()
            .and_then(|cookie| cookie.reply().ok())
            .and_then(|_| {
                conn.randr_get_monitors(root, true)
                    .ok()
                    .and_then(|cookie| cookie.reply().ok())
            })
            .map(|reply| reply.monitors);

        let mut result: Vec<MonitorInfo> = match monitors {
            Some(list) if !list.is_empty() => list
                .into_iter()
                .map(|m| MonitorInfo {
                    id: 0,
                    name: display_name(conn, m.name),
                    bounds: PhysicalRect::new(
                        m.x as i32,
                        m.y as i32,
                        m.width.max(1) as u32,
                        m.height.max(1) as u32,
                    ),
                    dpi,
                    is_primary: m.primary,
                })
                .collect(),
            // 没有 RandR（极简 Xvfb / 老 X server）：退化成单屏。
            _ => vec![MonitorInfo {
                id: 0,
                name: "X11-screen".to_string(),
                bounds: PhysicalRect::new(
                    0,
                    0,
                    screen.width_in_pixels as u32,
                    screen.height_in_pixels as u32,
                ),
                dpi,
                is_primary: true,
            }],
        };

        if !result.iter().any(|m| m.is_primary) {
            if let Some(first) = result.first_mut() {
                first.is_primary = true;
            }
        }
        result.sort_by_key(|m| (!m.is_primary, m.bounds.x, m.bounds.y));
        for (idx, monitor) in result.iter_mut().enumerate() {
            monitor.id = idx;
        }
        Ok(result)
    })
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
    debug!(monitor = %monitor.name, "capture display via X11");
    capture_region_raw(monitor.bounds)
}

pub fn capture_region_raw(rect: PhysicalRect) -> Result<CapturedFrame, CaptureError> {
    if rect.is_empty() {
        return Err(CaptureError::InvalidRegion(rect));
    }
    if rect.width > u16::MAX as u32 || rect.height > u16::MAX as u32 {
        return Err(CaptureError::InvalidRegion(rect));
    }

    with_connection(|conn, screen_num| {
        let root: Window = conn.setup().roots[screen_num].root;
        let reply = conn
            .get_image(
                ImageFormat::Z_PIXMAP,
                root,
                rect.x as i16,
                rect.y as i16,
                rect.width as u16,
                rect.height as u16,
                !0,
            )
            .map_err(|err| CaptureError::Platform(format!("X11 GetImage failed: {err}")))?
            .reply()
            .map_err(|err| CaptureError::Platform(format!("X11 GetImage reply failed: {err}")))?;

        let bgra = pixels_to_bgra(&reply.data, rect.width as usize, rect.height as usize)?;
        Ok(CapturedFrame::new(rect, bgra)?)
    })
}

pub fn capture_window(id: i64) -> Result<CapturedFrame, CaptureError> {
    let window = id as u32;
    with_connection(|conn, screen_num| {
        let root: Window = conn.setup().roots[screen_num].root;
        let geometry = conn
            .get_geometry(window)
            .map_err(|err| CaptureError::Platform(format!("X11 GetGeometry failed: {err}")))?
            .reply()
            .map_err(|err| {
                CaptureError::Platform(format!("X11 GetGeometry reply failed: {err}"))
            })?;

        let translated = conn
            .translate_coordinates(window, root, 0, 0)
            .ok()
            .and_then(|cookie| cookie.reply().ok());
        let (x, y) = translated
            .map(|reply| (reply.dst_x as i32, reply.dst_y as i32))
            .unwrap_or((0, 0));

        let bounds = PhysicalRect::new(x, y, geometry.width as u32, geometry.height as u32);
        if bounds.is_empty() {
            return Err(CaptureError::Platform("window has zero area".into()));
        }

        let reply = conn
            .get_image(
                ImageFormat::Z_PIXMAP,
                window,
                0,
                0,
                geometry.width,
                geometry.height,
                !0,
            )
            .map_err(|err| CaptureError::Platform(format!("X11 GetImage failed: {err}")))?
            .reply()
            .map_err(|err| CaptureError::Platform(format!("X11 window GetImage failed: {err}")))?;

        let bgra = pixels_to_bgra(&reply.data, bounds.width as usize, bounds.height as usize)?;
        Ok(CapturedFrame::new(bounds, bgra)?)
    })
}

/// X11 `ZPixmap` 在 24/32bpp TrueColor 下是 `BGRX` 小端排布，这里统一补齐 alpha。
fn pixels_to_bgra(data: &[u8], width: usize, height: usize) -> Result<Vec<u8>, CaptureError> {
    let pixels = width.saturating_mul(height);
    let mut out = Vec::with_capacity(pixels * 4);

    if data.len() >= pixels * 4 {
        for chunk in data[..pixels * 4].chunks_exact(4) {
            out.extend_from_slice(&[chunk[0], chunk[1], chunk[2], 255]);
        }
        return Ok(out);
    }

    if data.len() >= pixels * 3 {
        for chunk in data[..pixels * 3].chunks_exact(3) {
            out.extend_from_slice(&[chunk[0], chunk[1], chunk[2], 255]);
        }
        return Ok(out);
    }

    Err(CaptureError::Platform(format!(
        "unexpected X11 image payload: {} bytes for {width}x{height}",
        data.len()
    )))
}
