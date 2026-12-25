//! Hotkey handling and active-only takeover detection on a dedicated message
//! pump. Do not install a global keyboard hook or collect raw keystrokes.
use crate::input::{key, Held};
use serde_json::{json, Value};
use skydive_proto::Result;
use std::{
    cell::{Cell, RefCell},
    mem::size_of,
    sync::{
        atomic::{AtomicBool, AtomicIsize, AtomicU8, Ordering},
        mpsc::{sync_channel, Receiver, SyncSender, TryRecvError},
        Arc, OnceLock,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use windows::{
    core::w,
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM},
        Graphics::Gdi::{GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST},
        UI::{
            Input::{KeyboardAndMouse::*, *},
            WindowsAndMessaging::*,
        },
    },
};

pub const TAG: usize = 0x534b5944;
const KEYBOARD: u8 = 1;
const POINTER: u8 = 2;
const CLICK: u8 = 3;
const ESCAPE: u8 = 4;
const POINTER_MOVE_THRESHOLD: u32 = 12;

fn hook_monotonic_ms() -> f64 {
    static ORIGIN: OnceLock<Instant> = OnceLock::new();
    ORIGIN.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.0
}

thread_local! {
    static SIGNAL: RefCell<Option<Arc<AtomicU8>>> = const { RefCell::new(None) };
    static TAKEOVER: RefCell<Option<Arc<AtomicU8>>> = const { RefCell::new(None) };
    static DRIVING: RefCell<Option<Arc<AtomicBool>>> = const { RefCell::new(None) };
    static HELD_STATE: RefCell<Option<Held>> = const { RefCell::new(None) };
    static PREVIOUS: Cell<Option<(POINT, Instant)>> = const { Cell::new(None) };
    static ANCHOR: Cell<Option<POINT>> = const { Cell::new(None) };
}

fn moved(a: POINT, b: POINT) -> bool {
    a.x.abs_diff(b.x) > POINTER_MOVE_THRESHOLD || a.y.abs_diff(b.y) > POINTER_MOVE_THRESHOLD
}

fn clamp_point_to_rect(pt: POINT, left: i32, top: i32, right: i32, bottom: i32) -> POINT {
    let max_x = (right - 1).max(left);
    let max_y = (bottom - 1).max(top);
    POINT {
        x: pt.x.clamp(left, max_x),
        y: pt.y.clamp(top, max_y),
    }
}

unsafe fn clamp_to_nearest_monitor(pt: POINT) -> POINT {
    let mon = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if !mon.is_invalid() && GetMonitorInfoW(mon, &mut info).as_bool() {
        let r = info.rcMonitor;
        clamp_point_to_rect(pt, r.left, r.top, r.right, r.bottom)
    } else {
        pt
    }
}

fn hook_is_driving() -> bool {
    let in_cmd = DRIVING.with_borrow(|d| d.as_ref().is_some_and(|v| v.load(Ordering::SeqCst)));
    if in_cmd {
        return true;
    }
    HELD_STATE.with_borrow(|h| h.as_ref().is_some_and(Held::has_down))
}

unsafe extern "system" fn mouse(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    if code >= 0 && l.0 != 0 {
        let event = &*(l.0 as *const MSLLHOOKSTRUCT);
        if event.flags & LLMHF_INJECTED != 0 && event.dwExtraInfo == TAG {
            // If physical input won the race with a queued synthetic down,
            // discard our own down only. Releases always pass through.
            if matches!(w.0 as u32, WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN)
                && hook_is_driving()
                && SIGNAL.with_borrow(|s| s.as_ref().is_some_and(|v| v.load(Ordering::SeqCst) != 0))
            {
                return LRESULT(1);
            }
            // The callback runs before Windows publishes the new cursor position.
            // Clamp to the nearest monitor bounds so edge clipping never false-triggers takeover.
            if w.0 as u32 == WM_MOUSEMOVE {
                let clamped = clamp_to_nearest_monitor(event.pt);
                PREVIOUS.set(ANCHOR.get().map(|p| (p, Instant::now())));
                ANCHOR.set(Some(clamped));
            }
        } else {
            let kind = if w.0 as u32 != WM_MOUSEMOVE {
                CLICK
            } else if ANCHOR.get().is_none_or(|p| moved(p, event.pt)) {
                POINTER
            } else {
                0
            };
            if kind != 0 {
                PREVIOUS.set(None);
                ANCHOR.set(Some(event.pt));
                TAKEOVER.with_borrow(|tk| {
                    if let Some(tk) = tk {
                        tk.fetch_max(kind, Ordering::SeqCst);
                    }
                });
                if hook_is_driving() {
                    SIGNAL.with_borrow(|signal| {
                        if let Some(signal) = signal {
                            signal.fetch_max(kind, Ordering::SeqCst);
                        }
                    });
                }
            }
        }
    }
    CallNextHookEx(None, code, w, l)
}

unsafe fn keyboard(
    l: LPARAM,
    esc_down: &mut bool,
    driving: &AtomicBool,
    held: &Held,
    signal: &AtomicU8,
    takeover: &AtomicU8,
    confirm_pending: &AtomicBool,
    tx: &SyncSender<Event>,
) {
    let mut data = RAWINPUT::default();
    let mut size = size_of::<RAWINPUT>() as u32;
    let received = GetRawInputData(
        HRAWINPUT(l.0 as _),
        RID_INPUT,
        Some((&mut data as *mut RAWINPUT).cast()),
        &mut size,
        size_of::<RAWINPUTHEADER>() as u32,
    );
    if received == u32::MAX
        || received < (size_of::<RAWINPUTHEADER>() + size_of::<RAWKEYBOARD>()) as u32
        || data.header.dwType != RIM_TYPEKEYBOARD.0
    {
        takeover.fetch_max(KEYBOARD, Ordering::SeqCst);
        if driving.load(Ordering::SeqCst) || held.has_down() {
            signal.fetch_max(KEYBOARD, Ordering::SeqCst);
        }
        return;
    }
    let info = data.data.keyboard;
    if info.Flags & RI_KEY_BREAK as u16 != 0 {
        if info.VKey == VK_ESCAPE.0 {
            *esc_down = false;
        }
        return;
    }
    if info.ExtraInformation == TAG as u32 && data.header.hDevice.is_invalid() {
        return;
    }
    if info.VKey == VK_ESCAPE.0 {
        if *esc_down {
            return;
        }
        *esc_down = true;
    }
    if matches!(info.VKey, k if k == VK_TAB.0 || k == VK_ESCAPE.0)
        && confirm_pending.swap(false, Ordering::SeqCst)
    {
        if info.VKey == VK_TAB.0 {
            let _ = tx.try_send(("guardian.key", json!({"key":"tab"})));
            return;
        }
        let _ = tx.try_send(("guardian.key", json!({"key":"escape"})));
        return;
    }
    if info.VKey == VK_ESCAPE.0 {
        if driving.load(Ordering::SeqCst) || held.has_down() {
            signal.fetch_max(ESCAPE, Ordering::SeqCst);
        }
        let _ = tx.try_send(("input.escape", json!({"mono_ms": hook_monotonic_ms()})));
        return;
    }
    takeover.fetch_max(KEYBOARD, Ordering::SeqCst);
    if driving.load(Ordering::SeqCst) || held.has_down() {
        signal.fetch_max(KEYBOARD, Ordering::SeqCst);
    }
}

fn register(window: HWND, enable: bool) -> Result<()> {
    let device = RAWINPUTDEVICE {
        usUsagePage: 1,
        usUsage: 6,
        dwFlags: if enable {
            RIDEV_INPUTSINK
        } else {
            RIDEV_REMOVE
        },
        hwndTarget: if enable { window } else { HWND::default() },
    };
    unsafe { RegisterRawInputDevices(&[device], size_of::<RAWINPUTDEVICE>() as u32) }
        .map_err(|_| "takeover_unavailable")
}

fn accelerator(text: &str) -> Result<(HOT_KEY_MODIFIERS, u32)> {
    let mut modifiers = MOD_NOREPEAT;
    let mut vk = None;
    for component in text.split('+') {
        match component.trim().to_ascii_lowercase().as_str() {
            "ctrl" | "control" | "cmd" | "command" | "commandorcontrol" => {
                modifiers |= MOD_CONTROL
            }
            "alt" | "option" => modifiers |= MOD_ALT,
            "shift" => modifiers |= MOD_SHIFT,
            name if vk.is_none() => vk = Some(key(name)?.0 as u32),
            _ => return Err("invalid_shortcut"),
        }
    }
    if modifiers == MOD_NOREPEAT {
        return Err("invalid_shortcut");
    }
    Ok((modifiers, vk.ok_or("invalid_shortcut")?))
}

enum Task {
    Active(bool),
    Shortcut(String),
    Exit,
}
type Reply = SyncSender<Result<()>>;
type Event = (&'static str, Value);

pub struct DrivingGuard<'a>(&'a Hooks);

impl Drop for DrivingGuard<'_> {
    fn drop(&mut self) {
        self.0.driving.store(false, Ordering::SeqCst);
    }
}

pub struct Hooks {
    tasks: SyncSender<(Task, Reply)>,
    events: Receiver<Event>,
    signal: Arc<AtomicU8>,
    takeover: Arc<AtomicU8>,
    driving: Arc<AtomicBool>,
    held: Held,
    confirm_pending: Arc<AtomicBool>,
    pump_hwnd: Arc<AtomicIsize>,
    worker: Option<JoinHandle<()>>,
}

impl Hooks {
    pub fn new(held: Held) -> Result<Self> {
        let (tasks, rx) = sync_channel(4);
        let (tx, events) = sync_channel(64);
        let signal = Arc::new(AtomicU8::new(0));
        let takeover = Arc::new(AtomicU8::new(0));
        let driving = Arc::new(AtomicBool::new(false));
        let confirm_pending = Arc::new(AtomicBool::new(false));
        let pump_hwnd = Arc::new(AtomicIsize::new(0));
        let state = signal.clone();
        let takeover_slot = takeover.clone();
        let driving_slot = driving.clone();
        let held_for_pump = held.clone();
        let pending = confirm_pending.clone();
        let hwnd_slot = pump_hwnd.clone();
        let worker = thread::Builder::new()
            .name("input-guard".into())
            .spawn(move || unsafe {
                pump(
                    rx,
                    tx,
                    state,
                    takeover_slot,
                    driving_slot,
                    pending,
                    hwnd_slot,
                    held_for_pump,
                )
            })
            .map_err(|_| "takeover_unavailable")?;
        let hooks = Self {
            tasks,
            events,
            signal,
            takeover,
            driving,
            held,
            confirm_pending,
            pump_hwnd,
            worker: Some(worker),
        };
        hooks.active(false)?;
        Ok(hooks)
    }

    pub fn is_driving(&self) -> bool {
        self.driving.load(Ordering::SeqCst) || self.held.has_down()
    }

    pub fn enter_driving(&self) -> DrivingGuard<'_> {
        if !self.is_driving() {
            self.signal.store(0, Ordering::SeqCst);
        }
        self.driving.store(true, Ordering::SeqCst);
        DrivingGuard(self)
    }

    pub fn set_confirm_pending(&self, pending: bool) {
        self.confirm_pending.store(pending, Ordering::SeqCst);
    }

    fn task(&self, task: Task) -> Result<()> {
        let (send, recv) = sync_channel(1);
        self.tasks
            .try_send((task, send))
            .map_err(|_| "takeover_unavailable")?;
        let raw_hwnd = self.pump_hwnd.load(Ordering::SeqCst);
        if raw_hwnd != 0 {
            unsafe {
                let _ = PostMessageW(
                    Some(HWND(raw_hwnd as *mut core::ffi::c_void)),
                    WM_NULL,
                    WPARAM(0),
                    LPARAM(0),
                );
            }
        }
        recv.recv_timeout(Duration::from_millis(300))
            .map_err(|_| "takeover_unavailable")?
    }

    pub fn shortcut(&self, text: &str) -> Result<()> {
        self.task(Task::Shortcut(text.to_owned()))
    }
    pub fn active(&self, on: bool) -> Result<()> {
        self.task(Task::Active(on))
    }
    pub fn check(&self) -> Result<()> {
        if self.worker.as_ref().is_none_or(|t| t.is_finished()) {
            return Err("takeover_unavailable");
        }
        if !self.is_driving() {
            return Ok(());
        }
        match self.signal.load(Ordering::SeqCst) {
            0 => Ok(()),
            ESCAPE => Err("user_stop"),
            _ => Err("user_takeover"),
        }
    }

    pub fn poll(&self) -> Vec<Event> {
        let mut events: Vec<_> = self.events.try_iter().collect();
        let active_signal = if self.is_driving() {
            self.signal.load(Ordering::SeqCst)
        } else {
            self.signal.swap(0, Ordering::SeqCst)
        };
        let mut tk = self.takeover.swap(0, Ordering::SeqCst);
        if matches!(active_signal, KEYBOARD | POINTER | CLICK) {
            tk = tk.max(active_signal);
        }
        if tk != 0 {
            let scope = match tk {
                KEYBOARD => "keyboard",
                POINTER => "pointer",
                CLICK => "click",
                _ => "all",
            };
            events.push(("input.takeover", json!({"scope": scope})));
        } else if events.is_empty() && self.worker.as_ref().is_none_or(|t| t.is_finished()) {
            events.push(("session.revoked", json!({"reason":"takeover_unavailable"})));
        }
        events
    }
}

impl Drop for Hooks {
    fn drop(&mut self) {
        let _ = self.task(Task::Exit);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

unsafe fn pump(
    rx: Receiver<(Task, Reply)>,
    tx: SyncSender<Event>,
    signal: Arc<AtomicU8>,
    takeover: Arc<AtomicU8>,
    driving: Arc<AtomicBool>,
    confirm_pending: Arc<AtomicBool>,
    pump_hwnd: Arc<AtomicIsize>,
    held: Held,
) {
    let Ok(window) = CreateWindowExW(
        WINDOW_EX_STYLE::default(),
        w!("STATIC"),
        w!(""),
        WINDOW_STYLE::default(),
        0,
        0,
        0,
        0,
        Some(HWND_MESSAGE),
        None,
        None,
        None,
    ) else {
        return;
    };
    pump_hwnd.store(window.0 as isize, Ordering::SeqCst);
    SIGNAL.set(Some(signal.clone()));
    TAKEOVER.set(Some(takeover.clone()));
    DRIVING.set(Some(driving.clone()));
    HELD_STATE.set(Some(held.clone()));
    let mut shortcut = None;
    let mut pressed = None;
    let mut esc_down = false;
    let mut id = 0u64;
    let mut hook = None;
    let launch = |action: &str, id: u64| {
        let _ = tx.try_send((
            "launcher.event",
            json!({"action":action,"press_id":id.to_string()}),
        ));
    };
    let mut msg = MSG::default();
    loop {
        let mut exit_pump = false;
        loop {
            match rx.try_recv() {
                Ok((Task::Exit, reply)) => {
                    let _ = reply.send(Ok(()));
                    exit_pump = true;
                    break;
                }
                Err(TryRecvError::Disconnected) => {
                    exit_pump = true;
                    break;
                }
                Err(TryRecvError::Empty) => break,
                Ok((Task::Active(enabled), reply)) => {
                    if let Some(h) = hook.take() {
                        let _ = UnhookWindowsHookEx(h);
                        let _ = register(window, false);
                    }
                    esc_down = false;
                    signal.store(0, Ordering::SeqCst);
                    takeover.store(0, Ordering::SeqCst);
                    let result = if enabled {
                        let mut pt = POINT::default();
                        PREVIOUS.set(None);
                        ANCHOR.set(GetCursorPos(&mut pt).ok().map(|_| pt));
                        register(window, true).and_then(|_| {
                            let h = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse), None, 0).map_err(
                                |_| {
                                    let _ = register(window, false);
                                    "takeover_unavailable"
                                },
                            )?;
                            hook = Some(h);
                            Ok(())
                        })
                    } else {
                        Ok(())
                    };
                    let _ = reply.send(result);
                }
                Ok((Task::Shortcut(text), reply)) => {
                    if shortcut.take().is_some() {
                        let _ = UnregisterHotKey(None, 1);
                    }
                    pressed = None;
                    let result = accelerator(&text).and_then(|(mods, vk)| {
                        RegisterHotKey(None, 1, mods, vk).map_err(|_| "shortcut_conflict")?;
                        shortcut = Some(vk);
                        Ok(())
                    });
                    let _ = reply.send(result);
                }
            }
        }
        if exit_pump {
            break;
        }
        for _ in 0..256 {
            if !PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                break;
            }
            if msg.message == WM_HOTKEY && msg.wParam.0 == 1 && pressed.is_none() {
                id = id.wrapping_add(1);
                pressed = Some((Instant::now(), false));
            } else if msg.message == WM_INPUT && hook.is_some() {
                keyboard(
                    msg.lParam,
                    &mut esc_down,
                    &driving,
                    &held,
                    &signal,
                    &takeover,
                    &confirm_pending,
                    &tx,
                );
            }
            DispatchMessageW(&msg);
        }
        if let (Some(vk), Some((down, long))) = (shortcut, pressed) {
            if GetAsyncKeyState(vk as i32) >= 0 || down.elapsed() > Duration::from_secs(120) {
                launch(if long { "release" } else { "tap" }, id);
                pressed = None;
            } else if !long && down.elapsed() >= Duration::from_millis(350) {
                launch("hold_start", id);
                pressed = Some((down, true));
            }
        }
        if hook.is_some() {
            let mut pt = POINT::default();
            let accessible = GetCursorPos(&mut pt).is_ok();
            let arrived = ANCHOR.get().is_some_and(|p| !moved(p, pt));
            if arrived {
                PREVIOUS.set(None);
            }
            let transitioning = PREVIOUS
                .get()
                .is_some_and(|(old, at)| old == pt && at.elapsed() < Duration::from_millis(50));
            if !accessible || (!arrived && !transitioning) {
                takeover.fetch_max(POINTER, Ordering::SeqCst);
                if driving.load(Ordering::SeqCst) || held.has_down() {
                    signal.fetch_max(POINTER, Ordering::SeqCst);
                }
                if accessible {
                    PREVIOUS.set(None);
                    ANCHOR.set(Some(pt));
                }
            }
            held.watchdog(&signal);
        }
        // Wait on the Win32 thread message queue directly (`QS_ALLINPUT | QS_ALLPOSTMESSAGE`)
        // instead of `mpsc::recv_timeout` so `WH_MOUSE_LL` callbacks, `WM_INPUT`, and `PostMessageW`
        // wake the hook thread in microseconds rather than waiting a 15.6ms Windows timer quantum.
        let delay: u32 = if hook.is_some() { 4 } else { 20 };
        let _ = MsgWaitForMultipleObjects(None, false, delay, QS_ALLINPUT | QS_ALLPOSTMESSAGE);
    }
    pump_hwnd.store(0, Ordering::SeqCst);
    if let Some(h) = hook {
        let _ = UnhookWindowsHookEx(h);
        let _ = register(window, false);
    }
    if shortcut.is_some() {
        let _ = UnregisterHotKey(None, 1);
    }
    let _ = DestroyWindow(window);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn hotkeys_require_real_modifiers_and_one_key() {
        let (mods, vk) = accelerator("Alt+Shift+Space").unwrap();
        assert_eq!(mods, MOD_ALT | MOD_SHIFT | MOD_NOREPEAT);
        assert_eq!(vk, VK_SPACE.0 as u32);
        let (cross_mods, cross_vk) = accelerator("CommandOrControl+Shift+Space").unwrap();
        assert_eq!(cross_mods, MOD_CONTROL | MOD_SHIFT | MOD_NOREPEAT);
        assert_eq!(cross_vk, VK_SPACE.0 as u32);
        for text in ["Space", "Ctrl", "Ctrl+K+L", "Win+L", "Alt+Shift+"] {
            assert!(accelerator(text).is_err());
        }
    }

    #[test]
    fn quiet_zone_is_relative_to_last_known_position_and_clamps_monitor_edges() {
        let anchor = POINT { x: -50, y: 0 };
        assert!(!moved(anchor, POINT { x: -38, y: 12 }));
        assert!(moved(anchor, POINT { x: -37, y: 12 }));
        assert!(moved(anchor, POINT { x: -49, y: -13 }));
        let clamped = clamp_point_to_rect(POINT { x: 1925, y: -4 }, 0, 0, 1920, 1080);
        assert_eq!(clamped, POINT { x: 1919, y: 0 });
    }
}
