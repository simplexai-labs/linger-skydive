//! Hotkey handling, passive `Tab`/`Esc` guardian & `Esc×2` killswitch listener,
//! and Drive-turn-scoped human takeover detection on a dedicated Win32 message pump.
use crate::{
    input::{key, Held},
    takeover::{
        classify_mouse_message, EscKillswitchDetector, EscapeOutcome, MouseHookAction,
        PointerMoveFilter, ReturnPosition,
    },
};
use serde_json::{json, Value};
use skydive_proto::Result;
use std::{
    cell::RefCell,
    mem::size_of,
    sync::{
        atomic::{AtomicBool, AtomicIsize, AtomicU8, Ordering},
        mpsc::{sync_channel, Receiver, SyncSender, TryRecvError},
        Arc, Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use windows::{
    core::w,
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
        System::Threading::GetCurrentProcessId,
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
const SINGLE_ESCAPE: u8 = 4;
const SUBMITTED_ESCAPE: u8 = 5;
const ESCAPE: u8 = 6;

/// The editor owns IME and submission state. Use the same interrupt latch as
/// raw input so a busy runtime cannot delay the stop or receive two events.
#[derive(Clone, Default)]
pub(crate) struct CapsuleKeys {
    signal: Arc<AtomicU8>,
    composing: Arc<AtomicBool>,
}

impl CapsuleKeys {
    pub fn composing(&self, active: bool) {
        self.composing.store(active, Ordering::SeqCst);
    }

    pub fn escape(&self, submitted: bool) {
        let signal = if submitted {
            SUBMITTED_ESCAPE
        } else {
            SINGLE_ESCAPE
        };
        self.signal.fetch_max(signal, Ordering::SeqCst);
    }
}

fn check_signal(signal: &AtomicU8) -> Result<()> {
    match signal.load(Ordering::SeqCst) {
        0 => Ok(()),
        SINGLE_ESCAPE | SUBMITTED_ESCAPE => Err("user_stop"),
        ESCAPE => Err("escape_killswitch"),
        _ => Err("user_takeover"),
    }
}

struct HookThreadContext {
    signal: Arc<AtomicU8>,
    driving: Arc<AtomicBool>,
    exempt_hwnd: Arc<AtomicIsize>,
    return_pos: Arc<Mutex<ReturnPosition>>,
    return_cancelled: Arc<AtomicBool>,
    held: Held,
    pointer_filter: PointerMoveFilter,
}

thread_local! {
    static HOOK_CTX: RefCell<Option<HookThreadContext>> = const { RefCell::new(None) };
}

unsafe fn is_hwnd_exempt(hwnd: HWND, exempt_raw: isize) -> bool {
    if exempt_raw == 0 || hwnd.0.is_null() {
        return false;
    }
    let mut pid = 0u32;
    if GetWindowThreadProcessId(hwnd, Some(&mut pid)) == 0 || pid != GetCurrentProcessId() {
        return false;
    }
    let exempt = HWND(exempt_raw as *mut core::ffi::c_void);
    hwnd == exempt || GetAncestor(hwnd, GA_ROOT) == exempt
}

/// Fast, in-memory hit test for the exempt native capsule window inside `WH_MOUSE_LL`.
/// Avoids cross-process `WindowFromPoint` calls inside the low-level mouse hook so we can
/// neither be stalled past `LowLevelHooksTimeout` nor spoofed by cross-process owned windows.
/// Also treats active mouse capture on the exempt capsule (`SetCapture` during drag) as exempt
/// so fast drags outrunning `SetWindowPos` never false-trigger `user_takeover`.
unsafe fn is_point_exempt(pt: POINT, exempt_raw: isize) -> bool {
    if exempt_raw == 0 {
        return false;
    }
    let exempt = HWND(exempt_raw as *mut core::ffi::c_void);
    if !IsWindowVisible(exempt).as_bool() {
        return false;
    }
    let mut rc = RECT::default();
    if GetWindowRect(exempt, &mut rc).is_ok()
        && pt.x >= rc.left
        && pt.x < rc.right
        && pt.y >= rc.top
        && pt.y < rc.bottom
    {
        return true;
    }
    let mut pid = 0u32;
    let tid = GetWindowThreadProcessId(exempt, Some(&mut pid));
    if tid != 0 && pid == GetCurrentProcessId() {
        let mut gui = GUITHREADINFO {
            cbSize: size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        if GetGUIThreadInfo(tid, &mut gui).is_ok() && gui.hwndCapture == exempt {
            return true;
        }
    }
    false
}

unsafe fn any_human_mouse_button_down(ai_mouse_mask: u8) -> bool {
    ((ai_mouse_mask & (1 << 0)) == 0 && GetAsyncKeyState(VK_LBUTTON.0 as i32) < 0)
        || ((ai_mouse_mask & (1 << 1)) == 0 && GetAsyncKeyState(VK_RBUTTON.0 as i32) < 0)
        || ((ai_mouse_mask & (1 << 2)) == 0 && GetAsyncKeyState(VK_MBUTTON.0 as i32) < 0)
}

unsafe extern "system" fn mouse(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    if code >= 0 && l.0 != 0 {
        let event = &*(l.0 as *const MSLLHOOKSTRUCT);
        let msg = w.0 as u32;
        if event.flags & LLMHF_INJECTED != 0 && event.dwExtraInfo == TAG {
            // If physical input won the race with a queued synthetic down,
            // discard our own down only. Releases always pass through.
            let aborted = HOOK_CTX.with_borrow(|ctx| {
                ctx.as_ref()
                    .is_some_and(|c| c.signal.load(Ordering::SeqCst) != 0)
            });
            if matches!(msg, WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN) && aborted {
                return LRESULT(1);
            }
            if msg == WM_MOUSEMOVE {
                HOOK_CTX.with_borrow_mut(|ctx| {
                    if let Some(c) = ctx.as_mut() {
                        c.pointer_filter.note_synthetic((event.pt.x, event.pt.y));
                        if let Ok(mut ret) = c.return_pos.try_lock() {
                            ret.sent((event.pt.x, event.pt.y));
                        }
                    }
                });
            }
        } else {
            HOOK_CTX.with_borrow_mut(|ctx| {
                let Some(c) = ctx.as_mut() else {
                    return;
                };
                if !c.driving.load(Ordering::SeqCst) {
                    return;
                }
                let exempt_raw = c.exempt_hwnd.load(Ordering::SeqCst);
                let kind = match classify_mouse_message(msg) {
                    MouseHookAction::Ignore => 0,
                    MouseHookAction::PhysicalClick => {
                        if is_point_exempt(event.pt, exempt_raw) {
                            0
                        } else {
                            CLICK
                        }
                    }
                    MouseHookAction::PointerMove => {
                        if is_point_exempt(event.pt, exempt_raw) {
                            c.pointer_filter.note_synthetic((event.pt.x, event.pt.y));
                            0
                        } else if c.pointer_filter.evaluate_move(
                            (event.pt.x, event.pt.y),
                            any_human_mouse_button_down(c.held.ai_mouse_button_mask()),
                            Instant::now(),
                        ) {
                            POINTER
                        } else {
                            0
                        }
                    }
                };
                if kind != 0 {
                    c.return_cancelled.store(true, Ordering::SeqCst);
                    if let Ok(mut ret) = c.return_pos.try_lock() {
                        ret.cancel();
                    }
                    c.signal.fetch_max(kind, Ordering::SeqCst);
                }
            });
        }
    }
    CallNextHookEx(None, code, w, l)
}

#[allow(clippy::too_many_arguments)]
unsafe fn keyboard(
    l: LPARAM,
    signal: &AtomicU8,
    driving: &AtomicBool,
    confirm_pending: &AtomicBool,
    exempt_hwnd: &AtomicIsize,
    return_pos: &Mutex<ReturnPosition>,
    return_cancelled: &AtomicBool,
    esc_detector: &mut EscKillswitchDetector,
    composing: &AtomicBool,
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
        return;
    }
    let info = data.data.keyboard;
    if info.ExtraInformation == TAG as u32 && data.header.hDevice.is_invalid() {
        return;
    }
    let is_break = info.Flags & RI_KEY_BREAK as u16 != 0;

    if info.VKey == VK_ESCAPE.0 {
        let in_capsule = is_hwnd_exempt(GetForegroundWindow(), exempt_hwnd.load(Ordering::SeqCst));
        if in_capsule && composing.load(Ordering::SeqCst) {
            esc_detector.reset();
            return;
        }
        match esc_detector.on_escape_key(is_break, Instant::now()) {
            EscapeOutcome::Ignored => {}
            EscapeOutcome::SingleEscape => {
                // When our own capsule editor is foregrounded, let its Win32 `WM_KEYDOWN`
                // handle single-Esc so active Chinese/IME composition can cancel pre-edit
                // without prematurely closing the capsule.
                if !in_capsule {
                    confirm_pending.store(false, Ordering::SeqCst);
                    // Interrupt resolution, launch verification and held keys even
                    // while the runtime thread is too busy to poll launcher events.
                    signal.fetch_max(SINGLE_ESCAPE, Ordering::SeqCst);
                }
            }
            EscapeOutcome::DoubleEscapeKillswitch => {
                return_cancelled.store(true, Ordering::SeqCst);
                if let Ok(mut ret) = return_pos.lock() {
                    ret.cancel();
                }
                signal.fetch_max(ESCAPE, Ordering::SeqCst);
            }
        }
        return;
    }

    if is_break {
        return;
    }

    if info.VKey == VK_TAB.0 && confirm_pending.swap(false, Ordering::SeqCst) {
        let _ = tx.try_send(("guardian.key", json!({"key":"tab"})));
        return;
    }

    if !driving.load(Ordering::SeqCst) {
        return;
    }

    let fg = GetForegroundWindow();
    if is_hwnd_exempt(fg, exempt_hwnd.load(Ordering::SeqCst)) {
        return;
    }

    return_cancelled.store(true, Ordering::SeqCst);
    if let Ok(mut ret) = return_pos.lock() {
        ret.cancel();
    }
    signal.fetch_max(KEYBOARD, Ordering::SeqCst);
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

pub fn accelerator(text: &str) -> Result<(HOT_KEY_MODIFIERS, u32)> {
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
    Driving(bool),
    Shortcut(String),
    Exit,
}
type Reply = SyncSender<Result<()>>;
type Event = (&'static str, Value);

pub struct Hooks {
    tasks: SyncSender<(Task, Reply)>,
    events: Receiver<Event>,
    signal: Arc<AtomicU8>,
    composing: Arc<AtomicBool>,
    confirm_pending: Arc<AtomicBool>,
    exempt_hwnd: Arc<AtomicIsize>,
    return_pos: Arc<Mutex<ReturnPosition>>,
    return_cancelled: Arc<AtomicBool>,
    shutdown: Arc<AtomicBool>,
    pump_hwnd: Arc<AtomicIsize>,
    worker: Option<JoinHandle<()>>,
}

impl Hooks {
    pub fn new(held: Held) -> Result<Self> {
        let (tasks, rx) = sync_channel(8);
        let (tx, events) = sync_channel(32);
        let (ready_tx, ready_rx) = sync_channel::<bool>(1);
        let signal = Arc::new(AtomicU8::new(0));
        let composing = Arc::new(AtomicBool::new(false));
        let ime = composing.clone();
        let driving = Arc::new(AtomicBool::new(false));
        let confirm_pending = Arc::new(AtomicBool::new(false));
        let exempt_hwnd = Arc::new(AtomicIsize::new(0));
        let return_pos = Arc::new(Mutex::new(ReturnPosition::default()));
        let return_cancelled = Arc::new(AtomicBool::new(false));
        let shutdown = Arc::new(AtomicBool::new(false));
        let pump_hwnd = Arc::new(AtomicIsize::new(0));
        let state = signal.clone();
        let drv = driving;
        let pending = confirm_pending.clone();
        let exempt = exempt_hwnd.clone();
        let ret = return_pos.clone();
        let ret_cancel = return_cancelled.clone();
        let stop = shutdown.clone();
        let hwnd_slot = pump_hwnd.clone();
        let worker = thread::Builder::new()
            .name("input-guard".into())
            .spawn(move || unsafe {
                pump(
                    rx, tx, ready_tx, state, drv, pending, exempt, ret, ret_cancel, stop,
                    hwnd_slot, held, ime,
                )
            })
            .map_err(|_| "takeover_unavailable")?;
        let hooks = Self {
            tasks,
            events,
            signal,
            composing,
            confirm_pending,
            exempt_hwnd,
            return_pos,
            return_cancelled,
            shutdown,
            pump_hwnd,
            worker: Some(worker),
        };
        // Wait for the message-only pump window to initialize (cold Defender binary scans
        // can delay initial thread/user32 startup past 300ms on first launch).
        match ready_rx.recv_timeout(Duration::from_millis(3000)) {
            Ok(true) => {}
            _ => return Err("takeover_unavailable"),
        }
        hooks.active(false)?;
        Ok(hooks)
    }

    pub fn capsule_keys(&self) -> CapsuleKeys {
        CapsuleKeys {
            signal: self.signal.clone(),
            composing: self.composing.clone(),
        }
    }

    pub fn set_confirm_pending(&self, pending: bool) {
        self.confirm_pending.store(pending, Ordering::SeqCst);
    }

    pub fn set_exempt_hwnd(&self, hwnd: isize) {
        self.exempt_hwnd.store(hwnd, Ordering::SeqCst);
    }

    fn wake_pump(&self) {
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
    }

    fn task(&self, task: Task) -> Result<()> {
        let (send, recv) = sync_channel(1);
        self.tasks
            .try_send((task, send))
            .map_err(|_| "takeover_unavailable")?;
        self.wake_pump();
        recv.recv_timeout(Duration::from_millis(1000))
            .map_err(|_| "takeover_unavailable")?
    }

    pub fn shortcut(&self, text: &str) -> Result<()> {
        self.task(Task::Shortcut(text.to_owned()))
    }

    /// Enables or disables passive session keyboard monitoring (`Tab`/`Esc` guardian
    /// and `Esc×2` killswitch). Does NOT install `WH_MOUSE_LL` or arm mouse/key takeover.
    pub fn active(&self, on: bool) -> Result<()> {
        self.task(Task::Active(on))
    }

    /// Arms or disarms physical mouse/click/keyboard human takeover for an active Drive turn.
    pub fn set_driving(&self, on: bool) -> Result<()> {
        self.task(Task::Driving(on))
    }

    pub fn record_synthetic_delivery(&self, pt: POINT) {
        if let Ok(mut ret) = self.return_pos.lock() {
            ret.sent((pt.x, pt.y));
        }
    }

    pub fn cancel_return_position(&self) {
        self.return_cancelled.store(true, Ordering::SeqCst);
        if let Ok(mut ret) = self.return_pos.lock() {
            ret.cancel();
        }
    }

    /// Disarms Drive takeover hook first (so the warp cannot self-trigger takeover),
    /// then pops the saved pre-drive user cursor position if eligible for restoration.
    pub fn take_return_position(&self, current: Option<(i32, i32)>) -> Option<(i32, i32)> {
        let _ = self.set_driving(false);
        if self.signal.load(Ordering::SeqCst) != 0 || self.return_cancelled.load(Ordering::SeqCst) {
            if let Ok(mut ret) = self.return_pos.lock() {
                ret.cancel();
            }
            return None;
        }
        self.return_pos
            .lock()
            .ok()
            .and_then(|mut ret| ret.take(current))
    }

    pub fn check(&self) -> Result<()> {
        if self.worker.as_ref().is_none_or(|t| t.is_finished()) {
            return Err("takeover_unavailable");
        }
        check_signal(&self.signal)
    }

    pub fn poll(&self) -> Vec<Event> {
        let mut events: Vec<_> = self.events.try_iter().collect();
        let signal = self.signal.swap(0, Ordering::SeqCst);
        if signal != 0 {
            self.return_cancelled.store(true, Ordering::SeqCst);
            if let Ok(mut ret) = self.return_pos.lock() {
                ret.cancel();
            }
            let _ = self.set_driving(false);
            if matches!(signal, SINGLE_ESCAPE | SUBMITTED_ESCAPE) {
                events.push((
                    "launcher.event",
                    json!({"action":"escape","submitted":signal == SUBMITTED_ESCAPE}),
                ));
                return events;
            }
            let scope = match signal {
                KEYBOARD => "keyboard",
                POINTER => "pointer",
                CLICK => "click",
                _ => "all",
            };
            events.push((
                "computer.input.nack",
                json!({
                    "reason": if signal == ESCAPE { "escape_killswitch" } else { "user_takeover" },
                    "scope": scope,
                    "held_released": []
                }),
            ));
        } else if self.worker.as_ref().is_none_or(|t| t.is_finished()) {
            events.push(("session.revoked", json!({"reason":"takeover_unavailable"})));
        }
        events
    }
}

impl Drop for Hooks {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
        let (send, _recv) = sync_channel(1);
        let _ = self.tasks.try_send((Task::Exit, send));
        self.wake_pump();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

#[allow(clippy::too_many_arguments)]
unsafe fn pump(
    rx: Receiver<(Task, Reply)>,
    tx: SyncSender<Event>,
    ready_tx: SyncSender<bool>,
    signal: Arc<AtomicU8>,
    driving: Arc<AtomicBool>,
    confirm_pending: Arc<AtomicBool>,
    exempt_hwnd: Arc<AtomicIsize>,
    return_pos: Arc<Mutex<ReturnPosition>>,
    return_cancelled: Arc<AtomicBool>,
    shutdown: Arc<AtomicBool>,
    pump_hwnd: Arc<AtomicIsize>,
    held: Held,
    composing: Arc<AtomicBool>,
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
        let _ = ready_tx.try_send(false);
        return;
    };
    pump_hwnd.store(window.0 as isize, Ordering::SeqCst);
    HOOK_CTX.set(Some(HookThreadContext {
        signal: signal.clone(),
        driving: driving.clone(),
        exempt_hwnd: exempt_hwnd.clone(),
        return_pos: return_pos.clone(),
        return_cancelled: return_cancelled.clone(),
        held: held.clone(),
        pointer_filter: PointerMoveFilter::default(),
    }));
    let _ = ready_tx.try_send(true);
    let mut shortcut = None;
    let mut pressed = None;
    let mut id = 0u64;
    let mut raw_kb_registered = false;
    let mut mouse_hook: Option<HHOOK> = None;
    let mut esc_detector = EscKillswitchDetector::default();
    let launch = |action: &str, id: u64| {
        let _ = tx.try_send((
            "launcher.event",
            json!({"action":action,"press_id":id.to_string()}),
        ));
    };
    let mut msg = MSG::default();
    while !shutdown.load(Ordering::SeqCst) {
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
                    if !enabled {
                        driving.store(false, Ordering::SeqCst);
                        if let Some(h) = mouse_hook.take() {
                            let _ = UnhookWindowsHookEx(h);
                        }
                        if raw_kb_registered {
                            let _ = register(window, false);
                            raw_kb_registered = false;
                        }
                        return_cancelled.store(true, Ordering::SeqCst);
                        if let Ok(mut ret) = return_pos.lock() {
                            ret.cancel();
                        }
                        HOOK_CTX.with_borrow_mut(|ctx| {
                            if let Some(c) = ctx.as_mut() {
                                c.pointer_filter.reset(None);
                            }
                        });
                        esc_detector.reset();
                        signal.store(0, Ordering::SeqCst);
                        let _ = reply.send(Ok(()));
                    } else {
                        signal.store(0, Ordering::SeqCst);
                        esc_detector.reset();
                        let res = if !raw_kb_registered {
                            register(window, true).map(|_| {
                                raw_kb_registered = true;
                            })
                        } else {
                            Ok(())
                        };
                        let _ = reply.send(res);
                    }
                }
                Ok((Task::Driving(on), reply)) => {
                    if on {
                        if let Err(reason) = check_signal(&signal) {
                            let _ = reply.send(Err(reason));
                            continue;
                        }
                        if mouse_hook.is_some() && driving.load(Ordering::SeqCst) {
                            // Idempotent within an active Drive turn: preserve anchor & ReturnPosition.
                            let _ = reply.send(Ok(()));
                            continue;
                        }
                        let mut pt = POINT::default();
                        let cur = GetCursorPos(&mut pt).ok().map(|_| (pt.x, pt.y));
                        let newly_set = return_pos
                            .lock()
                            .map(|mut ret| ret.begin_if_unset(cur))
                            .unwrap_or(false);
                        if newly_set {
                            return_cancelled.store(false, Ordering::SeqCst);
                        }
                        HOOK_CTX.with_borrow_mut(|ctx| {
                            if let Some(c) = ctx.as_mut() {
                                c.pointer_filter.reset(cur);
                            }
                        });
                        let kb_res = if !raw_kb_registered {
                            register(window, true).map(|_| {
                                raw_kb_registered = true;
                            })
                        } else {
                            Ok(())
                        };
                        let res = kb_res.and_then(|_| {
                            let h = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse), None, 0)
                                .map_err(|_| "takeover_unavailable")?;
                            mouse_hook = Some(h);
                            driving.store(true, Ordering::SeqCst);
                            Ok(())
                        });
                        if res.is_err() && newly_set {
                            return_cancelled.store(true, Ordering::SeqCst);
                            if let Ok(mut ret) = return_pos.lock() {
                                ret.cancel();
                            }
                        }
                        let _ = reply.send(res);
                    } else {
                        driving.store(false, Ordering::SeqCst);
                        if let Some(h) = mouse_hook.take() {
                            let _ = UnhookWindowsHookEx(h);
                        }
                        HOOK_CTX.with_borrow_mut(|ctx| {
                            if let Some(c) = ctx.as_mut() {
                                c.pointer_filter.reset(None);
                            }
                        });
                        let _ = reply.send(Ok(()));
                    }
                }
                Ok((Task::Shortcut(text), reply)) => {
                    if shortcut.take().is_some() {
                        let _ = UnregisterHotKey(None, 1);
                    }
                    pressed = None;
                    let trimmed = text.trim();
                    let result = if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("none") {
                        Ok(())
                    } else {
                        accelerator(trimmed).and_then(|(mods, vk)| {
                            RegisterHotKey(None, 1, mods, vk).map_err(|_| "shortcut_conflict")?;
                            shortcut = Some(vk);
                            Ok(())
                        })
                    };
                    let _ = reply.send(result);
                }
            }
        }
        if exit_pump || shutdown.load(Ordering::SeqCst) {
            break;
        }
        for _ in 0..256 {
            if !PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                break;
            }
            if msg.message == WM_HOTKEY && msg.wParam.0 == 1 && pressed.is_none() {
                id = id.wrapping_add(1);
                pressed = Some((Instant::now(), false));
            } else if msg.message == WM_INPUT && raw_kb_registered {
                keyboard(
                    msg.lParam,
                    &signal,
                    &driving,
                    &confirm_pending,
                    &exempt_hwnd,
                    &return_pos,
                    &return_cancelled,
                    &mut esc_detector,
                    &composing,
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
        // Always supervise held keys/buttons (even after Drive turns finish) so stuck
        // keys or buttons are released promptly on cancellation, timeout, or focus change.
        held.watchdog(&signal);
        let delay: u32 = if mouse_hook.is_some() { 4 } else { 16 };
        let _ = MsgWaitForMultipleObjects(None, false, delay, QS_ALLINPUT | QS_ALLPOSTMESSAGE);
    }
    pump_hwnd.store(0, Ordering::SeqCst);
    driving.store(false, Ordering::SeqCst);
    if let Some(h) = mouse_hook {
        let _ = UnhookWindowsHookEx(h);
    }
    if raw_kb_registered {
        let _ = register(window, false);
    }
    if shortcut.is_some() {
        let _ = UnregisterHotKey(None, 1);
    }
    HOOK_CTX.set(None);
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
    fn hooks_new_waits_for_pump_ready_and_drops_cleanly_without_deadlock() {
        let held = Held::default();
        let hooks = Hooks::new(held).expect("Hooks::new waits for input-guard window ready");
        assert!(hooks.check().is_ok());
        assert_ne!(hooks.pump_hwnd.load(Ordering::SeqCst), 0);
        let started = Instant::now();
        drop(hooks);
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "Hooks::drop must exit promptly without deadlocking"
        );
    }
}
