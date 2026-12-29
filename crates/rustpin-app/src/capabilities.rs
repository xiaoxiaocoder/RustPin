//! 平台能力表：声明当前目标平台支持哪些截图衍生能力。
//!
//! macOS 这一轮只做「框选截图 + 标注 + 复制 / 保存 / 取色」，贴图、文字识别（OCR）、
//! 翻译、长截图、录屏整块按能力表摘掉：工具栏不渲染对应按钮，框选确认不产出对应结果，
//! 托盘菜单与快捷键入口直接拒绝并写一条日志，不再进入平台实现。
//!
//! 判定集中在这里，避免每个调用点各自写 `cfg`——Windows 侧行为完全不变。

use crate::session::CaptureOutcome;

/// 贴图（含贴图管理、贴图转译）。
pub const PIN: bool = !cfg!(target_os = "macos");
/// 文字识别（取字 / 取二维码文本）。
pub const TEXT_RECOGNITION: bool = !cfg!(target_os = "macos");
/// 翻译（依赖 OCR，OCR 关掉后无法工作）。
pub const TRANSLATE: bool = TEXT_RECOGNITION && !cfg!(target_os = "macos");
/// 长截图（滚动拼接）。
pub const LONG_SCREENSHOT: bool = !cfg!(target_os = "macos");
/// 录屏（含录屏控制条与录屏标注层）。
pub const RECORD_SCREEN: bool = !cfg!(target_os = "macos");

/// macOS 上缺的按钮键（键名同 [`crate::config::TOOLBAR_SLOTS`]）。
const MACOS_UNSUPPORTED_TOOLBAR_KEYS: &[&str] = &[
    "pin",
    "copy_text",
    "translate",
    "long_screenshot",
    "record_screen",
];

/// 当前平台不支持、需要从截图工具栏里强制隐藏的键。
///
/// 与用户自己的「工具栏自定义」无关，属于平台能力，运行时隐藏、不写回配置。
pub const UNSUPPORTED_TOOLBAR_KEYS: &[&str] = if cfg!(target_os = "macos") {
    MACOS_UNSUPPORTED_TOOLBAR_KEYS
} else {
    &[]
};

/// 该键是否属于当前平台不支持的按钮。
pub fn is_unsupported_toolbar_key(key: &str) -> bool {
    UNSUPPORTED_TOOLBAR_KEYS.contains(&key)
}

/// 用户可见的「不支持」文案，带上能力名方便排查。
pub fn unsupported_message(feature: &str) -> String {
    format!("当前平台暂不支持{feature}")
}

/// 判断一次框选产出的结果是否被当前平台支持；不支持时返回功能名，供调用方记日志。
pub fn unsupported_outcome(outcome: &CaptureOutcome) -> Option<&'static str> {
    match outcome {
        CaptureOutcome::PinImage(_) | CaptureOutcome::PinTranslatedImage(_) if !PIN => Some("贴图"),
        CaptureOutcome::CopyText(_) if !TEXT_RECOGNITION => Some("文字识别"),
        CaptureOutcome::TranslateImage(_) if !TRANSLATE => Some("翻译"),
        CaptureOutcome::LongScreenshot(_) if !LONG_SCREENSHOT => Some("长截图"),
        CaptureOutcome::RecordScreen(_) if !RECORD_SCREEN => Some("录屏"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustpin_core::PhysicalRect;

    #[test]
    fn windows_keeps_every_feature() {
        if cfg!(target_os = "macos") {
            return;
        }
        assert!(UNSUPPORTED_TOOLBAR_KEYS.is_empty());
        let rect = PhysicalRect::new(0, 0, 10, 10);
        assert!(unsupported_outcome(&CaptureOutcome::PinImage(rect)).is_none());
        assert!(unsupported_outcome(&CaptureOutcome::LongScreenshot(rect)).is_none());
    }

    #[test]
    fn unsupported_keys_are_real_toolbar_keys() {
        for key in UNSUPPORTED_TOOLBAR_KEYS {
            let key = *key;
            assert!(
                crate::config::toolbar_slot_meta_for(crate::config::ToolbarKind::Screenshot, key)
                    .is_some(),
                "能力表里的键必须是真实工具栏键: {key}"
            );
        }
    }
}
