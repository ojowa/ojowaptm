#include "audio_websocket_server.hpp"

#include <ojowaptm/protocol.hpp>
#include <websocketpp/config/asio_no_tls.hpp>
#include <websocketpp/server.hpp>

#include <algorithm>
#include <chrono>
#include <functional>
#include <memory>
#include <string>

namespace ojowaptm {
namespace {

using WebSocketServer = websocketpp::server<websocketpp::config::asio>;
using ConnectionHandle = websocketpp::connection_hdl;

bool same_connection(const ConnectionHandle &left,
                     const ConnectionHandle &right)
{
    return !left.owner_before(right) && !right.owner_before(left);
}

std::string remote_ip(const std::string &endpoint)
{
    const std::size_t port_separator = endpoint.rfind(':');
    std::string host = port_separator == std::string::npos
        ? endpoint
        : endpoint.substr(0, port_separator);
    if (host.size() >= 2 && host.front() == '[' && host.back() == ']')
        host = host.substr(1, host.size() - 2);
    return host.empty() ? "unknown" : host;
}

// Extract the source ID from a resource like "/audio?source=3".
// Returns 0 when no valid source parameter is present.
uint16_t extract_source_id(const std::string &resource)
{
    const std::size_t query_pos = resource.find('?');
    if (query_pos == std::string::npos)
        return 0;
    const std::string query = resource.substr(query_pos + 1);
    const std::size_t source_pos = query.find("source=");
    if (source_pos == std::string::npos)
        return 0;
    std::string value = query.substr(source_pos + 7);
    // Stop at '&' if other params follow.
    const std::size_t amp = value.find('&');
    if (amp != std::string::npos)
        value = value.substr(0, amp);
    try {
        const long parsed = std::stol(value);
        if (parsed < 1 || parsed > 65535)
            return 0;
        return static_cast<uint16_t>(parsed);
    } catch (...) {
        return 0;
    }
}

// Path is valid when it is exactly "/audio" or starts with "/audio?".
bool is_audio_path(const std::string &resource)
{
    return resource == "/audio" ||
           (resource.size() > 6 && resource.compare(0, 6, "/audio") == 0 &&
            resource[6] == '?');
}

} // namespace

bool AudioWebSocketServer::run(
    uint16_t port,
    const KeepRunning &keep_running,
    const ServerCallbacks &server_callbacks,
    SourceMap &sources,
    std::mutex &sources_mutex,
    std::string &error)
{
    WebSocketServer server;
    server.clear_access_channels(websocketpp::log::alevel::all);
    server.clear_error_channels(websocketpp::log::elevel::all);
    server.init_asio();
    server.set_reuse_addr(true);
    server.set_max_message_size(kSequenceSize + kMaxAudioPayloadSize);

    // Reverse lookup: connection handle -> source ID.
    std::map<ConnectionHandle, uint16_t, std::owner_less<ConnectionHandle>>
        connection_to_source;
    std::mutex connection_mutex;

    const auto release_connection = [&](ConnectionHandle handle) {
        uint16_t source_id = 0;
        {
            std::lock_guard<std::mutex> lock(connection_mutex);
            auto it = connection_to_source.find(handle);
            if (it == connection_to_source.end())
                return;
            source_id = it->second;
            connection_to_source.erase(it);
        }
        std::string disconnected_ip;
        {
            std::lock_guard<std::mutex> lock(sources_mutex);
            auto it = sources.find(source_id);
            if (it == sources.end())
                return;
            if (!it->second.connected)
                return;
            if (!same_connection(it->second.connection, handle))
                return;
            disconnected_ip = it->second.client_ip;
            it->second.connected = false;
            it->second.connection.reset();
            it->second.client_ip.clear();
            if (it->second.callbacks.on_client_state)
                it->second.callbacks.on_client_state(false, disconnected_ip);
        }
    };

    server.set_validate_handler([&](ConnectionHandle handle) {
        auto connection = server.get_con_from_hdl(handle);
        const std::string &resource = connection->get_resource();
        if (!is_audio_path(resource)) {
            connection->set_status(websocketpp::http::status_code::not_found);
            return false;
        }
        if (!offers_audio_websocket_subprotocol(
                connection->get_request_header("Sec-WebSocket-Protocol"))) {
            connection->set_status(websocketpp::http::status_code::bad_request);
            return false;
        }

        // Source ID: explicit ?source=N, default to 1 for backward compat.
        uint16_t source_id = extract_source_id(resource);
        if (source_id == 0)
            source_id = 1;

        {
            std::lock_guard<std::mutex> lock(sources_mutex);
            auto it = sources.find(source_id);
            if (it == sources.end()) {
                connection->set_status(
                    websocketpp::http::status_code::not_found);
                return false;
            }
            if (it->second.connected) {
                connection->set_status(
                    websocketpp::http::status_code::service_unavailable);
                return false;
            }

            websocketpp::lib::error_code ec;
            connection->select_subprotocol(kWebSocketSubprotocol, ec);
            if (ec) {
                connection->set_status(
                    websocketpp::http::status_code::bad_request);
                return false;
            }

            it->second.connected = true;
            it->second.connection = handle;
        }

        {
            std::lock_guard<std::mutex> lock(connection_mutex);
            connection_to_source[handle] = source_id;
        }
        return true;
    });

    server.set_open_handler([&](ConnectionHandle handle) {
        auto connection = server.get_con_from_hdl(handle);
        const std::string ip = remote_ip(connection->get_remote_endpoint());

        uint16_t source_id = 0;
        {
            std::lock_guard<std::mutex> lock(connection_mutex);
            auto it = connection_to_source.find(handle);
            if (it != connection_to_source.end())
                source_id = it->second;
        }
        if (source_id == 0)
            return;

        std::lock_guard<std::mutex> lock(sources_mutex);
        auto it = sources.find(source_id);
        if (it == sources.end())
            return;
        it->second.client_ip = ip;
        it->second.last_activity = std::chrono::steady_clock::now();
        if (it->second.callbacks.on_client_state)
            it->second.callbacks.on_client_state(true, ip);
    });

    server.set_fail_handler([&](ConnectionHandle handle) {
        release_connection(handle);
    });
    server.set_close_handler([&](ConnectionHandle handle) {
        release_connection(handle);
    });

    server.set_message_handler(
        [&](ConnectionHandle handle, WebSocketServer::message_ptr message) {
            // Resolve source ID for this connection.
            uint16_t source_id = 0;
            {
                std::lock_guard<std::mutex> lock(connection_mutex);
                auto it = connection_to_source.find(handle);
                if (it != connection_to_source.end())
                    source_id = it->second;
            }
            if (source_id == 0) {
                websocketpp::lib::error_code ec;
                server.close(handle, websocketpp::close::status::policy_violation,
                             "Unknown source", ec);
                return;
            }

            if (message->get_opcode() != websocketpp::frame::opcode::binary) {
                std::string protocol_error = "Audio messages must be binary";
                {
                    std::lock_guard<std::mutex> lock(sources_mutex);
                    auto it = sources.find(source_id);
                    if (it != sources.end() &&
                        it->second.callbacks.on_protocol_error)
                        it->second.callbacks.on_protocol_error(protocol_error);
                }
                websocketpp::lib::error_code ec;
                server.close(handle, websocketpp::close::status::protocol_error,
                             protocol_error, ec);
                return;
            }

            const std::string &payload = message->get_payload();
            AudioMessageView audio_message{};
            std::string message_error;
            const auto *bytes = reinterpret_cast<const uint8_t *>(payload.data());
            if (!decode_audio_message(bytes, payload.size(), audio_message,
                                      message_error)) {
                {
                    std::lock_guard<std::mutex> lock(sources_mutex);
                    auto it = sources.find(source_id);
                    if (it != sources.end() &&
                        it->second.callbacks.on_protocol_error)
                        it->second.callbacks.on_protocol_error(message_error);
                }
                websocketpp::lib::error_code ec;
                server.close(handle, websocketpp::close::status::protocol_error,
                             message_error, ec);
                return;
            }

            bool accepted = false;
            {
                std::lock_guard<std::mutex> lock(sources_mutex);
                auto it = sources.find(source_id);
                if (it != sources.end() &&
                    it->second.callbacks.on_audio_message) {
                    accepted = it->second.callbacks.on_audio_message(
                        audio_message.sequence, audio_message.pcm,
                        audio_message.pcm_size, message_error);
                    it->second.last_activity =
                        std::chrono::steady_clock::now();
                }
            }
            if (!accepted) {
                if (message_error.empty())
                    message_error = "Audio message rejected";
                {
                    std::lock_guard<std::mutex> lock(sources_mutex);
                    auto it = sources.find(source_id);
                    if (it != sources.end() &&
                        it->second.callbacks.on_protocol_error)
                        it->second.callbacks.on_protocol_error(message_error);
                }
                websocketpp::lib::error_code ec;
                server.close(handle, websocketpp::close::status::policy_violation,
                             message_error, ec);
                return;
            }

            const auto ack = encode_audio_ack(audio_message.sequence);
            const std::string ack_payload(
                reinterpret_cast<const char *>(ack.data()), ack.size());
            websocketpp::lib::error_code ec;
            server.send(handle, ack_payload, websocketpp::frame::opcode::binary, ec);
            if (ec) {
                websocketpp::lib::error_code close_error;
                server.close(handle, websocketpp::close::status::internal_endpoint_error,
                              "Failed to acknowledge audio", close_error);
                return;
            }
        });

    try {
        websocketpp::lib::error_code ec;
        server.listen(websocketpp::lib::asio::ip::tcp::v4(), port, ec);
        if (ec) {
            error = ec.message();
            return false;
        }
        server.start_accept(ec);
        if (ec) {
            error = ec.message();
            return false;
        }
        if (server_callbacks.on_listening)
            server_callbacks.on_listening();

        auto timer = std::make_shared<websocketpp::lib::asio::steady_timer>(
            server.get_io_service());
        auto schedule_check = std::make_shared<std::function<void()>>();
        auto last_metrics_update = std::chrono::steady_clock::now();
        *schedule_check = [&]() {
            timer->expires_from_now(std::chrono::milliseconds(100));
            timer->async_wait([&](const websocketpp::lib::error_code &timer_error) {
                if (timer_error)
                    return;
                if (!keep_running()) {
                    server.stop();
                    return;
                }
                const auto now = std::chrono::steady_clock::now();

                // Per-source idle timeout (10 s).
                std::vector<std::pair<uint16_t, ConnectionHandle>> timed_out;
                {
                    std::lock_guard<std::mutex> lock(sources_mutex);
                    for (auto &[id, entry] : sources) {
                        if (entry.connected &&
                            now - entry.last_activity >
                                std::chrono::seconds(10)) {
                            timed_out.emplace_back(id, entry.connection);
                        }
                    }
                }
                for (auto &[id, handle] : timed_out) {
                    websocketpp::lib::error_code close_error;
                    server.close(handle, websocketpp::close::status::going_away,
                                 "Audio connection timed out", close_error);
                }

                if (now - last_metrics_update >= std::chrono::seconds(1)) {
                    if (server_callbacks.on_metrics)
                        server_callbacks.on_metrics();
                    last_metrics_update = now;
                }
                (*schedule_check)();
            });
        };
        (*schedule_check)();
        server.run();
        *schedule_check = {};

        // Release any remaining connections.
        std::vector<ConnectionHandle> remaining;
        {
            std::lock_guard<std::mutex> lock(connection_mutex);
            for (auto &[handle, id] : connection_to_source)
                remaining.push_back(handle);
        }
        for (auto &handle : remaining)
            release_connection(handle);

        return true;
    } catch (const std::exception &exception) {
        error = exception.what();

        std::vector<ConnectionHandle> remaining;
        {
            std::lock_guard<std::mutex> lock(connection_mutex);
            for (auto &[handle, id] : connection_to_source)
                remaining.push_back(handle);
        }
        for (auto &handle : remaining)
            release_connection(handle);

        return false;
    }
}

} // namespace ojowaptm
