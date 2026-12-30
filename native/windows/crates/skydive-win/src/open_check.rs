//! Arrival checks shared by the Windows launcher and portable contract tests.
use crate::app_match::SystemApp;
use skydive_proto::{OpenEvidence, Result};
use std::time::{Duration, Instant};

pub fn can_retry_on_page(reason: &str) -> bool {
    matches!(
        reason,
        "stale_context"
            | "stale_display_frame"
            | "stale_lease_epoch"
            | "stale_target"
            | "outside_window"
            | "unknown_element_ref"
            | "element_not_found"
            | "ax_action_failed"
    ) || reason.starts_with("stale_target:")
}

pub enum ExpectedApp {
    Activated(u32),
    Executable(String),
    System(SystemApp, String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ForegroundSample {
    pub evidence: OpenEvidence,
    pub content_pid: u32,
}

/// Local launch context, never serialized or logged.
pub struct VerifiedLaunch {
    pub expected: ExpectedApp,
    pub page: Option<String>,
    pub sample: ForegroundSample,
    pub deadline: Instant,
}

impl VerifiedLaunch {
    pub fn confirms_page(
        &self,
        pid: u32,
        window: Option<u32>,
        observe: impl FnOnce(&ExpectedApp, &str) -> Option<ForegroundSample>,
    ) -> bool {
        let Some(page) = self.page.as_deref() else {
            return false;
        };
        self.sample.evidence.kind == skydive_proto::OpenKind::Url
            && self.sample.evidence.pid == pid
            && Some(self.sample.evidence.window_id) == window
            && Instant::now() < self.deadline
            && observe(&self.expected, page) == Some(self.sample)
            && Instant::now() < self.deadline
    }

    pub fn capture<T>(
        &self,
        mut observe: impl FnMut(&ExpectedApp, Option<&str>, Duration) -> Option<ForegroundSample>,
        capture: impl FnOnce() -> Result<T>,
    ) -> Result<T> {
        let mut verify = || {
            let left = self
                .deadline
                .checked_duration_since(Instant::now())
                .ok_or("effect_unknown")?;
            if observe(&self.expected, self.page.as_deref(), left) != Some(self.sample)
                || Instant::now() >= self.deadline
            {
                return Err("effect_unknown");
            }
            Ok(())
        };
        verify()?;
        let pixels = capture()?;
        verify()?;
        Ok(pixels)
    }
}

pub fn unique_top_document<T>(documents: impl IntoIterator<Item = Option<(T, bool)>>) -> Option<T> {
    let mut selected = None;
    for candidate in documents {
        let (page, top_level) = candidate?;
        if top_level && selected.replace(page).is_some() {
            return None;
        }
    }
    selected
}

impl ExpectedApp {
    pub fn matches(&self, pid: u32, image: &str, package: Option<&str>, class: &str) -> bool {
        if pid == 0 || image.is_empty() {
            return false;
        }
        let same_exe = |target: &str| {
            image.eq_ignore_ascii_case(target.strip_prefix(r"\\?\").unwrap_or(target))
        };
        let (app, target) = match self {
            Self::Activated(expected) => return *expected == pid,
            Self::Executable(path) => return same_exe(path),
            Self::System(app, target) => (*app, target.as_str()),
        };
        // Explorer also owns the taskbar and desktop. Neither is a file window.
        if app == SystemApp::Explorer {
            return same_exe(target) && matches!(class, "CabinetWClass" | "ExploreWClass");
        }
        if same_exe(target) {
            return true;
        }
        // Modern Windows can forward a system .exe or URI to a packaged app.
        let family = match app {
            SystemApp::Calculator => "Microsoft.WindowsCalculator_8wekyb3d8bbwe",
            SystemApp::Notepad => "Microsoft.WindowsNotepad_8wekyb3d8bbwe",
            SystemApp::Paint => "Microsoft.Paint_8wekyb3d8bbwe",
            SystemApp::Settings => "windows.immersivecontrolpanel_cw5n1h2txyewy",
            SystemApp::SnippingTool => "Microsoft.ScreenSketch_8wekyb3d8bbwe",
            SystemApp::Clock => "Microsoft.WindowsAlarms_8wekyb3d8bbwe",
            SystemApp::Photos => "Microsoft.Windows.Photos_8wekyb3d8bbwe",
            SystemApp::Store => "Microsoft.WindowsStore_8wekyb3d8bbwe",
            _ => return false,
        };
        package.is_some_and(|name| name.eq_ignore_ascii_case(family))
    }
}

// The request has already passed web() validation. Keep the original spelling
// of explicit ports and all resource bytes, including case and percent escapes.
pub fn same_page(requested: &str, active: &str) -> bool {
    fn split(text: &str) -> Option<(&str, &str)> {
        let (scheme, rest) = text.split_once("://")?;
        if !scheme.eq_ignore_ascii_case("https") && !scheme.eq_ignore_ascii_case("http") {
            return None;
        }
        let n = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        if n == 0 || rest[..n].contains('@') {
            return None;
        }
        let (origin, suffix) = text.split_at(scheme.len() + 3 + n);
        let resource = match suffix.strip_prefix('/') {
            Some(s) if s.is_empty() || s.starts_with(['?', '#']) => s,
            _ => suffix,
        };
        Some((origin, resource))
    }
    match (split(requested), split(active)) {
        (Some((a, x)), Some((b, y))) => a.eq_ignore_ascii_case(b) && x == y,
        _ => false,
    }
}

/// Require two positive samples of the same visible foreground window. A
/// focus change, missing page, or deadline invalidates an earlier sample.
pub fn wait_for_activation(
    deadline: Instant,
    mut check: impl FnMut() -> Result<()>,
    mut sample: impl FnMut(Duration) -> Option<ForegroundSample>,
) -> Result<ForegroundSample> {
    let mut previous = None;
    while let Some(left) = deadline.checked_duration_since(Instant::now()) {
        // The OS already accepted the launch. Takeover is reported separately
        // by the hook, and interrupting verification leaves the effect unknown.
        if check().is_err() {
            break;
        }
        let observed = sample(left);
        let now = Instant::now();
        if now >= deadline || check().is_err() {
            break;
        }
        match (previous, observed) {
            (Some((proof, since)), Some(current)) if current == proof => {
                if now.duration_since(since) >= Duration::from_millis(80) {
                    return Ok(current);
                }
            }
            _ => previous = observed.map(|proof| (proof, now)),
        }
        std::thread::sleep((deadline - now).min(Duration::from_millis(25)));
    }
    Err("effect_unknown")
}

#[cfg(test)]
mod tests {
    use super::*;
    use skydive_proto::OpenKind;

    #[test]
    fn open_target_verifies_actual_process_and_rejects_lookalikes() {
        let calc = ExpectedApp::System(
            SystemApp::Calculator,
            r"C:\Windows\System32\calc.exe".into(),
        );
        assert!(calc.matches(12, r"C:\Windows\System32\CALC.exe", None, ""));
        assert!(calc.matches(
            12,
            "CalculatorApp.exe",
            Some("Microsoft.WindowsCalculator_8wekyb3d8bbwe"),
            ""
        ));
        assert!(!calc.matches(12, r"C:\Elsewhere\calc.exe", None, ""));
        assert!(!calc.matches(
            12,
            "Notes.exe",
            Some("Microsoft.WindowsNotepad_8wekyb3d8bbwe"),
            ""
        ));
        let explorer = ExpectedApp::System(SystemApp::Explorer, r"C:\Windows\explorer.exe".into());
        assert!(explorer.matches(1, r"C:\Windows\explorer.exe", None, "CabinetWClass"));
        assert!(!explorer.matches(1, r"C:\Windows\explorer.exe", None, "Shell_TrayWnd"));
        let app = ExpectedApp::Activated(12);
        assert!(app.matches(12, "app.exe", None, ""));
        assert!(!app.matches(13, "app.exe", None, ""));
        let shortcut = ExpectedApp::Executable(r"C:\Programs\app.exe".into());
        assert!(shortcut.matches(13, r"C:\Programs\APP.EXE", None, ""));
        assert!(!shortcut.matches(13, r"C:\Other\app.exe", None, ""));
    }

    #[test]
    fn open_target_requires_exact_active_page_including_explicit_port_and_resource_case() {
        let target = "https://example.com:443/Path?a=B#Tag";
        assert!(same_page(target, "HTTPS://EXAMPLE.COM:443/Path?a=B#Tag"));
        assert!(same_page("https://example.com", "https://example.com/"));
        assert!(same_page(
            "https://example.com?a=A",
            "https://example.com/?a=A"
        ));
        for other in [
            "",
            "example.com:443/Path?a=B#Tag",
            "chrome-error://chromewebdata/",
            "http://example.com:443/Path?a=B#Tag",
            "https://example.com/Path?a=B#Tag",
            "https://example.com:443/path?a=B#Tag",
            "https://example.com:443/Path?a=b#Tag",
            "https://example.com:443/Path?a=B#tag",
            "https://other.test:443/Path?a=B#Tag",
            "https://example.com:443/Path?a=B",
        ] {
            assert!(!same_page(target, other));
        }
    }

    #[test]
    fn open_capture_rechecks_same_window_url_before_and_after_pixels_without_retry() {
        let page = "https://example.test/A";
        let other = "https://example.test/B";
        let sample = ForegroundSample {
            evidence: OpenEvidence {
                kind: OpenKind::Url,
                pid: 41,
                window_id: 42,
            },
            content_pid: 41,
        };
        for (pages, expected, count) in [
            ([other, page], Err("effect_unknown"), 0),
            ([page, other], Err("effect_unknown"), 1),
            ([page, page], Ok(1), 1),
        ] {
            let launch = VerifiedLaunch {
                expected: ExpectedApp::Executable("browser.exe".into()),
                page: Some(page.into()),
                sample,
                deadline: Instant::now() + Duration::from_secs(1),
            };
            let mut captures = 0;
            let mut active = pages.into_iter();
            let result = launch.capture(
                |app, requested, _| {
                    assert!(app.matches(41, "browser.exe", None, ""));
                    same_page(requested.unwrap(), active.next().unwrap()).then_some(sample)
                },
                || {
                    captures += 1;
                    Ok(captures)
                },
            );
            assert_eq!(result, expected);
            assert_eq!(captures, count);
        }
    }

    #[test]
    fn open_capture_rechecks_app_and_child_pid_inside_a_reused_host() {
        let sample = ForegroundSample {
            evidence: OpenEvidence {
                kind: OpenKind::App,
                pid: 41,
                window_id: 42,
            },
            content_pid: 61,
        };
        let changed = ForegroundSample {
            content_pid: 62,
            ..sample
        };
        for samples in [
            [Some(changed), Some(sample)],
            [Some(sample), Some(changed)],
            [Some(sample), None],
        ] {
            let launch = VerifiedLaunch {
                expected: ExpectedApp::Activated(61),
                page: None,
                sample,
                deadline: Instant::now() + Duration::from_secs(1),
            };
            let mut observed = samples.into_iter();
            let result = launch.capture(
                |app, page, _| {
                    assert!(app.matches(61, "app.exe", None, "") && page.is_none());
                    observed.next().unwrap()
                },
                || Ok(()),
            );
            assert_eq!(result, Err("effect_unknown"));
        }
    }

    #[test]
    fn review_open_uses_only_one_top_level_document_and_ignores_nested_frames() {
        let page = Some(("page", true));
        let nested = Some(("iframe", false));
        assert_eq!(unique_top_document([nested, page, nested]), Some("page"));
        assert_eq!(unique_top_document([nested]), None);
        assert_eq!(unique_top_document([page, Some(("second", true))]), None);
        assert_eq!(unique_top_document([page, None]), None);
    }

    #[test]
    fn retry_keeps_document_checks_only_for_pre_dispatch_rejections() {
        for reason in [
            "stale_context",
            "stale_display_frame",
            "stale_lease_epoch",
            "unknown_element_ref",
            "stale_target:button",
        ] {
            assert!(can_retry_on_page(reason));
        }
        for reason in [
            "effect_unknown",
            "privacy_suppressed",
            "escape_killswitch",
            "user_takeover",
            "release_unverified",
        ] {
            assert!(!can_retry_on_page(reason));
        }
    }

    #[test]
    fn periodic_frame_requires_the_original_document_and_content_process() {
        let sample = ForegroundSample {
            evidence: OpenEvidence {
                kind: OpenKind::Url,
                pid: 40,
                window_id: 42,
            },
            content_pid: 100,
        };
        let mut page = VerifiedLaunch {
            expected: ExpectedApp::Activated(40),
            page: Some("https://example.test/Path".into()),
            sample,
            deadline: Instant::now() + Duration::from_secs(30),
        };
        assert!(page.confirms_page(40, Some(42), |_, url| {
            assert_eq!(url, "https://example.test/Path");
            Some(sample)
        }));
        assert!(!page.confirms_page(40, Some(42), |_, _| None));
        assert!(
            !page.confirms_page(40, Some(42), |_, _| Some(ForegroundSample {
                content_pid: 101,
                ..sample
            }))
        );
        assert!(!page.confirms_page(40, Some(43), |_, _| panic!("wrong window")));
        assert!(!page.confirms_page(41, Some(42), |_, _| panic!("wrong process")));
        page.deadline = Instant::now();
        assert!(!page.confirms_page(40, Some(42), |_, _| panic!("expired")));
    }

    #[test]
    fn review_open_requires_stable_content_pid_behind_the_same_frame_host() {
        let evidence = OpenEvidence {
            kind: OpenKind::App,
            pid: 40,
            window_id: 42,
        };
        let mut pid = 100;
        let result = wait_for_activation(
            Instant::now() + Duration::from_millis(155),
            || Ok(()),
            |_| {
                pid += 1;
                Some(ForegroundSample {
                    evidence,
                    content_pid: pid,
                })
            },
        );
        assert_eq!(result, Err("effect_unknown"));
        assert_eq!(
            wait_for_activation(
                Instant::now() + Duration::from_millis(500),
                || Ok(()),
                |_| Some(ForegroundSample {
                    evidence,
                    content_pid: 123
                })
            ),
            Ok(ForegroundSample {
                evidence,
                content_pid: 123
            })
        );
    }

    #[test]
    fn open_target_requires_stable_arrival_and_allows_same_window_reuse() {
        let proof = OpenEvidence {
            kind: OpenKind::App,
            pid: 11,
            window_id: 12,
        };
        let deadline = || Instant::now() + Duration::from_millis(500);
        let sample = ForegroundSample {
            evidence: proof,
            content_pid: proof.pid,
        };
        assert_eq!(
            wait_for_activation(deadline(), || Ok(()), |_| Some(sample)),
            Ok(sample)
        );
        let mut samples = [Some(sample), None].into_iter();
        assert_eq!(
            wait_for_activation(
                Instant::now() + Duration::from_millis(125),
                || Ok(()),
                |_| samples.next().flatten()
            ),
            Err("effect_unknown")
        );
        assert_eq!(
            wait_for_activation(Instant::now(), || Ok(()), |_| Some(sample)),
            Err("effect_unknown")
        );
        assert_eq!(
            wait_for_activation(deadline(), || Err("user_stop"), |_| panic!("cancelled")),
            Err("effect_unknown")
        );
    }
}
