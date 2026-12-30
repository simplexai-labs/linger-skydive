//! Resolve display names through `FOLDERID_AppsFolder` and verified OS Start Menu
//! `.lnk` directories using unique bilingual name matching (`app_match`).
//! Never interpret an argument as a command line, arbitrary executable path, or shell script.
use crate::{
    app_match::{
        resolve_system_app, select_best_app_candidate, validate_application_query,
        validate_shortcut_target_and_args, AppCandidate, SystemApp,
    },
    hooks::Hooks,
    open_check::{wait_for_activation, ExpectedApp, ForegroundSample, VerifiedLaunch},
    startup,
    uia::Automation,
};
use skydive_proto::{Cancel, OpenEvidence, OpenKind, Result};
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
                AllowSetForegroundWindow, FindWindowExW, GetClassNameW, GetForegroundWindow,
                IsWindowVisible, ASFW_ANY, SW_SHOWNORMAL,
            },
        },
    },
};

pub enum Destination {
    Web(String),
    Application(String),
    Shortcut { link: PathBuf, executable: String },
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
unsafe fn inspect_shortcut_target(lnk_path: &Path) -> Result<String> {
    let Some(path_str) = lnk_path.to_str() else {
        return Err("invalid_application");
    };
    // Strip Rust `\\?\` verbatim prefix before passing to `IPersistFile::Load`.
    let clean_path = path_str.strip_prefix(r"\\?\").unwrap_or(path_str);
    let wide_path: Vec<u16> = clean_path.encode_utf16().chain([0]).collect();

    let com = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    let check = (|| -> Result<String> {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)
            .map_err(|_| "invalid_application")?;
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

        validate_shortcut_target_and_args(&target, &args)?;
        Ok(target)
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
    match select_best_app_candidate(query, &candidates) {
        Ok(best) => return Ok(Destination::Application(best.launch_id.clone())),
        Err("application_not_found") => candidates.clear(),
        Err(reason) => return Err(reason),
    }
    let roots = start_menu_roots();
    for root in &roots {
        scan_lnk_dir(root, 0, &mut candidates, 3072);
    }
    let best = select_best_app_candidate(query, &candidates)?;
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
    let executable = unsafe { inspect_shortcut_target(&canon)? };
    Ok(Destination::Shortcut {
        link: canon,
        executable,
    })
}

impl Destination {
    pub fn resolve(text: &str) -> Result<Self> {
        if text.len() > 8192 {
            return Err("invalid_target");
        }
        if text.contains(':') {
            // Url::as_str() would drop an explicit default port and rewrite paths.
            web(text)?;
            return Ok(Self::Web(text.to_owned()));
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

    pub fn launch(
        self,
        cancel: &Cancel,
        hooks: &Hooks,
        automation: &Automation,
        deadline: Instant,
    ) -> Result<VerifiedLaunch> {
        let check = || {
            cancel.check()?;
            hooks.check()
        };
        let before_dispatch = || {
            check()?;
            if Instant::now() >= deadline {
                return Err("open_timeout");
            }
            Ok(())
        };
        let (expected, page) = unsafe {
            match self {
                Self::Application(id) => {
                    let target: Vec<u16> = id.encode_utf16().chain([0]).collect();
                    let manager: IApplicationActivationManager =
                        CoCreateInstance(&ApplicationActivationManager, None, CLSCTX_LOCAL_SERVER)
                            .map_err(|_| "activation_unavailable")?;
                    before_dispatch()?;
                    let pid = manager
                        .ActivateApplication(PCWSTR(target.as_ptr()), None, AO_NONE)
                        .map_err(|_| "open_failed")?;
                    (ExpectedApp::Activated(pid), None)
                }
                Self::Web(url) => {
                    let browser = registered_browser(&url);
                    shell_open(&url, before_dispatch)?;
                    let path = browser.ok_or("effect_unknown")?;
                    (ExpectedApp::Executable(path), Some(url))
                }
                Self::Shortcut { link, executable } => {
                    let path = link.to_str().ok_or("invalid_application")?;
                    shell_open(path.strip_prefix(r"\\?\").unwrap_or(path), before_dispatch)?;
                    (ExpectedApp::Executable(executable), None)
                }
                Self::System(app) => {
                    let command = match app {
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
                            find_browser_executable(app).ok_or("application_not_found")?
                        }
                    };
                    shell_open(&command, before_dispatch)?;
                    (ExpectedApp::System(app, command), None)
                }
            }
        };
        let sample = wait_for_activation(deadline, check, |remaining| unsafe {
            foreground_evidence(&expected, page.as_deref(), automation, remaining)
        })?;
        Ok(VerifiedLaunch {
            expected,
            page,
            sample,
            deadline,
        })
    }
}

unsafe fn shell_open(text: &str, check: impl Fn() -> Result<()>) -> Result<()> {
    let target: Vec<u16> = text.encode_utf16().chain([0]).collect();
    let _ = AllowSetForegroundWindow(ASFW_ANY);
    check()?;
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
    Ok(())
}

unsafe fn registered_browser(url: &str) -> Option<String> {
    let (scheme, _) = url.split_once("://")?;
    let protocol = if scheme.eq_ignore_ascii_case("https") {
        w!("https")
    } else {
        w!("http")
    };
    let mut buf = [0u16; 2048];
    let mut len = buf.len() as u32;
    AssocQueryStringW(
        ASSOCF_IS_PROTOCOL,
        ASSOCSTR_EXECUTABLE,
        protocol,
        w!("open"),
        Some(PWSTR(buf.as_mut_ptr())),
        &mut len,
    )
    .ok()
    .ok()?;
    String::from_utf16(buf.get(..len.checked_sub(1)? as usize)?).ok()
}

// UWP apps can have a shared ApplicationFrameHost top-level window. Require
// the actual visible CoreWindow's process and keep the top-level capture PID.
unsafe fn frame_child_pid(hwnd: HWND) -> Option<u32> {
    let mut previous = None;
    let mut selected = None;
    for _ in 0..32 {
        let Ok(child) = FindWindowExW(Some(hwnd), previous, w!("Windows.UI.Core.CoreWindow"), None)
        else {
            return selected;
        };
        previous = Some(child);
        if IsWindowVisible(child).as_bool() {
            let pid = startup::owner(child).ok()?;
            if selected.is_some_and(|old| old != pid) {
                return None;
            }
            selected = Some(pid);
        }
    }
    None
}

pub(crate) unsafe fn foreground_evidence(
    expected: &ExpectedApp,
    page: Option<&str>,
    automation: &Automation,
    remaining: Duration,
) -> Option<ForegroundSample> {
    let hwnd = GetForegroundWindow();
    if !startup::window_is_visible_uncloaked(hwnd) {
        return None;
    }
    let owner = startup::owner(hwnd).ok()?;
    let mut image = startup::query_process_path(owner)?;
    let mut pid = owner;
    if image
        .rsplit('\\')
        .next()?
        .eq_ignore_ascii_case("ApplicationFrameHost.exe")
    {
        pid = frame_child_pid(hwnd)?;
        image = startup::query_process_path(pid)?;
    }
    let mut class = [0u16; 256];
    let len = GetClassNameW(hwnd, &mut class) as usize;
    let class_name = String::from_utf16_lossy(&class[..len]);
    let package = startup::query_package_family(pid);
    if !expected.matches(pid, &image, package.as_deref(), &class_name) {
        return None;
    }
    let kind = if let Some(url) = page {
        if !automation.active_page_matches(hwnd, owner, url, remaining) {
            return None;
        }
        OpenKind::Url
    } else {
        OpenKind::App
    };
    if GetForegroundWindow() != hwnd
        || startup::owner(hwnd).ok()? != owner
        || (pid != owner && frame_child_pid(hwnd) != Some(pid))
    {
        return None;
    }
    Some(ForegroundSample {
        evidence: OpenEvidence {
            kind,
            pid: owner,
            window_id: startup::wire_window_id(hwnd)?,
        },
        content_pid: pid,
    })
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
