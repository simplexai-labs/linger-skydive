//! Cross-platform, unit-testable display-clamped window geometry math
//! (`snap`, `scale`, `nudge`, `rect`) plus Win32 `SetWindowPos` execution
//! clamped strictly inside the window's active monitor work area (`rcWork`).

use crate::app_match::{is_protected_identifier, normalize_app_key};
use serde_json::Value;
use skydive_proto::Result;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WindowRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl WindowRect {
    pub fn max_x(self) -> i32 {
        self.x.saturating_add(self.width)
    }

    pub fn max_y(self) -> i32 {
        self.y.saturating_add(self.height)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WindowSnapPosition {
    Left,
    Right,
    Top,
    Bottom,
    Center,
    TopLeft,
    TopRight,
    BottomLeft,
    BottomRight,
    LeftHalf,
    RightHalf,
    TopHalf,
    BottomHalf,
    Maximize,
}

impl WindowSnapPosition {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "left" => Some(Self::Left),
            "right" => Some(Self::Right),
            "top" => Some(Self::Top),
            "bottom" => Some(Self::Bottom),
            "center" => Some(Self::Center),
            "top_left" => Some(Self::TopLeft),
            "top_right" => Some(Self::TopRight),
            "bottom_left" => Some(Self::BottomLeft),
            "bottom_right" => Some(Self::BottomRight),
            "left_half" => Some(Self::LeftHalf),
            "right_half" => Some(Self::RightHalf),
            "top_half" => Some(Self::TopHalf),
            "bottom_half" => Some(Self::BottomHalf),
            "maximize" => Some(Self::Maximize),
            _ => None,
        }
    }

    pub fn is_right_aligned(self) -> bool {
        matches!(
            self,
            Self::Right | Self::TopRight | Self::BottomRight | Self::RightHalf
        )
    }

    pub fn is_bottom_aligned(self) -> bool {
        matches!(
            self,
            Self::Bottom | Self::BottomLeft | Self::BottomRight | Self::BottomHalf
        )
    }

    pub fn is_center_aligned(self) -> bool {
        self == Self::Center
    }

    pub fn preserves_current_size(self) -> bool {
        !matches!(
            self,
            Self::LeftHalf | Self::RightHalf | Self::TopHalf | Self::BottomHalf | Self::Maximize
        )
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WindowNudgeDirection {
    Left,
    Right,
    Up,
    Down,
}

impl WindowNudgeDirection {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "left" => Some(Self::Left),
            "right" => Some(Self::Right),
            "up" => Some(Self::Up),
            "down" => Some(Self::Down),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum WindowGeometryOp {
    Snap(WindowSnapPosition),
    Scale { sx: f64, sy: f64 },
    Nudge { dir: WindowNudgeDirection, percent: f64 },
    Rect(WindowRect),
}

#[derive(Clone, Debug, PartialEq)]
pub struct ParsedWindowCommand {
    pub op: WindowGeometryOp,
    pub app_name: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WindowGeometryTarget {
    pub rect: WindowRect,
    pub changes_size: bool,
    pub shrinks: bool,
}

pub const DEFAULT_MIN_WIDTH: i32 = 160;
pub const DEFAULT_MIN_HEIGHT: i32 = 120;

const PROTECTED_WINDOW_NAMES: &[&str] = &[
    "settings",
    "system settings",
    "windows settings",
    "control panel",
    "task manager",
    "credential manager",
    "windows security",
    "系统设置",
    "控制面板",
];

pub fn is_protected_window_app_name(app: &str) -> bool {
    let norm = normalize_app_key(app);
    if is_protected_identifier(&norm) {
        return true;
    }
    PROTECTED_WINDOW_NAMES.iter().any(|&p| p == norm)
}

pub fn parse_window_command(args: &[Value]) -> Result<ParsedWindowCommand> {
    let raw_op = args
        .first()
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .ok_or("invalid_window_args")?;

    let opt_app = |idx: usize| -> Option<String> {
        args.get(idx)
            .and_then(Value::as_str)
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
    };

    match raw_op.as_str() {
        "snap" => {
            let pos = args
                .get(1)
                .and_then(Value::as_str)
                .and_then(WindowSnapPosition::parse)
                .ok_or("invalid_window_args")?;
            Ok(ParsedWindowCommand {
                op: WindowGeometryOp::Snap(pos),
                app_name: opt_app(2),
            })
        }
        "scale" => {
            let raw_sx = args
                .get(1)
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite() && *v > 0.0)
                .ok_or("invalid_window_args")?;
            let sx = raw_sx.clamp(0.15, 4.0);
            let (sy, app_idx) = match args
                .get(2)
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite() && *v > 0.0)
            {
                Some(raw_sy) => (raw_sy.clamp(0.15, 4.0), 3),
                None => (sx, 2),
            };
            Ok(ParsedWindowCommand {
                op: WindowGeometryOp::Scale { sx, sy },
                app_name: opt_app(app_idx),
            })
        }
        "nudge" => {
            let dir = args
                .get(1)
                .and_then(Value::as_str)
                .and_then(WindowNudgeDirection::parse)
                .ok_or("invalid_window_args")?;
            let (percent, app_idx) = match args
                .get(2)
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite() && *v > 0.0)
            {
                Some(p) => (p.clamp(1.0, 100.0), 3),
                None => (15.0, 2),
            };
            Ok(ParsedWindowCommand {
                op: WindowGeometryOp::Nudge { dir, percent },
                app_name: opt_app(app_idx),
            })
        }
        "rect" => {
            let x = args
                .get(1)
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite())
                .ok_or("invalid_window_args")?
                .round() as i32;
            let y = args
                .get(2)
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite())
                .ok_or("invalid_window_args")?
                .round() as i32;
            let w = args
                .get(3)
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite() && *v > 0.0)
                .ok_or("invalid_window_args")?
                .round() as i32;
            let h = args
                .get(4)
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite() && *v > 0.0)
                .ok_or("invalid_window_args")?
                .round() as i32;
            Ok(ParsedWindowCommand {
                op: WindowGeometryOp::Rect(WindowRect {
                    x,
                    y,
                    width: w,
                    height: h,
                }),
                app_name: opt_app(5),
            })
        }
        other => {
            let pos = WindowSnapPosition::parse(other).ok_or("invalid_window_args")?;
            Ok(ParsedWindowCommand {
                op: WindowGeometryOp::Snap(pos),
                app_name: opt_app(1),
            })
        }
    }
}

pub fn clamp_rect(
    rect: WindowRect,
    visible: WindowRect,
    min_width: i32,
    min_height: i32,
) -> WindowRect {
    let vis_w = visible.width.max(1);
    let vis_h = visible.height.max(1);
    let eff_min_w = min_width.clamp(1, vis_w);
    let eff_min_h = min_height.clamp(1, vis_h);

    let cw = rect.width.clamp(eff_min_w, vis_w);
    let ch = rect.height.clamp(eff_min_h, vis_h);
    let max_x = visible.max_x().saturating_sub(cw).max(visible.x);
    let max_y = visible.max_y().saturating_sub(ch).max(visible.y);
    let cx = rect.x.clamp(visible.x, max_x);
    let cy = rect.y.clamp(visible.y, max_y);
    WindowRect {
        x: cx,
        y: cy,
        width: cw,
        height: ch,
    }
}

pub fn compute_target(
    current: WindowRect,
    visible: WindowRect,
    op: WindowGeometryOp,
) -> WindowGeometryTarget {
    let cur_w = current.width.max(1);
    let cur_h = current.height.max(1);
    let fit_w = cur_w.min(visible.width.max(1));
    let fit_h = cur_h.min(visible.height.max(1));
    let half_w = visible.width.max(1) / 2;
    let half_h = visible.height.max(1) / 2;

    let desired = match op {
        WindowGeometryOp::Snap(pos) => match pos {
            WindowSnapPosition::Left => WindowRect {
                x: visible.x,
                y: current.y,
                width: cur_w,
                height: cur_h,
            },
            WindowSnapPosition::Right => WindowRect {
                x: visible.max_x() - fit_w,
                y: current.y,
                width: cur_w,
                height: cur_h,
            },
            WindowSnapPosition::Top => WindowRect {
                x: current.x,
                y: visible.y,
                width: cur_w,
                height: cur_h,
            },
            WindowSnapPosition::Bottom => WindowRect {
                x: current.x,
                y: visible.max_y() - fit_h,
                width: cur_w,
                height: cur_h,
            },
            WindowSnapPosition::Center => WindowRect {
                x: visible.x + (visible.width - fit_w) / 2,
                y: visible.y + (visible.height - fit_h) / 2,
                width: cur_w,
                height: cur_h,
            },
            WindowSnapPosition::TopLeft => WindowRect {
                x: visible.x,
                y: visible.y,
                width: cur_w,
                height: cur_h,
            },
            WindowSnapPosition::TopRight => WindowRect {
                x: visible.max_x() - fit_w,
                y: visible.y,
                width: cur_w,
                height: cur_h,
            },
            WindowSnapPosition::BottomLeft => WindowRect {
                x: visible.x,
                y: visible.max_y() - fit_h,
                width: cur_w,
                height: cur_h,
            },
            WindowSnapPosition::BottomRight => WindowRect {
                x: visible.max_x() - fit_w,
                y: visible.max_y() - fit_h,
                width: cur_w,
                height: cur_h,
            },
            WindowSnapPosition::LeftHalf => WindowRect {
                x: visible.x,
                y: visible.y,
                width: half_w,
                height: visible.height,
            },
            WindowSnapPosition::RightHalf => WindowRect {
                x: visible.x + half_w,
                y: visible.y,
                width: visible.width - half_w,
                height: visible.height,
            },
            WindowSnapPosition::TopHalf => WindowRect {
                x: visible.x,
                y: visible.y,
                width: visible.width,
                height: half_h,
            },
            WindowSnapPosition::BottomHalf => WindowRect {
                x: visible.x,
                y: visible.y + half_h,
                width: visible.width,
                height: visible.height - half_h,
            },
            WindowSnapPosition::Maximize => visible,
        },
        WindowGeometryOp::Scale { sx, sy } => {
            let sx = sx.clamp(0.15, 4.0);
            let sy = sy.clamp(0.15, 4.0);
            let mut raw_w = ((cur_w as f64) * sx).round() as i32;
            let mut raw_h = ((cur_h as f64) * sy).round() as i32;
            if sx < 1.0 {
                raw_w = raw_w.min(cur_w);
            }
            if sy < 1.0 {
                raw_h = raw_h.min(cur_h);
            }
            WindowRect {
                x: current.x,
                y: current.y,
                width: raw_w,
                height: raw_h,
            }
        }
        WindowGeometryOp::Nudge { dir, percent } => {
            let pct = percent.clamp(1.0, 100.0) / 100.0;
            let step_x = ((visible.width as f64) * pct).round() as i32;
            let step_y = ((visible.height as f64) * pct).round() as i32;
            let (dx, dy) = match dir {
                WindowNudgeDirection::Left => (-step_x, 0),
                WindowNudgeDirection::Right => (step_x, 0),
                WindowNudgeDirection::Up => (0, -step_y),
                WindowNudgeDirection::Down => (0, step_y),
            };
            WindowRect {
                x: current.x.saturating_add(dx),
                y: current.y.saturating_add(dy),
                width: cur_w,
                height: cur_h,
            }
        }
        WindowGeometryOp::Rect(r) => r,
    };

    let preserves_size = match op {
        WindowGeometryOp::Snap(pos) => pos.preserves_current_size(),
        WindowGeometryOp::Nudge { .. } => true,
        WindowGeometryOp::Scale { .. } | WindowGeometryOp::Rect(_) => false,
    };
    let eff_min_w = if preserves_size {
        cur_w.min(visible.width.max(1))
    } else {
        DEFAULT_MIN_WIDTH.min(cur_w).min(visible.width.max(1))
    };
    let eff_min_h = if preserves_size {
        cur_h.min(visible.height.max(1))
    } else {
        DEFAULT_MIN_HEIGHT.min(cur_h).min(visible.height.max(1))
    };

    let mut clamped = clamp_rect(desired, visible, eff_min_w, eff_min_h);
    if let WindowGeometryOp::Scale { sx, sy } = op {
        if sx < 1.0 && clamped.width > cur_w {
            clamped.width = cur_w;
        }
        if sy < 1.0 && clamped.height > cur_h {
            clamped.height = cur_h;
        }
        clamped = clamp_rect(
            clamped,
            visible,
            eff_min_w.min(clamped.width),
            eff_min_h.min(clamped.height),
        );
    }

    let changes_size = (clamped.width - cur_w).abs() >= 1 || (clamped.height - cur_h).abs() >= 1;
    let shrinks = clamped.width < cur_w || clamped.height < cur_h;
    WindowGeometryTarget {
        rect: clamped,
        changes_size,
        shrinks,
    }
}

pub fn reclamp_origin(
    desired_x: i32,
    desired_y: i32,
    actual_w: i32,
    actual_h: i32,
    visible: WindowRect,
    op: WindowGeometryOp,
) -> (i32, i32) {
    let mut x = desired_x;
    let mut y = desired_y;
    if let WindowGeometryOp::Snap(pos) = op {
        if pos.is_right_aligned() {
            x = visible.max_x().saturating_sub(actual_w);
        } else if pos.is_center_aligned() {
            x = visible.x + (visible.width - actual_w) / 2;
        }
        if pos.is_bottom_aligned() {
            y = visible.max_y().saturating_sub(actual_h);
        } else if pos.is_center_aligned() {
            y = visible.y + (visible.height - actual_h) / 2;
        }
    }
    let max_x = visible.max_x().saturating_sub(actual_w).max(visible.x);
    let max_y = visible.max_y().saturating_sub(actual_h).max(visible.y);
    (x.clamp(visible.x, max_x), y.clamp(visible.y, max_y))
}

#[cfg(windows)]
pub fn execute_window(args: &[Value], unrestricted: bool) -> Result<()> {
    use crate::startup::{
        frame_host_contains_protected_child, owner, protected, query_process_exe_lowercase,
        visible_uncloaked_top_windows,
    };
    use std::mem::size_of;
    use windows::Win32::{
        Foundation::{HWND, RECT},
        Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST},
        UI::WindowsAndMessaging::{
            GetForegroundWindow, GetWindowRect, GetWindowTextW, IsIconic, IsZoomed, SetWindowPos,
            ShowWindow, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER, SW_RESTORE,
        },
    };

    let parsed = parse_window_command(args)?;
    if let Some(ref app) = parsed.app_name {
        if !unrestricted {
            return Err("window_restricted");
        }
        if is_protected_window_app_name(app) {
            return Err("protected_app");
        }
    }

    let own_pid = std::process::id();
    let hwnd = unsafe {
        if let Some(ref query) = parsed.app_name {
            let needle = normalize_app_key(query);
            let compact_needle: String = needle.chars().filter(|c| !c.is_whitespace()).collect();
            let mut found = None;
            for candidate in visible_uncloaked_top_windows(0, 64) {
                let Ok(pid) = owner(candidate) else {
                    continue;
                };
                if pid == own_pid {
                    continue;
                }
                let Some(exe) = query_process_exe_lowercase(pid) else {
                    continue;
                };
                if protected(&exe)
                    || (exe == "applicationframehost.exe"
                        && frame_host_contains_protected_child(candidate))
                {
                    continue;
                }
                let stem = exe.trim_end_matches(".exe");
                let mut title_buf = [0u16; 256];
                let len = GetWindowTextW(candidate, &mut title_buf);
                let title = if len > 0 {
                    String::from_utf16_lossy(&title_buf[..len as usize])
                        .trim()
                        .to_ascii_lowercase()
                } else {
                    String::new()
                };
                let stem_norm = normalize_app_key(stem);
                let title_norm = normalize_app_key(&title);
                if stem_norm == needle
                    || stem_norm == compact_needle
                    || title_norm.contains(&needle)
                    || (needle == "google chrome" && stem_norm == "chrome")
                    || (needle == "microsoft edge" && stem_norm == "msedge")
                    || (needle == "calculator"
                        && (stem_norm == "calculatorapp"
                            || stem_norm == "applicationframehost"
                                && (title_norm.contains("calculator") || title_norm.contains("计算器"))))
                {
                    found = Some(candidate);
                    break;
                }
            }
            found.ok_or("window_target_not_found")?
        } else {
            let fg = GetForegroundWindow();
            if fg.is_invalid() {
                return Err("window_target_not_found");
            }
            let pid = owner(fg)?;
            if pid == own_pid {
                return Err("window_target_not_found");
            }
            if let Some(exe) = query_process_exe_lowercase(pid) {
                if protected(&exe)
                    || (exe == "applicationframehost.exe" && frame_host_contains_protected_child(fg))
                {
                    return Err("protected_app");
                }
            }
            fg
        }
    };

    unsafe {
        if IsIconic(hwnd).as_bool()
            || (IsZoomed(hwnd).as_bool()
                && parsed.op != WindowGeometryOp::Snap(WindowSnapPosition::Maximize))
        {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }

        let mut win_rc = RECT::default();
        if GetWindowRect(hwnd, &mut win_rc).is_err() {
            return Err("window_rect_unavailable");
        }
        let mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        if mon.is_invalid() {
            return Err("display_bounds_unavailable");
        }
        let mut mon_info = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(mon, &mut mon_info).as_bool() {
            return Err("display_bounds_unavailable");
        }
        let work = mon_info.rcWork;
        let visible = WindowRect {
            x: work.left,
            y: work.top,
            width: (work.right - work.left).max(1),
            height: (work.bottom - work.top).max(1),
        };
        let current = WindowRect {
            x: win_rc.left,
            y: win_rc.top,
            width: (win_rc.right - win_rc.left).max(1),
            height: (win_rc.bottom - win_rc.top).max(1),
        };
        let target = compute_target(current, visible, parsed.op);
        let flags = if target.changes_size {
            SWP_NOZORDER | SWP_NOACTIVATE
        } else {
            SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOSIZE
        };
        if SetWindowPos(
            hwnd,
            None,
            target.rect.x,
            target.rect.y,
            target.rect.width,
            target.rect.height,
            flags,
        )
        .is_err()
        {
            return Err("window_adjust_failed");
        }

        // Re-read actual size after SetWindowPos and re-clamp position if the app
        // enforced a larger minimum width/height so it never spills off the monitor.
        let mut actual_rc = RECT::default();
        if GetWindowRect(hwnd, &mut actual_rc).is_ok() {
            let actual_w = (actual_rc.right - actual_rc.left).max(1);
            let actual_h = (actual_rc.bottom - actual_rc.top).max(1);
            let (fx, fy) = reclamp_origin(
                target.rect.x,
                target.rect.y,
                actual_w,
                actual_h,
                visible,
                parsed.op,
            );
            if (actual_rc.left - fx).abs() >= 1 || (actual_rc.top - fy).abs() >= 1 {
                let _ = SetWindowPos(
                    hwnd,
                    None,
                    fx,
                    fy,
                    actual_w,
                    actual_h,
                    SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOSIZE,
                );
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn scale_half_strictly_shrinks_and_never_enlarges() {
        let visible = WindowRect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1032,
        };
        let chrome = WindowRect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1032,
        };
        let target = compute_target(chrome, visible, WindowGeometryOp::Scale { sx: 0.5, sy: 0.5 });
        assert!(target.changes_size);
        assert!(target.shrinks);
        assert_eq!(target.rect.width, 960);
        assert_eq!(target.rect.height, 516);
        assert!(target.rect.max_x() <= visible.max_x());
    }

    #[test]
    fn snap_right_and_reclamp_keep_window_inside_current_monitor() {
        let visible = WindowRect {
            x: 0,
            y: 0,
            width: 1470,
            height: 838,
        };
        let chrome = WindowRect {
            x: 100,
            y: 100,
            width: 820,
            height: 500,
        };
        let snap = compute_target(chrome, visible, WindowGeometryOp::Snap(WindowSnapPosition::Right));
        assert!(!snap.changes_size);
        assert_eq!(snap.rect.x, 650);
        assert_eq!(snap.rect.max_x(), 1470);

        let (rx, _) = reclamp_origin(
            1170,
            100,
            500,
            400,
            visible,
            WindowGeometryOp::Snap(WindowSnapPosition::Right),
        );
        assert_eq!(rx, 970);
        assert_eq!(rx + 500, visible.max_x());
    }

    #[test]
    fn parses_window_commands_and_blocks_protected_apps() {
        let cmd = parse_window_command(&[json!("snap"), json!("right"), json!("Google Chrome")]).unwrap();
        assert_eq!(cmd.op, WindowGeometryOp::Snap(WindowSnapPosition::Right));
        assert_eq!(cmd.app_name.as_deref(), Some("Google Chrome"));
        assert!(is_protected_window_app_name("System Settings"));
        assert!(is_protected_window_app_name("Windows Security"));
        assert!(!is_protected_window_app_name("Google Chrome"));
    }
}
