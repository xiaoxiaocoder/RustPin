//! 一次性截图模式：让外部程序（如 Electron 的 `.node` 模块、脚本、其他应用）直接调起
//! 原生框选蒙层，选好并标注后把 PNG 写到指定路径，然后退出。
//!
//! ```text
//! rustpin.exe --capture-overlay --output C:\Temp\shot.png [--copy] [--no-snap] [--no-guide] [--hide-tools ocr,pin]
//!              [--allow-keys esc,copy] [--no-refresh]
//! ```
//!
//! `--no-guide` 强制隐藏蒙层里的快捷键引导，忽略用户配置；不传时沿用 `config.toml` 的
//! `show_shortcut_guide`。
//!
//! `--allow-keys <key,key>` 是内置快捷键的**白名单**（语义键名：`esc` / `copy` / `undo` /
//! `redo` / `save` / `pin` / `select-all` / `snap` / `ruler` / `translate` / `long-screenshot` /
//! `record` / `whiteboard` / `color` / `history` / `nudge` / `tools`，`copy` 同时覆盖 `Ctrl+C`
//! 与 `Enter`）：列出的才生效，其余一律吞掉；传 `all` 或不传等于不限制。`esc` 始终可用，
//! 避免退不出蒙层。
//! `--no-refresh` 隐藏顶部徽标条里的「实时刷新」按钮（不画、不命中）。
//!
//! 这三个开关都只作用于本次会话，既不读也不写用户配置，Windows / macOS / Linux 行为一致。
//!
//! 退出码：`0` 已写出 PNG；`2` 用户取消；`3` 失败；`5` 只取了颜色（没有图片）。
//!
//! 与常驻模式的区别：不抢单实例锁、不建托盘图标、不注册全局热键、不改写用户配置，
//! 只用配置文件里的主题、标注样式、工具栏顺序与上次选区作为初始偏好。

use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rustpin_capture::capture_desktop;
use rustpin_core::{CapturedFrame, PhysicalRect};
use rustpin_platform::{
    enumerate_monitors, enumerate_visible_windows, write_image_to_clipboard,
    write_image_to_clipboard_encoded, write_text_to_clipboard,
};
use tracing::{error, info, warn};

use crate::config::{self, AppConfig, KeyAllowList, ShortcutKey, ToolbarKind};
use crate::overlay::{ActiveOverlay, OverlayOptions};
use crate::session::CaptureOutcome;
use crate::settings_ui;
use crate::text::engine as text_engine;
use crate::theme;

pub const EXIT_OK: i32 = 0;
pub const EXIT_CANCELLED: i32 = 2;
pub const EXIT_FAILED: i32 = 3;
pub const EXIT_COLOR_ONLY: i32 = 5;

/// 临时诊断用：把一次性模式的各阶段耗时追加到 `<output>.timing.log`。
///
/// 每行形如 `label\tepoch_ms=...\t+...ms`，其中 epoch_ms 与宿主（Electron）日志同一墙钟，
/// `+...ms` 是相对本次 `run()` 开始的时间。没有 `--output` 时不记录。
struct Timing {
    start: Instant,
    path: Option<PathBuf>,
}

static TIMING: OnceLock<Timing> = OnceLock::new();

impl Timing {
    fn new(output: Option<&Path>) -> Self {
        let path = output.map(|path| {
            let mut side = path.to_path_buf();
            let name = side
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_else(|| "shot.png".to_string());
            side.set_file_name(format!("{name}.timing.log"));
            side
        });
        Self {
            start: Instant::now(),
            path,
        }
    }

    fn mark(&self, label: &str) {
        let Some(path) = &self.path else {
            return;
        };
        let epoch_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|elapsed| elapsed.as_millis())
            .unwrap_or(0);
        let line = format!(
            "{label}\tepoch_ms={epoch_ms}\t+{}ms\n",
            self.start.elapsed().as_millis()
        );
        // 每条立刻落盘：进程退出后仍能拿到最后几条。
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
        {
            use std::io::Write as _;
            let _ = file.write_all(line.as_bytes());
        }
    }
}

/// 在 `run()` 之外（例如 `main` 退出前）补记一个时间点。
pub fn timing_mark(label: &str) {
    if let Some(timing) = TIMING.get() {
        timing.mark(label);
    }
}

const MODE_FLAG: &str = "--capture-overlay";

/// 隐藏按钮名里允许使用的几个口语化别名，其余一律按 `config::TOOLBAR_SLOTS` 的稳定键名解析。
const HIDE_TOOL_ALIASES: [(&str, &str); 3] = [
    ("ocr", "copy_text"),
    ("long", "long_screenshot"),
    ("record", "record_screen"),
];

#[derive(Debug, Clone)]
pub struct CaptureOnceOptions {
    /// PNG 落盘路径；不传则只在 `--copy` 时写剪贴板。
    pub output: Option<PathBuf>,
    /// 额外把结果写入剪贴板。
    pub copy: bool,
    /// 是否启用窗口吸附（默认开启，`--no-snap` 关闭）。
    pub snap_windows: bool,
    /// 需要从截图工具栏隐藏的按钮键（黑名单，键名见 [`config::TOOLBAR_SLOTS`]）。
    pub hide_tools: Vec<String>,
    /// 蒙层快捷键引导：`None` 跟随用户配置，`Some(false)` 由 `--no-guide` 强制关闭。
    pub show_shortcut_guide: Option<bool>,
    /// 内置快捷键白名单：`None` 不限制（默认），`--allow-keys` 只放行列出的语义键。
    pub key_allow: Option<KeyAllowList>,
    /// 顶部「实时刷新」按钮：默认显示，`--no-refresh` 隐藏。
    pub show_refresh_badge: bool,
}

impl Default for CaptureOnceOptions {
    fn default() -> Self {
        Self {
            output: None,
            copy: false,
            snap_windows: true,
            hide_tools: Vec::new(),
            show_shortcut_guide: None,
            key_allow: None,
            show_refresh_badge: true,
        }
    }
}

/// 从命令行里识别一次性截图模式；不是这个模式就返回 `None`，继续走常驻托盘逻辑。
pub fn parse_args<I>(args: I) -> Option<CaptureOnceOptions>
where
    I: IntoIterator<Item = String>,
{
    let mut args = args.into_iter().skip(1);
    let mut found = false;
    let mut options = CaptureOnceOptions::default();

    while let Some(arg) = args.next() {
        match arg.as_str() {
            MODE_FLAG => found = true,
            "--output" => options.output = args.next().map(PathBuf::from),
            "--copy" => options.copy = true,
            "--no-snap" => options.snap_windows = false,
            "--no-guide" => options.show_shortcut_guide = Some(false),
            "--no-refresh" => options.show_refresh_badge = false,
            "--allow-keys" => {
                // 同时支持 `--allow-keys esc,copy` 与多次 `--allow-keys esc --allow-keys copy`。
                if let Some(raw) = args.next() {
                    let (parsed, unknown) = KeyAllowList::parse(&raw);
                    if !unknown.is_empty() {
                        let available: Vec<&str> =
                            ShortcutKey::ALL.iter().map(|key| key.cli_name()).collect();
                        warn!(
                            keys = ?unknown,
                            available = ?available,
                            "--allow-keys 忽略未知的快捷键名"
                        );
                    }
                    if parsed.is_all() {
                        info!("--allow-keys 取值 all 或为空，按「不限制快捷键」处理");
                    }
                    options.key_allow = Some(match options.key_allow {
                        Some(prev) => prev.merge(parsed),
                        None => parsed,
                    });
                }
            }
            "--hide-tools" => {
                // 同时支持 `--hide-tools ocr,pin` 与多次 `--hide-tools ocr --hide-tools pin`。
                if let Some(raw) = args.next() {
                    options.hide_tools.extend(
                        raw.split(',')
                            .map(|part| part.trim().to_string())
                            .filter(|k| !k.is_empty()),
                    );
                }
            }
            _ => {}
        }
    }

    found.then_some(options)
}

/// 跑完一次框选，返回进程退出码。
pub fn run(options: CaptureOnceOptions) -> i32 {
    let timing = TIMING.get_or_init(|| Timing::new(options.output.as_deref()));
    timing.mark("run_start");

    if options.output.is_none() && !options.copy {
        error!("capture-overlay 需要 --output <path> 或 --copy 之一，否则没有任何产出");
        return EXIT_FAILED;
    }

    // Slint 上下文必须先于任何窗口宿主动作在主线程建立（蒙层窗口在 Slint 线程上创建）。
    if let Err(err) = settings_ui::init_on_main_thread() {
        error!("capture-overlay Slint 运行时初始化失败: {err}");
        return EXIT_FAILED;
    }

    let config = AppConfig::load();
    apply_runtime_preferences(&config, &options.hide_tools);

    // 字体索引预热与抓屏并行，避免把首帧等待时间叠加到字体扫描上。
    std::thread::spawn(text_engine::prewarm);

    let overlay = match start_overlay(&config, &options) {
        Ok(overlay) => overlay,
        Err(code) => return code,
    };

    let state = Rc::new(RefCell::new(OnceState {
        overlay: Some(overlay),
        result: None,
        finished: false,
    }));

    // 蒙层结束时（确认 / 取消）在 Slint 线程上取结果并退出事件循环。
    let timer = slint::Timer::default();
    {
        let state = Rc::clone(&state);
        timer.start(
            slint::TimerMode::Repeated,
            Duration::from_millis(30),
            move || {
                let mut slot = state.borrow_mut();
                if slot.finished {
                    return;
                }
                let Some(overlay) = slot.overlay.as_ref() else {
                    return;
                };
                if !overlay.is_finished() {
                    return;
                }
                slot.finished = true;
                if let Some(overlay) = slot.overlay.take() {
                    // dev 起 take_result 返回 OverlayResult 结构体，一次性模式只取画布/结果/圆角档位，
                    // 标注偏好与鼠标光标偏好的持久化交给常驻会话路径，这里不写回配置。
                    let result = overlay.take_result();
                    slot.result = Some((result.snapshot, result.outcome, result.corner_level));
                }
                settings_ui::quit_event_loop();
            },
        );
    }

    let loop_res = settings_ui::run_event_loop();
    timer.stop();
    if let Err(err) = loop_res {
        error!("capture-overlay Slint 事件循环异常: {err}");
    }
    timing.mark("loop_exit");

    let result = state.borrow_mut().result.take();
    let code = finish(&options, timing, result);
    timing.mark("run_return");
    code
}

struct OnceState {
    overlay: Option<ActiveOverlay>,
    /// 第三项是蒙层里的圆角档位（0-100），确认时随结果一起带出来，供产物裁圆角用。
    result: Option<(CapturedFrame, Option<CaptureOutcome>, u32)>,
    finished: bool,
}

/// 把 CLI 黑名单并入截图工具栏的运行时快照（只影响本进程，不写回用户配置）。
fn apply_runtime_preferences(config: &AppConfig, cli_hidden: &[String]) {
    theme::apply_appearance(
        &config.theme_mode,
        &config.theme_accent,
        &config.theme_surface,
        config.toolbar_scale,
        &config.toolbar_radius_style,
        config.toolbar_opacity,
    );

    let hidden = merged_hidden_tools(&config.toolbar_hidden, cli_hidden);
    config::sync_runtime_toolbar_layouts(
        &config.toolbar_order,
        &hidden,
        &config.record_toolbar_order,
        &config.record_toolbar_hidden,
        &config.demo_toolbar_order,
        &config.demo_toolbar_hidden,
    );
}

/// 归一化「配置文件隐藏项 + CLI 隐藏项」：未知键忽略并告警，末了仍走一次官方归一化。
fn merged_hidden_tools(config_hidden: &[String], cli_hidden: &[String]) -> Vec<String> {
    let order = config::default_toolbar_order();
    let mut hidden = config::normalize_toolbar_hidden(config_hidden, &order);

    for raw in cli_hidden {
        let name = raw.trim();
        if name.is_empty() {
            continue;
        }
        match resolve_tool_key(name) {
            Some(key) => {
                if !hidden.iter().any(|existing| existing == key) {
                    hidden.push(key.to_string());
                }
            }
            None => warn!(tool = name, "capture-overlay 忽略未知的隐藏工具名"),
        }
    }

    config::normalize_toolbar_hidden(&hidden, &order)
}

/// 把 CLI 里的按钮名解析成 `TOOLBAR_SLOTS` 的稳定键名（先查别名，再查原始键）。
fn resolve_tool_key(name: &str) -> Option<&'static str> {
    if let Some((_, key)) = HIDE_TOOL_ALIASES.iter().find(|(alias, _)| *alias == name) {
        return Some(*key);
    }
    config::toolbar_slot_meta_for(ToolbarKind::Screenshot, name).map(|meta| meta.key)
}

/// 冻结桌面并打开蒙层。
fn start_overlay(config: &AppConfig, options: &CaptureOnceOptions) -> Result<ActiveOverlay, i32> {
    let monitors = match enumerate_monitors() {
        Ok(monitors) if !monitors.is_empty() => monitors,
        Ok(_) => {
            error!("capture-overlay 没有找到任何显示器");
            return Err(EXIT_FAILED);
        }
        Err(err) => {
            error!("capture-overlay 枚举显示器失败: {err}");
            return Err(EXIT_FAILED);
        }
    };
    timing_mark("monitors_done");
    let snapshot = match capture_desktop(&monitors) {
        Ok(frame) => frame,
        Err(err) => {
            error!("capture-overlay 抓取桌面失败: {err}");
            return Err(EXIT_FAILED);
        }
    };
    timing_mark("desktop_captured");
    let snap_windows = if options.snap_windows {
        enumerate_visible_windows(snapshot.bounds)
    } else {
        Vec::new()
    };
    timing_mark("windows_enumerated");

    let overlay = ActiveOverlay::start(
        monitors,
        snapshot,
        snap_windows,
        OverlayOptions {
            show_shortcut_guide: options
                .show_shortcut_guide
                .unwrap_or(config.show_shortcut_guide),
            show_refresh_badge: options.show_refresh_badge,
            key_allow: options.key_allow.unwrap_or_default(),
            default_window_snap: options.snap_windows && config.default_window_snap,
            quick_copy_mode: false,
            record_select_mode: false,
            demo_canvas_mode: false,
            // 一次性模式不做鼠标光标叠加与快速保存下拉：光标由宿主在桌面侧处理，
            // 快速保存模式仍沿用配置，供工具栏展示正确的保存态。
            captured_cursor: None,
            show_cursor: false,
            last_selection: config.last_selection,
            initial_selection: None,
            initial_corner_radius: u32::from(config.pin_corner_radius.min(100)),
            save_quick_mode: config.save_quick_mode,
            annotation_prefs: config.annotation.clone(),
            pin_viewport: None,
            ocr_config: config.to_ocr_config(),
            translate_config: config.to_translation_config(),
        },
    )
    .map_err(|err| {
        error!("capture-overlay 打开蒙层失败: {err}");
        EXIT_FAILED
    })?;
    timing_mark("overlay_started");
    Ok(overlay)
}

fn outcome_rect(outcome: &CaptureOutcome) -> Option<PhysicalRect> {
    match outcome {
        CaptureOutcome::CopyImage(rect)
        | CaptureOutcome::SaveImage(rect)
        | CaptureOutcome::PinImage(rect)
        | CaptureOutcome::PinTranslatedImage(rect)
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

/// 先写 `.part` 再改名，避免调用方读到半个文件；返回编码好的 PNG 字节，供剪贴板复用。
fn write_png(path: &Path, frame: &CapturedFrame) -> Result<Vec<u8>, String> {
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
    Ok(bytes)
}

/// 把蒙层结果映射成退出码，并按需落盘 / 写剪贴板。
fn finish(
    options: &CaptureOnceOptions,
    timing: &Timing,
    result: Option<(CapturedFrame, Option<CaptureOutcome>, u32)>,
) -> i32 {
    timing.mark("finish_enter");
    let Some((snapshot, outcome, corner_level)) = result else {
        error!("capture-overlay 没有取得蒙层结果（窗口可能被系统提前销毁）");
        return EXIT_FAILED;
    };
    let outcome = match outcome {
        None | Some(CaptureOutcome::Cancelled) => {
            info!("capture-overlay 用户取消");
            return EXIT_CANCELLED;
        }
        Some(outcome) => outcome,
    };

    if let CaptureOutcome::CopyColor(color) = &outcome {
        // 只取了颜色：色值写到 `<output>.txt` 旁注文件，调用方按退出码 5 区分。
        if let Some(path) = &options.output {
            let side = path.with_extension("txt");
            if let Err(err) = std::fs::write(&side, color) {
                warn!(path = %side.display(), "capture-overlay 写色值失败: {err}");
            }
        }
        if options.copy {
            if let Err(err) = write_text_to_clipboard(color) {
                error!("capture-overlay 写剪贴板失败: {err}");
            }
        }
        info!(%color, "capture-overlay 只取了颜色");
        return EXIT_COLOR_ONLY;
    }

    let Some(rect) = outcome_rect(&outcome) else {
        warn!("capture-overlay 收到了不支持一次性模式的结果: {outcome:?}");
        return EXIT_FAILED;
    };
    let Some(mut cropped) = crop(snapshot, rect) else {
        error!(?rect, "capture-overlay 裁剪选区失败");
        return EXIT_FAILED;
    };
    // 蒙层里的圆角预览是按 `capture_corner_radius` 画的，产物必须同样裁一次，
    // 否则一次性模式（.node / 脚本 / 外部集成）拿到的永远是不带圆角的原始裁剪。
    rustpin_core::apply_corner_radius_mask(&mut cropped, corner_level.min(100) * 2);
    timing.mark("crop_done");

    // 同一份 PNG 字节同时用于落盘与写剪贴板：整张图只编码一次。
    let mut png_bytes: Option<Vec<u8>> = None;
    if let Some(path) = options.output.clone() {
        match write_png(&path, &cropped) {
            Ok(bytes) => {
                info!(
                    path = %path.display(),
                    bytes = bytes.len(),
                    width = cropped.width(),
                    height = cropped.height(),
                    "capture-overlay 已写出 PNG"
                );
                png_bytes = Some(bytes);
            }
            Err(err) => {
                error!(path = %path.display(), "capture-overlay 写 PNG 失败: {err}");
                return EXIT_FAILED;
            }
        }
    }
    timing.mark("png_written");
    if options.copy {
        let clipboard_res = match png_bytes.as_deref() {
            Some(bytes) => write_image_to_clipboard_encoded(&cropped, bytes),
            None => write_image_to_clipboard(&cropped),
        };
        if let Err(err) = clipboard_res {
            error!("capture-overlay 写剪贴板失败: {err}");
        }
    }
    timing.mark("clipboard_done");
    EXIT_OK
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(argv: &[&str]) -> Option<CaptureOnceOptions> {
        parse_args(argv.iter().map(|s| s.to_string()))
    }

    #[test]
    fn ignores_non_capture_overlay_invocation() {
        assert!(parse(&["rustpin.exe", "--auto-start"]).is_none());
    }

    #[test]
    fn resolves_hide_tools_alias_and_ignores_unknown() {
        let options = parse(&[
            "rustpin.exe",
            "--capture-overlay",
            "--output",
            "C:\\temp\\shot.png",
            "--hide-tools",
            "ocr,pin",
            "--hide-tools",
            "not-a-tool",
        ])
        .expect("should detect capture-overlay mode");

        assert!(options.snap_windows);
        let hidden = merged_hidden_tools(&[], &options.hide_tools);
        assert!(hidden.iter().any(|k| k == "copy_text"));
        assert!(hidden.iter().any(|k| k == "pin"));
        assert!(!hidden.iter().any(|k| k == "not-a-tool"));
    }

    #[test]
    fn no_guide_overrides_user_config() {
        let follow = parse(&["rustpin.exe", "--capture-overlay", "--output", "shot.png"])
            .expect("should detect capture-overlay mode");
        assert_eq!(
            follow.show_shortcut_guide, None,
            "不传 --no-guide 应跟随配置"
        );

        let forced_off = parse(&[
            "rustpin.exe",
            "--capture-overlay",
            "--output",
            "shot.png",
            "--no-guide",
        ])
        .expect("should detect capture-overlay mode");
        assert_eq!(forced_off.show_shortcut_guide, Some(false));
    }

    #[test]
    fn allow_keys_whitelists_only_listed_semantics() {
        let default = parse(&["rustpin.exe", "--capture-overlay", "--output", "shot.png"])
            .expect("should detect capture-overlay mode");
        assert!(
            default.key_allow.unwrap_or_default().is_all(),
            "不传 --allow-keys 不应限制任何快捷键"
        );

        let options = parse(&[
            "rustpin.exe",
            "--capture-overlay",
            "--output",
            "shot.png",
            "--allow-keys",
            "esc,copy",
            "--allow-keys",
            "unknown-key",
        ])
        .expect("should detect capture-overlay mode");
        let allow = options.key_allow.expect("--allow-keys 应写入白名单");
        assert!(allow.allows(config::ShortcutKey::Esc));
        assert!(allow.allows(config::ShortcutKey::Copy));
        assert!(!allow.allows(config::ShortcutKey::Undo));
        assert!(!allow.allows(config::ShortcutKey::Tools));

        // 语义键名归一：`enter` / `confirm` 与 `copy` 同义，`select_all` 写成下划线也认。
        let normalized = parse(&[
            "rustpin.exe",
            "--capture-overlay",
            "--output",
            "shot.png",
            "--allow-keys",
            "enter,select_all",
        ])
        .expect("should detect capture-overlay mode");
        let allow = normalized.key_allow.unwrap_or_default();
        assert!(allow.allows(config::ShortcutKey::Copy));
        assert!(allow.allows(config::ShortcutKey::SelectAll));

        // `all` 或空白取值退回「不限制」，避免蒙层被锁死。
        let all = parse(&[
            "rustpin.exe",
            "--capture-overlay",
            "--output",
            "shot.png",
            "--allow-keys",
            "all",
        ])
        .expect("should detect capture-overlay mode");
        assert!(all.key_allow.unwrap_or_default().is_all());
        let blank = parse(&[
            "rustpin.exe",
            "--capture-overlay",
            "--output",
            "shot.png",
            "--allow-keys",
            "  ",
        ])
        .expect("should detect capture-overlay mode");
        assert!(blank.key_allow.unwrap_or_default().is_all());
    }

    #[test]
    fn no_refresh_hides_the_refresh_badge() {
        let shown = parse(&["rustpin.exe", "--capture-overlay", "--output", "shot.png"])
            .expect("should detect capture-overlay mode");
        assert!(shown.show_refresh_badge, "默认应显示实时刷新按钮");

        let hidden = parse(&[
            "rustpin.exe",
            "--capture-overlay",
            "--output",
            "shot.png",
            "--no-refresh",
        ])
        .expect("should detect capture-overlay mode");
        assert!(!hidden.show_refresh_badge, "--no-refresh 应隐藏按钮");
    }

    #[test]
    fn keeps_at_least_one_visible_button() {
        let all: Vec<String> = config::default_toolbar_order();
        let hidden = merged_hidden_tools(&[], &all);
        let visible = config::default_toolbar_order()
            .into_iter()
            .filter(|k| !hidden.iter().any(|h| h == k))
            .count();
        assert!(visible >= 1, "工具栏至少保留 1 个按钮");
    }
}
