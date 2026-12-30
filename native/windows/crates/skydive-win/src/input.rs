use crate::{
    hooks::{Hooks, TAG},
    startup::{interactive, Target},
    uia::Automation,
};
use serde_json::Value;
use skydive_proto::{Cancel, Frame, Result};
use std::{
    mem::size_of,
    sync::{
        atomic::{AtomicBool, AtomicU8, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use windows::Win32::{
    Foundation::POINT,
    UI::{Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
};

pub fn key(name: &str) -> Result<VIRTUAL_KEY> {
    Ok(match name.to_ascii_lowercase().as_str() {
        "cmd" | "command" | "super" | "meta" | "control" | "ctrl" => VK_CONTROL,
        "win" | "lwin" => VK_LWIN,
        "rwin" => VK_RWIN,
        "shift" => VK_SHIFT,
        "option" | "alt" => VK_MENU,
        "esc" | "escape" => VK_ESCAPE,
        "return" | "enter" => VK_RETURN,
        "tab" => VK_TAB,
        "space" => VK_SPACE,
        "backspace" => VK_BACK,
        "del" | "delete" => VK_DELETE,
        "insert" => VK_INSERT,
        "home" => VK_HOME,
        "end" => VK_END,
        "pageup" | "pgup" => VK_PRIOR,
        "pagedown" | "pgdn" => VK_NEXT,
        "left" | "arrowleft" => VK_LEFT,
        "right" | "arrowright" => VK_RIGHT,
        "up" | "arrowup" => VK_UP,
        "down" | "arrowdown" => VK_DOWN,
        "minus" | "-" => VK_OEM_MINUS,
        "equals" | "=" | "plus" => VK_OEM_PLUS,
        "," | "comma" => VK_OEM_COMMA,
        "." | "period" => VK_OEM_PERIOD,
        "/" | "slash" => VK_OEM_2,
        ";" | "semicolon" => VK_OEM_1,
        "[" => VK_OEM_4,
        "]" => VK_OEM_6,
        "\\" => VK_OEM_5,
        "'" => VK_OEM_7,
        "`" => VK_OEM_3,
        s if s.len() == 1 && s.as_bytes()[0].is_ascii_alphanumeric() => {
            VIRTUAL_KEY(s.as_bytes()[0].to_ascii_uppercase() as u16)
        }
        s if s.starts_with('f') => {
            let n = s[1..].parse::<u16>().map_err(|_| "invalid_key")?;
            if !(1..=24).contains(&n) {
                return Err("invalid_key");
            }
            VIRTUAL_KEY(VK_F1.0 + n - 1)
        }
        _ => return Err("invalid_key"),
    })
}

// A restricted session may operate controls, but may not launch another
// application, switch desktops or use the shared clipboard through hotkeys.
pub fn allowed_in_window(item: &Value) -> bool {
    match item["verb"].as_str() {
        Some("open" | "hold" | "steer") => false,
        Some("window") => item["args"]
            .as_array()
            .and_then(|args| crate::window_geometry::parse_window_command(args).ok())
            .is_some_and(|parsed| parsed.app_name.is_none()),
        Some("press") if item["element"].is_null() => {
            let Some(chord) = item["args"][0].as_str() else {
                return false;
            };
            let Ok(keys) = chord.split('+').map(key).collect::<Result<Vec<_>>>() else {
                return false;
            };
            match keys.as_slice() {
                [k] => !matches!(
                    *k,
                    VK_MENU | VK_CONTROL | VK_SHIFT | VK_INSERT | VK_LWIN | VK_RWIN
                ),
                [VK_SHIFT, VK_TAB] | [VK_CONTROL, VK_A] => true,
                _ => false,
            }
        }
        _ => true,
    }
}

#[test]
fn restricted_session_rejects_external_actions() {
    for chord in [
        "alt+tab",
        "ctrl+v",
        "cmd+c",
        "ctrl+shift+esc",
        "shift+insert",
        "win",
        "lwin",
        "rwin",
        "win+d",
        "win+tab",
        "ctrl+win+right",
        "rwin+e",
    ] {
        assert!(!allowed_in_window(
            &serde_json::json!({"verb":"press","args":[chord]})
        ));
    }
    assert!(!allowed_in_window(&serde_json::json!({"verb":"open"})));
    assert!(allowed_in_window(
        &serde_json::json!({"verb":"press","args":["tab"]})
    ));
}

fn modifier(key: VIRTUAL_KEY) -> bool {
    matches!(
        key,
        VK_SHIFT | VK_MENU | VK_CONTROL | VK_LWIN | VK_RWIN
    )
}
fn physical(key: VIRTUAL_KEY) -> bool {
    unsafe { GetAsyncKeyState(key.0 as i32) < 0 }
}

pub(crate) fn verify_neutral() -> bool {
    crate::takeover::inputs_neutral(
        || {
            // GetAsyncKeyState can return zero on an inaccessible desktop.
            // Check session, cursor access and foreground integrity without caches.
            interactive().ok()?;
            cursor().ok()?;
            let hwnd = unsafe { GetForegroundWindow() };
            let pid = crate::startup::owner(hwnd).ok()?;
            crate::startup::process_name(pid).ok()?;
            Some((hwnd.0 as usize, pid))
        },
        |key| physical(VIRTUAL_KEY(key)),
    )
}

fn keyboard(vk: VIRTUAL_KEY, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: TAG,
            },
        },
    }
}

fn mouse(flags: MOUSE_EVENT_FLAGS, dx: i32, dy: i32, data: i32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: data as u32,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: TAG,
            },
        },
    }
}

fn inject(events: &[INPUT]) -> Result<()> {
    if unsafe { SendInput(events, size_of::<INPUT>() as i32) } as usize != events.len() {
        return Err("effect_unknown");
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Button {
    Left,
    Right,
    Middle,
    Key(VIRTUAL_KEY),
}

impl Button {
    fn parse(args: &[Value]) -> Result<Self> {
        match args.first().and_then(Value::as_str).ok_or("invalid_key")? {
            "mouse" => match args.get(1).and_then(Value::as_str) {
                Some("left") => Ok(Self::Left),
                Some("right") => Ok(Self::Right),
                Some("middle") => Ok(Self::Middle),
                _ => Err("invalid_button"),
            },
            name => Ok(Self::Key(key(name)?)),
        }
    }

    fn vk(self) -> VIRTUAL_KEY {
        match self {
            Self::Left => VK_LBUTTON,
            Self::Right => VK_RBUTTON,
            Self::Middle => VK_MBUTTON,
            Self::Key(v) => v,
        }
    }

    fn event(self, down: bool) -> INPUT {
        let flags = match self {
            Self::Left => {
                if down {
                    MOUSEEVENTF_LEFTDOWN
                } else {
                    MOUSEEVENTF_LEFTUP
                }
            }
            Self::Right => {
                if down {
                    MOUSEEVENTF_RIGHTDOWN
                } else {
                    MOUSEEVENTF_RIGHTUP
                }
            }
            Self::Middle => {
                if down {
                    MOUSEEVENTF_MIDDLEDOWN
                } else {
                    MOUSEEVENTF_MIDDLEUP
                }
            }
            Self::Key(vk) => {
                let mut flags = if down {
                    KEYBD_EVENT_FLAGS(0)
                } else {
                    KEYEVENTF_KEYUP
                };
                if matches!(
                    vk,
                    VK_LEFT
                        | VK_RIGHT
                        | VK_UP
                        | VK_DOWN
                        | VK_INSERT
                        | VK_DELETE
                        | VK_HOME
                        | VK_END
                        | VK_PRIOR
                        | VK_NEXT
                        | VK_LWIN
                        | VK_RWIN
                ) {
                    flags |= KEYEVENTF_EXTENDEDKEY;
                }
                return keyboard(vk, 0, flags);
            }
        };
        mouse(flags, 0, 0, 0)
    }

    fn rank(self) -> u8 {
        match self {
            Self::Key(vk) if modifier(vk) => 2,
            Self::Key(_) => 1,
            _ => 0,
        }
    }
}

#[derive(Default)]
struct State {
    down: Vec<Button>,
    owner: usize,
    cancel: Option<Cancel>,
    since: Option<Instant>,
    unverified: bool,
}
impl State {
    fn up(&mut self, b: Button) -> Result<()> {
        if let Some(i) = self.down.iter().position(|&x| x == b) {
            inject(&[b.event(false)])?;
            self.down.remove(i);
        }
        Ok(())
    }
    fn clear(&mut self) {
        if self.unverified || self.down.is_empty() {
            return;
        }
        // Never retry stale releases in a different interactive context.
        if crate::startup::interactive_cached(Duration::from_millis(250)).is_err() {
            self.unverified = true;
            return;
        }
        self.down.sort_by_key(|b| b.rank());
        self.down.retain(|b| inject(&[b.event(false)]).is_err());
        self.unverified = !self.down.is_empty();
        if !self.unverified {
            self.since = None;
            self.cancel = None;
        }
    }
}

// Only remember successful downs. A concurrent monitor releases them on
// disconnect, physical takeover or timeout even when the main loop is busy.
#[derive(Clone, Default)]
pub struct Held {
    inner: Arc<Mutex<State>>,
    active: Arc<AtomicBool>,
    mouse_mask: Arc<AtomicU8>,
}

impl Held {
    fn sync_active(&self, state: &State) {
        self.active
            .store(!state.down.is_empty(), Ordering::SeqCst);
        let mut mask = 0u8;
        for b in &state.down {
            match b {
                Button::Left => mask |= 1 << 0,
                Button::Right => mask |= 1 << 1,
                Button::Middle => mask |= 1 << 2,
                Button::Key(_) => {}
            }
        }
        self.mouse_mask.store(mask, Ordering::SeqCst);
    }

    pub fn ai_mouse_button_mask(&self) -> u8 {
        self.mouse_mask.load(Ordering::SeqCst)
    }

    pub fn watchdog(&self, signal: &AtomicU8) {
        // Never block the pump on an in-flight SendInput that needs this hook.
        if let Ok(mut state) = self.inner.try_lock() {
            if state.down.is_empty() {
                self.sync_active(&state);
                return;
            }
            // A host cancellation must not look like fresh physical input.
            if state.cancel.as_ref().is_none_or(|c| c.check().is_err()) {
                state.clear();
                self.sync_active(&state);
                return;
            }
            if state
                .since
                .is_none_or(|since| since.elapsed() > Duration::from_secs(10))
                || (state.owner != 0
                    && unsafe { GetForegroundWindow().0 as usize } != state.owner)
            {
                signal.fetch_max(1, Ordering::SeqCst);
            }
            if signal.load(Ordering::SeqCst) != 0 {
                state.clear();
                self.sync_active(&state);
            }
        }
    }

    pub fn check(&self) -> Result<()> {
        if self.inner.lock().map_err(|_| "release_unverified")?.unverified {
            return Err("release_unverified");
        }
        Ok(())
    }

    pub fn clear(&self) {
        let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        state.clear();
        self.sync_active(&state);
    }

    pub fn has_active_holds(&self) -> bool {
        self.active.load(Ordering::SeqCst)
    }

    fn down(&self, b: Button, guard: &Guard<'_>, point: Option<POINT>) -> Result<()> {
        guard.check(point)?;
        if let Some(pt) = point {
            guard.on_target(pt)?;
        }
        let mut state = self.inner.lock().map_err(|_| "effect_unknown")?;
        if state.unverified {
            return Err("release_unverified");
        }
        if state.down.contains(&b) {
            return Err("overlapping_input");
        }
        if physical(b.vk()) {
            return Err("user_takeover");
        }
        inject(&[b.event(true)])?;
        state.down.push(b);
        state.owner = if guard.target.unrestricted {
            0
        } else {
            guard.target.hwnd.0 as usize
        };
        state.cancel = Some(guard.cancel.clone());
        state.since.get_or_insert_with(Instant::now);
        self.sync_active(&state);
        Ok(())
    }

    fn up(&self, b: Button) -> Result<()> {
        let mut state = self.inner.lock().map_err(|_| "effect_unknown")?;
        if state.unverified {
            return Err("release_unverified");
        }
        state.up(b)?;
        if state.down.is_empty() {
            state.since = None;
        }
        self.sync_active(&state);
        Ok(())
    }

    fn prior(&self) -> Result<Vec<Button>> {
        let state = self.inner.lock().map_err(|_| "effect_unknown")?;
        Ok(state.down.clone())
    }
}

fn absolute(value: i32, start: i32, size: i32) -> Result<i32> {
    let relative = i64::from(value) - i64::from(start);
    if size <= 0 || relative < 0 || relative >= size as i64 {
        return Err("stale_display_frame");
    }
    Ok((((relative * 2 + 1) * 32768) / i64::from(size)).clamp(0, 65535) as i32)
}

pub fn cursor() -> Result<POINT> {
    let mut p = POINT::default();
    unsafe { GetCursorPos(&mut p) }.map_err(|_| "user_takeover")?;
    Ok(p)
}

pub fn silent_warp_cursor(p: POINT) -> Result<()> {
    let (x, y) = unsafe {
        (
            absolute(
                p.x,
                GetSystemMetrics(SM_XVIRTUALSCREEN),
                GetSystemMetrics(SM_CXVIRTUALSCREEN),
            )?,
            absolute(
                p.y,
                GetSystemMetrics(SM_YVIRTUALSCREEN),
                GetSystemMetrics(SM_CYVIRTUALSCREEN),
            )?,
        )
    };
    inject(&[mouse(
        MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
        x,
        y,
        0,
    )])
}

fn point(value: &Value) -> Result<POINT> {
    let coord = |v: &Value| {
        v.as_f64()
            .filter(|n| *n >= i32::MIN as f64 && *n <= i32::MAX as f64)
            .map(|n| n.round() as i32)
            .ok_or("invalid_point")
    };
    Ok(POINT {
        x: coord(&value["x"])?,
        y: coord(&value["y"])?,
    })
}

fn parse_waypoints(item: &Value) -> Result<Option<Vec<POINT>>> {
    let Some(raw) = item.get("waypoints") else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let arr = raw.as_array().ok_or("invalid_waypoints")?;
    if arr.len() < 2 || arr.len() > 512 {
        return Err("invalid_waypoints");
    }
    let mut pts = Vec::with_capacity(arr.len());
    for entry in arr {
        pts.push(point(entry)?);
    }
    Ok(Some(pts))
}

// Explicit positional clicks keep the element for Guard::verify at mouse-down.
fn element_click_point(item: &Value, element: &Value) -> Result<POINT> {
    if item["element"]["preserve_point"] != true {
        return center(element);
    }
    if item["target"]["space"] != "points" {
        return Err("invalid_point");
    }
    let p = point(&item["target"])?;
    let [x, y, w, h] = serde_json::from_value::<[i32; 4]>(element["bounds"].clone())
        .map_err(|_| "stale_context")?;
    if p.x < x || p.y < y || p.x >= x.saturating_add(w) || p.y >= y.saturating_add(h) {
        return Err("stale_context");
    }
    Ok(p)
}

fn center(element: &Value) -> Result<POINT> {
    let [x, y, w, h] = serde_json::from_value::<[i32; 4]>(element["bounds"].clone())
        .map_err(|_| "stale_context")?;
    if w <= 0 || h <= 0 {
        return Err("stale_context");
    }
    Ok(POINT {
        x: x.checked_add(w / 2).ok_or("stale_context")?,
        y: y.checked_add(h / 2).ok_or("stale_context")?,
    })
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PointerSpeedMode {
    Deliberate,
    #[default]
    Balanced,
    Fast,
}

impl PointerSpeedMode {
    pub fn from_str_lossy(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "deliberate" | "slow" | "careful" => Self::Deliberate,
            "fast" | "instant" => Self::Fast,
            _ => Self::Balanced,
        }
    }

    fn glide_params(self) -> (u32, u64) {
        match self {
            Self::Fast => (1, 0),
            Self::Balanced => (6, 5),
            Self::Deliberate => (16, 9),
        }
    }

    fn drag_step_wait_ms(self) -> u64 {
        match self {
            Self::Fast => 2,
            Self::Balanced => 5,
            Self::Deliberate => 10,
        }
    }
}

struct Guard<'a> {
    target: &'a Target,
    focus: &'a str,
    cancel: &'a Cancel,
    hooks: &'a Hooks,
    automation: &'a Automation,
    pointer_speed: PointerSpeedMode,
}

impl Guard<'_> {
    fn check(&self, p: Option<POINT>) -> Result<()> {
        self.cancel.check()?;
        self.hooks.check()?;
        self.target.check(p)
    }

    fn verify(&self, p: Option<POINT>, element: Option<&Value>) -> Result<()> {
        self.check(p)?;
        interactive()?;
        if self.target.unrestricted && element.is_none() {
            return self.check(p);
        }
        let scan = self.automation.inspect(self.target, p, false)?;
        if !self.target.unrestricted && scan.focus != self.focus {
            return Err("stale_context");
        }
        if let Some(old) = element {
            let fresh = scan.hit.ok_or("stale_context")?;
            if fresh["enabled"] != true
                || ["role", "name", "bounds", "actions", "ax_identifier"]
                    .iter()
                    .any(|&key| old[key] != fresh[key])
            {
                return Err("stale_context");
            }
        }
        self.check(p)
    }

    fn wait(&self, millis: u64) -> Result<()> {
        let end = Instant::now() + Duration::from_millis(millis);
        while Instant::now() < end {
            self.check(None)?;
            thread::sleep(Duration::from_millis(4));
        }
        self.check(None)
    }

    fn move_to(&self, p: POINT) -> Result<()> {
        self.check(Some(p))?;
        let (x, y) = unsafe {
            (
                absolute(
                    p.x,
                    GetSystemMetrics(SM_XVIRTUALSCREEN),
                    GetSystemMetrics(SM_CXVIRTUALSCREEN),
                )?,
                absolute(
                    p.y,
                    GetSystemMetrics(SM_YVIRTUALSCREEN),
                    GetSystemMetrics(SM_CYVIRTUALSCREEN),
                )?,
            )
        };
        let prior = cursor()?;
        inject(&[mouse(
            MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
            x,
            y,
            0,
        )])?;
        self.hooks.record_synthetic_delivery(p);
        let posted = Instant::now();
        while prior != p && cursor()? == prior && posted.elapsed() < Duration::from_millis(25) {
            self.check(Some(p))?;
            std::hint::spin_loop();
            thread::yield_now();
        }
        self.on_target(p)
    }

    fn on_target(&self, p: POINT) -> Result<()> {
        let actual = cursor()?;
        let error = actual.x.abs_diff(p.x).max(actual.y.abs_diff(p.y));
        if error > 12 {
            return Err("user_takeover");
        }
        if error > 1 {
            return Err("stale_display_frame");
        }
        self.check(Some(actual))
    }

    fn glide_to(&self, p: POINT) -> Result<()> {
        let (steps, step_wait_ms) = self.pointer_speed.glide_params();
        if steps <= 1 {
            return self.move_to(p);
        }
        let start = cursor()?;
        let dist = start.x.abs_diff(p.x).max(start.y.abs_diff(p.y));
        if dist <= 24 {
            return self.move_to(p);
        }
        for step in 1..=steps {
            let t = step as f64 / steps as f64;
            let blend = t * t * (3. - 2. * t);
            let pt = POINT {
                x: (start.x as f64 + (p.x - start.x) as f64 * blend).round() as i32,
                y: (start.y as f64 + (p.y - start.y) as f64 * blend).round() as i32,
            };
            self.move_to(pt)?;
            if step < steps && step_wait_ms > 0 {
                self.wait(step_wait_ms)?;
            }
        }
        Ok(())
    }

    fn click(
        &self,
        held: &Held,
        p: POINT,
        element: Option<&Value>,
        button: Button,
        count: u64,
    ) -> Result<()> {
        if !(1..=3).contains(&count) {
            return Err("invalid_click_count");
        }
        self.glide_to(p)?;
        self.verify(Some(p), element)?;
        for _ in 0..count {
            self.on_target(p)?;
            held.down(button, self, Some(p))?;
            held.up(button)?;
            self.hooks.check()?;
        }
        Ok(())
    }

    fn drag(&self, held: &Held, start: POINT, end: POINT) -> Result<()> {
        self.verify(Some(end), None)?;
        self.glide_to(start)?;
        self.wait(35)?;
        self.verify(Some(start), None)?;
        self.on_target(start)?;
        held.down(Button::Left, self, Some(start))?;
        self.wait(50)?;
        let step_wait = self.pointer_speed.drag_step_wait_ms();
        for step in 1..=24 {
            let t = step as f64 / 24.;
            let blend = t * t * (3. - 2. * t);
            let interpolate =
                |a: i32, b: i32| (a as f64 + (b as f64 - a as f64) * blend).round() as i32;
            self.move_to(POINT {
                x: interpolate(start.x, end.x),
                y: interpolate(start.y, end.y),
            })?;
            self.wait(step_wait)?;
        }
        self.wait(30)?;
        self.on_target(end)?;
        held.up(Button::Left)
    }

    fn drag_waypoints(&self, held: &Held, waypoints: &[POINT]) -> Result<()> {
        if waypoints.len() < 2 {
            return Err("invalid_waypoints");
        }
        let start = waypoints[0];
        let end = *waypoints.last().ok_or("invalid_waypoints")?;
        if start != end {
            self.verify(Some(end), None)?;
        }
        self.move_to(start)?;
        self.wait(6)?;
        self.verify(Some(start), None)?;
        self.on_target(start)?;
        held.down(Button::Left, self, Some(start))?;
        let tail = &waypoints[1..];
        let count = tail.len().max(1);
        let pause_a = count / 3;
        let pause_b = (2 * count) / 3;
        for (idx, &pt) in tail.iter().enumerate() {
            self.check(Some(pt))?;
            self.move_to(pt)?;
            if count >= 6 && (idx == pause_a || idx == pause_b) {
                thread::sleep(Duration::from_millis(1));
            } else {
                thread::yield_now();
            }
            self.hooks.check()?;
        }
        self.on_target(end)?;
        held.up(Button::Left)
    }

    fn text(&self, text: &str) -> Result<()> {
        drive_text_batches(
            text,
            || self.verify(None, None),
            inject,
            |ms| self.wait(ms),
            || {
                if self.target.unrestricted
                    && self
                        .automation
                        .inspect(self.target, None, false)?
                        .focused_password
                {
                    return Err("secure_input");
                }
                self.verify(None, None)
            },
        )
    }
}

fn drive_text_batches(
    text: &str,
    mut verify_fn: impl FnMut() -> Result<()>,
    mut inject_fn: impl FnMut(&[INPUT]) -> Result<()>,
    mut wait_fn: impl FnMut(u64) -> Result<()>,
    mut post_control_check_fn: impl FnMut() -> Result<()>,
) -> Result<()> {
    if text.is_empty() || text.len() > 64 * 1024 || text.contains('\0') {
        return Err("invalid_text");
    }
    let mut events = Vec::with_capacity(68);
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if matches!(ch, '\r' | '\n' | '\t') {
            if ch == '\r' && chars.peek() == Some(&'\n') {
                let _ = chars.next();
            }
            if !events.is_empty() {
                verify_fn()?;
                inject_fn(&events)?;
                events.clear();
            }
            let vk = if ch == '\t' { VK_TAB } else { VK_RETURN };
            let tap = [
                keyboard(vk, 0, KEYBD_EVENT_FLAGS(0)),
                keyboard(vk, 0, KEYEVENTF_KEYUP),
            ];
            verify_fn()?;
            inject_fn(&tap)?;
            if chars.peek().is_some() {
                wait_fn(8)?;
                post_control_check_fn()?;
            }
            continue;
        }
        let consume_lf = append_text_char_events(&mut events, ch, chars.peek().copied());
        if consume_lf {
            let _ = chars.next();
        }
        if events.len() >= 64 {
            verify_fn()?;
            inject_fn(&events)?;
            events.clear();
        }
    }
    if !events.is_empty() {
        verify_fn()?;
        inject_fn(&events)?;
    }
    Ok(())
}

fn resolve_click_button(verb: &str, args: &[Value], has_element: bool) -> Button {
    if verb == "right_click" {
        return Button::Right;
    }
    let button_arg = args.get(2).and_then(Value::as_str).or_else(|| {
        if has_element
            || args
                .first()
                .and_then(Value::as_str)
                .is_some_and(|s| s.starts_with('#'))
        {
            args.get(1).and_then(Value::as_str)
        } else {
            None
        }
    });
    match button_arg {
        Some(s) if s.eq_ignore_ascii_case("right") => Button::Right,
        Some(s) if s.eq_ignore_ascii_case("middle") => Button::Middle,
        _ => Button::Left,
    }
}

fn normalize_wheel_delta(delta: i32, vertical: bool) -> i32 {
    if delta == 0 {
        return 0;
    }
    let scaled = if delta.abs() <= 20 {
        delta * (WHEEL_DELTA as i32)
    } else {
        delta
    };
    if vertical {
        -scaled
    } else {
        scaled
    }
}

fn append_text_char_events(events: &mut Vec<INPUT>, ch: char, next: Option<char>) -> bool {
    match ch {
        '\r' => {
            events.push(keyboard(VK_RETURN, 0, KEYBD_EVENT_FLAGS(0)));
            events.push(keyboard(VK_RETURN, 0, KEYEVENTF_KEYUP));
            next == Some('\n')
        }
        '\n' => {
            events.push(keyboard(VK_RETURN, 0, KEYBD_EVENT_FLAGS(0)));
            events.push(keyboard(VK_RETURN, 0, KEYEVENTF_KEYUP));
            false
        }
        '\t' => {
            events.push(keyboard(VK_TAB, 0, KEYBD_EVENT_FLAGS(0)));
            events.push(keyboard(VK_TAB, 0, KEYEVENTF_KEYUP));
            false
        }
        _ => {
            for &unit in ch.encode_utf16(&mut [0; 2]).iter() {
                events.push(keyboard(VIRTUAL_KEY(0), unit, KEYEVENTF_UNICODE));
                events.push(keyboard(
                    VIRTUAL_KEY(0),
                    unit,
                    KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                ));
            }
            false
        }
    }
}

pub fn execute(
    item: &Value,
    expected: &Frame,
    cancel: &Cancel,
    hooks: &Hooks,
    automation: &Automation,
    held: &Held,
    unrestricted: bool,
    pointer_speed: PointerSpeedMode,
) -> Result<Option<crate::open_check::VerifiedLaunch>> {
    let verb = item["verb"].as_str().ok_or("invalid_command")?;
    let args = item["args"].as_array().ok_or("invalid_command")?;
    if verb == "release" {
        return held.up(Button::parse(args)?).map(|_| None);
    }
    let target = Target::current_with_peek(
        unrestricted,
        if unrestricted {
            Some(expected.display_id)
        } else {
            None
        },
    )?;
    let stale_target = if unrestricted {
        target.scale != expected.scale
            || target.rect() != expected.rect
            || target.display() != expected.display_id
    } else {
        target.pid != expected.pid
            || target.app != expected.app_id
            || target.scale != expected.scale
            || target.rect() != expected.rect
            || target.display() != expected.display_id
    };
    if stale_target {
        return Err("stale_display_frame");
    }
    let mut guard = Guard {
        target: &target,
        focus: &expected.focus,
        cancel,
        hooks,
        automation,
        pointer_speed,
    };
    let original = held.prior()?;
    for vk in [
        VK_SHIFT, VK_CONTROL, VK_MENU, VK_LWIN, VK_RWIN, VK_LBUTTON, VK_MBUTTON, VK_RBUTTON,
    ] {
        if physical(vk) && !original.iter().any(|b| b.vk() == vk) {
            return Err("user_takeover");
        }
    }
    let element = if item["element"].is_null() {
        None
    } else {
        Some(
            expected
                .elements
                .iter()
                .find(|v| v["n"] == item["element"]["index"])
                .ok_or("stale_context")?,
        )
    };
    // A read-only label cannot authorize even a hover on its bounds.
    if element.is_some_and(|el| el["role"] == "AXStaticText") {
        return Err("invalid_target");
    }
    let p = || match element {
        Some(el) if matches!(verb, "click" | "double") => element_click_point(item, el),
        Some(el) => center(el),
        None => point(&item["target"]),
    };
    let arg = |i: usize| args.get(i).and_then(Value::as_str).ok_or("invalid_command");
    // A separately held modifier must not turn an ordinary key or text
    // into an unreviewed destructive shortcut.
    if original.iter().any(|b| b.rank() == 2) && !matches!(verb, "move" | "release") {
        return Err("overlapping_input");
    }
    match verb {
        "open" => {
            if !original.is_empty() || args.len() != 1 {
                return Err("invalid_target");
            }
            // The host allows 7.5 s for open. Include cold start and leave room for transport.
            let deadline = Instant::now() + Duration::from_secs(5);
            let destination = crate::open::Destination::resolve(arg(0)?)?;
            guard.verify(None, None)?;
            return destination
                .launch(cancel, hooks, automation, deadline)
                .map(Some);
        }
        "window" => {
            if !original.is_empty() {
                return Err("overlapping_input");
            }
            guard.verify(None, None)?;
            crate::window_geometry::execute_window(args, unrestricted)
        }
        "click" | "double" | "right_click" | "press" | "focus" | "select"
            if verb != "press" || element.is_some() =>
        {
            if let Some(el) = element {
                let supports = |action: &str| {
                    el["actions"]
                        .as_array()
                        .is_some_and(|v| v.iter().any(|a| a == action))
                };
                if (verb == "press" && !supports("AXPress"))
                    || (verb == "select" && !supports("AXSelect"))
                    || (verb == "focus"
                        && !matches!(el["role"].as_str(), Some("AXTextField" | "AXTextArea")))
                {
                    return Err("invalid_target");
                }
            } else if matches!(verb, "focus" | "select") {
                return Err("invalid_target");
            }
            let count =
                item["click_count"]
                    .as_u64()
                    .unwrap_or(if verb == "double" { 2 } else { 1 });
            guard.click(
                held,
                p()?,
                element,
                resolve_click_button(verb, args, element.is_some()),
                count,
            )
        }
        "move" => guard.glide_to(p()?),
        "drag" => {
            if let Some(waypoints) = parse_waypoints(item)? {
                guard.drag_waypoints(held, &waypoints)
            } else {
                guard.drag(held, p()?, point(&item["end_target"])?)
            }
        }
        "scroll" => {
            let p = p()?;
            guard.glide_to(p)?;
            guard.verify(Some(p), element)?;
            for (i, flags, vertical) in [
                (2, MOUSEEVENTF_HWHEEL, false),
                (3, MOUSEEVENTF_WHEEL, true),
            ] {
                let raw_delta = args
                    .get(i)
                    .and_then(Value::as_f64)
                    .filter(|v| v.abs() <= 5000.)
                    .ok_or("invalid_scroll")?
                    .round() as i32;
                let delta = normalize_wheel_delta(raw_delta, vertical);
                if delta != 0 {
                    guard.on_target(p)?;
                    inject(&[mouse(flags, 0, 0, delta)])?;
                }
            }
            Ok(())
        }
        "type" => {
            if let Some(el) = element {
                if !matches!(el["role"].as_str(), Some("AXTextField" | "AXTextArea")) {
                    return Err("invalid_target");
                }
                guard.click(held, p()?, element, Button::Left, 1)?;
                // This one intentional focus change may only select the exact
                // element that survived both the frame and hit-test guards.
                guard.focus = el["ax_identifier"].as_str().ok_or("stale_context")?;
                guard.wait(20)?;
                guard.verify(Some(p()?), element)?;
            }
            if target.unrestricted && automation.inspect(&target, None, false)?.focused_password {
                return Err("secure_input");
            }
            guard.text(args.last().and_then(Value::as_str).ok_or("invalid_text")?)
        }
        "press" => {
            let keys = arg(0)?.split('+').map(key).collect::<Result<Vec<_>>>()?;
            if keys.len() > 4
                || keys.is_empty()
                || !keys[..keys.len() - 1].iter().all(|v| modifier(*v))
            {
                return Err("invalid_key");
            }
            if target.unrestricted && automation.inspect(&target, None, false)?.focused_password {
                return Err("secure_input");
            }
            guard.verify(None, None)?;
            for &v in &keys {
                held.down(Button::Key(v), &guard, None)?;
            }
            for &v in keys.iter().rev() {
                held.up(Button::Key(v))?;
            }
            Ok(())
        }
        "hold" => {
            let button = Button::parse(args)?;
            let p = if button.rank() == 0 {
                Some(cursor()?)
            } else {
                None
            };
            guard.verify(p, None)?;
            held.down(button, &guard, p)
        }
        "steer" => {
            let mut wanted = vec![];
            for arg in args {
                let name = arg.as_str().ok_or("invalid_key")?;
                if name == "none" {
                    continue;
                }
                if !matches!(
                    name,
                    "w" | "a" | "s" | "d" | "up" | "down" | "left" | "right"
                ) {
                    return Err("invalid_key");
                }
                wanted.push(Button::Key(key(name)?));
            }
            if wanted.len() > 2 {
                return Err("invalid_key");
            }
            for &b in &original {
                if matches!(
                    b,
                    Button::Key(
                        VK_LEFT | VK_RIGHT | VK_UP | VK_DOWN | VIRTUAL_KEY(65 | 68 | 83 | 87)
                    )
                ) && !wanted.contains(&b)
                {
                    held.up(b)?;
                }
            }
            guard.verify(None, None)?;
            for b in wanted {
                if !original.contains(&b) {
                    held.down(b, &guard, None)?;
                }
            }
            Ok(())
        }
        _ => Err("unsupported_command"),
    }?;
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn positional_element_click_keeps_the_target_inside_the_same_control() {
        let el = serde_json::json!({"bounds": [100, 275, 400, 50]});
        let mut cmd = serde_json::json!({"element": {"index": 1},
            "target": {"x": 200, "y": 300, "space": "points"}});
        assert_eq!(element_click_point(&cmd, &el).unwrap().x, 300);
        cmd["element"]["preserve_point"] = Value::Bool(true);
        assert_eq!(element_click_point(&cmd, &el).unwrap().x, 200);
        cmd["target"]["x"] = Value::from(500);
        assert!(element_click_point(&cmd, &el).is_err());
    }

    #[test]
    fn positional_click_checks_the_rounded_pixel_on_both_sides_of_an_edge() {
        let left = serde_json::json!({"bounds": [100, 275, 200, 50]});
        let right = serde_json::json!({"bounds": [300, 275, 200, 50]});
        let mut cmd = serde_json::json!({"element": {"preserve_point": true},
            "target": {"x": 299.49, "y": 300.24, "space": "points"}});
        assert_eq!(element_click_point(&cmd, &left).unwrap().x, 299);
        assert!(element_click_point(&cmd, &right).is_err());
        cmd["target"]["x"] = Value::from(299.52);
        assert!(element_click_point(&cmd, &left).is_err());
        assert_eq!(element_click_point(&cmd, &right).unwrap().x, 300);
    }

    #[test]
    fn unverified_release_prevents_new_input_and_blind_cleanup() {
        let held = Held::default();
        {
            let mut state = held.inner.lock().unwrap();
            state.unverified = true;
            state.down.push(Button::Key(VK_F20));
            held.sync_active(&state);
        }
        held.clear();
        assert!(held.has_active_holds());
        assert_eq!(held.check(), Err("release_unverified"));
        assert_eq!(held.prior(), Ok(vec![Button::Key(VK_F20)]));
    }

    #[test]
    fn click_button_resolves_verb_element_second_arg_and_third_arg() {
        assert_eq!(
            resolve_click_button(
                "right_click",
                &[serde_json::json!(10), serde_json::json!(20)],
                false
            ),
            Button::Right
        );
        assert_eq!(
            resolve_click_button(
                "click",
                &[serde_json::json!(10), serde_json::json!(20), serde_json::json!("right")],
                false
            ),
            Button::Right
        );
        assert_eq!(
            resolve_click_button(
                "click",
                &[serde_json::json!(10), serde_json::json!(20), serde_json::json!("middle")],
                false
            ),
            Button::Middle
        );
        assert_eq!(
            resolve_click_button(
                "click",
                &[serde_json::json!(10), serde_json::json!(20), serde_json::json!("left")],
                false
            ),
            Button::Left
        );
        assert_eq!(
            resolve_click_button("click", &[serde_json::json!(10), serde_json::json!(20)], false),
            Button::Left
        );
        // Element clicks (`has_element == true` or `#N` first arg) inspect `args.get(1)`
        assert_eq!(
            resolve_click_button("click", &[serde_json::json!(5), serde_json::json!("right")], true),
            Button::Right
        );
        assert_eq!(
            resolve_click_button("click", &[serde_json::json!(5), serde_json::json!("middle")], true),
            Button::Middle
        );
        assert_eq!(
            resolve_click_button("click", &[serde_json::json!(5)], true),
            Button::Left
        );
        assert_eq!(
            resolve_click_button("click", &[serde_json::json!("#5"), serde_json::json!("right")], false),
            Button::Right
        );
        let mid_down = unsafe { Button::Middle.event(true).Anonymous.mi };
        let mid_up = unsafe { Button::Middle.event(false).Anonymous.mi };
        assert_eq!(mid_down.dwFlags, MOUSEEVENTF_MIDDLEDOWN);
        assert_eq!(mid_up.dwFlags, MOUSEEVENTF_MIDDLEUP);
    }

    #[test]
    fn text_batches_flush_before_control_keys_and_abort_on_post_tab_secure_input() {
        let mut injected_batches: Vec<Vec<(u16, u16)>> = Vec::new();
        let mut waits: Vec<u64> = Vec::new();
        let focused_password = std::cell::Cell::new(false);

        let res = drive_text_batches(
            "ab\tsecret",
            || Ok(()),
            |batch| {
                let decoded: Vec<(u16, u16)> = batch
                    .iter()
                    .map(|ev| unsafe { (ev.Anonymous.ki.wVk.0, ev.Anonymous.ki.wScan) })
                    .collect();
                if decoded.first().is_some_and(|&(vk, _)| vk == VK_TAB.0) {
                    // Simulate Tab moving focus into a password input!
                    focused_password.set(true);
                }
                injected_batches.push(decoded);
                Ok(())
            },
            |ms| {
                waits.push(ms);
                Ok(())
            },
            || {
                if focused_password.get() {
                    Err("secure_input")
                } else {
                    Ok(())
                }
            },
        );

        assert_eq!(res, Err("secure_input"));
        // Batch 0: 'a' down/up, 'b' down/up (4 events); Batch 1: VK_TAB down/up (2 events).
        // Zero characters of "secret" may ever be injected!
        assert_eq!(injected_batches.len(), 2);
        assert_eq!(injected_batches[0].len(), 4);
        assert_eq!(injected_batches[1], vec![(VK_TAB.0, 0), (VK_TAB.0, 0)]);
        assert_eq!(waits, vec![8]);

        // Trailing CRLF flushes prior characters, emits a single VK_RETURN tap, and skips post-control wait.
        injected_batches.clear();
        waits.clear();
        drive_text_batches(
            "hi\r\n",
            || Ok(()),
            |batch| {
                injected_batches.push(
                    batch
                        .iter()
                        .map(|ev| unsafe { (ev.Anonymous.ki.wVk.0, ev.Anonymous.ki.wScan) })
                        .collect(),
                );
                Ok(())
            },
            |ms| {
                waits.push(ms);
                Ok(())
            },
            || Ok(()),
        )
        .unwrap();
        assert_eq!(injected_batches.len(), 2);
        assert_eq!(injected_batches[0].len(), 4);
        assert_eq!(injected_batches[1], vec![(VK_RETURN.0, 0), (VK_RETURN.0, 0)]);
        assert!(waits.is_empty());
    }

    #[test]
    fn scroll_wheel_negates_vertical_and_scales_raw_notches_without_double_scaling() {
        assert_eq!(normalize_wheel_delta(0, true), 0);
        assert_eq!(normalize_wheel_delta(3, true), -360);
        assert_eq!(normalize_wheel_delta(-2, true), 240);
        assert_eq!(normalize_wheel_delta(120, true), -120);
        assert_eq!(normalize_wheel_delta(240, true), -240);
        assert_eq!(normalize_wheel_delta(-360, true), 360);
        assert_eq!(normalize_wheel_delta(3, false), 360);
        assert_eq!(normalize_wheel_delta(-1, false), -120);
        assert_eq!(normalize_wheel_delta(120, false), 120);
    }

    #[test]
    fn text_encoding_coalesces_crlf_and_emits_real_return_and_tab_keys() {
        let mut events = Vec::new();
        let sample = "a\r\nb\nc\rd\te";
        let mut chars = sample.chars().peekable();
        while let Some(ch) = chars.next() {
            if append_text_char_events(&mut events, ch, chars.peek().copied()) {
                let _ = chars.next();
            }
        }
        // 5 printable chars + 3 newlines (\r\n, \n, \r) + 1 tab = 9 key taps = 18 INPUT events
        assert_eq!(events.len(), 18);
        let vk_at = |idx: usize| unsafe { events[idx].Anonymous.ki };
        assert_eq!(vk_at(0).wVk, VIRTUAL_KEY(0));
        assert_eq!(vk_at(0).wScan, b'a' as u16);
        assert_eq!(vk_at(2).wVk, VK_RETURN);
        assert_eq!(vk_at(2).dwFlags, KEYBD_EVENT_FLAGS(0));
        assert_eq!(vk_at(3).wVk, VK_RETURN);
        assert_eq!(vk_at(3).dwFlags, KEYEVENTF_KEYUP);
        assert_eq!(vk_at(6).wVk, VK_RETURN);
        assert_eq!(vk_at(10).wVk, VK_RETURN);
        assert_eq!(vk_at(14).wVk, VK_TAB);
        assert_eq!(vk_at(15).wVk, VK_TAB);
        assert_eq!(vk_at(15).dwFlags, KEYEVENTF_KEYUP);
    }

    #[test]
    fn mixed_dpi_negative_origin_roundtrips() {
        // These physical pixels are already converted from the desktop API.
        // Virtual origin at -3840, 150% display on the left, 125% on the right.
        for (start, width) in [(-3840, 3840), (0, 2560)] {
            for i in 0..5 {
                for j in 0..5 {
                    let x = start + (width - 1) * i / 4;
                    let y = 2159 * j / 4;
                    let dx = absolute(x, -3840, 6400).unwrap();
                    let dy = absolute(y, 0, 2160).unwrap();
                    assert_eq!(-3840 + dx * 6400 / 65536, x);
                    assert_eq!(dy * 2160 / 65536, y);
                }
            }
        }
        assert!(absolute(-3841, -3840, 6400).is_err());
        assert!(absolute(2560, -3840, 6400).is_err());
        assert!(absolute(0, 0, 0).is_err());
    }

    #[test]
    fn shortcuts_use_pc_modifiers_and_support_windows_keys() {
        for name in ["command", "cmd", "super", "meta", "Ctrl"] {
            assert_eq!(key(name), Ok(VK_CONTROL));
        }
        assert_eq!(key("Win"), Ok(VK_LWIN));
        assert_eq!(key("lwin"), Ok(VK_LWIN));
        assert_eq!(key("rwin"), Ok(VK_RWIN));
        assert!(modifier(VK_LWIN));
        assert!(modifier(VK_RWIN));
        assert_eq!(Button::Key(VK_LWIN).rank(), 2);
        assert_eq!(Button::Key(VK_RWIN).rank(), 2);
        let lwin_down = unsafe { Button::Key(VK_LWIN).event(true).Anonymous.ki };
        let rwin_up = unsafe { Button::Key(VK_RWIN).event(false).Anonymous.ki };
        assert_eq!(lwin_down.wVk, VK_LWIN);
        assert!(lwin_down.dwFlags.contains(KEYEVENTF_EXTENDEDKEY));
        assert!(!lwin_down.dwFlags.contains(KEYEVENTF_KEYUP));
        assert_eq!(rwin_up.wVk, VK_RWIN);
        assert!(rwin_up.dwFlags.contains(KEYEVENTF_EXTENDEDKEY));
        assert!(rwin_up.dwFlags.contains(KEYEVENTF_KEYUP));
        for name in ["0x5b", "F25", "win+l"] {
            assert!(key(name).is_err());
        }
        assert_eq!(key("f24"), Ok(VK_F24));
    }

    #[test]
    fn release_buttons_first_and_modifiers_last() {
        let mut held = [Button::Key(VK_CONTROL), Button::Key(VK_UP), Button::Right];
        held.sort_by_key(|b| b.rank());
        assert_eq!(
            held,
            [Button::Right, Button::Key(VK_UP), Button::Key(VK_CONTROL)]
        );
    }

    #[test]
    fn unicode_pairs_and_input_markers_survive_construction() {
        let units: Vec<_> = "\u{1f600}".encode_utf16().collect();
        assert_eq!(units.len(), 2);
        for unit in units {
            let event = keyboard(VIRTUAL_KEY(0), unit, KEYEVENTF_UNICODE);
            let k = unsafe { event.Anonymous.ki };
            assert_eq!(k.wScan, unit);
            assert_eq!(k.dwExtraInfo, TAG);
            assert_eq!(k.dwFlags, KEYEVENTF_UNICODE);
        }
    }

    #[test]
    fn parse_waypoints_accepts_valid_paths_and_rejects_short_or_malformed() {
        let none_item = serde_json::json!({ "verb": "drag" });
        assert_eq!(parse_waypoints(&none_item), Ok(None));

        let valid_item = serde_json::json!({
            "verb": "drag",
            "waypoints": [
                { "x": 100.4, "y": 200.6, "space": "points" },
                { "x": 110.0, "y": 215.2, "space": "points" },
                { "x": 120.0, "y": 230.0, "space": "points" }
            ]
        });
        let parsed = parse_waypoints(&valid_item).unwrap().unwrap();
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0], POINT { x: 100, y: 201 });
        assert_eq!(parsed[2], POINT { x: 120, y: 230 });

        let too_short = serde_json::json!({
            "verb": "drag",
            "waypoints": [{ "x": 10, "y": 20 }]
        });
        assert_eq!(parse_waypoints(&too_short), Err("invalid_waypoints"));
    }
}
