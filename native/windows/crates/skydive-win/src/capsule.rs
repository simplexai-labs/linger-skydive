//! Native Windows 11 Interactive Floating Capsule (`LingerSkydiveCapsule`):
//! - Topmost frameless rounded capsule (`DWMWA_WINDOW_CORNER_PREFERENCE = DWMWCP_ROUND`)
//! - Self-excluded from WGC & GDI screen capture (`SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`)
//! - Registered as exempt HWND in `Hooks` so clicking, dragging, or typing never triggers `Takeover`
//! - Native Win32 `EDIT` control with full Windows IME (Chinese Pinyin) composition, `Enter` to send, `Esc` to hide
//! - Interactive `[Drive / Guide]` mode toggle pill, `[Mic]` live voice toggle, `[Send / Stop]` action button, and live status/caption bar
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    mem::size_of,
    sync::{
        atomic::{AtomicBool, AtomicIsize, Ordering},
        mpsc::{sync_channel, Receiver, SyncSender},
        Arc,
    },
    thread::{self, JoinHandle},
    time::Duration,
};
use windows::{
    core::{w, PCWSTR},
    Win32::{
        Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
        Graphics::{
            Dwm::{DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWM_WINDOW_CORNER_PREFERENCE},
            Gdi::*,
        },
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            HiDpi::GetDpiForWindow,
            Input::KeyboardAndMouse::{
                ReleaseCapture, SetActiveWindow, SetCapture, SetFocus, VK_ESCAPE, VK_RETURN,
            },
            WindowsAndMessaging::*,
        },
    },
};

const WDA_EXCLUDE_CAPTURE: WINDOW_DISPLAY_AFFINITY = WINDOW_DISPLAY_AFFINITY(0x0000_0011);
const DWMWCP_ROUND_VAL: DWM_WINDOW_CORNER_PREFERENCE = DWM_WINDOW_CORNER_PREFERENCE(2);
const EM_SETCUEBANNER: u32 = 0x1501;
const WM_CAPSULE_WAKE: u32 = WM_APP + 42;
const EDIT_ID: usize = 1001;

// BGR COLORREF helpers (`0x00BBGGRR`)
const fn rgb(r: u8, g: u8, b: u8) -> COLORREF {
    COLORREF((r as u32) | ((g as u32) << 8) | ((b as u32) << 16))
}

const COL_BG: COLORREF = rgb(15, 23, 42); // Slate-900 #0F172A
const COL_BORDER: COLORREF = rgb(51, 65, 85); // Slate-700 #334155
const COL_INPUT_BG: COLORREF = rgb(30, 41, 59); // Slate-800 #1E293B
const COL_TEXT: COLORREF = rgb(248, 250, 252); // Slate-50
const COL_MUTED: COLORREF = rgb(148, 163, 184); // Slate-400
const COL_DRIVE_BG: COLORREF = rgb(14, 116, 144); // Cyan-700
const COL_GUIDE_BG: COLORREF = rgb(109, 40, 217); // Violet-700
const COL_MIC_ON: COLORREF = rgb(5, 150, 105); // Emerald-600
const COL_MIC_OFF: COLORREF = rgb(51, 65, 85); // Slate-700
const COL_SEND_BG: COLORREF = rgb(56, 189, 248); // Sky-400
const COL_SEND_TEXT: COLORREF = rgb(8, 20, 38);
const COL_STOP_BG: COLORREF = rgb(220, 38, 38); // Red-600
const COL_CLOSE_BG: COLORREF = rgb(30, 41, 59);

pub enum CapsuleCmd {
    Event(String, Value),
    Shutdown,
}

type OutEvent = (&'static str, Value);

#[derive(Clone, Copy, PartialEq, Eq)]
enum HitZone {
    None,
    DragArea,
    ModeBtn,
    CloseBtn,
    MicBtn,
    ActionBtn,
}

struct UiLayout {
    width: i32,
    height: i32,
    mode_rect: RECT,
    close_rect: RECT,
    input_outer: RECT,
    edit_rect: RECT,
    mic_rect: RECT,
    action_rect: RECT,
    status_rect: RECT,
    dot_center: (i32, i32, i32),
}

impl UiLayout {
    fn compute(dpi: u32) -> Self {
        let s = |v: i32| (v * dpi as i32 + 48) / 96;
        let width = s(560);
        let height = s(88);
        let pad = s(12);
        let top_h = s(24);

        let close_w = s(24);
        let close_rect = RECT {
            left: width - pad - close_w,
            top: s(8),
            right: width - pad,
            bottom: s(8) + top_h,
        };
        let mode_w = s(68);
        let mode_rect = RECT {
            left: close_rect.left - s(8) - mode_w,
            top: s(8),
            right: close_rect.left - s(8),
            bottom: s(8) + top_h,
        };
        let dot_r = s(4);
        let dot_cx = pad + dot_r + s(2);
        let dot_cy = s(8) + top_h / 2;
        let status_rect = RECT {
            left: dot_cx + dot_r + s(8),
            top: s(8),
            right: mode_rect.left - s(8),
            bottom: s(8) + top_h,
        };

        let row2_top = s(38);
        let row2_bottom = height - s(10);
        let action_w = s(68);
        let action_rect = RECT {
            left: width - pad - action_w,
            top: row2_top,
            right: width - pad,
            bottom: row2_bottom,
        };
        let mic_w = s(66);
        let mic_rect = RECT {
            left: action_rect.left - s(8) - mic_w,
            top: row2_top,
            right: action_rect.left - s(8),
            bottom: row2_bottom,
        };
        let input_outer = RECT {
            left: pad,
            top: row2_top,
            right: mic_rect.left - s(8),
            bottom: row2_bottom,
        };
        let edit_vpad = s(9);
        let edit_hpad = s(10);
        let edit_rect = RECT {
            left: input_outer.left + edit_hpad,
            top: input_outer.top + edit_vpad,
            right: input_outer.right - edit_hpad,
            bottom: input_outer.bottom - s(7),
        };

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

    fn hit_test(&self, x: i32, y: i32) -> HitZone {
        let pt = POINT { x, y };
        let inside = |r: &RECT| pt.x >= r.left && pt.x < r.right && pt.y >= r.top && pt.y < r.bottom;
        if inside(&self.action_rect) {
            HitZone::ActionBtn
        } else if inside(&self.mic_rect) {
            HitZone::MicBtn
        } else if inside(&self.mode_rect) {
            HitZone::ModeBtn
        } else if inside(&self.close_rect) {
            HitZone::CloseBtn
        } else if inside(&self.input_outer) {
            HitZone::None
        } else {
            HitZone::DragArea
        }
    }
}

struct CapsuleWindowState {
    hwnd: HWND,
    edit_hwnd: HWND,
    orig_edit_proc: WNDPROC,
    edit_brush: HBRUSH,
    font_ui: HFONT,
    font_bold: HFONT,
    dpi: u32,
    layout: UiLayout,
    visible: bool,
    mode: String,
    state: String,
    status_text: String,
    shortcut_hint: String,
    mic_listening: bool,
    working: bool,
    dragging: Option<(POINT, RECT)>,
    out_tx: SyncSender<OutEvent>,
}

thread_local! {
    static CAPSULE_STATE: RefCell<Option<CapsuleWindowState>> = const { RefCell::new(None) };
}

pub struct CapsuleUi {
    cmd_tx: SyncSender<CapsuleCmd>,
    out_rx: Receiver<OutEvent>,
    hwnd_raw: Arc<AtomicIsize>,
    excluded: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl CapsuleUi {
    pub fn new() -> Self {
        let (cmd_tx, cmd_rx) = sync_channel::<CapsuleCmd>(64);
        let (out_tx, out_rx) = sync_channel::<OutEvent>(64);
        let (ready_tx, ready_rx) = sync_channel::<()>(1);
        let hwnd_raw = Arc::new(AtomicIsize::new(0));
        let excluded = Arc::new(AtomicBool::new(false));
        let hwnd_slot = hwnd_raw.clone();
        let excl_slot = excluded.clone();
        let worker = thread::Builder::new()
            .name("capsule-ui".into())
            .spawn(move || unsafe {
                run_capsule_thread(cmd_rx, out_tx, hwnd_slot, excl_slot, ready_tx);
            })
            .ok();
        if worker.is_some() {
            let _ = ready_rx.recv_timeout(Duration::from_millis(500));
        }
        Self {
            cmd_tx,
            out_rx,
            hwnd_raw,
            excluded,
            worker,
        }
    }

    pub fn hwnd(&self) -> isize {
        self.hwnd_raw.load(Ordering::SeqCst)
    }

    pub fn is_excluded_from_capture(&self) -> bool {
        self.excluded.load(Ordering::SeqCst)
    }

    pub fn event(&self, kind: &str, data: &Value) {
        if self
            .cmd_tx
            .try_send(CapsuleCmd::Event(kind.to_owned(), data.clone()))
            .is_ok()
        {
            self.wake_window();
        }
    }

    pub fn poll(&self) -> Vec<OutEvent> {
        self.out_rx.try_iter().collect()
    }

    fn wake_window(&self) {
        let raw = self.hwnd_raw.load(Ordering::SeqCst);
        if raw != 0 {
            unsafe {
                let _ = PostMessageW(
                    Some(HWND(raw as *mut core::ffi::c_void)),
                    WM_CAPSULE_WAKE,
                    WPARAM(0),
                    LPARAM(0),
                );
            }
        }
    }
}

impl Drop for CapsuleUi {
    fn drop(&mut self) {
        let _ = self.cmd_tx.try_send(CapsuleCmd::Shutdown);
        self.wake_window();
        if let Some(w) = self.worker.take() {
            let _ = w.join();
        }
    }
}

unsafe fn create_ui_font(dpi: u32, pt_size: i32, weight: i32) -> HFONT {
    let height = -((pt_size * dpi as i32 + 36) / 72);
    let mut face = [0u16; 32];
    for (dst, src) in face.iter_mut().zip("Microsoft YaHei UI".encode_utf16()) {
        *dst = src;
    }
    CreateFontW(
        height,
        0,
        0,
        0,
        weight,
        0,
        0,
        0,
        DEFAULT_CHARSET,
        OUT_DEFAULT_PRECIS,
        CLIP_DEFAULT_PRECIS,
        CLEARTYPE_QUALITY,
        (DEFAULT_PITCH.0 | FF_DONTCARE.0) as u32,
        PCWSTR(face.as_ptr()),
    )
}

unsafe fn primary_work_area() -> RECT {
    let mut rc = RECT {
        left: 0,
        top: 0,
        right: 1920,
        bottom: 1040,
    };
    let _ = SystemParametersInfoW(
        SPI_GETWORKAREA,
        0,
        Some((&mut rc as *mut RECT).cast()),
        SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
    );
    rc
}

unsafe fn read_edit_text(edit_hwnd: HWND) -> String {
    let len = GetWindowTextLengthW(edit_hwnd);
    if len <= 0 {
        return String::new();
    }
    let mut buf = vec![0u16; (len as usize) + 2];
    let copied = GetWindowTextW(edit_hwnd, &mut buf);
    if copied <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buf[..copied as usize])
        .trim()
        .to_owned()
}

unsafe fn submit_from_state(st: &mut CapsuleWindowState) {
    let text = read_edit_text(st.edit_hwnd);
    if text.is_empty() {
        return;
    }
    let _ = SetWindowTextW(st.edit_hwnd, w!(""));
    st.working = true;
    st.state = "thinking".to_owned();
    st.status_text = format!("Thinking: {text}");
    let _ = st.out_tx.try_send((
        "input.text",
        json!({
            "text": text,
            "source": "typed",
            "mode": st.mode,
        }),
    ));
    let _ = InvalidateRect(Some(st.hwnd), None, false);
}

unsafe fn hide_from_state(st: &mut CapsuleWindowState) {
    if st.visible {
        st.visible = false;
        let _ = ShowWindow(st.hwnd, SW_HIDE);
        let _ = st.out_tx.try_send(("capsule.hidden", json!({})));
    }
}

unsafe extern "system" fn edit_subclass_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if msg == WM_KEYDOWN {
        let vk = wparam.0 as u16;
        if vk == VK_RETURN.0 {
            CAPSULE_STATE.with_borrow_mut(|slot| {
                if let Some(st) = slot.as_mut() {
                    submit_from_state(st);
                }
            });
            return LRESULT(0);
        }
        if vk == VK_ESCAPE.0 {
            CAPSULE_STATE.with_borrow_mut(|slot| {
                if let Some(st) = slot.as_mut() {
                    hide_from_state(st);
                }
            });
            return LRESULT(0);
        }
    } else if msg == WM_CHAR && (wparam.0 as u16 == 13 || wparam.0 as u16 == 27) {
        // Suppress Enter / Esc system ding in single-line EDIT control.
        return LRESULT(0);
    }

    let orig = CAPSULE_STATE.with_borrow(|slot| slot.as_ref().and_then(|s| s.orig_edit_proc));
    if let Some(proc_fn) = orig {
        CallWindowProcW(Some(proc_fn), hwnd, msg, wparam, lparam)
    } else {
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }
}

unsafe fn fill_round_pill(hdc: HDC, rc: RECT, radius: i32, fill: COLORREF, border: Option<COLORREF>) {
    let brush = CreateSolidBrush(fill);
    let pen = CreatePen(
        PS_SOLID,
        1,
        border.unwrap_or(fill),
    );
    let old_b = SelectObject(hdc, HGDIOBJ(brush.0));
    let old_p = SelectObject(hdc, HGDIOBJ(pen.0));
    let _ = RoundRect(hdc, rc.left, rc.top, rc.right, rc.bottom, radius, radius);
    let _ = SelectObject(hdc, old_b);
    let _ = SelectObject(hdc, old_p);
    let _ = DeleteObject(HGDIOBJ(brush.0));
    let _ = DeleteObject(HGDIOBJ(pen.0));
}

unsafe fn draw_centered_text(hdc: HDC, mut rc: RECT, text: &str, color: COLORREF, font: HFONT, left_align: bool) {
    let old_f = SelectObject(hdc, HGDIOBJ(font.0));
    SetBkMode(hdc, TRANSPARENT);
    SetTextColor(hdc, color);
    let mut wide: Vec<u16> = text.encode_utf16().collect();
    let flags = if left_align {
        DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX
    } else {
        DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX
    };
    let _ = DrawTextW(hdc, &mut wide, &mut rc, flags);
    let _ = SelectObject(hdc, old_f);
}

unsafe fn paint_capsule(st: &CapsuleWindowState, hdc: HDC) {
    let w = st.layout.width;
    let h = st.layout.height;
    let mem_dc = CreateCompatibleDC(Some(hdc));
    let bmp = CreateCompatibleBitmap(hdc, w, h);
    let old_bmp = SelectObject(mem_dc, HGDIOBJ(bmp.0));

    let s = |v: i32| (v * st.dpi as i32 + 48) / 96;
    let outer = RECT {
        left: 0,
        top: 0,
        right: w,
        bottom: h,
    };
    fill_round_pill(mem_dc, outer, s(18), COL_BG, Some(COL_BORDER));

    // Status dot
    let (cx, cy, r) = st.layout.dot_center;
    let dot_color = if st.mic_listening {
        rgb(52, 211, 153) // Emerald
    } else {
        match st.state.as_str() {
            "thinking" | "working" => rgb(56, 189, 248), // Sky
            "paused" | "waiting" => rgb(251, 191, 36),   // Amber
            "error" => rgb(248, 113, 113),               // Red
            _ => rgb(148, 163, 184),                     // Slate
        }
    };
    let dot_rc = RECT {
        left: cx - r,
        top: cy - r,
        right: cx + r,
        bottom: cy + r,
    };
    fill_round_pill(mem_dc, dot_rc, r * 2, dot_color, None);

    // Status / live caption text
    let display_status = if !st.status_text.is_empty() {
        st.status_text.as_str()
    } else if st.mic_listening {
        "Listening (24 kHz Live Mic) · Speak or type below"
    } else {
        st.shortcut_hint.as_str()
    };
    draw_centered_text(
        mem_dc,
        st.layout.status_rect,
        display_status,
        if st.status_text.is_empty() && !st.mic_listening {
            COL_MUTED
        } else {
            COL_TEXT
        },
        st.font_ui,
        true,
    );

    // Mode pill ([Drive] / [Guide])
    let is_guide = st.mode == "guide";
    fill_round_pill(
        mem_dc,
        st.layout.mode_rect,
        s(10),
        if is_guide { COL_GUIDE_BG } else { COL_DRIVE_BG },
        None,
    );
    draw_centered_text(
        mem_dc,
        st.layout.mode_rect,
        if is_guide { "Guide" } else { "Drive" },
        COL_TEXT,
        st.font_bold,
        false,
    );

    // Close button (×)
    fill_round_pill(mem_dc, st.layout.close_rect, s(10), COL_CLOSE_BG, Some(COL_BORDER));
    draw_centered_text(mem_dc, st.layout.close_rect, "×", COL_MUTED, st.font_bold, false);

    // Input rounded box container
    fill_round_pill(
        mem_dc,
        st.layout.input_outer,
        s(12),
        COL_INPUT_BG,
        Some(COL_BORDER),
    );

    // Mic toggle button
    fill_round_pill(
        mem_dc,
        st.layout.mic_rect,
        s(12),
        if st.mic_listening { COL_MIC_ON } else { COL_MIC_OFF },
        None,
    );
    draw_centered_text(
        mem_dc,
        st.layout.mic_rect,
        if st.mic_listening { "● 语音中" } else { "🎤 语音" },
        COL_TEXT,
        st.font_bold,
        false,
    );

    // Send / Stop button
    if st.working {
        fill_round_pill(mem_dc, st.layout.action_rect, s(12), COL_STOP_BG, None);
        draw_centered_text(mem_dc, st.layout.action_rect, "停止", COL_TEXT, st.font_bold, false);
    } else {
        fill_round_pill(mem_dc, st.layout.action_rect, s(12), COL_SEND_BG, None);
        draw_centered_text(
            mem_dc,
            st.layout.action_rect,
            "发送",
            COL_SEND_TEXT,
            st.font_bold,
            false,
        );
    }

    let _ = BitBlt(hdc, 0, 0, w, h, Some(mem_dc), 0, 0, SRCCOPY);
    let _ = SelectObject(mem_dc, old_bmp);
    let _ = DeleteObject(HGDIOBJ(bmp.0));
    let _ = DeleteDC(mem_dc);
}

unsafe extern "system" fn capsule_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_ERASEBKGND => LRESULT(1),
        WM_PAINT => {
            let mut ps = PAINTSTRUCT::default();
            let hdc = BeginPaint(hwnd, &mut ps);
            CAPSULE_STATE.with_borrow(|slot| {
                if let Some(st) = slot.as_ref() {
                    paint_capsule(st, hdc);
                }
            });
            let _ = EndPaint(hwnd, &ps);
            LRESULT(0)
        }
        WM_CTLCOLOREDIT => {
            let child_dc = HDC(wparam.0 as *mut core::ffi::c_void);
            SetTextColor(child_dc, COL_TEXT);
            SetBkColor(child_dc, COL_INPUT_BG);
            let brush = CAPSULE_STATE
                .with_borrow(|slot| slot.as_ref().map(|s| s.edit_brush).unwrap_or_default());
            if !brush.is_invalid() {
                LRESULT(brush.0 as isize)
            } else {
                DefWindowProcW(hwnd, msg, wparam, lparam)
            }
        }
        WM_LBUTTONDOWN => {
            let x = (lparam.0 & 0xFFFF) as i16 as i32;
            let y = ((lparam.0 >> 16) & 0xFFFF) as i16 as i32;
            CAPSULE_STATE.with_borrow_mut(|slot| {
                let Some(st) = slot.as_mut() else {
                    return;
                };
                match st.layout.hit_test(x, y) {
                    HitZone::ActionBtn => {
                        if st.working {
                            st.working = false;
                            st.state = "idle".to_owned();
                            st.status_text = "Stopped".to_owned();
                            let _ = st
                                .out_tx
                                .try_send(("ui.action", json!({"action": "stop"})));
                            let _ = InvalidateRect(Some(hwnd), None, false);
                        } else {
                            submit_from_state(st);
                        }
                    }
                    HitZone::MicBtn => {
                        let _ = st.out_tx.try_send(("capsule.toggle_mic", json!({})));
                    }
                    HitZone::ModeBtn => {
                        let _ = st
                            .out_tx
                            .try_send(("ui.action", json!({"action": "toggle_mode"})));
                    }
                    HitZone::CloseBtn => {
                        hide_from_state(st);
                    }
                    HitZone::DragArea => {
                        let mut cur = POINT::default();
                        let mut wr = RECT::default();
                        if GetCursorPos(&mut cur).is_ok() && GetWindowRect(hwnd, &mut wr).is_ok() {
                            st.dragging = Some((cur, wr));
                            let _ = SetCapture(hwnd);
                        }
                    }
                    HitZone::None => {
                        let _ = SetForegroundWindow(hwnd);
                        let _ = SetActiveWindow(hwnd);
                        let _ = SetFocus(Some(st.edit_hwnd));
                    }
                }
            });
            LRESULT(0)
        }
        WM_MOUSEMOVE => {
            CAPSULE_STATE.with_borrow(|slot| {
                if let Some(st) = slot.as_ref() {
                    if let Some((start_pt, start_rc)) = st.dragging {
                        let mut cur = POINT::default();
                        if GetCursorPos(&mut cur).is_ok() {
                            let nx = start_rc.left + (cur.x - start_pt.x);
                            let ny = start_rc.top + (cur.y - start_pt.y);
                            let _ = SetWindowPos(
                                hwnd,
                                Some(HWND_TOPMOST),
                                nx,
                                ny,
                                0,
                                0,
                                SWP_NOSIZE | SWP_NOACTIVATE,
                            );
                        }
                    }
                }
            });
            LRESULT(0)
        }
        WM_LBUTTONUP => {
            CAPSULE_STATE.with_borrow_mut(|slot| {
                if let Some(st) = slot.as_mut() {
                    if st.dragging.take().is_some() {
                        let _ = ReleaseCapture();
                    }
                }
            });
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

unsafe fn apply_capsule_event(st: &mut CapsuleWindowState, kind: &str, d: &Value) {
    match kind {
        "session.created" | "settings.response" => {
            if let Some(m) = d["mode"].as_str() {
                st.mode = m.to_owned();
            }
            if let Some(sc) = d["launcher_shortcut"].as_str() {
                st.shortcut_hint = format!("Linger Skydive · {sc}");
            }
            let _ = InvalidateRect(Some(st.hwnd), None, false);
        }
        "mic.state" => {
            st.mic_listening = d["state"].as_str() == Some("listening");
            let _ = InvalidateRect(Some(st.hwnd), None, false);
        }
        "user.caption" => {
            if let Some(text) = d["text"].as_str().filter(|s| !s.trim().is_empty()) {
                st.status_text = format!("🎙 {text}");
                let _ = InvalidateRect(Some(st.hwnd), None, false);
            }
        }
        "say" => {
            if let Some(text) = d["text"].as_str().filter(|s| !s.trim().is_empty()) {
                st.status_text = text.to_owned();
                let _ = InvalidateRect(Some(st.hwnd), None, false);
            }
        }
        "computer.label.updated" => {
            let new_state = d["state"].as_str().unwrap_or("idle").to_owned();
            st.working = matches!(new_state.as_str(), "thinking" | "working");
            st.state = new_state;
            if let Some(lbl) = d["label"].as_str() {
                st.status_text = lbl.to_owned();
            }
            let _ = InvalidateRect(Some(st.hwnd), None, false);
        }
        "ui.visibility" | "capsule.visibility" => {
            let want_vis = d["visible"].as_bool().unwrap_or(true);
            let want_focus = d["focus_composer"].as_bool().unwrap_or(true)
                && d["open_composer"].as_bool().unwrap_or(true);
            st.visible = want_vis;
            if want_vis {
                let _ = ShowWindow(st.hwnd, SW_SHOW);
                let _ = SetWindowPos(
                    st.hwnd,
                    Some(HWND_TOPMOST),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
                );
                if want_focus {
                    let _ = SetForegroundWindow(st.hwnd);
                    let _ = SetActiveWindow(st.hwnd);
                    let _ = SetFocus(Some(st.edit_hwnd));
                }
                let _ = InvalidateRect(Some(st.hwnd), None, false);
            } else {
                let _ = ShowWindow(st.hwnd, SW_HIDE);
            }
        }
        _ => {}
    }
}

unsafe fn run_capsule_thread(
    cmd_rx: Receiver<CapsuleCmd>,
    out_tx: SyncSender<OutEvent>,
    hwnd_slot: Arc<AtomicIsize>,
    excl_slot: Arc<AtomicBool>,
    ready_tx: SyncSender<()>,
) {
    let hinst = GetModuleHandleW(None).unwrap_or_default();
    let class_name = w!("LingerSkydiveCapsuleWnd");
    let wc = WNDCLASSEXW {
        cbSize: size_of::<WNDCLASSEXW>() as u32,
        style: CS_HREDRAW | CS_VREDRAW,
        lpfnWndProc: Some(capsule_wnd_proc),
        hInstance: hinst.into(),
        hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
        lpszClassName: class_name,
        ..Default::default()
    };
    let _ = RegisterClassExW(&wc);

    let work = primary_work_area();
    let init_layout = UiLayout::compute(96);
    let init_x = work.left + ((work.right - work.left) - init_layout.width) / 2;
    let init_y = (work.bottom - init_layout.height - 28).max(work.top + 20);

    let Ok(hwnd) = CreateWindowExW(
        WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
        class_name,
        w!("Linger Skydive"),
        WS_POPUP | WS_CLIPCHILDREN,
        init_x,
        init_y,
        init_layout.width,
        init_layout.height,
        None,
        None,
        Some(hinst.into()),
        None,
    ) else {
        let _ = ready_tx.try_send(());
        return;
    };

    // Apply DPI-scaled geometry + Windows 11 rounded corners + capture self-exclusion
    let dpi = GetDpiForWindow(hwnd).max(96);
    let layout = UiLayout::compute(dpi);
    let pos_x = work.left + ((work.right - work.left) - layout.width) / 2;
    let pos_y = (work.bottom - layout.height - ((28 * dpi as i32) / 96)).max(work.top + 20);
    let _ = SetWindowPos(
        hwnd,
        Some(HWND_TOPMOST),
        pos_x,
        pos_y,
        layout.width,
        layout.height,
        SWP_NOACTIVATE,
    );

    let corner = DWMWCP_ROUND_VAL;
    if DwmSetWindowAttribute(
        hwnd,
        DWMWA_WINDOW_CORNER_PREFERENCE,
        (&corner as *const DWM_WINDOW_CORNER_PREFERENCE).cast(),
        size_of::<DWM_WINDOW_CORNER_PREFERENCE>() as u32,
    )
    .is_err()
    {
        let rad = (18 * dpi as i32 + 48) / 96;
        let rgn = CreateRoundRectRgn(0, 0, layout.width + 1, layout.height + 1, rad, rad);
        if !rgn.is_invalid() {
            let _ = SetWindowRgn(hwnd, Some(rgn), true);
        }
    }

    if SetWindowDisplayAffinity(hwnd, WDA_EXCLUDE_CAPTURE).is_ok() {
        let mut readback = 0u32;
        if GetWindowDisplayAffinity(hwnd, &mut readback).is_ok()
            && readback == WDA_EXCLUDE_CAPTURE.0
        {
            excl_slot.store(true, Ordering::SeqCst);
        }
    }

    let edit_hwnd = CreateWindowExW(
        WINDOW_EX_STYLE::default(),
        w!("EDIT"),
        w!(""),
        WS_CHILD
            | WS_VISIBLE
            | WINDOW_STYLE(ES_LEFT as u32 | ES_AUTOHSCROLL as u32),
        layout.edit_rect.left,
        layout.edit_rect.top,
        layout.edit_rect.right - layout.edit_rect.left,
        layout.edit_rect.bottom - layout.edit_rect.top,
        Some(hwnd),
        Some(HMENU(EDIT_ID as *mut core::ffi::c_void)),
        Some(hinst.into()),
        None,
    )
    .unwrap_or_default();

    let font_ui = create_ui_font(dpi, 10, FW_NORMAL.0 as i32);
    let font_bold = create_ui_font(dpi, 10, FW_SEMIBOLD.0 as i32);
    let edit_brush = CreateSolidBrush(COL_INPUT_BG);

    let mut orig_edit_proc: WNDPROC = None;
    if !edit_hwnd.is_invalid() {
        SendMessageW(
            edit_hwnd,
            WM_SETFONT,
            Some(WPARAM(font_ui.0 as usize)),
            Some(LPARAM(1)),
        );
        let cue: Vec<u16> = "输入任务或点击右侧语音说话… (Enter 发送)"
            .encode_utf16()
            .chain([0])
            .collect();
        SendMessageW(
            edit_hwnd,
            EM_SETCUEBANNER,
            Some(WPARAM(1)),
            Some(LPARAM(cue.as_ptr() as isize)),
        );
        let prev = SetWindowLongPtrW(
            edit_hwnd,
            GWLP_WNDPROC,
            edit_subclass_proc as *const () as usize as isize,
        );
        if prev != 0 {
            orig_edit_proc = Some(std::mem::transmute::<isize, unsafe extern "system" fn(HWND, u32, WPARAM, LPARAM) -> LRESULT>(prev));
        }
    }

    CAPSULE_STATE.set(Some(CapsuleWindowState {
        hwnd,
        edit_hwnd,
        orig_edit_proc,
        edit_brush,
        font_ui,
        font_bold,
        dpi,
        layout,
        visible: false,
        mode: "drive".to_owned(),
        state: "idle".to_owned(),
        status_text: String::new(),
        shortcut_hint: "Linger Skydive · Ctrl+Shift+Space".to_owned(),
        mic_listening: false,
        working: false,
        dragging: None,
        out_tx,
    }));

    hwnd_slot.store(hwnd.0 as isize, Ordering::SeqCst);
    let _ = ready_tx.try_send(());

    let mut msg = MSG::default();
    loop {
        let mut exit_loop = false;
        while let Ok(cmd) = cmd_rx.try_recv() {
            match cmd {
                CapsuleCmd::Shutdown => {
                    exit_loop = true;
                    break;
                }
                CapsuleCmd::Event(kind, data) => {
                    CAPSULE_STATE.with_borrow_mut(|slot| {
                        if let Some(st) = slot.as_mut() {
                            apply_capsule_event(st, &kind, &data);
                        }
                    });
                }
            }
        }
        if exit_loop {
            break;
        }

        let ret = GetMessageW(&mut msg, None, 0, 0);
        if ret.0 <= 0 {
            break;
        }
        if msg.message == WM_CAPSULE_WAKE {
            continue;
        }
        let _ = TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }

    hwnd_slot.store(0, Ordering::SeqCst);
    if let Some(st) = CAPSULE_STATE.take() {
        let _ = DestroyWindow(st.hwnd);
        if !st.edit_brush.is_invalid() {
            let _ = DeleteObject(HGDIOBJ(st.edit_brush.0));
        }
        if !st.font_ui.is_invalid() {
            let _ = DeleteObject(HGDIOBJ(st.font_ui.0));
        }
        if !st.font_bold.is_invalid() {
            let _ = DeleteObject(HGDIOBJ(st.font_bold.0));
        }
    }
}
