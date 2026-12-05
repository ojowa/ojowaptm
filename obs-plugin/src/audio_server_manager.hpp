#pragma once

#include "audio_websocket_server.hpp"

#include <atomic>
#include <cstdint>
#include <functional>
#include <map>
#include <mutex>
#include <string>
#include <thread>

namespace ojowaptm {

// Module-level singleton that owns the single shared WebSocket server.
// All ojowaptm sources register here so they can share one TCP port.
class AudioServerManager {
public:
    using SourceCallbacks = AudioWebSocketServer::SourceCallbacks;
    using ServerCallbacks = AudioWebSocketServer::ServerCallbacks;

    static AudioServerManager &instance();

    // Register a source and receive its unique ID (>= 1).
    uint16_t register_source(SourceCallbacks callbacks);

    // Unregister a source. Safe to call with an unknown ID.
    void unregister_source(uint16_t source_id);

    // Ensure the shared server is running on @p port.
    // Idempotent: returns true if already running on the same port.
    bool ensure_running(uint16_t port, std::string &error);

    // Stop the shared server (called on plugin unload).
    void shutdown();

    // True while the server thread is active.
    bool is_running() const { return running_.load(); }

    // Port the server is actually bound to (0 when not running).
    uint16_t bound_port() const { return bound_port_.load(); }

    // Replace server-wide callbacks (on_listening / on_metrics).
    void set_server_callbacks(ServerCallbacks callbacks);

private:
    AudioServerManager() = default;
    ~AudioServerManager();
    AudioServerManager(const AudioServerManager &) = delete;
    AudioServerManager &operator=(const AudioServerManager &) = delete;

    void server_thread_proc(uint16_t port);

    mutable std::mutex mutex_;
    AudioWebSocketServer::SourceMap sources_;
    ServerCallbacks server_callbacks_;
    std::thread server_thread_;
    std::atomic<bool> running_{false};
    std::atomic<bool> stop_requested_{false};
    std::atomic<uint16_t> requested_port_{0};
    std::atomic<uint16_t> bound_port_{0};
    uint16_t next_source_id_ = 1;
};

} // namespace ojowaptm
