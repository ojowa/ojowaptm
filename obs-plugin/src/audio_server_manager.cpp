#include "audio_server_manager.hpp"

#include <algorithm>
#include <chrono>
#include <utility>

namespace ojowaptm {

AudioServerManager &AudioServerManager::instance()
{
    static AudioServerManager mgr;
    return mgr;
}

AudioServerManager::~AudioServerManager()
{
    shutdown();
}

uint16_t AudioServerManager::register_source(SourceCallbacks callbacks)
{
    std::lock_guard<std::mutex> lock(mutex_);
    const uint16_t id = next_source_id_++;
    if (next_source_id_ == 0)
        next_source_id_ = 1;
    AudioWebSocketServer::SourceEntry entry;
    entry.callbacks = std::move(callbacks);
    sources_[id] = std::move(entry);
    return id;
}

void AudioServerManager::unregister_source(uint16_t source_id)
{
    std::lock_guard<std::mutex> lock(mutex_);
    sources_.erase(source_id);
}

void AudioServerManager::set_server_callbacks(ServerCallbacks callbacks)
{
    std::lock_guard<std::mutex> lock(mutex_);
    server_callbacks_ = std::move(callbacks);
}

bool AudioServerManager::ensure_running(uint16_t port, std::string &error)
{
    std::lock_guard<std::mutex> lock(mutex_);

    if (running_.load()) {
        if (requested_port_.load() == port)
            return true;
        // Port changed — signal the server thread to restart asynchronously.
        requested_port_.store(port);
        return true;
    }

    // Not running: start the server thread.
    requested_port_.store(port);
    stop_requested_.store(false);
    running_.store(true);
    server_thread_ =
        std::thread(&AudioServerManager::server_thread_proc, this);

    // Wait briefly for the thread to bind.
    for (int i = 0; i < 150; ++i) {
        if (bound_port_.load() == port)
            return true;
        if (!running_.load())
            break;
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }

    if (bound_port_.load() == port)
        return true;

    // Failed to bind — shut the thread down.
    stop_requested_.store(true);
    if (server_thread_.joinable())
        server_thread_.join();
    running_.store(false);
    bound_port_.store(0);
    error = "WebSocket listener could not bind to port " +
            std::to_string(port);
    return false;
}

void AudioServerManager::shutdown()
{
    std::lock_guard<std::mutex> lock(mutex_);
    stop_requested_.store(true);
    if (server_thread_.joinable())
        server_thread_.join();
    running_.store(false);
    bound_port_.store(0);
}

void AudioServerManager::server_thread_proc()
{
    while (!stop_requested_.load()) {
        const uint16_t port = requested_port_.load();
        uint16_t current_port = port;
        constexpr uint16_t kMaxPortScan = 100;
        bool bound = false;
        std::string last_error;

        // Attempt to bind, scanning upward when the port is in use.
        while (!stop_requested_.load()) {
            AudioWebSocketServer server;
            AudioWebSocketServer::ServerCallbacks cbs;
            {
                std::lock_guard<std::mutex> lock(mutex_);
                cbs = server_callbacks_;
            }

            const auto keep_running = [this, port]() {
                return !stop_requested_.load() &&
                       requested_port_.load() == port;
            };

            const auto user_on_listening = cbs.on_listening;
            cbs.on_listening = [this, current_port, user_on_listening]() {
                bound_port_.store(current_port);
                if (user_on_listening)
                    user_on_listening();
            };

            last_error.clear();
            const bool ran = server.run(
                current_port, keep_running, cbs, sources_, mutex_,
                last_error);

            bound_port_.store(0);

            if (stop_requested_.load())
                break;

            if (ran) {
                // Stopped because requested_port_ changed or stop requested.
                bound = true;
                break;
            }

            // Check for address-in-use to decide whether to scan.
            std::string lower = last_error;
            std::transform(lower.begin(), lower.end(), lower.begin(),
                           [](unsigned char c) { return std::tolower(c); });
            const bool addr_in_use =
                lower.find("address already in use") !=
                    std::string::npos ||
                lower.find("addrinuse") != std::string::npos ||
                lower.find("only one usage") != std::string::npos;

            if (!addr_in_use)
                break;
            if (current_port - port >= kMaxPortScan)
                break;
            if (current_port >= 65535)
                break;

            ++current_port;
        }

        if (stop_requested_.load())
            break;

        // If the port changed while we were running, loop and restart.
        if (requested_port_.load() != port)
            continue;

        // If we never bound and there was an error, retry after a delay.
        if (!bound && !last_error.empty()) {
            std::this_thread::sleep_for(std::chrono::milliseconds(500));
            continue;
        }

        // Unexpected stop — break out.
        break;
    }

    running_.store(false);
    bound_port_.store(0);
}

} // namespace ojowaptm
