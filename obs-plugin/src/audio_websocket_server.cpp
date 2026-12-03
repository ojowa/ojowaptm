#include "audio_websocket_server.hpp"

#include <ojowaptm/protocol.hpp>
#include <websocketpp/config/asio_no_tls.hpp>
#include <websocketpp/server.hpp>

#include <chrono>
#include <functional>
#include <memory>
#include <string>

namespace ojowaptm {
namespace {

using WebSocketServer = websocketpp::server<websocketpp::config::asio>;
using ConnectionHandle = websocketpp::connection_hdl;

bool has_audio_subprotocol(const std::string &header)
{
    std::size_t start = 0;
    while (start < header.size()) {
        const std::size_t end = header.find(',', start);
        std::size_t token_start = start;
        std::size_t token_end = end == std::string::npos ? header.size() : end;
        while (token_start < token_end && header[token_start] == ' ')
            ++token_start;
        while (token_end > token_start && header[token_end - 1] == ' ')
            --token_end;
        if (header.compare(token_start, token_end - token_start,
                           kWebSocketSubprotocol) == 0)
            return true;
        if (end == std::string::npos)
            break;
        start = end + 1;
    }
    return false;
}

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

} // namespace

bool AudioWebSocketServer::run(
    uint16_t port,
    const KeepRunning &keep_running,
    const Callbacks &callbacks,
    std::string &error)
{
    WebSocketServer server;
    server.clear_access_channels(websocketpp::log::alevel::all);
    server.clear_error_channels(websocketpp::log::elevel::all);
    server.init_asio();
    server.set_reuse_addr(true);
    server.set_max_message_size(kSequenceSize + kMaxAudioPayloadSize);

    bool client_reserved = false;
    ConnectionHandle active_client;
    std::string active_ip;
    auto last_activity = std::chrono::steady_clock::now();

    const auto release_client = [&](ConnectionHandle handle) {
        if (!client_reserved || !same_connection(active_client, handle))
            return;
        client_reserved = false;
        const std::string disconnected_ip = active_ip;
        active_ip.clear();
        if (callbacks.on_client_state)
            callbacks.on_client_state(false, disconnected_ip);
    };

    server.set_validate_handler([&](ConnectionHandle handle) {
        auto connection = server.get_con_from_hdl(handle);
        if (connection->get_resource() != "/audio") {
            connection->set_status(websocketpp::http::status_code::not_found);
            return false;
        }
        if (!has_audio_subprotocol(
                connection->get_request_header("Sec-WebSocket-Protocol"))) {
            connection->set_status(websocketpp::http::status_code::bad_request);
            return false;
        }
        if (client_reserved) {
            connection->set_status(
                websocketpp::http::status_code::service_unavailable);
            return false;
        }

        websocketpp::lib::error_code ec;
        connection->select_subprotocol(kWebSocketSubprotocol, ec);
        if (ec) {
            connection->set_status(websocketpp::http::status_code::bad_request);
            return false;
        }
        client_reserved = true;
        active_client = handle;
        return true;
    });

    server.set_open_handler([&](ConnectionHandle handle) {
        auto connection = server.get_con_from_hdl(handle);
        active_ip = remote_ip(connection->get_remote_endpoint());
        last_activity = std::chrono::steady_clock::now();
        if (callbacks.on_client_state)
            callbacks.on_client_state(true, active_ip);
    });

    server.set_fail_handler([&](ConnectionHandle handle) {
        release_client(handle);
    });
    server.set_close_handler([&](ConnectionHandle handle) {
        release_client(handle);
    });

    server.set_message_handler(
        [&](ConnectionHandle handle, WebSocketServer::message_ptr message) {
            if (message->get_opcode() != websocketpp::frame::opcode::binary) {
                if (callbacks.on_protocol_error)
                    callbacks.on_protocol_error("Audio messages must be binary");
                websocketpp::lib::error_code ec;
                server.close(handle, websocketpp::close::status::protocol_error,
                              "Audio messages must be binary", ec);
                return;
            }

            const std::string &payload = message->get_payload();
            AudioMessageView audio_message{};
            std::string message_error;
            const auto *bytes = reinterpret_cast<const uint8_t *>(payload.data());
            if (!decode_audio_message(bytes, payload.size(), audio_message,
                                      message_error)) {
                if (callbacks.on_protocol_error)
                    callbacks.on_protocol_error(message_error);
                websocketpp::lib::error_code ec;
                server.close(handle, websocketpp::close::status::protocol_error,
                              message_error, ec);
                return;
            }
            if (!callbacks.on_audio_message ||
                !callbacks.on_audio_message(audio_message.sequence,
                                            audio_message.pcm,
                                            audio_message.pcm_size,
                                            message_error)) {
                if (callbacks.on_protocol_error)
                    callbacks.on_protocol_error(message_error);
                websocketpp::lib::error_code ec;
                server.close(handle, websocketpp::close::status::policy_violation,
                              message_error.empty() ? "Audio message rejected" :
                                  message_error,
                              ec);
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
            last_activity = std::chrono::steady_clock::now();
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
        if (callbacks.on_listening)
            callbacks.on_listening();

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
                if (client_reserved &&
                    now - last_activity > std::chrono::seconds(10)) {
                    websocketpp::lib::error_code close_error;
                    server.close(active_client,
                                 websocketpp::close::status::going_away,
                                 "Audio stream timed out", close_error);
                }
                if (now - last_metrics_update >= std::chrono::seconds(1)) {
                    if (callbacks.on_metrics)
                        callbacks.on_metrics();
                    last_metrics_update = now;
                }
                (*schedule_check)();
            });
        };
        (*schedule_check)();
        server.run();
        *schedule_check = {};
        if (client_reserved)
            release_client(active_client);
        return true;
    } catch (const std::exception &exception) {
        error = exception.what();
        if (client_reserved)
            release_client(active_client);
        return false;
    }
}

} // namespace ojowaptm
