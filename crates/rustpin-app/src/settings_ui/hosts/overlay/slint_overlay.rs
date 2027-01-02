//! 非 Windows（macOS / Linux）Slint 池化蒙层宿主实现。
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tracing::info;

use crate::overlay::{notify_controller_done, OverlayEffects, OverlayKey, OverlayShared};
use crate::settings_ui::bridge::*;

/// 鼠标高频移动时的帧上传最小间隔（~60Hz），防止高回报率鼠标连续触发全屏纹理上传。
const MOVE_SYNC_INTERVAL: Duration = Duration::from_millis(16);

/// mac：上屏前把蒙层窗口先摆在屏幕外的坐标，等层级/几何校准完成后再挪进屏幕。
#[cfg(target_os = "macos")]
const OFFSCREEN_X: f32 = -4096.0;
#[cfg(target_os = "macos")]
const OFFSCREEN_Y: f32 = -4096.0;

pub(in crate::settings_ui) struct PooledOverlayWindow {
    win: OverlayWindow,
}

impl PooledOverlayWindow {
    pub(in crate::settings_ui) fn create_prewarmed() -> Option<Self> {
        OverlayWindow::new().ok().map(|win| Self { win })
    }

    pub(in crate::settings_ui) fn release_idle_buffer(&mut self) {
        self.win.set_frame_image(slint::Image::default());
    }
}

pub(in crate::settings_ui) struct OverlaySlot {
    shared: Arc<Mutex<OverlayShared>>,
    entries: Vec<PooledOverlayWindow>,
    ocr_anim_timer: slint::Timer,
    refresh_timer: slint::Timer,
    refresh_tip_timer: slint::Timer,
    sync_timer: slint::Timer,
    /// mac：窗口首次上屏后校准几何、提层级的定时器（见 `schedule_overlay_calibrate`）。
    calibrate_timer: slint::Timer,
    last_sync_at: Instant,
    sync_pending: bool,
}

fn recycle_overlay_slot(slot: OverlaySlot) {
    slot.ocr_anim_timer.stop();
    slot.refresh_timer.stop();
    slot.refresh_tip_timer.stop();
    slot.sync_timer.stop();
    slot.calibrate_timer.stop();
    let mut recycled = Vec::with_capacity(slot.entries.len());
    for entry in slot.entries {
        let _ = entry.win.hide();
        recycled.push(entry);
    }
    SLINT_CTX.with(|ctx_slot| {
        if let Some(ctx) = ctx_slot.borrow_mut().as_mut() {
            ctx.overlay_pool.extend(recycled);
        }
    });
    // `Callback::call` 返回前禁止调用 `set_handler`（否则触发 `Callback Handler set while called` panic），
    // 因此将池中窗口的旧闭包与帧缓冲清理推迟到下一轮事件循环执行。
    let _ = slint::invoke_from_event_loop(clear_pooled_overlay_callbacks);
}

fn clear_pooled_overlay_callbacks() {
    SLINT_CTX.with(|ctx_slot| {
        let borrow = ctx_slot.borrow();
        let Some(ctx) = borrow.as_ref() else {
            return;
        };
        for entry in &ctx.overlay_pool {
            let win = &entry.win;
            win.on_pointer_moved(|_, _, _| {});
            win.on_pointer_down(|_, _, _, _| {});
            win.on_pointer_up(|_, _, _, _| {});
            win.on_pointer_double_clicked(|_, _| {});
            win.on_wheel_scrolled(|_, _, _, _, _, _| {});
            win.on_key_pressed_event(|_, _, _| {});
            win.on_key_released_event(|_, _, _| {});
            win.on_ime_text_committed(|_| {});
            win.set_ime_active(false);
            win.set_frame_image(slint::Image::default());
        }
    });
}

/// mac：把进程降级为「配件型」应用（无 Dock 图标、无菜单栏）。
///
/// 进程启动时就把自己降级为 Accessory（无 Dock 图标），必须早于任何窗口/NSApp 前台化。
///
/// rustpin 是裸可执行文件、没有 app bundle，被 Slint/winit 按 `Regular` 注册成前台应用后，
/// 截图时 Dock 会先冒出一个无名图标（用户看到的就是它），还会抢占前台焦点。
/// 只在 `show()` 之后再改策略并不够：进程从启动到那一刻之间，LaunchServices 已按普通
/// 前台应用把它挂到 Dock 上（用户看到的就是「Dock 里先冒出一个终端样图标再消失」）。
#[cfg(target_os = "macos")]
pub fn suppress_dock_icon_at_startup() {
    let Some(mtm) = objc2::MainThreadMarker::new() else {
        return;
    };
    let app = unsafe { objc2_app_kit::NSApplication::sharedApplication(mtm) };
    unsafe {
        app.setActivationPolicy(objc2_app_kit::NSApplicationActivationPolicy::Accessory);
    }
}

#[cfg(not(target_os = "macos"))]
pub fn suppress_dock_icon_at_startup() {}

/// mac：`show()` 之后再重申一次配件策略（winit 建窗时会把策略设回 `Regular`）。
#[cfg(target_os = "macos")]
fn hide_overlay_from_dock() {
    let Some(mtm) = objc2::MainThreadMarker::new() else {
        return;
    };
    let app = unsafe { objc2_app_kit::NSApplication::sharedApplication(mtm) };
    unsafe {
        app.setActivationPolicy(objc2_app_kit::NSApplicationActivationPolicy::Accessory);
        app.activateIgnoringOtherApps(true);
    }
}

/// 把蒙层窗口层级提到 screenSaver 级（并允许出现在全部 Space）。
///
/// macOS 对普通层级窗口做「不许压住菜单栏」的约束：即使把窗口设成 (0,0)+整屏尺寸，
/// 系统也会把顶边压到菜单栏下方，导致冻结帧整体下移、底部被裁掉。提到 screenSaver 级后
/// 约束不再生效，蒙层才能和屏幕物理像素 1:1 对齐。
#[cfg(target_os = "macos")]
fn raise_overlay_to_screen_saver_level(title: &str) -> usize {
    /// `NSWindowLevel` 的 `NSScreenSaverWindowLevel`。
    const NS_SCREEN_SAVER_WINDOW_LEVEL: isize = 1000;

    let Some(mtm) = objc2::MainThreadMarker::new() else {
        return 0;
    };
    let app = unsafe { objc2_app_kit::NSApplication::sharedApplication(mtm) };
    let mut matched = 0;
    for window in app.windows().iter() {
        if unsafe { window.title() }.to_string() != title {
            continue;
        }
        unsafe {
            window.setLevel(NS_SCREEN_SAVER_WINDOW_LEVEL);
            window.setCollectionBehavior(
                objc2_app_kit::NSWindowCollectionBehavior::CanJoinAllSpaces
                    | objc2_app_kit::NSWindowCollectionBehavior::FullScreenAuxiliary
                    | objc2_app_kit::NSWindowCollectionBehavior::Stationary,
            );
        }
        matched += 1;
    }
    matched
}

/// 按显示器矩形摆放蒙层窗口。
///
/// - macOS：几何以 **point**（显示器自身的缩放比换算后）传给后端。窗口刚创建时缩放因子
///   还是 1.0，此时写 `Physical` 会被按 1x 换算成过大的 point 尺寸（2880×1800 变成
///   2880×1800 point），AppKit 只能把它居中；而窗口落到 Retina 屏后缩放因子才变成 2，
///   下一轮又要改回来——每次改动都触发一次整屏重绘，正是首帧「慢了半拍」的来源。
///   改写成 point 后首次即正确，后续不再 resize。
/// - 其他平台：沿用物理像素语义（Windows 侧本来就按物理像素工作）。
#[cfg(target_os = "macos")]
fn place_overlay_window(win: &OverlayWindow, bounds: rustpin_core::PhysicalRect, scale: f32) {
    fn to_point(v: i32, scale: f32) -> i32 {
        (v as f32 / scale).round() as i32
    }
    let scale = scale.max(1.0);
    let want_w = (bounds.width as f32 / scale).round().max(1.0) as u32;
    let want_h = (bounds.height as f32 / scale).round().max(1.0) as u32;
    let cur_scale = win.window().scale_factor().max(1.0);
    let cur_sz = win.window().size();
    let cur_w = (cur_sz.width as f32 / cur_scale).round().max(1.0) as u32;
    let cur_h = (cur_sz.height as f32 / cur_scale).round().max(1.0) as u32;
    if cur_w != want_w || cur_h != want_h {
        win.window()
            .set_size(slint::WindowSize::Logical(slint::LogicalSize::new(
                want_w as f32,
                want_h as f32,
            )));
    }
    let want_x = to_point(bounds.x, scale);
    let want_y = to_point(bounds.y, scale);
    let cur_pos = win.window().position();
    let cur_x = to_point(cur_pos.x, cur_scale as f32);
    let cur_y = to_point(cur_pos.y, cur_scale as f32);
    if cur_x != want_x || cur_y != want_y {
        win.window()
            .set_position(slint::WindowPosition::Logical(slint::LogicalPosition::new(
                want_x as f32,
                want_y as f32,
            )));
    }
}

/// 按显示器物理像素矩形摆放蒙层窗口（Windows：尺寸与位置都用物理像素）。
#[cfg(not(target_os = "macos"))]
fn place_overlay_window(win: &OverlayWindow, bounds: rustpin_core::PhysicalRect, _scale: f32) {
    let want_w = bounds.width.max(1);
    let want_h = bounds.height.max(1);
    let cur_sz = win.window().size();
    if cur_sz.width != want_w || cur_sz.height != want_h {
        win.window()
            .set_size(slint::WindowSize::Physical(slint::PhysicalSize::new(
                want_w, want_h,
            )));
    }
    let cur_pos = win.window().position();
    if cur_pos.x != bounds.x || cur_pos.y != bounds.y {
        win.window().set_position(slint::WindowPosition::Physical(
            slint::PhysicalPosition::new(bounds.x, bounds.y),
        ));
    }
}

/// mac：窗口 `show()` 之后原生窗口尚未创建完成（缩放因子常还是 1.0），当下写几何会被
/// 按 1x 换算成过大的 point 尺寸、层级也拿不到；因此在事件循环里按帧轮询几次，等原生窗口
/// 就绪后重新落位并提层级。
#[cfg(target_os = "macos")]
fn schedule_overlay_calibrate(
    timer: &slint::Timer,
    targets: Vec<(
        usize,
        slint::Weak<OverlayWindow>,
        rustpin_core::PhysicalRect,
        f32,
    )>,
) {
    // 窗口首帧大约在 show 之后 200ms 才画出来，校准必须抢在首帧之前完成：AppKit 首次上屏
    // 会把窗口挤到菜单栏下方（y=25、层级 3），若等到首帧之后才摆正，用户就会先看到一帧
    // 错位的画面「闪一下」。这里用 ~12ms 的密集轮询，通常在第 2~3 轮就完成摆正。
    const ROUNDS: usize = 20;
    const INTERVAL: std::time::Duration = std::time::Duration::from_millis(12);

    let rounds = std::rc::Rc::new(std::cell::Cell::new(0usize));
    timer.start(slint::TimerMode::Repeated, INTERVAL, move || {
        let done = rounds.get();
        if done >= ROUNDS {
            // 轮次用尽即不再动作；timer 由 OverlaySlot 持有，回收时统一 stop。
            return;
        }
        rounds.set(done + 1);
        for (idx, weak, bounds, scale) in targets.iter() {
            let Some(win) = weak.upgrade() else { continue };
            let title = format!("RustPin Overlay #{idx}");
            let raised = raise_overlay_to_screen_saver_level(&title);
            // 提不到层级说明原生窗口还没创建出来，此时先别挪进屏幕（仍停在屏外），
            // 否则 AppKit 会把它压到菜单栏下方，画出来的首帧就是错位的。最后一轮兜底挪回来。
            if raised == 0 && done + 1 < ROUNDS {
                continue;
            }
            place_overlay_window(&win, *bounds, *scale);
            // 层级与位置都摆正（或轮次用尽）后才显形，避免用户看到一帧错位画面。

            if done + 1 == ROUNDS {
                let size = win.window().size();
                let pos = win.window().position();
                if raised == 0 {
                    warn!(
                        monitor = *idx,
                        title, "提不到原生窗口层级，蒙层可能被菜单栏顶下"
                    );
                }
                info!(
                    monitor = *idx,
                    scale = win.window().scale_factor(),
                    width = size.width,
                    height = size.height,
                    x = pos.x,
                    y = pos.y,
                    want_w = bounds.width,
                    want_h = bounds.height,
                    want_x = bounds.x,
                    want_y = bounds.y,
                    "overlay window calibrated"
                );
            }
        }
    });
}

fn map_slint_key(text: &str) -> Option<OverlayKey> {
    let mut chars = text.chars();
    let ch = chars.next()?;
    if chars.next().is_some() {
        return None;
    }
    if ch == char::from(slint::platform::Key::Escape) {
        Some(OverlayKey::Escape)
    } else if ch == char::from(slint::platform::Key::Return) || ch == '\r' || ch == '\n' {
        Some(OverlayKey::Return)
    } else if ch == char::from(slint::platform::Key::Backspace) || ch == '\x08' {
        Some(OverlayKey::Backspace)
    } else if ch == char::from(slint::platform::Key::Delete) {
        Some(OverlayKey::Delete)
    } else if ch == char::from(slint::platform::Key::Tab) || ch == '\t' {
        Some(OverlayKey::Tab)
    } else if ch == char::from(slint::platform::Key::LeftArrow) {
        Some(OverlayKey::Left)
    } else if ch == char::from(slint::platform::Key::RightArrow) {
        Some(OverlayKey::Right)
    } else if ch == char::from(slint::platform::Key::UpArrow) {
        Some(OverlayKey::Up)
    } else if ch == char::from(slint::platform::Key::DownArrow) {
        Some(OverlayKey::Down)
    } else if ch == char::from(slint::platform::Key::Home) {
        Some(OverlayKey::Home)
    } else if ch == char::from(slint::platform::Key::End) {
        Some(OverlayKey::End)
    } else if ch == char::from(slint::platform::Key::PageUp) {
        Some(OverlayKey::PageUp)
    } else if ch == char::from(slint::platform::Key::PageDown) {
        Some(OverlayKey::PageDown)
    } else if ch == char::from(slint::platform::Key::F2) {
        Some(OverlayKey::F2)
    } else if ch == char::from(slint::platform::Key::Shift)
        || ch == char::from(slint::platform::Key::ShiftR)
    {
        Some(OverlayKey::Shift)
    } else {
        Some(OverlayKey::Char(ch))
    }
}

fn sync_overlay_windows(id: u64) {
    let slot_info = SLINT_CTX.with(|ctx_slot| {
        let borrow = ctx_slot.borrow();
        let ctx = borrow.as_ref()?;
        let slot = ctx.overlay_slot.as_ref()?;
        let ok = slot.shared.lock().is_ok_and(|g| g.id == id);
        if ok {
            let weaks: Vec<slint::Weak<OverlayWindow>> =
                slot.entries.iter().map(|e| e.win.as_weak()).collect();
            Some((Arc::clone(&slot.shared), weaks))
        } else {
            None
        }
    });
    let Some((shared, wins)) = slot_info else {
        return;
    };

    // 先对确实需要重绘的显示器解除 Slint `frame_image` 对 `SharedPixelBuffer` 的引用，
    // 使 `make_mut_bytes()` 命中引用计数=1 的原地修改路径，避免每帧整屏 15-33 MB 堆克隆。
    let dirty_flags: Vec<bool> = match shared.lock() {
        Ok(guard) if !guard.is_finished() => (0..wins.len())
            .map(|idx| guard.monitor_needs_render(idx))
            .collect(),
        _ => return,
    };
    for (idx, weak) in wins.iter().enumerate() {
        if dirty_flags.get(idx).copied().unwrap_or(false) {
            if let Some(w) = weak.upgrade() {
                w.set_frame_image(slint::Image::default());
            }
        }
    }

    let (updates, ime_targets, cursor_kind, anim_active) = {
        let Ok(mut guard) = shared.lock() else {
            return;
        };
        if guard.is_finished() {
            return;
        }
        let mut updates = Vec::with_capacity(wins.len());
        let mut ime_targets = Vec::with_capacity(wins.len());
        for idx in 0..wins.len() {
            if guard.render_monitor(idx) || dirty_flags.get(idx).copied().unwrap_or(false) {
                if let Some(img) = guard.monitor_slint_image(idx) {
                    updates.push((idx, img));
                }
            }
            ime_targets.push(guard.ime_target(idx));
        }
        (
            updates,
            ime_targets,
            guard.cursor_for_current() as i32,
            guard.is_ocr_anim_active(),
        )
    };

    for (idx, weak) in wins.iter().enumerate() {
        if let Some(w) = weak.upgrade() {
            w.set_cursor_kind(cursor_kind);
            if let Some((_, img)) = updates.iter().find(|(i, _)| *i == idx) {
                w.set_frame_image(img.clone());
            }
            let was_ime = w.get_ime_active();
            match ime_targets.get(idx).copied().flatten() {
                Some((px, py, ph)) => {
                    let s = w.window().scale_factor().max(1.0);
                    w.set_ime_x(px as f32 / s);
                    w.set_ime_y(py as f32 / s);
                    w.set_ime_height(ph as f32 / s);
                    if !was_ime {
                        w.set_ime_active(true);
                        w.invoke_focus_input();
                    }
                }
                None => {
                    if was_ime {
                        w.set_ime_active(false);
                        w.invoke_focus_input();
                    }
                }
            }
        }
    }

    update_ocr_anim_timer(id, anim_active);
    let want_tip = shared
        .lock()
        .ok()
        .is_some_and(|g| g.wants_refresh_tooltip_delay());
    update_refresh_tip_timer(id, want_tip);
    SLINT_CTX.with(|ctx_slot| {
        if let Some(slot) = ctx_slot
            .borrow_mut()
            .as_mut()
            .and_then(|ctx| ctx.overlay_slot.as_mut())
        {
            if slot.shared.lock().is_ok_and(|g| g.id == id) {
                slot.last_sync_at = Instant::now();
                slot.sync_pending = false;
            }
        }
    });
}

fn schedule_move_sync(id: u64) {
    let delay = SLINT_CTX.with(|ctx_slot| {
        let mut borrow = ctx_slot.borrow_mut();
        let ctx = borrow.as_mut()?;
        let slot = ctx.overlay_slot.as_mut()?;
        if !slot.shared.lock().is_ok_and(|g| g.id == id) {
            return None;
        }
        let elapsed = slot.last_sync_at.elapsed();
        if elapsed >= MOVE_SYNC_INTERVAL {
            slot.sync_pending = false;
            slot.sync_timer.stop();
            Some(Duration::ZERO)
        } else if !slot.sync_pending {
            slot.sync_pending = true;
            let remain = MOVE_SYNC_INTERVAL.saturating_sub(elapsed);
            slot.sync_timer
                .start(slint::TimerMode::SingleShot, remain, move || {
                    sync_overlay_windows(id);
                });
            Some(remain)
        } else {
            Some(Duration::MAX)
        }
    });
    if delay == Some(Duration::ZERO) {
        sync_overlay_windows(id);
    }
}

fn update_ocr_anim_timer(id: u64, active: bool) {
    SLINT_CTX.with(|ctx_slot| {
        let borrow = ctx_slot.borrow();
        let Some(ctx) = borrow.as_ref() else {
            return;
        };
        let Some(slot) = ctx.overlay_slot.as_ref() else {
            return;
        };
        if !slot.shared.lock().is_ok_and(|g| g.id == id) {
            return;
        }
        if active {
            if !slot.ocr_anim_timer.running() {
                slot.ocr_anim_timer.start(
                    slint::TimerMode::Repeated,
                    Duration::from_millis(16),
                    move || {
                        let ticked = SLINT_CTX.with(|c| {
                            c.borrow()
                                .as_ref()
                                .and_then(|ctx| ctx.overlay_slot.as_ref())
                                .and_then(|s| {
                                    s.shared
                                        .lock()
                                        .ok()
                                        .map(|mut g| (g.id == id, g.tick_ocr_anim()))
                                })
                                .is_some_and(|(same, t)| same && t)
                        });
                        if ticked {
                            sync_overlay_windows(id);
                        } else {
                            update_ocr_anim_timer(id, false);
                        }
                    },
                );
            }
        } else if slot.ocr_anim_timer.running() {
            slot.ocr_anim_timer.stop();
        }
    });
}

fn update_refresh_tip_timer(id: u64, want_delay: bool) {
    SLINT_CTX.with(|ctx_slot| {
        let borrow = ctx_slot.borrow();
        let Some(slot) = borrow.as_ref().and_then(|ctx| ctx.overlay_slot.as_ref()) else {
            return;
        };
        if !slot.shared.lock().is_ok_and(|g| g.id == id) {
            return;
        }
        if want_delay {
            if !slot.refresh_tip_timer.running() {
                slot.refresh_tip_timer.start(
                    slint::TimerMode::SingleShot,
                    Duration::from_millis(450),
                    move || {
                        let shown = SLINT_CTX.with(|c| {
                            c.borrow()
                                .as_ref()
                                .and_then(|ctx| ctx.overlay_slot.as_ref())
                                .and_then(|s| {
                                    s.shared.lock().ok().map(|mut g| {
                                        g.id == id && g.show_refresh_tooltip_if_hovered()
                                    })
                                })
                                .unwrap_or(false)
                        });
                        if shown {
                            sync_overlay_windows(id);
                        }
                    },
                );
            }
        } else if slot.refresh_tip_timer.running() {
            slot.refresh_tip_timer.stop();
        }
    });
}

fn refresh_overlay_desktop_once(id: u64) {
    let info = SLINT_CTX.with(|ctx_slot| {
        let borrow = ctx_slot.borrow();
        let ctx = borrow.as_ref()?;
        let slot = ctx.overlay_slot.as_ref()?;
        let guard = slot.shared.lock().ok()?;
        if guard.id != id || guard.is_finished() {
            return None;
        }
        let monitors = guard.monitors_snapshot()?;
        let weaks: Vec<slint::Weak<OverlayWindow>> =
            slot.entries.iter().map(|e| e.win.as_weak()).collect();
        Some((Arc::clone(&slot.shared), monitors, weaks))
    });
    let Some((shared, monitors, weaks)) = info else {
        return;
    };
    for w in &weaks {
        if let Some(win) = w.upgrade() {
            let _ = win.hide();
        }
    }
    rustpin_platform::wait_compositor_frame();
    if let Ok(frame) = rustpin_capture::capture_desktop(&monitors) {
        if let Ok(mut guard) = shared.lock() {
            if guard.id == id && !guard.is_finished() {
                guard.apply_refreshed_snapshot(frame);
            }
        }
    }
    for w in &weaks {
        if let Some(win) = w.upgrade() {
            let _ = win.show();
        }
    }
    sync_overlay_windows(id);
}

fn apply_overlay_effects(id: u64, effects: OverlayEffects) {
    if let Some(url) = effects.open_url {
        open_url(&url);
    }
    if let Some(frame) = effects.pin_frame {
        let _ = crate::pin::spawn_pin_window(frame);
    }
    if effects.finish {
        finish_overlay_on_slint_thread(id);
        return;
    }
    if effects.start_refresh {
        SLINT_CTX.with(|ctx_slot| {
            if let Some(slot) = ctx_slot
                .borrow_mut()
                .as_mut()
                .and_then(|c| c.overlay_slot.as_mut())
            {
                if slot.shared.lock().is_ok_and(|g| g.id == id) {
                    slot.refresh_timer.start(
                        slint::TimerMode::Repeated,
                        Duration::from_millis(120),
                        move || refresh_overlay_desktop_once(id),
                    );
                }
            }
        });
        refresh_overlay_desktop_once(id);
    } else if effects.stop_refresh {
        SLINT_CTX.with(|ctx_slot| {
            if let Some(slot) = ctx_slot
                .borrow_mut()
                .as_mut()
                .and_then(|c| c.overlay_slot.as_mut())
            {
                if slot.shared.lock().is_ok_and(|g| g.id == id) {
                    slot.refresh_timer.stop();
                }
            }
        });
        refresh_overlay_desktop_once(id);
    }
    sync_overlay_windows(id);
}

fn finish_overlay_on_slint_thread(id: u64) {
    let removed = SLINT_CTX.with(|ctx_slot| {
        let mut borrow = ctx_slot.borrow_mut();
        let ctx = borrow.as_mut()?;
        let matches = ctx
            .overlay_slot
            .as_ref()
            .is_some_and(|s| s.shared.lock().is_ok_and(|g| g.id == id));
        if matches {
            ctx.overlay_slot.take()
        } else {
            None
        }
    });
    let Some(slot) = removed else {
        return;
    };
    let should_notify = slot
        .shared
        .lock()
        .ok()
        .is_some_and(|mut g| g.take_done_notification());
    recycle_overlay_slot(slot);
    if should_notify {
        notify_controller_done();
    }
}

pub(in crate::settings_ui) fn close_overlay_on_slint_thread(id: u64) {
    let removed = SLINT_CTX.with(|ctx_slot| {
        let mut borrow = ctx_slot.borrow_mut();
        let ctx = borrow.as_mut()?;
        let matches = ctx
            .overlay_slot
            .as_ref()
            .is_some_and(|s| s.shared.lock().is_ok_and(|g| g.id == id));
        if matches {
            ctx.overlay_slot.take()
        } else {
            None
        }
    });
    if let Some(slot) = removed {
        recycle_overlay_slot(slot);
    }
}

pub(in crate::settings_ui) fn wake_overlay_on_slint_thread(id: u64) {
    let changed = SLINT_CTX.with(|ctx_slot| {
        let borrow = ctx_slot.borrow();
        let ctx = borrow.as_ref()?;
        let slot = ctx.overlay_slot.as_ref()?;
        let mut guard = slot.shared.lock().ok()?;
        if guard.id != id || guard.is_finished() {
            return None;
        }
        Some(guard.drain_async_results())
    });
    if changed == Some(true) {
        sync_overlay_windows(id);
    }
}

pub(in crate::settings_ui) fn release_idle_overlay_buffers_on_slint_thread() {
    SLINT_CTX.with(|ctx_slot| {
        if let Some(ctx) = ctx_slot.borrow_mut().as_mut() {
            if ctx.overlay_slot.is_none() {
                for entry in &mut ctx.overlay_pool {
                    entry.release_idle_buffer();
                }
            }
        }
    });
}

pub(in crate::settings_ui) fn open_overlay_on_slint_thread(shared: Arc<Mutex<OverlayShared>>) {
    let t0 = Instant::now();
    let (id, count, focus_idx) = match shared.lock() {
        Ok(g) => {
            if g.is_finished() {
                return;
            }
            (g.id, g.monitor_count(), g.initial_focus_monitor)
        }
        Err(_) => return,
    };

    let prev = SLINT_CTX.with(|ctx_slot| {
        ctx_slot
            .borrow_mut()
            .as_mut()
            .and_then(|ctx| ctx.overlay_slot.take())
    });
    if let Some(old) = prev {
        recycle_overlay_slot(old);
    }

    let mut pooled = SLINT_CTX.with(|ctx_slot| {
        ctx_slot
            .borrow_mut()
            .as_mut()
            .map(|ctx| std::mem::take(&mut ctx.overlay_pool))
            .unwrap_or_default()
    });
    let reused_count = pooled.len().min(count);

    let mut prepared = Vec::with_capacity(count);
    for idx in 0..count {
        let (bounds, scale, initial_img, cursor_kind) = match shared.lock() {
            Ok(g) => {
                let Some((b, scale)) = g.monitor_geometry(idx) else {
                    continue;
                };
                let img = g.monitor_slint_image(idx).unwrap_or_default();
                (b, scale, img, g.cursor_for_current() as i32)
            }
            Err(_) => continue,
        };

        let entry = match pooled.pop() {
            Some(e) => e,
            None => match OverlayWindow::new() {
                Ok(win) => PooledOverlayWindow { win },
                Err(err) => {
                    error!("创建 OverlayWindow 失败 (monitor {idx}): {err}");
                    continue;
                }
            },
        };

        let win = &entry.win;
        let title = format!("RustPin Overlay #{idx}");
        win.set_win_title(title.into());
        win.set_ime_active(false);
        win.set_frame_image(initial_img);
        win.set_cursor_kind(cursor_kind);

        place_overlay_window(win, bounds, scale);

        {
            let weak = win.as_weak();
            let sh = Arc::clone(&shared);
            win.on_pointer_moved(move |lx, ly, shift| {
                let Some(w) = weak.upgrade() else { return };
                let s = w.window().scale_factor().max(1.0);
                let effects = match sh.lock() {
                    Ok(mut g) if !g.is_finished() => {
                        let pt = g.global_from_local(idx, lx, ly, s);
                        g.pointer_move(idx, pt, shift)
                    }
                    _ => return,
                };
                if effects.finish || effects.open_url.is_some() {
                    apply_overlay_effects(id, effects);
                } else {
                    schedule_move_sync(id);
                }
            });
        }
        {
            let weak = win.as_weak();
            let sh = Arc::clone(&shared);
            win.on_pointer_down(move |lx, ly, button, shift| {
                let Some(w) = weak.upgrade() else { return };
                let s = w.window().scale_factor().max(1.0);
                let effects = match sh.lock() {
                    Ok(mut g) if !g.is_finished() => {
                        let pt = g.global_from_local(idx, lx, ly, s);
                        g.pointer_down(idx, pt, button, shift)
                    }
                    _ => return,
                };
                apply_overlay_effects(id, effects);
            });
        }
        {
            let weak = win.as_weak();
            let sh = Arc::clone(&shared);
            win.on_pointer_up(move |lx, ly, button, shift| {
                let Some(w) = weak.upgrade() else { return };
                let s = w.window().scale_factor().max(1.0);
                let effects = match sh.lock() {
                    Ok(mut g) if !g.is_finished() => {
                        let pt = g.global_from_local(idx, lx, ly, s);
                        g.pointer_up(pt, button, shift)
                    }
                    _ => return,
                };
                apply_overlay_effects(id, effects);
            });
        }
        {
            let weak = win.as_weak();
            let sh = Arc::clone(&shared);
            win.on_pointer_double_clicked(move |lx, ly| {
                let Some(w) = weak.upgrade() else { return };
                let s = w.window().scale_factor().max(1.0);
                let effects = match sh.lock() {
                    Ok(mut g) if !g.is_finished() => {
                        let pt = g.global_from_local(idx, lx, ly, s);
                        g.double_click(pt)
                    }
                    _ => return,
                };
                apply_overlay_effects(id, effects);
            });
        }
        {
            let sh = Arc::clone(&shared);
            win.on_wheel_scrolled(move |_lx, _ly, dx, dy, ctrl, shift| {
                let effects = match sh.lock() {
                    Ok(mut g) if !g.is_finished() => g.wheel_scroll(dx, dy, ctrl, shift),
                    _ => return,
                };
                apply_overlay_effects(id, effects);
            });
        }
        {
            let sh = Arc::clone(&shared);
            win.on_key_pressed_event(move |text, ctrl, shift| {
                let Some(key) = map_slint_key(text.as_str()) else {
                    return;
                };
                let effects = match sh.lock() {
                    Ok(mut g) if !g.is_finished() => g.key_down(key, ctrl, shift),
                    _ => return,
                };
                apply_overlay_effects(id, effects);
            });
        }
        {
            let sh = Arc::clone(&shared);
            win.on_key_released_event(move |text, _ctrl, _shift| {
                let Some(key) = map_slint_key(text.as_str()) else {
                    return;
                };
                let changed = match sh.lock() {
                    Ok(mut g) if !g.is_finished() => g.key_up(key),
                    _ => return,
                };
                if changed {
                    sync_overlay_windows(id);
                }
            });
        }
        {
            let sh = Arc::clone(&shared);
            win.on_ime_text_committed(move |text| {
                let changed = match sh.lock() {
                    Ok(mut g) if !g.is_finished() => g.commit_ime_text(text.as_str()),
                    _ => return,
                };
                if changed {
                    sync_overlay_windows(id);
                }
            });
        }

        prepared.push((idx, entry, bounds, scale));
    }

    if !pooled.is_empty() {
        SLINT_CTX.with(|ctx_slot| {
            if let Some(ctx) = ctx_slot.borrow_mut().as_mut() {
                ctx.overlay_pool.extend(pooled);
            }
        });
    }

    let mut active_entries = Vec::with_capacity(prepared.len());
    #[cfg(target_os = "macos")]
    let mut calibrate_targets: Vec<(
        usize,
        slint::Weak<OverlayWindow>,
        rustpin_core::PhysicalRect,
        f32,
    )> = Vec::new();
    for (idx, entry, bounds, scale) in prepared {
        // mac：先在屏幕外上屏。AppKit 首次 ordering 会把普通层级窗口挤到菜单栏下方（y=+25），
        // 提层级要等原生窗口真正创建出来（实测 show 后 12~24ms），若直接在目标位置显示，
        // 这中间画出的首帧就是「菜单栏亮一下、内容错位」的闪帧。放屏外等校准把层级和位置
        // 摆正后再挪进屏幕，用户看到的第一帧就已经是最终画面。
        #[cfg(target_os = "macos")]
        entry
            .win
            .window()
            .set_position(slint::WindowPosition::Logical(slint::LogicalPosition::new(
                OFFSCREEN_X,
                OFFSCREEN_Y,
            )));
        if let Err(err) = entry.win.show() {
            error!("显示 OverlayWindow 失败 (monitor {idx}): {err}");
            continue;
        }
        // AppKit 在窗口首次上屏时会按系统默认规则重新摆放（实测会把 macOS 蒙层居中，
        // 且普通层级窗口不允许压住菜单栏）。此刻原生窗口还没创建完，几何与层级都要等
        // 事件循环下一拍再校准，见 `schedule_overlay_calibrate`。
        #[cfg(target_os = "macos")]
        calibrate_targets.push((idx, entry.win.as_weak(), bounds, scale));
        // mac 上这一步留到校准里做：窗口此刻还没进 AppKit 的窗口表，挪到目标位置会被
        // AppKit 按「普通层级不能压菜单栏」重新压到菜单栏下方，首帧就错位了。
        #[cfg(not(target_os = "macos"))]
        place_overlay_window(&entry.win, bounds, scale);
        if idx == focus_idx {
            entry.win.invoke_focus_input();
        }
        active_entries.push(entry);
    }

    #[cfg(target_os = "macos")]
    if !active_entries.is_empty() {
        hide_overlay_from_dock();
    }

    if active_entries.is_empty() {
        error!("没有任何 OverlayWindow 成功显示，已中止本次截图会话");
        let should_notify = shared.lock().ok().is_some_and(|mut g| {
            g.cancel_for_host_error();
            g.take_done_notification()
        });
        if should_notify {
            notify_controller_done();
        }
        return;
    }

    let shown = active_entries.len();
    SLINT_CTX.with(|ctx_slot| {
        if let Some(ctx) = ctx_slot.borrow_mut().as_mut() {
            ctx.overlay_slot = Some(OverlaySlot {
                shared: Arc::clone(&shared),
                entries: active_entries,
                ocr_anim_timer: slint::Timer::default(),
                refresh_timer: slint::Timer::default(),
                refresh_tip_timer: slint::Timer::default(),
                sync_timer: slint::Timer::default(),
                calibrate_timer: slint::Timer::default(),
                last_sync_at: Instant::now(),
                sync_pending: false,
            });
            #[cfg(target_os = "macos")]
            if let Some(slot) = ctx.overlay_slot.as_ref() {
                schedule_overlay_calibrate(&slot.calibrate_timer, calibrate_targets);
            }
        }
    });

    info!(
        monitors = shown,
        reused = reused_count,
        host_show_ms = t0.elapsed().as_millis(),
        "overlay windows presented"
    );
}
