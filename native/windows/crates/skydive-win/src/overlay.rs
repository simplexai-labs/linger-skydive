//! Zero-dependency Win32 Layered Click-Through HUD (`UpdateLayeredWindow` + `WDA_EXCLUDEFROMCAPTURE`).
//! Renders virtual AI cursor, vector ink annotations (`ink.draw` / `ink.clear`), floating status
//! capsule (`computer.label.updated` / `say`), and `Tab / Esc` confirmation banner (`confirm.request`),
//! while completely excluding itself from `Windows.Graphics.Capture` and GDI screenshots.
use serde_json::Value;
use std::{
    mem::size_of,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{sync_channel, Receiver, SyncSender},
        Arc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use windows::{
    core::w,
    Win32::{
        Foundation::{COLORREF, POINT, RECT, SIZE},
        Graphics::Gdi::*,
        UI::WindowsAndMessaging::*,
    },
};

const WDA_EXCLUDE_CAPTURE: WINDOW_DISPLAY_AFFINITY = WINDOW_DISPLAY_AFFINITY(0x0000_0011);

enum HudCmd {
    Event(String, Value),
    Cursor(i32, i32),
    Shutdown,
}

#[derive(Clone)]
struct InkItem {
    shape: String,
    rect: [f64; 4],
    points: Vec<[f64; 2]>,
    end: Option<[f64; 2]>,
    color: [u8; 4], // RGBA (non-premultiplied)
    text: Option<String>,
    tool: Option<String>,
    expires_at: Instant,
}

struct ConfirmBanner {
    summary: String,
    deadline: Instant,
}

pub struct HudOverlay {
    tx: SyncSender<HudCmd>,
    excluded: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl HudOverlay {
    pub fn new() -> Self {
        let (tx, rx) = sync_channel::<HudCmd>(64);
        let (ready_tx, ready_rx) = sync_channel::<()>(1);
        let excluded = Arc::new(AtomicBool::new(false));
        let excluded_flag = excluded.clone();
        let worker = thread::Builder::new()
            .name("hud-overlay".into())
            .spawn(move || unsafe { run_hud_loop(rx, excluded_flag, ready_tx) })
            .ok();
        if worker.is_some() {
            let _ = ready_rx.recv_timeout(Duration::from_millis(400));
        }
        Self {
            tx,
            excluded,
            worker,
        }
    }

    pub fn is_excluded_from_capture(&self) -> bool {
        self.excluded.load(Ordering::SeqCst)
    }

    pub fn event(&self, kind: &str, data: &Value) {
        let _ = self.tx.try_send(HudCmd::Event(kind.to_owned(), data.clone()));
    }

    pub fn move_ai_cursor(&self, x: i32, y: i32) {
        let _ = self.tx.try_send(HudCmd::Cursor(x, y));
    }
}

impl Drop for HudOverlay {
    fn drop(&mut self) {
        let _ = self.tx.try_send(HudCmd::Shutdown);
        if let Some(w) = self.worker.take() {
            let _ = w.join();
        }
    }
}

fn parse_css_color(raw: Option<&str>) -> [u8; 4] {
    let Some(s) = raw.map(str::trim) else {
        return [56, 189, 248, 235]; // Skydive cyan
    };
    let lower = s.to_ascii_lowercase();
    if let Some(hex) = lower.strip_prefix('#') {
        if hex.len() == 6 {
            if let (Ok(r), Ok(g), Ok(b)) = (
                u8::from_str_radix(&hex[0..2], 16),
                u8::from_str_radix(&hex[2..4], 16),
                u8::from_str_radix(&hex[4..6], 16),
            ) {
                return [r, g, b, 235];
            }
        } else if hex.len() == 8 {
            if let (Ok(r), Ok(g), Ok(b), Ok(a)) = (
                u8::from_str_radix(&hex[0..2], 16),
                u8::from_str_radix(&hex[2..4], 16),
                u8::from_str_radix(&hex[4..6], 16),
                u8::from_str_radix(&hex[6..8], 16),
            ) {
                return [r, g, b, a];
            }
        }
    }
    match lower.as_str() {
        "red" => [248, 113, 113, 235],
        "green" => [52, 211, 153, 235],
        "yellow" | "amber" | "orange" => [251, 191, 36, 235],
        "blue" => [96, 165, 250, 235],
        "white" => [255, 255, 255, 235],
        _ => [56, 189, 248, 235],
    }
}

#[inline]
fn blend_pixel(buf: &mut [u8], width: usize, height: usize, x: i32, y: i32, rgba: [u8; 4]) {
    if x < 0 || y < 0 || (x as usize) >= width || (y as usize) >= height || rgba[3] == 0 {
        return;
    }
    let idx = ((y as usize) * width + (x as usize)) * 4;
    let sa = rgba[3] as u32;
    let sb = (rgba[2] as u32 * sa) / 255;
    let sg = (rgba[1] as u32 * sa) / 255;
    let sr = (rgba[0] as u32 * sa) / 255;
    let inv = 255 - sa;
    buf[idx] = (sb + (buf[idx] as u32 * inv) / 255).min(255) as u8;
    buf[idx + 1] = (sg + (buf[idx + 1] as u32 * inv) / 255).min(255) as u8;
    buf[idx + 2] = (sr + (buf[idx + 2] as u32 * inv) / 255).min(255) as u8;
    buf[idx + 3] = (sa + (buf[idx + 3] as u32 * inv) / 255).min(255) as u8;
}

fn fill_rounded_rect(
    buf: &mut [u8],
    width: usize,
    height: usize,
    rx: i32,
    ry: i32,
    rw: i32,
    rh: i32,
    radius: i32,
    rgba: [u8; 4],
) {
    if rw <= 0 || rh <= 0 {
        return;
    }
    let r = radius.clamp(0, rw.min(rh) / 2);
    let r2 = r * r;
    let y0 = ry.max(0);
    let y1 = (ry + rh).min(height as i32);
    let x0 = rx.max(0);
    let x1 = (rx + rw).min(width as i32);
    for y in y0..y1 {
        let dy = if y < ry + r {
            (ry + r) - y
        } else if y >= ry + rh - r {
            y - (ry + rh - r - 1)
        } else {
            0
        };
        for x in x0..x1 {
            let dx = if x < rx + r {
                (rx + r) - x
            } else if x >= rx + rw - r {
                x - (rx + rw - r - 1)
            } else {
                0
            };
            if dx * dx + dy * dy <= r2 {
                blend_pixel(buf, width, height, x, y, rgba);
            }
        }
    }
}

fn stroke_rect(
    buf: &mut [u8],
    width: usize,
    height: usize,
    rx: i32,
    ry: i32,
    rw: i32,
    rh: i32,
    thickness: i32,
    rgba: [u8; 4],
) {
    if rw <= 0 || rh <= 0 || thickness <= 0 {
        return;
    }
    for t in 0..thickness {
        for x in (rx - t)..=(rx + rw + t) {
            blend_pixel(buf, width, height, x, ry - t, rgba);
            blend_pixel(buf, width, height, x, ry + rh + t, rgba);
        }
        for y in (ry - t)..=(ry + rh + t) {
            blend_pixel(buf, width, height, rx - t, y, rgba);
            blend_pixel(buf, width, height, rx + rw + t, y, rgba);
        }
    }
}

fn stroke_ellipse(
    buf: &mut [u8],
    width: usize,
    height: usize,
    cx: f64,
    cy: f64,
    rx: f64,
    ry: f64,
    thickness: i32,
    rgba: [u8; 4],
) {
    let steps = ((rx.max(ry) * 6.5) as usize).clamp(48, 720);
    let half = (thickness / 2).max(1);
    for i in 0..steps {
        let theta = (i as f64 / steps as f64) * std::f64::consts::TAU;
        let px = (cx + rx * theta.cos()).round() as i32;
        let py = (cy + ry * theta.sin()).round() as i32;
        for dy in -half..=half {
            for dx in -half..=half {
                if dx * dx + dy * dy <= half * half {
                    blend_pixel(buf, width, height, px + dx, py + dy, rgba);
                }
            }
        }
    }
}

fn stroke_segment(
    buf: &mut [u8],
    width: usize,
    height: usize,
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
    thickness: i32,
    rgba: [u8; 4],
) {
    let dist = ((x1 - x0).hypot(y1 - y0)).ceil() as usize;
    let steps = dist.max(1);
    let half = (thickness / 2).max(1);
    for i in 0..=steps {
        let t = i as f64 / steps as f64;
        let px = (x0 + (x1 - x0) * t).round() as i32;
        let py = (y0 + (y1 - y0) * t).round() as i32;
        for dy in -half..=half {
            for dx in -half..=half {
                if dx * dx + dy * dy <= half * half {
                    blend_pixel(buf, width, height, px + dx, py + dy, rgba);
                }
            }
        }
    }
}

fn draw_virtual_cursor(buf: &mut [u8], width: usize, height: usize, cx: i32, cy: i32) {
    // Subtle cyan halo + crisp 16px pointer arrow
    stroke_ellipse(
        buf,
        width,
        height,
        cx as f64,
        cy as f64,
        12.0,
        12.0,
        2,
        [56, 189, 248, 150],
    );
    for row in 0..15 {
        let span = (row * 10) / 14;
        for col in 0..=span {
            let border = col == 0 || col == span || row == 14;
            let color = if border {
                [15, 23, 42, 245]
            } else {
                [56, 189, 248, 245]
            };
            blend_pixel(buf, width, height, cx + col, cy + row, color);
        }
    }
}

struct TextStamp {
    dc: HDC,
    bmp: HBITMAP,
    old_bmp: HGDIOBJ,
    old_font: HGDIOBJ,
    bits: *mut u8,
    w: i32,
    h: i32,
}

impl TextStamp {
    unsafe fn new(screen_dc: HDC, w: i32, h: i32) -> Option<Self> {
        let dc = CreateCompatibleDC(Some(screen_dc));
        if dc.is_invalid() {
            return None;
        }
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits = std::ptr::null_mut();
        let Ok(bmp) = CreateDIBSection(Some(screen_dc), &info, DIB_RGB_COLORS, &mut bits, None, 0)
        else {
            let _ = DeleteDC(dc);
            return None;
        };
        if bits.is_null() {
            let _ = DeleteObject(HGDIOBJ(bmp.0));
            let _ = DeleteDC(dc);
            return None;
        }
        let old_bmp = SelectObject(dc, HGDIOBJ(bmp.0));
        let gui_font = GetStockObject(DEFAULT_GUI_FONT);
        let old_font = if !gui_font.is_invalid() {
            SelectObject(dc, gui_font)
        } else {
            HGDIOBJ::default()
        };
        let _ = SetBkMode(dc, TRANSPARENT);
        let _ = SetTextColor(dc, COLORREF(0x00FF_FFFF));
        Some(Self {
            dc,
            bmp,
            old_bmp,
            old_font,
            bits: bits.cast(),
            w,
            h,
        })
    }

    /// Renders white GDI text into the offscreen scratch DIB and alpha-blends luminance
    /// onto `dst` at `(dst_x, dst_y)` so premultiplied layered alpha stays 100% crisp.
    unsafe fn draw_onto(
        &mut self,
        dst: &mut [u8],
        dst_w: usize,
        dst_h: usize,
        dst_x: i32,
        dst_y: i32,
        box_w: i32,
        box_h: i32,
        text: &str,
        rgba: [u8; 4],
    ) {
        let bw = box_w.clamp(1, self.w);
        let bh = box_h.clamp(1, self.h);
        let slice = std::slice::from_raw_parts_mut(self.bits, (self.w * self.h * 4) as usize);
        for row in 0..(bh as usize) {
            let start = row * (self.w as usize) * 4;
            slice[start..start + (bw as usize) * 4].fill(0);
        }
        let mut wide: Vec<u16> = text.encode_utf16().collect();
        let mut rc = RECT {
            left: 0,
            top: 0,
            right: bw,
            bottom: bh,
        };
        let _ = DrawTextW(
            self.dc,
            &mut wide,
            &mut rc,
            DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX,
        );
        let _ = GdiFlush();
        for row in 0..(bh as usize) {
            for col in 0..(bw as usize) {
                let p = (row * (self.w as usize) + col) * 4;
                let lum = slice[p].max(slice[p + 1]).max(slice[p + 2]);
                if lum > 8 {
                    let a = ((lum as u32 * rgba[3] as u32) / 255) as u8;
                    blend_pixel(
                        dst,
                        dst_w,
                        dst_h,
                        dst_x + col as i32,
                        dst_y + row as i32,
                        [rgba[0], rgba[1], rgba[2], a],
                    );
                }
            }
        }
    }
}

impl Drop for TextStamp {
    fn drop(&mut self) {
        unsafe {
            if !self.old_font.is_invalid() {
                let _ = SelectObject(self.dc, self.old_font);
            }
            if !self.old_bmp.is_invalid() {
                let _ = SelectObject(self.dc, self.old_bmp);
            }
            let _ = DeleteObject(HGDIOBJ(self.bmp.0));
            let _ = DeleteDC(self.dc);
        }
    }
}

fn render_ink_shape(item: &InkItem, buf: &mut [u8], width: usize, height: usize) {
    match item.shape.as_str() {
        "circle" | "arc" => {
            let cx = item.rect[0] + item.rect[2] * 0.5;
            let cy = item.rect[1] + item.rect[3] * 0.5;
            let rx = (item.rect[2] * 0.5).max(8.0);
            let ry = (item.rect[3] * 0.5).max(8.0);
            stroke_ellipse(buf, width, height, cx, cy, rx, ry, 3, item.color);
        }
        "highlight" | "fill" | "platter" => {
            let mut fill_col = item.color;
            fill_col[3] = 72;
            fill_rounded_rect(
                buf,
                width,
                height,
                item.rect[0].round() as i32,
                item.rect[1].round() as i32,
                item.rect[2].round() as i32,
                item.rect[3].round() as i32,
                8,
                fill_col,
            );
        }
        "polyline" | "ink" if item.points.len() >= 2 => {
            for pair in item.points.windows(2) {
                stroke_segment(
                    buf,
                    width,
                    height,
                    pair[0][0],
                    pair[0][1],
                    pair[1][0],
                    pair[1][1],
                    3,
                    item.color,
                );
            }
        }
        "line" | "arrow" => {
            let end = item
                .end
                .unwrap_or([item.rect[0] + item.rect[2], item.rect[1] + item.rect[3]]);
            stroke_segment(
                buf,
                width,
                height,
                item.rect[0],
                item.rect[1],
                end[0],
                end[1],
                3,
                item.color,
            );
        }
        "label" => {}
        _ => {
            stroke_rect(
                buf,
                width,
                height,
                item.rect[0].round() as i32,
                item.rect[1].round() as i32,
                item.rect[2].round().max(12.0) as i32,
                item.rect[3].round().max(12.0) as i32,
                3,
                item.color,
            );
        }
    }
}

fn resolve_text_pill_style(item: &InkItem) -> (bool, [u8; 4]) {
    let no_bg = item.tool.as_deref() == Some("no_bg");
    let fg = if no_bg {
        item.color
    } else {
        [248, 250, 252, 255]
    };
    (!no_bg, fg)
}

unsafe fn primary_monitor_rect() -> [i32; 4] {
    let mon = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if !mon.is_invalid() && GetMonitorInfoW(mon, &mut info).as_bool() {
        let r = info.rcMonitor;
        [r.left, r.top, (r.right - r.left).max(1), (r.bottom - r.top).max(1)]
    } else {
        [0, 0, 1920, 1080]
    }
}

unsafe fn run_hud_loop(
    rx: Receiver<HudCmd>,
    excluded_flag: Arc<AtomicBool>,
    ready_tx: SyncSender<()>,
) {
    let [mx, my, mw, mh] = primary_monitor_rect();
    let Ok(hwnd) = CreateWindowExW(
        WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
        w!("STATIC"),
        w!("LingerSkydiveHUD"),
        WS_POPUP,
        mx,
        my,
        mw,
        mh,
        None,
        None,
        None,
        None,
    ) else {
        let _ = ready_tx.try_send(());
        return;
    };

    if SetWindowDisplayAffinity(hwnd, WDA_EXCLUDE_CAPTURE).is_ok() {
        let mut readback = 0u32;
        if GetWindowDisplayAffinity(hwnd, &mut readback).is_ok()
            && readback == WDA_EXCLUDE_CAPTURE.0
        {
            excluded_flag.store(true, Ordering::SeqCst);
        }
    }
    let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    let _ = ready_tx.try_send(());

    let screen_dc = GetDC(None);
    if screen_dc.is_invalid() {
        let _ = DestroyWindow(hwnd);
        return;
    }
    let mem_dc = CreateCompatibleDC(Some(screen_dc));
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: mw,
            biHeight: -mh,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut raw_bits = std::ptr::null_mut();
    let Ok(dib) = CreateDIBSection(Some(screen_dc), &info, DIB_RGB_COLORS, &mut raw_bits, None, 0)
    else {
        let _ = DeleteDC(mem_dc);
        let _ = ReleaseDC(None, screen_dc);
        let _ = DestroyWindow(hwnd);
        return;
    };
    let old_obj = SelectObject(mem_dc, HGDIOBJ(dib.0));
    let mut text_stamp = TextStamp::new(screen_dc, 760, 48);

    let width = mw as usize;
    let height = mh as usize;
    let pixel_bytes = width * height * 4;

    let mut visible = true;
    let mut status_state = "idle".to_owned();
    let mut status_label = String::new();
    let mut status_until: Option<Instant> = None;
    let mut ai_cursor: Option<([f64; 2], [f64; 2], Instant)> = None;
    let mut inks: Vec<InkItem> = Vec::new();
    let mut confirm: Option<ConfirmBanner> = None;
    let mut dirty = true;

    let mut msg = MSG::default();
    loop {
        while PeekMessageW(&mut msg, Some(hwnd), 0, 0, PM_REMOVE).as_bool() {
            let _ = DispatchMessageW(&msg);
        }

        let wait_ms = if dirty || ai_cursor.is_some() || !inks.is_empty() || confirm.is_some() {
            16
        } else {
            50
        };

        let mut exit_now = false;
        if let Ok(first_cmd) = rx.recv_timeout(Duration::from_millis(wait_ms)) {
            let mut batch = vec![first_cmd];
            batch.extend(rx.try_iter().take(64));
            for cmd in batch {
                match cmd {
                    HudCmd::Shutdown => {
                        exit_now = true;
                        break;
                    }
                    HudCmd::Cursor(gx, gy) => {
                        let tx = (gx - mx) as f64;
                        let ty = (gy - my) as f64;
                        let cur = ai_cursor.map(|(c, _, _)| c).unwrap_or([tx, ty]);
                        ai_cursor = Some((cur, [tx, ty], Instant::now() + Duration::from_secs(4)));
                        dirty = true;
                    }
                    HudCmd::Event(kind, d) => {
                        dirty = true;
                        match kind.as_str() {
                            "ui.visibility" => {
                                visible = d["visible"].as_bool().unwrap_or(true);
                            }
                            "computer.label.updated" => {
                                status_state = d["state"].as_str().unwrap_or("working").to_owned();
                                status_label = d["label"].as_str().unwrap_or("").to_owned();
                                status_until = if status_state == "idle" && status_label.is_empty() {
                                    None
                                } else {
                                    Some(Instant::now() + Duration::from_secs(10))
                                };
                            }
                            "say" => {
                                if let Some(text) = d["text"].as_str().filter(|s| !s.is_empty()) {
                                    status_state = "speaking".to_owned();
                                    status_label = text.to_owned();
                                    status_until = Some(Instant::now() + Duration::from_secs(8));
                                }
                            }
                            "ink.clear" => {
                                inks.clear();
                            }
                            "ink.draw" => {
                                let shape = d["shape"].as_str().unwrap_or("rect").to_owned();
                                let rect = serde_json::from_value::<[f64; 4]>(d["rect"].clone())
                                    .unwrap_or([0.0, 0.0, 0.0, 0.0]);
                                let points = d["points"]
                                    .as_array()
                                    .map(|arr| {
                                        arr.iter()
                                            .filter_map(|p| {
                                                serde_json::from_value::<[f64; 2]>(p.clone()).ok()
                                            })
                                            .collect::<Vec<_>>()
                                    })
                                    .unwrap_or_default();
                                let end =
                                    serde_json::from_value::<[f64; 2]>(d["end"].clone()).ok();
                                let ttl = d["ttl_ms"].as_u64().unwrap_or(5_000).clamp(250, 60_000);
                                inks.push(InkItem {
                                    shape,
                                    rect: [
                                        rect[0] - mx as f64,
                                        rect[1] - my as f64,
                                        rect[2],
                                        rect[3],
                                    ],
                                    points: points
                                        .into_iter()
                                        .map(|[px, py]| [px - mx as f64, py - my as f64])
                                        .collect(),
                                    end: end.map(|[ex, ey]| [ex - mx as f64, ey - my as f64]),
                                    color: parse_css_color(d["color"].as_str()),
                                    text: d["text"].as_str().map(str::to_owned),
                                    tool: d["tool"].as_str().map(str::to_owned),
                                    expires_at: Instant::now() + Duration::from_millis(ttl),
                                });
                                if inks.len() > 64 {
                                    inks.drain(0..(inks.len() - 64));
                                }
                            }
                            "confirm.request" => {
                                let summary = d["summary"]
                                    .as_str()
                                    .unwrap_or("Confirm high-impact action")
                                    .to_owned();
                                let secs = d["countdown_s"].as_u64().unwrap_or(30).clamp(1, 30);
                                confirm = Some(ConfirmBanner {
                                    summary,
                                    deadline: Instant::now() + Duration::from_secs(secs),
                                });
                            }
                            "confirm.resolved" => {
                                confirm = None;
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
        if exit_now {
            break;
        }

        let now_inst = Instant::now();
        let prev_ink_len = inks.len();
        inks.retain(|item| item.expires_at > now_inst);
        if inks.len() != prev_ink_len {
            dirty = true;
        }
        if status_until.is_some_and(|u| now_inst >= u) {
            status_until = None;
            status_label.clear();
            dirty = true;
        }
        if confirm.as_ref().is_some_and(|c| now_inst >= c.deadline) {
            confirm = None;
            dirty = true;
        }
        if let Some((mut cur, target, until)) = ai_cursor {
            if now_inst >= until {
                ai_cursor = None;
                dirty = true;
            } else {
                let dx = target[0] - cur[0];
                let dy = target[1] - cur[1];
                if dx.hypot(dy) > 0.75 {
                    cur[0] += dx * 0.38;
                    cur[1] += dy * 0.38;
                    ai_cursor = Some((cur, target, until));
                    dirty = true;
                } else if (cur[0] - target[0]).abs() > 0.01 || (cur[1] - target[1]).abs() > 0.01 {
                    ai_cursor = Some((target, target, until));
                    dirty = true;
                }
            }
        }

        if !dirty && confirm.is_none() {
            continue;
        }
        dirty = false;

        let buf = std::slice::from_raw_parts_mut(raw_bits.cast::<u8>(), pixel_bytes);
        buf.fill(0);

        if visible {
            // 1. Vector ink annotations
            for item in &inks {
                render_ink_shape(item, buf, width, height);
                if let (Some(ref txt), Some(ref mut stamp)) = (&item.text, text_stamp.as_mut()) {
                    let pill_w = ((txt.chars().count() as i32) * 11 + 28).clamp(80, 420);
                    let px = (item.rect[0].round() as i32).clamp(8, mw - pill_w - 8);
                    let py = (item.rect[1].round() as i32 - 34).clamp(8, mh - 40);
                    let (draw_bg, fg) = resolve_text_pill_style(item);
                    if draw_bg {
                        fill_rounded_rect(
                            buf,
                            width,
                            height,
                            px,
                            py,
                            pill_w,
                            28,
                            10,
                            [15, 23, 42, 224],
                        );
                    }
                    stamp.draw_onto(buf, width, height, px + 8, py, pill_w - 16, 28, txt, fg);
                }
            }

            // 2. Floating top-center status capsule
            if !status_label.is_empty() {
                let pill_w = ((status_label.chars().count() as i32) * 10 + 64).clamp(180, 560);
                let pill_h = 36;
                let px = (mw - pill_w) / 2;
                let py = 18;
                fill_rounded_rect(buf, width, height, px, py, pill_w, pill_h, 18, [15, 23, 42, 220]);
                let dot_col = match status_state.as_str() {
                    "listening" => [52, 211, 153, 255],
                    "waiting" | "paused" => [251, 191, 36, 255],
                    "error" => [248, 113, 113, 255],
                    _ => [56, 189, 248, 255],
                };
                fill_rounded_rect(buf, width, height, px + 14, py + 13, 10, 10, 5, dot_col);
                if let Some(ref mut stamp) = text_stamp {
                    stamp.draw_onto(
                        buf,
                        width,
                        height,
                        px + 30,
                        py,
                        pill_w - 42,
                        pill_h,
                        &status_label,
                        [241, 245, 249, 255],
                    );
                }
            }

            // 3. Hardware Tab / Esc confirmation banner
            if let Some(ref banner) = confirm {
                let rem = banner
                    .deadline
                    .saturating_duration_since(now_inst)
                    .as_secs()
                    .max(1);
                let line = format!("{}  •  [Tab] Confirm   [Esc] Cancel ({}s)", banner.summary, rem);
                let bw = 680.min(mw - 40);
                let bh = 44;
                let bx = (mw - bw) / 2;
                let by = 64;
                fill_rounded_rect(buf, width, height, bx, by, bw, bh, 14, [24, 24, 27, 238]);
                stroke_rect(buf, width, height, bx, by, bw, bh, 2, [251, 191, 36, 240]);
                if let Some(ref mut stamp) = text_stamp {
                    stamp.draw_onto(
                        buf,
                        width,
                        height,
                        bx + 14,
                        by,
                        bw - 28,
                        bh,
                        &line,
                        [254, 243, 199, 255],
                    );
                }
            }

            // 4. Smooth virtual AI cursor
            if let Some((cur, _, _)) = ai_cursor {
                draw_virtual_cursor(buf, width, height, cur[0].round() as i32, cur[1].round() as i32);
            }
        }

        let pt_dst = POINT { x: mx, y: my };
        let win_size = SIZE { cx: mw, cy: mh };
        let pt_src = POINT { x: 0, y: 0 };
        let blend = BLENDFUNCTION {
            BlendOp: AC_SRC_OVER as u8,
            BlendFlags: 0,
            SourceConstantAlpha: 255,
            AlphaFormat: AC_SRC_ALPHA as u8,
        };
        let _ = UpdateLayeredWindow(
            hwnd,
            None,
            Some(&pt_dst),
            Some(&win_size),
            Some(mem_dc),
            Some(&pt_src),
            COLORREF(0),
            Some(&blend),
            ULW_ALPHA,
        );
    }

    drop(text_stamp);
    if !old_obj.is_invalid() {
        let _ = SelectObject(mem_dc, old_obj);
    }
    let _ = DeleteObject(HGDIOBJ(dib.0));
    let _ = DeleteDC(mem_dc);
    let _ = ReleaseDC(None, screen_dc);
    let _ = DestroyWindow(hwnd);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn css_color_and_premultiplied_pixel_blend_stay_bounded() {
        assert_eq!(parse_css_color(Some("#ff0080")), [255, 0, 128, 235]);
        assert_eq!(parse_css_color(Some("green")), [52, 211, 153, 235]);
        let mut buf = vec![0u8; 8 * 8 * 4];
        fill_rounded_rect(&mut buf, 8, 8, 1, 1, 6, 6, 2, [100, 150, 200, 128]);
        let center = (4 * 8 + 4) * 4;
        assert!(buf[center + 3] > 0);
        // Premultiplied invariant: B, G, R <= A
        assert!(buf[center] <= buf[center + 3]);
        assert!(buf[center + 1] <= buf[center + 3]);
        assert!(buf[center + 2] <= buf[center + 3]);
    }

    #[test]
    fn label_shape_skips_fallback_stroke_rect_and_no_bg_skips_pill_fill() {
        let mut buf = vec![0u8; 64 * 64 * 4];
        let no_bg_label = InkItem {
            shape: "label".to_owned(),
            rect: [20.0, 20.0, 0.0, 0.0],
            points: Vec::new(),
            end: None,
            color: [255, 51, 102, 235],
            text: Some("Caption".to_owned()),
            tool: Some("no_bg".to_owned()),
            expires_at: Instant::now() + Duration::from_secs(5),
        };
        render_ink_shape(&no_bg_label, &mut buf, 64, 64);
        assert!(
            buf.iter().all(|&b| b == 0),
            "label shape must not draw a 12x12 fallback stroke_rect"
        );
        assert_eq!(
            resolve_text_pill_style(&no_bg_label),
            (false, [255, 51, 102, 235])
        );

        let default_label = InkItem {
            tool: None,
            ..no_bg_label
        };
        assert_eq!(
            resolve_text_pill_style(&default_label),
            (true, [248, 250, 252, 255])
        );
    }
}
