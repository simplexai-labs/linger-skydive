//! Resolve display names through the installed applications namespace. Never
//! interpret an argument as a command line, executable path or shell item.
use skydive_proto::Result;
use std::time::{Duration, Instant};
use url::Url;
use windows::{
    core::{w, Interface, PCWSTR, PWSTR},
    Win32::{
        Storage::EnhancedStorage::PKEY_AppUserModel_ID,
        System::Com::*,
        UI::{Shell::*, WindowsAndMessaging::SW_SHOWNORMAL},
    },
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SystemApp {
    Notepad,
    Calculator,
    Paint,
    Explorer,
    Settings,
    Edge,
    Chrome,
}

#[derive(Debug)]
pub enum Destination {
    Web(Url),
    Application(String),
    System(SystemApp),
}

pub fn resolve_system_app(text: &str) -> Option<SystemApp> {
    match text.trim().to_lowercase().as_str() {
        "notepad" | "记事本" => Some(SystemApp::Notepad),
        "calculator" | "calc" | "计算器" => Some(SystemApp::Calculator),
        "paint" | "mspaint" | "ms paint" | "画图" => Some(SystemApp::Paint),
        "explorer" | "file explorer" | "windows explorer" | "文件资源管理器" | "资源管理器" => {
            Some(SystemApp::Explorer)
        }
        "settings" | "windows settings" | "system settings" | "设置" | "系统设置" => {
            Some(SystemApp::Settings)
        }
        "edge" | "microsoft edge" => Some(SystemApp::Edge),
        "chrome" | "google chrome" => Some(SystemApp::Chrome),
        _ => None,
    }
}

fn find_browser_executable(app: SystemApp) -> Option<String> {
    let candidates: &[(&str, &str)] = match app {
        SystemApp::Chrome => &[
            ("ProgramFiles", r"Google\Chrome\Application\chrome.exe"),
            ("ProgramFiles(x86)", r"Google\Chrome\Application\chrome.exe"),
            ("LOCALAPPDATA", r"Google\Chrome\Application\chrome.exe"),
        ],
        SystemApp::Edge => &[
            ("ProgramFiles(x86)", r"Microsoft\Edge\Application\msedge.exe"),
            ("ProgramFiles", r"Microsoft\Edge\Application\msedge.exe"),
            ("LOCALAPPDATA", r"Microsoft\Edge\Application\msedge.exe"),
        ],
        _ => return None,
    };
    for &(env_key, rel) in candidates {
        if let Some(root) = std::env::var_os(env_key) {
            let candidate = std::path::PathBuf::from(root).join(rel);
            if candidate.is_file() {
                return candidate.to_str().map(str::to_owned);
            }
        }
    }
    None
}

fn web(text: &str) -> Result<Url> {
    let lower = text.to_ascii_lowercase();
    if !lower.starts_with("https://") && !lower.starts_with("http://") {
        return Err("invalid_url");
    }
    if text
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '\\' | '"' | '<' | '>'))
    {
        return Err("invalid_url");
    }
    let authority = text
        .split_once("://")
        .ok_or("invalid_url")?
        .1
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    if authority.is_empty() || authority.contains(['@', '%']) {
        return Err("invalid_url");
    }
    let url = Url::parse(text).map_err(|_| "invalid_url")?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.host().is_none()
    {
        return Err("invalid_url");
    }
    Ok(url)
}

fn application_name(text: &str) -> Result<()> {
    if text.is_empty()
        || text.len() > 200
        || text.trim() != text
        || !text.chars().all(|c| {
            c.is_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.' | '(' | ')' | '+' | '&')
        })
        || text.starts_with('.')
        || text.ends_with('.')
        || text.contains("..")
        || matches!(
            text.rsplit('.')
                .next()
                .unwrap_or_default()
                .to_ascii_lowercase()
                .as_str(),
            "exe"
                | "cmd"
                | "com"
                | "msi"
                | "bat"
                | "ps1"
                | "pif"
                | "lnk"
                | "url"
                | "vbs"
                | "js"
                | "dll"
                | "scr"
        )
    {
        return Err("invalid_application");
    }
    if crate::startup::protected(&format!("{}.exe", text.to_ascii_lowercase())) {
        return Err("protected_app");
    }
    Ok(())
}

unsafe fn string(raw: PWSTR) -> Result<String> {
    if raw.is_null() {
        return Err("application_not_found");
    }
    let result = raw.to_string().map_err(|_| "invalid_application");
    CoTaskMemFree(Some(raw.0.cast()));
    result
}

unsafe fn installed(text: &str) -> Result<String> {
    let folder: IShellItem = SHGetKnownFolderItem(&FOLDERID_AppsFolder, KF_FLAG_DEFAULT, None)
        .map_err(|_| "application_not_found")?;
    let items: IEnumShellItems = folder
        .BindToHandler(None, &BHID_EnumItems)
        .map_err(|_| "application_not_found")?;
    let started = Instant::now();
    let mut found = None;
    for _ in 0..2048 {
        if started.elapsed() > Duration::from_millis(500) {
            return Err("application_lookup_timeout");
        }
        let mut slot = [None];
        items
            .Next(&mut slot, None)
            .map_err(|_| "application_lookup_failed")?;
        let Some(item) = slot[0].take() else {
            return found.ok_or("application_not_found");
        };
        let Ok(name) = item.GetDisplayName(SIGDN_NORMALDISPLAY) else {
            continue;
        };
        if !string(name)?.eq_ignore_ascii_case(text) {
            continue;
        }
        if found.is_some() {
            return Err("ambiguous_application");
        }
        let app: IShellItem2 = item.cast().map_err(|_| "invalid_application")?;
        let id = string(
            app.GetString(&PKEY_AppUserModel_ID)
                .map_err(|_| "invalid_application")?,
        )?;
        if id.is_empty()
            || id.len() > 256
            || !id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '!'))
        {
            return Err("invalid_application");
        }
        let lowered = id.to_ascii_lowercase();
        if [
            "1password",
            "bitwarden",
            "keepass",
            "dashlane",
            "nordpass",
            "protonpass",
            "windowssecurity",
            "sechealthui",
        ]
        .iter()
        .any(|name| lowered.contains(name))
        {
            return Err("protected_app");
        }
        found = Some(id);
    }
    Err("application_lookup_timeout")
}

impl Destination {
    pub fn resolve(text: &str) -> Result<Self> {
        if text.len() > 8192 {
            return Err("invalid_target");
        }
        if text.contains(':') {
            return web(text).map(Self::Web);
        }
        application_name(text)?;
        if let Some(sys) = resolve_system_app(text) {
            if matches!(sys, SystemApp::Chrome | SystemApp::Edge)
                && find_browser_executable(sys).is_none()
            {
                return unsafe { installed(text).map(Self::Application) };
            }
            return Ok(Self::System(sys));
        }
        unsafe { installed(text).map(Self::Application) }
    }

    pub fn launch(&self) -> Result<()> {
        unsafe {
            match self {
                Self::Web(url) => {
                    let target: Vec<u16> = url.as_str().encode_utf16().chain([0]).collect();
                    let status = ShellExecuteW(
                        None,
                        w!("open"),
                        PCWSTR(target.as_ptr()),
                        None,
                        None,
                        SW_SHOWNORMAL,
                    );
                    if status.0 as usize <= 32 {
                        return Err("open_failed");
                    }
                }
                Self::System(app) => {
                    let target_str = match app {
                        SystemApp::Notepad => "notepad.exe".to_owned(),
                        SystemApp::Calculator => "calc.exe".to_owned(),
                        SystemApp::Paint => "mspaint.exe".to_owned(),
                        SystemApp::Explorer => "explorer.exe".to_owned(),
                        SystemApp::Settings => "ms-settings:".to_owned(),
                        SystemApp::Edge | SystemApp::Chrome => {
                            find_browser_executable(*app).ok_or("application_not_found")?
                        }
                    };
                    let target: Vec<u16> = target_str.encode_utf16().chain([0]).collect();
                    let status = ShellExecuteW(
                        None,
                        w!("open"),
                        PCWSTR(target.as_ptr()),
                        None,
                        None,
                        SW_SHOWNORMAL,
                    );
                    if status.0 as usize <= 32 {
                        return Err("open_failed");
                    }
                }
                Self::Application(id) => {
                    let target: Vec<u16> = id.encode_utf16().chain([0]).collect();
                    let manager: IApplicationActivationManager =
                        CoCreateInstance(&ApplicationActivationManager, None, CLSCTX_LOCAL_SERVER)
                            .map_err(|_| "activation_unavailable")?;
                    manager
                        .ActivateApplication(PCWSTR(target.as_ptr()), None, AO_NONE)
                        .map_err(|_| "open_failed")?;
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_only_web_urls_without_credentials() {
        assert_eq!(
            web("https://example.com/a?b=1#c").unwrap().host_str(),
            Some("example.com")
        );
        for text in [
            "https:///foo",
            "https://u:p@example.com",
            "https://a@b",
            "file:///C:/test",
            "https://x\\share",
            "mailto:x",
            "http://foo\r\nbar",
            "ms-settings:",
            "https://a \"x\"",
        ] {
            assert!(web(text).is_err());
        }
    }

    #[test]
    fn rejects_arbitrary_application_paths() {
        for app in [
            "\\\\host\\share",
            "C:\\Windows",
            "file:stream",
            "foo.cmd",
            "app.exe",
            "a/../b",
            "App -x.exe",
            "Bitwarden",
            "consent",
            "app.lnk",
            "..",
            "",
        ] {
            assert!(application_name(app).is_err());
        }
        assert!(application_name("Calculator").is_ok());
        assert!(application_name("记事本").is_ok());
        assert_eq!(resolve_system_app("Notepad"), Some(SystemApp::Notepad));
        assert_eq!(resolve_system_app("记事本"), Some(SystemApp::Notepad));
        assert_eq!(resolve_system_app("画图"), Some(SystemApp::Paint));
        assert_eq!(resolve_system_app("计算器"), Some(SystemApp::Calculator));
    }
}
