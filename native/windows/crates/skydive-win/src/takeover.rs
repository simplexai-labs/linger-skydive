//! Cross-platform, unit-testable human takeover, double-Escape killswitch, and
//! SharedPointer cursor-return state machines (macOS `InputAndSafetyMonitor` +
//! `SharedPointer` parity).
use std::time::{Duration, Instant};

/// Verify every virtual key, including all mouse buttons. This routine can
/// only read input state. The release path owns its own per-process ledger.
pub fn inputs_neutral(
    mut desktop: impl FnMut() -> Option<(usize, u32)>,
    down: impl FnMut(u16) -> bool,
) -> bool {
    let Some(before) = desktop() else {
        return false;
    };
    !(1..=0xfe).any(down) && desktop() == Some(before)
}

/// Small cursor jitter / DPI rounding / Remote-Desktop sub-pixel sync radius
/// ignored unconditionally around the last synthetic or anchored point.
pub const POINTER_TOLERANCE_PX: f64 = 12.0;

/// Immediate human-shake threshold (`> 28px` triggers takeover on a single move).
pub const POINTER_IMMEDIATE_PX: f64 = 28.0;

/// Two medium moves (`12px < dist <= 28px`) within `250ms` confirm human motion
/// while filtering out isolated 1-frame remote-desktop cursor sync blips.
pub const POINTER_MOVE_WINDOW: Duration = Duration::from_millis(250);
pub const POINTER_MIN_EVENTS: usize = 2;

/// Time window within which two distinct `Esc` presses trigger `escape_killswitch`.
pub use skydive_proto::DOUBLE_ESCAPE_WINDOW;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EscapeOutcome {
    Ignored,
    SingleEscape,
    DoubleEscapeKillswitch,
}

#[derive(Debug)]
pub struct EscKillswitchDetector {
    window: Duration,
    esc_down: bool,
    last_escape_at: Option<Instant>,
}

impl Default for EscKillswitchDetector {
    fn default() -> Self {
        Self::new(DOUBLE_ESCAPE_WINDOW)
    }
}

impl EscKillswitchDetector {
    pub fn new(window: Duration) -> Self {
        Self {
            window,
            esc_down: false,
            last_escape_at: None,
        }
    }

    pub fn reset(&mut self) {
        self.esc_down = false;
        self.last_escape_at = None;
    }

    /// Processes a physical `VK_ESCAPE` raw keyboard event.
    /// Auto-repeat key-downs while `esc_down == true` and key-ups (`is_break == true`)
    /// never count as a second press.
    pub fn on_escape_key(&mut self, is_break: bool, now: Instant) -> EscapeOutcome {
        if is_break {
            self.esc_down = false;
            return EscapeOutcome::Ignored;
        }
        if self.esc_down {
            return EscapeOutcome::Ignored;
        }
        self.esc_down = true;
        if let Some(prev) = self.last_escape_at {
            if now >= prev && now.saturating_duration_since(prev) <= self.window {
                self.last_escape_at = None;
                return EscapeOutcome::DoubleEscapeKillswitch;
            }
        }
        self.last_escape_at = Some(now);
        EscapeOutcome::SingleEscape
    }
}

#[derive(Debug, Default)]
pub struct PointerMoveFilter {
    anchor: Option<(i32, i32)>,
    recent_moves: Vec<Instant>,
}

impl PointerMoveFilter {
    pub fn reset(&mut self, anchor: Option<(i32, i32)>) {
        self.anchor = anchor;
        self.recent_moves.clear();
    }

    pub fn anchor(&self) -> Option<(i32, i32)> {
        self.anchor
    }

    /// Updates the synthetic cursor anchor without clearing accumulated human
    /// nudge timestamps (so nudges during a continuous AI drag still trip takeover).
    pub fn note_synthetic(&mut self, pt: (i32, i32)) {
        self.anchor = Some(pt);
    }

    /// Returns `true` if a non-synthetic mouse move at `pt` constitutes human takeover.
    pub fn evaluate_move(&mut self, pt: (i32, i32), is_drag: bool, now: Instant) -> bool {
        let Some(anchor) = self.anchor else {
            self.anchor = Some(pt);
            return false;
        };
        let dx = (pt.0 - anchor.0) as f64;
        let dy = (pt.1 - anchor.1) as f64;
        let dist = dx.hypot(dy);
        if dist <= POINTER_TOLERANCE_PX {
            return false;
        }
        if !is_drag && dist <= POINTER_IMMEDIATE_PX {
            self.recent_moves
                .retain(|&t| now.saturating_duration_since(t) <= POINTER_MOVE_WINDOW);
            self.recent_moves.push(now);
            if self.recent_moves.len() < POINTER_MIN_EVENTS {
                return false;
            }
        }
        self.recent_moves.clear();
        self.anchor = Some(pt);
        true
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MouseHookAction {
    /// Button releases (`WM_*BUTTONUP`) and unknown messages never trigger takeover.
    Ignore,
    /// `WM_MOUSEMOVE` — evaluate through `PointerMoveFilter`.
    PointerMove,
    /// Button down (`WM_*BUTTONDOWN`) or scroll wheel (`WM_MOUSE*WHEEL`).
    PhysicalClick,
}

pub fn classify_mouse_message(msg: u32) -> MouseHookAction {
    match msg {
        0x0200 => MouseHookAction::PointerMove, // WM_MOUSEMOVE
        0x0201 // WM_LBUTTONDOWN
        | 0x0204 // WM_RBUTTONDOWN
        | 0x0207 // WM_MBUTTONDOWN
        | 0x020B // WM_XBUTTONDOWN
        | 0x020A // WM_MOUSEWHEEL
        | 0x020E // WM_MOUSEHWHEEL
        => MouseHookAction::PhysicalClick,
        // Explicitly ignore WM_LBUTTONUP (0x0202), WM_RBUTTONUP (0x0205),
        // WM_MBUTTONUP (0x0208), WM_XBUTTONUP (0x020C), double-click notifications, etc.
        _ => MouseHookAction::Ignore,
    }
}

/// Tracks the user's pre-drive cursor position so it can be silently restored
/// when a Drive turn finishes without human takeover (`SharedPointer.ReturnPosition` parity).
#[derive(Debug, Default)]
pub struct ReturnPosition {
    origin: Option<(i32, i32)>,
    delivered: Option<(i32, i32)>,
}

impl ReturnPosition {
    pub fn begin_if_unset(&mut self, origin: Option<(i32, i32)>) -> bool {
        if self.origin.is_none() && origin.is_some() {
            self.origin = origin;
            self.delivered = None;
            true
        } else {
            false
        }
    }

    pub fn sent(&mut self, delivered: (i32, i32)) {
        if self.origin.is_some() {
            self.delivered = Some(delivered);
        }
    }

    pub fn cancel(&mut self) {
        self.origin = None;
        self.delivered = None;
    }

    pub fn take(&mut self, current: Option<(i32, i32)>) -> Option<(i32, i32)> {
        let origin = self.origin;
        let delivered = self.delivered;
        self.cancel();
        let (start, last, actual) = (origin?, delivered?, current?);
        let err_from_last = ((actual.0 - last.0) as f64).hypot((actual.1 - last.1) as f64);
        let dist_from_start = ((actual.0 - start.0) as f64).hypot((actual.1 - start.1) as f64);
        if err_from_last <= 2.0 && dist_from_start > 2.0 {
            Some(start)
        } else {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn button_releases_never_classify_as_click_takeover() {
        for up_msg in [0x0202, 0x0205, 0x0208, 0x020C] {
            assert_eq!(classify_mouse_message(up_msg), MouseHookAction::Ignore);
        }
        for down_msg in [0x0201, 0x0204, 0x0207, 0x020B, 0x020A, 0x020E] {
            assert_eq!(classify_mouse_message(down_msg), MouseHookAction::PhysicalClick);
        }
        assert_eq!(classify_mouse_message(0x0200), MouseHookAction::PointerMove);
    }

    #[test]
    fn pointer_filter_ignores_micro_jitter_and_single_rdp_blip_but_catches_real_takeover() {
        let t0 = Instant::now();
        let mut filter = PointerMoveFilter::default();
        filter.reset(Some((500, 500)));

        // <= 12px micro-tremor is ignored even across repeated events
        assert!(!filter.evaluate_move((508, 506), false, t0)); // hypot(8,6) = 10 <= 12
        assert!(!filter.evaluate_move((512, 500), false, t0 + Duration::from_millis(20)));

        // Single 20px RDP cursor-sync blip is absorbed on 1st sample
        assert!(!filter.evaluate_move((520, 500), false, t0 + Duration::from_millis(40)));
        // After > 250ms window expires, another isolated 20px blip is also absorbed
        assert!(!filter.evaluate_move((520, 500), false, t0 + Duration::from_millis(320)));

        // Two consecutive >12px moves within 250ms confirm deliberate human motion
        assert!(filter.evaluate_move((522, 505), false, t0 + Duration::from_millis(400)));

        // > 28px shake triggers immediate takeover on a single sample
        filter.reset(Some((100, 100)));
        assert!(filter.evaluate_move((135, 100), false, t0 + Duration::from_millis(450)));

        // Physical drag > 12px triggers immediate takeover on a single sample
        filter.reset(Some((100, 100)));
        assert!(filter.evaluate_move((118, 100), true, t0 + Duration::from_millis(500)));
    }

    #[test]
    fn inputs_neutral_fails_closed_on_inaccessible_or_changed_desktop_or_any_held_key() {
        let ready = || Some((22, 41));
        assert!(inputs_neutral(ready, |_| false));
        for held in [1, 2, 4, 5, 6, 0x10, 0x41, 0x5b, 0xa0, 0xfe] {
            assert!(
                !inputs_neutral(ready, |vk| vk == held),
                "held virtual key {held}"
            );
        }
        assert!(!inputs_neutral(|| None, |_| panic!("inaccessible")));
        let mut samples = [Some((22, 41)), Some((23, 41))].into_iter();
        assert!(!inputs_neutral(|| samples.next().flatten(), |_| false));
    }

    #[test]
    fn default_double_escape_window_matches_runtime_and_rejects_a_later_tap() {
        for (elapsed, expected) in [
            (450, EscapeOutcome::DoubleEscapeKillswitch),
            (451, EscapeOutcome::SingleEscape),
        ] {
            let mut detector = EscKillswitchDetector::default();
            let now = Instant::now();
            assert_eq!(
                detector.on_escape_key(false, now),
                EscapeOutcome::SingleEscape
            );
            detector.on_escape_key(true, now + Duration::from_millis(10));
            assert_eq!(
                detector.on_escape_key(false, now + Duration::from_millis(elapsed)),
                expected
            );
        }
    }

    #[test]
    fn double_escape_distinguishes_single_esc_autorepeat_and_double_tap() {
        let t0 = Instant::now();
        let mut det = EscKillswitchDetector::new(Duration::from_millis(800));

        // 1st press -> SingleEscape; auto-repeat while held -> Ignored; key-up -> Ignored
        assert_eq!(det.on_escape_key(false, t0), EscapeOutcome::SingleEscape);
        assert_eq!(
            det.on_escape_key(false, t0 + Duration::from_millis(40)),
            EscapeOutcome::Ignored
        );
        assert_eq!(
            det.on_escape_key(true, t0 + Duration::from_millis(90)),
            EscapeOutcome::Ignored
        );

        // 2nd press after window expired -> SingleEscape again
        let t_late = t0 + Duration::from_millis(950);
        assert_eq!(det.on_escape_key(false, t_late), EscapeOutcome::SingleEscape);
        assert_eq!(
            det.on_escape_key(true, t_late + Duration::from_millis(50)),
            EscapeOutcome::Ignored
        );

        // Rapid 2nd press within window -> DoubleEscapeKillswitch!
        assert_eq!(
            det.on_escape_key(false, t_late + Duration::from_millis(180)),
            EscapeOutcome::DoubleEscapeKillswitch
        );
    }

    #[test]
    fn return_position_restores_only_when_uninterrupted_and_on_delivered_target() {
        let mut ret = ReturnPosition::default();
        ret.begin_if_unset(Some((900, 700)));
        // Subsequent batch in same turn must not overwrite original user cursor
        ret.begin_if_unset(Some((200, 150)));
        ret.sent((200, 150));
        ret.sent((340, 260));

        // Cursor still at AI's last delivered point -> restores (900, 700)
        assert_eq!(ret.take(Some((341, 260))), Some((900, 700)));
        // Consumed once
        assert_eq!(ret.take(Some((341, 260))), None);

        // Cancelled on user takeover -> never restores
        ret.begin_if_unset(Some((900, 700)));
        ret.sent((340, 260));
        ret.cancel();
        assert_eq!(ret.take(Some((340, 260))), None);
    }
}
