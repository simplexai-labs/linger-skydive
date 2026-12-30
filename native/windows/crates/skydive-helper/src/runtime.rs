use serde_json::{json, Value};
use skydive_proto::{Backend, Cancel, Frame, OpenEvidence, OpenKind, Result};
use std::{
    collections::VecDeque,
    io::Write,
    sync::mpsc::{Receiver, RecvTimeoutError},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

/// Typed inbound packet delivered from stdin reader thread into `runtime::run`,
/// avoiding per-byte `serde_json::Value` array allocations for binary TTS PCM16 payloads.
pub enum Inbound {
    Json(Value),
    Binary { kind: u8, payload: Vec<u8> },
}

// Captures and command receipts must share a clock. Wall time is only
// for wire timestamps and can jump during a session.
static ORIGIN: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();

fn monotonic_at(instant: Instant) -> f64 {
    instant
        .saturating_duration_since(*ORIGIN.get_or_init(Instant::now))
        .as_secs_f64()
        * 1000.0
}

pub fn monotonic_ms() -> f64 {
    monotonic_at(Instant::now())
}

#[cfg(test)]
thread_local! {
    static TEST_CAPTURE_STAMP_OVERRIDE: std::cell::Cell<Option<(bool, Instant)>> =
        const { std::cell::Cell::new(None) };
}

fn clear_runtime_capture_stamp() {
    #[cfg(windows)]
    {
        let _ = skydive_win::take_last_capture_stamp();
    }
}

fn take_runtime_capture_stamp() -> Option<(bool, Instant)> {
    #[cfg(test)]
    if let Some(stamp) = TEST_CAPTURE_STAMP_OVERRIDE.with(|c| c.take()) {
        return Some(stamp);
    }
    #[cfg(windows)]
    {
        return skydive_win::take_last_capture_stamp();
    }
    #[cfg(not(windows))]
    {
        None
    }
}

fn compute_capture_monotonic_ms(
    fallback_mono_ms: f64,
    stamp: Option<(bool, Instant)>,
) -> (f64, bool) {
    if let Some((is_fresh, captured_at)) = stamp {
        (monotonic_at(captured_at), is_fresh)
    } else {
        (fallback_mono_ms, true)
    }
}

#[cfg(windows)]
struct VisionShmSessionState {
    enabled: bool,
    ring: skydive_win::capture::VisionShmStagingRing,
}

#[cfg(windows)]
impl Default for VisionShmSessionState {
    fn default() -> Self {
        Self {
            enabled: skydive_win::capture::env_vision_shm_enabled(),
            ring: skydive_win::capture::VisionShmStagingRing::default(),
        }
    }
}

#[cfg(windows)]
impl VisionShmSessionState {
    fn stage(
        &mut self,
        jpeg: &[u8],
        width: u32,
        height: u32,
    ) -> Option<skydive_win::capture::VisionShmDescriptor> {
        if !self.enabled {
            return None;
        }
        self.ring.stage(jpeg, width, height)
    }

    fn clear(&mut self) {
        self.ring.clear();
    }
}

const DOUBLE_ESCAPE_WINDOW_MS: f64 = skydive_proto::DOUBLE_ESCAPE_WINDOW.as_millis() as f64;

fn paint_delay(d: &Value) -> Duration {
    if d["mode"] == "drive"
        && d["cmds"]
            .as_array()
            .and_then(|items| items.last())
            .is_some_and(|item| {
                matches!(
                    item["verb"].as_str(),
                    Some("click" | "double" | "press" | "type")
                )
            })
    {
        Duration::from_millis(120)
    } else {
        Duration::ZERO
    }
}

fn now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
        * 1000.
}

pub fn write_image(w: &mut impl Write, kind: u8, ts: f64, seq: u32, jpeg: &[u8]) -> Result<()> {
    for part in [
        &(13 + jpeg.len() as u32).to_be_bytes()[..],
        &[kind],
        &ts.to_be_bytes(),
        &seq.to_be_bytes(),
        jpeg,
    ] {
        w.write_all(part).map_err(|_| "closed")?;
    }
    w.flush().map_err(|_| "closed")
}

struct Wire<'a, W> {
    out: &'a mut W,
    seq: u64,
}
impl<W: Write> Wire<'_, W> {
    fn send(&mut self, kind: &str, data: Value) -> Result<()> {
        self.seq += 1;
        let msg = json!({"id":format!("h-{}",self.seq),"seq":self.seq,"ts":now(),"v":"1.1","type":kind,"data":data});
        writeln!(self.out, "{msg}")
            .and_then(|_| self.out.flush())
            .map_err(|_| "closed")
    }
    fn permissions(&mut self, caps: &[&str]) -> Result<()> {
        self.send(
            "permissions.status",
            json!({
                "screen_recording":if caps.contains(&"capture"){"granted"}else{"not_determined"},
                "accessibility":if caps.contains(&"input"){"granted"}else{"denied"},
                "microphone":if caps.contains(&"mic"){"granted"}else{"not_determined"},
                "relaunch_required":false
            }),
        )
    }
}

fn ax_table(frame: &Frame, seq: u32) -> Value {
    json!({
        "table_id":format!("ax-{seq}"),"frame_seq":seq,"is_keyframe":true,
        "target_bundle_id":frame.app_id,"target_pid":frame.pid,
        "truncated":frame.truncated,"elements":frame.elements
    })
}

struct Snapshot {
    seq: u32,
    frame: Frame,
    at: Instant,
}

#[derive(Clone)]
struct PendingConfirm {
    confirm_id: String,
    cmd_id: String,
    check_id: String,
    frame_seq: u32,
    frame_gen: u64,
    mode: String,
    command: Value,
    input_capture_pid: Option<u32>,
    target_bundle_id: Option<String>,
    binding_tuple: Option<(String, String, String)>,
    deadline: Instant,
}

struct ApprovedGuardian {
    cmd_id: String,
    check_id: String,
    frame_seq: u32,
    frame_gen: u64,
    mode: String,
    command: Value,
    input_capture_pid: Option<u32>,
    target_bundle_id: Option<String>,
    expires_at: Instant,
}

fn build_confirm_response(pending: &PendingConfirm, approved: bool, stale_context: bool) -> Value {
    let mut payload = json!({
        "confirm_id": pending.confirm_id,
        "cmd_id": pending.cmd_id,
        "check_id": pending.check_id,
        "approved": approved,
        "source": if approved { "tab" } else { "cancel" },
    });
    if !approved && stale_context {
        payload["code"] = json!("stale_context");
    }
    if let Some((ref session_id, ref turn_id, ref action_id)) = pending.binding_tuple {
        payload["session_id"] = json!(session_id);
        payload["turn_id"] = json!(turn_id);
        payload["action_id"] = json!(action_id);
    }
    payload
}

#[derive(Default)]
struct Session {
    ready: bool,
    active: bool,
    driving: bool,
    turn_active: bool,
    standalone_drive_deadline: Option<Instant>,
    hibernated: bool,
    host_disabled: bool,
    launcher_shortcut: String,
    capture_token: Option<Cancel>,
    capture_gen: u64,
    privacy_suppressed: bool,
    launcher_visible: bool,
    mode: String,
    held: bool,
    reviewing: bool,
    seq: u32,
    generation: u64,
    epoch: u64,
    bound_epoch: Option<u64>,
    lease_epoch: Option<u64>,
    revoked_lease_epoch: Option<u64>,
    lease_has_full_grant: bool,
    lease_owner: Option<String>,
    lease_id: Option<String>,
    lease_expires_at_ms: Option<f64>,
    display_locked: bool,
    locked_display_id: Option<u32>,
    window_only: bool,
    history: VecDeque<Snapshot>,
    interrupted: Option<Frame>,
    retired_through: u32,
    pinned: Option<u32>,
    protected: Vec<String>,
    batch: u64,
    hold_epoch: u64,
    exclusion_epoch: Option<u64>,
    playback_gen: u64,
    tts_speaking: bool,
    audio_route: Option<String>,
    mic_seq: u32,
    mic_streaming: bool,
    live_listening: bool,
    label_turn_active: bool,
    command_executing: bool,
    has_held_inputs: bool,
    last_escape_mono_ms: Option<f64>,
    pending_confirm: Option<PendingConfirm>,
    approved_guardian: Option<ApprovedGuardian>,
    #[cfg(windows)]
    vision_shm: VisionShmSessionState,
}

impl Session {
    fn enable_host(&mut self, b: &mut impl Backend, cancel: &Cancel) {
        self.host_disabled = false;
        let _ = b.shortcut(&self.launcher_shortcut);
        b.begin_task();
        self.active = b.activate(true, cancel).is_ok();
        if !self.active {
            let _ = b.active(false);
        }
    }

    fn stop_mic(
        &mut self,
        b: &mut impl Backend,
        w: &mut Wire<impl Write>,
        force: bool,
    ) -> Result<()> {
        if !force && !self.mic_streaming && !self.live_listening {
            return Ok(());
        }
        let stopped = b.mic_control("stop");
        self.live_listening = false;
        if std::mem::replace(&mut self.mic_streaming, false) {
            w.send(
                "input.audio.end",
                json!({"sample_rate":24000,"commit":false}),
            )?;
        }
        let state = match stopped {
            Ok("off") => json!({"state":"off"}),
            _ => json!({"state":"unavailable","reason":"mic_stop_unverified"}),
        };
        b.hud_event("mic.state", &state);
        w.send("mic.state", state)?;
        stopped.map(|_| ())
    }

    fn disable_host(&mut self, b: &mut impl Backend, w: &mut Wire<impl Write>) -> Result<()> {
        self.host_disabled = true;
        self.active = false;
        self.launcher_visible = false;
        // Invalidate capture before hook teardown. A failed microphone stop
        // must still revoke confirmation, stop input and release owned keys.
        b.pause_capture();
        let mic_stopped = self.stop_mic(b, w, false);
        let stopped = b.active(false);
        let unregistered = b.shortcut("none");
        b.hud_event("capsule.visibility", &json!({"visible":false}));
        b.hud_event("ink.clear", &json!({}));
        b.clear_tts();
        self.cancel_pending_confirm(b, w, false)?;
        self.revoked_lease_epoch = self.lease_epoch;
        self.clear_lease(b);
        self.reset(b)?;
        self.retired_through = self.seq;
        self.bound_epoch = None;
        stopped.and(unregistered).and(mic_stopped)
    }

    fn can_capture(&self) -> bool {
        !self.host_disabled
            && self
                .capture_token
                .as_ref()
                .is_none_or(|c| c.check().is_ok())
    }

    fn is_turn_active(&self) -> bool {
        self.label_turn_active || self.command_executing || self.has_held_inputs
    }

    fn is_driving_active(&self) -> bool {
        self.active
            && !self.reviewing
            && !self.held
            && self.mode == "drive"
            && self.is_turn_active()
    }

    fn reset(&mut self, b: &mut impl Backend) -> Result<()> {
        let _ = b.set_driving(false);
        self.driving = false;
        self.turn_active = false;
        self.standalone_drive_deadline = None;
        b.release_checked()?;
        b.set_confirm_pending(false);
        b.set_peek_display(None);
        // Preserve active lease `locked_display_id` across display-switch resets
        // triggered on the first frame after `lock_display: true`.
        self.pending_confirm = None;
        self.approved_guardian = None;
        self.history.clear();
        self.interrupted = None;
        self.retired_through = 0;
        self.generation += 1;
        self.pinned = None;
        self.held = false;
        self.reviewing = false;
        self.label_turn_active = false;
        self.command_executing = false;
        self.has_held_inputs = false;
        self.tts_speaking = false;
        self.last_escape_mono_ms = None;
        #[cfg(windows)]
        self.vision_shm.clear();
        Ok(())
    }

    fn emit_input_nack(
        &mut self,
        b: &mut impl Backend,
        w: &mut Wire<impl Write>,
        data: Value,
    ) -> Result<()> {
        let reason = data["reason"].as_str().unwrap_or("");
        let _ = b.set_driving(false);
        self.driving = false;
        self.turn_active = false;
        self.standalone_drive_deadline = None;
        let released = b.release_checked();
        self.has_held_inputs = false;
        self.command_executing = false;
        self.label_turn_active = false;
        self.cancel_pending_confirm(b, w, !matches!(reason, "user_stop" | "escape_killswitch"))?;
        released?;
        if !self.history.is_empty() {
            self.retire_observations();
            self.generation += 1;
        }
        if self.window_only && reason != "user_stop" {
            self.reset(b)?;
            self.active = false;
            let _ = b.active(false);
        }
        w.send("computer.input.nack", data)
    }

    fn handle_escape_key(
        &mut self,
        b: &mut impl Backend,
        w: &mut Wire<impl Write>,
        mono_ms: f64,
    ) -> Result<()> {
        if self.pending_confirm.is_some() {
            self.last_escape_mono_ms = None;
            return self.handle_guardian_key(b, w, "escape");
        }
        let is_double = self
            .last_escape_mono_ms
            .is_some_and(|prev| mono_ms >= prev && (mono_ms - prev) <= DOUBLE_ESCAPE_WINDOW_MS);
        let turn_or_tts = self.is_turn_active() || self.tts_speaking;
        let mic_engaged = self.live_listening || self.mic_streaming;
        if is_double && (turn_or_tts || mic_engaged || self.last_escape_mono_ms.is_some()) {
            self.last_escape_mono_ms = None;
            if self.tts_speaking {
                self.tts_speaking = false;
            }
            b.clear_tts();
            let stopped = self.stop_mic(b, w, true);
            self.emit_input_nack(
                b,
                w,
                json!({"reason": "escape_killswitch", "scope": "all", "held_released": []}),
            )?;
            return stopped;
        }
        if turn_or_tts {
            self.last_escape_mono_ms = Some(mono_ms);
            if self.tts_speaking {
                self.tts_speaking = false;
                b.clear_tts();
            }
            return self.emit_input_nack(
                b,
                w,
                json!({"reason": "user_stop", "scope": "all", "held_released": []}),
            );
        }
        if mic_engaged {
            self.last_escape_mono_ms = Some(mono_ms);
            return Ok(());
        }
        self.last_escape_mono_ms = None;
        Ok(())
    }

    fn cancel_pending_confirm(
        &mut self,
        b: &mut impl Backend,
        w: &mut Wire<impl Write>,
        stale_context: bool,
    ) -> Result<()> {
        b.set_confirm_pending(false);
        self.approved_guardian = None;
        if let Some(pending) = self.pending_confirm.take() {
            w.send(
                "confirm.response",
                build_confirm_response(&pending, false, stale_context),
            )?;
        }
        Ok(())
    }

    fn handle_confirm_request(
        &mut self,
        b: &mut impl Backend,
        w: &mut Wire<impl Write>,
        d: &Value,
    ) -> Result<()> {
        self.cancel_pending_confirm(b, w, false)?;
        let Some(confirm_id) = d["confirm_id"].as_str().filter(|s| !s.is_empty()) else {
            return Ok(());
        };
        let Some(cmd_id) = d["cmd_id"].as_str().filter(|s| !s.is_empty()) else {
            return Ok(());
        };
        let Some(check_id) = d["check_id"].as_str().filter(|s| !s.is_empty()) else {
            return Ok(());
        };
        let binding_tuple = match (
            d["session_id"].as_str().filter(|s| !s.is_empty()),
            d["turn_id"].as_str().filter(|s| !s.is_empty()),
            d["action_id"].as_str().filter(|s| !s.is_empty()),
        ) {
            (Some(s), Some(t), Some(a)) => Some((s.to_owned(), t.to_owned(), a.to_owned())),
            _ => None,
        };
        let frame_seq = d["frame_seq"].as_u64().unwrap_or(0) as u32;
        let frame_gen = d["frame_gen"].as_u64().unwrap_or(u64::MAX);
        let req_mode = d["mode"].as_str().unwrap_or("drive").to_owned();
        let countdown_s = d["countdown_s"].as_u64().unwrap_or(30).clamp(1, 30);
        let pending = PendingConfirm {
            confirm_id: confirm_id.to_owned(),
            cmd_id: cmd_id.to_owned(),
            check_id: check_id.to_owned(),
            frame_seq,
            frame_gen,
            mode: req_mode.clone(),
            command: d["command"].clone(),
            input_capture_pid: d["input_capture_pid"]
                .as_u64()
                .and_then(|p| u32::try_from(p).ok()),
            target_bundle_id: d["target_bundle_id"].as_str().map(str::to_owned),
            binding_tuple,
            deadline: Instant::now() + Duration::from_secs(countdown_s),
        };
        if !self.active
            || self.privacy_suppressed
            || self.mode != "drive"
            || req_mode != "drive"
            || frame_gen != self.generation
            || frame_seq <= self.retired_through
        {
            w.send(
                "confirm.response",
                build_confirm_response(&pending, false, true),
            )?;
            return Ok(());
        }
        b.set_confirm_pending(true);
        b.hud_event("confirm.request", d);
        self.pending_confirm = Some(pending);
        Ok(())
    }

    fn handle_guardian_key(
        &mut self,
        b: &mut impl Backend,
        w: &mut Wire<impl Write>,
        key: &str,
    ) -> Result<()> {
        b.set_confirm_pending(false);
        let Some(pending) = self.pending_confirm.take() else {
            return Ok(());
        };
        if key == "tab" {
            let live = self.active
                && !self.privacy_suppressed
                && self.mode == "drive"
                && pending.mode == "drive"
                && Instant::now() < pending.deadline
                && pending.frame_gen == self.generation
                && pending.frame_seq > self.retired_through;
            if live {
                self.approved_guardian = Some(ApprovedGuardian {
                    cmd_id: pending.cmd_id.clone(),
                    check_id: pending.check_id.clone(),
                    frame_seq: pending.frame_seq,
                    frame_gen: pending.frame_gen,
                    mode: pending.mode.clone(),
                    command: pending.command.clone(),
                    input_capture_pid: pending.input_capture_pid,
                    target_bundle_id: pending.target_bundle_id.clone(),
                    expires_at: Instant::now() + Duration::from_secs(10),
                });
                w.send(
                    "confirm.response",
                    build_confirm_response(&pending, true, false),
                )?;
            } else {
                w.send(
                    "confirm.response",
                    build_confirm_response(&pending, false, true),
                )?;
            }
        } else {
            w.send(
                "confirm.response",
                build_confirm_response(&pending, false, false),
            )?;
        }
        Ok(())
    }

    fn check_pending_confirm_expiry(
        &mut self,
        b: &mut impl Backend,
        w: &mut Wire<impl Write>,
    ) -> Result<()> {
        let state = self.pending_confirm.as_ref().and_then(|pending| {
            if self.privacy_suppressed
                || pending.frame_gen != self.generation
                || pending.frame_seq <= self.retired_through
                || self.mode != "drive"
            {
                Some(true)
            } else if Instant::now() >= pending.deadline {
                Some(false)
            } else {
                None
            }
        });
        if let Some(stale) = state {
            self.cancel_pending_confirm(b, w, stale)?;
        }
        Ok(())
    }

    fn poll_events(&mut self, b: &mut impl Backend, w: &mut Wire<impl Write>) -> Result<()> {
        for (kind, data) in b.poll() {
            if self.host_disabled
                && !matches!(
                    kind,
                    "computer.input.nack" | "session.revoked" | "audio.route"
                )
                && !(matches!(kind, "ui.action" | "launcher.event") && data["action"] == "stop")
            {
                continue;
            }
            match kind {
                "guardian.key" => {
                    if let Some(key) = data["key"].as_str() {
                        self.last_escape_mono_ms = None;
                        self.handle_guardian_key(b, w, key)?;
                    }
                }
                "input.escape" => {
                    let mono_ms = data["mono_ms"].as_f64().unwrap_or_else(monotonic_ms);
                    self.handle_escape_key(b, w, mono_ms)?;
                }
                "input.takeover" => {
                    if self.is_driving_active() || self.driving {
                        let scope = data["scope"].as_str().unwrap_or("all");
                        self.emit_input_nack(
                            b,
                            w,
                            json!({
                                "reason": "user_takeover",
                                "scope": scope,
                                "held_released": [],
                            }),
                        )?;
                    }
                }
                "computer.input.nack" => {
                    let stopped = if data["reason"] == "escape_killswitch" {
                        b.clear_tts();
                        self.tts_speaking = false;
                        self.stop_mic(b, w, true)
                    } else {
                        Ok(())
                    };
                    self.emit_input_nack(b, w, data)?;
                    stopped?;
                }
                "audio.playback.state" => {
                    if let Some(gen_id) = data["playback_gen"].as_u64() {
                        self.playback_gen = self.playback_gen.max(gen_id);
                    }
                    if let Some(speaking) = data["speaking"].as_bool() {
                        self.tts_speaking = speaking;
                    }
                    if let Some(route) = data["route"].as_str() {
                        self.audio_route = Some(route.to_owned());
                    }
                    w.send(kind, data)?;
                }
                "audio.route" => {
                    if let Some(route) = data["route"].as_str() {
                        self.audio_route = Some(route.to_owned());
                        let mut payload = json!({
                            "playing": self.tts_speaking,
                            "route": route,
                            "playback_gen": self.playback_gen,
                        });
                        if let Some(aec) = data["aec_full_duplex"].as_bool() {
                            payload["aec_full_duplex"] = json!(aec);
                        }
                        w.send("audio.playback_state", payload)?;
                    }
                }
                "launcher.event" => {
                    let action = data["action"].as_str().unwrap_or("");
                    if action == "escape" {
                        let stop = self.tts_speaking
                            || data["submitted"] == true
                            || self.pending_confirm.is_some()
                            || self.turn_active
                            || self.driving
                            || self.is_turn_active();
                        b.clear_tts();
                        self.tts_speaking = false;
                        if stop {
                            self.emit_input_nack(
                                b,
                                w,
                                json!({"reason": "user_stop", "scope": "all", "held_released": []}),
                            )?;
                        }
                        if self.launcher_visible {
                            self.launcher_visible = false;
                            b.hud_event("capsule.visibility", &json!({"visible": false}));
                            w.send(
                                "launcher.state",
                                json!({"visible":false,"working":self.turn_active,"state":"idle","settings_ready":true}),
                            )?;
                        }
                    } else if action == "stop" {
                        self.reset(b)?;
                        self.launcher_visible = false;
                        b.hud_event("capsule.visibility", &json!({"visible": false}));
                        w.send(
                            "launcher.state",
                            json!({"visible":false,"working":false,"state":"idle","settings_ready":true}),
                        )?;
                    } else if matches!(action, "tap" | "hold_start") {
                        self.launcher_visible = if action == "hold_start" {
                            true
                        } else {
                            !self.launcher_visible
                        };
                        b.hud_event(
                            "capsule.visibility",
                            &json!({
                                "visible": self.launcher_visible,
                                "open_composer": true,
                                "focus_composer": true
                            }),
                        );
                        w.send(
                            "launcher.state",
                            json!({"visible":self.launcher_visible,"working":self.turn_active,"state":if self.turn_active {"working"} else {"idle"},"settings_ready":true}),
                        )?;
                    }
                }
                "capsule.hidden" => {
                    if self.launcher_visible {
                        self.launcher_visible = false;
                        w.send(
                            "launcher.state",
                            json!({"visible":false,"working":self.turn_active,"state":if self.turn_active {"working"} else {"idle"},"settings_ready":true}),
                        )?;
                    }
                }
                "capsule.toggle_mic" => {
                    let target_action = if self.mic_streaming { "stop" } else { "start" };
                    if let Ok(state) = b.mic_control(target_action) {
                        if state == "listening" && !self.mic_streaming {
                            self.mic_streaming = true;
                            w.send(
                                "input.audio.start",
                                json!({"sample_rate": 24000, "commit": false}),
                            )?;
                        } else if state != "listening" && self.mic_streaming {
                            self.mic_streaming = false;
                            w.send(
                                "input.audio.end",
                                json!({"sample_rate": 24000, "commit": true}),
                            )?;
                        }
                        b.hud_event("mic.state", &json!({"state": state}));
                        w.send("mic.state", json!({"state": state}))?;
                    }
                }
                "session.revoked" => {
                    let stopped = self.stop_mic(b, w, false);
                    self.cancel_pending_confirm(b, w, true)?;
                    self.reset(b)?;
                    self.active = false;
                    let _ = b.active(false);
                    let raw = data["reason"].as_str().unwrap_or("revoked");
                    w.send(
                        "computer.input.nack",
                        json!({"reason":"tcc_denied","raw_reason":raw,"held_released":[]}),
                    )?;
                    stopped?;
                }
                _ => {
                    w.send(kind, data)?;
                }
            }
        }
        Ok(())
    }

    fn retire_observations(&mut self) {
        // Keep only identity and display metadata. No pre-interruption
        // observation can authorize a subsequent command.
        self.interrupted = self.history.pop_back().map(|snapshot| {
            let mut frame = snapshot.frame;
            frame.rgb = Vec::new();
            frame.elements = Vec::new();
            frame.truncated = true;
            frame
        });
        self.retired_through = self.seq;
        self.history.clear();
        self.pinned = None;
    }

    fn accept_lease(&mut self, b: &mut impl Backend, d: &Value, now_ms: f64) -> bool {
        let Some(epoch) = d["epoch"].as_u64().filter(|&ep| ep > 0) else {
            return false;
        };
        if self.revoked_lease_epoch.is_some_and(|old| epoch <= old) {
            return false;
        }
        let has_full_grant = d["owner"].is_string() || d["expires_at_ms"].is_number();
        if !has_full_grant {
            if self.lease_epoch.is_some_and(|cur| epoch < cur) {
                return false;
            }
            self.record_lease_epoch(b, epoch);
            return true;
        }
        let Some(owner) = d["owner"].as_str().filter(|s| !s.is_empty()) else {
            return false;
        };
        let Some(lease_id) = d["lease_id"].as_str().filter(|s| !s.is_empty()) else {
            return false;
        };
        let Some(expires_at_ms) = d["expires_at_ms"]
            .as_f64()
            .filter(|v| v.is_finite() && *v > now_ms)
        else {
            return false;
        };
        let lock_display = d["lock_display"].as_bool();
        if let Some(prev_epoch) = self.lease_epoch {
            let same_holder = self.lease_owner.as_deref() == Some(owner)
                && self.lease_id.as_deref() == Some(lease_id);
            let prev_active = self.lease_expires_at_ms.is_some_and(|t| t > now_ms);
            let prev_exp = self.lease_expires_at_ms.unwrap_or(0.0);
            let valid_update = epoch > prev_epoch
                || (!self.lease_has_full_grant && epoch == prev_epoch)
                || (epoch == prev_epoch
                    && same_holder
                    && prev_active
                    && (expires_at_ms > prev_exp
                        || (lock_display == Some(false) && expires_at_ms >= prev_exp)));
            if !valid_update {
                return false;
            }
        }
        self.lease_epoch = Some(epoch);
        self.lease_has_full_grant = true;
        self.lease_owner = Some(owner.to_owned());
        self.lease_id = Some(lease_id.to_owned());
        self.lease_expires_at_ms = Some(expires_at_ms);
        if owner != "skydive" {
            self.display_locked = false;
            self.locked_display_id = None;
            b.set_locked_display(None);
            return true;
        }
        if let Some(want_lock) = lock_display {
            if want_lock {
                self.display_locked = true;
                let target = d["locked_display_id"]
                    .as_u64()
                    .and_then(|v| u32::try_from(v).ok())
                    .filter(|&v| v > 0)
                    .or_else(|| {
                        self.history
                            .back()
                            .map(|p| p.frame.display_id)
                            .filter(|&v| v > 0)
                    });
                self.locked_display_id = target;
                b.set_locked_display(target);
            } else {
                self.display_locked = false;
                self.locked_display_id = None;
                b.set_locked_display(None);
            }
        }
        true
    }

    fn apply_live_peek_display(&mut self, b: &mut impl Backend, peek_id: u32) {
        b.set_peek_display(Some(peek_id));
        if self.display_locked || self.locked_display_id.is_some() {
            self.locked_display_id = Some(peek_id);
            b.set_locked_display(Some(peek_id));
        }
    }

    fn check_lease_expiry(&mut self, b: &mut impl Backend, now_ms: f64) {
        if self.lease_expires_at_ms.is_some_and(|exp| now_ms >= exp) {
            self.clear_lease(b);
        }
    }

    fn record_lease_epoch(&mut self, b: &mut impl Backend, epoch: u64) {
        if self.lease_epoch != Some(epoch) {
            // Command delivery can precede its full session.lease snapshot.
            // Revoke the epoch actually used and still accept that snapshot.
            self.clear_lease(b);
            self.lease_epoch = Some(epoch);
        }
    }

    fn clear_lease(&mut self, b: &mut impl Backend) {
        self.lease_expires_at_ms = None;
        self.lease_has_full_grant = false;
        self.lease_owner = None;
        self.lease_id = None;
        self.display_locked = false;
        self.locked_display_id = None;
        b.set_locked_display(None);
    }

    fn observe_static_peek(
        &mut self,
        b: &mut impl Backend,
        w: &mut Wire<impl Write>,
        request: &Value,
    ) -> Result<()> {
        if !self.can_capture() {
            return Ok(());
        }
        if self.window_only {
            return Err("window_only");
        }
        let Some(display_id) = request["peek_display_id"]
            .as_u64()
            .and_then(|v| u32::try_from(v).ok())
            .filter(|&v| v > 0)
        else {
            return Err("invalid_display");
        };
        let Some(request_id) = request["request_id"].as_str().filter(|s| !s.is_empty()) else {
            return Err("invalid_request");
        };
        if !request["ax_frame_seq"].is_null() || request["read_labels"] == true {
            return Err("invalid_request");
        }
        let capture_mono_ms = monotonic_ms();
        let f = b.capture_static_display(display_id)?;
        if !self.can_capture() {
            return Ok(());
        }
        self.safe(&f)?;
        let inspect = request["tier"] == "inspect";
        let image = f.encode(None, inspect)?;
        self.seq = self.seq.checked_add(1).ok_or("seq_overflow")?;
        let seq = self.seq;
        let ts = now();
        let (displays, other_display_windows) = b.display_topology(f.display_id, f.rect, f.scale);
        let mut meta = json!({
            "epoch": self.epoch,
            "seq": seq,
            "frame_gen": self.generation,
            "display_id": f.display_id,
            "peek_static": true,
            "request_id": request_id,
            "active_display_rect": f.rect,
            "displays": displays,
            "width": image.width,
            "height": image.height,
            "source_width": f.width,
            "source_height": f.height,
            "scale": f.scale,
            "cursor": {"x": f.cursor[0], "y": f.cursor[1]},
            "capture_pid": f.pid,
            "frontmost_bundle_id": f.app_id,
            "capture_bundle_id": f.app_id,
            "secure_input": false,
            "capture_ntp_ms": ts,
            "capture_monotonic_ms": capture_mono_ms,
            "tile_count": image.tiles,
            "tile_budget_tier": if inspect { "inspect" } else { "standard" }
        });
        if !other_display_windows.is_empty() {
            meta["other_display_windows"] = json!(other_display_windows);
        }
        if let Some(ep) = self.exclusion_epoch {
            meta["exclusion_epoch"] = json!(ep);
        }
        if !self.can_capture() {
            return Ok(());
        }
        w.send("media.frame.meta", meta)?;
        // Static peek never stages vision_shm, never pushes history, never emits ax.elements,
        // and uses binary kind 4 so it cannot replace the live primary frame stream.
        write_image(w.out, 4, ts, seq, &image.jpeg)?;
        Ok(())
    }

    fn safe(&self, f: &Frame) -> Result<()> {
        f.validate()?;
        let id = f.app_id.to_ascii_lowercase();
        if self.protected.iter().any(|v| v.eq_ignore_ascii_case(&id))
            || id.starts_with("pinentry")
            || (id.starts_with("polkit-") && id.contains("authentication-agent"))
        {
            return Err("protected_app");
        }
        Ok(())
    }

    fn observe(
        &mut self,
        b: &mut impl Backend,
        w: &mut Wire<impl Write>,
        request: &Value,
    ) -> Result<()> {
        self.publish_frame(b, w, request, None).map(|_| ())
    }

    // A sequence is authoritative only after the metadata, JPEG and (for
    // full frames) accessibility table were accepted by the ordered writer.
    fn publish_frame(
        &mut self,
        b: &mut impl Backend,
        w: &mut Wire<impl Write>,
        request: &Value,
        opened: Option<(OpenEvidence, &str)>,
    ) -> Result<Option<u32>> {
        if !self.can_capture() {
            return Ok(None);
        }
        // Retiring observations after cancellation, takeover or a privacy
        // boundary empties history. Discard the monitor cache before the next
        // sample, including a delayed wake. Explicit inspections also need a
        // new sample even when a static desktop has no pending WGC update.
        if opened.is_none()
            && (self.history.is_empty() || self.privacy_suppressed || !request.is_null())
        {
            b.pause_capture();
        }
        clear_runtime_capture_stamp();
        let capture_started = monotonic_ms();
        let f = match opened {
            Some((proof, command)) => b.capture_for_open(proof, command)?,
            None => b.capture()?,
        };
        let capture_stamp = take_runtime_capture_stamp();
        if !self.can_capture() {
            return Ok(None);
        }
        let (capture_mono_ms, frame_is_fresh) =
            compute_capture_monotonic_ms(capture_started, capture_stamp);
        self.safe(&f)?;
        if !frame_is_fresh && (request.is_null() || self.privacy_suppressed) && opened.is_none() {
            // No new pixels on this periodic tick. Keep the last full frame.
            return Ok(None);
        }
        if opened.is_some_and(|(proof, _)| {
            !frame_is_fresh
                || !request["rect"].is_null()
                || f.pid != proof.pid
                || f.window_id != Some(proof.window_id)
        }) {
            return Err("effect_unknown");
        }
        if self.display_locked && self.locked_display_id.is_none() && f.display_id > 0 {
            self.locked_display_id = Some(f.display_id);
            b.set_locked_display(Some(f.display_id));
        }
        if self.privacy_suppressed {
            self.privacy_suppressed = false;
            w.send("privacy.suppressed", json!({"active":false}))?;
        }
        if let Some(previous) = self.interrupted.take() {
            // Window bounds and focused controls can change on maximize.
            // In window_only mode, switching PID/app bumps generation; in unrestricted
            // monitor mode, only display geometry/scale changes bump generation.
            let changed = if self.window_only {
                !previous.same_display(&f) || previous.pid != f.pid || previous.app_id != f.app_id
            } else {
                !previous.same_display(&f)
            };
            if changed {
                self.generation += 1;
            }
        }
        if self
            .history
            .back()
            .is_some_and(|prev| !prev.frame.same_display(&f))
        {
            let keep_turn = self.turn_active;
            let keep_command = self.command_executing;
            self.cancel_pending_confirm(b, w, true)?;
            self.reset(b)?;
            self.turn_active = keep_turn;
            self.command_executing = keep_command;
        } else if self.window_only
            && self
                .history
                .back()
                .is_some_and(|prev| !prev.frame.matches(&f))
        {
            b.release_checked()?;
            self.history.clear();
            self.pinned = None;
        }
        let roi = if request["rect"].is_null() {
            None
        } else {
            Some(
                serde_json::from_value::<[f64; 4]>(request["rect"].clone())
                    .map_err(|_| "invalid_roi")?,
            )
        };
        let inspect = request["tier"] == "inspect";
        let image = f.encode(roi, inspect)?;
        self.seq = self.seq.checked_add(1).ok_or("seq_overflow")?;
        let seq = self.seq;
        let ts = now();
        let (displays, other_display_windows) = b.display_topology(f.display_id, f.rect, f.scale);
        let mut meta = json!({
            "epoch":self.epoch,"seq":seq,"frame_gen":self.generation,"display_id":f.display_id,
            "active_display_rect":f.rect,"displays":displays,
            "source_width":f.width,"source_height":f.height,
            "width":image.width,"height":image.height,"scale":f.scale,"cursor":{"x":f.cursor[0],"y":f.cursor[1]},
            "capture_pid":f.pid,"frontmost_bundle_id":f.app_id,"capture_bundle_id":f.app_id,
            "secure_input":false,"capture_ntp_ms":ts,"capture_monotonic_ms":capture_mono_ms,"tile_count":image.tiles,
            "tile_budget_tier":if inspect{"inspect"}else{"standard"}
        });
        if frame_is_fresh && roi.is_none() {
            if let Some(id) = f.window_id.filter(|id| *id != 0) {
                meta["capture_window_id"] = json!(id);
            }
            if let Some((_, cmd_id)) = opened {
                meta["verification_cmd_id"] = json!(cmd_id);
            } else if f.window_id.is_some_and(|id| id != 0) {
                if let Some(command) = b.verified_page_command(&f) {
                    meta["verified_page_cmd_id"] = json!(command);
                }
            }
            #[cfg(windows)]
            if let Some(desc) = self
                .vision_shm
                .stage(&image.jpeg, image.width, image.height)
            {
                meta["vision_shm"] = desc.to_json_value();
            }
        }
        if !other_display_windows.is_empty() {
            meta["other_display_windows"] = json!(other_display_windows);
        }
        if !image.luma_grid_64x36_b64.is_empty() {
            meta["luma_grid_64x36_b64"] = json!(image.luma_grid_64x36_b64);
        }
        if let Some(ep) = self.exclusion_epoch {
            meta["exclusion_epoch"] = json!(ep);
        }
        if let Some(bounds) = b.target_rect() {
            meta["target_rect"] = json!(bounds)
        }
        if let Some(rect) = roi {
            meta["roi_rect"] = json!(rect);
            if request["roi_native_1x"] == true {
                meta["roi_native_1x"] = json!(true);
            }
        }
        if request["request_id"].is_string() {
            meta["request_id"] = request["request_id"].clone()
        }
        if !self.can_capture() {
            return Ok(None);
        }
        w.send("media.frame.meta", meta)?;
        write_image(
            w.out,
            if roi.is_some() { 4 } else { 1 },
            ts,
            seq,
            &image.jpeg,
        )?;
        if roi.is_none() {
            w.send("ax.elements", ax_table(&f, seq))?;
            while self.history.len() >= 6 {
                let idx = usize::from(self.history.front().map(|p| p.seq) == self.pinned);
                self.history.remove(idx);
            }
            self.bound_epoch = Some(self.epoch);
            self.history.push_back(Snapshot {
                seq,
                frame: f,
                at: Instant::now(),
            });
        }
        Ok(Some(seq))
    }

    fn apply(
        &mut self,
        b: &mut impl Backend,
        d: &Value,
        c: &Cancel,
    ) -> Result<Option<OpenEvidence>> {
        let cmds = d["cmds"].as_array().ok_or("invalid_commands")?;
        if cmds.len() == 1 && cmds[0]["verb"] == "release" && cmds[0]["args"][0] == "all" {
            return b.release_checked().map(|_| None);
        }
        if self.host_disabled {
            return Err("disabled");
        }
        c.check()?;
        if self.mode == "guide" || d["mode"] == "guide" {
            return Err("guide_mode_readonly");
        }
        let read_only = d["mode"] == "dry-run" || (cmds.len() == 1 && cmds[0]["verb"] == "inspect");
        if !read_only && (self.mode == "background" || d["mode"] == "background") {
            return Err("background_unsupported");
        }
        if self.active && !self.reviewing && !self.privacy_suppressed && read_only {
            return Ok(None);
        }
        if self.privacy_suppressed {
            return Err("protected_app");
        }
        if !self.active
            || self.reviewing
            || self.held
            || self.mode != "drive"
            || d["mode"] != "drive"
            || !b.capabilities().contains(&"input")
        {
            return Err("tcc_denied");
        }
        let requested = d["lease_epoch"].as_u64();
        if self
            .revoked_lease_epoch
            .is_some_and(|old| requested.is_none_or(|epoch| epoch <= old))
            || requested.is_some_and(|epoch| self.lease_epoch.is_some_and(|cur| epoch < cur))
        {
            return Err("stale_lease_epoch");
        }
        if let Some(check_id) = d["check_id"].as_str() {
            let approved = self.approved_guardian.take().ok_or("tcc_denied")?;
            let pid_matches = approved
                .input_capture_pid
                .is_none_or(|pid| d["input_capture_pid"].as_u64() == Some(pid as u64));
            let bundle_matches = approved
                .target_bundle_id
                .as_deref()
                .is_none_or(|bid| d["target_bundle_id"].as_str() == Some(bid));
            if Instant::now() >= approved.expires_at
                || approved.check_id != check_id
                || d["cmd_id"].as_str() != Some(approved.cmd_id.as_str())
                || d["frame_seq"].as_u64() != Some(approved.frame_seq as u64)
                || d["frame_gen"].as_u64() != Some(approved.frame_gen)
                || d["mode"].as_str() != Some(approved.mode.as_str())
                || cmds.len() != 1
                || cmds[0] != approved.command
                || !pid_matches
                || !bundle_matches
            {
                return Err("stale_context");
            }
        }
        if let Some(batch) = d["batch_seq"].as_u64() {
            if batch <= self.batch {
                return Err("stale_context");
            }
            self.batch = batch;
        }
        if d["frame_gen"] != self.generation || cmds.is_empty() || cmds.len() > 64 {
            return Err("stale_display_frame");
        }
        if d["frame_seq"]
            .as_u64()
            .is_some_and(|seq| seq <= u64::from(self.retired_through))
        {
            return Err("stale_context");
        }
        if let Some(epoch) = requested {
            self.record_lease_epoch(b, epoch);
        }
        let snapshot = self
            .history
            .iter()
            .find(|p| d["frame_seq"] == p.seq)
            .ok_or("stale_display_frame")?;
        let expected = &snapshot.frame;
        if self.window_only
            && (d["input_capture_pid"]
                .as_u64()
                .is_some_and(|p| p != expected.pid as u64)
                || d["target_bundle_id"]
                    .as_str()
                    .is_some_and(|id| id != expected.app_id))
        {
            return Err("stale_context");
        }
        if cmds.iter().any(|item| item["verb"] == "open") {
            if self.window_only {
                return Err("window_restricted");
            }
            if cmds.len() != 1 {
                return Err("open_requires_single_command");
            }
        }
        if !self.driving {
            b.set_driving(true)?;
            self.driving = true;
        }
        if !self.turn_active {
            self.standalone_drive_deadline = Some(Instant::now() + Duration::from_millis(1200));
        }
        for item in cmds {
            c.check()?;
            if item["verb"] == "wait" {
                let end = Instant::now()
                    + Duration::from_millis(item["args"][0].as_u64().unwrap_or(0).min(10000));
                while Instant::now() < end {
                    b.check_input()?;
                    c.check()?;
                    std::thread::sleep(Duration::from_millis(5))
                }
                continue;
            }
            let owned_current;
            let current = if !self.window_only {
                if let Some(latest) = self
                    .history
                    .back()
                    .filter(|p| p.at.elapsed() <= Duration::from_millis(250))
                {
                    b.check_input()?;
                    &latest.frame
                } else {
                    owned_current = b.capture()?;
                    &owned_current
                }
            } else {
                owned_current = b.capture()?;
                &owned_current
            };
            self.safe(current)?;
            let display_valid = if self.window_only {
                expected.matches(current)
            } else {
                expected.same_display(current)
            };
            if !display_valid {
                return Err("stale_display_frame");
            }
            if self.window_only && snapshot.at.elapsed() > Duration::from_secs(45) {
                if expected.rgb != current.rgb
                    || expected.elements != current.elements
                    || expected.truncated != current.truncated
                    || expected.cursor != current.cursor
                {
                    return Err("stale_context");
                }
            }
            for field in ["target", "end_target"] {
                let point = &item[field];
                if !point.is_null() {
                    if point["space"] != "points" || point["display"] != expected.display_id {
                        return Err("stale_display_frame");
                    }
                    let px = point["x"].as_f64().ok_or("bad_point")?;
                    let py = point["y"].as_f64().ok_or("bad_point")?;
                    if self.window_only {
                        expected.verify_point(current, px, py)?;
                    } else {
                        let [rx, ry, rw, rh] = current.rect;
                        if px < rx as f64
                            || px >= (rx + rw) as f64
                            || py < ry as f64
                            || py >= (ry + rh) as f64
                        {
                            return Err("stale_display_frame");
                        }
                    }
                }
            }
            if !item["element"].is_null() {
                if item["element"]["table_id"] != format!("ax-{}", snapshot.seq) {
                    return Err("stale_context");
                }
                let index = &item["element"]["index"];
                let original = expected
                    .elements
                    .iter()
                    .find(|e| &e["n"] == index)
                    .ok_or("stale_context")?;
                if self.window_only && !current.elements.contains(original) {
                    return Err("stale_context");
                }
            }
            c.check()?;
            let proof = b.execute(item, expected, c).map_err(|error| match error {
                "ambiguous_application" => "open_target_ambiguous",
                other => other,
            })?;
            if item["verb"] == "open" {
                let target = item["args"][0].as_str().ok_or("effect_unknown")?;
                let expected_kind = if target.contains(':') {
                    OpenKind::Url
                } else {
                    OpenKind::App
                };
                let proof = proof
                    .filter(|p| p.kind == expected_kind && p.pid > 1 && p.window_id != 0)
                    .ok_or("effect_unknown")?;
                return Ok(Some(proof));
            }
        }
        Ok(None)
    }
}

pub fn run(
    b: &mut impl Backend,
    token: &str,
    rx: Receiver<(Inbound, Cancel, f64)>,
    out: &mut impl Write,
) -> Result<()> {
    let mut w = Wire { out, seq: 0 };
    let mut caps = b.capabilities();
    caps.extend([
        "protocol.v1.1",
        "binary.roi_jpeg",
        "roi_frame",
        "lease.actuator_epoch",
        "capture.idle_hibernate",
        "capture.exclusion_epoch",
        "safety_guardian_v1",
        "private_stdio",
        "turn_cancel",
        "turn_cancel_ack",
        "open_verified_v1",
        "hold_epoch",
        "speech_hold_v2",
        "speech_gate_ts_v1",
        "window_geometry_v1",
    ]);
    w.send(
        "auth",
        json!({
            "token":token,
            "pid":std::process::id(),
            "protocol_version":1,
            "protocol_minor":1,
            "app_version":env!("CARGO_PKG_VERSION"),
            "platform":std::env::consts::OS,
            "session_type":b.session_type(),
            "capabilities":caps
        }),
    )?;
    let mut s = Session {
        mode: "drive".to_owned(),
        window_only: std::env::var_os("SKYDIVE_WINDOW_ONLY").is_some()
            || std::env::var_os("SKYDIVE_RESTRICT_WINDOW").is_some(),
        ..Session::default()
    };
    let mut transition = None;
    let mut next = Instant::now();
    let mut interval = Duration::from_millis(250);
    loop {
        let mut request = Value::Null;
        match rx.recv_timeout(Duration::from_millis(12)) {
            Err(RecvTimeoutError::Disconnected) => {
                if s.mic_streaming || s.live_listening {
                    let _ = b.mic_control("stop");
                    s.live_listening = false;
                    s.mic_streaming = false;
                }
                return Ok(());
            }
            Err(RecvTimeoutError::Timeout) => {}
            Ok((inbound, c, received)) => {
                let msg = match inbound {
                    Inbound::Binary { kind, payload } => {
                        if s.ready && !s.host_disabled && kind == 3 {
                            b.push_tts_pcm(&payload);
                        }
                        continue;
                    }
                    Inbound::Json(v) => v,
                };
                let d = &msg["data"];
                s.capture_token = Some(c.clone());
                match msg["type"].as_str().unwrap_or("") {
                    "session.stop" => {
                        let stopped = s.stop_mic(b, &mut w, false);
                        s.cancel_pending_confirm(b, &mut w, false)?;
                        return stopped;
                    }
                    "session.created" if !s.ready => {
                        s.ready = true;
                        if s.generation == 0 {
                            s.generation = 1;
                        }
                        s.mode = d["mode"].as_str().unwrap_or("drive").to_owned();
                        if let Some(ep) = d["exclusion_epoch"].as_u64() {
                            s.exclusion_epoch = Some(ep);
                        }
                        if let Some(pid) = d["host_pid"]
                            .as_u64()
                            .and_then(|v| u32::try_from(v).ok())
                            .filter(|v| *v > 0 && *v < u32::MAX)
                        {
                            b.host_pid(pid);
                        }
                        s.protected = serde_json::from_value(d["protected_bundle_ids"].clone())
                            .unwrap_or_default();
                        interval = Duration::from_millis(
                            1000 / d["frame_rate"].as_u64().unwrap_or(4).clamp(1, 10),
                        );
                        s.launcher_shortcut = d["launcher_shortcut"]
                            .as_str()
                            .unwrap_or("CommandOrControl+Shift+Space")
                            .to_owned();
                        if let Some(speed) = d["pointer_speed_mode"].as_str() {
                            b.set_pointer_speed_mode(speed);
                        }
                        b.hud_event("session.created", d);
                        if d["enabled"] == false {
                            s.disable_host(b, &mut w)?;
                            s.hibernated = true;
                        } else {
                            s.enable_host(b, &c);
                        }
                        if !s.host_disabled && d["visible"] == true {
                            s.launcher_visible = true;
                            b.hud_event(
                                "capsule.visibility",
                                &json!({"visible": true, "open_composer": true, "focus_composer": true}),
                            );
                        }
                        w.permissions(&b.capabilities())?;
                        w.send(
                            "capture.state",
                            json!({
                                "state": if s.active && !s.hibernated { "active" } else { "hibernated" },
                                "generation": s.capture_gen,
                                "drained_commands": 0,
                                "drained_inspects": 0
                            }),
                        )?;
                        next = Instant::now();
                    }
                    _ if !s.ready => return Err("not_ready"),
                    "activity.state"
                    | "session.lease"
                    | "computer.hold"
                    | "computer.label.updated"
                    | "computer.inspect.request"
                    | "ui.visibility"
                    | "say"
                    | "user.caption"
                    | "ink.draw"
                        if s.host_disabled => {}
                    "launcher.configure" => {
                        let shortcut = d["launcher_shortcut"].as_str().ok_or("invalid_shortcut")?;
                        s.launcher_shortcut = shortcut.to_owned();
                        if !s.host_disabled {
                            let _ = b.shortcut(shortcut);
                        }
                        b.hud_event("settings.response", d);
                    }
                    "settings.response" => {
                        b.hud_event("settings.response", d);
                        if let Some(new_mode) = d["mode"].as_str() {
                            if new_mode != s.mode {
                                s.mode = new_mode.to_owned();
                                if s.mode != "drive" && s.driving {
                                    let _ = b.set_driving(false);
                                    s.driving = false;
                                    s.standalone_drive_deadline = None;
                                }
                                if s.mode != "drive" {
                                    s.has_held_inputs = false;
                                    let revoked = s.cancel_pending_confirm(b, &mut w, true);
                                    b.release_checked()?;
                                    revoked?;
                                }
                            }
                        }
                        if let Some(rate) = d["frame_rate"].as_u64() {
                            interval = Duration::from_millis(1000 / rate.clamp(1, 10));
                        }
                        if let Some(speed) = d["pointer_speed_mode"].as_str() {
                            b.set_pointer_speed_mode(speed);
                        }
                    }
                    "capture.power" => {
                        // Idle wakeups never remove the host's explicit disable fence.
                        if d["enabled"] == false && !s.host_disabled {
                            s.disable_host(b, &mut w)?;
                            transition = None;
                        } else if d["enabled"] == true && d["state"] == "active" && s.host_disabled
                        {
                            s.poll_events(b, &mut w)?;
                            s.enable_host(b, &c);
                        }
                        let want_hibernate = s.host_disabled || d["state"] == "hibernate";
                        if s.hibernated != want_hibernate {
                            s.hibernated = want_hibernate;
                            s.capture_gen += 1;
                            if want_hibernate {
                                b.pause_capture();
                            } else {
                                next = Instant::now();
                            }
                        }
                        let mut state_msg = json!({
                            "state": if s.active && !s.hibernated { "active" } else { "hibernated" },
                            "generation": s.capture_gen,
                            "drained_commands": 0,
                            "drained_inspects": 0
                        });
                        if d["request_id"].is_string() {
                            state_msg["request_id"] = d["request_id"].clone();
                        }
                        if d["reason"].is_string() {
                            state_msg["reason"] = d["reason"].clone();
                        }
                        w.send("capture.state", state_msg)?;
                    }
                    "session.lease" => {
                        let _ = s.accept_lease(b, d, now());
                    }
                    "confirm.request" => {
                        s.handle_confirm_request(b, &mut w, d)?;
                    }
                    "mic.control" => {
                        let action = d["action"].as_str().unwrap_or("");
                        if s.host_disabled
                            && !matches!(action, "stop" | "reserve_for_host" | "release_from_host")
                        {
                            w.send("mic.state", json!({"state":"off"}))?;
                        } else if matches!(action, "reserve_for_host" | "release_from_host") {
                            b.mic_control("stop")?;
                            s.live_listening = false;
                            if s.mic_streaming {
                                s.mic_streaming = false;
                                w.send(
                                    "input.audio.end",
                                    json!({"sample_rate": 24000, "commit": false}),
                                )?;
                            }
                            if let Some(res_id) = d["reservation_id"].as_str() {
                                b.hud_event("mic.state", &json!({"state": "off"}));
                                w.send(
                                    "mic.state",
                                    json!({
                                        "state": "off",
                                        "reservation_id": res_id,
                                        "reserved_for_host": action == "reserve_for_host"
                                    }),
                                )?;
                            }
                        } else if let Ok(state) = b.mic_control(action) {
                            s.live_listening = state == "listening";
                            if state == "listening" && !s.mic_streaming {
                                s.mic_streaming = true;
                                w.send(
                                    "input.audio.start",
                                    json!({"sample_rate": 24000, "commit": false}),
                                )?;
                            } else if state == "off" && s.mic_streaming {
                                s.mic_streaming = false;
                                w.send(
                                    "input.audio.end",
                                    json!({
                                        "sample_rate": 24000,
                                        "commit": d["commit"] == true
                                    }),
                                )?;
                            }
                            b.hud_event("mic.state", &json!({"state": state}));
                            w.send("mic.state", json!({"state": state}))?;
                        }
                    }
                    "audio.clear" => {
                        s.tts_speaking = false;
                        b.clear_tts();
                    }
                    "ui.excluded_windows" => {
                        if let Some(ep) = d["exclusion_epoch"].as_u64() {
                            s.exclusion_epoch =
                                Some(s.exclusion_epoch.map_or(ep, |cur| cur.max(ep)));
                        }
                        b.hud_event("ui.excluded_windows", d);
                        if s.active && !s.hibernated {
                            next = Instant::now();
                        }
                    }
                    "say" | "user.caption" | "ink.draw" | "ink.clear" => {
                        b.hud_event(msg["type"].as_str().unwrap_or(""), d);
                    }
                    "ui.visibility" => {
                        let vis = d["visible"].as_bool().unwrap_or(true);
                        s.launcher_visible = vis;
                        b.hud_event("ui.visibility", d);
                        w.send(
                            "launcher.state",
                            json!({
                                "visible": vis,
                                "working": s.turn_active,
                                "state": if s.turn_active { "working" } else { "idle" },
                                "settings_ready": true
                            }),
                        )?;
                    }
                    "activity.state" => {
                        let on = d["active"] == true;
                        s.epoch = d["epoch"].as_u64().unwrap_or(1);
                        if s.active != on {
                            s.reset(b)?;
                            if !on {
                                s.display_locked = false;
                                s.locked_display_id = None;
                                b.set_locked_display(None);
                            }
                            s.active = on && c.check().is_ok();
                            transition = None;
                            if s.active {
                                if d["continuing"] == true {
                                    if s.bound_epoch.is_none()
                                        || s.bound_epoch != d["continue_epoch"].as_u64()
                                    {
                                        s.active = false;
                                        s.bound_epoch = None;
                                        w.send(
                                            "computer.input.nack",
                                            json!({"reason":"tcc_denied","raw_reason":"task_window_changed","held_released":[]}),
                                        )?;
                                        continue;
                                    }
                                } else {
                                    b.begin_task();
                                }
                                s.bound_epoch = None;
                            }
                            if let Err(reason) = b.activate(s.active, &c) {
                                s.active = false;
                                b.release_checked()?;
                                let _ = b.active(false);
                                w.send(
                                    "computer.input.nack",
                                    json!({"reason":"tcc_denied","raw_reason":reason,"held_released":[]}),
                                )?;
                            }
                            w.permissions(&b.capabilities())?;
                            next = Instant::now();
                        }
                    }
                    "permissions.get" | "permissions.prompt" | "permissions.relaunch" => {
                        w.permissions(&b.capabilities())?
                    }
                    "turn.cancel" => {
                        let cancel_id = d["cancel_id"].as_str();
                        let stopped = if s.driving {
                            b.finish_driving_pointer();
                            s.driving = false;
                            b.set_driving(false)
                        } else {
                            Ok(())
                        };
                        b.set_peek_display(None);
                        if cancel_id.is_some() {
                            // A delayed heartbeat or command cannot revive the cancelled grant.
                            s.revoked_lease_epoch = s.lease_epoch;
                            s.clear_lease(b);
                            s.retire_observations();
                            s.generation += 1;
                            next = Instant::now();
                        } else {
                            b.set_locked_display(None);
                            s.display_locked = false;
                            s.locked_display_id = None;
                        }
                        s.turn_active = false;
                        s.standalone_drive_deadline = None;
                        s.held = false;
                        s.pinned = None;
                        s.label_turn_active = false;
                        s.command_executing = false;
                        s.has_held_inputs = false;
                        let revoked = s.cancel_pending_confirm(b, &mut w, false);
                        let released = b.release_checked();
                        revoked?;
                        if let Some(id) = cancel_id {
                            let cleaned = stopped.is_ok() && released.is_ok();
                            let ack = if d["verify_neutral"] == true {
                                let neutral = cleaned && b.verify_neutral();
                                json!({"cancel_id": id, "ok": neutral, "neutral": neutral})
                            } else {
                                json!({"cancel_id": id, "ok": cleaned})
                            };
                            w.send("turn.cancelled", ack)?;
                            stopped?;
                        }
                        released?;
                    }
                    "review.pause" if s.active && !s.reviewing && d["epoch"] == s.epoch => {
                        s.reviewing = true;
                        s.has_held_inputs = false;
                        b.release_checked()?;
                        b.active(false)?;
                    }
                    "review.resume" if s.active && s.reviewing && d["epoch"] == s.epoch => {
                        if c.check().is_ok() {
                            if let Err(reason) = b.activate(true, &c) {
                                s.reset(b)?;
                                s.active = false;
                                let _ = b.active(false);
                                w.send(
                                    "computer.input.nack",
                                    json!({"reason":"tcc_denied","raw_reason":reason,"held_released":[]}),
                                )?;
                                continue;
                            }
                            s.reviewing = false;
                            transition = None;
                            next = Instant::now() + interval;
                        }
                    }
                    "computer.hold" => {
                        if let Some(epoch) = d["hold_epoch"].as_u64() {
                            if epoch >= s.hold_epoch {
                                s.hold_epoch = epoch;
                                s.held = d["held"] == true;
                                if s.held {
                                    b.release_checked()?
                                }
                            }
                        }
                    }
                    "computer.label.updated" => {
                        let next_active = match d["state"].as_str() {
                            Some("thinking" | "working" | "waiting") => true,
                            Some("idle" | "listening" | "paused" | "done" | "error") => false,
                            _ => s.label_turn_active,
                        };
                        if !s.label_turn_active && next_active {
                            // Drain any pre-turn idle mouse/keyboard noise before activating drive takeover.
                            s.poll_events(b, &mut w)?;
                        }
                        s.label_turn_active = next_active;
                        if !next_active {
                            s.has_held_inputs = false;
                        }
                        if let Some(seq) = d["frame_seq"].as_u64() {
                            s.pinned = Some(seq as u32)
                        }
                        if let Some(st) = d["state"].as_str() {
                            if matches!(st, "thinking" | "working") {
                                if !s.turn_active {
                                    // Clear stale cross-turn virtual peek when a fresh turn begins,
                                    // unless re-peeked within the turn (`alignWithFrontmostWindowIfUnpeeked` parity).
                                    b.set_peek_display(None);
                                }
                                s.turn_active = true;
                                s.standalone_drive_deadline = None;
                            } else {
                                s.turn_active = false;
                                s.standalone_drive_deadline = None;
                                if s.driving {
                                    if st != "paused" {
                                        b.finish_driving_pointer();
                                    }
                                    let _ = b.set_driving(false);
                                    s.driving = false;
                                }
                            }
                        }
                        b.hud_event("computer.label.updated", d);
                    }
                    "computer.inspect.request" => {
                        if d["peek_static"] == true {
                            if s.active && !s.reviewing {
                                if let Err("closed") = s.observe_static_peek(b, &mut w, d) {
                                    return Err("closed");
                                }
                            }
                            continue;
                        }
                        if let Some(peek_id) = d["peek_display_id"]
                            .as_u64()
                            .and_then(|v| u32::try_from(v).ok())
                            .filter(|&v| v > 0)
                        {
                            s.apply_live_peek_display(b, peek_id);
                        }
                        request = d.clone();
                        s.hibernated = false;
                        next = Instant::now();
                    }
                    "computer.commands" => {
                        let is_drive_action = s.active
                            && !s.reviewing
                            && s.mode == "drive"
                            && d["mode"] == "drive"
                            && d["cmds"].as_array().is_some_and(|cmds| {
                                !(cmds.len() == 1
                                    && (cmds[0]["verb"] == "inspect"
                                        || (cmds[0]["verb"] == "release"
                                            && cmds[0]["args"][0] == "all")))
                            });
                        if is_drive_action && !s.is_driving_active() {
                            s.poll_events(b, &mut w)?;
                        }
                        s.command_executing = is_drive_action;
                        let started = monotonic_ms();
                        let applied = s.apply(b, d, &c);
                        // The verified frame is captured after the launch and sent
                        // before its receipt. Timestamp the action, not that send.
                        let applied_at = monotonic_ms();
                        s.poll_events(b, &mut w)?;
                        // A key held before arming the hook has no new key-down.
                        // An interrupt already emitted by poll_events cleared
                        // command_executing, so it cannot be reported twice.
                        if applied == Err("user_takeover") && s.command_executing {
                            s.emit_input_nack(
                                b,
                                &mut w,
                                json!({"reason":"user_takeover","scope":"all","held_released":[]}),
                            )?;
                        }
                        let mut open_privacy = false;
                        let mut result = match applied {
                            Ok(Some(proof)) if s.command_executing && c.check().is_ok() => {
                                // Capture after native verification even when idle. Never
                                // infer the settled sequence from a pre-command frame.
                                let before = s.seq;
                                let cmd_id = d["cmd_id"].as_str().ok_or("invalid_command")?;
                                let sent =
                                    s.publish_frame(b, &mut w, &Value::Null, Some((proof, cmd_id)));
                                if s.hibernated {
                                    b.pause_capture();
                                }
                                if sent == Err("closed") {
                                    return Err("closed");
                                }
                                s.poll_events(b, &mut w)?;
                                match sent {
                                    Ok(Some(seq)) if seq > before => Ok(Some((proof, seq))),
                                    Err("release_unverified") => Err("release_unverified"),
                                    Err(
                                        "privacy_suppressed" | "protected_app" | "secure_input",
                                    ) => {
                                        open_privacy = true;
                                        Err("effect_unknown")
                                    }
                                    _ => Err("effect_unknown"),
                                }
                            }
                            Ok(Some(_)) => Err("effect_unknown"),
                            Ok(None) => Ok(None),
                            Err(reason) => Err(reason),
                        };
                        let interrupted_during_cmd = is_drive_action && !s.command_executing;
                        s.command_executing = false;
                        if is_drive_action
                            && result.is_ok()
                            && (interrupted_during_cmd || c.check().is_err())
                        {
                            result = Err("effect_unknown");
                        }
                        if result.is_ok() && !interrupted_during_cmd {
                            if let Some(cmds) = d["cmds"].as_array() {
                                if cmds.len() == 1
                                    && cmds[0]["verb"] == "release"
                                    && cmds[0]["args"][0] == "all"
                                {
                                    s.has_held_inputs = false;
                                } else if is_drive_action {
                                    for item in cmds {
                                        match item["verb"].as_str() {
                                            Some("hold") => s.has_held_inputs = true,
                                            Some("steer") => {
                                                s.has_held_inputs =
                                                    item["args"].as_array().is_some_and(|arr| {
                                                        arr.iter()
                                                            .any(|a| a.as_str() != Some("none"))
                                                    });
                                            }
                                            Some("release") => s.has_held_inputs = false,
                                            _ => {}
                                        }
                                    }
                                }
                            }
                        } else {
                            s.has_held_inputs = false;
                        }
                        let mut receipt = json!({"cmd_id":d["cmd_id"],"ok":true,"status":"succeeded","code":"ok","applied_at":now()});
                        if let Ok(Some((proof, seq))) = result {
                            receipt["post_state"] = json!({"settled_frame_seq": seq});
                            receipt["observed"] = json!({
                                "open_verified": match proof.kind { OpenKind::App => "app", OpenKind::Url => "url" },
                                "open_pid": proof.pid.to_string(),
                                "open_window_id": proof.window_id.to_string(),
                            });
                        }
                        if let Err(reason) = result {
                            if b.release_after_error(reason).is_err() {
                                result = Err("release_unverified");
                            }
                        }
                        if let Err(reason) = result {
                            if matches!(reason, "user_takeover" | "escape_killswitch") && s.driving
                            {
                                let _ = b.set_driving(false);
                                s.driving = false;
                                s.standalone_drive_deadline = None;
                            }
                            if (open_privacy || reason == "privacy_suppressed") && !s.window_only {
                                s.cancel_pending_confirm(b, &mut w, true)?;
                                if !s.history.is_empty() {
                                    s.retire_observations();
                                    s.generation += 1;
                                }
                                if !s.privacy_suppressed {
                                    s.privacy_suppressed = true;
                                    w.send(
                                        "privacy.suppressed",
                                        json!({"active":true,"reason":"privacy_suppressed"}),
                                    )?;
                                }
                            } else if !s.history.is_empty()
                                && d["frame_seq"]
                                    .as_u64()
                                    .is_some_and(|seq| seq > u64::from(s.retired_through))
                                && matches!(
                                    reason,
                                    "stale_context"
                                        | "effect_unknown"
                                        | "stale_display_frame"
                                        | "foreground_transition"
                                        | "unknown_focus"
                                        | "occluded_target"
                                        | "task_window_changed"
                                        | "secure_input"
                                        | "protected_app"
                                )
                            {
                                s.retire_observations();
                                transition.get_or_insert_with(Instant::now);
                            }
                            let code = match reason {
                                "stale_context"
                                | "effect_unknown"
                                | "stale_display_frame"
                                | "protected_app"
                                | "secure_input"
                                | "stale_lease_epoch"
                                | "lease_preempted"
                                | "tcc_denied" => reason,
                                "privacy_suppressed" => "protected_app",
                                _ => "execution_failed",
                            };
                            receipt = json!({"cmd_id":d["cmd_id"],"ok":false,"status":"error","code":code,"error":reason});
                        }
                        if let Some(ep) = s.lease_epoch.or_else(|| d["lease_epoch"].as_u64()) {
                            receipt["lease_epoch"] = json!(ep);
                        }
                        receipt["received_monotonic_ms"] = json!(received);
                        receipt["started_monotonic_ms"] = json!(started);
                        receipt["completed_monotonic_ms"] =
                            json!(if matches!(result, Ok(Some(_))) {
                                applied_at
                            } else {
                                monotonic_ms()
                            });
                        w.send("computer.command.results", receipt)?;
                        if result == Err("release_unverified") {
                            w.send(
                                "computer.input.nack",
                                json!({"reason":"tcc_denied","raw_reason":"release_unverified","held_released":[]}),
                            )?;
                            return Err("release_unverified");
                        }
                        next = Instant::now()
                            + if matches!(applied, Ok(Some(_))) {
                                interval
                            } else if result.is_ok() {
                                paint_delay(d)
                            } else {
                                Duration::ZERO
                            };
                    }
                    _ => {}
                }
            }
        }
        s.poll_events(b, &mut w)?;
        if s.driving
            && !s.turn_active
            && s.standalone_drive_deadline
                .is_some_and(|dl| Instant::now() >= dl)
        {
            s.standalone_drive_deadline = None;
            b.finish_driving_pointer();
            let _ = b.set_driving(false);
            s.driving = false;
        }
        for chunk in b.poll_mic() {
            if s.mic_streaming && s.can_capture() && !s.privacy_suppressed {
                s.mic_seq = s.mic_seq.wrapping_add(1);
                write_image(w.out, 2, now(), s.mic_seq, &chunk)?;
            }
        }
        s.check_pending_confirm_expiry(b, &mut w)?;
        s.check_lease_expiry(b, now());
        let should_capture = s.active
            && !s.reviewing
            && (!s.hibernated || !request.is_null())
            && Instant::now() >= next;
        if should_capture {
            if let Err(reason) = s.observe(b, &mut w, &request) {
                s.poll_events(b, &mut w)?;
                if !s.active {
                    transition = None;
                    continue;
                }
                if !s.window_only
                    && matches!(
                        reason,
                        "privacy_suppressed" | "protected_app" | "secure_input"
                    )
                {
                    b.release_checked()?;
                    s.cancel_pending_confirm(b, &mut w, true)?;
                    if !s.history.is_empty() {
                        s.retire_observations();
                        s.generation += 1;
                    }
                    if !s.privacy_suppressed {
                        s.privacy_suppressed = true;
                        w.send("privacy.suppressed", json!({"active":true,"reason":reason}))?;
                    }
                    next = Instant::now() + interval;
                    continue;
                }
                if matches!(
                    reason,
                    "stale_context" | "foreground_transition" | "unknown_focus" | "occluded_target"
                ) && (!s.history.is_empty() || transition.is_some())
                    && transition.get_or_insert_with(Instant::now).elapsed()
                        < Duration::from_millis(850)
                {
                    b.release_checked()?;
                    if !s.history.is_empty() {
                        s.retire_observations();
                    }
                    next = Instant::now() + Duration::from_millis(30);
                    continue;
                }
                if !s.window_only {
                    // Transient desktop/DWM glitch in unrestricted monitor mode: retry cleanly without killing session.
                    b.release_checked()?;
                    next = Instant::now() + interval;
                    continue;
                }
                s.reset(b)?;
                s.active = false;
                let _ = b.active(false);
                w.send(
                    "computer.input.nack",
                    json!({"reason":"tcc_denied","raw_reason":reason,"held_released":[]}),
                )?;
            }
            transition = None;
            next = Instant::now() + interval;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{atomic::AtomicU64, mpsc, Arc};

    struct MockDesktopBackend {
        active: bool,
        driving: bool,
        pointer_finishes: usize,
        tts_clears: usize,
        peek_display: Option<u32>,
        locked_display: Option<u32>,
        static_peek_count: usize,
        capture_calls: usize,
        static_screen: bool,
        cached_at: Option<Instant>,
        disable_during_capture: Option<Arc<AtomicU64>>,
        shortcuts: Vec<String>,
        mic_actions: Vec<String>,
        mic_stop_fails: bool,
        confirm_pending: bool,
        release_fails: bool,
        execute_error: Option<&'static str>,
        neutral: bool,
        neutral_checks: usize,
        release_count: usize,
        open_proof: Option<OpenEvidence>,
        after_open: Option<fn(&mut MockDesktopBackend, &Cancel)>,
        suppress_capture: bool,
        app_id: String,
        pid: u32,
        queued_events: VecDeque<(&'static str, Value)>,
        executed_verbs: Vec<String>,
    }

    impl MockDesktopBackend {
        fn new_ready() -> Self {
            Self {
                active: false,
                driving: false,
                pointer_finishes: 0,
                tts_clears: 0,
                peek_display: None,
                locked_display: None,
                static_peek_count: 0,
                capture_calls: 0,
                static_screen: false,
                cached_at: None,
                disable_during_capture: None,
                shortcuts: Vec::new(),
                mic_actions: Vec::new(),
                mic_stop_fails: false,
                confirm_pending: false,
                release_fails: false,
                execute_error: None,
                neutral: false,
                neutral_checks: 0,
                release_count: 0,
                open_proof: None,
                after_open: None,
                suppress_capture: false,
                app_id: "chrome.exe".to_owned(),
                pid: 100,
                queued_events: VecDeque::new(),
                executed_verbs: Vec::new(),
            }
        }
    }

    impl Backend for MockDesktopBackend {
        fn new() -> Result<Self> {
            Ok(Self::new_ready())
        }
        fn session_type(&self) -> &'static str {
            "windows"
        }
        fn capabilities(&self) -> Vec<&'static str> {
            vec!["capture", "ax", "input", "takeover"]
        }
        fn active(&mut self, enabled: bool) -> Result<()> {
            self.active = enabled;
            if !enabled {
                self.driving = false;
            }
            Ok(())
        }
        fn set_driving(&mut self, driving: bool) -> Result<()> {
            self.driving = driving;
            Ok(())
        }
        fn finish_driving_pointer(&mut self) {
            self.pointer_finishes += 1;
        }
        fn clear_tts(&mut self) {
            self.tts_clears += 1;
        }
        fn set_peek_display(&mut self, display_id: Option<u32>) {
            self.peek_display = display_id;
        }
        fn set_locked_display(&mut self, display_id: Option<u32>) {
            self.locked_display = display_id;
        }
        fn capture_static_display(&mut self, display_id: u32) -> Result<Frame> {
            self.static_peek_count += 1;
            if let Some(epoch) = self.disable_during_capture.take() {
                epoch.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
            let (rect, scale) = if display_id == 2 {
                ([1280, 0, 1920, 1080], 1.25)
            } else {
                ([0, 0, 1280, 720], 1.0)
            };
            Ok(Frame {
                rgb: vec![96; 64 * 36 * 3],
                width: 64,
                height: 36,
                rect,
                display_id,
                scale,
                cursor: [100, 100],
                pid: self.pid,
                window_id: None,
                app_id: "static-peek.exe".to_owned(),
                focus: format!("static-focus-{display_id}"),
                elements: Vec::new(),
                truncated: false,
            })
        }
        fn display_topology(
            &self,
            active_display_id: u32,
            _active_rect: [i32; 4],
            _active_scale: f64,
        ) -> (Vec<Value>, Vec<Value>) {
            let displays = vec![
                json!({"display_id": 1, "rect": [0, 0, 1280, 720], "scale": 1.0, "is_active": active_display_id == 1, "is_primary": true}),
                json!({"display_id": 2, "rect": [1280, 0, 1920, 1080], "scale": 1.25, "is_active": active_display_id == 2, "is_primary": false}),
            ];
            let other = if active_display_id == 1 {
                vec![json!({"display_id": 2, "app": "notepad", "title": "Notes.txt"})]
            } else {
                vec![json!({"display_id": 1, "app": "chrome", "title": "Docs"})]
            };
            (displays, other)
        }
        fn set_confirm_pending(&mut self, pending: bool) {
            self.confirm_pending = pending;
        }
        fn shortcut(&mut self, accelerator: &str) -> Result<()> {
            self.shortcuts.push(accelerator.to_owned());
            Ok(())
        }
        fn mic_control(&mut self, action: &str) -> Result<&'static str> {
            self.mic_actions.push(action.to_owned());
            if action == "stop" && self.mic_stop_fails {
                return Err("mic_stop_unverified");
            }
            Ok(if action == "start" {
                "listening"
            } else {
                "off"
            })
        }
        fn poll(&mut self) -> Vec<(&'static str, Value)> {
            self.queued_events.drain(..).collect()
        }
        fn pause_capture(&mut self) {
            self.cached_at = None;
        }
        fn capture(&mut self) -> Result<Frame> {
            self.capture_calls += 1;
            if self.static_screen {
                let fresh = self.cached_at.is_none();
                let stamp = *self.cached_at.get_or_insert_with(Instant::now);
                TEST_CAPTURE_STAMP_OVERRIDE.with(|c| c.set(Some((fresh, stamp))));
            }
            if let Some(epoch) = self.disable_during_capture.take() {
                epoch.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
            if self.suppress_capture {
                return Err("privacy_suppressed");
            }
            let disp = self.peek_display.or(self.locked_display).unwrap_or(1);
            let (rect, scale) = if disp == 2 {
                ([1280, 0, 1920, 1080], 1.25)
            } else {
                ([0, 0, 1280, 720], 1.0)
            };
            Ok(Frame {
                rgb: vec![64; 64 * 36 * 3],
                width: 64,
                height: 36,
                rect,
                display_id: disp,
                scale,
                cursor: [100, 100],
                pid: self.pid,
                window_id: Some(42),
                app_id: self.app_id.clone(),
                focus: format!("focus-{}", self.pid),
                elements: vec![json!({
                    "n": 1,
                    "role": "AXButton",
                    "name": "Send",
                    "bounds": [80, 80, 40, 24],
                    "enabled": true,
                    "actions": ["AXPress"],
                    "ax_identifier": "btn-send"
                })],
                truncated: false,
            })
        }
        fn capture_for_open(&mut self, _proof: OpenEvidence, _command: &str) -> Result<Frame> {
            self.capture()
        }
        fn execute(
            &mut self,
            item: &Value,
            _expected: &Frame,
            cancel: &Cancel,
        ) -> Result<Option<OpenEvidence>> {
            self.executed_verbs
                .push(item["verb"].as_str().unwrap_or("").to_owned());
            if let Some(reason) = self.execute_error {
                return Err(reason);
            }
            if item["verb"] == "open" {
                if let Some(callback) = self.after_open.take() {
                    callback(self, cancel);
                }
            }
            Ok(self.open_proof.take())
        }
        fn release(&mut self) {
            self.release_count += 1;
        }
        fn verify_neutral(&mut self) -> bool {
            assert!(self.release_count > 0 && !self.driving && !self.confirm_pending);
            self.neutral_checks += 1;
            self.neutral
        }
        fn release_checked(&mut self) -> Result<()> {
            self.release();
            if self.release_fails {
                Err("release_unverified")
            } else {
                Ok(())
            }
        }
    }

    fn parse_wire_messages(buf: &[u8]) -> Vec<Value> {
        let mut out = Vec::new();
        let mut i = 0;
        while i < buf.len() {
            if buf[i] == b'\n' || buf[i] == b'\r' {
                i += 1;
                continue;
            }
            if buf[i] == b'{' {
                let Some(nl) = buf[i..].iter().position(|&b| b == b'\n') else {
                    break;
                };
                if let Ok(v) = serde_json::from_slice::<Value>(&buf[i..i + nl]) {
                    out.push(v);
                }
                i += nl + 1;
            } else {
                if i + 4 > buf.len() {
                    break;
                }
                let len = u32::from_be_bytes([buf[i], buf[i + 1], buf[i + 2], buf[i + 3]]) as usize;
                i += 4 + len;
            }
        }
        out
    }

    fn run_messages(
        backend: &mut MockDesktopBackend,
        messages: &[Value],
    ) -> (Result<()>, Vec<Value>) {
        let mut wire = Vec::new();
        let result = run_to(backend, messages, &mut wire);
        (result, parse_wire_messages(&wire))
    }

    fn run_to(
        backend: &mut MockDesktopBackend,
        messages: &[Value],
        wire: &mut impl Write,
    ) -> Result<()> {
        let (tx, rx) = mpsc::channel();
        let cancel = Cancel(Arc::new(AtomicU64::new(1)), 1);
        for msg in messages {
            tx.send((Inbound::Json(msg.clone()), cancel.clone(), 1.0))
                .unwrap();
        }
        drop(tx);
        run(backend, "test", rx, wire)
    }

    #[test]
    fn host_disabled_on_connect_refuses_wakes_shortcuts_and_input_without_first_capture() {
        let mut backend = MockDesktopBackend::new_ready();
        backend.queued_events.extend([
            ("launcher.event", json!({"action":"tap"})),
            ("capsule.toggle_mic", json!({})),
            ("input.text", json!({"text":"old"})),
        ]);
        let (result, messages) = run_messages(
            &mut backend,
            &[
                json!({"type":"session.created","data":{"mode":"drive","enabled":false,"visible":true}}),
                json!({"type":"capture.power","data":{"state":"hibernate","enabled":false,"reason":"host_disabled"}}),
                json!({"type":"capture.power","data":{"state":"active","reason":"late_activity"}}),
                json!({"type":"activity.state","data":{"active":true,"epoch":2}}),
                json!({"type":"ui.visibility","data":{"visible":true}}),
                json!({"type":"launcher.configure","data":{"launcher_shortcut":"Ctrl+Space"}}),
                json!({"type":"mic.control","data":{"action":"start"}}),
                json!({"type":"computer.inspect.request","data":{"request_id":"late"}}),
                json!({"type":"computer.inspect.request","data":{"request_id":"peek","peek_static":true,"peek_display_id":2}}),
                json!({"type":"session.lease","data":{"epoch":1,"owner":"skydive","lease_id":"l","expires_at_ms":now()+10000.0,"lock_display":true}}),
                json!({"type":"computer.commands","data":{"cmd_id":"blocked","mode":"drive","frame_seq":1,"frame_gen":1,"cmds":[{"verb":"press","args":["right"]}]}}),
                json!({"type":"permissions.get","data":{}}),
                json!({"type":"computer.commands","data":{"cmd_id":"release","mode":"drive","cmds":[{"verb":"release","args":["all"]}]}}),
                json!({"type":"turn.cancel","data":{"cancel_id":"cleanup"}}),
            ],
        );
        result.unwrap();
        assert_eq!((backend.capture_calls, backend.static_peek_count), (0, 0));
        assert!(!backend.active && !backend.driving && backend.locked_display.is_none());
        assert!(backend.executed_verbs.is_empty());
        assert!(backend
            .shortcuts
            .iter()
            .all(|a| a == "none" || a.is_empty()));
        assert!(!backend.mic_actions.iter().any(|a| a == "start"));
        assert!(messages.iter().all(|m| m["type"] != "media.frame.meta"
            && m["type"] != "input.text"
            && m["type"] != "input.audio.start"
            && m["data"]["visible"] != true));
        assert_eq!(
            messages
                .iter()
                .filter(|m| m["type"] == "capture.state" && m["data"]["state"] == "hibernated")
                .count(),
            3
        );
        assert_eq!(
            messages
                .iter()
                .filter(|m| m["type"] == "permissions.status")
                .count(),
            2
        );
        assert!(messages
            .iter()
            .any(|m| m["data"]["cmd_id"] == "blocked" && m["data"]["error"] == "disabled"));
        assert!(messages
            .iter()
            .any(|m| m["data"]["cmd_id"] == "release" && m["data"]["ok"] == true));
        assert!(messages
            .iter()
            .any(|m| m["type"] == "turn.cancelled" && m["data"]["ok"] == true));
    }

    #[test]
    fn host_disabled_releases_resources_and_requires_explicit_enable_and_fresh_frame() {
        let mut backend = MockDesktopBackend::new_ready();
        let (result, messages) = run_messages(
            &mut backend,
            &[
                json!({"type":"session.created","data":{"mode":"drive","frame_rate":1,"launcher_shortcut":"Ctrl+Space"}}),
                json!({"type":"mic.control","data":{"action":"start"}}),
                json!({"type":"computer.commands","data":{"cmd_id":"held","mode":"drive","lease_epoch":3,"frame_seq":1,"frame_gen":1,"cmds":[{"verb":"hold","args":["shift"]}]}}),
                json!({"type":"confirm.request","data":{"confirm_id":"cf","cmd_id":"pending","check_id":"check","mode":"drive","frame_seq":2,"frame_gen":1}}),
                json!({"type":"capture.power","data":{"state":"hibernate","enabled":false,"reason":"host_disabled"}}),
                json!({"type":"capture.power","data":{"state":"active","reason":"late_activity"}}),
                json!({"type":"launcher.configure","data":{"launcher_shortcut":"Alt+Space"}}),
                json!({"type":"computer.inspect.request","data":{"request_id":"late"}}),
                json!({"type":"capture.power","data":{"state":"active","enabled":true,"reason":"host_enabled"}}),
                json!({"type":"computer.commands","data":{"cmd_id":"stale","mode":"drive","lease_epoch":3,"frame_seq":2,"frame_gen":1,"cmds":[{"verb":"press","args":["right"]}]}}),
                json!({"type":"computer.commands","data":{"cmd_id":"fresh","mode":"drive","lease_epoch":4,"frame_seq":3,"frame_gen":2,"cmds":[{"verb":"type","args":["new"]}]}}),
            ],
        );
        result.unwrap();
        assert_eq!(backend.executed_verbs, ["hold", "type"]);
        assert_eq!(backend.mic_actions, ["start", "stop"]);
        assert_eq!(backend.shortcuts, ["Ctrl+Space", "none", "Alt+Space"]);
        assert!(backend.active && !backend.confirm_pending && backend.release_count >= 1);
        let stopped = messages
            .iter()
            .position(|m| m["data"]["reason"] == "host_disabled")
            .unwrap();
        let resumed = messages
            .iter()
            .position(|m| m["data"]["reason"] == "host_enabled")
            .unwrap();
        assert!(messages[stopped..resumed]
            .iter()
            .all(|m| m["type"] != "media.frame.meta"));
        assert!(messages
            .iter()
            .any(|m| m["type"] == "confirm.response" && m["data"]["approved"] == false));
        assert!(messages
            .iter()
            .any(|m| m["data"]["cmd_id"] == "fresh" && m["data"]["ok"] == true));
    }

    #[test]
    fn host_disabled_cannot_acknowledge_a_failed_device_stop() {
        let mut backend = MockDesktopBackend::new_ready();
        backend.mic_stop_fails = true;
        let (result, messages) = run_messages(
            &mut backend,
            &[
                json!({"type":"session.created","data":{"mode":"drive"}}),
                json!({"type":"mic.control","data":{"action":"start"}}),
                json!({"type":"confirm.request","data":{"confirm_id":"cf","cmd_id":"pending","check_id":"check","mode":"drive","frame_seq":1,"frame_gen":1}}),
                json!({"type":"capture.power","data":{"state":"hibernate","enabled":false,"reason":"host_disabled"}}),
            ],
        );
        assert_eq!(result, Err("mic_stop_unverified"));
        assert!(messages
            .iter()
            .all(|m| m["data"]["reason"] != "host_disabled" && m["data"]["state"] != "off"));
        assert!(!backend.active && !backend.confirm_pending && backend.release_count > 0);
        assert!(messages
            .iter()
            .any(|m| m["type"] == "mic.state" && m["data"]["state"] == "unavailable"));
    }

    #[test]
    fn failed_mic_stop_still_brakes_the_turn_without_false_off() {
        let mut b = MockDesktopBackend::new_ready();
        b.mic_stop_fails = true;
        let mut s = Session {
            active: true,
            driving: true,
            mic_streaming: true,
            ..Default::default()
        };
        b.queued_events
            .push_back(("computer.input.nack", json!({"reason":"escape_killswitch"})));
        let mut out = Vec::new();
        let result = s.poll_events(
            &mut b,
            &mut Wire {
                out: &mut out,
                seq: 0,
            },
        );
        let msgs = parse_wire_messages(&out);
        assert!(msgs.iter().all(|m| m["data"]["state"] != "off"));
        assert!(msgs
            .iter()
            .any(|m| m["data"]["reason"] == "escape_killswitch"));
        assert_eq!(result, Err("mic_stop_unverified"));
        assert!(!s.driving && b.release_count > 0);
    }

    #[test]
    fn host_disabled_during_capture_discards_pixels_before_publishing_or_updating_state() {
        for static_peek in [false, true] {
            let epoch = Arc::new(AtomicU64::new(1));
            let mut b = MockDesktopBackend::new_ready();
            b.disable_during_capture = Some(epoch.clone());
            let mut s = Session {
                active: true,
                privacy_suppressed: true,
                capture_token: Some(Cancel(epoch, 1)),
                ..Default::default()
            };
            let mut out = Vec::new();
            let mut w = Wire {
                out: &mut out,
                seq: 0,
            };
            if static_peek {
                s.observe_static_peek(
                    &mut b,
                    &mut w,
                    &json!({"peek_display_id":2,"request_id":"peek"}),
                )
                .unwrap();
            } else {
                s.observe(&mut b, &mut w, &Value::Null).unwrap();
            }
            assert_eq!(s.seq, 0);
            assert!(out.is_empty() && s.privacy_suppressed && s.history.is_empty());
        }
    }

    #[test]
    fn frame_window_id_is_never_inferred_from_cached_pixels_or_a_crop() {
        let mut backend = MockDesktopBackend::new_ready();
        let mut session = Session {
            active: true,
            ..Default::default()
        };
        let mut out = Vec::new();
        let mut w = Wire {
            out: &mut out,
            seq: 0,
        };
        let instant = Instant::now();
        TEST_CAPTURE_STAMP_OVERRIDE.with(|c| c.set(Some((false, instant))));
        session.observe(&mut backend, &mut w, &Value::Null).unwrap();
        assert_eq!(
            session.seq, 0,
            "an unsolicited cached tick must not replace the active window"
        );
        TEST_CAPTURE_STAMP_OVERRIDE.with(|c| c.set(Some((false, instant))));
        session
            .observe(&mut backend, &mut w, &json!({"request_id":"cached"}))
            .unwrap();
        session
            .observe(&mut backend, &mut w, &json!({"rect":[0,0,640,360]}))
            .unwrap();
        let messages = parse_wire_messages(&out);
        let metas: Vec<_> = messages
            .iter()
            .filter(|m| m["type"] == "media.frame.meta")
            .collect();
        assert_eq!(metas.len(), 2);
        assert!(metas
            .iter()
            .all(|m| m["data"].get("capture_window_id").is_none()));
    }

    fn open_fixture() -> (MockDesktopBackend, [Value; 4]) {
        let mut backend = MockDesktopBackend::new_ready();
        backend.pid = 41;
        backend.open_proof = Some(OpenEvidence {
            kind: OpenKind::App,
            pid: 41,
            window_id: 42,
        });
        (
            backend,
            [
                json!({"type":"session.created","data":{"mode":"drive","frame_rate":1}}),
                json!({"type":"computer.inspect.request","data":{"request_id":"intermediate"}}),
                json!({"type":"capture.power","data":{"state":"hibernate","reason":"idle"}}),
                json!({"type":"computer.commands","data":{"cmd_id":"open","mode":"drive","frame_seq":1,"frame_gen":1,"cmds":[{"verb":"open","args":["Calculator"]}]}}),
            ],
        )
    }

    #[derive(Default)]
    struct OpenWire {
        pending: Vec<u8>,
        records: Vec<Value>,
        fail_frame: Option<u32>,
    }

    impl Write for OpenWire {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.pending.extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            let record = std::mem::take(&mut self.pending);
            if record[0] == b'{' {
                self.records.push(serde_json::from_slice(&record).unwrap());
            } else {
                assert_eq!(
                    u32::from_be_bytes(record[..4].try_into().unwrap()) as usize,
                    record.len() - 4
                );
                assert_eq!(record[4], 1);
                assert!(record[17..].starts_with(&[0xff, 0xd8]) && record.ends_with(&[0xff, 0xd9]));
                let seq = u32::from_be_bytes(record[13..17].try_into().unwrap());
                if self.fail_frame == Some(seq) {
                    return Err(std::io::ErrorKind::BrokenPipe.into());
                }
                self.records.push(json!({"jpeg_seq":seq}));
            }
            Ok(())
        }
    }

    #[test]
    fn open_capture_returns_open_target_ambiguous_for_conflicting_app_names() {
        let (mut backend, input) = open_fixture();
        backend.execute_error = Some("ambiguous_application");
        let (result, messages) = run_messages(&mut backend, &input);
        result.unwrap();
        let receipt = &messages
            .iter()
            .find(|m| m["data"]["cmd_id"] == "open")
            .unwrap()["data"];
        assert_eq!(receipt["ok"], false);
        assert_eq!(receipt["error"], "open_target_ambiguous");
        assert!(receipt["post_state"].is_null() && receipt["observed"].is_null());
    }

    #[test]
    fn open_settled_receipt_follows_matching_full_jpeg_even_when_hibernated() {
        let (mut backend, input) = open_fixture();
        let mut wire = OpenWire::default();
        run_to(&mut backend, &input, &mut wire).unwrap();
        let records = wire.records;
        let receipt = records
            .iter()
            .position(|m| m["data"]["cmd_id"] == "open" && m["data"]["ok"] == true)
            .unwrap();
        assert_eq!(backend.capture_calls, 3);
        // Frame 2 was captured before dispatch on the very same window.
        assert_eq!(
            records[receipt]["data"]["post_state"]["settled_frame_seq"],
            3
        );
        let meta = &records[receipt - 3];
        assert_eq!(meta["type"], "media.frame.meta");
        assert_eq!(meta["data"]["seq"], 3);
        assert_eq!(meta["data"]["capture_pid"], 41);
        assert_eq!(meta["data"]["capture_window_id"], 42);
        assert_eq!(meta["data"]["verification_cmd_id"], "open");
        let data = &records[receipt]["data"];
        let started = data["started_monotonic_ms"].as_f64().unwrap();
        let completed = data["completed_monotonic_ms"].as_f64().unwrap();
        let captured = meta["data"]["capture_monotonic_ms"].as_f64().unwrap();
        assert!(
            started <= completed && completed <= captured,
            "open started={started} completed={completed} captured={captured}"
        );
        assert_eq!(records[receipt - 2]["jpeg_seq"], 3);
        assert_eq!(records[receipt - 1]["data"]["frame_seq"], 3);
    }

    #[test]
    fn open_settled_broken_jpeg_pipe_cannot_emit_success() {
        let (mut backend, input) = open_fixture();
        let mut wire = OpenWire {
            fail_frame: Some(3),
            ..Default::default()
        };
        let result = run_to(&mut backend, &input, &mut wire);
        assert!(wire
            .records
            .iter()
            .all(|m| m["data"]["cmd_id"] != "open" || m["data"]["ok"] != true));
        assert_eq!(result, Err("closed"));
    }

    #[test]
    fn open_settled_rejects_missing_unfresh_mismatched_or_cancelled_capture() {
        for fault in [
            "no_capture",
            "cached",
            "wrong_pid",
            "wrong_window",
            "disabled",
        ] {
            let (mut backend, input) = open_fixture();
            match fault {
                "wrong_window" => backend.open_proof.as_mut().unwrap().window_id = 43,
                "wrong_pid" => backend.after_open = Some(|b, _| b.pid = 101),
                "no_capture" => backend.after_open = Some(|b, _| b.suppress_capture = true),
                "cached" => {
                    backend.after_open = Some(|_, _| {
                        TEST_CAPTURE_STAMP_OVERRIDE.with(|c| c.set(Some((false, Instant::now()))))
                    })
                }
                "disabled" => {
                    backend.after_open =
                        Some(|b, cancel| b.disable_during_capture = Some(cancel.0.clone()))
                }
                _ => unreachable!(),
            }
            let (result, messages) = run_messages(&mut backend, &input);
            result.unwrap();
            let receipt = &messages
                .iter()
                .find(|m| m["data"]["cmd_id"] == "open")
                .unwrap()["data"];
            assert_eq!(receipt["code"], "effect_unknown", "{fault}");
            assert_eq!(receipt["ok"], false);
            assert!(receipt["observed"].is_null() && receipt["post_state"].is_null());
        }
    }

    #[test]
    fn launcher_escape_stops_a_pending_submission_or_playback_alone_once() {
        for (submitted, speaking) in [(true, false), (false, true)] {
            let mut backend = MockDesktopBackend::new_ready();
            let mut session = Session {
                active: true,
                launcher_visible: true,
                tts_speaking: speaking,
                mic_streaming: true,
                ..Default::default()
            };
            backend.queued_events.extend([
                (
                    "launcher.event",
                    json!({"action":"escape","submitted":submitted}),
                ),
                ("launcher.event", json!({"action":"escape"})),
            ]);
            let mut out = Vec::new();
            session
                .poll_events(
                    &mut backend,
                    &mut Wire {
                        out: &mut out,
                        seq: 0,
                    },
                )
                .unwrap();
            let messages = parse_wire_messages(&out);
            assert_eq!(
                messages
                    .iter()
                    .filter(|m| m["type"] == "computer.input.nack"
                        && m["data"]["reason"] == "user_stop")
                    .count(),
                1
            );
            assert!(session.mic_streaming && !session.tts_speaking);
        }
    }

    #[test]
    fn visible_launcher_escape_cancels_the_active_turn_and_keeps_dictation() {
        let mut backend = MockDesktopBackend::new_ready();
        let mut session = Session {
            active: true,
            mode: "drive".to_owned(),
            driving: true,
            turn_active: true,
            label_turn_active: true,
            launcher_visible: true,
            live_listening: true,
            mic_streaming: true,
            has_held_inputs: true,
            ..Session::default()
        };
        let mut wire = Vec::new();
        let mut w = Wire {
            out: &mut wire,
            seq: 0,
        };
        session.observe(&mut backend, &mut w, &Value::Null).unwrap();
        session.handle_confirm_request(&mut backend, &mut w, &json!({
            "confirm_id":"cf","cmd_id":"cmd","check_id":"check","mode":"drive","frame_seq":1,"frame_gen":0
        })).unwrap();
        backend
            .queued_events
            .push_back(("launcher.event", json!({"action":"escape"})));
        session.poll_events(&mut backend, &mut w).unwrap();
        assert!(!session.launcher_visible && !session.is_turn_active());
        assert!(session.live_listening && session.mic_streaming);
        assert!(!backend.confirm_pending && !backend.driving);
        assert_eq!(backend.release_count, 1);
        let msgs = parse_wire_messages(&wire);
        assert!(msgs.iter().any(|m| m["type"] == "confirm.response"
            && m["data"]["approved"] == false
            && m["data"]["code"].is_null()));
        assert!(msgs
            .iter()
            .any(|m| m["type"] == "computer.input.nack" && m["data"]["reason"] == "user_stop"));
    }

    #[test]
    fn turn_cancel_ack_revokes_confirmation_lease_and_old_frame_before_more_input() {
        let mut backend = MockDesktopBackend::new_ready();
        let (result, messages) = run_messages(
            &mut backend,
            &[
                json!({"type":"session.created","data":{"mode":"drive","frame_rate":1}}),
                json!({"type":"session.lease","data":{"epoch":5,"owner":"skydive","lease_id":"l","expires_at_ms":now()+10000.0,"lock_display":true}}),
                json!({"type":"computer.commands","data":{"cmd_id":"hold","mode":"drive","lease_epoch":5,"frame_seq":1,"frame_gen":1,"cmds":[{"verb":"hold","args":["shift"]}]}}),
                json!({"type":"confirm.request","data":{"confirm_id":"cf","cmd_id":"open","check_id":"check","mode":"drive","frame_seq":1,"frame_gen":1,"command":{"verb":"open","args":["Calculator"]}}}),
                json!({"type":"turn.cancel","data":{"cancel_id":"cancel-1","turn_id":"turn-1"}}),
                json!({"type":"computer.commands","data":{"cmd_id":"stale","mode":"drive","frame_seq":1,"frame_gen":1,"cmds":[{"verb":"open","args":["Calculator"]}]}}),
                json!({"type":"session.lease","data":{"epoch":5,"owner":"skydive","lease_id":"l","expires_at_ms":now()+20000.0,"lock_display":true}}),
            ],
        );
        result.unwrap();
        assert_eq!(backend.executed_verbs, ["hold"]);
        assert!(!backend.driving && !backend.confirm_pending);
        assert!(backend.locked_display.is_none());
        assert!(backend.release_count >= 1);
        assert!(messages[0]["data"]["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("turn_cancel_ack")));
        let denied = messages
            .iter()
            .find(|m| m["type"] == "confirm.response")
            .unwrap();
        assert_eq!(denied["data"]["approved"], false);
        let ack = messages
            .iter()
            .find(|m| m["type"] == "turn.cancelled")
            .unwrap();
        assert_eq!(ack["data"], json!({"cancel_id":"cancel-1","ok":true}));
        assert!(denied["seq"].as_u64() < ack["seq"].as_u64());
        assert!(messages
            .iter()
            .any(|m| m["data"]["cmd_id"] == "stale" && m["data"]["ok"] == false));
    }

    #[test]
    fn static_screen_after_cancel_and_inspect_gets_fresh_window_and_ax() {
        let mut backend = MockDesktopBackend::new_ready();
        backend.static_screen = true;
        let (result, messages) = run_messages(
            &mut backend,
            &[
                json!({"type":"session.created","data":{"mode":"drive","frame_rate":1}}),
                json!({"type":"turn.cancel","data":{"cancel_id":"confirmed"}}),
                json!({"type":"computer.inspect.request","data":{"request_id":"after-cancel"}}),
                json!({"type":"computer.commands","data":{"cmd_id":"fresh","mode":"drive","lease_epoch":6,"frame_seq":3,"frame_gen":2,"cmds":[{"verb":"type","args":["new"]}]}}),
            ],
        );
        result.unwrap();
        let frames: Vec<_> = messages
            .iter()
            .filter(|m| m["type"] == "media.frame.meta")
            .map(|m| &m["data"])
            .collect();
        assert!(frames.len() >= 3);
        assert_eq!(frames[1]["frame_gen"], 2);
        assert_eq!(frames[2]["request_id"], "after-cancel");
        for pair in frames.windows(2) {
            assert!(
                pair[1]["capture_monotonic_ms"].as_f64().unwrap()
                    > pair[0]["capture_monotonic_ms"].as_f64().unwrap()
            );
            assert_eq!(pair[1]["capture_window_id"], 42);
            assert!(messages
                .iter()
                .any(|m| m["type"] == "ax.elements" && m["data"]["frame_seq"] == pair[1]["seq"]));
        }
        assert_eq!(backend.executed_verbs, ["type"]);
    }

    #[test]
    fn static_screen_after_privacy_waits_for_an_actual_new_sample() {
        let mut backend = MockDesktopBackend::new_ready();
        backend.static_screen = true;
        let mut session = Session {
            active: true,
            ..Default::default()
        };
        let mut out = Vec::new();
        let mut w = Wire {
            out: &mut out,
            seq: 0,
        };
        session.observe(&mut backend, &mut w, &Value::Null).unwrap();
        session.observe(&mut backend, &mut w, &Value::Null).unwrap();
        assert_eq!(session.seq, 1);
        session.retire_observations();
        session.privacy_suppressed = true;
        session.observe(&mut backend, &mut w, &Value::Null).unwrap();
        assert_eq!(session.seq, 2);
        assert!(!session.privacy_suppressed);
        assert_eq!(session.history.back().unwrap().frame.window_id, Some(42));
    }

    #[test]
    fn turn_cancel_ack_allows_new_lease_and_frame_without_replaying_old_input() {
        let mut backend = MockDesktopBackend::new_ready();
        let (result, messages) = run_messages(
            &mut backend,
            &[
                json!({"type":"session.created","data":{"mode":"drive","frame_rate":1}}),
                json!({"type":"session.lease","data":{"epoch":5}}),
                json!({"type":"turn.cancel","data":{"cancel_id":"confirmed"}}),
                json!({"type":"computer.commands","data":{"cmd_id":"old-lease","mode":"drive","lease_epoch":5,"frame_seq":2,"frame_gen":2,"cmds":[{"verb":"press","args":["right"]}]}}),
                json!({"type":"computer.commands","data":{"cmd_id":"old-frame","mode":"drive","lease_epoch":6,"frame_seq":1,"frame_gen":1,"cmds":[{"verb":"press","args":["right"]}]}}),
                json!({"type":"computer.commands","data":{"cmd_id":"fresh","mode":"drive","lease_epoch":6,"frame_seq":2,"frame_gen":2,"cmds":[{"verb":"type","args":["new"]}]}}),
            ],
        );
        result.unwrap();
        assert_eq!(backend.executed_verbs, ["type"]);
        for (id, code) in [
            ("old-lease", "stale_lease_epoch"),
            ("old-frame", "stale_display_frame"),
            ("fresh", "ok"),
        ] {
            assert!(messages
                .iter()
                .any(|m| m["data"]["cmd_id"] == id && m["data"]["code"] == code));
        }
    }

    #[test]
    fn turn_cancel_ack_revokes_the_last_input_even_if_lease_snapshot_lagged() {
        let mut backend = MockDesktopBackend::new_ready();
        let (result, messages) = run_messages(
            &mut backend,
            &[
                json!({"type":"session.created","data":{"mode":"drive","frame_rate":1}}),
                json!({"type":"session.lease","data":{"epoch":5,"owner":"skydive","lease_id":"l","expires_at_ms":now()+10000.0}}),
                json!({"type":"computer.commands","data":{"cmd_id":"first","mode":"drive","lease_epoch":6,"frame_seq":1,"frame_gen":1,"cmds":[{"verb":"hold","args":["shift"]}]}}),
                json!({"type":"turn.cancel","data":{"cancel_id":"cancel"}}),
                json!({"type":"computer.commands","data":{"cmd_id":"replay","mode":"drive","lease_epoch":6,"frame_seq":3,"frame_gen":2,"cmds":[{"verb":"press","args":["right"]}]}}),
            ],
        );
        result.unwrap();
        assert_eq!(backend.executed_verbs, ["hold"]);
        assert!(messages
            .iter()
            .any(|m| m["data"]["cmd_id"] == "replay" && m["data"]["code"] == "stale_lease_epoch"));
    }

    #[test]
    fn turn_cancel_verify_neutral_requires_fresh_desktop_check_only_when_requested() {
        for (verify, neutral, release_fails) in [
            (true, false, false),
            (true, true, false),
            (true, true, true),
            (false, false, false),
        ] {
            let mut backend = MockDesktopBackend::new_ready();
            backend.neutral = neutral;
            backend.release_fails = release_fails;
            let (result, messages) = run_messages(
                &mut backend,
                &[
                    json!({"type":"session.created","data":{"mode":"drive"}}),
                    json!({"type":"turn.cancel","data":{"reason":"reconnect","cancel_id":"recover","verify_neutral":verify}}),
                ],
            );
            let ack = &messages
                .iter()
                .find(|m| m["type"] == "turn.cancelled")
                .unwrap()["data"];
            assert_eq!(ack["cancel_id"], "recover");
            assert_eq!(ack["ok"], !release_fails && (!verify || neutral));
            if verify {
                assert_eq!(ack["neutral"], !release_fails && neutral);
            } else {
                assert!(ack.get("neutral").is_none());
            }
            assert_eq!(
                backend.neutral_checks,
                usize::from(verify && !release_fails)
            );
            assert_eq!(backend.release_count, 1);
            assert_eq!(result.is_err(), release_fails);
        }
    }

    #[test]
    fn turn_cancel_ack_reports_release_failure_and_never_acks_legacy_cancellation() {
        for (cancel, fail) in [
            (json!({}), false),
            (json!({"cancel_id":1}), false),
            (json!({"cancel_id":"c"}), true),
        ] {
            let mut backend = MockDesktopBackend::new_ready();
            backend.release_fails = fail;
            let (result, messages) = run_messages(
                &mut backend,
                &[
                    json!({"type":"session.created","data":{"mode":"drive"}}),
                    json!({"type":"confirm.request","data":{"confirm_id":"cf","cmd_id":"cmd","check_id":"check","mode":"drive","frame_seq":1,"frame_gen":1}}),
                    json!({"type":"turn.cancel","data":cancel}),
                ],
            );
            assert_eq!(
                result,
                if fail {
                    Err("release_unverified")
                } else {
                    Ok(())
                }
            );
            assert!(!backend.confirm_pending);
            assert_eq!(backend.release_count, 1);
            let acks: Vec<_> = messages
                .iter()
                .filter(|m| m["type"] == "turn.cancelled")
                .collect();
            if fail {
                assert_eq!(acks.len(), 1);
                assert_eq!(acks[0]["data"], json!({"cancel_id":"c","ok":false}));
            } else {
                assert!(acks.is_empty());
            }
        }
    }

    #[test]
    fn background_mode_rejects_single_and_batched_writes_but_allows_cleanup() {
        for (session_mode, command_mode) in [("drive", "background"), ("background", "drive")] {
            let mut backend = MockDesktopBackend::new_ready();
            let (result, messages) = run_messages(
                &mut backend,
                &[
                    json!({"type":"session.created","data":{"mode":session_mode}}),
                    json!({"type":"computer.commands","data":{"cmd_id":"single","mode":command_mode,"frame_seq":1,"frame_gen":1,"cmds":[{"verb":"type","args":["demo"]}]}}),
                    json!({"type":"computer.commands","data":{"cmd_id":"batch","mode":command_mode,"frame_seq":1,"frame_gen":1,"cmds":[{"verb":"press","args":["right"]},{"verb":"click"}]}}),
                    json!({"type":"computer.commands","data":{"cmd_id":"cleanup","mode":"background","cmds":[{"verb":"release","args":["all"]}]}}),
                ],
            );
            result.unwrap();
            assert!(backend.executed_verbs.is_empty());
            assert!(!backend.driving);
            for id in ["single", "batch"] {
                assert!(messages.iter().any(|m| m["data"]["cmd_id"] == id
                    && m["data"]["ok"] == false
                    && m["data"]["error"] == "background_unsupported"));
            }
            assert!(messages
                .iter()
                .any(|m| m["data"]["cmd_id"] == "cleanup" && m["data"]["ok"] == true));
        }
    }

    #[test]
    fn background_mode_switch_releases_drive_keys_and_cancels_confirmation() {
        let mut backend = MockDesktopBackend::new_ready();
        let (result, messages) = run_messages(
            &mut backend,
            &[
                json!({"type":"session.created","data":{"mode":"drive"}}),
                json!({"type":"computer.commands","data":{"cmd_id":"hold","mode":"drive","frame_seq":1,"frame_gen":1,"cmds":[{"verb":"hold","args":["shift"]}]}}),
                json!({"type":"confirm.request","data":{"confirm_id":"cf","cmd_id":"cmd","check_id":"check","mode":"drive","frame_seq":1,"frame_gen":1}}),
                json!({"type":"settings.response","data":{"mode":"background"}}),
            ],
        );
        result.unwrap();
        assert_eq!(backend.executed_verbs, ["hold"]);
        assert_eq!(backend.release_count, 1);
        assert!(!backend.driving && !backend.confirm_pending);
        assert!(messages
            .iter()
            .any(|m| m["type"] == "confirm.response" && m["data"]["approved"] == false));
    }

    #[test]
    fn open_target_cancelled_before_dispatch_never_reaches_backend() {
        let mut backend = MockDesktopBackend::new_ready();
        let mut session = Session {
            active: true,
            mode: "drive".to_owned(),
            ..Session::default()
        };
        let mut wire = Vec::new();
        session
            .observe(
                &mut backend,
                &mut Wire {
                    out: &mut wire,
                    seq: 0,
                },
                &Value::Null,
            )
            .unwrap();
        let stale = Cancel(Arc::new(AtomicU64::new(2)), 1);
        let command = json!({"cmd_id":"cancelled","mode":"drive","frame_seq":1,"frame_gen":0,"cmds":[{"verb":"open","args":["Calculator"]}]});
        assert_eq!(
            session.apply(&mut backend, &command, &stale),
            Err("user_stop")
        );
        assert!(backend.executed_verbs.is_empty());
    }

    #[test]
    fn open_target_app_evidence_cannot_authorize_a_url_receipt() {
        let mut backend = MockDesktopBackend::new_ready();
        backend.open_proof = Some(OpenEvidence {
            kind: OpenKind::App,
            pid: 41,
            window_id: 42,
        });
        let (result, messages) = run_messages(
            &mut backend,
            &[
                json!({"type":"session.created","data":{"mode":"drive"}}),
                json!({"type":"computer.commands","data":{"cmd_id":"open","mode":"drive","frame_seq":1,"frame_gen":1,"cmds":[{"verb":"open","args":["https://example.test"]}]}}),
            ],
        );
        result.unwrap();
        assert!(messages.iter().any(|m| m["data"]["cmd_id"] == "open"
            && m["data"]["code"] == "effect_unknown"
            && m["data"]["observed"].is_null()));
    }

    #[test]
    fn open_target_without_proof_cannot_succeed_or_be_batched_with_input() {
        let mut backend = MockDesktopBackend::new_ready();
        let (result, messages) = run_messages(
            &mut backend,
            &[
                json!({"type":"session.created","data":{"mode":"drive","frame_rate":1}}),
                json!({"type":"computer.commands","data":{"cmd_id":"mixed","mode":"drive","frame_seq":1,"frame_gen":1,"cmds":[{"verb":"open","args":["Calculator"]},{"verb":"type","args":["hello"]}]}}),
                json!({"type":"computer.commands","data":{"cmd_id":"no-evidence","mode":"drive","frame_seq":1,"frame_gen":1,"cmds":[{"verb":"open","args":["https://example.test/NoEvidence?private=1"]}]}}),
                json!({"type":"computer.commands","data":{"cmd_id":"stale","mode":"drive","frame_seq":1,"frame_gen":1,"cmds":[{"verb":"press","args":["right"]}]}}),
            ],
        );
        result.unwrap();
        assert!(messages.iter().any(|m| m["data"]["cmd_id"] == "no-evidence"
            && m["data"]["ok"] == false
            && m["data"]["code"] == "effect_unknown"));
        assert!(messages
            .iter()
            .any(|m| m["data"]["cmd_id"] == "mixed" && m["data"]["ok"] == false));
        assert!(messages
            .iter()
            .any(|m| m["data"]["cmd_id"] == "stale" && m["data"]["ok"] == false));
        assert_eq!(backend.executed_verbs, ["open"]);
        assert!(messages
            .iter()
            .all(|m| !m.to_string().contains("private=1")));
    }

    #[test]
    fn open_target_verified_receipt_only_contains_local_proof_for_its_command() {
        for (target, kind) in [
            ("Calculator", "app"),
            ("https://example.test/Path?private=2#part", "url"),
        ] {
            let mut backend = MockDesktopBackend::new_ready();
            backend.pid = 41;
            backend.open_proof = Some(OpenEvidence {
                kind: if kind == "app" {
                    OpenKind::App
                } else {
                    OpenKind::Url
                },
                pid: 41,
                window_id: 42,
            });
            let (result, messages) = run_messages(
                &mut backend,
                &[
                    json!({"type":"session.created","data":{"mode":"drive"}}),
                    json!({"type":"computer.commands","data":{"cmd_id":"open","mode":"drive","frame_seq":1,"frame_gen":1,"cmds":[{"verb":"open","args":[target]}]}}),
                    json!({"type":"computer.commands","data":{"cmd_id":"next","mode":"drive","frame_seq":1,"frame_gen":1,"cmds":[{"verb":"press","args":["right"]}]}}),
                ],
            );
            result.unwrap();
            assert!(messages[0]["data"]["capabilities"]
                .as_array()
                .unwrap()
                .contains(&json!("open_verified_v1")));
            let opened = messages
                .iter()
                .find(|m| m["data"]["cmd_id"] == "open")
                .unwrap();
            assert_eq!(opened["data"]["ok"], true);
            assert_eq!(opened["data"]["post_state"]["settled_frame_seq"], 2);
            assert_eq!(
                opened["data"]["observed"],
                json!({"open_verified":kind,"open_pid":"41","open_window_id":"42"})
            );
            assert!(messages
                .iter()
                .all(|m| !m.to_string().contains("private=2")));
            let next = messages
                .iter()
                .find(|m| m["data"]["cmd_id"] == "next")
                .unwrap();
            assert!(next["data"]["observed"].is_null());
        }
    }

    #[test]
    fn paint_delay_is_limited_to_completed_input() {
        for verb in [
            "click", "press", "double", "type", "hold", "release", "wait", "move", "inspect",
        ] {
            let data = json!({"mode":"drive","cmds":[{"verb":verb}]});
            assert_eq!(
                !paint_delay(&data).is_zero(),
                matches!(verb, "click" | "press" | "double" | "type")
            );
        }
        assert!(paint_delay(&json!({"mode":"dry-run","cmds":[{"verb":"press"}]})).is_zero());
    }

    #[test]
    fn interrupted_target_preserves_only_identity_and_retires_old_commands() {
        let mut session = Session {
            seq: 7,
            pinned: Some(6),
            ..Session::default()
        };
        for seq in 6..=7 {
            session.history.push_back(Snapshot {
                at: Instant::now(),
                seq,
                frame: Frame {
                    rgb: vec![1, 2, 3],
                    width: 1,
                    height: 1,
                    rect: [0, 0, 1, 1],
                    display_id: 1,
                    scale: 1.,
                    cursor: [0, 0],
                    pid: 42,
                    window_id: None,
                    app_id: "demo".into(),
                    focus: "original".into(),
                    elements: vec![json!({"name":"sample"})],
                    truncated: false,
                },
            });
        }
        let latest = session.history.back().unwrap();
        assert_eq!(ax_table(&latest.frame, latest.seq)["truncated"], false);
        session.retire_observations();
        assert!(session.history.is_empty());
        assert!(session.pinned.is_none());
        assert_eq!(session.retired_through, 7);
        let identity = session.interrupted.as_ref().unwrap();
        assert!(identity.elements.is_empty() && identity.rgb.is_empty());
        assert_eq!(ax_table(identity, 7)["truncated"], true);
        assert_eq!(identity.focus, "original");
        session.reset(&mut crate::Headless).unwrap();
        assert!(session.interrupted.is_none());
        assert_eq!(session.generation, 1);
    }

    #[test]
    fn session_created_auto_activates_cross_app_guide_confirm_and_privacy() {
        let mut backend = MockDesktopBackend::new_ready();
        let epoch = Arc::new(AtomicU64::new(1));
        let cancel = || Cancel(epoch.clone(), 1);
        let (tx, rx) = mpsc::channel();
        let mut wire_buf = Vec::new();

        // 1. session.created auto-activates and emits frame 1 with luma_grid_64x36_b64
        tx.send((
            Inbound::Json(json!({
                "type": "session.created",
                "data": { "session_id": "s-1", "mode": "drive", "frame_rate": 10 }
            })),
            cancel(),
            1.0,
        ))
        .unwrap();

        let mut s = Session {
            mode: "drive".to_owned(),
            window_only: false,
            ..Session::default()
        };
        {
            let mut w = Wire {
                out: &mut wire_buf,
                seq: 0,
            };
            // Simulate session.created + 1st observe + cross-app switch to notepad.exe
            s.ready = true;
            b_activate(&mut backend, &mut s, &cancel());
            s.observe(&mut backend, &mut w, &Value::Null).unwrap();
            assert_eq!(s.seq, 1);

            // Switch foreground app from chrome.exe (pid 100) to notepad.exe (pid 200) -> zero revoke!
            backend.app_id = "notepad.exe".to_owned();
            backend.pid = 200;
            s.observe(&mut backend, &mut w, &Value::Null).unwrap();
            assert_eq!(s.seq, 2);
            assert_eq!(s.generation, 0);

            // 2. Guide mode blocks physical input fail-closed
            s.mode = "guide".to_owned();
            let guide_err = s.apply(
                &mut backend,
                &json!({
                    "cmd_id": "c-guide",
                    "mode": "drive",
                    "frame_seq": 2,
                    "frame_gen": 0,
                    "batch_seq": 1,
                    "cmds": [{
                        "verb": "click",
                        "args": [100, 100],
                        "target": {"x": 100, "y": 100, "display": 1, "space": "points"}
                    }]
                }),
                &cancel(),
            );
            assert_eq!(guide_err, Err("guide_mode_readonly"));
            assert!(backend.executed_verbs.is_empty());

            // 3. Drive mode + confirm.request + Tab guardian.key -> one-shot approved execution
            s.mode = "drive".to_owned();
            let confirm_cmd = json!({
                "verb": "click",
                "args": [100, 92],
                "target": {"x": 100, "y": 92, "display": 1, "space": "points"}
            });
            s.handle_confirm_request(
                &mut backend,
                &mut w,
                &json!({
                    "confirm_id": "cf-1",
                    "cmd_id": "cmd-send-1",
                    "check_id": "chk-1",
                    "frame_seq": 2,
                    "frame_gen": 0,
                    "mode": "drive",
                    "countdown_s": 15,
                    "command": confirm_cmd,
                    "session_id": "s-1",
                    "turn_id": "t-1",
                    "action_id": "a-1"
                }),
            )
            .unwrap();
            assert!(backend.confirm_pending);

            backend
                .queued_events
                .push_back(("guardian.key", json!({"key": "tab"})));
            s.poll_events(&mut backend, &mut w).unwrap();
            assert!(!backend.confirm_pending);

            // Execute with valid check_id succeeds once
            s.apply(
                &mut backend,
                &json!({
                    "cmd_id": "cmd-send-1",
                    "check_id": "chk-1",
                    "mode": "drive",
                    "frame_seq": 2,
                    "frame_gen": 0,
                    "batch_seq": 2,
                    "cmds": [confirm_cmd]
                }),
                &cancel(),
            )
            .unwrap();
            assert_eq!(backend.executed_verbs, vec!["click"]);

            // Replay of the consumed one-shot check_id fails closed!
            let replay = s.apply(
                &mut backend,
                &json!({
                    "cmd_id": "cmd-send-1",
                    "check_id": "chk-1",
                    "mode": "drive",
                    "frame_seq": 2,
                    "frame_gen": 0,
                    "batch_seq": 3,
                    "cmds": [confirm_cmd]
                }),
                &cancel(),
            );
            assert_eq!(replay, Err("tcc_denied"));

            // 4. Privacy suppression pauses without revoking and resumes cleanly
            backend.suppress_capture = true;
            assert_eq!(
                s.observe(&mut backend, &mut w, &Value::Null),
                Err("privacy_suppressed")
            );
            s.privacy_suppressed = true;
            w.send(
                "privacy.suppressed",
                json!({"active": true, "reason": "privacy_suppressed"}),
            )
            .unwrap();
            backend.suppress_capture = false;
            s.observe(&mut backend, &mut w, &Value::Null).unwrap();
            assert!(!s.privacy_suppressed);
        }
        drop(rx);

        let msgs = parse_wire_messages(&wire_buf);
        assert!(msgs.iter().any(|m| {
            m["type"] == "media.frame.meta"
                && m["data"]["luma_grid_64x36_b64"]
                    .as_str()
                    .is_some_and(|g| g.len() == 3072)
        }));
        assert!(msgs.iter().any(|m| {
            m["type"] == "confirm.response"
                && m["data"]["confirm_id"] == "cf-1"
                && m["data"]["approved"] == true
                && m["data"]["source"] == "tab"
                && m["data"]["session_id"] == "s-1"
        }));
        assert!(msgs
            .iter()
            .any(|m| { m["type"] == "privacy.suppressed" && m["data"]["active"] == true }));
        assert!(msgs
            .iter()
            .any(|m| { m["type"] == "privacy.suppressed" && m["data"]["active"] == false }));
    }

    fn b_activate(b: &mut MockDesktopBackend, s: &mut Session, c: &Cancel) {
        b.begin_task();
        b.activate(true, c).unwrap();
        s.active = true;
    }

    struct MockAudioHudBackend {
        mic_state: &'static str,
        mic_chunks: VecDeque<Vec<u8>>,
        tts_received: Vec<Vec<u8>>,
        tts_cleared: usize,
        hud_events: Vec<String>,
        queued_events: VecDeque<(&'static str, Value)>,
    }

    impl Backend for MockAudioHudBackend {
        fn new() -> Result<Self> {
            Ok(Self {
                mic_state: "off",
                mic_chunks: VecDeque::from([vec![1u8, 2, 3, 4]]),
                tts_received: Vec::new(),
                tts_cleared: 0,
                hud_events: Vec::new(),
                queued_events: VecDeque::new(),
            })
        }
        fn session_type(&self) -> &'static str {
            "windows"
        }
        fn capabilities(&self) -> Vec<&'static str> {
            vec![
                "capture",
                "ax",
                "input",
                "takeover",
                "mic",
                "mic_control",
                "playback_state",
            ]
        }
        fn active(&mut self, _enabled: bool) -> Result<()> {
            Ok(())
        }
        fn poll(&mut self) -> Vec<(&'static str, Value)> {
            self.queued_events.drain(..).collect()
        }
        fn capture(&mut self) -> Result<Frame> {
            Err("privacy_suppressed")
        }
        fn execute(
            &mut self,
            _item: &Value,
            _expected: &Frame,
            _cancel: &Cancel,
        ) -> Result<Option<OpenEvidence>> {
            Ok(None)
        }
        fn release(&mut self) {}
        fn mic_control(&mut self, action: &str) -> Result<&'static str> {
            self.mic_state = match action {
                "start" | "unmute" => "listening",
                "mute" => "muted",
                _ => "off",
            };
            Ok(self.mic_state)
        }
        fn poll_mic(&mut self) -> Vec<Vec<u8>> {
            if self.mic_state == "listening" {
                self.mic_chunks.drain(..).collect()
            } else {
                Vec::new()
            }
        }
        fn push_tts_pcm(&mut self, pcm16_le_24k: &[u8]) {
            self.tts_received.push(pcm16_le_24k.to_vec());
        }
        fn clear_tts(&mut self) {
            self.tts_cleared += 1;
        }
        fn hud_event(&mut self, kind: &str, _data: &Value) {
            self.hud_events.push(kind.to_owned());
        }
    }

    #[test]
    fn wasapi_mic_tts_and_hud_events_flow_through_runtime() {
        let mut backend = MockAudioHudBackend::new().unwrap();
        let epoch = Arc::new(AtomicU64::new(1));
        let cancel = || Cancel(epoch.clone(), 1);
        let (tx, rx) = mpsc::channel();
        let mut wire_buf = Vec::new();

        for msg in [
            Inbound::Json(
                json!({"type": "session.created", "data": {"session_id": "s-audio", "mode": "drive", "frame_rate": 1}}),
            ),
            Inbound::Json(json!({"type": "mic.control", "data": {"action": "start"}})),
            Inbound::Binary {
                kind: 3,
                payload: vec![10, 20, 30, 40],
            },
            Inbound::Json(json!({"type": "audio.clear", "data": {"reason": "user_barge_in"}})),
            Inbound::Json(
                json!({"type": "ink.draw", "data": {"shape": "circle", "rect": [100, 100, 80, 80], "ttl_ms": 3000}}),
            ),
            Inbound::Json(
                json!({"type": "say", "data": {"text": "Drawing indicator", "speak": true}}),
            ),
            Inbound::Json(
                json!({"type": "mic.control", "data": {"action": "stop", "commit": true}}),
            ),
            Inbound::Json(json!({"type": "session.stop", "data": {"reason": "shutdown"}})),
        ] {
            tx.send((msg, cancel(), 1.0)).unwrap();
        }
        drop(tx);

        run(&mut backend, &"a".repeat(64), rx, &mut wire_buf).unwrap();

        assert_eq!(backend.tts_received, vec![vec![10u8, 20, 30, 40]]);
        assert_eq!(backend.tts_cleared, 1);
        assert_eq!(
            backend.hud_events,
            vec![
                "session.created",
                "mic.state",
                "ink.draw",
                "say",
                "mic.state"
            ]
        );

        let msgs = parse_wire_messages(&wire_buf);
        assert!(msgs
            .iter()
            .any(|m| m["type"] == "input.audio.start" && m["data"]["sample_rate"] == 24000));
        assert!(msgs
            .iter()
            .any(|m| m["type"] == "mic.state" && m["data"]["state"] == "listening"));
        assert!(msgs
            .iter()
            .any(|m| m["type"] == "input.audio.end" && m["data"]["commit"] == true));
    }

    #[test]
    fn native_capsule_bidirectional_events_sync_visibility_mic_and_text() {
        let mut backend = MockAudioHudBackend::new().unwrap();
        let mut s = Session {
            ready: true,
            active: true,
            generation: 1,
            mode: "drive".to_owned(),
            ..Session::default()
        };
        let mut out = Vec::new();
        {
            let mut w = Wire {
                out: &mut out,
                seq: 0,
            };
            // Route real backend events through `s.poll_events` (exercising production code).
            backend
                .queued_events
                .push_back(("launcher.event", json!({"action": "tap"})));
            backend
                .queued_events
                .push_back(("capsule.toggle_mic", json!({})));
            backend.queued_events.push_back((
                "input.text",
                json!({"text": "打开记事本", "source": "typed", "mode": "drive"}),
            ));
            s.poll_events(&mut backend, &mut w).unwrap();
            assert!(s.launcher_visible);
            assert!(s.mic_streaming);

            // Second toggle stops mic, capsule.hidden updates launcher_visible to false.
            backend
                .queued_events
                .push_back(("capsule.toggle_mic", json!({})));
            backend
                .queued_events
                .push_back(("capsule.hidden", json!({})));
            s.poll_events(&mut backend, &mut w).unwrap();
            assert!(!s.mic_streaming);
            assert!(!s.launcher_visible);
        }
        assert!(backend
            .hud_events
            .contains(&"capsule.visibility".to_owned()));
        assert!(backend.hud_events.contains(&"mic.state".to_owned()));
        let msgs = parse_wire_messages(&out);
        assert!(msgs
            .iter()
            .any(|m| m["type"] == "launcher.state" && m["data"]["visible"] == true));
        assert!(msgs
            .iter()
            .any(|m| m["type"] == "launcher.state" && m["data"]["visible"] == false));
        assert!(msgs
            .iter()
            .any(|m| m["type"] == "input.audio.start" && m["data"]["sample_rate"] == 24000));
        assert!(msgs
            .iter()
            .any(|m| m["type"] == "input.audio.end" && m["data"]["commit"] == true));
        assert!(msgs
            .iter()
            .any(|m| m["type"] == "mic.state" && m["data"]["state"] == "listening"));
        assert!(msgs
            .iter()
            .any(|m| m["type"] == "input.text" && m["data"]["text"] == "打开记事本"));
    }

    #[test]
    fn takeover_arms_only_during_drive_actuation_and_restores_pointer_on_clean_finish() {
        let mut backend = MockDesktopBackend::new_ready();
        let epoch = Arc::new(AtomicU64::new(1));
        let cancel = || Cancel(epoch.clone(), 1);
        let (tx, rx) = mpsc::channel();
        let mut wire_buf = Vec::new();

        for msg in [
            Inbound::Json(
                json!({"type": "session.created", "data": {"session_id": "s-drv", "mode": "drive", "frame_rate": 10}}),
            ),
            // Pre-actuation thinking must NOT arm mouse/key takeover yet
            Inbound::Json(
                json!({"type": "computer.label.updated", "data": {"state": "thinking", "label": "Thinking"}}),
            ),
            Inbound::Json(
                json!({"type": "computer.inspect.request", "data": {"request_id": "r1"}}),
            ),
            Inbound::Json(json!({"type": "session.stop", "data": {"reason": "shutdown"}})),
        ] {
            tx.send((msg, cancel(), 1.0)).unwrap();
        }
        drop(tx);
        run(&mut backend, &"a".repeat(64), rx, &mut wire_buf).unwrap();
        assert!(backend.active);
        assert!(!backend.driving);
        assert_eq!(backend.pointer_finishes, 0);

        // Now verify full Drive turn -> finish_driving_pointer on terminal "done" label,
        // Single Esc clears TTS without a nack. Double Esc emits a single stop signal.
        let mut backend2 = MockDesktopBackend::new_ready();
        let mut s = Session {
            ready: true,
            active: true,
            mode: "drive".to_owned(),
            ..Session::default()
        };
        let mut out2 = Vec::new();
        {
            let mut w = Wire {
                out: &mut out2,
                seq: 0,
            };
            s.observe(&mut backend2, &mut w, &Value::Null).unwrap();
            assert!(!backend2.driving);

            s.turn_active = true;
            s.apply(
                &mut backend2,
                &json!({
                    "cmd_id": "c-1",
                    "mode": "drive",
                    "frame_seq": 1,
                    "frame_gen": 0,
                    "batch_seq": 1,
                    "cmds": [{
                        "verb": "click",
                        "args": [100, 92],
                        "target": {"x": 100, "y": 92, "display": 1, "space": "points"}
                    }]
                }),
                &cancel(),
            )
            .unwrap();
            assert!(backend2.driving);

            // Simulate clean turn completion via terminal label ("done"):
            s.turn_active = false;
            backend2.finish_driving_pointer();
            backend2.set_driving(false).unwrap();
            s.driving = false;
            assert!(!backend2.driving);
            assert_eq!(backend2.pointer_finishes, 1);

            // Single Esc clears TTS and hides launcher without nack:
            s.launcher_visible = true;
            backend2
                .queued_events
                .push_back(("launcher.event", json!({"action": "escape"})));
            s.poll_events(&mut backend2, &mut w).unwrap();
            assert_eq!(backend2.tts_clears, 1);
            assert!(!s.launcher_visible);

            // Double Esc must not also send a second global stop via ui.action.
            backend2.queued_events.push_back((
                "computer.input.nack",
                json!({"reason": "escape_killswitch", "scope": "all", "held_released": []}),
            ));
            s.poll_events(&mut backend2, &mut w).unwrap();
            assert_eq!(backend2.tts_clears, 2);
        }
        let msgs2 = parse_wire_messages(&out2);
        assert!(msgs2
            .iter()
            .any(|m| m["type"] == "launcher.state" && m["data"]["visible"] == false));
        assert_eq!(
            msgs2
                .iter()
                .filter(|m| m["type"] == "computer.input.nack"
                    && m["data"]["reason"] == "escape_killswitch")
                .count(),
            1
        );
        assert!(!msgs2
            .iter()
            .any(|m| m["type"] == "ui.action" && m["data"]["action"] == "stop"));
    }

    #[test]
    fn multi_display_inventory_and_switch_display_peek_advance_frame_gen() {
        let mut backend = MockDesktopBackend::new_ready();
        let epoch = Arc::new(AtomicU64::new(1));
        let cancel = || Cancel(epoch.clone(), 1);
        let (tx, rx) = mpsc::channel();
        let mut wire_buf = Vec::new();

        for msg in [
            Inbound::Json(
                json!({"type": "session.created", "data": {"session_id": "s-disp", "mode": "drive", "frame_rate": 1}}),
            ),
            Inbound::Json(
                json!({"type": "computer.inspect.request", "data": {"request_id": "peek-2", "tier": "standard", "peek_display_id": 2}}),
            ),
            Inbound::Json(json!({"type": "session.stop", "data": {"reason": "shutdown"}})),
        ] {
            tx.send((msg, cancel(), 1.0)).unwrap();
        }
        drop(tx);
        run(&mut backend, &"a".repeat(64), rx, &mut wire_buf).unwrap();

        let msgs = parse_wire_messages(&wire_buf);
        let metas: Vec<&Value> = msgs
            .iter()
            .filter(|m| m["type"] == "media.frame.meta")
            .collect();
        assert!(!metas.is_empty());
        let peeked = metas
            .iter()
            .find(|m| m["data"]["request_id"] == "peek-2")
            .expect("peek-2 frame meta");
        assert_eq!(peeked["data"]["display_id"], 2);
        assert!(peeked["data"]["frame_gen"].as_u64().unwrap_or(0) >= 1);
        assert_eq!(peeked["data"]["displays"].as_array().unwrap().len(), 2);
        assert_eq!(peeked["data"]["other_display_windows"][0]["app"], "chrome");
    }

    #[test]
    fn double_escape_stops_wasapi_mic_even_when_muted_and_teardown_stops_active_mic() {
        struct MockEscMicBackend {
            mic_state: &'static str,
            start_calls: usize,
            stop_calls: usize,
            queued_events: VecDeque<(&'static str, Value)>,
        }

        impl Backend for MockEscMicBackend {
            fn new() -> Result<Self> {
                Ok(Self {
                    mic_state: "off",
                    start_calls: 0,
                    stop_calls: 0,
                    queued_events: VecDeque::new(),
                })
            }
            fn session_type(&self) -> &'static str {
                "windows"
            }
            fn capabilities(&self) -> Vec<&'static str> {
                vec!["capture", "ax", "input", "takeover", "mic", "mic_control"]
            }
            fn active(&mut self, _enabled: bool) -> Result<()> {
                Ok(())
            }
            fn poll(&mut self) -> Vec<(&'static str, Value)> {
                self.queued_events.drain(..).collect()
            }
            fn capture(&mut self) -> Result<Frame> {
                Err("privacy_suppressed")
            }
            fn execute(
                &mut self,
                _item: &Value,
                _expected: &Frame,
                _cancel: &Cancel,
            ) -> Result<Option<OpenEvidence>> {
                Ok(None)
            }
            fn release(&mut self) {}
            fn mic_control(&mut self, action: &str) -> Result<&'static str> {
                if action == "start" {
                    self.start_calls += 1;
                    if self.start_calls == 1 {
                        // Queue double-Esc right after first live mic start!
                        self.queued_events
                            .push_back(("input.escape", json!({"mono_ms": 500.0})));
                        self.queued_events
                            .push_back(("input.escape", json!({"mono_ms": 700.0})));
                    }
                }
                if action == "stop" {
                    self.stop_calls += 1;
                }
                self.mic_state = match action {
                    "start" | "unmute" => "listening",
                    "mute" => "muted",
                    _ => "off",
                };
                Ok(self.mic_state)
            }
        }

        // 1. Live listening via real mic.control("start") -> double-Esc stops WASAPI and emits input.audio.end + mic.state: off before escape_killswitch NACK.
        let mut backend = MockEscMicBackend::new().unwrap();
        let epoch = Arc::new(AtomicU64::new(1));
        let cancel = || Cancel(epoch.clone(), 1);
        let (tx, rx) = mpsc::channel();
        let mut wire_buf = Vec::new();

        tx.send((
            Inbound::Json(json!({"type": "session.created", "data": {"session_id": "s-esc-mic", "mode": "drive", "frame_rate": 1}})),
            cancel(),
            1.0,
        ))
        .unwrap();
        tx.send((
            Inbound::Json(json!({"type": "mic.control", "data": {"action": "start"}})),
            cancel(),
            2.0,
        ))
        .unwrap();
        // 2. Restart mic, mute it (`live_listening == false, mic_streaming == true`), then let session.stop tear down the active WASAPI stream.
        tx.send((
            Inbound::Json(json!({"type": "mic.control", "data": {"action": "start"}})),
            cancel(),
            3.0,
        ))
        .unwrap();
        tx.send((
            Inbound::Json(json!({"type": "mic.control", "data": {"action": "mute"}})),
            cancel(),
            4.0,
        ))
        .unwrap();
        // Start again and let session.stop tear down an active WASAPI stream.
        tx.send((
            Inbound::Json(json!({"type": "session.stop", "data": {"reason": "shutdown"}})),
            cancel(),
            5.0,
        ))
        .unwrap();
        drop(tx);

        run(&mut backend, &"b".repeat(64), rx, &mut wire_buf).unwrap();
        assert_eq!(backend.mic_state, "off");
        assert_eq!(backend.stop_calls, 2);

        let msgs = parse_wire_messages(&wire_buf);
        let end_idx = msgs
            .iter()
            .position(|m| m["type"] == "input.audio.end" && m["data"]["commit"] == false)
            .expect("expected input.audio.end with commit=false on double-Esc");
        let off_idx = msgs
            .iter()
            .enumerate()
            .find(|(idx, m)| {
                *idx > end_idx && m["type"] == "mic.state" && m["data"]["state"] == "off"
            })
            .map(|(idx, _)| idx)
            .expect("expected mic.state off after input.audio.end");
        let nack_idx = msgs
            .iter()
            .position(|m| {
                m["type"] == "computer.input.nack" && m["data"]["reason"] == "escape_killswitch"
            })
            .expect("expected escape_killswitch nack");
        assert!(end_idx < nack_idx && off_idx < nack_idx);

        // Explicitly verify muted (`live_listening == false, mic_streaming == true`) 2-tier double-Esc directly:
        let mut muted_wire = Vec::new();
        let mut muted_backend = MockEscMicBackend::new().unwrap();
        let mut s = Session {
            ready: true,
            active: true,
            mode: "drive".to_owned(),
            ..Session::default()
        };
        {
            let mut w = Wire {
                out: &mut muted_wire,
                seq: 0,
            };
            assert_eq!(muted_backend.mic_control("start").unwrap(), "listening");
            muted_backend.queued_events.clear();
            s.mic_streaming = true;
            s.live_listening = true;
            assert_eq!(muted_backend.mic_control("mute").unwrap(), "muted");
            s.live_listening = false;
            muted_backend
                .queued_events
                .push_back(("input.escape", json!({"mono_ms": 1000.0})));
            s.poll_events(&mut muted_backend, &mut w).unwrap();
            assert!(s.mic_streaming);
            assert_eq!(muted_backend.mic_state, "muted");

            muted_backend
                .queued_events
                .push_back(("input.escape", json!({"mono_ms": 1200.0})));
            s.poll_events(&mut muted_backend, &mut w).unwrap();
            assert!(!s.mic_streaming);
            assert_eq!(muted_backend.mic_state, "off");
        }
        let muted_msgs = parse_wire_messages(&muted_wire);
        assert!(muted_msgs
            .iter()
            .any(|m| m["type"] == "input.audio.end" && m["data"]["commit"] == false));
        assert!(muted_msgs
            .iter()
            .any(|m| m["type"] == "mic.state" && m["data"]["state"] == "off"));
        assert!(muted_msgs.iter().any(|m| {
            m["type"] == "computer.input.nack" && m["data"]["reason"] == "escape_killswitch"
        }));
    }

    #[test]
    fn takeover_reported_only_by_input_backend_also_revokes_before_receipt_once() {
        let mut backend = MockDesktopBackend::new_ready();
        backend.execute_error = Some("user_takeover");
        let (result, messages) = run_messages(
            &mut backend,
            &[
                json!({"type":"session.created","data":{"mode":"drive"}}),
                json!({"type":"computer.commands","data":{"cmd_id":"tap","mode":"drive","frame_seq":1,"frame_gen":1,"cmds":[{"verb":"press","args":["right"]}]}}),
                json!({"type":"computer.commands","data":{"cmd_id":"later","mode":"drive","frame_seq":1,"frame_gen":1,"cmds":[{"verb":"press","args":["left"]}]}}),
            ],
        );
        result.unwrap();
        let nacks = messages
            .iter()
            .enumerate()
            .filter(|(_, m)| {
                m["type"] == "computer.input.nack" && m["data"]["reason"] == "user_takeover"
            })
            .collect::<Vec<_>>();
        assert_eq!(nacks.len(), 1);
        assert!(
            nacks[0].0
                < messages
                    .iter()
                    .position(|m| m["data"]["cmd_id"] == "tap")
                    .unwrap()
        );
        assert_eq!(backend.executed_verbs, ["press"]);
    }

    #[test]
    fn physical_takeover_during_computer_commands_emits_nack_before_receipt_without_label_turn() {
        struct TakeoverDuringExecuteBackend {
            inner: MockDesktopBackend,
            inject_takeover_on_execute: bool,
        }

        impl Backend for TakeoverDuringExecuteBackend {
            fn new() -> Result<Self> {
                Ok(Self {
                    inner: MockDesktopBackend::new_ready(),
                    inject_takeover_on_execute: true,
                })
            }
            fn session_type(&self) -> &'static str {
                self.inner.session_type()
            }
            fn capabilities(&self) -> Vec<&'static str> {
                self.inner.capabilities()
            }
            fn active(&mut self, enabled: bool) -> Result<()> {
                self.inner.active(enabled)
            }
            fn poll(&mut self) -> Vec<(&'static str, Value)> {
                self.inner.poll()
            }
            fn capture(&mut self) -> Result<Frame> {
                self.inner.capture()
            }
            fn execute(
                &mut self,
                item: &Value,
                expected: &Frame,
                cancel: &Cancel,
            ) -> Result<Option<OpenEvidence>> {
                let res = self.inner.execute(item, expected, cancel);
                if self.inject_takeover_on_execute {
                    self.inner
                        .queued_events
                        .push_back(("input.takeover", json!({"scope": "pointer"})));
                    // The OS accepted the command but the user took over
                    // before we could report success to the host.
                    if item["verb"] != "hold" {
                        return Err("user_takeover");
                    }
                }
                res
            }
            fn release(&mut self) {}
        }

        for hold in [false, true] {
            let mut backend = TakeoverDuringExecuteBackend::new().unwrap();
            let epoch = Arc::new(AtomicU64::new(1));
            let cancel = || Cancel(epoch.clone(), 1);
            let (tx, rx) = mpsc::channel();
            let mut wire_buf = Vec::new();

            tx.send((
                Inbound::Json(json!({
                    "type": "session.created",
                    "data": {"session_id": "s-takeover-cmd", "mode": "drive", "frame_rate": 10}
                })),
                cancel(),
                1.0,
            ))
            .unwrap();
            // Deliberately do NOT send `computer.label.updated` (`label_turn_active == false`)!
            tx.send((
                Inbound::Json(json!({
                    "type": "computer.commands",
                    "data": {
                        "cmd_id": "cmd-takeover-1",
                        "mode": "drive",
                        "frame_seq": 1,
                        "frame_gen": 1,
                        "batch_seq": 1,
                        "cmds": [if hold { json!({"verb":"hold","args":["shift"]}) } else { json!({
                            "verb": "click",
                            "args": [100, 92],
                            "target": {"x": 100, "y": 92, "display": 1, "space": "points"}
                        }) }]
                    }
                })),
                cancel(),
                2.0,
            ))
            .unwrap();
            tx.send((
                Inbound::Json(json!({"type": "session.stop", "data": {"reason": "shutdown"}})),
                cancel(),
                3.0,
            ))
            .unwrap();
            drop(tx);

            run(&mut backend, &"c".repeat(64), rx, &mut wire_buf).unwrap();

            let msgs = parse_wire_messages(&wire_buf);
            let nack_pos = msgs
            .iter()
            .position(|m| {
                m["type"] == "computer.input.nack"
                    && m["data"]["reason"] == "user_takeover"
                    && m["data"]["scope"] == "pointer"
            })
            .expect("expected user_takeover computer.input.nack even when label_turn_active == false");
            let receipt_pos = msgs
                .iter()
                .position(|m| {
                    m["type"] == "computer.command.results"
                        && m["data"]["cmd_id"] == "cmd-takeover-1"
                })
                .expect("expected computer.command.results receipt");
            assert_eq!(
                msgs.iter()
                    .filter(|m| m["type"] == "computer.input.nack"
                        && m["data"]["reason"] == "user_takeover")
                    .count(),
                1
            );
            assert!(
            nack_pos < receipt_pos,
            "user_takeover NACK ({nack_pos}) must be emitted BEFORE computer.command.results ({receipt_pos})"
        );
            assert_eq!(msgs[receipt_pos]["data"]["ok"], false);
            if hold {
                assert_eq!(msgs[receipt_pos]["data"]["code"], "effect_unknown");
            }
        }
    }

    #[test]
    fn two_tier_escape_active_only_takeover_audio_route_gen_and_exclusion_epoch() {
        let mut backend = MockDesktopBackend::new_ready();
        let epoch = Arc::new(AtomicU64::new(1));
        let cancel = || Cancel(epoch.clone(), 1);
        let mut wire_buf = Vec::new();
        let mut s = Session {
            mode: "drive".to_owned(),
            window_only: false,
            exclusion_epoch: Some(0),
            ..Session::default()
        };

        {
            let mut w = Wire {
                out: &mut wire_buf,
                seq: 0,
            };
            b_activate(&mut backend, &mut s, &cancel());
            s.observe(&mut backend, &mut w, &Value::Null).unwrap();

            // 1. Completely idle: single Esc, double Esc (<450ms), and physical mouse takeover are 100% no-ops!
            backend
                .queued_events
                .push_back(("input.escape", json!({"mono_ms": 100.0})));
            backend
                .queued_events
                .push_back(("input.escape", json!({"mono_ms": 220.0})));
            backend
                .queued_events
                .push_back(("input.takeover", json!({"scope": "pointer"})));
            s.poll_events(&mut backend, &mut w).unwrap();

            // 2. Guardian confirmation Esc cancels confirm WITHOUT emitting escape_killswitch
            let confirm_cmd = json!({
                "verb": "click",
                "args": [100, 92],
                "target": {"x": 100, "y": 92, "display": 1, "space": "points"}
            });
            s.handle_confirm_request(
                &mut backend,
                &mut w,
                &json!({
                    "confirm_id": "cf-esc",
                    "cmd_id": "cmd-esc",
                    "check_id": "chk-esc",
                    "frame_seq": 1,
                    "frame_gen": 0,
                    "mode": "drive",
                    "countdown_s": 15,
                    "command": confirm_cmd
                }),
            )
            .unwrap();
            backend
                .queued_events
                .push_back(("guardian.key", json!({"key": "escape"})));
            s.poll_events(&mut backend, &mut w).unwrap();

            // 3. Hands-free live_listening idle: single Esc is no-op; double Esc within 450ms emits escape_killswitch
            s.live_listening = true;
            backend
                .queued_events
                .push_back(("input.escape", json!({"mono_ms": 1000.0})));
            s.poll_events(&mut backend, &mut w).unwrap();
            assert!(s.live_listening);

            backend
                .queued_events
                .push_back(("input.escape", json!({"mono_ms": 1300.0})));
            s.poll_events(&mut backend, &mut w).unwrap();
            assert!(!s.live_listening);

            // 4. Active turn + live_listening: single Esc emits user_stop while preserving live_listening!
            s.observe(&mut backend, &mut w, &Value::Null).unwrap();
            s.live_listening = true;
            s.label_turn_active = true;
            backend
                .queued_events
                .push_back(("input.escape", json!({"mono_ms": 2000.0})));
            s.poll_events(&mut backend, &mut w).unwrap();
            assert!(!s.label_turn_active);
            assert!(s.live_listening);

            // 5. Active drive turn: physical mouse takeover emits user_takeover
            s.observe(&mut backend, &mut w, &Value::Null).unwrap();
            s.label_turn_active = true;
            backend
                .queued_events
                .push_back(("input.takeover", json!({"scope": "pointer"})));
            s.poll_events(&mut backend, &mut w).unwrap();
            assert!(!s.label_turn_active);

            // 6. Audio playback_gen, speaking, and aec_full_duplex preserved across audio.route change
            backend.queued_events.push_back((
                "audio.playback.state",
                json!({
                    "speaking": true,
                    "played_ms": 0,
                    "playback_gen": 3,
                    "route": "speaker",
                    "aec_full_duplex": true
                }),
            ));
            backend.queued_events.push_back((
                "audio.route",
                json!({"route": "headphones", "aec_full_duplex": false}),
            ));
            s.poll_events(&mut backend, &mut w).unwrap();
            assert_eq!(s.playback_gen, 3);
            assert!(s.tts_speaking);

            // 7. exclusion_epoch reflected in media.frame.meta
            s.exclusion_epoch = Some(4);
            s.observe(&mut backend, &mut w, &Value::Null).unwrap();

            // 8. Display switch during pending confirmation sends confirm.response(stale_context)
            let cf_cmd = json!({"verb": "click", "args": [100, 92], "target": {"x": 100, "y": 92, "display": 1, "space": "points"}});
            s.handle_confirm_request(
                &mut backend,
                &mut w,
                &json!({
                    "confirm_id": "cf-disp",
                    "cmd_id": "cmd-disp",
                    "check_id": "chk-disp",
                    "frame_seq": s.seq,
                    "frame_gen": s.generation,
                    "mode": "drive",
                    "countdown_s": 30,
                    "command": cf_cmd
                }),
            )
            .unwrap();
            assert!(backend.confirm_pending);
            backend.set_peek_display(Some(2));
            s.observe(&mut backend, &mut w, &Value::Null).unwrap();
            assert!(!backend.confirm_pending);
        }

        let msgs = parse_wire_messages(&wire_buf);
        let nacks: Vec<&Value> = msgs
            .iter()
            .filter(|m| m["type"] == "computer.input.nack")
            .collect();
        // Exactly 3 nacks: double-Esc killswitch (#3), single-Esc user_stop (#4), active drive takeover (#5)
        assert_eq!(nacks.len(), 3);
        assert_eq!(nacks[0]["data"]["reason"], "escape_killswitch");
        assert_eq!(nacks[1]["data"]["reason"], "user_stop");
        assert_eq!(nacks[2]["data"]["reason"], "user_takeover");
        assert_eq!(nacks[2]["data"]["scope"], "pointer");

        assert!(msgs.iter().any(|m| {
            m["type"] == "confirm.response"
                && m["data"]["confirm_id"] == "cf-esc"
                && m["data"]["approved"] == false
        }));
        assert!(msgs.iter().any(|m| {
            m["type"] == "confirm.response"
                && m["data"]["confirm_id"] == "cf-disp"
                && m["data"]["approved"] == false
                && m["data"]["code"] == "stale_context"
        }));
        assert!(msgs.iter().any(|m| {
            m["type"] == "audio.playback_state"
                && m["data"]["playing"] == true
                && m["data"]["route"] == "headphones"
                && m["data"]["playback_gen"] == 3
                && m["data"]["aec_full_duplex"] == false
        }));
        let frame_metas: Vec<&Value> = msgs
            .iter()
            .filter(|m| m["type"] == "media.frame.meta")
            .collect();
        assert_eq!(frame_metas.first().unwrap()["data"]["exclusion_epoch"], 0);
        assert_eq!(frame_metas.last().unwrap()["data"]["exclusion_epoch"], 4);
    }

    #[test]
    fn compute_capture_monotonic_ms_preserves_stale_cached_timestamp() {
        let fallback = monotonic_ms();
        let captured = Instant::now();
        assert_eq!(
            compute_capture_monotonic_ms(fallback, None),
            (fallback, true)
        );
        let fresh = compute_capture_monotonic_ms(fallback, Some((true, captured)));
        assert!(fresh.1 && fresh.0 >= fallback);
        let cached = compute_capture_monotonic_ms(monotonic_ms(), Some((false, captured)));
        assert_eq!(cached, (fresh.0, false));
        assert!(monotonic_ms() >= fresh.0);
    }

    #[cfg(windows)]
    #[test]
    fn helper_observe_propagates_stamped_timestamp_and_stages_vision_shm_only_when_fresh() {
        let mut backend = MockDesktopBackend::new_ready();
        backend.active(true).unwrap();

        let mut s = Session {
            active: true,
            mode: "drive".to_owned(),
            ..Default::default()
        };
        s.vision_shm.enabled = true;

        let mut wire_buf: Vec<u8> = Vec::new();
        {
            let mut w = Wire {
                out: &mut wire_buf,
                seq: 0,
            };

            // Anchor process monotonic ORIGIN before capturing timestamps (as in real runtime).
            let _ = monotonic_ms();
            let stale_inst = Instant::now();
            std::thread::sleep(Duration::from_millis(80));
            let fresh_inst = Instant::now();

            // 1. Fresh capture: emits vision_shm metadata with Local\sv_in_... name
            TEST_CAPTURE_STAMP_OVERRIDE.with(|c| c.set(Some((true, fresh_inst))));
            s.observe(&mut backend, &mut w, &Value::Null).unwrap();

            // 2. Stale cached fallback (is_fresh=false, captured 80ms earlier): preserves older timestamp and omits vision_shm
            TEST_CAPTURE_STAMP_OVERRIDE.with(|c| c.set(Some((false, stale_inst))));
            s.observe(&mut backend, &mut w, &json!({"request_id":"inspect"}))
                .unwrap();
        }

        let msgs = parse_wire_messages(&wire_buf);
        let metas: Vec<&Value> = msgs
            .iter()
            .filter(|m| m["type"] == "media.frame.meta")
            .collect();
        assert_eq!(metas.len(), 2);

        let m_fresh = &metas[0]["data"];
        let shm = &m_fresh["vision_shm"];
        let shm_name = shm["name"]
            .as_str()
            .expect("fresh frame must attach vision_shm.name");
        assert!(skydive_win::capture::is_valid_win_shm_name(shm_name));
        assert!(shm_name.starts_with("Local\\sv_in_"));
        assert_eq!(shm["fmt"], "jpeg");
        assert!(shm["len"].as_u64().unwrap_or(0) > 0);
        assert_eq!(shm["width"], m_fresh["width"]);
        assert_eq!(shm["height"], m_fresh["height"]);

        let m_stale = &metas[1]["data"];
        assert!(
            m_stale.get("vision_shm").is_none(),
            "stale cached frame must not re-stage vision_shm"
        );
        let fresh_ts = m_fresh["capture_monotonic_ms"].as_f64().unwrap();
        let stale_ts = m_stale["capture_monotonic_ms"].as_f64().unwrap();
        assert!(
            stale_ts < fresh_ts - 50.0,
            "stale frame timestamp ({stale_ts}) must reflect original older capture vs fresh ({fresh_ts})"
        );
    }

    #[test]
    fn session_lease_lock_display_enforces_epoch_owner_unlock_and_expiry() {
        let mut backend = MockDesktopBackend::new_ready();
        let mut s = Session {
            active: true,
            mode: "drive".to_owned(),
            ..Default::default()
        };
        let now_ms = 10_000.0;

        // 1. Grant skydive lease with lock_display: true, locked_display_id: 2 -> locks display 2.
        assert!(s.accept_lease(
            &mut backend,
            &json!({
                "owner": "skydive",
                "lease_id": "lease-1",
                "epoch": 2,
                "expires_at_ms": now_ms + 5_000.0,
                "lock_display": true,
                "locked_display_id": 2
            }),
            now_ms,
        ));
        assert_eq!(backend.locked_display, Some(2));
        assert_eq!(s.locked_display_id, Some(2));

        // 2. Stale epoch rejected without altering lock.
        assert!(!s.accept_lease(
            &mut backend,
            &json!({
                "owner": "skydive",
                "lease_id": "lease-old",
                "epoch": 1,
                "expires_at_ms": now_ms + 9_000.0,
                "lock_display": false
            }),
            now_ms,
        ));
        assert_eq!(backend.locked_display, Some(2));

        // 3. Same epoch unlock with non-decreasing expiry succeeds.
        assert!(s.accept_lease(
            &mut backend,
            &json!({
                "owner": "skydive",
                "lease_id": "lease-1",
                "epoch": 2,
                "expires_at_ms": now_ms + 5_000.0,
                "lock_display": false
            }),
            now_ms,
        ));
        assert_eq!(backend.locked_display, None);

        // 4. Re-lock at epoch 3, then non-skydive owner preempts and unlocks.
        assert!(s.accept_lease(
            &mut backend,
            &json!({
                "owner": "skydive",
                "lease_id": "lease-2",
                "epoch": 3,
                "expires_at_ms": now_ms + 5_000.0,
                "lock_display": true,
                "locked_display_id": 2
            }),
            now_ms,
        ));
        assert_eq!(backend.locked_display, Some(2));
        assert!(s.accept_lease(
            &mut backend,
            &json!({
                "owner": "user",
                "lease_id": "lease-user",
                "epoch": 4,
                "expires_at_ms": now_ms + 5_000.0
            }),
            now_ms,
        ));
        assert_eq!(backend.locked_display, None);

        // 5. Expiry unlocks automatically.
        assert!(s.accept_lease(
            &mut backend,
            &json!({
                "owner": "skydive",
                "lease_id": "lease-3",
                "epoch": 5,
                "expires_at_ms": now_ms + 1_000.0,
                "lock_display": true,
                "locked_display_id": 2
            }),
            now_ms,
        ));
        assert_eq!(backend.locked_display, Some(2));
        s.check_lease_expiry(&mut backend, now_ms + 999.0);
        assert_eq!(backend.locked_display, Some(2));
        s.check_lease_expiry(&mut backend, now_ms + 1_001.0);
        assert_eq!(backend.locked_display, None);
    }

    #[test]
    fn lock_display_survives_display_switch_reset_and_epoch_only_lease() {
        let mut backend = MockDesktopBackend::new_ready();
        backend.active(true).unwrap();
        let mut s = Session {
            active: true,
            mode: "drive".to_owned(),
            ..Default::default()
        };
        let mut wire_buf: Vec<u8> = Vec::new();
        let mut w = Wire {
            out: &mut wire_buf,
            seq: 0,
        };
        // 1. Capture Display 1 first so history has Display 1.
        s.observe(&mut backend, &mut w, &Value::Null).unwrap();
        assert_eq!(s.history.back().unwrap().frame.display_id, 1);

        // 2. Epoch-only lease at epoch 2 must not poison full grant at epoch 2.
        assert!(s.accept_lease(&mut backend, &json!({"epoch": 2}), 10_000.0));
        assert!(s.accept_lease(
            &mut backend,
            &json!({
                "owner": "skydive",
                "lease_id": "lease-full",
                "epoch": 2,
                "expires_at_ms": 20_000.0,
                "lock_display": true,
                "locked_display_id": 2
            }),
            10_000.0,
        ));
        assert_eq!(backend.locked_display, Some(2));

        // 3. Switching to Display 2 triggers Session::reset() inside observe(),
        //    which must preserve the active lease's locked_display_id.
        s.observe(&mut backend, &mut w, &Value::Null).unwrap();
        assert_eq!(backend.locked_display, Some(2));
        assert_eq!(s.locked_display_id, Some(2));

        // 4. window_only rejects peek_static fail-closed.
        s.window_only = true;
        assert_eq!(
            s.observe_static_peek(
                &mut backend,
                &mut w,
                &json!({"request_id": "r-win", "peek_display_id": 2, "peek_static": true})
            ),
            Err("window_only")
        );
    }

    #[test]
    fn inspected_region_reports_full_source_dimensions_separately_from_encoded_size() {
        let mut backend = MockDesktopBackend::new_ready();
        backend.active(true).unwrap();
        let mut session = Session {
            active: true,
            mode: "drive".to_owned(),
            ..Default::default()
        };
        let mut wire_buf = Vec::new();
        let mut wire = Wire {
            out: &mut wire_buf,
            seq: 0,
        };
        // The mock captures 64x36 source pixels over a 1280x720 desktop.
        session
            .observe(
                &mut backend,
                &mut wire,
                &json!({"tier": "inspect", "rect": [0, 0, 640, 360]}),
            )
            .unwrap();
        let messages = parse_wire_messages(&wire_buf);
        let meta = messages
            .iter()
            .find(|m| m["type"] == "media.frame.meta")
            .unwrap();
        assert_eq!(meta["data"]["width"], 32);
        assert_eq!(meta["data"]["height"], 18);
        assert_eq!(meta["data"]["source_width"], 64);
        assert_eq!(meta["data"]["source_height"], 36);
    }

    #[test]
    fn peek_static_is_non_destructive_and_omits_ax_history_and_vision_shm() {
        let mut backend = MockDesktopBackend::new_ready();
        backend.active(true).unwrap();
        backend.set_peek_display(None);

        let mut s = Session {
            active: true,
            generation: 7,
            mode: "drive".to_owned(),
            ..Default::default()
        };
        #[cfg(windows)]
        {
            s.vision_shm.enabled = true;
        }

        let mut wire_buf: Vec<u8> = Vec::new();
        {
            let mut w = Wire {
                out: &mut wire_buf,
                seq: 0,
            };
            s.observe(&mut backend, &mut w, &Value::Null).unwrap();
            let history_len_before = s.history.len();
            let gen_before = s.generation;
            s.observe_static_peek(
                &mut backend,
                &mut w,
                &json!({
                    "request_id": "peek-req-1",
                    "peek_display_id": 2,
                    "peek_static": true,
                    "tier": "standard"
                }),
            )
            .unwrap();
            assert_eq!(s.history.len(), history_len_before);
            assert_eq!(s.generation, gen_before);
            assert_eq!(backend.peek_display, None);
            assert_eq!(backend.static_peek_count, 1);
            // Invalid peek_static requests fail closed.
            assert!(s
                .observe_static_peek(
                    &mut backend,
                    &mut w,
                    &json!({"request_id": "", "peek_display_id": 2, "peek_static": true})
                )
                .is_err());
            assert!(s
                .observe_static_peek(
                    &mut backend,
                    &mut w,
                    &json!({"request_id": "bad", "peek_display_id": 2, "peek_static": true, "read_labels": true})
                )
                .is_err());
        }

        let msgs = parse_wire_messages(&wire_buf);
        let static_metas: Vec<&Value> = msgs
            .iter()
            .filter(|m| m["type"] == "media.frame.meta" && m["data"]["peek_static"] == true)
            .collect();
        assert_eq!(static_metas.len(), 1);
        assert_eq!(static_metas[0]["data"]["display_id"], 2);
        assert_eq!(static_metas[0]["data"]["request_id"], "peek-req-1");
        assert_eq!(static_metas[0]["data"]["frame_gen"], 7);
        for meta in msgs.iter().filter(|m| m["type"] == "media.frame.meta") {
            assert_eq!(meta["data"]["source_width"], 64);
            assert_eq!(meta["data"]["source_height"], 36);
        }
        assert!(
            static_metas[0]["data"].get("vision_shm").is_none(),
            "static peek must never stage live vision_shm slots"
        );
        let ax_count = msgs.iter().filter(|m| m["type"] == "ax.elements").count();
        assert_eq!(
            ax_count, 1,
            "only initial live observe should emit ax.elements"
        );
    }

    #[test]
    fn lock_display_switches_with_live_peek_and_latches_cold_start_display() {
        let mut backend = MockDesktopBackend::new_ready();
        backend.active(true).unwrap();
        let mut s = Session {
            active: true,
            mode: "drive".to_owned(),
            ..Default::default()
        };
        let mut wire_buf: Vec<u8> = Vec::new();
        let mut w = Wire {
            out: &mut wire_buf,
            seq: 0,
        };
        // 1. Cold-start lock_display: true without locked_display_id arms display_locked.
        assert!(s.accept_lease(
            &mut backend,
            &json!({
                "owner": "skydive",
                "lease_id": "lease-cold",
                "epoch": 2,
                "expires_at_ms": 20_000.0,
                "lock_display": true
            }),
            10_000.0,
        ));
        assert!(s.display_locked);
        assert_eq!(s.locked_display_id, None);
        assert_eq!(backend.locked_display, None);

        // 2. First observe captures Display 1 -> latches lock onto Display 1.
        s.observe(&mut backend, &mut w, &Value::Null).unwrap();
        assert_eq!(s.locked_display_id, Some(1));
        assert_eq!(backend.locked_display, Some(1));

        // 3. Live peek_display_id switch to Display 2 updates lock atomically
        //    so reset() on the first Display 2 frame never snaps back to Display 1.
        s.apply_live_peek_display(&mut backend, 2);
        assert_eq!(backend.peek_display, Some(2));
        assert_eq!(s.locked_display_id, Some(2));
        assert_eq!(backend.locked_display, Some(2));
        s.observe(&mut backend, &mut w, &Value::Null).unwrap();
        assert_eq!(backend.peek_display, None);
        assert_eq!(s.locked_display_id, Some(2));
        assert_eq!(backend.locked_display, Some(2));

        // 4. Expiry clears display_locked so a later live peek does not re-lock.
        s.check_lease_expiry(&mut backend, 20_001.0);
        assert!(!s.display_locked);
        assert_eq!(s.locked_display_id, None);
        assert_eq!(backend.locked_display, None);
        s.apply_live_peek_display(&mut backend, 1);
        assert_eq!(backend.peek_display, Some(1));
        assert_eq!(s.locked_display_id, None);
        assert_eq!(backend.locked_display, None);
    }
}
