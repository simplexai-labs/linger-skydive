//! Cross-platform, unit-testable Windows application name validation, bilingual
//! (`zh-CN` / `en-US`) alias resolution, security blocklists, and deterministic
//! `Exact -> Prefix/Word -> Substring` fuzzy matching across `shell:AppsFolder`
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
        "explorer" | "file explorer" | "windows explorer" | "文件资源管理器" | "资源管理器" | "此电脑" => {
            Some(SystemApp::Explorer)
        }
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
        "飞书" | "feishu" | "lark" => &["飞书", "feishu", "lark"],
        "钉钉" | "dingtalk" => &["钉钉", "dingtalk"],
        "vscode" | "vs code" | "code" | "visual studio code" => {
            &["visual studio code", "vscode", "vs code"]
        }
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

fn score_candidate(norm_name: &str, query_variants: &[String]) -> Option<u8> {
    if norm_name.is_empty() {
        return None;
    }
    let words: Vec<&str> = norm_name
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .collect();
    let mut best: Option<u8> = None;
    let mut update = |tier: u8| {
        best = Some(best.map_or(tier, |cur| cur.min(tier)));
    };
    for q in query_variants {
        let q_chars = q.chars().count();
        if norm_name == q {
            update(0);
            continue;
        }
        if (q_chars >= 2 && norm_name.starts_with(q)) || words.iter().any(|w| *w == q) {
            update(1);
            continue;
        }
        if q_chars >= 2 && (words.iter().any(|w| w.starts_with(q.as_str())) || norm_name.contains(q.as_str())) {
            update(2);
        }
    }
    best
}

pub fn select_best_app_candidate<'a>(
    query: &str,
    candidates: &'a [AppCandidate],
) -> Result<&'a AppCandidate> {
    validate_application_query(query)?;
    let norm_query = normalize_app_key(query);
    let variants = expand_query_synonyms(&norm_query);

    let mut saw_protected_match = false;
    let mut scored: Vec<(u8, usize, bool, String, &'a AppCandidate)> = Vec::new();

    for cand in candidates {
        if cand.launch_id.is_empty() || is_uninstaller_name(&cand.display_name) {
            continue;
        }
        let norm_name = normalize_app_key(&cand.display_name);
        let Some(tier) = score_candidate(&norm_name, &variants) else {
            continue;
        };
        if is_protected_identifier(&cand.display_name) || is_protected_identifier(&cand.launch_id) {
            saw_protected_match = true;
            continue;
        }
        if is_blocked_shell_identifier(&cand.display_name)
            || is_blocked_shell_identifier(&cand.launch_id)
        {
            continue;
        }
        let char_len = norm_name.chars().count();
        // Prefer AppsFolder AUMID (`!is_apps_folder == false`) on ties, then shorter display name.
        scored.push((tier, char_len, !cand.is_apps_folder, norm_name, cand));
    }

    if scored.is_empty() {
        return Err(if saw_protected_match {
            "protected_app"
        } else {
            "application_not_found"
        });
    }

    scored.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| a.3.cmp(&b.3))
    });

    Ok(scored[0].4)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_unicode_names_and_rejects_paths_extensions_shells_and_protected() {
        for valid in ["记事本", "微信", "飞书", "Visual Studio Code", "Notepad++", "7-Zip"] {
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
            validate_shortcut_target_and_args(
                r"C:\Program Files\Tencent\WeChat\WeChat.exe",
                ""
            ),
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
            (r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe", ""),
            (r"C:\Users\lx\AppData\Local\Microsoft\WindowsApps\wt.exe", ""),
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
    fn fuzzy_matcher_ranks_exact_then_prefix_then_substring_and_skips_uninstallers() {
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

        // Prefix CJK match "飞书" matches "飞书 Feishu"
        let feishu = select_best_app_candidate("飞书", &catalog).unwrap();
        assert_eq!(feishu.display_name, "飞书 Feishu");

        // Single-char query does not spuriously substring-match
        assert_eq!(
            select_best_app_candidate("M", &catalog),
            Err("application_not_found")
        );
    }
}
