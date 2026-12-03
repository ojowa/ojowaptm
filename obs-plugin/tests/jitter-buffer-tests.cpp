#include <ojowaptm/jitter_buffer.hpp>

#include <cstdlib>
#include <iostream>
#include <vector>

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

static void test_read_preserves_order_and_zero_fills_underrun()
{
    ojowaptm::PcmJitterBuffer buffer;
    require(buffer.enqueue(std::vector<int16_t>(5000, 2000)),
            "first frame is queued");
    require(buffer.enqueue(std::vector<int16_t>(5000, 3000)),
            "second frame is queued");

    float left[10002]{};
    float right[10002]{};
    float *channels[] = {left, right};
    require(buffer.read(channels, 10002, 2) == 10000,
            "available samples are consumed");
    require(near(left[0], 2000.0f / 32768.0f),
            "first frame is read first");
    require(near(left[5000], 3000.0f / 32768.0f),
            "second frame follows the first");
    require(left[10000] == 0.0f && right[10001] == 0.0f,
            "underrun is rendered as silence");
    require(buffer.depth_ms() == 0, "consumed samples leave no queued depth");
}

static void test_overflow_drops_oldest_frame()
{
    ojowaptm::PcmJitterBuffer buffer;
    require(buffer.enqueue(std::vector<int16_t>(5000, 1000)),
            "first frame is queued");
    require(buffer.enqueue(std::vector<int16_t>(5000, 2000)),
            "second frame is queued");
    require(buffer.enqueue(std::vector<int16_t>(5000, 3000)),
            "third frame is queued");
    require(buffer.dropped_frames() == 1,
            "oldest frame is dropped to remain under the queue cap");

    float output[10000]{};
    float *channels[] = {output};
    require(buffer.read(channels, 10000, 1) == 10000,
            "remaining audio is available");
    require(near(output[0], 2000.0f / 32768.0f),
            "oldest frame is no longer present");
}

static void test_rejects_empty_and_over_capacity_frames()
{
    ojowaptm::PcmJitterBuffer buffer;
    require(!buffer.enqueue({}), "empty frame is rejected");
    require(!buffer.enqueue(std::vector<int16_t>(
                ojowaptm::kSampleRate * ojowaptm::PcmJitterBuffer::kMaxDurationMs /
                    1000 +
                1)),
            "oversized frame is rejected");
}

int main()
{
    test_read_preserves_order_and_zero_fills_underrun();
    test_overflow_drops_oldest_frame();
    test_rejects_empty_and_over_capacity_frames();
    std::cout << "Jitter buffer tests passed\n";
    return 0;
}
