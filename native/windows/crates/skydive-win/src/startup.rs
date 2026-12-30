//! Session and process checks. Never request elevated access or change the input desktop.
use serde_json::{json, Value};
use skydive_proto::Result;
use std::{
    mem::{size_of, size_of_val},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use windows::{
    core::{PCWSTR, PWSTR},
    Win32::{
        Foundation::{BOOL, CloseHandle, HANDLE, HWND, LPARAM, POINT, RECT},
        Graphics::{Dwm::*, Gdi::*},
        Security::*,
        Storage::Packaging::Appx::GetPackageFamilyName,
        System::{RemoteDesktop::*, StationsAndDesktops::*, Threading::*},
        UI::{HiDpi::*, WindowsAndMessaging::*},
    },
};

#[derive(Clone, Copy, Debug)]
pub struct MonitorEntry {
    pub monitor: HMONITOR,
    pub display_id: u32,
    pub screen: RECT,
    pub rect: [i32; 4],
    pub scale: f64,
    pub is_primary: bool,
}

unsafe extern "system" fn collect_monitor_cb(
    hmon: HMONITOR,
    _hdc: HDC,
    _clip: *mut RECT,
    data: LPARAM,
) -> BOOL {
    if hmon.is_invalid() || data.0 == 0 {
        return BOOL(1);
    }
    let list = &mut *(data.0 as *mut Vec<MonitorEntry>);
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if !GetMonitorInfoW(hmon, &mut info).as_bool() {
        return BOOL(1);
    }
    let r = info.rcMonitor;
    let w = r.right - r.left;
    let h = r.bottom - r.top;
    if w <= 0 || h <= 0 {
        return BOOL(1);
    }
    let mut dpi_x = 96u32;
    let mut dpi_y = 96u32;
    let _ = GetDpiForMonitor(hmon, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y);
    if dpi_x == 0 {
        dpi_x = 96;
    }
    list.push(MonitorEntry {
        monitor: hmon,
        display_id: 0,
        screen: r,
        rect: [r.left, r.top, w, h],
        scale: dpi_x as f64 / 96.0,
        is_primary: (info.dwFlags & MONITORINFOF_PRIMARY) != 0,
    });
    BOOL(1)
}

pub fn enumerate_monitors() -> Vec<MonitorEntry> {
    let mut list: Vec<MonitorEntry> = Vec::with_capacity(4);
    unsafe {
        let ptr = (&mut list as *mut Vec<MonitorEntry>) as isize;
        let _ = EnumDisplayMonitors(None, None, Some(collect_monitor_cb), LPARAM(ptr));
    }
    list.sort_by(|a, b| {
        b.is_primary
            .cmp(&a.is_primary)
            .then_with(|| a.rect[0].cmp(&b.rect[0]))
            .then_with(|| a.rect[1].cmp(&b.rect[1]))
    });
    // Assign deterministic collision-free 1-based display IDs (avoiding 64-bit HMONITOR truncation).
    for (idx, entry) in list.iter_mut().enumerate() {
        entry.display_id = (idx + 1) as u32;
    }
    list
}

pub fn display_id_for_monitor(monitors: &[MonitorEntry], hmon: HMONITOR) -> Option<u32> {
    monitors
        .iter()
        .find(|m| m.monitor == hmon)
        .map(|m| m.display_id)
}

pub fn resolve_monitor_by_display_id(
    monitors: &[MonitorEntry],
    requested_id: u32,
) -> Option<MonitorEntry> {
    if requested_id == 0 {
        return None;
    }
    monitors
        .iter()
        .find(|m| m.display_id == requested_id)
        .copied()
}

static OTHER_DISPLAY_CACHE: OnceLock<Mutex<Option<(Instant, u32, Vec<Value>)>>> = OnceLock::new();

pub fn enumerate_other_display_windows(
    monitors: &[MonitorEntry],
    active_display_id: u32,
) -> Vec<Value> {
    if monitors.len() <= 1 {
        return Vec::new();
    }
    let cache = OTHER_DISPLAY_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(slot) = cache.try_lock() {
        if let Some((at, cached_active, ref cached_wins)) = *slot {
            if cached_active == active_display_id && at.elapsed() <= Duration::from_millis(600) {
                return cached_wins.clone();
            }
        }
    }
    let mut out = Vec::new();
    unsafe {
        for hwnd in visible_uncloaked_top_windows(0, 32) {
            if out.len() >= 12 {
                break;
            }
            let mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
            if mon.is_invalid() {
                continue;
            }
            let Some(mon_id) = display_id_for_monitor(monitors, mon) else {
                continue;
            };
            if mon_id == active_display_id {
                continue;
            }
            let Ok(pid) = owner(hwnd) else {
                continue;
            };
            let Some(exe) = query_process_exe_lowercase(pid) else {
                continue;
            };
            if protected(&exe)
                || (exe == "applicationframehost.exe" && frame_host_contains_protected_child(hwnd))
            {
                continue;
            }
            let mut title_buf = [0u16; 256];
            let len = GetWindowTextW(hwnd, &mut title_buf);
            if len <= 0 {
                continue;
            }
            let title = String::from_utf16_lossy(&title_buf[..len as usize])
                .trim()
                .to_owned();
            if title.is_empty() || title == "Program Manager" {
                continue;
            }
            let app_stem = exe.trim_end_matches(".exe").to_owned();
            if app_stem.is_empty() {
                continue;
            }
            out.push(json!({
                "display_id": mon_id,
                "app": app_stem,
                "title": title,
            }));
        }
    }
    if let Ok(mut slot) = cache.try_lock() {
        *slot = Some((Instant::now(), active_display_id, out.clone()));
    }
    out
}

pub fn init() -> Result<()> {
    unsafe {
        // Services must be refused before querying any display state.
        session(GetCurrentProcessId())?;
        // A manifest may have set this already. Check the effective context in either case.
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        if !AreDpiAwarenessContextsEqual(
            GetThreadDpiAwarenessContext(),
            DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        )
        .as_bool()
        {
            return Err("dpi_unavailable");
        }
        if !default_desktop(
            GetThreadDesktop(GetCurrentThreadId()).map_err(|_| "session_unavailable")?,
        ) {
            return Err("session_unavailable");
        }
    }
    interactive()
}

unsafe fn default_desktop(desk: HDESK) -> bool {
    let mut name = [0u16; 128];
    GetUserObjectInformationW(
        HANDLE(desk.0),
        UOI_NAME,
        Some(name.as_mut_ptr().cast()),
        size_of_val(&name) as u32,
        None,
    )
    .is_ok()
        && String::from_utf16_lossy(
            &name[..name.iter().position(|&x| x == 0).unwrap_or(name.len())],
        )
        .eq_ignore_ascii_case("default")
}

fn session(pid: u32) -> Result<u32> {
    let mut id = 0;
    unsafe { ProcessIdToSessionId(pid, &mut id) }.map_err(|_| "session_unavailable")?;
    if id == 0 {
        Err("session_unavailable")
    } else {
        Ok(id)
    }
}

static INTERACTIVE_CACHE: OnceLock<Mutex<Option<(Instant, Result<()>)>>> = OnceLock::new();

pub fn interactive_cached(max_age: Duration) -> Result<()> {
    let cache = INTERACTIVE_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(slot) = cache.try_lock() {
        if let Some((at, res)) = *slot {
            if at.elapsed() <= max_age {
                return res;
            }
        }
    }
    let res = interactive();
    if let Ok(mut slot) = cache.try_lock() {
        *slot = Some((Instant::now(), res));
    }
    res
}

pub fn interactive() -> Result<()> {
    unsafe {
        let id = session(GetCurrentProcessId())?;
        let mut buf = PWSTR::null();
        let mut len = 0;
        WTSQuerySessionInformationW(None, id, WTSSessionInfoEx, &mut buf, &mut len)
            .map_err(|_| "session_unavailable")?;
        if buf.is_null() {
            return Err("session_unavailable");
        }
        let active = len as usize >= size_of::<WTSINFOEXW>() && {
            let info = buf.0.cast::<WTSINFOEXW>().read_unaligned();
            let state = info.Data.WTSInfoExLevel1;
            info.Level == 1
                && state.SessionId == id
                && state.SessionState == WTSActive
                && state.SessionFlags == WTS_SESSIONSTATE_UNLOCK as i32
        };
        WTSFreeMemory(buf.0.cast());
        if !active {
            return Err("session_unavailable");
        }
        let desk = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS)
            .map_err(|_| "secure_input")?;
        let accessible = default_desktop(desk);
        let _ = CloseDesktop(desk);
        if !accessible {
            return Err("secure_input");
        }
    }
    Ok(())
}

struct Owned(HANDLE);
impl Drop for Owned {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

fn token(process: HANDLE) -> Result<Owned> {
    let mut handle = HANDLE::default();
    unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut handle) }.map_err(|_| "uipi_blocked")?;
    Ok(Owned(handle))
}

fn token_sid(token: &Owned, kind: TOKEN_INFORMATION_CLASS, buf: &mut [usize; 128]) -> Result<PSID> {
    unsafe {
        let mut length = 0;
        GetTokenInformation(
            token.0,
            kind,
            Some(buf.as_mut_ptr().cast()),
            size_of_val(buf) as u32,
            &mut length,
        )
        .map_err(|_| "uipi_blocked")?;
        if (length as usize) < size_of::<SID_AND_ATTRIBUTES>() {
            return Err("uipi_blocked");
        }
        let sid = (*buf.as_ptr().cast::<SID_AND_ATTRIBUTES>()).Sid;
        if sid.0.is_null() || !IsValidSid(sid).as_bool() {
            return Err("uipi_blocked");
        }
        Ok(sid)
    }
}

fn integrity(token: &Owned) -> Result<u32> {
    let mut buf = [0; 128];
    let sid = token_sid(token, TokenIntegrityLevel, &mut buf)?;
    unsafe {
        let index = (*GetSidSubAuthorityCount(sid))
            .checked_sub(1)
            .ok_or("uipi_blocked")?;
        Ok(*GetSidSubAuthority(sid, index.into()))
    }
}

pub fn protected(name: &str) -> bool {
    matches!(
        name,
        "consent.exe"
            | "credentialuibroker.exe"
            | "logonui.exe"
            | "lockapp.exe"
            | "secinit.exe"
            | "smartscreen.exe"
            | "werfaultsecure.exe"
            | "securityhealthhost.exe"
            | "windowssecurity.exe"
            | "sechealthui.exe"
            | "wlrmdr.exe"
            | "1password.exe"
            | "bitwarden.exe"
            | "keepassxc.exe"
            | "keepass.exe"
            | "dashlane.exe"
            | "nordpass.exe"
            | "protonpass.exe"
            | "winlogon.exe"
            | "lsass.exe"
    )
}

pub(crate) unsafe fn query_process_path(pid: u32) -> Option<String> {
    let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
    let owned = Owned(process);
    let mut path = [0u16; 2048];
    let mut len = path.len() as u32;
    QueryFullProcessImageNameW(
        owned.0,
        PROCESS_NAME_FORMAT(0),
        PWSTR(path.as_mut_ptr()),
        &mut len,
    )
    .ok()?;
    String::from_utf16(&path[..len as usize]).ok()
}

pub(crate) unsafe fn query_package_family(pid: u32) -> Option<String> {
    let process = Owned(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?);
    let mut family = [0u16; 256];
    let mut len = family.len() as u32;
    GetPackageFamilyName(process.0, &mut len, Some(PWSTR(family.as_mut_ptr())))
        .ok()
        .ok()?;
    String::from_utf16(family.get(..len.checked_sub(1)? as usize)?).ok()
}

pub(crate) unsafe fn query_process_exe_lowercase(pid: u32) -> Option<String> {
    let full = query_process_path(pid)?;
    let file = full.rsplit('\\').next()?.to_ascii_lowercase();
    if file.is_empty() {
        None
    } else {
        Some(file)
    }
}

pub(crate) unsafe fn window_is_visible_uncloaked(hwnd: HWND) -> bool {
    if hwnd.is_invalid() || !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
        return false;
    }
    let mut cloaked = 0u32;
    if DwmGetWindowAttribute(
        hwnd,
        DWMWA_CLOAKED,
        (&mut cloaked as *mut u32).cast(),
        4,
    )
    .is_ok()
        && cloaked != 0
    {
        return false;
    }
    let mut rect = RECT::default();
    if GetWindowRect(hwnd, &mut rect).is_err() || rect.right <= rect.left || rect.bottom <= rect.top
    {
        return false;
    }
    true
}

pub(crate) unsafe fn frame_host_contains_protected_child(parent: HWND) -> bool {
    let mut prev: Option<HWND> = None;
    for _ in 0..256 {
        let Ok(child) = FindWindowExW(Some(parent), prev, PCWSTR::null(), PCWSTR::null()) else {
            break;
        };
        if child.0.is_null() {
            break;
        }
        prev = Some(child);
        if let Ok(pid) = owner(child) {
            if let Some(exe) = query_process_exe_lowercase(pid) {
                if protected(&exe) {
                    return true;
                }
            }
        }
    }
    false
}

/// Enumerates up to `max_windows` visible, uncloaked top-level interactive windows
/// (excluding transparent click-through HUD layers and `exclude_hwnd`) so unfocused
/// side-by-side windows containing `UIA_IsPassword` fields are redacted before JPEG encode.
pub(crate) unsafe fn visible_uncloaked_top_windows(
    exclude_hwnd: usize,
    max_windows: usize,
) -> Vec<HWND> {
    let mut out = Vec::new();
    let own_pid = GetCurrentProcessId();
    let mut prev: Option<HWND> = None;
    for _ in 0..512 {
        if out.len() >= max_windows {
            break;
        }
        let Ok(curr) = FindWindowExW(None, prev, PCWSTR::null(), PCWSTR::null()) else {
            break;
        };
        if curr.0.is_null() {
            break;
        }
        prev = Some(curr);
        if curr.0 as usize == exclude_hwnd || !window_is_visible_uncloaked(curr) {
            continue;
        }
        let ex_style = GetWindowLongW(curr, GWL_EXSTYLE) as u32;
        if (ex_style & WS_EX_TRANSPARENT.0) != 0 {
            continue;
        }
        if let Ok(pid) = owner(curr) {
            if pid == own_pid {
                continue;
            }
        }
        out.push(curr);
    }
    out
}

static PROTECTED_SCAN_CACHE: OnceLock<Mutex<Option<(Instant, bool)>>> = OnceLock::new();

/// Pre-encode `< 1 frame` scan checking whether ANY visible, uncloaked top-level
/// window on the desktop belongs to a protected credential, security, or password-manager process.
pub fn has_visible_protected_window() -> bool {
    let found = unsafe { scan_visible_protected_window() };
    if let Ok(mut slot) = PROTECTED_SCAN_CACHE
        .get_or_init(|| Mutex::new(None))
        .try_lock()
    {
        *slot = Some((Instant::now(), found));
    }
    found
}

/// Bounded sub-frame cache (`<= max_age`, e.g. `35ms`) used inside high-frequency
/// Catmull-Rom `drag_waypoints` cursor steps so 80-waypoint strokes don't repeat
/// 250 full-desktop `OpenProcess` enumerations while still enforcing `< 35ms` detection.
fn has_visible_protected_window_cached(max_age: Duration) -> bool {
    if let Ok(slot) = PROTECTED_SCAN_CACHE
        .get_or_init(|| Mutex::new(None))
        .try_lock()
    {
        if let Some((at, cached)) = *slot {
            if at.elapsed() <= max_age {
                return cached;
            }
        }
    }
    has_visible_protected_window()
}

unsafe fn scan_visible_protected_window() -> bool {
    let mut prev: Option<HWND> = None;
    for _ in 0..1024 {
        let Ok(curr) = FindWindowExW(None, prev, PCWSTR::null(), PCWSTR::null()) else {
            break;
        };
        if curr.0.is_null() {
            break;
        }
        prev = Some(curr);
        if !window_is_visible_uncloaked(curr) {
            continue;
        }
        let Ok(pid) = owner(curr) else {
            continue;
        };
        match query_process_exe_lowercase(pid) {
            Some(exe) if protected(&exe) => return true,
            Some(exe) if exe == "applicationframehost.exe" => {
                if frame_host_contains_protected_child(curr) {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

pub fn process_name(pid: u32) -> Result<String> {
    unsafe {
        if session(pid)? != session(GetCurrentProcessId())? {
            return Err("session_unavailable");
        }
        let process = Owned(
            OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
                .map_err(|_| "uipi_blocked")?,
        );
        let own = token(GetCurrentProcess())?;
        let target = token(process.0)?;
        let mut a = [0; 128];
        let mut b = [0; 128];
        EqualSid(
            token_sid(&own, TokenUser, &mut a)?,
            token_sid(&target, TokenUser, &mut b)?,
        )
        .map_err(|_| "uipi_blocked")?;
        let level = integrity(&target)?;
        if level > integrity(&own)? || level >= 0x3000 {
            return Err("uipi_blocked");
        }
        let file = query_process_exe_lowercase(pid).ok_or("protected_app")?;
        if protected(&file) {
            return Err("protected_app");
        }
        Ok(file)
    }
}

pub fn process_name_for_monitor(pid: u32, hwnd: HWND) -> Result<String> {
    unsafe {
        let Some(file) = query_process_exe_lowercase(pid) else {
            return Ok("desktop.exe".to_owned());
        };
        if protected(&file)
            || (file == "applicationframehost.exe" && frame_host_contains_protected_child(hwnd))
        {
            return Err("privacy_suppressed");
        }
        Ok(file)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Target {
    pub hwnd: HWND,
    pub pid: u32,
    pub app: String,
    pub monitor: HMONITOR,
    pub display_id: u32,
    pub screen: RECT,
    pub window: RECT,
    pub scale: f64,
    pub unrestricted: bool,
}

pub fn owner(window: HWND) -> Result<u32> {
    let mut pid = 0;
    if window.is_invalid()
        || unsafe { GetWindowThreadProcessId(window, Some(&mut pid)) } == 0
        || pid == 0
    {
        return Err("stale_context");
    }
    Ok(pid)
}

// The host accepts only positive 32-bit identifiers. Never truncate a handle
// into an unrelated window ID, even on a 64-bit process.
pub(crate) fn wire_window_id(hwnd: HWND) -> Option<u32> {
    u32::try_from(hwnd.0 as usize).ok().filter(|id| *id != 0)
}

impl Target {
    pub(crate) fn foreground_window_id(&self) -> Option<u32> {
        unsafe {
            if self.hwnd == GetDesktopWindow()
                || GetForegroundWindow() != self.hwnd
                || owner(self.hwnd).ok() != Some(self.pid)
                || !window_is_visible_uncloaked(self.hwnd)
                || MonitorFromWindow(self.hwnd, MONITOR_DEFAULTTONULL) != self.monitor
            {
                return None;
            }
        }
        wire_window_id(self.hwnd)
    }

    pub fn current() -> Result<Self> {
        Self::current_with_mode(false)
    }

    pub fn current_with_mode(unrestricted: bool) -> Result<Self> {
        Self::current_with_peek(unrestricted, None)
    }

    pub fn current_with_peek(unrestricted: bool, peek_display_id: Option<u32>) -> Result<Self> {
        if let Err(err) = interactive() {
            if unrestricted && err == "secure_input" {
                return Err("privacy_suppressed");
            }
            return Err(err);
        }
        if unrestricted && has_visible_protected_window() {
            return Err("privacy_suppressed");
        }
        let monitors = enumerate_monitors();
        unsafe {
            let raw_fg = GetForegroundWindow();
            if !unrestricted {
                let pid = owner(raw_fg)?;
                let app = process_name(pid)?;
                let monitor = MonitorFromWindow(raw_fg, MONITOR_DEFAULTTONULL);
                let mut info = MONITORINFO {
                    cbSize: size_of::<MONITORINFO>() as u32,
                    ..Default::default()
                };
                if monitor.is_invalid() || !GetMonitorInfoW(monitor, &mut info).as_bool() {
                    return Err("stale_display_frame");
                }
                let mut x = 0;
                let mut y = 0;
                GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut x, &mut y)
                    .map_err(|_| "dpi_unavailable")?;
                if x == 0 || x != y {
                    return Err("dpi_unavailable");
                }
                let mut window = RECT::default();
                GetWindowRect(raw_fg, &mut window).map_err(|_| "stale_context")?;
                let display_id = display_id_for_monitor(&monitors, monitor).unwrap_or(1);
                let target = Self {
                    hwnd: raw_fg,
                    pid,
                    app,
                    monitor,
                    display_id,
                    screen: info.rcMonitor,
                    window,
                    scale: x as f64 / 96.0,
                    unrestricted: false,
                };
                target.check(None)?;
                return Ok(target);
            }

            if let Some(req_id) = peek_display_id {
                let entry =
                    resolve_monitor_by_display_id(&monitors, req_id).ok_or("invalid_display")?;
                let fg_on_entry = !raw_fg.is_invalid()
                    && MonitorFromWindow(raw_fg, MONITOR_DEFAULTTONEAREST) == entry.monitor;
                let (hwnd, pid, app, window) = if fg_on_entry {
                    let pid = owner(raw_fg).unwrap_or_else(|_| GetCurrentProcessId());
                    let app = process_name_for_monitor(pid, raw_fg)?;
                    let mut wrect = entry.screen;
                    let _ = GetWindowRect(raw_fg, &mut wrect);
                    (raw_fg, pid, app, wrect)
                } else {
                    // Pick the topmost visible uncloaked window located on the peeked display
                    // so `frontmost_bundle_id`, `capture_pid`, and UIA scan match the peeked
                    // monitor rather than leaking the primary display's focused app.
                    let top_on_peek = visible_uncloaked_top_windows(0, 32)
                        .into_iter()
                        .find(|&w| MonitorFromWindow(w, MONITOR_DEFAULTTONEAREST) == entry.monitor);
                    if let Some(peek_hwnd) = top_on_peek {
                        let pid = owner(peek_hwnd).unwrap_or_else(|_| GetCurrentProcessId());
                        let app = process_name_for_monitor(pid, peek_hwnd)?;
                        let mut wrect = entry.screen;
                        let _ = GetWindowRect(peek_hwnd, &mut wrect);
                        (peek_hwnd, pid, app, wrect)
                    } else {
                        (
                            GetDesktopWindow(),
                            GetCurrentProcessId(),
                            "desktop.exe".to_owned(),
                            entry.screen,
                        )
                    }
                };
                return Ok(Self {
                    hwnd,
                    pid,
                    app,
                    monitor: entry.monitor,
                    display_id: entry.display_id,
                    screen: entry.screen,
                    window,
                    scale: entry.scale,
                    unrestricted: true,
                });
            }

            let hwnd = if raw_fg.is_invalid() {
                GetDesktopWindow()
            } else {
                raw_fg
            };
            let pid = owner(hwnd).unwrap_or_else(|_| GetCurrentProcessId());
            let app = process_name_for_monitor(pid, hwnd)?;

            let mut monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
            if monitor.is_invalid() {
                monitor = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
            }
            let mut info = MONITORINFO {
                cbSize: size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if monitor.is_invalid() || !GetMonitorInfoW(monitor, &mut info).as_bool() {
                return Err("stale_display_frame");
            }
            let mut x = 96;
            let mut y = 96;
            let _ = GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut x, &mut y);
            if x == 0 {
                x = 96;
            }
            let mut window = info.rcMonitor;
            if !raw_fg.is_invalid() {
                let _ = GetWindowRect(raw_fg, &mut window);
            }
            let display_id = display_id_for_monitor(&monitors, monitor).unwrap_or(1);
            Ok(Self {
                hwnd,
                pid,
                app,
                monitor,
                display_id,
                screen: info.rcMonitor,
                window,
                scale: x as f64 / 96.0,
                unrestricted: true,
            })
        }
    }

    pub fn check(&self, point: Option<POINT>) -> Result<()> {
        if self.unrestricted {
            if has_visible_protected_window_cached(Duration::from_millis(35)) {
                return Err("privacy_suppressed");
            }
            if let Some(pt) = point {
                unsafe {
                    if MonitorFromPoint(pt, MONITOR_DEFAULTTONULL) != self.monitor {
                        return Err("stale_display_frame");
                    }
                    let hit_hwnd = GetAncestor(WindowFromPoint(pt), GA_ROOT);
                    if !hit_hwnd.is_invalid() && hit_hwnd != self.hwnd {
                        if let Ok(hit_pid) = owner(hit_hwnd) {
                            if hit_pid != self.pid {
                                let _ = process_name_for_monitor(hit_pid, hit_hwnd)?;
                            }
                        }
                    }
                }
            }
            return Ok(());
        }

        unsafe {
            if GetForegroundWindow() != self.hwnd || owner(self.hwnd)? != self.pid {
                return Err("stale_context");
            }
            let mut rect = RECT::default();
            GetWindowRect(self.hwnd, &mut rect).map_err(|_| "stale_context")?;
            if rect != self.window
                || MonitorFromWindow(self.hwnd, MONITOR_DEFAULTTONULL) != self.monitor
            {
                return Err("stale_display_frame");
            }
            if let Some(pt) = point {
                if MonitorFromPoint(pt, MONITOR_DEFAULTTONULL) != self.monitor {
                    return Err("stale_display_frame");
                }
                let window = WindowFromPoint(pt);
                if GetAncestor(window, GA_ROOT) != self.hwnd || owner(window)? != self.pid {
                    return Err("stale_context");
                }
            }
        }
        Ok(())
    }
}

pub fn effective_display_id(
    peek_display_id: Option<u32>,
    locked_display_id: Option<u32>,
) -> Option<u32> {
    peek_display_id.or(locked_display_id)
}

impl Target {
    pub fn rect(&self) -> [i32; 4] {
        [
            self.screen.left,
            self.screen.top,
            self.screen.right - self.screen.left,
            self.screen.bottom - self.screen.top,
        ]
    }
    pub fn display(&self) -> u32 {
        self.display_id
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sensitive_processes_fail_closed() {
        for exe in [
            "consent.exe",
            "credentialuibroker.exe",
            "logonui.exe",
            "lockapp.exe",
            "secinit.exe",
            "smartscreen.exe",
            "werfaultsecure.exe",
            "securityhealthhost.exe",
            "windowssecurity.exe",
            "sechealthui.exe",
            "wlrmdr.exe",
            "1password.exe",
            "bitwarden.exe",
            "keepassxc.exe",
            "keepass.exe",
            "dashlane.exe",
            "nordpass.exe",
            "protonpass.exe",
        ] {
            assert!(protected(exe));
        }
        assert!(!protected("notepad.exe"));
        assert!(!protected("applicationframehost.exe"));
    }

    #[test]
    fn effective_display_prefers_peek_over_lock() {
        assert_eq!(effective_display_id(None, None), None);
        assert_eq!(effective_display_id(None, Some(2)), Some(2));
        assert_eq!(effective_display_id(Some(3), None), Some(3));
        assert_eq!(effective_display_id(Some(3), Some(2)), Some(3));
    }
}
