use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};

pub type Result<T> = std::result::Result<T, &'static str>;
pub const DOUBLE_ESCAPE_WINDOW: std::time::Duration = std::time::Duration::from_millis(450);

#[derive(Clone)]
pub struct Cancel(pub Arc<AtomicU64>, pub u64);
impl Cancel {
    pub fn check(&self) -> Result<()> {
        if self.0.load(Ordering::SeqCst) == self.1 {
            Ok(())
        } else {
            Err("user_stop")
        }
    }
}

pub struct Frame {
    pub rgb: Vec<u8>, // packed RGB8, top-down
    pub width: u32,
    pub height: u32,
    pub rect: [i32; 4], // desktop x,y,width,height
    pub display_id: u32,
    pub scale: f64,
    pub cursor: [i32; 2],
    pub pid: u32,
    pub window_id: Option<u32>, // stable foreground HWND on the captured display
    pub app_id: String,
    pub focus: String,        // opaque window/focus key; never transmitted
    pub elements: Vec<Value>, // AxElementEntry
    pub truncated: bool,      // True if the AX table is incomplete or unavailable.
}

/// Local positive evidence. The URL and any UI Automation text stay on the device.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OpenEvidence {
    pub kind: OpenKind,
    pub pid: u32,
    pub window_id: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpenKind {
    App,
    Url,
}

pub trait Backend: Sized {
    fn new() -> Result<Self>;
    fn session_type(&self) -> &'static str; // windows, x11, wayland
    fn capabilities(&self) -> Vec<&'static str>; // capture, input, ax, hotkey, takeover
    fn active(&mut self, enabled: bool) -> Result<()>;
    fn activate(&mut self, on: bool, _cancel: &Cancel) -> Result<()> {
        self.active(on)
    }
    fn set_driving(&mut self, _driving: bool) -> Result<()> {
        Ok(())
    }
    fn finish_driving_pointer(&mut self) {}
    fn set_exempt_hwnd(&mut self, _hwnd: isize) {}
    fn poll(&mut self) -> Vec<(&'static str, Value)>; // launcher.event {action,press_id}, computer.input.nack, session.revoked, audio.route, guardian.key
    fn capture(&mut self) -> Result<Frame>;
    fn capture_for_open(&mut self, _proof: OpenEvidence, _command: &str) -> Result<Frame> {
        Err("effect_unknown")
    }
    /// Return only the original command ID after a local active-document check.
    fn verified_page_command(&mut self, _frame: &Frame) -> Option<&str> {
        None
    }
    fn pause_capture(&mut self) {}
    fn target_rect(&self) -> Option<[i32; 4]> {
        None
    }
    fn set_peek_display(&mut self, _display_id: Option<u32>) {}
    fn set_locked_display(&mut self, _display_id: Option<u32>) {}
    fn capture_static_display(&mut self, _display_id: u32) -> Result<Frame> {
        Err("unsupported")
    }
    fn display_topology(
        &self,
        active_display_id: u32,
        active_rect: [i32; 4],
        active_scale: f64,
    ) -> (Vec<Value>, Vec<Value>) {
        (
            vec![json!({
                "display_id": active_display_id,
                "rect": active_rect,
                "scale": active_scale,
                "is_active": true,
                "is_primary": true
            })],
            Vec::new(),
        )
    }
    fn execute(
        &mut self,
        item: &Value,
        expected: &Frame,
        cancel: &Cancel,
    ) -> Result<Option<OpenEvidence>>;
    fn release(&mut self);
    /// Release input even on a pre-dispatch rejection. A retry still needs
    /// a fresh document check against the original launch.
    fn release_after_error(&mut self, _reason: &str) -> Result<()> {
        self.release_checked()
    }
    fn release_checked(&mut self) -> Result<()> {
        self.release();
        Ok(())
    }
    fn check_input(&mut self) -> Result<()> {
        Ok(())
    }
    fn verify_neutral(&mut self) -> bool {
        false
    }
    fn begin_task(&mut self) {}
    fn host_pid(&mut self, _pid: u32) {}
    fn shortcut(&mut self, _accelerator: &str) -> Result<()> {
        Ok(())
    }
    fn set_pointer_speed_mode(&mut self, _mode: &str) {}
    fn set_confirm_pending(&mut self, _pending: bool) {}
    fn mic_control(&mut self, _action: &str) -> Result<&'static str> {
        Ok("unavailable")
    }
    fn poll_mic(&mut self) -> Vec<Vec<u8>> {
        Vec::new()
    }
    fn push_tts_pcm(&mut self, _pcm16_le_24k: &[u8]) {}
    fn clear_tts(&mut self) {}
    fn hud_event(&mut self, _kind: &str, _data: &Value) {}
}
pub mod image;
