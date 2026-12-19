//! 一次性截图模式：让外部程序（如 Electron 的 `.node` 模块、脚本、其他应用）直接调起
//! 原生框选蒙层，选好并标注后把 PNG 写到指定路径，然后退出。
//!
//! ```text
//! rustpin.exe --capture-overlay --output C:\Temp\shot.png [--copy] [--no-snap]
//! ```
//!
//! 退出码：`0` 已写出 PNG；`2` 用户取消；`3` 失败；`5` 只取了颜色（没有图片）。
//!
//! 与常驻模式的区别：不抢单实例锁、不建托盘图标、不注册全局热键、不改写用户配置，
//! 只用配置文件里的标注样式与上次选区作为初始偏好。

use std::cell::RefCell;
use std::path::{Path, PathBuf};

use rustpin_capture::capture_desktop;
use rustpin_core::{CapturedFrame, PhysicalRect};
use rustpin_platform::{enumerate_monitors, enumerate_visible_windows, write_image_to_clipboard};
use tracing::{error, info, warn};
use windows::core::w;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW,
    GetWindowLongPtrW, PostQuitMessage, RegisterClassW, SetWindowLongPtrW, TranslateMessage,
    GWLP_USERDATA, MSG, WM_DESTROY, WNDCLASSW, WS_EX_TOOLWINDOW, WS_POPUP,
};

use crate::config::AppConfig;
use crate::overlay::{ActiveOverlay, OverlayOptions, WM_CAPTURE_DONE};
use crate::session::CaptureOutcome;

pub const EXIT_OK: i32 = 0;
pub const EXIT_CANCELLED: i32 = 2;
pub const EXIT_FAILED: i32 = 3;
pub const EXIT_COLOR_ONLY: i32 = 5;

const MODE_FLAG: &str = "--capture-overlay";

#[derive(Debug, Clone)]
pub struct CaptureOnceOptions {
    /// PNG 落盘路径；不传则只在 `--copy` 时写剪贴板。
    pub output: Option<PathBuf>,
    /// 额外把结果写入剪贴板。
    pub copy: bool,
    /// 是否启用窗口吸附（默认开启，`--no-snap` 关闭）。
    pub snap_windows: bool,
}

/// 从命令行里识别一次性截图模式；不是这个模式就返回 `None`，继续走常驻托盘逻辑。
pub fn parse_args<I>(args: I) -> Option<CaptureOnceOptions>
where
    I: IntoIterator<Item = String>,
{
    let mut args = args.into_iter().skip(1);
    let mut found = false;
    let mut output = None;
    let mut copy = false;
    let mut snap_windows = true;

    while let Some(arg) = args.next() {
        match arg.as_str() {
            MODE_FLAG => found = true,
            "--output" => output = args.next().map(PathBuf::from),
            "--copy" => copy = true,
            "--no-snap" => snap_windows = false,
            _ => {}
        }
    }

    found.then_some(CaptureOnceOptions {
        output,
        copy,
        snap_windows,
    })
}

struct OnceState {
    overlay: Option<ActiveOverlay>,
    options: CaptureOnceOptions,
    exit_code: i32,
    finished: bool,
}

impl OnceState {
    /// 蒙层已经退出，取结果、落盘，并把退出码记在状态里供 `run` 返回。
    fn finish(&mut self) {
        if self.finished {
            return;
        }
        self.finished = true;

        let Some(overlay) = self.overlay.take() else {
            self.exit_code = EXIT_FAILED;
            return;
        };
        let (snapshot, outcome, _prefs) = overlay.take_result();
        let outcome = match outcome {
            None | Some(CaptureOutcome::Cancelled) => {
                info!("capture-overlay cancelled by user");
                self.exit_code = EXIT_CANCELLED;
                return;
            }
            Some(outcome) => outcome,
        };

        if let CaptureOutcome::CopyColor(color) = &outcome {
            // 只取了颜色：把色值写到 `<output>.txt` 旁注文件，调用方按退出码区分。
            if let Some(path) = &self.options.output {
                let side = path.with_extension("txt");
                if let Err(err) = std::fs::write(&side, color) {
                    warn!(path = %side.display(), "capture-overlay failed to write color: {err}");
                }
            }
            if self.options.copy {
                if let Err(err) = rustpin_platform::write_text_to_clipboard(color) {
                    error!("capture-overlay clipboard write failed: {err}");
                }
            }
            info!(%color, "capture-overlay picked a color only");
            self.exit_code = EXIT_COLOR_ONLY;
            return;
        }

        let Some(rect) = outcome_rect(&outcome) else {
            warn!("capture-overlay finished with an unsupported outcome");
            self.exit_code = EXIT_FAILED;
            return;
        };
        let Some(cropped) = crop(snapshot, rect) else {
            error!(?rect, "capture-overlay failed to crop the selection");
            self.exit_code = EXIT_FAILED;
            return;
        };

        if let Some(path) = self.options.output.clone() {
            match write_png(&path, &cropped) {
                Ok(bytes) => info!(
                    path = %path.display(),
                    bytes,
                    width = cropped.width(),
                    height = cropped.height(),
                    "capture-overlay wrote PNG"
                ),
                Err(err) => {
                    error!(path = %path.display(), "capture-overlay failed to write PNG: {err}");
                    self.exit_code = EXIT_FAILED;
                    return;
                }
            }
        }
        if self.options.copy {
            if let Err(err) = write_image_to_clipboard(&cropped) {
                error!("capture-overlay clipboard write failed: {err}");
            }
        }
        self.exit_code = EXIT_OK;
    }
}

fn outcome_rect(outcome: &CaptureOutcome) -> Option<PhysicalRect> {
    match outcome {
        CaptureOutcome::CopyImage(rect)
        | CaptureOutcome::SaveImage(rect)
        | CaptureOutcome::PinImage(rect)
        | CaptureOutcome::TranslateImage(rect)
        | CaptureOutcome::LongScreenshot(rect)
        | CaptureOutcome::RecordScreen(rect) => Some(*rect),
        _ => None,
    }
}

fn crop(snapshot: CapturedFrame, rect: PhysicalRect) -> Option<CapturedFrame> {
    if snapshot.bounds == rect {
        Some(snapshot)
    } else {
        snapshot.crop_global(rect)
    }
}

/// 先写 `.part` 再改名，避免调用方读到半个文件；返回写出的字节数。
fn write_png(path: &Path, frame: &CapturedFrame) -> Result<usize, String> {
    let bytes = frame.encode_png().map_err(|err| err.to_string())?;
    if let Some(dir) = path.parent() {
        if !dir.as_os_str().is_empty() {
            std::fs::create_dir_all(dir).map_err(|err| err.to_string())?;
        }
    }
    let mut tmp = path.to_path_buf();
    let name = tmp
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "shot.png".to_string());
    tmp.set_file_name(format!(".{name}.part"));
    std::fs::write(&tmp, &bytes).map_err(|err| err.to_string())?;
    // Windows 上 rename 不覆盖已存在的目标。
    let _ = std::fs::remove_file(path);
    std::fs::rename(&tmp, path).map_err(|err| {
        let _ = std::fs::remove_file(&tmp);
        err.to_string()
    })?;
    Ok(bytes.len())
}

unsafe extern "system" fn once_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const RefCell<OnceState>;
    if ptr.is_null() {
        return DefWindowProcW(hwnd, msg, wparam, lparam);
    }
    let state = &*ptr;
    match msg {
        WM_CAPTURE_DONE => {
            state.borrow_mut().finish();
            PostQuitMessage(0);
            LRESULT(0)
        }
        WM_DESTROY => {
            PostQuitMessage(0);
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

/// 跑完一次框选，返回进程退出码。
pub fn run(options: CaptureOnceOptions) -> i32 {
    let class_name = w!("RustPin.CaptureOnce");
    let hinstance = match unsafe { GetModuleHandleW(None) } {
        Ok(handle) => handle,
        Err(err) => {
            error!("capture-overlay GetModuleHandleW failed: {err}");
            return EXIT_FAILED;
        }
    };
    let wc = WNDCLASSW {
        lpfnWndProc: Some(once_wnd_proc),
        hInstance: hinstance.into(),
        lpszClassName: class_name,
        ..Default::default()
    };
    if unsafe { RegisterClassW(&wc) } == 0 {
        error!("capture-overlay RegisterClassW failed");
        return EXIT_FAILED;
    }
    let hwnd = match unsafe {
        CreateWindowExW(
            WS_EX_TOOLWINDOW,
            class_name,
            w!("RustPin.CaptureOnce"),
            WS_POPUP,
            0,
            0,
            0,
            0,
            None,
            None,
            hinstance,
            None,
        )
    } {
        Ok(hwnd) => hwnd,
        Err(err) => {
            error!("capture-overlay CreateWindowExW failed: {err}");
            return EXIT_FAILED;
        }
    };

    let state = Box::new(RefCell::new(OnceState {
        overlay: None,
        options,
        exit_code: EXIT_FAILED,
        finished: false,
    }));
    let state_ptr = Box::into_raw(state);
    unsafe {
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, state_ptr as isize);
    }

    let started = unsafe { start_overlay(hwnd, &*state_ptr) };

    if started {
        // 蒙层会向 hwnd 投递 WM_CAPTURE_DONE，收到后 PostQuitMessage 退出循环。
        let mut msg = MSG::default();
        unsafe {
            while GetMessageW(&mut msg, HWND::default(), 0, 0).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    }

    let (exit_code, pending) = unsafe {
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
        let _ = DestroyWindow(hwnd);
        let cell = *Box::from_raw(state_ptr);
        let inner = cell.into_inner();
        (inner.exit_code, inner.overlay.is_some())
    };
    if pending {
        warn!("capture-overlay exited with an open overlay");
    }
    exit_code
}

/// 冻结桌面并打开蒙层；返回是否成功。
fn start_overlay(hwnd: HWND, state: &RefCell<OnceState>) -> bool {
    let config = AppConfig::load();
    let started = std::time::Instant::now();

    let monitors = match enumerate_monitors() {
        Ok(monitors) if !monitors.is_empty() => monitors,
        Ok(_) => {
            error!("capture-overlay found no monitors");
            return false;
        }
        Err(err) => {
            error!("capture-overlay monitor enumeration failed: {err}");
            return false;
        }
    };
    let snapshot = match capture_desktop(&monitors) {
        Ok(frame) => frame,
        Err(err) => {
            error!("capture-overlay desktop capture failed: {err}");
            return false;
        }
    };
    let snap_windows = if state.borrow().options.snap_windows {
        enumerate_visible_windows(snapshot.bounds)
    } else {
        Vec::new()
    };

    match ActiveOverlay::start(
        hwnd,
        monitors,
        snapshot,
        snap_windows,
        OverlayOptions {
            show_shortcut_guide: config.show_shortcut_guide,
            default_window_snap: state.borrow().options.snap_windows && config.default_window_snap,
            quick_copy_mode: false,
            last_selection: config.last_selection,
            initial_selection: None,
            annotation_prefs: config.annotation,
            pin_viewport: None,
        },
    ) {
        Ok(overlay) => {
            state.borrow_mut().overlay = Some(overlay);
            info!(
                elapsed_ms = started.elapsed().as_millis(),
                "capture-overlay ready"
            );
            true
        }
        Err(err) => {
            error!("capture-overlay failed to open overlays: {err}");
            false
        }
    }
}
