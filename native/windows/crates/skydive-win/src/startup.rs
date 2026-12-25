//! Session and process checks. Never request elevated access or change the input desktop.
use skydive_proto::Result;
use std::{
    mem::{size_of, size_of_val},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use windows::{
    core::{PCWSTR, PWSTR},
    Win32::{
        Foundation::{CloseHandle, HANDLE, HWND, POINT, RECT},
        Graphics::{Dwm::*, Gdi::*},
        Security::*,
        System::{RemoteDesktop::*, StationsAndDesktops::*, Threading::*},
        UI::{HiDpi::*, WindowsAndMessaging::*},
    },
};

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

unsafe fn query_process_exe_lowercase(pid: u32) -> Option<String> {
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
    let full = String::from_utf16(&path[..len as usize]).ok()?;
    let file = full.rsplit('\\').next()?.to_ascii_lowercase();
    if file.is_empty() {
        None
    } else {
        Some(file)
    }
}

unsafe fn window_is_visible_uncloaked(hwnd: HWND) -> bool {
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

unsafe fn frame_host_contains_protected_child(parent: HWND) -> bool {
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

impl Target {
    pub fn current() -> Result<Self> {
        Self::current_with_mode(false)
    }

    pub fn current_with_mode(unrestricted: bool) -> Result<Self> {
        if let Err(err) = interactive() {
            if unrestricted && err == "secure_input" {
                return Err("privacy_suppressed");
            }
            return Err(err);
        }
        if unrestricted && has_visible_protected_window() {
            return Err("privacy_suppressed");
        }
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
                let target = Self {
                    hwnd: raw_fg,
                    pid,
                    app,
                    monitor,
                    screen: info.rcMonitor,
                    window,
                    scale: x as f64 / 96.0,
                    unrestricted: false,
                };
                target.check(None)?;
                return Ok(target);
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
            Ok(Self {
                hwnd,
                pid,
                app,
                monitor,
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
        self.monitor.0 as usize as u32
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
}
