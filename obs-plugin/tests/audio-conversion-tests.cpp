#include <ojowaptm/audio_conversion.hpp>

#include <cstdlib>
#include <iostream>

static void require(bool condition, const char *message)
{
    if (!condition) {
        std::cerr << "FAILED: " << message << '\n';
        std::exit(1);
    }
}

static bool near(float actual, float expected)
{
    return actual > expected - 0.000001f && actual < expected + 0.000001f;
}

static void test_little_endian_signed_sample_conversion()
{
    const uint8_t minimum[] = {0x00, 0x80};
    const uint8_t maximum[] = {0xFF, 0x7F};
    const uint8_t negative_one[] = {0xFF, 0xFF};
    const uint8_t zero[] = {0x00, 0x00};

    require(ojowaptm::decode_s16le_sample(minimum) == -32768,
            "minimum signed sample decodes");
    require(ojowaptm::decode_s16le_sample(maximum) == 32767,
            "maximum signed sample decodes");
    require(ojowaptm::decode_s16le_sample(negative_one) == -1,
            "negative one decodes");
    require(ojowaptm::decode_s16le_sample(zero) == 0,
            "zero decodes");
    require(near(ojowaptm::s16_to_float(-32768), -1.0f),
            "minimum sample normalizes to minus one");
    require(near(ojowaptm::s16_to_float(32767), 32767.0f / 32768.0f),
            "maximum sample normalizes below plus one");
}

static void test_mono_sample_is_copied_to_each_planar_channel()
{
    const int16_t input[] = {-32768, 0, 16384, 32767};
    float left[4]{};
    float right[4]{};
    float *channels[] = {left, right};

    ojowaptm::mono_s16_to_planar(input, 4, channels, 2);

    for (std::size_t i = 0; i < 4; ++i)
        require(left[i] == right[i], "mono signal is duplicated to each channel");
    require(near(left[0], -1.0f), "minimum sample is preserved in output");
    require(near(left[1], 0.0f), "zero sample is preserved in output");
    require(near(left[2], 0.5f), "positive sample is normalized in output");
    require(near(left[3], 32767.0f / 32768.0f),
            "maximum sample is preserved in output");
}

static void test_rms_level_reports_silence_and_signal()
{
    const int16_t silence[] = {0, 0, 0, 0};
    const int16_t signal[] = {16384, -16384};

    require(near(ojowaptm::s16_rms_level(silence, 4), 0.0f),
            "silence has zero RMS level");
    require(near(ojowaptm::s16_rms_level(signal, 2), 0.5f),
            "RMS level reflects the received PCM amplitude");
    require(ojowaptm::s16_rms_level(nullptr, 0) == 0.0f,
            "empty PCM input has zero RMS level");
}

int main()
{
    test_little_endian_signed_sample_conversion();
    test_mono_sample_is_copied_to_each_planar_channel();
    test_rms_level_reports_silence_and_signal();
    std::cout << "Audio conversion tests passed\n";
    return 0;
}
