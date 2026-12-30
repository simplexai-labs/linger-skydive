//! Native Windows 11 Interactive Floating Capsule (`LingerSkydiveCapsule`):
//! - Topmost frameless rounded capsule (`DWMWA_WINDOW_CORNER_PREFERENCE = DWMWCP_ROUND`)
//! - Self-excluded from WGC & GDI screen capture (`SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`)
//! - Registered as exempt HWND in `Hooks` so clicking, dragging, or typing never triggers `Takeover`
//! - Native Win32 `EDIT` control with full Windows & third-party IME composition tracking, `Enter` to send, `Esc` to hide
//! - Interactive `[Drive / Guide]` mode toggle pill, `[Mic]` live voice toggle, `[Send / Stop]` action button, and live status/caption bar
use crate::capsule_state::{CapsuleModel, CapsuleOps, HitZone, PaintModel, RectI32, UiLayout};
use crate::hooks::CapsuleKeys;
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
            Dwm::{
                DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE,
                DWM_WINDOW_CORNER_PREFERENCE,
            },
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

const fn to_win_rect(r: RectI32) -> RECT {
    RECT {
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
    }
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

struct CapsuleWindowState {
    keys: CapsuleKeys,
    hwnd: HWND,
    edit_hwnd: HWND,
    orig_edit_proc: WNDPROC,
    edit_brush: HBRUSH,
    font_ui: HFONT,
    font_bold: HFONT,
    dpi: u32,
    layout: UiLayout,
    model: CapsuleModel,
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
    shutdown: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl CapsuleUi {
    pub fn new(keys: CapsuleKeys) -> Self {
        let (cmd_tx, cmd_rx) = sync_channel::<CapsuleCmd>(64);
        let (out_tx, out_rx) = sync_channel::<OutEvent>(64);
        let (ready_tx, ready_rx) = sync_channel::<()>(1);
        let hwnd_raw = Arc::new(AtomicIsize::new(0));
        let excluded = Arc::new(AtomicBool::new(false));
        let shutdown = Arc::new(AtomicBool::new(false));
        let hwnd_slot = hwnd_raw.clone();
        let excl_slot = excluded.clone();
        let stop_flag = shutdown.clone();
        let worker = thread::Builder::new()
            .name("capsule-ui".into())
            .spawn(move || unsafe {
                run_capsule_thread(
                    cmd_rx, out_tx, hwnd_slot, excl_slot, stop_flag, ready_tx, keys,
                );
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
            shutdown,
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
        // Set lock-free shutdown flag first so `drop` never deadlocks even if `cmd_tx` is full.
        self.shutdown.store(true, Ordering::SeqCst);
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

unsafe fn apply_round_corners(hwnd: HWND, dpi: u32, layout: UiLayout) {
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
        if !rgn.is_invalid() && SetWindowRgn(hwnd, Some(rgn), true) == 0 {
            let _ = DeleteObject(HGDIOBJ(rgn.0));
        }
    }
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

#[derive(Default)]
struct PendingWin32Ops {
    hwnd: HWND,
    edit_hwnd: HWND,
    clear_edit: bool,
    show: Option<bool>,
    focus_edit: bool,
    invalidate: bool,
    capture: Option<bool>,
    move_to: Option<(i32, i32)>,
}

struct PaintSnapshot {
    layout: UiLayout,
    dpi: u32,
    font_ui: HFONT,
    font_bold: HFONT,
    model: PaintModel,
}

fn translate_model_ops(st: &mut CapsuleWindowState, ops: CapsuleOps) -> PendingWin32Ops {
    if let Some(submitted) = ops.escape {
        st.keys.escape(submitted);
    }
    for ev in ops.out_events {
        let _ = st.out_tx.try_send(ev);
    }
    let release_capture = if ops.clear_drag && st.dragging.take().is_some() {
        Some(false)
    } else {
        None
    };
    PendingWin32Ops {
        hwnd: st.hwnd,
        edit_hwnd: st.edit_hwnd,
        clear_edit: ops.clear_edit,
        show: ops.show,
        focus_edit: ops.focus_edit,
        invalidate: ops.invalidate,
        capture: release_capture,
        move_to: None,
    }
}

/// Executes Win32 windowing calls strictly outside any `CAPSULE_STATE` `RefCell` borrow
/// so synchronous `WndProc` re-entrancy (`WM_SHOWWINDOW`, `WM_SETFOCUS`, `WM_CTLCOLOREDIT`,
/// `WM_COMMAND`, `WM_CAPTURECHANGED`, `WM_PAINT`) can never conflict with an active borrow.
unsafe fn execute_win32_ops(ops: PendingWin32Ops) {
    if ops.clear_edit && !ops.edit_hwnd.is_invalid() {
        let _ = SetWindowTextW(ops.edit_hwnd, w!(""));
    }
    if let Some(vis) = ops.show {
        if vis {
            if ops.focus_edit {
                let _ = ShowWindow(ops.hwnd, SW_SHOW);
                let _ = SetWindowPos(
                    ops.hwnd,
                    Some(HWND_TOPMOST),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
                );
            } else {
                // Honor `focus_composer: false` without stealing foreground focus.
                let _ = ShowWindow(ops.hwnd, SW_SHOWNOACTIVATE);
                let _ = SetWindowPos(
                    ops.hwnd,
                    Some(HWND_TOPMOST),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW | SWP_NOACTIVATE,
                );
            }
        } else {
            let _ = ShowWindow(ops.hwnd, SW_HIDE);
        }
    }
    if ops.focus_edit {
        let _ = SetForegroundWindow(ops.hwnd);
        let _ = SetActiveWindow(ops.hwnd);
        if !ops.edit_hwnd.is_invalid() {
            let _ = SetFocus(Some(ops.edit_hwnd));
        }
    }
    if let Some(cap) = ops.capture {
        if cap {
            let _ = SetCapture(ops.hwnd);
        } else {
            let _ = ReleaseCapture();
        }
    }
    if let Some((nx, ny)) = ops.move_to {
        let _ = SetWindowPos(
            ops.hwnd,
            Some(HWND_TOPMOST),
            nx,
            ny,
            0,
            0,
            SWP_NOSIZE | SWP_NOACTIVATE,
        );
    }
    if ops.invalidate && !ops.hwnd.is_invalid() {
        let _ = InvalidateRect(Some(ops.hwnd), None, false);
    }
}

unsafe fn escape_capsule() {
    let ops = CAPSULE_STATE.with_borrow_mut(|slot| {
        slot.as_mut()
            .map(|st| {
                let ops = st.model.escape();
                translate_model_ops(st, ops)
            })
            .unwrap_or_default()
    });
    execute_win32_ops(ops);
}

unsafe extern "system" fn edit_subclass_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_IME_STARTCOMPOSITION => {
            CAPSULE_STATE.with_borrow_mut(|slot| {
                if let Some(st) = slot.as_mut() {
                    st.model.ime_composing = true;
                    st.keys.composing(true);
                }
            });
        }
        WM_IME_ENDCOMPOSITION => {
            CAPSULE_STATE.with_borrow_mut(|slot| {
                if let Some(st) = slot.as_mut() {
                    st.model.ime_composing = false;
                    st.keys.composing(false);
                }
            });
        }
        WM_KEYDOWN => {
            let ime_active = CAPSULE_STATE
                .with_borrow(|slot| slot.as_ref().is_some_and(|s| s.model.ime_composing));
            if !ime_active {
                let vk = wparam.0 as u16;
                if vk == VK_RETURN.0 {
                    let text = read_edit_text(hwnd);
                    let ops = CAPSULE_STATE.with_borrow_mut(|slot| {
                        slot.as_mut()
                            .map(|st| {
                                let m_ops = st.model.submit_text(text);
                                translate_model_ops(st, m_ops)
                            })
                            .unwrap_or_default()
                    });
                    execute_win32_ops(ops);
                    return LRESULT(0);
                }
                if vk == VK_ESCAPE.0 {
                    if lparam.0 & (1 << 30) == 0 {
                        escape_capsule();
                    }
                    return LRESULT(0);
                }
            }
        }
        WM_CHAR if wparam.0 as u16 == 13 || wparam.0 as u16 == 27 => {
            let ime_active = CAPSULE_STATE
                .with_borrow(|slot| slot.as_ref().is_some_and(|s| s.model.ime_composing));
            if !ime_active {
                // Suppress Enter / Esc system ding in single-line EDIT control.
                return LRESULT(0);
            }
        }
        _ => {}
    }

    let orig = CAPSULE_STATE.with_borrow(|slot| slot.as_ref().and_then(|s| s.orig_edit_proc));
    if let Some(proc_fn) = orig {
        CallWindowProcW(Some(proc_fn), hwnd, msg, wparam, lparam)
    } else {
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }
}

unsafe fn fill_round_pill(
    hdc: HDC,
    rc: RECT,
    radius: i32,
    fill: COLORREF,
    border: Option<COLORREF>,
) {
    let brush = CreateSolidBrush(fill);
    let pen = CreatePen(PS_SOLID, 1, border.unwrap_or(fill));
    let old_b = SelectObject(hdc, HGDIOBJ(brush.0));
    let old_p = SelectObject(hdc, HGDIOBJ(pen.0));
    let _ = RoundRect(hdc, rc.left, rc.top, rc.right, rc.bottom, radius, radius);
    let _ = SelectObject(hdc, old_b);
    let _ = SelectObject(hdc, old_p);
    let _ = DeleteObject(HGDIOBJ(brush.0));
    let _ = DeleteObject(HGDIOBJ(pen.0));
}

unsafe fn draw_centered_text(
    hdc: HDC,
    mut rc: RECT,
    text: &str,
    color: COLORREF,
    font: HFONT,
    left_align: bool,
) {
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

fn snapshot_for_paint(st: &CapsuleWindowState) -> PaintSnapshot {
    PaintSnapshot {
        layout: st.layout,
        dpi: st.dpi,
        font_ui: st.font_ui,
        font_bold: st.font_bold,
        model: st.model.paint_model(),
    }
}

unsafe fn paint_capsule(st: &PaintSnapshot, hdc: HDC) {
    let w = st.layout.width;
    let h = st.layout.height;
    let mem_dc = CreateCompatibleDC(Some(hdc));
    if mem_dc.is_invalid() {
        return;
    }
    let bmp = CreateCompatibleBitmap(hdc, w, h);
    if bmp.is_invalid() {
        let _ = DeleteDC(mem_dc);
        return;
    }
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
    let dot_color = if st.model.mic_listening {
        rgb(52, 211, 153) // Emerald
    } else {
        match st.model.state.as_str() {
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
    draw_centered_text(
        mem_dc,
        to_win_rect(st.layout.status_rect),
        st.model.display_status.as_str(),
        if st.model.muted_status {
            COL_MUTED
        } else {
            COL_TEXT
        },
        st.font_ui,
        true,
    );

    // Mode pill ([Drive] / [Guide])
    fill_round_pill(
        mem_dc,
        to_win_rect(st.layout.mode_rect),
        s(10),
        if st.model.is_guide {
            COL_GUIDE_BG
        } else {
            COL_DRIVE_BG
        },
        None,
    );
    draw_centered_text(
        mem_dc,
        to_win_rect(st.layout.mode_rect),
        if st.model.is_guide { "Guide" } else { "Drive" },
        COL_TEXT,
        st.font_bold,
        false,
    );

    // Close button (×)
    fill_round_pill(
        mem_dc,
        to_win_rect(st.layout.close_rect),
        s(10),
        COL_CLOSE_BG,
        Some(COL_BORDER),
    );
    draw_centered_text(
        mem_dc,
        to_win_rect(st.layout.close_rect),
        "×",
        COL_MUTED,
        st.font_bold,
        false,
    );

    // Input rounded box container
    fill_round_pill(
        mem_dc,
        to_win_rect(st.layout.input_outer),
        s(12),
        COL_INPUT_BG,
        Some(COL_BORDER),
    );

    // Mic toggle button
    fill_round_pill(
        mem_dc,
        to_win_rect(st.layout.mic_rect),
        s(12),
        if st.model.mic_listening {
            COL_MIC_ON
        } else {
            COL_MIC_OFF
        },
        None,
    );
    draw_centered_text(
        mem_dc,
        to_win_rect(st.layout.mic_rect),
        if st.model.mic_listening {
            "● 语音中"
        } else {
            "🎤 语音"
        },
        COL_TEXT,
        st.font_bold,
        false,
    );

    // Send / Stop button
    if st.model.working {
        fill_round_pill(
            mem_dc,
            to_win_rect(st.layout.action_rect),
            s(12),
            COL_STOP_BG,
            None,
        );
        draw_centered_text(
            mem_dc,
            to_win_rect(st.layout.action_rect),
            "停止",
            COL_TEXT,
            st.font_bold,
            false,
        );
    } else {
        fill_round_pill(
            mem_dc,
            to_win_rect(st.layout.action_rect),
            s(12),
            COL_SEND_BG,
            None,
        );
        draw_centered_text(
            mem_dc,
            to_win_rect(st.layout.action_rect),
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
        WM_KEYDOWN if wparam.0 as u16 == VK_ESCAPE.0 && lparam.0 & (1 << 30) == 0 => {
            escape_capsule();
            LRESULT(0)
        }
        WM_PAINT => {
            let mut ps = PAINTSTRUCT::default();
            let hdc = BeginPaint(hwnd, &mut ps);
            let snap = CAPSULE_STATE.with_borrow(|slot| slot.as_ref().map(snapshot_for_paint));
            if let Some(ref s) = snap {
                paint_capsule(s, hdc);
            }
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
        WM_CAPTURECHANGED => {
            CAPSULE_STATE.with_borrow_mut(|slot| {
                if let Some(st) = slot.as_mut() {
                    st.dragging = None;
                }
            });
            LRESULT(0)
        }
        WM_DPICHANGED => {
            let new_dpi = ((wparam.0 & 0xFFFF) as u32).max(96);
            let new_layout = UiLayout::compute(new_dpi);
            let new_font_ui = create_ui_font(new_dpi, 10, FW_NORMAL.0 as i32);
            let new_font_bold = create_ui_font(new_dpi, 10, FW_SEMIBOLD.0 as i32);
            let suggested = if lparam.0 != 0 {
                Some(*(lparam.0 as *const RECT))
            } else {
                None
            };
            let swapped = CAPSULE_STATE.with_borrow_mut(|slot| {
                let st = slot.as_mut()?;
                st.dpi = new_dpi;
                st.layout = new_layout;
                let old_ui = std::mem::replace(&mut st.font_ui, new_font_ui);
                let old_bold = std::mem::replace(&mut st.font_bold, new_font_bold);
                Some((st.edit_hwnd, old_ui, old_bold))
            });
            if let Some((edit_hwnd, old_ui, old_bold)) = swapped {
                if let Some(rc) = suggested {
                    let _ = SetWindowPos(
                        hwnd,
                        Some(HWND_TOPMOST),
                        rc.left,
                        rc.top,
                        new_layout.width,
                        new_layout.height,
                        SWP_NOACTIVATE,
                    );
                } else {
                    let _ = SetWindowPos(
                        hwnd,
                        Some(HWND_TOPMOST),
                        0,
                        0,
                        new_layout.width,
                        new_layout.height,
                        SWP_NOMOVE | SWP_NOACTIVATE,
                    );
                }
                if !edit_hwnd.is_invalid() {
                    let _ = SetWindowPos(
                        edit_hwnd,
                        None,
                        new_layout.edit_rect.left,
                        new_layout.edit_rect.top,
                        new_layout.edit_rect.width(),
                        new_layout.edit_rect.height(),
                        SWP_NOZORDER | SWP_NOACTIVATE,
                    );
                    SendMessageW(
                        edit_hwnd,
                        WM_SETFONT,
                        Some(WPARAM(new_font_ui.0 as usize)),
                        Some(LPARAM(1)),
                    );
                }
                apply_round_corners(hwnd, new_dpi, new_layout);
                if !old_ui.is_invalid() {
                    let _ = DeleteObject(HGDIOBJ(old_ui.0));
                }
                if !old_bold.is_invalid() {
                    let _ = DeleteObject(HGDIOBJ(old_bold.0));
                }
                let _ = InvalidateRect(Some(hwnd), None, false);
            } else {
                if !new_font_ui.is_invalid() {
                    let _ = DeleteObject(HGDIOBJ(new_font_ui.0));
                }
                if !new_font_bold.is_invalid() {
                    let _ = DeleteObject(HGDIOBJ(new_font_bold.0));
                }
            }
            LRESULT(0)
        }
        WM_LBUTTONDOWN => {
            let x = (lparam.0 & 0xFFFF) as i16 as i32;
            let y = ((lparam.0 >> 16) & 0xFFFF) as i16 as i32;
            let (hit, edit_hwnd, is_working) = CAPSULE_STATE.with_borrow(|slot| {
                slot.as_ref()
                    .map(|st| (st.layout.hit_test(x, y), st.edit_hwnd, st.model.working))
                    .unwrap_or((HitZone::None, HWND::default(), false))
            });
            let typed_text =
                if hit == HitZone::ActionBtn && !is_working && !edit_hwnd.is_invalid() {
                    read_edit_text(edit_hwnd)
                } else {
                    String::new()
                };
            let drag_seed = if hit == HitZone::DragArea {
                let mut cur = POINT::default();
                let mut wr = RECT::default();
                if GetCursorPos(&mut cur).is_ok() && GetWindowRect(hwnd, &mut wr).is_ok() {
                    Some((cur, wr))
                } else {
                    None
                }
            } else {
                None
            };

            let ops = CAPSULE_STATE.with_borrow_mut(|slot| {
                let Some(st) = slot.as_mut() else {
                    return PendingWin32Ops::default();
                };
                match hit {
                    HitZone::ActionBtn => {
                        let m_ops = st.model.stop_or_submit(typed_text);
                        translate_model_ops(st, m_ops)
                    }
                    HitZone::MicBtn => {
                        let _ = st.out_tx.try_send(("capsule.toggle_mic", json!({})));
                        PendingWin32Ops::default()
                    }
                    HitZone::ModeBtn => {
                        let _ = st
                            .out_tx
                            .try_send(("ui.action", json!({"action": "toggle_mode"})));
                        PendingWin32Ops::default()
                    }
                    HitZone::CloseBtn => {
                        let m_ops = st.model.hide();
                        translate_model_ops(st, m_ops)
                    }
                    HitZone::DragArea => {
                        if let Some(seed) = drag_seed {
                            st.dragging = Some(seed);
                            PendingWin32Ops {
                                hwnd,
                                capture: Some(true),
                                ..Default::default()
                            }
                        } else {
                            PendingWin32Ops::default()
                        }
                    }
                    HitZone::None => PendingWin32Ops {
                        hwnd,
                        edit_hwnd: st.edit_hwnd,
                        focus_edit: true,
                        ..Default::default()
                    },
                }
            });
            execute_win32_ops(ops);
            LRESULT(0)
        }
        WM_MOUSEMOVE => {
            let drag =
                CAPSULE_STATE.with_borrow(|slot| slot.as_ref().and_then(|st| st.dragging));
            if let Some((start_pt, start_rc)) = drag {
                let mut cur = POINT::default();
                if GetCursorPos(&mut cur).is_ok() {
                    let nx = start_rc.left + (cur.x - start_pt.x);
                    let ny = start_rc.top + (cur.y - start_pt.y);
                    execute_win32_ops(PendingWin32Ops {
                        hwnd,
                        move_to: Some((nx, ny)),
                        ..Default::default()
                    });
                }
            }
            LRESULT(0)
        }
        WM_LBUTTONUP => {
            let release = CAPSULE_STATE.with_borrow_mut(|slot| {
                slot.as_mut()
                    .map(|st| st.dragging.take().is_some())
                    .unwrap_or(false)
            });
            if release {
                execute_win32_ops(PendingWin32Ops {
                    hwnd,
                    capture: Some(false),
                    ..Default::default()
                });
            }
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

unsafe fn run_capsule_thread(
    cmd_rx: Receiver<CapsuleCmd>,
    out_tx: SyncSender<OutEvent>,
    hwnd_slot: Arc<AtomicIsize>,
    excl_slot: Arc<AtomicBool>,
    shutdown: Arc<AtomicBool>,
    ready_tx: SyncSender<()>,
    keys: CapsuleKeys,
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

    apply_round_corners(hwnd, dpi, layout);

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
        WS_CHILD | WS_VISIBLE | WINDOW_STYLE(ES_LEFT as u32 | ES_AUTOHSCROLL as u32),
        layout.edit_rect.left,
        layout.edit_rect.top,
        layout.edit_rect.width(),
        layout.edit_rect.height(),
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
            orig_edit_proc = Some(std::mem::transmute::<
                isize,
                unsafe extern "system" fn(HWND, u32, WPARAM, LPARAM) -> LRESULT,
            >(prev));
        }
    }

    CAPSULE_STATE.set(Some(CapsuleWindowState {
        keys,
        hwnd,
        edit_hwnd,
        orig_edit_proc,
        edit_brush,
        font_ui,
        font_bold,
        dpi,
        layout,
        model: CapsuleModel::default(),
        dragging: None,
        out_tx,
    }));

    hwnd_slot.store(hwnd.0 as isize, Ordering::SeqCst);
    let _ = ready_tx.try_send(());

    let mut msg = MSG::default();
    while !shutdown.load(Ordering::SeqCst) {
        let mut exit_loop = false;
        while let Ok(cmd) = cmd_rx.try_recv() {
            if shutdown.load(Ordering::SeqCst) {
                exit_loop = true;
                break;
            }
            match cmd {
                CapsuleCmd::Shutdown => {
                    exit_loop = true;
                    break;
                }
                CapsuleCmd::Event(kind, data) => {
                    let ops = CAPSULE_STATE.with_borrow_mut(|slot| {
                        slot.as_mut()
                            .map(|st| {
                                let m_ops = st.model.apply_event(&kind, &data);
                                translate_model_ops(st, m_ops)
                            })
                            .unwrap_or_default()
                    });
                    execute_win32_ops(ops);
                }
            }
        }
        if exit_loop || shutdown.load(Ordering::SeqCst) {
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
    // Restore subclassed EDIT WndProc and destroy the Win32 window BEFORE clearing
    // `CAPSULE_STATE` and deleting GDI handles so synchronous teardown messages
    // (`WM_DESTROY`, `WM_NCDESTROY`, `WM_CTLCOLOREDIT`) never observe dangling resources.
    let teardown = CAPSULE_STATE
        .with_borrow(|slot| slot.as_ref().map(|st| (st.hwnd, st.edit_hwnd, st.orig_edit_proc)));
    if let Some((main_hwnd, child_edit, orig_proc)) = teardown {
        if !child_edit.is_invalid() {
            if let Some(proc_fn) = orig_proc {
                let _ = SetWindowLongPtrW(child_edit, GWLP_WNDPROC, proc_fn as usize as isize);
            }
        }
        let _ = DestroyWindow(main_hwnd);
    }
    if let Some(st) = CAPSULE_STATE.take() {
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    fn pack_lparam_xy(x: i32, y: i32) -> LPARAM {
        let lx = (x as i16 as u16 as usize) & 0xFFFF;
        let ly = ((y as i16 as u16 as usize) & 0xFFFF) << 16;
        LPARAM((lx | ly) as isize)
    }

    #[test]
    fn capsule_ui_survives_reentrant_win32_show_focus_paint_click_enter_and_escape() {
        let ui = CapsuleUi::new(CapsuleKeys::default());
        let raw_hwnd = ui.hwnd();
        assert_ne!(raw_hwnd, 0, "CapsuleUi should create a real Win32 HWND");
        let hwnd = HWND(raw_hwnd as *mut core::ffi::c_void);

        // Exercise re-entrant ShowWindow + SetFocus + WM_CTLCOLOREDIT + WM_PAINT path
        ui.event(
            "session.created",
            &json!({"mode": "drive", "launcher_shortcut": "Ctrl+Shift+Space"}),
        );
        ui.event(
            "ui.visibility",
            &json!({"visible": true, "open_composer": true, "focus_composer": true}),
        );
        ui.event("mic.state", &json!({"state": "listening"}));
        thread::sleep(Duration::from_millis(80));

        unsafe {
            assert!(
                IsWindowVisible(hwnd).as_bool(),
                "Capsule HWND must be visible without RefCell re-entrancy panic"
            );
            let _ = UpdateWindow(hwnd);

            let edit_hwnd = FindWindowExW(Some(hwnd), None, w!("EDIT"), None)
                .expect("Capsule child EDIT control exists");
            assert!(!edit_hwnd.is_invalid());

            // During active third-party IME composition, Enter and Escape must pass through
            // instead of prematurely submitting or hiding the capsule.
            let prompt: Vec<u16> = "打开记事本 输入你好"
                .encode_utf16()
                .chain([0])
                .collect();
            let _ = SetWindowTextW(edit_hwnd, PCWSTR(prompt.as_ptr()));
            let _ = SendMessageW(edit_hwnd, WM_IME_STARTCOMPOSITION, Some(WPARAM(0)), Some(LPARAM(0)));
            let _ = SendMessageW(
                edit_hwnd,
                WM_KEYDOWN,
                Some(WPARAM(VK_RETURN.0 as usize)),
                Some(LPARAM(0)),
            );
            let _ = SendMessageW(
                edit_hwnd,
                WM_KEYDOWN,
                Some(WPARAM(VK_ESCAPE.0 as usize)),
                Some(LPARAM(0)),
            );
            assert!(IsWindowVisible(hwnd).as_bool());
            assert_eq!(read_edit_text(edit_hwnd), "打开记事本 输入你好");
            assert!(ui.poll().is_empty());
            let _ = SendMessageW(edit_hwnd, WM_IME_ENDCOMPOSITION, Some(WPARAM(0)), Some(LPARAM(0)));

            // Once IME composition ends, Enter submits cleanly.
            let _ = SendMessageW(
                edit_hwnd,
                WM_KEYDOWN,
                Some(WPARAM(VK_RETURN.0 as usize)),
                Some(LPARAM(0)),
            );
            assert_eq!(read_edit_text(edit_hwnd), "");

            let events = ui.poll();
            assert!(
                events.iter().any(|(k, v)| *k == "input.text"
                    && v["text"] == "打开记事本 输入你好"
                    && v["mode"] == "drive"),
                "Expected input.text event after Enter, got: {events:?}"
            );

            // Click [停止] (ActionBtn while working == true), [Drive/Guide] pill, and [语音] pill
            let dpi = GetDpiForWindow(hwnd).max(96);
            let layout = UiLayout::compute(dpi);
            let click_center = |rc: RectI32| {
                let cx = (rc.left + rc.right) / 2;
                let cy = (rc.top + rc.bottom) / 2;
                let _ = SendMessageW(
                    hwnd,
                    WM_LBUTTONDOWN,
                    Some(WPARAM(1)),
                    Some(pack_lparam_xy(cx, cy)),
                );
                let _ = SendMessageW(
                    hwnd,
                    WM_LBUTTONUP,
                    Some(WPARAM(0)),
                    Some(pack_lparam_xy(cx, cy)),
                );
            };
            click_center(layout.action_rect);
            click_center(layout.mode_rect);
            click_center(layout.mic_rect);

            let btn_events = ui.poll();
            assert!(
                btn_events
                    .iter()
                    .any(|(k, v)| *k == "ui.action" && v["action"] == "stop"),
                "Expected stop action, got: {btn_events:?}"
            );
            assert!(
                btn_events
                    .iter()
                    .any(|(k, v)| *k == "ui.action" && v["action"] == "toggle_mode"),
                "Expected toggle_mode action, got: {btn_events:?}"
            );
            assert!(
                btn_events.iter().any(|(k, _)| *k == "capsule.toggle_mic"),
                "Expected capsule.toggle_mic, got: {btn_events:?}"
            );

            // Verify WM_CAPTURECHANGED clears active drag cleanly without stuck drag state.
            let _ = SendMessageW(
                hwnd,
                WM_LBUTTONDOWN,
                Some(WPARAM(1)),
                Some(pack_lparam_xy(4, 4)),
            );
            let _ = SendMessageW(hwnd, WM_CAPTURECHANGED, Some(WPARAM(0)), Some(LPARAM(0)));

            // Press Escape inside EDIT control -> hides window cleanly without panic
            let _ = SendMessageW(
                edit_hwnd,
                WM_KEYDOWN,
                Some(WPARAM(VK_ESCAPE.0 as usize)),
                Some(LPARAM(0)),
            );
            assert!(!IsWindowVisible(hwnd).as_bool());
            let hide_events = ui.poll();
            assert!(
                hide_events.iter().any(|(k, _)| *k == "capsule.hidden"),
                "Expected capsule.hidden, got: {hide_events:?}"
            );

            // Re-open with focus_composer: false -> shows without stealing focus.
            ui.event(
                "ui.visibility",
                &json!({"visible": true, "open_composer": true, "focus_composer": false}),
            );
            thread::sleep(Duration::from_millis(60));
            assert!(IsWindowVisible(hwnd).as_bool());
        }
    }

    #[test]
    fn capsule_ui_drop_completes_promptly_even_when_command_channel_is_saturated() {
        let ui = CapsuleUi::new(CapsuleKeys::default());
        assert_ne!(ui.hwnd(), 0);
        // Saturate all 64 slots of cmd_tx before immediately dropping.
        for i in 0..80 {
            ui.event("say", &json!({"text": format!("burst-{i}")}));
        }
        let started = Instant::now();
        drop(ui);
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "CapsuleUi::drop must never deadlock when cmd_tx is full"
        );
    }
}
