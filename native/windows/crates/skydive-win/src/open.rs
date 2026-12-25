//! Resolve display names through `FOLDERID_AppsFolder` and verified OS Start Menu
//! `.lnk` directories using deterministic bilingual fuzzy matching (`app_match`).
//! Never interpret an argument as a command line, arbitrary executable path, or shell script.
use crate::{
    app_match::{
        resolve_system_app, select_best_app_candidate, validate_application_query,
        validate_shortcut_target_and_args, AppCandidate, SystemApp,
    },
    hooks::Hooks,
};
use skydive_proto::{Cancel, Result};
use std::{
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use url::Url;
use windows::{
    core::{w, Interface, PCWSTR, PWSTR},
    Win32::{
        Foundation::HWND,
        Storage::EnhancedStorage::PKEY_AppUserModel_ID,
        System::{
            Com::*,
            SystemInformation::{GetSystemDirectoryW, GetWindowsDirectoryW},
        },
        UI::{
            Shell::*,
            WindowsAndMessaging::{
                AllowSetForegroundWindow, GetForegroundWindow, IsWindowVisible, ASFW_ANY,
                SW_SHOWNORMAL,
            },
        },
    },
};

#[derive(Debug)]
pub enum Destination {
    Web(Url),
    Application(String),
    Shortcut(PathBuf),
    System(SystemApp),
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
            let candidate = PathBuf::from(root).join(rel);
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

unsafe fn pwstr_to_string(raw: PWSTR) -> Option<String> {
    if raw.is_null() {
        return None;
    }
    let result = raw.to_string().ok();
    CoTaskMemFree(Some(raw.0.cast()));
    result
}

unsafe fn collect_apps_folder_candidates(out: &mut Vec<AppCandidate>, started: Instant) {
    let Ok(folder): windows::core::Result<IShellItem> =
        SHGetKnownFolderItem(&FOLDERID_AppsFolder, KF_FLAG_DEFAULT, None)
    else {
        return;
    };
    let Ok(items): windows::core::Result<IEnumShellItems> =
        folder.BindToHandler(None, &BHID_EnumItems)
    else {
        return;
    };
    for _ in 0..2048 {
        if started.elapsed() > Duration::from_millis(650) {
            break;
        }
        let mut slot = [None];
        if items.Next(&mut slot, None).is_err() {
            break;
        }
        let Some(item) = slot[0].take() else {
            break;
        };
        let Some(display_name) = item
            .GetDisplayName(SIGDN_NORMALDISPLAY)
            .ok()
            .and_then(|raw| pwstr_to_string(raw))
            .filter(|s| !s.trim().is_empty())
        else {
            continue;
        };
        let Ok(app) = item.cast::<IShellItem2>() else {
            continue;
        };
        let Some(id) = app
            .GetString(&PKEY_AppUserModel_ID)
            .ok()
            .and_then(|raw| pwstr_to_string(raw))
        else {
            continue;
        };
        if id.is_empty()
            || id.len() > 256
            || !id
                .chars()
                .all(|c| c.is_alphanumeric() || matches!(c, '.' | '_' | '-' | '!' | '\\' | ' '))
        {
            continue;
        }
        out.push(AppCandidate {
            display_name,
            launch_id: id,
            is_apps_folder: true,
        });
    }
}

fn start_menu_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let known = unsafe {
        [
            SHGetKnownFolderPath(&FOLDERID_CommonPrograms, KF_FLAG_DEFAULT, None)
                .ok()
                .and_then(|raw| pwstr_to_string(raw))
                .map(PathBuf::from),
            SHGetKnownFolderPath(&FOLDERID_Programs, KF_FLAG_DEFAULT, None)
                .ok()
                .and_then(|raw| pwstr_to_string(raw))
                .map(PathBuf::from),
        ]
    };
    for dir in known.into_iter().flatten() {
        if let Ok(canon) = dir.canonicalize() {
            if canon.is_dir() && !roots.iter().any(|r| r == &canon) {
                roots.push(canon);
            }
        }
    }
    if roots.is_empty() {
        for (env_key, rel) in [
            ("ProgramData", r"Microsoft\Windows\Start Menu\Programs"),
            ("APPDATA", r"Microsoft\Windows\Start Menu\Programs"),
        ] {
            if let Some(base) = std::env::var_os(env_key) {
                let dir = PathBuf::from(base).join(rel);
                if let Ok(canon) = dir.canonicalize() {
                    if canon.is_dir() && !roots.iter().any(|r| r == &canon) {
                        roots.push(canon);
                    }
                }
            }
        }
    }
    roots
}

fn system_exe_path(exe: &str, windows_dir: bool) -> Result<String> {
    let mut buf = [0u16; 1024];
    let len = unsafe {
        if windows_dir {
            GetWindowsDirectoryW(Some(&mut buf))
        } else {
            GetSystemDirectoryW(Some(&mut buf))
        }
    } as usize;
    if len == 0 || len >= buf.len() {
        return Err("application_not_found");
    }
    let dir = String::from_utf16_lossy(&buf[..len]);
    let full = PathBuf::from(dir).join(exe);
    if !full.is_file() {
        return Err("application_not_found");
    }
    full.to_str()
        .map(str::to_owned)
        .ok_or("application_not_found")
}

/// Inspects a Start Menu `.lnk` file through `IShellLinkW` + `IPersistFile::Load`
/// before launching, rejecting UNC paths, blocked shells/scripts, protected apps,
/// or suspicious command-line arguments.
unsafe fn inspect_shortcut_target(lnk_path: &Path) -> Result<()> {
    let Some(path_str) = lnk_path.to_str() else {
        return Err("invalid_application");
    };
    // Strip Rust `\\?\` verbatim prefix before passing to `IPersistFile::Load`.
    let clean_path = path_str.strip_prefix(r"\\?\").unwrap_or(path_str);
    let wide_path: Vec<u16> = clean_path.encode_utf16().chain([0]).collect();

    let com = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    let check = (|| -> Result<()> {
        let link: IShellLinkW =
            CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).map_err(|_| "invalid_application")?;
        let persist: IPersistFile = link.cast().map_err(|_| "invalid_application")?;
        persist
            .Load(PCWSTR(wide_path.as_ptr()), STGM_READ)
            .map_err(|_| "invalid_application")?;

        let mut target_buf = [0u16; 2048];
        link.GetPath(&mut target_buf, std::ptr::null_mut(), 0)
            .map_err(|_| "invalid_application")?;
        let target_len = target_buf
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(target_buf.len());
        let target = String::from_utf16_lossy(&target_buf[..target_len]);

        let mut args_buf = [0u16; 2048];
        let _ = link.GetArguments(&mut args_buf);
        let args_len = args_buf
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(args_buf.len());
        let args = String::from_utf16_lossy(&args_buf[..args_len]);

        validate_shortcut_target_and_args(&target, &args)
    })();
    if com.is_ok() {
        CoUninitialize();
    }
    check
}

fn scan_lnk_dir(dir: &Path, depth: usize, out: &mut Vec<AppCandidate>, limit: usize) {
    if depth > 3 || out.len() >= limit {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= limit {
            break;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        if ft.is_dir() {
            scan_lnk_dir(&path, depth + 1, out, limit);
        } else if ft.is_file()
            && path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("lnk"))
        {
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            let Some(full_str) = path.to_str() else {
                continue;
            };
            out.push(AppCandidate {
                display_name: stem.to_owned(),
                launch_id: full_str.to_owned(),
                is_apps_folder: false,
            });
        }
    }
}

fn resolve_installed(query: &str) -> Result<Destination> {
    let started = Instant::now();
    let mut candidates = Vec::with_capacity(256);
    unsafe {
        collect_apps_folder_candidates(&mut candidates, started);
    }
    let roots = start_menu_roots();
    for root in &roots {
        scan_lnk_dir(root, 0, &mut candidates, 3072);
    }
    let best = select_best_app_candidate(query, &candidates)?;
    if best.is_apps_folder {
        Ok(Destination::Application(best.launch_id.clone()))
    } else {
        let lnk = PathBuf::from(&best.launch_id);
        let canon = lnk.canonicalize().map_err(|_| "application_not_found")?;
        if !roots.iter().any(|root| canon.starts_with(root))
            || !canon
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("lnk"))
        {
            return Err("invalid_application");
        }
        unsafe {
            inspect_shortcut_target(&canon)?;
        }
        Ok(Destination::Shortcut(canon))
    }
}

impl Destination {
    pub fn resolve(text: &str) -> Result<Self> {
        if text.len() > 8192 {
            return Err("invalid_target");
        }
        if text.contains(':') {
            return web(text).map(Self::Web);
        }
        validate_application_query(text)?;
        if let Some(sys) = resolve_system_app(text) {
            let needs_fallback = match sys {
                SystemApp::Chrome | SystemApp::Edge => find_browser_executable(sys).is_none(),
                SystemApp::SnippingTool => system_exe_path("SnippingTool.exe", false).is_err(),
                _ => false,
            };
            if needs_fallback {
                return resolve_installed(text);
            }
            return Ok(Self::System(sys));
        }
        resolve_installed(text)
    }

    pub fn launch(&self, cancel: &Cancel, hooks: &Hooks) -> Result<()> {
        unsafe {
            let prev_fg = GetForegroundWindow();
            // Grant foreground activation permission only for `ShellExecuteW` branches so
            // Windows 11 MSIX/Win32 targets launched while our topmost capsule holds focus
            // open in front rather than flashing behind existing windows.
            match self {
                Self::Web(url) => {
                    let _ = AllowSetForegroundWindow(ASFW_ANY);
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
                    let _ = AllowSetForegroundWindow(ASFW_ANY);
                    let target_str = match app {
                        SystemApp::Notepad => system_exe_path("notepad.exe", false)?,
                        SystemApp::Calculator => system_exe_path("calc.exe", false)?,
                        SystemApp::Paint => system_exe_path("mspaint.exe", false)?,
                        SystemApp::Explorer => system_exe_path("explorer.exe", true)?,
                        SystemApp::Settings => "ms-settings:".to_owned(),
                        SystemApp::SnippingTool => system_exe_path("snippingtool.exe", false)?,
                        SystemApp::Clock => "ms-clock:".to_owned(),
                        SystemApp::Photos => "ms-photos:".to_owned(),
                        SystemApp::Store => "ms-windows-store:".to_owned(),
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
                Self::Shortcut(lnk_path) => {
                    let _ = AllowSetForegroundWindow(ASFW_ANY);
                    let Some(path_str) = lnk_path.to_str() else {
                        return Err("invalid_application");
                    };
                    let clean_path = path_str.strip_prefix(r"\\?\").unwrap_or(path_str);
                    let target: Vec<u16> = clean_path.encode_utf16().chain([0]).collect();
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

            wait_for_foreground_activation(prev_fg, cancel, hooks)?;
        }
        Ok(())
    }
}

/// Waits up to `400 ms` total (checking cancellation and takeover hooks every `25 ms`)
/// for an asynchronously activated Windows 11 MSIX/UWP/Win32 app to materialize as the
/// visible foreground window and paint its first frame without risking the Host's `1500 ms`
/// command receipt timeout.
unsafe fn wait_for_foreground_activation(
    prev_fg: HWND,
    cancel: &Cancel,
    hooks: &Hooks,
) -> Result<()> {
    let started = Instant::now();
    let max_wait = Duration::from_millis(400);
    while started.elapsed() < max_wait {
        cancel.check()?;
        hooks.check()?;
        let cur_fg = GetForegroundWindow();
        if !cur_fg.0.is_null() && cur_fg != prev_fg && IsWindowVisible(cur_fg).as_bool() {
            let settle_until = Instant::now() + Duration::from_millis(80);
            while Instant::now() < settle_until && started.elapsed() < max_wait {
                cancel.check()?;
                hooks.check()?;
                std::thread::sleep(Duration::from_millis(20));
            }
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    Ok(())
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
}
