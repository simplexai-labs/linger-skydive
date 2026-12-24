mod runtime;
use serde_json::{json, Value};
use skydive_proto::{Backend, Cancel, Frame, Result};
use std::io::{self, BufRead, Read, Write};
use std::sync::{
    atomic::{AtomicU64, Ordering},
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
    fn execute(&mut self, _: &Value, _: &Frame, _: &Cancel) -> Result<()> {
        Err("no_display")
    }
    fn release(&mut self) {}
}

fn line(reader: &mut impl BufRead) -> Result<Value> {
    let mut bytes = Vec::new();
    reader
        .take(1024 * 1024)
        .read_until(b'\n', &mut bytes)
        .map_err(|_| "read_failed")?;
    if bytes.last() != Some(&b'\n') {
        return Err("closed");
    }
    serde_json::from_slice(&bytes).map_err(|_| "invalid_json")
}

// Never let a stalled host block polling, release or shutdown. The single
// writer serializes complete records. Saturation closes the session instead
// of dropping a receipt or leaving a modifier held.
struct Output {
    queue: mpsc::SyncSender<Vec<u8>>,
    record: Vec<u8>,
}
impl Write for Output {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.record.extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        self.queue
            .try_send(std::mem::take(&mut self.record))
            .map_err(|_| io::ErrorKind::BrokenPipe.into())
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
    let (tx, rx) = mpsc::sync_channel(64);
    std::thread::spawn(move || {
        while let Ok(msg) = line(&mut reader) {
            let kind = msg["type"].as_str().unwrap_or("");
            if matches!(
                kind,
                "review.pause" | "turn.cancel" | "session.stop" | "computer.hold"
            ) || (kind == "activity.state" && msg["data"]["active"] != true)
            {
                epoch.fetch_add(1, Ordering::SeqCst);
            }
            let cancel = Cancel(epoch.clone(), epoch.load(Ordering::SeqCst));
            if tx.try_send((msg, cancel, runtime::monotonic_ms())).is_err() {
                break;
            }
        }
        epoch.fetch_add(1, Ordering::SeqCst);
    });
    let (queue, records) = mpsc::sync_channel::<Vec<u8>>(8);
    let (complete, done) = mpsc::channel();
    std::thread::spawn(move || {
        let mut out = io::stdout().lock();
        for record in records {
            if out.write_all(&record).and_then(|_| out.flush()).is_err() {
                break;
            }
        }
        let _ = complete.send(());
    });
    let mut output = Output {
        queue,
        record: Vec::new(),
    };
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
