//! Session and process checks. Never request elevated access or change the input desktop.
use skydive_proto::Result;
use std::mem::{size_of, size_of_val};
use windows::{
    core::PWSTR,
    Win32::{
        Foundation::{CloseHandle, HANDLE, HWND, POINT, RECT},
        Graphics::Gdi::*,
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

// Both TOKEN_USER and TOKEN_MANDATORY_LABEL contain a SID_AND_ATTRIBUTES.
// Keep the backing storage stable, since Windows returns pointers into this buffer.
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
            | "applicationframehost.exe"
    )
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
        let mut path = [0u16; 2048];
        let mut len = path.len() as u32;
        QueryFullProcessImageNameW(
            process.0,
            PROCESS_NAME_FORMAT(0),
            PWSTR(path.as_mut_ptr()),
            &mut len,
        )
        .map_err(|_| "protected_app")?;
        let path = String::from_utf16(&path[..len as usize]).map_err(|_| "protected_app")?;
        let file = path
            .rsplit('\\')
            .next()
            .ok_or("protected_app")?
            .to_ascii_lowercase();
        if file.is_empty() || protected(&file) {
            return Err("protected_app");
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
        interactive()?;
        unsafe {
            let hwnd = GetForegroundWindow();
            let pid = owner(hwnd)?;
            let app = process_name(pid)?;
            let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONULL);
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
            GetWindowRect(hwnd, &mut window).map_err(|_| "stale_context")?;
            let target = Self {
                hwnd,
                pid,
                app,
                monitor,
                screen: info.rcMonitor,
                window,
                scale: x as f64 / 96.0,
            };
            target.check(None)?;
            Ok(target)
        }
    }

    pub fn check(&self, point: Option<POINT>) -> Result<()> {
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
    }
}
