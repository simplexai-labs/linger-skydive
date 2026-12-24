use serde_json::{json, Value};
use skydive_proto::{Backend, Cancel, Frame, Result};
use std::{
    collections::VecDeque,
    io::Write,
    sync::mpsc::{Receiver, RecvTimeoutError},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

// Captures and command receipts must share a clock. Wall time is only
// for wire timestamps and can jump during a session.
pub fn monotonic_ms() -> f64 {
    static ORIGIN: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    ORIGIN.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.0
}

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
        let msg = json!({"id":format!("h-{}",self.seq),"seq":self.seq,"ts":now(),"type":kind,"data":data});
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
                "microphone":"not_determined","relaunch_required":false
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
#[derive(Default)]
struct Session {
    ready: bool,
    active: bool,
    held: bool,
    reviewing: bool,
    seq: u32,
    generation: u64,
    epoch: u64,
    bound_epoch: Option<u64>,
    window_only: bool,
    history: VecDeque<Snapshot>,
    interrupted: Option<Frame>,
    retired_through: u32,
    pinned: Option<u32>,
    protected: Vec<String>,
    batch: u64,
    hold_epoch: u64,
}
impl Session {
    fn reset(&mut self, b: &mut impl Backend) -> Result<()> {
        b.release_checked()?;
        self.history.clear();
        self.interrupted = None;
        self.retired_through = 0;
        self.generation += 1;
        self.pinned = None;
        self.held = false;
        self.reviewing = false;
        Ok(())
    }
    fn poll_events(&mut self, b: &mut impl Backend, w: &mut Wire<impl Write>) -> Result<()> {
        for (kind, data) in b.poll() {
            if matches!(kind, "session.revoked" | "computer.input.nack")
                || (kind == "launcher.event" && data["action"] == "stop")
            {
                self.reset(b)?;
                self.active = false;
                let _ = b.active(false);
            }
            w.send(kind, data)?;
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
        let capture_started = monotonic_ms();
        let f = b.capture()?;
        self.safe(&f)?;
        if let Some(previous) = self.interrupted.take() {
            // Window bounds and focused controls can change on maximize.
            // The backend holds the native window binding for the full task.
            // The retired sequence fence still rejects every old command.
            if !previous.same_display(&f) || previous.pid != f.pid || previous.app_id != f.app_id {
                self.generation += 1;
            }
        }
        if self
            .history
            .back()
            .is_some_and(|prev| !prev.frame.matches(&f))
        {
            if self
                .history
                .back()
                .is_some_and(|prev| !prev.frame.same_display(&f))
            {
                self.reset(b)?;
            } else {
                b.release_checked()?;
                self.history.clear();
                self.pinned = None;
            }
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
        let mut meta = json!({
            "epoch":self.epoch,"seq":seq,"frame_gen":self.generation,"display_id":f.display_id,
            "active_display_rect":f.rect,"displays":[{"display_id":f.display_id,"rect":f.rect,"scale":f.scale,"is_active":true}],
            "width":image.width,"height":image.height,"scale":f.scale,"cursor":{"x":f.cursor[0],"y":f.cursor[1]},
            "capture_pid":f.pid,"frontmost_bundle_id":f.app_id,"capture_bundle_id":f.app_id,
            "secure_input":false,"capture_ntp_ms":ts,"capture_monotonic_ms":capture_started,"tile_count":image.tiles,
            "tile_budget_tier":if inspect{"inspect"}else{"standard"}
        });
        if let Some(bounds) = b.target_rect() {
            meta["target_rect"] = json!(bounds)
        }
        if let Some(rect) = roi {
            meta["roi_rect"] = json!(rect)
        }
        if request["request_id"].is_string() {
            meta["request_id"] = request["request_id"].clone()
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
            while self.history.len() >= 3 {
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
        Ok(())
    }
    fn apply(&mut self, b: &mut impl Backend, d: &Value, c: &Cancel) -> Result<()> {
        let cmds = d["cmds"].as_array().ok_or("invalid_commands")?;
        if cmds.len() == 1 && cmds[0]["verb"] == "release" && cmds[0]["args"][0] == "all" {
            return b.release_checked();
        }
        c.check()?;
        if self.active
            && !self.reviewing
            && (d["mode"] == "dry-run" || (cmds.len() == 1 && cmds[0]["verb"] == "inspect"))
        {
            return Ok(());
        }
        if !self.active
            || self.reviewing
            || self.held
            || d["mode"] != "drive"
            || !b.capabilities().contains(&"input")
        {
            return Err("tcc_denied");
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
        let snapshot = self
            .history
            .iter()
            .find(|p| d["frame_seq"] == p.seq)
            .ok_or("stale_display_frame")?;
        let expected = &snapshot.frame;
        if d["input_capture_pid"]
            .as_u64()
            .is_some_and(|p| p != expected.pid as u64)
            || d["target_bundle_id"]
                .as_str()
                .is_some_and(|id| id != expected.app_id)
        {
            return Err("stale_context");
        }
        if self.window_only && cmds.iter().any(|item| item["verb"] == "open") {
            return Err("window_restricted");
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
            let current = b.capture()?;
            self.safe(&current)?;
            if !expected.matches(&current) {
                return Err("stale_display_frame");
            }
            if snapshot.at.elapsed() > Duration::from_secs(45) {
                // A delayed inference may be used only when an independent
                // fresh capture is byte-identical, including the AX snapshot.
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
                    expected.verify_point(
                        &current,
                        point["x"].as_f64().ok_or("bad_point")?,
                        point["y"].as_f64().ok_or("bad_point")?,
                    )?;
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
                if !current.elements.contains(original) {
                    return Err("stale_context");
                }
            }
            c.check()?;
            b.execute(item, expected, c)?;
        }
        Ok(())
    }
}

pub fn run(
    b: &mut impl Backend,
    token: &str,
    rx: Receiver<(Value, Cancel, f64)>,
    out: &mut impl Write,
) -> Result<()> {
    let mut w = Wire { out, seq: 0 };
    let mut caps = b.capabilities();
    caps.extend(["private_stdio", "turn_cancel", "hold_epoch"]);
    w.send("auth",json!({"token":token,"pid":std::process::id(),"protocol_version":1,"app_version":env!("CARGO_PKG_VERSION"),
        "platform":std::env::consts::OS,"session_type":b.session_type(),"capabilities":caps}))?;
    let mut s = Session {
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
            Err(RecvTimeoutError::Disconnected) => return Ok(()),
            Err(RecvTimeoutError::Timeout) => {}
            Ok((msg, c, received)) => {
                let d = &msg["data"];
                match msg["type"].as_str().unwrap_or("") {
                    "session.stop" => return Ok(()),
                    "session.created" if !s.ready => {
                        s.ready = true;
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
                        if b.shortcut(d["launcher_shortcut"].as_str().unwrap_or("Alt+Shift+Space"))
                            .is_err()
                        {
                            w.send(
                                "launcher.event",
                                json!({"action":"conflict","press_id":"startup"}),
                            )?;
                        }
                    }
                    _ if !s.ready => return Err("not_ready"),
                    "launcher.configure" => {
                        let shortcut = d["launcher_shortcut"].as_str().ok_or("invalid_shortcut")?;
                        if b.shortcut(shortcut).is_err() {
                            w.send(
                                "launcher.event",
                                json!({"action":"conflict","press_id":"update"}),
                            )?;
                        }
                    }
                    "activity.state" => {
                        let on = d["active"] == true;
                        s.epoch = d["epoch"].as_u64().unwrap_or(1);
                        if s.active != on {
                            s.reset(b)?;
                            s.active = on && c.check().is_ok();
                            transition = None;
                            if s.active {
                                if d["continuing"] == true {
                                    // An amendment never authorizes a new window.
                                    if s.bound_epoch.is_none()
                                        || s.bound_epoch != d["continue_epoch"].as_u64()
                                    {
                                        s.active = false;
                                        s.bound_epoch = None;
                                        w.send(
                                            "session.revoked",
                                            json!({"reason":"task_window_changed"}),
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
                                w.send("session.revoked", json!({"reason":reason}))?;
                            }
                            w.send(
                                "capabilities.changed",
                                json!({"capabilities":b.capabilities()}),
                            )?;
                            w.permissions(&b.capabilities())?;
                            next = Instant::now();
                        }
                    }
                    "permissions.get" | "permissions.prompt" | "permissions.relaunch" => {
                        w.permissions(&b.capabilities())?
                    }
                    "turn.cancel" => {
                        b.release_checked()?;
                        s.held = false;
                        s.pinned = None;
                    }
                    "review.pause" if s.active && !s.reviewing && d["epoch"] == s.epoch => {
                        s.reviewing = true;
                        b.release_checked()?;
                        b.active(false)?;
                        w.send("review.paused", json!({"id":d["id"],"epoch":s.epoch}))?;
                    }
                    "review.resume" if s.active && s.reviewing && d["epoch"] == s.epoch => {
                        if c.check().is_ok() {
                            if let Err(reason) = b.activate(true, &c) {
                                s.reset(b)?;
                                s.active = false;
                                let _ = b.active(false);
                                w.send("session.revoked", json!({"reason":reason}))?;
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
                        if let Some(seq) = d["frame_seq"].as_u64() {
                            s.pinned = Some(seq as u32)
                        }
                    }
                    "computer.inspect.request" => {
                        request = d.clone();
                        next = Instant::now();
                    }
                    "computer.commands" => {
                        let started = monotonic_ms();
                        let mut result = s.apply(b, d, &c);
                        let mut receipt = json!({"cmd_id":d["cmd_id"],"ok":true,"status":"succeeded","code":"ok","applied_at":now()});
                        if result.is_err() && b.release_checked().is_err() {
                            result = Err("release_unverified");
                        }
                        if let Err(reason) = result {
                            if !s.history.is_empty()
                                && d["frame_seq"]
                                    .as_u64()
                                    .is_some_and(|seq| seq > u64::from(s.retired_through))
                                && matches!(
                                    reason,
                                    "stale_context"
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
                                w.send("target.obscured", json!({"epoch":s.epoch}))?;
                            }
                            let code = match reason {
                                "stale_context"
                                | "effect_unknown"
                                | "stale_display_frame"
                                | "protected_app"
                                | "secure_input"
                                | "tcc_denied" => reason,
                                _ => "execution_failed",
                            };
                            receipt = json!({"cmd_id":d["cmd_id"],"ok":false,"status":"error","code":code,"error":reason});
                        }
                        receipt["received_monotonic_ms"] = json!(received);
                        receipt["started_monotonic_ms"] = json!(started);
                        receipt["completed_monotonic_ms"] = json!(monotonic_ms());
                        w.send("computer.command.results", receipt)?;
                        if result == Err("release_unverified") {
                            w.send("session.revoked", json!({"reason":"release_unverified"}))?;
                            return Err("release_unverified");
                        }
                        // Give the target time to paint after accepting input.
                        // Do not sleep here: takeover, cancellation and key release
                        // still need to be processed during this interval.
                        next = Instant::now()
                            + if result.is_ok() {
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
        if s.active && !s.reviewing && Instant::now() >= next {
            if let Err(reason) = s.observe(b, &mut w, &request) {
                // Capture can drain a takeover between its two focus checks.
                // Its explicit reason must arrive before a secondary stale-frame error.
                s.poll_events(b, &mut w)?;
                if !s.active {
                    transition = None;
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
                        // Retire the progress surface before retrying a resized window.
                        w.send("target.obscured", json!({"epoch":s.epoch}))?;
                        s.retire_observations();
                    }
                    next = Instant::now() + Duration::from_millis(30);
                    continue;
                }
                s.reset(b)?;
                s.active = false;
                let _ = b.active(false);
                w.send("session.revoked", json!({"reason":reason}))?;
            }
            transition = None;
            next = Instant::now() + interval;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
}
