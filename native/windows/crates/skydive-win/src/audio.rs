//! WASAPI shared-mode `24 kHz mono PCM16` full-duplex audio subsystem:
//! - Default render endpoint route watcher (`"speaker"` vs `"headphones"`)
//! - Microphone capture (`IAudioCaptureClient`, `BINARY_KIND_MIC_PCM16` 20ms chunks)
//! - Low-latency TTS render queue (`IAudioRenderClient`, `BINARY_KIND_TTS_PCM16`, `< 5ms` `audio.clear`)
use crate::aec::{SpeakerAec3, FRAME_24K_SAMPLES};
use crate::mic_session::MicSession;
use serde_json::{json, Value};
use skydive_proto::Result;
use std::{
    collections::VecDeque,
    mem::size_of,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{sync_channel, Receiver, SyncSender},
        Arc, Mutex,
    },
    thread,
    time::Duration,
};
use windows::Win32::{Media::Audio::*, System::Com::*};

pub const TARGET_SAMPLE_RATE: u32 = 24_000;
/// 20ms at 24 kHz mono PCM16 = 480 samples = 960 bytes.
const MIC_CHUNK_BYTES: usize = 960;
const SILENT_BUFFER_WARN_THRESHOLD: u32 = 75;

#[derive(Default)]
struct SilentMicDetector {
    consecutive_silent: u32,
    warned_in_episode: bool,
}

impl SilentMicDetector {
    fn observe(&mut self, flagged_silent: bool, samples: &[u8]) -> bool {
        let silent = flagged_silent || samples.iter().all(|&b| b == 0);
        if silent {
            self.consecutive_silent = self.consecutive_silent.saturating_add(1);
            if !self.warned_in_episode && self.consecutive_silent >= SILENT_BUFFER_WARN_THRESHOLD {
                self.warned_in_episode = true;
                return true;
            }
            false
        } else {
            self.consecutive_silent = 0;
            self.warned_in_episode = false;
            false
        }
    }
}

const STREAMFLAGS_AUTOCONVERT_24K: u32 =
    AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;

fn pcm16_mono_24k_format() -> WAVEFORMATEX {
    WAVEFORMATEX {
        wFormatTag: WAVE_FORMAT_PCM as u16,
        nChannels: 1,
        nSamplesPerSec: TARGET_SAMPLE_RATE,
        nAvgBytesPerSec: TARGET_SAMPLE_RATE * 2,
        nBlockAlign: 2,
        wBitsPerSample: 16,
        cbSize: 0,
    }
}

unsafe fn query_route_name() -> windows::core::Result<&'static str> {
    let devices: IMMDeviceEnumerator =
        CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_INPROC_SERVER)?;
    let output = devices.GetDefaultAudioEndpoint(eRender, eMultimedia)?;
    let fields = output.OpenPropertyStore(STGM_READ)?;
    let form = fields.GetValue(&PKEY_AudioEndpoint_FormFactor)?;
    let factor = EndpointFormFactor(u32::try_from(&form)? as i32);
    Ok(if factor == Headphones || factor == Headset {
        "headphones"
    } else {
        "speaker"
    })
}

pub fn watch() -> Receiver<&'static str> {
    let (send, recv) = sync_channel(1);
    let _ = thread::Builder::new()
        .name("audio-route".into())
        .spawn(move || unsafe {
            if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() {
                return;
            }
            loop {
                if send.send(query_route_name().unwrap_or("speaker")).is_err() {
                    break;
                }
                thread::sleep(Duration::from_secs(1));
            }
            CoUninitialize();
        });
    recv
}

#[derive(Default)]
struct TtsQueue {
    samples: VecDeque<i16>,
    clear_requested: bool,
    speaking: bool,
    playback_gen: u64,
    played_samples: u64,
}

enum RenderRefCmd {
    Samples(Vec<i16>),
    FlushEnd,
    Reset,
}

pub struct AudioEngine {
    mic_mode: Arc<MicSession>,
    mic_available: Arc<AtomicBool>,
    aec_initialized: Arc<AtomicBool>,
    aec_healthy: Arc<AtomicBool>,
    mic_rx: Receiver<(u64, Vec<u8>)>,
    tts_queue: Arc<Mutex<TtsQueue>>,
    aec_tx: SyncSender<RenderRefCmd>,
    speaker_route: Arc<AtomicBool>,
    route_changed: Arc<AtomicBool>,
    events_rx: Receiver<(&'static str, Value)>,
    shutdown: Arc<AtomicBool>,
}

impl AudioEngine {
    pub fn new() -> Self {
        let mic_mode = Arc::new(MicSession::default());
        let mic_available = Arc::new(AtomicBool::new(unsafe { probe_capture_endpoint() }));
        let (mic_tx, mic_rx) = sync_channel(64);
        let (aec_tx, aec_rx) = sync_channel::<RenderRefCmd>(128);
        let tts_queue = Arc::new(Mutex::new(TtsQueue::default()));
        let aec_initialized = Arc::new(AtomicBool::new(false));
        let aec_healthy = Arc::new(AtomicBool::new(false));
        let speaker_route = Arc::new(AtomicBool::new(
            unsafe { query_route_name().unwrap_or("speaker") } == "speaker",
        ));
        let route_changed = Arc::new(AtomicBool::new(false));
        let (events_tx, events_rx) = sync_channel::<(&'static str, Value)>(32);
        let shutdown = Arc::new(AtomicBool::new(false));
        let (aec_ready_tx, aec_ready_rx) = sync_channel::<bool>(1);

        {
            let mode = mic_mode.clone();
            let avail = mic_available.clone();
            let stop = shutdown.clone();
            let mic_spk = speaker_route.clone();
            let init_flag = aec_initialized.clone();
            let health_flag = aec_healthy.clone();
            let _ = thread::Builder::new()
                .name("wasapi-mic".into())
                .spawn(move || unsafe {
                    mic_worker(
                        mode,
                        avail,
                        mic_tx,
                        aec_rx,
                        mic_spk,
                        init_flag,
                        health_flag,
                        aec_ready_tx,
                        stop,
                    )
                });
        }
        // Wait briefly for `mic_worker` to construct the single real `SpeakerAec3` instance
        // (avoids allocating a throwaway duplicate probe instance on the main thread).
        let _ = aec_ready_rx.recv_timeout(Duration::from_millis(150));

        {
            let queue = tts_queue.clone();
            let stop = shutdown.clone();
            let tts_aec = aec_tx.clone();
            let tts_spk = speaker_route.clone();
            let tts_route_changed = route_changed.clone();
            let tts_aec_init = aec_initialized.clone();
            let tts_aec_health = aec_healthy.clone();
            let _ = thread::Builder::new()
                .name("wasapi-tts".into())
                .spawn(move || unsafe {
                    tts_worker(
                        queue,
                        events_tx,
                        tts_aec,
                        tts_spk,
                        tts_route_changed,
                        tts_aec_init,
                        tts_aec_health,
                        stop,
                    )
                });
        }

        Self {
            mic_mode,
            mic_available,
            aec_initialized,
            aec_healthy,
            mic_rx,
            tts_queue,
            aec_tx,
            speaker_route,
            route_changed,
            events_rx,
            shutdown,
        }
    }

    pub fn has_microphone(&self) -> bool {
        self.mic_available.load(Ordering::SeqCst)
    }

    pub fn has_aec3(&self) -> bool {
        self.aec_initialized.load(Ordering::SeqCst) && self.aec_healthy.load(Ordering::SeqCst)
    }

    pub fn mic_control(&mut self, action: &str) -> Result<&'static str> {
        match action {
            "start" | "unmute" => {
                let avail = unsafe { probe_capture_endpoint() };
                self.mic_available.store(avail, Ordering::SeqCst);
                if !avail {
                    self.mic_mode.stop()?;
                    return Ok("unavailable");
                }
                self.mic_mode.request_start()?;
                Ok("listening")
            }
            "mute" | "stop" => {
                self.mic_mode.stop()?;
                while self.mic_rx.try_recv().is_ok() {}
                Ok(if action == "mute" { "muted" } else { "off" })
            }
            _ => Err("invalid_mic_action"),
        }
    }

    pub fn poll_mic(&mut self) -> Vec<Vec<u8>> {
        let generation = self.mic_mode.generation();
        self.mic_rx
            .try_iter()
            .filter_map(|(tag, samples)| (generation == Some(tag)).then_some(samples))
            .take(32)
            .collect()
    }

    pub fn poll_events(&mut self) -> Vec<(&'static str, Value)> {
        self.events_rx.try_iter().collect()
    }

    pub fn push_tts_pcm(&mut self, pcm16_le_24k: &[u8]) {
        if pcm16_le_24k.len() < 2 {
            return;
        }
        let Ok(mut q) = self.tts_queue.lock() else {
            return;
        };
        for pair in pcm16_le_24k.chunks_exact(2) {
            q.samples.push_back(i16::from_le_bytes([pair[0], pair[1]]));
        }
        // Cap queue at ~30s of 24kHz audio to prevent unbounded memory growth.
        while q.samples.len() > (TARGET_SAMPLE_RATE as usize) * 30 {
            q.samples.pop_front();
        }
    }

    pub fn clear_tts(&mut self) {
        if let Ok(mut q) = self.tts_queue.lock() {
            q.samples.clear();
            q.clear_requested = true;
        }
        let _ = self.aec_tx.try_send(RenderRefCmd::Reset);
    }

    pub fn set_route(&self, route: &str) {
        let is_spk = route == "speaker";
        let prev = self.speaker_route.swap(is_spk, Ordering::SeqCst);
        if prev != is_spk {
            self.route_changed.store(true, Ordering::SeqCst);
            let _ = self.aec_tx.try_send(RenderRefCmd::Reset);
        }
    }
}

impl Drop for AudioEngine {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
        let _ = self.mic_mode.stop();
        self.clear_tts();
    }
}

unsafe fn probe_capture_endpoint() -> bool {
    let com = CoInitializeEx(None, COINIT_MULTITHREADED);
    let ok = (|| -> windows::core::Result<bool> {
        let devices: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_INPROC_SERVER)?;
        let _mic = devices.GetDefaultAudioEndpoint(eCapture, eMultimedia)?;
        Ok(true)
    })()
    .unwrap_or(false);
    if com.is_ok() {
        CoUninitialize();
    }
    ok
}

fn apply_aec_cmd(local_aec: &mut Option<SpeakerAec3>, cmd: RenderRefCmd) {
    if let Some(ref mut proc) = local_aec {
        match cmd {
            RenderRefCmd::Samples(s) => proc.feed_render_pcm16(&s),
            RenderRefCmd::FlushEnd => proc.flush_render_tail(),
            RenderRefCmd::Reset => proc.reset(),
        }
    }
}

#[allow(clippy::too_many_arguments)]
unsafe fn mic_worker(
    mode: Arc<MicSession>,
    avail: Arc<AtomicBool>,
    tx: SyncSender<(u64, Vec<u8>)>,
    aec_rx: Receiver<RenderRefCmd>,
    speaker_route: Arc<AtomicBool>,
    aec_initialized: Arc<AtomicBool>,
    aec_healthy: Arc<AtomicBool>,
    aec_ready_tx: SyncSender<bool>,
    shutdown: Arc<AtomicBool>,
) {
    let mut local_aec = SpeakerAec3::new();
    let ok = local_aec.is_some();
    aec_initialized.store(ok, Ordering::SeqCst);
    aec_healthy.store(ok, Ordering::SeqCst);
    let _ = aec_ready_tx.try_send(ok);

    if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() {
        return;
    }

    while !shutdown.load(Ordering::SeqCst) {
        let Some(generation) = mode.generation() else {
            let mut drained_any = false;
            while aec_rx.try_recv().is_ok() {
                drained_any = true;
            }
            if drained_any {
                if let Some(ref mut proc) = local_aec {
                    proc.reset();
                }
            }
            thread::sleep(Duration::from_millis(15));
            continue;
        };
        while let Ok(cmd) = aec_rx.try_recv() {
            apply_aec_cmd(&mut local_aec, cmd);
        }

        let current = || !shutdown.load(Ordering::SeqCst) && mode.generation() == Some(generation);
        let session = mode.initialize(
            generation,
            || {
                current().then_some(())?;
                let devices: IMMDeviceEnumerator =
                    CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_INPROC_SERVER).ok()?;
                current().then_some(())?;
                let endpoint = devices
                    .GetDefaultAudioEndpoint(eCapture, eMultimedia)
                    .ok()?;
                current().then_some(())?;
                let client: IAudioClient = endpoint.Activate(CLSCTX_INPROC_SERVER, None).ok()?;
                current().then_some(())?;
                let fmt = pcm16_mono_24k_format();
                // 40ms shared buffer (in 100-ns units) with OS SRC to 24 kHz mono PCM16.
                client
                    .Initialize(
                        AUDCLNT_SHAREMODE_SHARED,
                        STREAMFLAGS_AUTOCONVERT_24K,
                        400_000,
                        0,
                        &fmt,
                        None,
                    )
                    .ok()?;
                current().then_some(())?;
                let capture: IAudioCaptureClient = client.GetService().ok()?;
                Some((client, capture))
            },
            |(client, _)| current() && client.Start().is_ok(),
        );
        let Some((client, capture)) = session else {
            if current() {
                avail.store(false, Ordering::SeqCst);
                thread::sleep(Duration::from_millis(200));
            }
            continue;
        };
        avail.store(true, Ordering::SeqCst);

        let mut staging: Vec<u8> = Vec::with_capacity(MIC_CHUNK_BYTES * 2);
        let mut silent_detector = SilentMicDetector::default();
        while !shutdown.load(Ordering::SeqCst) && mode.generation() == Some(generation) {
            let Ok(mut packet_frames) = capture.GetNextPacketSize() else {
                break;
            };
            if packet_frames == 0 {
                thread::sleep(Duration::from_millis(5));
                continue;
            }
            while packet_frames > 0 && mode.generation() == Some(generation) {
                let mut data_ptr: *mut u8 = std::ptr::null_mut();
                let mut num_frames: u32 = 0;
                let mut flags: u32 = 0;
                if capture
                    .GetBuffer(&mut data_ptr, &mut num_frames, &mut flags, None, None)
                    .is_err()
                {
                    break;
                }
                let byte_count = (num_frames as usize) * size_of::<i16>();
                if byte_count > 0 && mode.generation() == Some(generation) {
                    let flagged_silent =
                        (flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32)) != 0 || data_ptr.is_null();
                    let warned = if flagged_silent {
                        staging.resize(staging.len() + byte_count, 0);
                        silent_detector.observe(true, &[])
                    } else {
                        let slice = std::slice::from_raw_parts(data_ptr, byte_count);
                        staging.extend_from_slice(slice);
                        silent_detector.observe(false, slice)
                    };
                    if warned {
                        eprintln!(
                            "[skydive-audio] warning: 75 consecutive silent microphone capture buffers detected (check Windows microphone privacy settings or hardware mute)"
                        );
                    }
                    while staging.len() >= MIC_CHUNK_BYTES && mode.generation() == Some(generation)
                    {
                        while let Ok(cmd) = aec_rx.try_recv() {
                            apply_aec_cmd(&mut local_aec, cmd);
                        }
                        let mut chunk: Vec<u8> = staging.drain(..MIC_CHUNK_BYTES).collect();
                        let on_speaker = speaker_route.load(Ordering::SeqCst);
                        if on_speaker {
                            if let Some(ref mut proc) = local_aec {
                                proc.process_capture_pcm16_le(&mut chunk, true);
                            }
                        }
                        if mode.generation() == Some(generation) {
                            let _ = tx.try_send((generation, chunk));
                        }
                    }
                }
                let _ = capture.ReleaseBuffer(num_frames);
                packet_frames = capture.GetNextPacketSize().unwrap_or(0);
            }
        }
        let stopped = client.Stop().is_ok();
        drop(capture);
        drop(client);
        mode.stopped(generation, stopped);
        if let Some(proc) = local_aec.as_mut() {
            proc.reset();
        }
    }

    CoUninitialize();
}

#[allow(clippy::too_many_arguments)]
unsafe fn tts_worker(
    queue: Arc<Mutex<TtsQueue>>,
    events_tx: SyncSender<(&'static str, Value)>,
    aec_tx: SyncSender<RenderRefCmd>,
    speaker_route: Arc<AtomicBool>,
    route_changed: Arc<AtomicBool>,
    aec_initialized: Arc<AtomicBool>,
    aec_healthy: Arc<AtomicBool>,
    shutdown: Arc<AtomicBool>,
) {
    if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() {
        return;
    }

    let mut active_client: Option<(IAudioClient, IAudioRenderClient, u32)> = None;
    let mut aec_stage: Vec<i16> = Vec::with_capacity(FRAME_24K_SAMPLES * 4);

    while !shutdown.load(Ordering::SeqCst) {
        let on_speaker = speaker_route.load(Ordering::SeqCst);
        let route_name = if on_speaker { "speaker" } else { "headphones" };

        if route_changed.swap(false, Ordering::SeqCst) {
            // Re-acquire the new default WASAPI render endpoint cleanly on hot-plug/unplug.
            if let Some((client, _, _)) = active_client.take() {
                let _ = client.Stop();
                let _ = client.Reset();
            }
            aec_stage.clear();
            let aec_ok = aec_initialized.load(Ordering::SeqCst);
            aec_healthy.store(aec_ok, Ordering::SeqCst);
            let _ = aec_tx.try_send(RenderRefCmd::Reset);
        }

        let aec_duplex = on_speaker
            && aec_initialized.load(Ordering::SeqCst)
            && aec_healthy.load(Ordering::SeqCst);

        let (has_samples, clear_now, was_speaking, cur_gen, played_ms) = {
            let Ok(mut q) = queue.lock() else {
                break;
            };
            let clear = q.clear_requested;
            if clear {
                q.clear_requested = false;
                q.samples.clear();
            }
            let has = !q.samples.is_empty();
            let played = (q.played_samples * 1000) / (TARGET_SAMPLE_RATE as u64);
            if clear && q.speaking {
                q.speaking = false;
                q.played_samples = 0;
                (false, true, true, q.playback_gen, played)
            } else {
                (has, clear, q.speaking, q.playback_gen, played)
            }
        };

        if clear_now {
            aec_stage.clear();
            aec_healthy.store(aec_initialized.load(Ordering::SeqCst), Ordering::SeqCst);
            let _ = aec_tx.try_send(RenderRefCmd::Reset);
            if let Some((ref client, _, _)) = active_client {
                let _ = client.Stop();
                let _ = client.Reset();
            }
            if was_speaking {
                let _ = events_tx.try_send((
                    "audio.playback.state",
                    json!({
                        "speaking": false,
                        "played_ms": played_ms,
                        "playback_gen": cur_gen,
                        "route": route_name,
                        "aec_full_duplex": aec_duplex,
                        "tail_ms": 0,
                    }),
                ));
            }
            continue;
        }

        if !has_samples {
            if was_speaking {
                let mut should_emit_done = false;
                let mut done_gen = cur_gen;
                let mut done_ms = played_ms;
                let drained = active_client
                    .as_ref()
                    .and_then(|(c, _, _)| c.GetCurrentPadding().ok())
                    .unwrap_or(0)
                    == 0;
                if drained {
                    if let Some((ref client, _, _)) = active_client {
                        let _ = client.Stop();
                        let _ = client.Reset();
                    }
                    if on_speaker {
                        if !aec_stage.is_empty() {
                            let rem = std::mem::take(&mut aec_stage);
                            let _ = aec_tx.try_send(RenderRefCmd::Samples(rem));
                        }
                        let _ = aec_tx.try_send(RenderRefCmd::FlushEnd);
                    } else {
                        aec_stage.clear();
                    }
                    if let Ok(mut q) = queue.lock() {
                        if q.samples.is_empty() && q.speaking {
                            q.speaking = false;
                            done_gen = q.playback_gen;
                            done_ms = (q.played_samples * 1000) / (TARGET_SAMPLE_RATE as u64);
                            q.played_samples = 0;
                            should_emit_done = true;
                        }
                    }
                }
                if should_emit_done {
                    let _ = events_tx.try_send((
                        "audio.playback.state",
                        json!({
                            "speaking": false,
                            "played_ms": done_ms,
                            "playback_gen": done_gen,
                            "route": route_name,
                            "aec_full_duplex": aec_duplex,
                        }),
                    ));
                }
            }
            thread::sleep(Duration::from_millis(4));
            continue;
        }

        if active_client.is_none() {
            let init_res = (|| -> windows::core::Result<(IAudioClient, IAudioRenderClient, u32)> {
                let devices: IMMDeviceEnumerator =
                    CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_INPROC_SERVER)?;
                let endpoint = devices.GetDefaultAudioEndpoint(eRender, eMultimedia)?;
                let client: IAudioClient = endpoint.Activate(CLSCTX_INPROC_SERVER, None)?;
                let fmt = pcm16_mono_24k_format();
                // 60ms low-latency shared render buffer so `Stop() + Reset()` flushes in < 3ms.
                client.Initialize(
                    AUDCLNT_SHAREMODE_SHARED,
                    STREAMFLAGS_AUTOCONVERT_24K,
                    600_000,
                    0,
                    &fmt,
                    None,
                )?;
                let buf_frames = client.GetBufferSize()?;
                let render: IAudioRenderClient = client.GetService()?;
                Ok((client, render, buf_frames))
            })();
            match init_res {
                Ok(tuple) => active_client = Some(tuple),
                Err(_) => {
                    // Drop queued samples cleanly if host has no audio output device.
                    if let Ok(mut q) = queue.lock() {
                        q.samples.clear();
                        q.speaking = false;
                    }
                    thread::sleep(Duration::from_millis(100));
                    continue;
                }
            }
        }

        let Some((ref client, ref render, buf_frames)) = active_client else {
            continue;
        };

        let Ok(padding) = client.GetCurrentPadding() else {
            active_client = None;
            continue;
        };
        let avail_frames = buf_frames.saturating_sub(padding);
        if avail_frames == 0 {
            thread::sleep(Duration::from_millis(3));
            continue;
        }

        let mut started_event: Option<u64> = None;
        let mut chunk_samples: Vec<i16> = Vec::new();
        if let Ok(mut q) = queue.lock() {
            if q.clear_requested {
                continue;
            }
            let take_n = (avail_frames as usize).min(q.samples.len());
            if take_n > 0 {
                if !q.speaking {
                    q.speaking = true;
                    q.playback_gen = q.playback_gen.saturating_add(1);
                    q.played_samples = 0;
                    started_event = Some(q.playback_gen);
                    // Fresh utterance restores AEC health if initialized.
                    aec_stage.clear();
                    aec_healthy.store(aec_initialized.load(Ordering::SeqCst), Ordering::SeqCst);
                }
                chunk_samples.reserve(take_n);
                for _ in 0..take_n {
                    if let Some(s) = q.samples.pop_front() {
                        chunk_samples.push(s);
                    }
                }
                q.played_samples = q.played_samples.saturating_add(chunk_samples.len() as u64);
            }
        }

        if chunk_samples.is_empty() {
            thread::sleep(Duration::from_millis(3));
            continue;
        }

        let write_frames = chunk_samples.len() as u32;
        if let Ok(dst_ptr) = render.GetBuffer(write_frames) {
            if !dst_ptr.is_null() {
                std::ptr::copy_nonoverlapping(
                    chunk_samples.as_ptr().cast::<u8>(),
                    dst_ptr,
                    chunk_samples.len() * size_of::<i16>(),
                );
            }
            let _ = render.ReleaseBuffer(write_frames, 0);
            if on_speaker {
                // Frame TTS render reference into exact 10 ms (`240`-sample) chunks before
                // handing to `aec_tx`, preventing mid-stream partial-frame fragmentation.
                aec_stage.extend_from_slice(&chunk_samples);
                while aec_stage.len() >= FRAME_24K_SAMPLES {
                    let frame_10ms: Vec<i16> = aec_stage.drain(..FRAME_24K_SAMPLES).collect();
                    if aec_tx.try_send(RenderRefCmd::Samples(frame_10ms)).is_err() {
                        // Dropped far-end reference breaks AEC3 phase alignment; downgrade flag.
                        aec_healthy.store(false, Ordering::SeqCst);
                        aec_stage.clear();
                        break;
                    }
                }
            }
            if started_event.is_some() {
                let _ = client.Start();
            }
        } else {
            active_client = None;
            continue;
        }

        if let Some(gen_id) = started_event {
            let live_aec_duplex = on_speaker
                && aec_initialized.load(Ordering::SeqCst)
                && aec_healthy.load(Ordering::SeqCst);
            let _ = events_tx.try_send((
                "audio.playback.state",
                json!({
                    "speaking": true,
                    "played_ms": 0,
                    "playback_gen": gen_id,
                    "route": route_name,
                    "aec_full_duplex": live_aec_duplex,
                }),
            ));
        }
    }

    if let Some((client, _, _)) = active_client {
        let _ = client.Stop();
    }
    CoUninitialize();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pcm16_24k_format_has_consistent_alignment() {
        let fmt = pcm16_mono_24k_format();
        let channels = fmt.nChannels;
        let sample_rate = fmt.nSamplesPerSec;
        let bits = fmt.wBitsPerSample;
        let block_align = fmt.nBlockAlign;
        let avg_bytes = fmt.nAvgBytesPerSec;
        assert_eq!(channels, 1);
        assert_eq!(sample_rate, 24_000);
        assert_eq!(bits, 16);
        assert_eq!(block_align, 2);
        assert_eq!(avg_bytes, 48_000);
        assert_eq!(MIC_CHUNK_BYTES, 480 * 2);
    }

    #[test]
    fn silent_mic_detector_warns_once_at_75_buffers_per_episode() {
        let mut det = SilentMicDetector::default();
        let zero_buf = [0u8; 96];
        for _ in 0..74 {
            assert!(!det.observe(false, &zero_buf));
        }
        assert!(det.observe(false, &zero_buf));
        for _ in 0..20 {
            assert!(!det.observe(true, &[]));
        }
        // Non-zero audio resets episode so a subsequent silent episode warns once again.
        assert!(!det.observe(false, &[0, 4, 0, 0]));
        for _ in 0..74 {
            assert!(!det.observe(true, &[]));
        }
        assert!(det.observe(true, &[]));
    }
}
