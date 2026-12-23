#ifndef SKYDIVE_AEC3_H
#define SKYDIVE_AEC3_H
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

enum {
    SKYDIVE_AEC3_SAMPLES = 240,
    SKYDIVE_AEC3_DELAY = 1,
    SKYDIVE_AEC3_ERL = 2,
    SKYDIVE_AEC3_ERLE = 4,
    SKYDIVE_AEC3_RESIDUAL = 8
};

typedef struct {
    uint32_t valid;
    int32_t delay_ms;
    double erl_db;
    double erle_db;
    double residual_echo_likelihood;
} SkydiveAEC3Stats;

// One serial owner per route. Recreate on route changes or discontinuities.
// Each frame holds exactly 10 ms of mono 24 kHz signed PCM16.
// Return 0 for success. Discard output and close the gate on any error.
// Statistics report presence, never hardware verification.
void *skydive_aec3_create(void);
void skydive_aec3_destroy(void *handle);
int skydive_aec3_render(void *handle, const int16_t *pcm, size_t samples);
int skydive_aec3_capture(void *handle, const int16_t *pcm, size_t samples,
                         int delay_ms, int16_t *out);
int skydive_aec3_stats(void *handle, SkydiveAEC3Stats *out);

#ifdef __cplusplus
}
#endif
#endif
