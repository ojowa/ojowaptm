#pragma once

#include <cmath>
#include <cstddef>
#include <cstdint>

namespace ojowaptm {

inline int16_t decode_s16le_sample(const uint8_t *bytes) noexcept
{
    const uint16_t value = static_cast<uint16_t>(bytes[0]) |
                           (static_cast<uint16_t>(bytes[1]) << 8);
    const int32_t signed_value = value >= 0x8000
                                     ? static_cast<int32_t>(value) - 0x10000
                                     : static_cast<int32_t>(value);
    return static_cast<int16_t>(signed_value);
}

inline float s16_to_float(int16_t sample) noexcept
{
    return static_cast<float>(sample) / 32768.0f;
}

inline float s16_rms_level(const int16_t *samples,
                           std::size_t sample_count) noexcept
{
    if (!samples || sample_count == 0)
        return 0.0f;

    double sum = 0.0;
    for (std::size_t i = 0; i < sample_count; ++i) {
        const double sample = s16_to_float(samples[i]);
        sum += sample * sample;
    }
    return static_cast<float>(std::sqrt(sum / sample_count));
}

inline void mono_s16_to_planar(const int16_t *samples, std::size_t sample_count,
                               float *const *channels,
                               std::size_t channel_count) noexcept
{
    for (std::size_t i = 0; i < sample_count; ++i) {
        const float sample = s16_to_float(samples[i]);
        for (std::size_t channel = 0; channel < channel_count; ++channel)
            channels[channel][i] = sample;
    }
}

} // namespace ojowaptm
