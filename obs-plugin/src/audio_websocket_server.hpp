#pragma once

#include <atomic>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <string>

namespace ojowaptm {

class AudioWebSocketServer {
public:
    using KeepRunning = std::function<bool()>;
    using ConnectionHandle = std::weak_ptr<void>;

    // Per-source callbacks (routed by source ID).
    struct SourceCallbacks {
        std::function<bool(uint32_t, const uint8_t *, std::size_t, std::string &)>
            on_audio_message;
        std::function<void(bool, const std::string &)> on_client_state;
        std::function<void(const std::string &)> on_protocol_error;
    };

    // Server-wide callbacks (one listener, one metrics tick).
    struct ServerCallbacks {
        std::function<void()> on_listening;
        std::function<void()> on_metrics;
    };

    struct SourceEntry {
        SourceCallbacks callbacks;
        ConnectionHandle connection;
        std::string client_ip;
        std::chrono::steady_clock::time_point last_activity{};
        bool connected = false;
    };

    using SourceMap = std::map<uint16_t, SourceEntry>;

    // Runs a multi-source WebSocket server.  The caller owns @p sources and
    // @p sources_mutex; registration / unregistration may happen from any
    // thread while run() is executing.
    bool run(uint16_t port, const KeepRunning &keep_running,
             const ServerCallbacks &server_callbacks,
             SourceMap &sources,
             std::mutex &sources_mutex,
             std::string &error);
};

} // namespace ojowaptm
