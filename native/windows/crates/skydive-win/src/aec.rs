//! WebRTC `AEC3` (`EchoCanceller3`) speaker echo canceller for `24 kHz mono PCM16`
//! full-duplex voice barge-in on Windows (`audio.aec3_verified_v1` parity with macOS).
//!
//! Bridges `24 kHz` 10 ms (`240`-sample) WASAPI TTS render reference and microphone
//! capture frames through WebRTC's `PushSincResampler` (`24 kHz <-> 48 kHz`) and
//! 3-band `aec3::pipelines::linear::LinearPipeline` (`HPF + EchoCanceller3 + NS`).
use aec3::{
    audio_processing::resampler::push_sinc_resampler::PushSincResampler,
    nodes::audio::AudioFormat,
    pipelines::linear::{self, LinearPipeline},
};
use std::collections::VecDeque;

pub const FRAME_24K_SAMPLES: usize = 240; // 10 ms @ 24 kHz
const FRAME_48K_SAMPLES: usize = 480; // 10 ms @ 48 kHz
const DEFAULT_SPEAKER_DELAY_MS: i32 = 48;
const TAIL_HOLD_FRAMES_10MS: u32 = 35; // 350 ms acoustic room-reverb tail after TTS drains

pub struct SpeakerAec3 {
    pipeline: LinearPipeline,
    render_up: PushSincResampler,
    capture_up: PushSincResampler,
    capture_down: PushSincResampler,
    render_pending: VecDeque<i16>,
    active_tail_frames: u32,
    buf_24k_f32: [f32; FRAME_24K_SAMPLES],
    buf_48k_in: [f32; FRAME_48K_SAMPLES],
    buf_48k_out: [f32; FRAME_48K_SAMPLES],
    buf_24k_out: [f32; FRAME_24K_SAMPLES],
}

impl SpeakerAec3 {
    pub fn new() -> Option<Self> {
        let fmt48 = AudioFormat::ten_ms(48_000, 1);
        let pipeline = linear::builder(fmt48, fmt48)
            .initial_delay_ms(DEFAULT_SPEAKER_DELAY_MS)
            .enable_high_pass_filter(true)
            .enable_noise_suppression(true)
            .enable_gain_controller2(false)
            .build()
            .ok()?;
        Some(Self {
            pipeline,
            render_up: PushSincResampler::new(FRAME_24K_SAMPLES, FRAME_48K_SAMPLES),
            capture_up: PushSincResampler::new(FRAME_24K_SAMPLES, FRAME_48K_SAMPLES),
            capture_down: PushSincResampler::new(FRAME_48K_SAMPLES, FRAME_24K_SAMPLES),
            render_pending: VecDeque::with_capacity(FRAME_24K_SAMPLES * 8),
            active_tail_frames: 0,
            buf_24k_f32: [0.0; FRAME_24K_SAMPLES],
            buf_48k_in: [0.0; FRAME_48K_SAMPLES],
            buf_48k_out: [0.0; FRAME_48K_SAMPLES],
            buf_24k_out: [0.0; FRAME_24K_SAMPLES],
        })
    }

    pub fn reset(&mut self) {
        self.render_pending.clear();
        self.active_tail_frames = 0;
        if let Some(fresh) = Self::new() {
            *self = fresh;
        }
    }

    /// Feeds far-end speaker TTS samples (`24 kHz mono PCM16`) into the AEC3 render reference.
    pub fn feed_render_pcm16(&mut self, samples: &[i16]) {
        if samples.is_empty() {
            return;
        }
        self.render_pending.extend(samples.iter().copied());
        // Bound pending render reference to 1s max
        while self.render_pending.len() > 24_000 {
            self.render_pending.pop_front();
        }
        while self.render_pending.len() >= FRAME_24K_SAMPLES {
            for dst in &mut self.buf_24k_f32 {
                let s = self.render_pending.pop_front().unwrap_or(0);
                *dst = (s as f32 / 32768.0).clamp(-1.0, 1.0);
            }
            self.render_up
                .resample_f32(&self.buf_24k_f32, &mut self.buf_48k_in);
            let _ = self.pipeline.handle_render_frame(&self.buf_48k_in);
            self.active_tail_frames = TAIL_HOLD_FRAMES_10MS;
        }
    }

    /// Processes an exact multiple of 10 ms (`240` samples = `480` bytes, e.g. `20 ms = 960 bytes`)
    /// of `24 kHz mono PCM16 LE` microphone audio in-place when speaker render/tail is active.
    pub fn process_capture_pcm16_le(&mut self, pcm_le: &mut [u8], speaker_route: bool) {
        if !speaker_route || pcm_le.len() % (FRAME_24K_SAMPLES * 2) != 0 {
            return;
        }
        if self.active_tail_frames == 0 && self.render_pending.is_empty() {
            return;
        }

        for frame_bytes in pcm_le.chunks_exact_mut(FRAME_24K_SAMPLES * 2) {
            // Flush any partial (<10ms) residual render tail padded with zeros once TTS ends
            if !self.render_pending.is_empty() && self.render_pending.len() < FRAME_24K_SAMPLES {
                for dst in &mut self.buf_24k_f32 {
                    let s = self.render_pending.pop_front().unwrap_or(0);
                    *dst = (s as f32 / 32768.0).clamp(-1.0, 1.0);
                }
                self.render_up
                    .resample_f32(&self.buf_24k_f32, &mut self.buf_48k_in);
                let _ = self.pipeline.handle_render_frame(&self.buf_48k_in);
                self.active_tail_frames = TAIL_HOLD_FRAMES_10MS;
            } else if self.active_tail_frames > 0 {
                self.active_tail_frames -= 1;
            }

            for (i, pair) in frame_bytes.chunks_exact(2).enumerate() {
                let s = i16::from_le_bytes([pair[0], pair[1]]);
                self.buf_24k_f32[i] = (s as f32 / 32768.0).clamp(-1.0, 1.0);
            }
            self.capture_up
                .resample_f32(&self.buf_24k_f32, &mut self.buf_48k_in);
            self.buf_48k_out.fill(0.0);
            if self
                .pipeline
                .process_capture_frame(&self.buf_48k_in, &mut self.buf_48k_out)
                .unwrap_or(false)
            {
                self.capture_down
                    .resample_f32(&self.buf_48k_out, &mut self.buf_24k_out);
                for (i, pair) in frame_bytes.chunks_exact_mut(2).enumerate() {
                    let v = self.buf_24k_out[i];
                    if v.is_finite() {
                        let q = (v * 32768.0).round().clamp(-32768.0, 32767.0) as i16;
                        let b = q.to_le_bytes();
                        pair[0] = b[0];
                        pair[1] = b[1];
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rms_pcm16_le(bytes: &[u8]) -> f64 {
        let n = (bytes.len() / 2).max(1) as f64;
        let sum_sq: f64 = bytes
            .chunks_exact(2)
            .map(|p| {
                let s = i16::from_le_bytes([p[0], p[1]]) as f64;
                s * s
            })
            .sum();
        (sum_sq / n).sqrt()
    }

    #[test]
    fn webrtc_aec3_attenuates_24khz_speaker_echo_and_passes_idle_capture_untouched() {
        let mut aec = SpeakerAec3::new().expect("AEC3 pipeline initializes");

        // 1. When no TTS render is active, microphone bytes pass untouched
        let orig_idle: Vec<u8> = (0..480i16)
            .flat_map(|i| ((i * 37).wrapping_rem(8000)).to_le_bytes())
            .collect();
        let mut idle_buf = orig_idle.clone();
        aec.process_capture_pcm16_le(&mut idle_buf, true);
        assert_eq!(idle_buf, orig_idle);

        // 2. Feed 1.5 seconds of 24 kHz multi-harmonic TTS speaker reference and
        //    simulated speaker-to-mic acoustic echo (48ms acoustic delay, 0.45 coupling)
        let total_frames_10ms = 150usize;
        let delay_frames = 5usize; // ~50ms acoustic delay
        let mut render_history: Vec<Vec<i16>> = Vec::with_capacity(total_frames_10ms);

        let mut raw_echo_tail_rms = 0.0;
        let mut cleaned_tail_rms = 0.0;
        let mut tail_count = 0usize;

        for f_idx in 0..total_frames_10ms {
            let mut render_10ms = Vec::with_capacity(FRAME_24K_SAMPLES);
            for n in 0..FRAME_24K_SAMPLES {
                let t = (f_idx * FRAME_24K_SAMPLES + n) as f64 / 24_000.0;
                let sig = 0.55 * (2.0 * std::f64::consts::PI * 320.0 * t).sin()
                    + 0.30 * (2.0 * std::f64::consts::PI * 640.0 * t).cos()
                    + 0.15 * (2.0 * std::f64::consts::PI * 1150.0 * t).sin();
                render_10ms.push((sig * 16_000.0).round() as i16);
            }
            aec.feed_render_pcm16(&render_10ms);
            render_history.push(render_10ms);

            let echo_src = if f_idx >= delay_frames {
                &render_history[f_idx - delay_frames]
            } else {
                &vec![0i16; FRAME_24K_SAMPLES]
            };
            let mut mic_bytes: Vec<u8> = echo_src
                .iter()
                .flat_map(|&s| (((s as f64) * 0.45).round() as i16).to_le_bytes())
                .collect();
            let before = rms_pcm16_le(&mic_bytes);
            aec.process_capture_pcm16_le(&mut mic_bytes, true);
            let after = rms_pcm16_le(&mic_bytes);

            if f_idx >= 90 {
                raw_echo_tail_rms += before;
                cleaned_tail_rms += after;
                tail_count += 1;
            }
        }

        let avg_before = raw_echo_tail_rms / (tail_count as f64);
        let avg_after = cleaned_tail_rms / (tail_count as f64);
        // Converged WebRTC AEC3 must strongly suppress speaker echo (> 10 dB / < 0.32x RMS)
        assert!(
            avg_after < avg_before * 0.32,
            "expected strong AEC3 echo suppression: before={avg_before:.1}, after={avg_after:.1}"
        );
    }
}
