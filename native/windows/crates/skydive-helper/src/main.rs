mod runtime;
use runtime::Inbound;
use serde_json::{json, Value};
use skydive_proto::{Backend, Cancel, Frame, OpenEvidence, Result};
use std::io::{self, BufRead, Read, Write};
use std::sync::{
    atomic::{AtomicU64, AtomicUsize, Ordering},
    mpsc, Arc,
};

struct Headless;
impl Backend for Headless {
    fn new() -> Result<Self> {
        Ok(Self)
    }
    fn session_type(&self) -> &'static str {
        "headless"
    }
    fn capabilities(&self) -> Vec<&'static str> {
        vec![]
    }
    fn active(&mut self, on: bool) -> Result<()> {
        if on {
            Err("no_display")
        } else {
            Ok(())
        }
    }
    fn poll(&mut self) -> Vec<(&'static str, Value)> {
        vec![]
    }
    fn capture(&mut self) -> Result<Frame> {
        Err("no_display")
    }
    fn execute(&mut self, _: &Value, _: &Frame, _: &Cancel) -> Result<Option<OpenEvidence>> {
        Err("no_display")
    }
    fn release(&mut self) {}
}

enum WirePacket {
    Json(Value),
    Binary { kind: u8, payload: Vec<u8> },
}

fn read_packet(reader: &mut impl BufRead) -> Result<WirePacket> {
    let mut first = [0u8; 1];
    loop {
        reader.read_exact(&mut first).map_err(|_| "closed")?;
        if first[0] != b'\r' && first[0] != b'\n' {
            break;
        }
    }
    if first[0] == b'{' {
        let mut bytes = vec![b'{'];
        reader
            .take(1024 * 1024)
            .read_until(b'\n', &mut bytes)
            .map_err(|_| "read_failed")?;
        if bytes.last() != Some(&b'\n') {
            return Err("closed");
        }
        let val = serde_json::from_slice(&bytes).map_err(|_| "invalid_json")?;
        return Ok(WirePacket::Json(val));
    }
    let mut rem_len = [0u8; 3];
    reader.read_exact(&mut rem_len).map_err(|_| "closed")?;
    let frame_len = u32::from_be_bytes([first[0], rem_len[0], rem_len[1], rem_len[2]]) as usize;
    if !(13..=(13 + 8 * 1024 * 1024)).contains(&frame_len) {
        return Err("invalid_binary_frame");
    }
    let mut header = [0u8; 13];
    reader.read_exact(&mut header).map_err(|_| "closed")?;
    let kind = header[0];
    let mut payload = vec![0u8; frame_len - 13];
    if !payload.is_empty() {
        reader.read_exact(&mut payload).map_err(|_| "closed")?;
    }
    Ok(WirePacket::Binary { kind, payload })
}

fn line(reader: &mut impl BufRead) -> Result<Value> {
    match read_packet(reader)? {
        WirePacket::Json(v) => Ok(v),
        WirePacket::Binary { .. } => Err("invalid_json"),
    }
}

/// Sized for 50 Hz `20 ms` WASAPI mic streaming (`poll_mic` drains up to 32 chunks per tick
/// plus JPEG/JSON frame records during a 200-400 ms WGC + UIA capture) while still bounding
/// memory if a host genuinely stalls.
const STDOUT_QUEUE_CAP: usize = 256;
/// Hard byte ceiling (`16 MiB`) across queued stdout records so stalled high-resolution JPEG
/// frames cannot multiply by `STDOUT_QUEUE_CAP` into multi-gigabyte memory growth.
const STDOUT_MAX_QUEUED_BYTES: usize = 16 * 1024 * 1024;
/// Sized for multi-second `20 ms` TTS PCM16 bursts streamed from the host over stdin.
const STDIN_QUEUE_CAP: usize = 512;

// Never let a stalled host block polling, release or shutdown. The single
// writer serializes complete records. Saturation closes the session instead
// of dropping a receipt or leaving a modifier held.
struct Output {
    queue: mpsc::SyncSender<Vec<u8>>,
    queued_bytes: Arc<AtomicUsize>,
    max_queued_bytes: usize,
    record: Vec<u8>,
}
impl Output {
    fn new(
        queue: mpsc::SyncSender<Vec<u8>>,
        queued_bytes: Arc<AtomicUsize>,
        max_queued_bytes: usize,
    ) -> Self {
        Self {
            queue,
            queued_bytes,
            max_queued_bytes,
            record: Vec::new(),
        }
    }
}
impl Write for Output {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.record.extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        let payload = std::mem::take(&mut self.record);
        let len = payload.len();
        if len == 0 {
            return Ok(());
        }
        let prev = self.queued_bytes.fetch_add(len, Ordering::SeqCst);
        if prev.saturating_add(len) > self.max_queued_bytes {
            self.queued_bytes.fetch_sub(len, Ordering::SeqCst);
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        if self.queue.try_send(payload).is_err() {
            self.queued_bytes.fetch_sub(len, Ordering::SeqCst);
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        Ok(())
    }
}
fn start<B: Backend>() -> Result<()> {
    let mut reader = io::BufReader::new(io::stdin());
    let hello = line(&mut reader)?;
    let token = hello["token"].as_str().ok_or("missing_token")?;
    if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("invalid_token");
    }
    let mut backend = B::new()?;
    let epoch = Arc::new(AtomicU64::new(1));
    let (tx, rx) = mpsc::sync_channel::<(Inbound, Cancel, f64)>(STDIN_QUEUE_CAP);
    std::thread::spawn(move || {
        while let Ok(pkt) = read_packet(&mut reader) {
            let msg = match pkt {
                WirePacket::Json(m) => {
                    let kind = m["type"].as_str().unwrap_or("");
                    if matches!(
                        kind,
                        "review.pause" | "turn.cancel" | "session.stop" | "computer.hold"
                    ) || (kind == "activity.state" && m["data"]["active"] != true)
                        || (kind == "capture.power" && m["data"]["enabled"] == false)
                    {
                        epoch.fetch_add(1, Ordering::SeqCst);
                    }
                    Inbound::Json(m)
                }
                WirePacket::Binary { kind, payload } => Inbound::Binary { kind, payload },
            };
            let cancel = Cancel(epoch.clone(), epoch.load(Ordering::SeqCst));
            if tx.try_send((msg, cancel, runtime::monotonic_ms())).is_err() {
                break;
            }
        }
        epoch.fetch_add(1, Ordering::SeqCst);
    });
    let (queue, records) = mpsc::sync_channel::<Vec<u8>>(STDOUT_QUEUE_CAP);
    let queued_bytes = Arc::new(AtomicUsize::new(0));
    let writer_bytes = queued_bytes.clone();
    let (complete, done) = mpsc::channel();
    std::thread::spawn(move || {
        let mut out = io::stdout().lock();
        for record in records {
            let len = record.len();
            let res = out.write_all(&record).and_then(|_| out.flush());
            writer_bytes.fetch_sub(len, Ordering::SeqCst);
            if res.is_err() {
                break;
            }
        }
        let _ = complete.send(());
    });
    let mut output = Output::new(queue, queued_bytes, STDOUT_MAX_QUEUED_BYTES);
    let result = runtime::run(&mut backend, token, rx, &mut output);
    let released = backend.release_checked();
    let _ = backend.active(false);
    drop(output);
    if done
        .recv_timeout(std::time::Duration::from_millis(100))
        .is_err()
    {
        // Rust's global stdout destructor would otherwise re-enter the blocked lock.
        std::process::exit(1);
    }
    released.and(result)
}

fn main() {
    let result = match std::env::args().nth(1).as_deref() {
        Some("--self-test-protocol") => {
            let mut buf = vec![];
            runtime::write_image(&mut buf, 1, 1.0, 7, &[0xff, 0xd8]).expect("frame");
            assert_eq!(&buf[0..5], &[0, 0, 0, 15, 1]);
            assert_eq!(&buf[13..17], &7u32.to_be_bytes());
            writeln!(io::stdout(), "{}", json!({"ok":true,"protocol_version":1}))
                .map_err(|_| "write_failed")
        }
        Some("--headless") => start::<Headless>(),
        #[cfg(windows)]
        Some("--stdio") => start::<skydive_win::Platform>(),
        _ => Err("unsupported_invocation"),
    };
    if let Err(reason) = result {
        eprintln!("skydive: {reason}");
        std::process::exit(1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_queue_absorbs_50hz_mic_and_frame_burst_without_false_closed() {
        let (queue, records) = mpsc::sync_channel::<Vec<u8>>(STDOUT_QUEUE_CAP);
        let queued_bytes = Arc::new(AtomicUsize::new(0));
        let mut out = Output::new(queue, queued_bytes.clone(), STDOUT_MAX_QUEUED_BYTES);
        let mic_chunk = [0u8; 960];
        // Simulate a 32-chunk `poll_mic()` drain + frame.meta + JPEG + ax.table in one tick
        // before the stdout consumer thread gets scheduled.
        for seq in 1..=32u32 {
            runtime::write_image(&mut out, 2, 1000.0, seq, &mic_chunk)
                .expect("50Hz mic burst must not overflow STDOUT_QUEUE_CAP");
        }
        for seq in 1..=4u32 {
            writeln!(&mut out, "{{\"seq\":{seq}}}").unwrap();
            out.flush().expect("JSON metadata burst must not overflow");
        }
        let drained: Vec<Vec<u8>> = records.try_iter().collect();
        assert_eq!(drained.len(), 36);
        assert!(queued_bytes.load(Ordering::SeqCst) > 32 * 960);
    }

    #[test]
    fn output_queue_enforces_byte_ceiling_on_large_stalled_frames() {
        let (queue, records) = mpsc::sync_channel::<Vec<u8>>(STDOUT_QUEUE_CAP);
        let queued_bytes = Arc::new(AtomicUsize::new(0));
        let mut out = Output::new(queue, queued_bytes.clone(), 4096);
        let frame = vec![0xABu8; 2000];
        runtime::write_image(&mut out, 1, 1000.0, 1, &frame).unwrap();
        runtime::write_image(&mut out, 1, 1000.0, 2, &frame).unwrap();
        // Third 2017-byte frame pushes past the 4096-byte cap and must fail closed immediately.
        assert_eq!(
            runtime::write_image(&mut out, 1, 1000.0, 3, &frame),
            Err("closed")
        );
        let drained: Vec<Vec<u8>> = records.try_iter().collect();
        assert_eq!(drained.len(), 2);
    }
}
