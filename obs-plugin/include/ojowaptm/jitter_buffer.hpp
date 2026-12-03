#pragma once

#include "ojowaptm/audio_conversion.hpp"
#include "ojowaptm/protocol.hpp"

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <mutex>
#include <utility>
#include <vector>

namespace ojowaptm {

class PcmJitterBuffer {
public:
    static constexpr std::size_t kMaxDurationMs = 250;

    bool enqueue(std::vector<int16_t> samples)
    {
        const std::size_t max_samples = kSampleRate * kMaxDurationMs / 1000;
        if (samples.empty() || samples.size() > max_samples)
            return false;

        std::lock_guard<std::mutex> lock(mutex_);
        while (!queue_.empty() && queued_samples_ + samples.size() > max_samples) {
            queued_samples_ -= queue_.front().samples.size() - queue_.front().offset;
            queue_.pop_front();
            ++dropped_frames_;
        }

        queued_samples_ += samples.size();
        queue_.push_back({std::move(samples), 0, std::chrono::steady_clock::now()});
        return true;
    }

    std::size_t read(float *const *channels, std::size_t frame_count,
                     std::size_t channel_count)
    {
        for (std::size_t channel = 0; channel < channel_count; ++channel)
            std::fill_n(channels[channel], frame_count, 0.0f);

        std::lock_guard<std::mutex> lock(mutex_);
        std::size_t written_frames = 0;
        while (written_frames < frame_count && !queue_.empty()) {
            QueuedAudio &queued = queue_.front();
            const std::size_t available = queued.samples.size() - queued.offset;
            const std::size_t count =
                (std::min)(available, frame_count - written_frames);
            for (std::size_t sample_index = 0; sample_index < count;
                 ++sample_index) {
                const float sample =
                    s16_to_float(queued.samples[queued.offset + sample_index]);
                for (std::size_t channel = 0; channel < channel_count; ++channel)
                    channels[channel][written_frames + sample_index] = sample;
            }
            queued.offset += count;
            queued_samples_ -= count;
            written_frames += count;
            if (queued.offset == queued.samples.size())
                queue_.pop_front();
        }
        return written_frames;
    }

    void clear()
    {
        std::lock_guard<std::mutex> lock(mutex_);
        queue_.clear();
        queued_samples_ = 0;
    }

    uint32_t depth_ms() const
    {
        std::lock_guard<std::mutex> lock(mutex_);
        return static_cast<uint32_t>(queued_samples_ * 1000 / kSampleRate);
    }

    uint32_t age_ms() const
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (queue_.empty())
            return 0;
        const auto age = std::chrono::steady_clock::now() -
                         queue_.front().received_at;
        const auto milliseconds =
            std::chrono::duration_cast<std::chrono::milliseconds>(age).count();
        return milliseconds > 0 ? static_cast<uint32_t>(milliseconds) : 0;
    }

    uint64_t dropped_frames() const
    {
        std::lock_guard<std::mutex> lock(mutex_);
        return dropped_frames_;
    }

private:
    struct QueuedAudio {
        std::vector<int16_t> samples;
        std::size_t offset;
        std::chrono::steady_clock::time_point received_at;
    };

    mutable std::mutex mutex_;
    std::deque<QueuedAudio> queue_;
    std::size_t queued_samples_ = 0;
    uint64_t dropped_frames_ = 0;
};

} // namespace ojowaptm
