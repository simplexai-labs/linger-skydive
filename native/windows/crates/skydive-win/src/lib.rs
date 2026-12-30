pub mod aec;
pub mod app_match;
pub mod capsule_state;
pub mod takeover;
pub mod window_geometry;
use skydive_proto as _;

#[cfg(windows)]
mod audio;
#[cfg(windows)]
mod capsule;
#[cfg(windows)]
pub mod capture;
#[cfg(windows)]
mod hooks;
#[cfg(windows)]
mod input;
#[cfg(any(windows, test))]
mod mic_session;
#[cfg(windows)]
mod open;
#[cfg(any(windows, test))]
mod open_check;
#[cfg(windows)]
mod overlay;
#[cfg(windows)]
mod startup;
#[cfg(windows)]
mod table;
#[cfg(windows)]
mod uia;

#[cfg(windows)]
mod win_platform {
    use super::*;
    use serde_json::{json, Value};
    use skydive_proto::{Backend, Cancel, Frame, OpenEvidence, Result};
    use std::{
        cell::Cell,
        sync::mpsc::Receiver,
        time::{Duration, Instant},
    };
    use windows::Win32::Foundation::POINT;

    thread_local! {
        static LAST_CAPTURE_STAMP: Cell<Option<(bool, Instant)>> = const { Cell::new(None) };
    }

    pub fn record_last_capture_stamp(is_fresh: bool, captured_at: Instant) {
        LAST_CAPTURE_STAMP.with(|cell| cell.set(Some((is_fresh, captured_at))));
    }

    pub fn take_last_capture_stamp() -> Option<(bool, Instant)> {
        LAST_CAPTURE_STAMP.with(|cell| cell.take())
    }

    pub struct Platform {
        hooks: hooks::Hooks,
        held: input::Held,
        capture: capture::Capture,
        pending_open: Option<open_check::VerifiedLaunch>,
        active_page: Option<(String, open_check::VerifiedLaunch)>,
        automation: uia::Automation,
        audio: audio::AudioEngine,
        hud: overlay::HudOverlay,
        capsule: Option<capsule::CapsuleUi>,
        capsule_exempt_bound: bool,
        routes: Receiver<&'static str>,
        last_route: Option<&'static str>,
        active: bool,
        driving: bool,
        owner: Option<(usize, u32)>,
        restricted: Option<(usize, u32)>,
        launcher_target: Option<(usize, u32)>,
        interrupted_at: Option<Instant>,
        bounds: Option<[i32; 4]>,
        peek_display_id: Option<u32>,
        locked_display_id: Option<u32>,
        hotkey: bool,
        pointer_speed_mode: input::PointerSpeedMode,
        host: Option<u32>,
        recent: table::Recent,
    }

    impl Backend for Platform {
        fn new() -> Result<Self> {
            startup::init()?;
            let held = input::Held::default();
            let hooks = hooks::Hooks::new(held.clone())?;
            let restricted = std::env::var_os("SKYDIVE_RESTRICT_WINDOW")
                .map(|v| parse_window(v.to_str().ok_or("invalid_window")?))
                .transpose()?;
            let mut capsule_exempt_bound = false;
            let capsule =
                if restricted.is_none() && std::env::var_os("SKYDIVE_DISABLE_CAPSULE").is_none() {
                    let ui = capsule::CapsuleUi::new(hooks.capsule_keys());
                    let hwnd = ui.hwnd();
                    if hwnd != 0 {
                        hooks.set_exempt_hwnd(hwnd);
                        capsule_exempt_bound = true;
                    }
                    Some(ui)
                } else {
                    None
                };
            Ok(Self {
                hooks,
                held,
                capture: capture::Capture::new(),
                pending_open: None,
                active_page: None,
                automation: uia::Automation::new()?,
                audio: audio::AudioEngine::new(),
                hud: overlay::HudOverlay::new(),
                capsule,
                capsule_exempt_bound,
                routes: audio::watch(),
                last_route: None,
                active: false,
                driving: false,
                owner: None,
                restricted,
                launcher_target: None,
                interrupted_at: None,
                bounds: None,
                peek_display_id: None,
                locked_display_id: None,
                hotkey: false,
                pointer_speed_mode: input::PointerSpeedMode::Balanced,
                host: None,
                recent: table::Recent::default(),
            })
        }

        fn session_type(&self) -> &'static str {
            "windows"
        }

        fn capabilities(&self) -> Vec<&'static str> {
            let mut caps = vec![
                "capture",
                "ax",
                "audio_route",
                "playback_state",
                "audio.playback_gen",
            ];
            if self.audio.has_microphone() {
                caps.extend(["mic", "mic_control"]);
            } else {
                caps.push("mic_control");
            }
            if self.audio.has_aec3() {
                caps.push("audio.aec3_verified_v1");
            }
            if self.hud.is_excluded_from_capture()
                && self
                    .capsule
                    .as_ref()
                    .is_none_or(|c| c.is_excluded_from_capture())
            {
                caps.push("hud.capture_excluded");
            }
            if self.capsule.as_ref().is_some_and(|c| c.hwnd() != 0) {
                caps.push("native_capsule");
            }
            if self.hotkey {
                caps.push("hotkey");
            }
            if self.hooks.check().is_ok() {
                caps.extend(["input", "takeover"]);
            }
            caps
        }

        fn set_confirm_pending(&mut self, pending: bool) {
            self.hooks.set_confirm_pending(pending);
            if !pending {
                self.hud.event("confirm.resolved", &json!({}));
            }
        }

        fn set_exempt_hwnd(&mut self, hwnd: isize) {
            self.hooks.set_exempt_hwnd(hwnd);
        }

        fn mic_control(&mut self, action: &str) -> Result<&'static str> {
            self.audio.mic_control(action)
        }

        fn poll_mic(&mut self) -> Vec<Vec<u8>> {
            self.audio.poll_mic()
        }

        fn push_tts_pcm(&mut self, pcm16_le_24k: &[u8]) {
            self.audio.push_tts_pcm(pcm16_le_24k);
        }

        fn clear_tts(&mut self) {
            self.audio.clear_tts();
        }

        fn hud_event(&mut self, kind: &str, data: &Value) {
            self.hud.event(kind, data);
            if let Some(ref cap) = self.capsule {
                cap.event(kind, data);
            }
        }

        fn begin_task(&mut self) {
            self.recent = table::Recent::default();
            self.peek_display_id = None;
            self.owner = if self.restricted.is_some() {
                self.restricted.or(self.launcher_target.take())
            } else {
                None
            };
        }

        fn active(&mut self, enabled: bool) -> Result<()> {
            self.active = false;
            self.driving = false;
            self.interrupted_at = None;
            if !enabled {
                self.capture.stop_monitor_stream();
                self.launcher_target = None;
                self.bounds = None;
            }
            self.release_checked()?;
            if enabled {
                self.held.check()?;
                startup::interactive()?;
            }
            self.hooks.active(enabled)?;
            self.active = enabled;
            Ok(())
        }

        fn set_driving(&mut self, driving: bool) -> Result<()> {
            if !self.active && driving {
                return Err("tcc_denied");
            }
            if !driving {
                self.driving = false;
                return self.hooks.set_driving(false);
            }
            self.held.check()?;
            startup::interactive()?;
            self.hooks.set_driving(true)?;
            self.driving = true;
            Ok(())
        }

        fn finish_driving_pointer(&mut self) {
            self.driving = false;
            let current = input::cursor().ok().map(|p| (p.x, p.y));
            if let Some((ox, oy)) = self.hooks.take_return_position(current) {
                if self.held.has_active_holds() {
                    return;
                }
                let _ = input::silent_warp_cursor(POINT { x: ox, y: oy });
            }
        }

        fn host_pid(&mut self, pid: u32) {
            self.host = Some(pid);
        }

        fn poll(&mut self) -> Vec<(&'static str, Value)> {
            if !self.capsule_exempt_bound {
                if let Some(ref cap) = self.capsule {
                    let hwnd = cap.hwnd();
                    if hwnd != 0 {
                        self.hooks.set_exempt_hwnd(hwnd);
                        self.capsule_exempt_bound = true;
                    }
                }
            }
            let interrupts = self.hooks.poll();
            // A just-submitted input must reach the host before its Escape.
            let mut events = self.capsule.as_ref().map(|c| c.poll()).unwrap_or_default();
            events.extend(self.audio.poll_events());
            events.extend(interrupts);
            if events.iter().any(|(k, _)| *k == "computer.input.nack") {
                self.driving = false;
            }
            if let Some(pid) = self.host {
                if self.active
                    && events.iter().any(|(k, d)| {
                        *k == "launcher.event"
                            && matches!(d["action"].as_str(), Some("tap" | "hold_start"))
                    })
                {
                    let hwnd =
                        unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow() };
                    self.launcher_target =
                        Some((hwnd.0 as usize, startup::owner(hwnd).unwrap_or(0)));
                    let _ = unsafe {
                        windows::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow(pid)
                    };
                }
            }
            if self.active && self.held.check().is_err() {
                events.push(("session.revoked", json!({"reason":"release_unverified"})));
            }
            if let Ok(route) = self.routes.try_recv() {
                if self.last_route != Some(route) {
                    self.last_route = Some(route);
                    self.audio.set_route(route);
                    events.push((
                        "audio.route",
                        json!({
                            "route": route,
                            "aec_full_duplex": route == "speaker" && self.audio.has_aec3(),
                        }),
                    ));
                }
            }
            events
        }

        fn target_rect(&self) -> Option<[i32; 4]> {
            self.bounds
        }

        fn set_peek_display(&mut self, display_id: Option<u32>) {
            self.peek_display_id = display_id;
        }

        fn set_locked_display(&mut self, display_id: Option<u32>) {
            self.locked_display_id = display_id;
        }

        fn capture_static_display(&mut self, display_id: u32) -> Result<Frame> {
            if !self.active {
                return Err("tcc_denied");
            }
            if self.restricted.is_some() {
                return Err("window_only");
            }
            if display_id == 0 {
                return Err("invalid_display");
            }
            if startup::has_visible_protected_window() {
                return Err("privacy_suppressed");
            }
            let target = startup::Target::current_with_peek(true, Some(display_id))?;
            let before = self.automation.inspect(&target, None, true)?;
            // Use pure one-shot GDI BitBlt so static peeks never tear down or
            // re-create the live primary display's WGC MonitorStream.
            let mut rgb = self.capture.image_static_monitor(&target)?;
            if startup::has_visible_protected_window() {
                return Err("privacy_suppressed");
            }
            let rect = target.rect();
            if !before.password_rects.is_empty() {
                skydive_proto::image::mask_rgb_rects(
                    &mut rgb,
                    rect[2] as u32,
                    rect[3] as u32,
                    rect,
                    &before.password_rects,
                    4,
                );
            }
            let cursor =
                input::cursor().unwrap_or(windows::Win32::Foundation::POINT { x: 0, y: 0 });
            Ok(Frame {
                rgb,
                width: rect[2] as u32,
                height: rect[3] as u32,
                rect,
                display_id: target.display(),
                scale: target.scale,
                cursor: [cursor.x, cursor.y],
                pid: target.pid.max(1),
                window_id: None,
                app_id: target.app,
                focus: before.focus,
                elements: Vec::new(),
                truncated: false,
            })
        }

        fn display_topology(
            &self,
            active_display_id: u32,
            active_rect: [i32; 4],
            active_scale: f64,
        ) -> (Vec<Value>, Vec<Value>) {
            let monitors = startup::enumerate_monitors();
            if monitors.is_empty() {
                return (
                    vec![json!({
                        "display_id": active_display_id,
                        "rect": active_rect,
                        "scale": active_scale,
                        "is_active": true,
                        "is_primary": true
                    })],
                    Vec::new(),
                );
            }
            let displays = monitors
                .iter()
                .map(|m| {
                    json!({
                        "display_id": m.display_id,
                        "rect": m.rect,
                        "scale": m.scale,
                        "is_active": m.display_id == active_display_id,
                        "is_primary": m.is_primary,
                    })
                })
                .collect::<Vec<_>>();
            let other_wins = if self.restricted.is_none() {
                startup::enumerate_other_display_windows(&monitors, active_display_id)
            } else {
                Vec::new()
            };
            (displays, other_wins)
        }

        fn pause_capture(&mut self) {
            self.capture.stop_monitor_stream();
        }

        fn capture_for_open(&mut self, proof: OpenEvidence, command: &str) -> Result<Frame> {
            if self.pending_open.as_ref().map(|p| p.sample.evidence) != Some(proof) {
                self.pending_open = None;
                return Err("effect_unknown");
            }
            let frame = self.capture()?;
            if let Some((id, _)) = &mut self.active_page {
                *id = command.to_owned();
            }
            Ok(frame)
        }

        fn verified_page_command(&mut self, frame: &Frame) -> Option<&str> {
            let (id, page) = self.active_page.as_ref()?;
            let valid = !id.is_empty()
                && page.confirms_page(frame.pid, frame.window_id, |expected, url| unsafe {
                    open::foreground_evidence(
                        expected,
                        Some(url),
                        &self.automation,
                        Duration::from_millis(150),
                    )
                });
            if !valid {
                self.active_page = None;
                return None;
            }
            self.active_page.as_ref().map(|(id, _)| id.as_str())
        }

        fn capture(&mut self) -> Result<Frame> {
            let pending_open = self.pending_open.take();
            let _ = take_last_capture_stamp();
            if !self.active {
                return Err("tcc_denied");
            }
            if self.restricted.is_none() {
                let effective_display =
                    startup::effective_display_id(self.peek_display_id, self.locked_display_id);
                let target = startup::Target::current_with_peek(true, effective_display)?;
                self.interrupted_at = None;
                let foreground = target.foreground_window_id();
                let before = self.automation.inspect(&target, None, true)?;
                let captured = if let Some(mut opened) = pending_open {
                    if foreground != Some(opened.sample.evidence.window_id)
                        || target.pid != opened.sample.evidence.pid
                    {
                        return Err("effect_unknown");
                    }
                    let pixels = opened.capture(
                        |expected, page, remaining| unsafe {
                            open::foreground_evidence(expected, page, &self.automation, remaining)
                        },
                        || self.capture.image_stamped(&target),
                    )?;
                    if opened.page.is_some() {
                        opened.deadline = Instant::now() + Duration::from_secs(120);
                        self.active_page = Some((String::new(), opened));
                    }
                    pixels
                } else {
                    let frame = self.capture.image_stamped(&target)?;
                    // A static browser may yield only cached WGC pixels. Take
                    // one new sample before rechecking the active document.
                    if !frame.is_fresh && self.active_page.is_some() {
                        self.capture.stop_monitor_stream();
                        self.capture.image_stamped(&target)?
                    } else {
                        frame
                    }
                };
                let mut rgb = captured.rgb;
                let is_fresh = self.capture.last_capture_is_fresh();
                let captured_at = self
                    .capture
                    .last_captured_at()
                    .unwrap_or(captured.captured_at);
                if startup::has_visible_protected_window() {
                    return Err("privacy_suppressed");
                }
                let rect = target.rect();
                if !before.password_rects.is_empty() {
                    skydive_proto::image::mask_rgb_rects(
                        &mut rgb,
                        rect[2] as u32,
                        rect[3] as u32,
                        rect,
                        &before.password_rects,
                        4,
                    );
                }
                let cursor = input::cursor()?;
                let r = target.window;
                self.bounds = Some([r.left, r.top, r.right - r.left, r.bottom - r.top]);
                let table = self.recent.resolve(&before.focus, before.table);
                record_last_capture_stamp(is_fresh, captured_at);
                return Ok(Frame {
                    rgb,
                    width: rect[2] as u32,
                    height: rect[3] as u32,
                    rect,
                    display_id: target.display(),
                    scale: target.scale,
                    cursor: [cursor.x, cursor.y],
                    pid: target.pid.max(1),
                    window_id: foreground
                        .filter(|id| is_fresh && target.foreground_window_id() == Some(*id)),
                    app_id: target.app,
                    focus: before.focus,
                    elements: table.elements,
                    truncated: table.truncated,
                });
            }

            let hwnd = unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow() };
            if let Some((id, pid)) = self.owner {
                if hwnd.0 as usize != id || startup::owner(hwnd).ok() != Some(pid) {
                    self.release_checked()?;
                    if self
                        .interrupted_at
                        .get_or_insert_with(Instant::now)
                        .elapsed()
                        < Duration::from_millis(850)
                    {
                        return Err("foreground_transition");
                    }
                    return Err("stale_context");
                }
            }
            let target = startup::Target::current()?;
            if target.hwnd != hwnd || self.owner.is_some_and(|(_, pid)| pid != target.pid) {
                return Err("stale_context");
            }
            self.owner = Some((hwnd.0 as usize, target.pid));
            self.interrupted_at = None;
            let before = self.automation.inspect(&target, None, true)?;
            let captured = self.capture.image_stamped(&target)?;
            let rgb = captured.rgb;
            let is_fresh = self.capture.last_capture_is_fresh();
            let captured_at = self
                .capture
                .last_captured_at()
                .unwrap_or(captured.captured_at);
            let after = self.automation.inspect(&target, None, false)?;
            if before.focus != after.focus || startup::Target::current()? != target {
                return Err("stale_context");
            }
            let cursor = input::cursor()?;
            let rect = target.rect();
            let r = target.window;
            self.bounds = Some([r.left, r.top, r.right - r.left, r.bottom - r.top]);
            let table = self.recent.resolve(&before.focus, before.table);
            record_last_capture_stamp(is_fresh, captured_at);
            Ok(Frame {
                rgb,
                width: rect[2] as u32,
                height: rect[3] as u32,
                rect,
                display_id: target.display(),
                scale: target.scale,
                cursor: [cursor.x, cursor.y],
                pid: target.pid,
                window_id: is_fresh.then(|| target.foreground_window_id()).flatten(),
                app_id: target.app,
                focus: before.focus,
                elements: table.elements,
                truncated: table.truncated,
            })
        }

        fn execute(
            &mut self,
            item: &Value,
            expected: &Frame,
            cancel: &Cancel,
        ) -> Result<Option<OpenEvidence>> {
            self.check_input()?;
            if self.restricted.is_some() && !input::allowed_in_window(item) {
                return Err("window_restricted");
            }
            if let Some(end_pt) = item.get("end_target").filter(|v| !v.is_null()) {
                if let (Some(x), Some(y)) = (end_pt["x"].as_f64(), end_pt["y"].as_f64()) {
                    self.hud.move_ai_cursor(x.round() as i32, y.round() as i32);
                }
            } else if let Some(pt) = item.get("target").filter(|v| !v.is_null()) {
                if let (Some(x), Some(y)) = (pt["x"].as_f64(), pt["y"].as_f64()) {
                    self.hud.move_ai_cursor(x.round() as i32, y.round() as i32);
                }
            }
            let result = input::execute(
                item,
                expected,
                cancel,
                &self.hooks,
                &self.automation,
                &self.held,
                self.restricted.is_none(),
                self.pointer_speed_mode,
            );
            if result.is_ok()
                && !matches!(
                    item["verb"].as_str(),
                    Some("move" | "wait" | "scroll" | "inspect")
                )
            {
                self.active_page = None;
            }
            if let Ok(Some(opened)) = result {
                // A frame already queued by WGC can predate the navigation
                // even when the browser reuses the same foreground HWND.
                self.pause_capture();
                let evidence = opened.sample.evidence;
                self.pending_open = Some(opened);
                return Ok(Some(evidence));
            } else if let Err(reason) = result {
                if matches!(reason, "user_takeover" | "escape_killswitch") {
                    self.hooks.cancel_return_position();
                    let _ = self.set_driving(false);
                }
                self.release_after_error(reason)?;
                return Err(reason);
            }
            Ok(None)
        }

        fn check_input(&mut self) -> Result<()> {
            if !self.active {
                return Err("tcc_denied");
            }
            self.held.check()?;
            self.hooks.check()
        }

        fn release(&mut self) {
            self.active_page = None;
            self.pending_open = None;
            self.held.clear();
            self.recent = table::Recent::default();
        }
        fn release_after_error(&mut self, reason: &str) -> Result<()> {
            let page = self.active_page.take();
            self.release_checked()?;
            if open_check::can_retry_on_page(reason) {
                self.active_page = page;
            }
            Ok(())
        }
        fn release_checked(&mut self) -> Result<()> {
            self.release();
            self.held.check()
        }
        fn verify_neutral(&mut self) -> bool {
            self.held.check().is_ok() && !self.held.has_active_holds() && input::verify_neutral()
        }
        fn shortcut(&mut self, text: &str) -> Result<()> {
            let result = self.hooks.shortcut(text);
            let trimmed = text.trim();
            let disabled = trimmed.is_empty() || trimmed.eq_ignore_ascii_case("none");
            self.hotkey = result.is_ok() && !disabled;
            result
        }
        fn set_pointer_speed_mode(&mut self, mode: &str) {
            self.pointer_speed_mode = input::PointerSpeedMode::from_str_lossy(mode);
        }
    }

    impl Platform {
        pub fn set_vision_shm_enabled(&mut self, enabled: bool) {
            self.capture.set_vision_shm_enabled(enabled);
        }

        pub fn vision_shm_enabled(&self) -> bool {
            self.capture.vision_shm_enabled()
        }

        pub fn stage_vision_shm(
            &mut self,
            jpeg: &[u8],
            width: u32,
            height: u32,
        ) -> Option<capture::VisionShmDescriptor> {
            self.capture.stage_vision_shm(jpeg, width, height)
        }
    }

    impl Drop for Platform {
        fn drop(&mut self) {
            let _ = self.hooks.set_driving(false);
            self.release();
        }
    }

    pub fn parse_window(value: &str) -> Result<(usize, u32)> {
        let (pid, hwnd) = value.split_once(':').ok_or("invalid_window")?;
        let pid = pid.parse::<u32>().map_err(|_| "invalid_window")?;
        let hwnd = hwnd.parse::<usize>().map_err(|_| "invalid_window")?;
        if pid == 0 || hwnd == 0 || hwnd == usize::MAX {
            return Err("invalid_window");
        }
        Ok((hwnd, pid))
    }

    #[test]
    fn window_restriction_requires_both_ids() {
        assert_eq!(parse_window("123:456"), Ok((456, 123)));
        for value in ["", "1", "3:0", "0:1", "3:4:5", "1:-1"] {
            assert!(parse_window(value).is_err());
        }
    }
}

#[cfg(windows)]
pub use win_platform::{record_last_capture_stamp, take_last_capture_stamp, Platform};
