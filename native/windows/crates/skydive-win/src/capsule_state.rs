//! Cross-platform, unit-testable layout, hit-testing, and state machine for the
//! Windows native floating capsule (`CapsuleUi`), separated cleanly from Win32 GDI/HWND FFI.
use serde_json::{json, Value};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct RectI32 {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl RectI32 {
    pub const fn new(left: i32, top: i32, right: i32, bottom: i32) -> Self {
        Self {
            left,
            top,
            right,
            bottom,
        }
    }

    pub const fn width(&self) -> i32 {
        self.right - self.left
    }

    pub const fn height(&self) -> i32 {
        self.bottom - self.top
    }

    pub const fn contains(&self, x: i32, y: i32) -> bool {
        x >= self.left && x < self.right && y >= self.top && y < self.bottom
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HitZone {
    None,
    DragArea,
    ModeBtn,
    CloseBtn,
    MicBtn,
    ActionBtn,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UiLayout {
    pub width: i32,
    pub height: i32,
    pub mode_rect: RectI32,
    pub close_rect: RectI32,
    pub input_outer: RectI32,
    pub edit_rect: RectI32,
    pub mic_rect: RectI32,
    pub action_rect: RectI32,
    pub status_rect: RectI32,
    pub dot_center: (i32, i32, i32),
}

impl UiLayout {
    pub fn compute(dpi: u32) -> Self {
        let dpi = dpi.max(96);
        let s = |v: i32| (v * dpi as i32 + 48) / 96;
        let width = s(560);
        let height = s(88);
        let pad = s(12);
        let top_h = s(24);

        let close_w = s(24);
        let close_rect = RectI32::new(width - pad - close_w, s(8), width - pad, s(8) + top_h);
        let mode_w = s(68);
        let mode_rect = RectI32::new(
            close_rect.left - s(8) - mode_w,
            s(8),
            close_rect.left - s(8),
            s(8) + top_h,
        );
        let dot_r = s(4);
        let dot_cx = pad + dot_r + s(2);
        let dot_cy = s(8) + top_h / 2;
        let status_rect = RectI32::new(
            dot_cx + dot_r + s(8),
            s(8),
            mode_rect.left - s(8),
            s(8) + top_h,
        );

        let row2_top = s(38);
        let row2_bottom = height - s(10);
        let action_w = s(68);
        let action_rect = RectI32::new(width - pad - action_w, row2_top, width - pad, row2_bottom);
        let mic_w = s(66);
        let mic_rect = RectI32::new(
            action_rect.left - s(8) - mic_w,
            row2_top,
            action_rect.left - s(8),
            row2_bottom,
        );
        let input_outer = RectI32::new(pad, row2_top, mic_rect.left - s(8), row2_bottom);
        let edit_vpad = s(9);
        let edit_hpad = s(10);
        let edit_rect = RectI32::new(
            input_outer.left + edit_hpad,
            input_outer.top + edit_vpad,
            input_outer.right - edit_hpad,
            input_outer.bottom - s(7),
        );

        Self {
            width,
            height,
            mode_rect,
            close_rect,
            input_outer,
            edit_rect,
            mic_rect,
            action_rect,
            status_rect,
            dot_center: (dot_cx, dot_cy, dot_r),
        }
    }

    pub fn hit_test(&self, x: i32, y: i32) -> HitZone {
        if self.action_rect.contains(x, y) {
            HitZone::ActionBtn
        } else if self.mic_rect.contains(x, y) {
            HitZone::MicBtn
        } else if self.mode_rect.contains(x, y) {
            HitZone::ModeBtn
        } else if self.close_rect.contains(x, y) {
            HitZone::CloseBtn
        } else if self.input_outer.contains(x, y) {
            HitZone::None
        } else {
            HitZone::DragArea
        }
    }
}

#[derive(Debug, Default, PartialEq)]
pub struct CapsuleOps {
    /// Some(true) also stops a submitted turn before the host sends its label.
    pub escape: Option<bool>,
    pub clear_edit: bool,
    pub show: Option<bool>,
    pub focus_edit: bool,
    pub invalidate: bool,
    pub clear_drag: bool,
    pub out_events: Vec<(&'static str, Value)>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PaintModel {
    pub mic_listening: bool,
    pub working: bool,
    pub is_guide: bool,
    pub state: String,
    pub display_status: String,
    pub muted_status: bool,
}

#[derive(Debug)]
pub struct CapsuleModel {
    pub visible: bool,
    pub mode: String,
    pub state: String,
    pub status_text: String,
    pub shortcut_hint: String,
    pub mic_listening: bool,
    pub working: bool,
    pub ime_composing: bool,
}

impl Default for CapsuleModel {
    fn default() -> Self {
        Self {
            visible: false,
            mode: "drive".to_owned(),
            state: "idle".to_owned(),
            status_text: String::new(),
            shortcut_hint: "Linger Skydive · Ctrl+Shift+Space".to_owned(),
            mic_listening: false,
            working: false,
            ime_composing: false,
        }
    }
}

impl CapsuleModel {
    pub fn submit_text(&mut self, text: String) -> CapsuleOps {
        let trimmed = text.trim().to_owned();
        if trimmed.is_empty() {
            return CapsuleOps::default();
        }
        self.working = true;
        self.state = "thinking".to_owned();
        self.status_text = format!("Thinking: {trimmed}");
        CapsuleOps {
            clear_edit: true,
            invalidate: true,
            out_events: vec![(
                "input.text",
                json!({
                    "text": trimmed,
                    "source": "typed",
                    "mode": self.mode,
                }),
            )],
            ..Default::default()
        }
    }

    pub fn stop_or_submit(&mut self, typed_text: String) -> CapsuleOps {
        if self.working {
            self.working = false;
            self.state = "idle".to_owned();
            self.status_text = "Stopped".to_owned();
            CapsuleOps {
                invalidate: true,
                out_events: vec![("ui.action", json!({"action": "stop"}))],
                ..Default::default()
            }
        } else {
            self.submit_text(typed_text)
        }
    }

    pub fn hide(&mut self) -> CapsuleOps {
        if self.visible {
            self.visible = false;
            CapsuleOps {
                show: Some(false),
                clear_drag: true,
                out_events: vec![("capsule.hidden", json!({}))],
                ..Default::default()
            }
        } else {
            CapsuleOps::default()
        }
    }

    pub fn escape(&mut self) -> CapsuleOps {
        if self.ime_composing || !self.visible {
            return CapsuleOps::default();
        }
        let mut ops = self.hide();
        ops.escape = Some(std::mem::take(&mut self.working));
        self.state = "idle".to_owned();
        self.status_text.clear();
        ops
    }

    pub fn apply_event(&mut self, kind: &str, d: &Value) -> CapsuleOps {
        match kind {
            "session.created" | "settings.response" => {
                if let Some(m) = d["mode"].as_str() {
                    self.mode = m.to_owned();
                }
                if let Some(sc) = d["launcher_shortcut"].as_str() {
                    self.shortcut_hint = format!("Linger Skydive · {sc}");
                }
                CapsuleOps {
                    invalidate: true,
                    ..Default::default()
                }
            }
            "mic.state" => {
                self.mic_listening = d["state"].as_str() == Some("listening");
                CapsuleOps {
                    invalidate: true,
                    ..Default::default()
                }
            }
            "user.caption" => {
                if let Some(text) = d["text"].as_str().filter(|s| !s.trim().is_empty()) {
                    self.status_text = format!("🎙 {text}");
                    CapsuleOps {
                        invalidate: true,
                        ..Default::default()
                    }
                } else {
                    CapsuleOps::default()
                }
            }
            "say" => {
                if let Some(text) = d["text"].as_str().filter(|s| !s.trim().is_empty()) {
                    self.status_text = text.to_owned();
                    CapsuleOps {
                        invalidate: true,
                        ..Default::default()
                    }
                } else {
                    CapsuleOps::default()
                }
            }
            "computer.label.updated" => {
                let new_state = d["state"].as_str().unwrap_or("idle").to_owned();
                self.working = matches!(new_state.as_str(), "thinking" | "working");
                self.state = new_state;
                if let Some(lbl) = d["label"].as_str() {
                    self.status_text = lbl.to_owned();
                }
                CapsuleOps {
                    invalidate: true,
                    ..Default::default()
                }
            }
            "ui.visibility" | "capsule.visibility" => {
                let want_vis = d["visible"].as_bool().unwrap_or(true);
                let want_focus = d["focus_composer"].as_bool().unwrap_or(true)
                    && d["open_composer"].as_bool().unwrap_or(true);
                self.visible = want_vis;
                if want_vis {
                    CapsuleOps {
                        show: Some(true),
                        focus_edit: want_focus,
                        invalidate: true,
                        ..Default::default()
                    }
                } else {
                    CapsuleOps {
                        show: Some(false),
                        clear_drag: true,
                        ..Default::default()
                    }
                }
            }
            _ => CapsuleOps::default(),
        }
    }

    pub fn paint_model(&self) -> PaintModel {
        let display_status = if !self.status_text.is_empty() {
            self.status_text.clone()
        } else if self.mic_listening {
            "Listening (24 kHz Live Mic) · Speak or type below".to_owned()
        } else {
            self.shortcut_hint.clone()
        };
        PaintModel {
            mic_listening: self.mic_listening,
            working: self.working,
            is_guide: self.mode == "guide",
            state: self.state.clone(),
            display_status,
            muted_status: self.status_text.is_empty() && !self.mic_listening,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_scales_cleanly_at_100_150_and_200_percent_dpi_with_non_overlapping_controls() {
        for (dpi, exp_w, exp_h) in [(96, 560, 88), (144, 840, 132), (192, 1120, 176)] {
            let l = UiLayout::compute(dpi);
            assert_eq!((l.width, l.height), (exp_w, exp_h));
            assert!(l.input_outer.right < l.mic_rect.left);
            assert!(l.mic_rect.right < l.action_rect.left);
            assert!(l.status_rect.right < l.mode_rect.left);
            assert!(l.mode_rect.right < l.close_rect.left);
            assert_eq!(
                l.hit_test(
                    (l.action_rect.left + l.action_rect.right) / 2,
                    (l.action_rect.top + l.action_rect.bottom) / 2
                ),
                HitZone::ActionBtn
            );
            assert_eq!(
                l.hit_test(
                    (l.mic_rect.left + l.mic_rect.right) / 2,
                    (l.mic_rect.top + l.mic_rect.bottom) / 2
                ),
                HitZone::MicBtn
            );
            assert_eq!(
                l.hit_test(
                    (l.mode_rect.left + l.mode_rect.right) / 2,
                    (l.mode_rect.top + l.mode_rect.bottom) / 2
                ),
                HitZone::ModeBtn
            );
            assert_eq!(
                l.hit_test(
                    (l.close_rect.left + l.close_rect.right) / 2,
                    (l.close_rect.top + l.close_rect.bottom) / 2
                ),
                HitZone::CloseBtn
            );
            assert_eq!(
                l.hit_test(
                    (l.input_outer.left + l.input_outer.right) / 2,
                    (l.input_outer.top + l.input_outer.bottom) / 2
                ),
                HitZone::None
            );
            assert_eq!(l.hit_test(4, 4), HitZone::DragArea);
        }
    }

    #[test]
    fn visibility_honors_focus_composer_false_and_hide_clears_drag() {
        let mut m = CapsuleModel::default();
        let show_no_focus = m.apply_event(
            "ui.visibility",
            &json!({"visible": true, "open_composer": true, "focus_composer": false}),
        );
        assert_eq!(show_no_focus.show, Some(true));
        assert!(!show_no_focus.focus_edit);
        assert!(m.visible);

        let hide_ops = m.apply_event("ui.visibility", &json!({"visible": false}));
        assert_eq!(hide_ops.show, Some(false));
        assert!(hide_ops.clear_drag);
        assert!(!m.visible);
    }

    #[test]
    fn capsule_escape_after_submit_interrupts_even_before_a_host_label_only_once() {
        let mut model = CapsuleModel {
            visible: true,
            ..Default::default()
        };
        model.submit_text("open".to_owned());
        let escape = model.escape();
        assert_eq!(escape.escape, Some(true));
        assert_eq!(escape.show, Some(false));
        assert!(!model.working);
        assert_eq!(model.escape().escape, None);
        model.visible = true;
        model.ime_composing = true;
        assert_eq!(model.escape(), CapsuleOps::default());
        assert!(model.visible);
        model.ime_composing = false;
        assert_eq!(model.escape().escape, Some(false));
        model.visible = true;
        assert_eq!(model.hide().escape, None);
    }

    #[test]
    fn submit_and_stop_transitions_emit_expected_events() {
        let mut m = CapsuleModel::default();
        let ops = m.stop_or_submit("打开计算器".into());
        assert!(m.working);
        assert!(ops.clear_edit);
        assert_eq!(ops.out_events.len(), 1);
        assert_eq!(ops.out_events[0].0, "input.text");
        assert_eq!(ops.out_events[0].1["text"], "打开计算器");

        let stop_ops = m.stop_or_submit(String::new());
        assert!(!m.working);
        assert_eq!(stop_ops.out_events[0].0, "ui.action");
        assert_eq!(stop_ops.out_events[0].1["action"], "stop");
    }
}
