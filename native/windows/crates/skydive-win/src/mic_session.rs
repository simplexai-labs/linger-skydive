use skydive_proto::Result;
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Condvar, Mutex, TryLockError,
    },
    time::{Duration, Instant},
};

const STOP_FAILED: &str = "mic_stop_unverified";
const STOP_TIMEOUT: Duration = Duration::from_millis(500);

#[derive(Default)]
struct State {
    generation: u64,
    // Held from before endpoint activation until the last client is dropped.
    device: Option<u64>,
}

#[derive(Default)]
pub(crate) struct MicSession {
    state: Mutex<State>,
    current: AtomicU64,
    failed: AtomicBool,
    stopped: Condvar,
}

impl MicSession {
    pub fn request_start(&self) -> Result<()> {
        if self.failed.load(Ordering::SeqCst) {
            return Err(STOP_FAILED);
        }
        if self.generation().is_some() {
            return Ok(());
        }
        let mut state = self.state.lock().map_err(|_| STOP_FAILED)?;
        if self.failed.load(Ordering::SeqCst) || state.device.is_some() {
            return Err(STOP_FAILED);
        }
        state.generation = state.generation.checked_add(1).ok_or(STOP_FAILED)?;
        self.current.store(state.generation, Ordering::SeqCst);
        Ok(())
    }

    pub fn generation(&self) -> Option<u64> {
        // Polling the microphone must never block the host on a slow Start.
        let tag = self.current.load(Ordering::SeqCst);
        (tag != 0).then_some(tag)
    }

    pub fn initialize<T>(
        &self,
        generation: u64,
        initialize: impl FnOnce() -> Option<T>,
        start: impl FnOnce(&T) -> bool,
    ) -> Option<T> {
        {
            let mut state = self.state.lock().ok()?;
            if self.generation() != Some(generation) || state.device.is_some() {
                return None;
            }
            state.device = Some(generation);
        }
        // The owner remains registered during slow COM calls. On cancellation
        // destroy even a partially initialized endpoint before waking stop().
        if let Some(device) = initialize() {
            if self.start_if_current(generation, || start(&device)) {
                return Some(device);
            }
            drop(device);
        }
        self.stopped(generation, true);
        None
    }

    /// Device initialization may run slowly outside the lock. Serialize the
    /// actual Start call with cancellation and reject obsolete initializations.
    fn start_if_current(&self, generation: u64, start: impl FnOnce() -> bool) -> bool {
        let Ok(state) = self.state.lock() else {
            return false;
        };
        state.device == Some(generation) && self.generation() == Some(generation) && start()
    }

    pub fn stop(&self) -> Result<()> {
        let deadline = Instant::now() + STOP_TIMEOUT;
        self.current.store(0, Ordering::SeqCst);
        // Start runs under the state lock. Include lock acquisition in the
        // same deadline, and poison this session on an unconfirmed shutdown.
        let state = loop {
            match self.state.try_lock() {
                Ok(state) => break state,
                Err(TryLockError::WouldBlock) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(1));
                }
                _ => {
                    self.failed.store(true, Ordering::SeqCst);
                    return Err(STOP_FAILED);
                }
            }
        };
        let (state, _) = self
            .stopped
            .wait_timeout_while(
                state,
                deadline.saturating_duration_since(Instant::now()),
                |s| s.device.is_some(),
            )
            .map_err(|_| STOP_FAILED)?;
        if state.device.is_some() || self.failed.load(Ordering::SeqCst) {
            self.failed.store(true, Ordering::SeqCst);
            return Err(STOP_FAILED);
        }
        Ok(())
    }

    /// Called by the WASAPI owner only after it stops and drops the client.
    pub fn stopped(&self, generation: u64, success: bool) {
        let Ok(mut state) = self.state.lock() else {
            return;
        };
        if state.device == Some(generation) {
            state.device = None;
            if !success {
                self.current.store(0, Ordering::SeqCst);
                self.failed.store(true, Ordering::SeqCst);
            }
            self.stopped.notify_all();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn mic_session_stale_worker_cannot_even_initialize_a_capture_endpoint() {
        let mic = MicSession::default();
        mic.request_start().unwrap();
        let tag = mic.generation().unwrap();
        mic.stop().unwrap();
        let device = mic.initialize(tag, || panic!("late Initialize"), |_: &()| false);
        assert!(device.is_none());
    }

    #[test]
    fn mic_session_stop_waits_for_cancelled_initialization_and_client_drop() {
        let mic = MicSession::default();
        mic.request_start().unwrap();
        let tag = mic.generation().unwrap();
        let (entered, ready) = mpsc::channel();
        let (released, dropped) = mpsc::channel();
        struct Client(mpsc::Sender<()>);
        impl Drop for Client {
            fn drop(&mut self) {
                self.0.send(()).unwrap();
            }
        }
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let device = mic.initialize(
                    tag,
                    || {
                        entered.send(()).unwrap();
                        while mic.generation().is_some() {
                            std::thread::yield_now();
                        }
                        std::thread::sleep(Duration::from_millis(10));
                        Some(Client(released))
                    },
                    |_| panic!("cancelled Start"),
                );
                assert!(device.is_none());
            });
            ready.recv().unwrap();
            mic.stop().unwrap();
            assert!(
                dropped.try_recv().is_ok(),
                "acknowledged before client release"
            );
        });
        mic.request_start().unwrap();
        assert_ne!(mic.generation(), Some(tag));
    }

    #[test]
    fn mic_session_stalled_initialization_fails_closed_and_cannot_resume() {
        let mic = MicSession::default();
        mic.request_start().unwrap();
        let tag = mic.generation().unwrap();
        let (entered, ready) = mpsc::channel();
        let (resume, waiting) = mpsc::channel();
        std::thread::scope(|scope| {
            let owner = &mic;
            scope.spawn(move || {
                let device = owner.initialize(
                    tag,
                    || {
                        entered.send(()).unwrap();
                        waiting.recv_timeout(Duration::from_secs(2)).unwrap();
                        Some(())
                    },
                    |_| panic!("expired Start"),
                );
                assert!(device.is_none());
            });
            ready.recv().unwrap();
            let result = mic.stop();
            resume.send(()).unwrap();
            assert_eq!(result, Err(STOP_FAILED));
        });
        assert_eq!(mic.request_start(), Err(STOP_FAILED));
    }

    #[test]
    fn mic_session_stop_is_bounded_even_if_start_does_not_return() {
        let mic = MicSession::default();
        mic.request_start().unwrap();
        let tag = mic.generation().unwrap();
        let (entered, ready) = mpsc::channel();
        let (resume, waiting) = mpsc::channel();
        std::thread::scope(|scope| {
            let owner = &mic;
            scope.spawn(move || {
                let _ = owner.initialize(
                    tag,
                    || Some(()),
                    |_| {
                        entered.send(()).unwrap();
                        let _ = waiting.recv_timeout(Duration::from_millis(1250));
                        false
                    },
                );
            });
            ready.recv().unwrap();
            let result = mic.stop();
            let _ = resume.send(());
            assert_eq!(result, Err(STOP_FAILED));
        });
        assert_eq!(mic.request_start(), Err(STOP_FAILED));
    }

    #[test]
    fn mic_session_slow_initialization_cannot_start_after_stop_or_restart() {
        let mic = MicSession::default();
        mic.request_start().unwrap();
        let old = mic.generation().unwrap();
        mic.stop().unwrap();
        assert!(!mic.start_if_current(old, || true));
        mic.request_start().unwrap();
        assert_ne!(mic.generation(), Some(old));
        assert!(!mic.start_if_current(old, || panic!("stale device started")));
    }

    #[test]
    fn mic_session_waits_for_actual_device_stop_and_discards_old_samples() {
        let mic = MicSession::default();
        mic.request_start().unwrap();
        let tag = mic.generation().unwrap();
        assert!(mic.initialize(tag, || Some(()), |_| true).is_some());
        std::thread::scope(|s| {
            s.spawn(|| {
                while mic.generation().is_some() {
                    std::thread::yield_now();
                }
                mic.stopped(tag, true);
            });
            mic.stop().unwrap();
        });
        mic.request_start().unwrap();
        assert_ne!(
            mic.generation(),
            Some(tag),
            "a queued sample cannot survive a restart"
        );
    }

    #[test]
    fn mic_session_stop_failure_is_never_acknowledged_as_off() {
        let mic = MicSession::default();
        mic.request_start().unwrap();
        let tag = mic.generation().unwrap();
        assert!(mic.initialize(tag, || Some(()), |_| true).is_some());
        std::thread::scope(|s| {
            s.spawn(|| {
                while mic.generation().is_some() {
                    std::thread::yield_now();
                }
                mic.stopped(tag, false);
            });
            assert_eq!(mic.stop(), Err("mic_stop_unverified"));
        });
        assert!(mic.request_start().is_err());
    }
}
