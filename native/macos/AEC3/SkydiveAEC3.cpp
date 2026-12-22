#include "SkydiveAEC3.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <memory>
#include "api/audio/audio_processing.h"
#include "api/make_ref_counted.h"
#include "modules/audio_processing/residual_echo_detector.h"

namespace {
constexpr int kRate = 24000;
constexpr size_t kFrame = SKYDIVE_AEC3_SAMPLES;
static_assert(kRate / 100 == kFrame);
using Frame = std::array<float, kFrame>;

struct Processor {
    const webrtc::StreamConfig format{kRate, 1};
    rtc::scoped_refptr<webrtc::AudioProcessing> apm;
    SkydiveAEC3Stats stats{};
};

// WebRTC's interleaved integer API requires native sample rates. Use the
// public float path so resampling and filter state stay inside the same APM.
Frame toFloat(const int16_t *pcm) {
    Frame frame{};
    for (size_t i = 0; i < kFrame; ++i) frame[i] = pcm[i] / 32768.0f;
    return frame;
}

SkydiveAEC3Stats snapshot(const webrtc::AudioProcessingStats &s) {
    SkydiveAEC3Stats out{};
    if (s.delay_ms && *s.delay_ms >= 0) {
        out.delay_ms = *s.delay_ms;
        out.valid |= SKYDIVE_AEC3_DELAY;
    }
    if (s.echo_return_loss && std::isfinite(*s.echo_return_loss)) {
        out.erl_db = *s.echo_return_loss;
        out.valid |= SKYDIVE_AEC3_ERL;
    }
    if (s.echo_return_loss_enhancement && std::isfinite(*s.echo_return_loss_enhancement)) {
        out.erle_db = *s.echo_return_loss_enhancement;
        out.valid |= SKYDIVE_AEC3_ERLE;
    }
    if (s.residual_echo_likelihood && *s.residual_echo_likelihood >= 0.0 &&
        *s.residual_echo_likelihood <= 1.0) {
        out.residual_echo_likelihood = *s.residual_echo_likelihood;
        out.valid |= SKYDIVE_AEC3_RESIDUAL;
    }
    return out;
}
} // namespace

void *skydive_aec3_create(void) {
    try {
        auto p = std::make_unique<Processor>();
        webrtc::AudioProcessing::Config config;
        config.echo_canceller.enabled = true;
        config.echo_canceller.mobile_mode = false;
        webrtc::AudioProcessingBuilder builder;
        builder.SetConfig(config);
        builder.SetEchoDetector(webrtc::make_ref_counted<webrtc::ResidualEchoDetector>());
        p->apm = builder.Create();
        if (!p->apm) return nullptr;
        webrtc::ProcessingConfig streams;
        streams.input_stream() = streams.output_stream() = p->format;
        streams.reverse_input_stream() = streams.reverse_output_stream() = p->format;
        if (p->apm->Initialize(streams) != 0) return nullptr;
        const auto active = p->apm->GetConfig();
        if (!active.echo_canceller.enabled || active.echo_canceller.mobile_mode) return nullptr;
        return p.release();
    } catch (...) {
        return nullptr;
    }
}

void skydive_aec3_destroy(void *handle) {
    delete static_cast<Processor *>(handle);
}

int skydive_aec3_render(void *handle, const int16_t *pcm, size_t samples) {
    auto *p = static_cast<Processor *>(handle);
    if (!p || !pcm || samples != kFrame) return -1;
    try {
        auto frame = toFloat(pcm);
        float *channel = frame.data();
        return p->apm->ProcessReverseStream(&channel, p->format, p->format, &channel);
    } catch (...) {
        return -2;
    }
}

int skydive_aec3_capture(void *handle, const int16_t *pcm, size_t samples,
                         int delay_ms, int16_t *out) {
    auto *p = static_cast<Processor *>(handle);
    if (!p || !pcm || !out || samples != kFrame || delay_ms < 0 || delay_ms > 500) return -1;
    p->stats = {};
    try {
        auto frame = toFloat(pcm);
        float *channel = frame.data();
        int rc = p->apm->set_stream_delay_ms(delay_ms);
        if (rc != 0) return rc;
        rc = p->apm->ProcessStream(&channel, p->format, p->format, &channel);
        if (rc != 0) return rc;
        // The upstream statistics queue keeps its oldest unread observation.
        // Drain once per frame so occasional polling sees the latest result.
        const auto stats = snapshot(p->apm->GetStatistics());
        for (float f : frame) if (!std::isfinite(f)) return -3;
        for (size_t i = 0; i < kFrame; ++i) {
            const float v = std::clamp(frame[i] * 32768.0f, -32768.0f, 32767.0f);
            out[i] = static_cast<int16_t>(std::lround(v));
        }
        p->stats = stats;
        return 0;
    } catch (...) {
        return -2;
    }
}

int skydive_aec3_stats(void *handle, SkydiveAEC3Stats *out) {
    if (!handle || !out) return -1;
    *out = static_cast<const Processor *>(handle)->stats;
    return 0;
}
