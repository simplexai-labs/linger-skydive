//! Cross-platform, unit-testable Windows application name validation, bilingual
//! (`zh-CN` / `en-US`) alias resolution, security blocklists, and exact
//! matching across `shell:AppsFolder`
//! and Start Menu `.lnk` shortcuts.
use skydive_proto::Result;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SystemApp {
    Notepad,
    Calculator,
    Paint,
    Explorer,
    Settings,
    Edge,
    Chrome,
    SnippingTool,
    Clock,
    Photos,
    Store,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AppCandidate {
    pub display_name: String,
    pub launch_id: String,
    /// `true` when sourced from `FOLDERID_AppsFolder` AUMID; `false` when from Start Menu `.lnk`.
    pub is_apps_folder: bool,
}

const PROTECTED_PATTERNS: &[&str] = &[
    "1password",
    "bitwarden",
    "keepassxc",
    "keepass",
    "dashlane",
    "nordpass",
    "protonpass",
    "windowssecurity",
    "sechealthui",
    "securityhealthhost",
    "consent",
    "credentialuibroker",
    "logonui",
    "lockapp",
    "secinit",
    "smartscreen",
    "werfaultsecure",
    "wlrmdr",
    "winlogon",
    "lsass",
];

const BLOCKED_SHELL_OR_ADMIN: &[&str] = &[
    "cmd",
    "command prompt",
    "命令提示符",
    "powershell",
    "windows powershell",
    "pwsh",
    "windows terminal",
    "terminal",
    "终端",
    "wt",
    "wsl",
    "ubuntu",
    "debian",
    "kali",
    "arch",
    "opensuse",
    "bash",
    "regedit",
    "registry editor",
    "注册表编辑器",
    "runas",
    "mshta",
    "wscript",
    "cscript",
    "rundll32",
    "certutil",
    "bitsadmin",
    "schtasks",
    "task scheduler",
    "任务计划程序",
    "mmc",
];

const BLOCKED_EXTENSIONS: &[&str] = &[
    "exe", "cmd", "com", "msi", "bat", "ps1", "pif", "lnk", "url", "vbs", "hta", "js", "jse",
    "wsf", "wsh", "dll", "scr",
];

const BLOCKED_SHORTCUT_TARGET_EXTS: &[&str] = &[
    "cmd", "com", "msi", "bat", "ps1", "pif", "lnk", "url", "vbs", "hta", "js", "jse", "wsf",
    "wsh", "dll", "scr",
];

pub fn normalize_app_key(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_space = false;
    for ch in raw.trim().chars() {
        if ch.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            prev_space = false;
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
        }
    }
    out
}

pub fn is_protected_identifier(text: &str) -> bool {
    let norm = normalize_app_key(text);
    let compact: String = norm.chars().filter(|c| !c.is_whitespace()).collect();
    PROTECTED_PATTERNS
        .iter()
        .any(|pat| norm.contains(pat) || compact.contains(pat))
}

fn strip_executable_suffixes(mut stem: &str) -> &str {
    loop {
        let mut stripped = false;
        for ext in [
            ".lnk", ".exe", ".cmd", ".bat", ".com", ".ps1", ".vbs", ".hta", ".js", ".jse", ".wsf",
            ".wsh", ".msi", ".scr", ".pif",
        ] {
            if let Some(next) = stem.strip_suffix(ext) {
                stem = next;
                stripped = true;
                break;
            }
        }
        if !stripped {
            return stem;
        }
    }
}

pub fn is_blocked_shell_identifier(text: &str) -> bool {
    let norm = normalize_app_key(text);
    if [
        "command prompt",
        "powershell",
        "windows terminal",
        "命令提示符",
        "注册表编辑器",
        "registry editor",
    ]
    .iter()
    .any(|pat| norm.contains(pat))
    {
        return true;
    }
    let file_part = norm.rsplit(['\\', '/']).next().unwrap_or(&norm);
    let stem = strip_executable_suffixes(file_part);
    BLOCKED_SHELL_OR_ADMIN.iter().any(|&b| {
        stem == b
            || norm == b
            || stem.starts_with(&format!("{b} "))
            || stem.ends_with(&format!(" {b}"))
    })
}

/// Validates a resolved `.lnk` shortcut's underlying target path and argument string
/// before `ShellExecuteW` launches it, preventing Start Menu shortcut smuggling to UNC paths,
/// script hosts, shells, or encoded command payloads.
pub fn validate_shortcut_target_and_args(target: &str, args: &str) -> Result<()> {
    let trimmed_target = target.trim();
    if trimmed_target.is_empty() {
        return Err("invalid_application");
    }
    if trimmed_target.starts_with(r"\\") || trimmed_target.starts_with("//") {
        return Err("invalid_application");
    }
    if is_protected_identifier(trimmed_target) {
        return Err("protected_app");
    }
    if is_blocked_shell_identifier(trimmed_target) {
        return Err("invalid_application");
    }
    let file_part = trimmed_target
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(trimmed_target);
    if let Some((_, ext)) = file_part.rsplit_once('.') {
        if BLOCKED_SHORTCUT_TARGET_EXTS
            .iter()
            .any(|b| ext.eq_ignore_ascii_case(b))
        {
            return Err("invalid_application");
        }
    }
    let norm_args = normalize_app_key(args);
    if !norm_args.is_empty() {
        let tokens: Vec<&str> = norm_args.split_whitespace().collect();
        for tok in &tokens {
            let clean = tok.trim_matches(|c| matches!(c, '"' | '\'' | ',' | ';'));
            if matches!(
                clean,
                "/c" | "/k" | "-c" | "-enc" | "-encodedcommand" | "-command" | "-file"
            ) {
                return Err("invalid_application");
            }
            if is_blocked_shell_identifier(clean) {
                return Err("invalid_application");
            }
        }
        for bad in [
            "cmd.exe",
            "powershell",
            "pwsh",
            "mshta",
            "wscript",
            "cscript",
            "rundll32",
            "certutil",
            "bitsadmin",
            "\\\\",
        ] {
            if norm_args.contains(bad) {
                return Err("invalid_application");
            }
        }
    }
    Ok(())
}

pub fn is_uninstaller_name(text: &str) -> bool {
    let norm = normalize_app_key(text);
    norm.starts_with("uninstall ")
        || norm.ends_with(" uninstall")
        || norm.contains("卸载")
        || norm.starts_with("remove ")
}

pub fn validate_application_query(text: &str) -> Result<()> {
    if text.is_empty() || text.len() > 200 || text.trim() != text {
        return Err("invalid_application");
    }
    if text.starts_with('.') || text.ends_with('.') || text.contains("..") {
        return Err("invalid_application");
    }
    if !text.chars().all(|c| {
        c.is_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.' | '(' | ')' | '+' | '&' | '\'')
    }) {
        return Err("invalid_application");
    }
    if let Some((_, ext)) = text.rsplit_once('.') {
        if BLOCKED_EXTENSIONS
            .iter()
            .any(|b| ext.eq_ignore_ascii_case(b))
        {
            return Err("invalid_application");
        }
    }
    if is_protected_identifier(text) {
        return Err("protected_app");
    }
    if is_blocked_shell_identifier(text) {
        return Err("invalid_application");
    }
    Ok(())
}

pub fn resolve_system_app(text: &str) -> Option<SystemApp> {
    match normalize_app_key(text).as_str() {
        "notepad" | "记事本" => Some(SystemApp::Notepad),
        "calculator" | "calc" | "计算器" => Some(SystemApp::Calculator),
        "paint" | "mspaint" | "ms paint" | "画图" => Some(SystemApp::Paint),
        "explorer"
        | "file explorer"
        | "windows explorer"
        | "文件资源管理器"
        | "资源管理器"
        | "此电脑" => Some(SystemApp::Explorer),
        "settings" | "windows settings" | "system settings" | "设置" | "系统设置" => {
            Some(SystemApp::Settings)
        }
        "edge" | "microsoft edge" | "edge浏览器" | "微软浏览器" => Some(SystemApp::Edge),
        "chrome" | "google chrome" | "谷歌浏览器" => Some(SystemApp::Chrome),
        "snipping tool" | "snippingtool" | "截图工具" => Some(SystemApp::SnippingTool),
        "clock" | "windows clock" | "时钟" | "闹钟" => Some(SystemApp::Clock),
        "photos" | "microsoft photos" | "照片" => Some(SystemApp::Photos),
        "microsoft store" | "store" | "微软商店" | "应用商店" => Some(SystemApp::Store),
        _ => None,
    }
}

fn expand_query_synonyms(norm_query: &str) -> Vec<String> {
    let mut keys = vec![norm_query.to_owned()];
    let extra: &[&str] = match norm_query {
        "微信" | "wechat" | "weixin" => &["微信", "wechat", "weixin"],
        "企业微信" | "wecom" | "wxwork" => &["企业微信", "wecom", "wxwork"],
        "飞书" | "feishu" | "lark" => &["飞书", "feishu", "lark", "飞书 feishu"],
        "钉钉" | "dingtalk" => &["钉钉", "dingtalk"],
        "vscode" | "vs code" | "code" | "visual studio code" => &[
            "visual studio code",
            "vscode",
            "vs code",
            "microsoft visual studio code",
        ],
        "腾讯会议" | "wemeet" | "voov meeting" => &["腾讯会议", "wemeet", "voov meeting"],
        "网易云音乐" | "cloudmusic" | "netease cloud music" => {
            &["网易云音乐", "netease cloud music", "cloudmusic"]
        }
        "qq音乐" | "qqmusic" | "qq music" => &["qq音乐", "qq music", "qqmusic"],
        "豆包" | "doubao" => &["豆包", "doubao"],
        _ => &[],
    };
    for &item in extra {
        if !keys.iter().any(|k| k == item) {
            keys.push(item.to_owned());
        }
    }
    keys
}

pub fn select_best_app_candidate<'a>(
    query: &str,
    candidates: &'a [AppCandidate],
) -> Result<&'a AppCandidate> {
    validate_application_query(query)?;
    let norm_query = normalize_app_key(query);
    let variants = expand_query_synonyms(&norm_query);
    let system_app = resolve_system_app(query);

    let mut saw_protected_match = false;
    // AppsFolder also enumerates Win32 Start Menu shortcuts. Resolve
    // uniqueness within one catalog before consulting the fallback.
    for apps_folder in [true, false] {
        let mut selected: Option<&AppCandidate> = None;
        for cand in candidates
            .iter()
            .filter(|c| c.is_apps_folder == apps_folder)
        {
            if cand.launch_id.is_empty() || is_uninstaller_name(&cand.display_name) {
                continue;
            }
            let norm_name = normalize_app_key(&cand.display_name);
            if !variants.contains(&norm_name)
                && !system_app.is_some_and(|app| resolve_system_app(&norm_name) == Some(app))
            {
                continue;
            }
            if is_protected_identifier(&cand.display_name)
                || is_protected_identifier(&cand.launch_id)
            {
                saw_protected_match = true;
                continue;
            }
            if is_blocked_shell_identifier(&cand.display_name)
                || is_blocked_shell_identifier(&cand.launch_id)
            {
                continue;
            }
            if let Some(prev) = selected {
                if prev.launch_id != cand.launch_id {
                    return Err("ambiguous_application");
                }
            }
            selected = Some(cand);
        }
        if let Some(best) = selected {
            return Ok(best);
        }
        if saw_protected_match {
            return Err("protected_app");
        }
    }
    Err("application_not_found")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_unicode_names_and_rejects_paths_extensions_shells_and_protected() {
        for valid in [
            "记事本",
            "微信",
            "飞书",
            "Visual Studio Code",
            "Notepad++",
            "7-Zip",
        ] {
            assert_eq!(validate_application_query(valid), Ok(()));
        }
        for bad in [
            "",
            " notepad",
            "C:\\Windows\\notepad.exe",
            "../calc",
            "notepad.exe",
            "script.ps1",
            "shortcut.lnk",
            "powershell",
            "Developer Command Prompt for VS 2022",
            "PowerShell 7 (x64)",
            "Windows Terminal",
            "Terminal",
            "终端",
            "wt",
            "Ubuntu",
            "Debian",
            "cmd",
            "cmd.exe.lnk",
            "命令提示符",
            "regedit",
        ] {
            assert_eq!(validate_application_query(bad), Err("invalid_application"));
        }
        assert!(is_blocked_shell_identifier("C:\\Start Menu\\cmd.exe.lnk"));
        assert!(is_blocked_shell_identifier("C:\\Start Menu\\wt.exe.lnk"));
        assert!(is_blocked_shell_identifier("Windows Terminal Preview"));
        for prot in ["1Password", "Bitwarden", "KeePassXC", "WindowsSecurity"] {
            assert_eq!(validate_application_query(prot), Err("protected_app"));
        }
    }

    #[test]
    fn shortcut_target_and_args_validation_blocks_unc_scripts_shells_and_smuggled_args() {
        assert_eq!(
            validate_shortcut_target_and_args(r"C:\Program Files\Tencent\WeChat\WeChat.exe", ""),
            Ok(())
        );
        assert_eq!(
            validate_shortcut_target_and_args(
                r"C:\Users\lx\AppData\Local\Programs\Microsoft VS Code\Code.exe",
                "--new-window"
            ),
            Ok(())
        );
        for (target, args) in [
            (r"\\attacker\share\evil.exe", ""),
            (r"C:\Windows\System32\cmd.exe", ""),
            (
                r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
                "",
            ),
            (
                r"C:\Users\lx\AppData\Local\Microsoft\WindowsApps\wt.exe",
                "",
            ),
            (r"C:\Users\lx\foo\run.bat", ""),
            (r"C:\Users\lx\foo\run.ps1", ""),
            (r"C:\Users\lx\foo\run.vbs", ""),
            (r"C:\Program Files\App\app.exe", "/c whoami"),
            (r"C:\Program Files\App\app.exe", "-EncodedCommand AAAA"),
            (r"C:\Program Files\App\app.exe", "powershell -nop"),
            (r"C:\Program Files\App\app.exe", r"\\evil\share\payload.dll"),
        ] {
            assert_eq!(
                validate_shortcut_target_and_args(target, args),
                Err("invalid_application"),
                "expected blocked shortcut ({target}, {args})"
            );
        }
        assert_eq!(
            validate_shortcut_target_and_args(r"C:\Program Files\1Password\1Password.exe", ""),
            Err("protected_app")
        );
    }

    #[test]
    fn open_target_prefers_apps_folder_over_duplicate_start_shortcuts() {
        let app = |id: &str, is_apps_folder| AppCandidate {
            display_name: "Visual Studio Code".into(),
            launch_id: id.into(),
            is_apps_folder,
        };
        for entries in [
            vec![app("Code!App", true), app("Code.lnk", false)],
            vec![
                app("Code.lnk", false),
                app("Code2.lnk", false),
                app("Code!App", true),
            ],
        ] {
            assert_eq!(
                select_best_app_candidate("VS Code", &entries)
                    .unwrap()
                    .launch_id,
                "Code!App"
            );
        }
        let shortcuts = [app("Code.lnk", false), app("Other.lnk", false)];
        assert_eq!(
            select_best_app_candidate("VS Code", &shortcuts),
            Err("ambiguous_application")
        );
        assert_eq!(
            select_best_app_candidate("VS Code", &shortcuts[..1])
                .unwrap()
                .launch_id,
            "Code.lnk"
        );
    }

    #[test]
    fn open_target_requires_unique_exact_name_or_known_alias() {
        let candidate = |name: &str, id: &str| AppCandidate {
            display_name: name.into(),
            launch_id: id.into(),
            is_apps_folder: true,
        };
        let partial = [candidate("WeChat Backup", "backup")];
        assert_eq!(
            select_best_app_candidate("微信", &partial),
            Err("application_not_found")
        );
        let distinct = [candidate("WeChat", "first"), candidate("微信", "second")];
        assert_eq!(
            select_best_app_candidate("Wechat", &distinct),
            Err("ambiguous_application")
        );
        let repeated = [candidate("WeChat", "first"), candidate("微信", "first")];
        assert_eq!(
            select_best_app_candidate("微信", &repeated)
                .unwrap()
                .launch_id,
            "first"
        );
        assert_eq!(resolve_system_app("计算器"), Some(SystemApp::Calculator));
        assert_eq!(resolve_system_app("Calc"), Some(SystemApp::Calculator));
        let chrome = [candidate("Google Chrome", "Chrome")];
        assert_eq!(
            select_best_app_candidate("谷歌浏览器", &chrome)
                .unwrap()
                .launch_id,
            "Chrome"
        );
    }

    #[test]
    fn exact_matcher_supports_bilingual_aliases_and_skips_uninstallers() {
        let catalog = vec![
            AppCandidate {
                display_name: "卸载 微信".into(),
                launch_id: "C:\\ProgramData\\Start Menu\\Uninstall WeChat.lnk".into(),
                is_apps_folder: false,
            },
            AppCandidate {
                display_name: "WeChat".into(),
                launch_id: "Tencent.WeChat!App".into(),
                is_apps_folder: true,
            },
            AppCandidate {
                display_name: "Microsoft Visual Studio Code".into(),
                launch_id: "Microsoft.VisualStudioCode!App".into(),
                is_apps_folder: true,
            },
            AppCandidate {
                display_name: "飞书 Feishu".into(),
                launch_id: "C:\\Users\\lx\\Start Menu\\Feishu.lnk".into(),
                is_apps_folder: false,
            },
            AppCandidate {
                display_name: "1Password 8".into(),
                launch_id: "AgileBits.1Password!App".into(),
                is_apps_folder: true,
            },
        ];

        // Bilingual synonym + uninstaller skipped
        let wechat = select_best_app_candidate("微信", &catalog).unwrap();
        assert_eq!(wechat.launch_id, "Tencent.WeChat!App");

        // Shorthand "VS Code" matches "Microsoft Visual Studio Code"
        let vscode = select_best_app_candidate("VS Code", &catalog).unwrap();
        assert_eq!(vscode.launch_id, "Microsoft.VisualStudioCode!App");

        // Known bilingual alias "飞书" matches "飞书 Feishu"
        let feishu = select_best_app_candidate("飞书", &catalog).unwrap();
        assert_eq!(feishu.display_name, "飞书 Feishu");

        // Single-char query does not spuriously substring-match
        assert_eq!(
            select_best_app_candidate("M", &catalog),
            Err("application_not_found")
        );
    }
}
