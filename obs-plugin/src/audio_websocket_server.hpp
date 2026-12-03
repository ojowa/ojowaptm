#pragma once

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <string>

namespace ojowaptm {

class AudioWebSocketServer {
public:
    using KeepRunning = std::function<bool()>;

    struct Callbacks {
        std::function<void()> on_listening;
        std::function<bool(uint32_t, const uint8_t *, std::size_t, std::string &)>
            on_audio_message;
        std::function<void(bool, const std::string &)> on_client_state;
        std::function<void(const std::string &)> on_protocol_error;
        std::function<void()> on_metrics;
    };

    bool run(uint16_t port, const KeepRunning &keep_running,
             const Callbacks &callbacks,
             std::string &error);
};

} // namespace ojowaptm
