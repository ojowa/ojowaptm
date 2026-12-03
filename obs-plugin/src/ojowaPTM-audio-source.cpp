#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0600
#endif

#ifdef _WIN32
# define _WIN32_WINNT 0x0600
# include <winsock2.h>
# include <ws2tcpip.h>
# include <iphlpapi.h>
# pragma comment(lib, "ws2_32.lib")
# pragma comment(lib, "iphlpapi.lib")
# define SOCK_ERRNO WSAGetLastError()
# define SOCK_EINTR WSAEINTR
# define SOCK_EWOULDBLOCK WSAEWOULDBLOCK
# define SOCK_EAGAIN WSAEWOULDBLOCK
# define SOCK_CLOSE closesocket
# ifndef ssize_t
#   define ssize_t int64_t
# endif
#else
# include <sys/socket.h>
# include <netinet/in.h>
# include <arpa/inet.h>
# include <unistd.h>
# include <fcntl.h>
# define SOCK_ERRNO errno
# define SOCK_EINTR EINTR
# define SOCK_EWOULDBLOCK EWOULDBLOCK
# define SOCK_EAGAIN EAGAIN
# define SOCK_CLOSE close
#endif

#include "ojowaPTM-audio-source.h"
#include "ojowaPTM-audio-conversion.h"
#include "ojowaPTM-protocol.h"
#include <obs-module.h>
#include <obs.h>
#include <media-io/audio-io.h>
#include <util/platform.h>
#include <util/base.h>
#include <util/dstr.h>
#include <util/threading.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cstring>
#include <cstdint>
#include <deque>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

// Required libobs module exports (obs_module_set_pointer / obs_module_ver).
OBS_DECLARE_MODULE()

static const uint16_t DEFAULT_OBS_PORT = 8765;
static const uint16_t DEFAULT_DISCOVERY_PORT = 8766;
static const char *OBS_SOURCE_ID = "ojowaptm_audio_source";
static const char *OBS_SOURCE_NAME = "ojowaPTM Microphone";

using namespace std::chrono_literals;

struct ojowaptm_audio_data {
    obs_source_t *source;
    std::thread *net_thread;
    std::thread *discovery_thread;
    std::atomic<bool> running{false};

    std::mutex queue_mutex;
    std::mutex settings_mutex;

    struct QueuedAudio {
        std::vector<int16_t> samples;
        std::size_t offset = 0;
        std::chrono::steady_clock::time_point received_at;
    };
    std::deque<QueuedAudio> pcm_queue;
    std::size_t queued_samples = 0;

    // Connection status tracking
    std::atomic<bool> client_connected{false};
    std::atomic<uint16_t> listen_port{DEFAULT_OBS_PORT};
    std::atomic<uint16_t> bound_listen_port{0};

    std::atomic<uint32_t> queue_depth_ms{0};
    std::atomic<uint32_t> queue_age_ms{0};
    std::atomic<uint64_t> dropped_frames{0};
    std::atomic<bool> unsupported_obs_format{false};
};

#ifdef _WIN32
using socket_t = SOCKET;
static const socket_t INVALID_SOCKET_T = INVALID_SOCKET;

static int set_nonblocking(SOCKET fd) {
    u_long nonblocking = 1;
    return ioctlsocket(fd, FIONBIO, &nonblocking);
}

static int socket_error()
{
    return WSAGetLastError();
}

static bool socket_would_block(int error)
{
    return error == WSAEWOULDBLOCK;
}

static int socket_select(socket_t fd, fd_set *read_fds, fd_set *write_fds,
                         timeval *timeout)
{
    UNUSED_PARAMETER(fd);
    return select(0, read_fds, write_fds, nullptr, timeout);
}

static int socket_recv(socket_t fd, char *buffer, int size)
{
    return recv(fd, buffer, size, 0);
}

static int socket_send(socket_t fd, const char *buffer, int size)
{
    return send(fd, buffer, size, 0);
}
#else
using socket_t = int;
static const socket_t INVALID_SOCKET_T = -1;

static int set_nonblocking(int fd) {
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags < 0) return -1;
    return fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

static int socket_error()
{
    return errno;
}

static bool socket_would_block(int error)
{
    return error == EWOULDBLOCK || error == EAGAIN;
}

static int socket_select(socket_t fd, fd_set *read_fds, fd_set *write_fds,
                         timeval *timeout)
{
    return select(fd + 1, read_fds, write_fds, nullptr, timeout);
}

static int socket_recv(socket_t fd, char *buffer, int size)
{
    return static_cast<int>(recv(fd, buffer, static_cast<std::size_t>(size), 0));
}

static int socket_send(socket_t fd, const char *buffer, int size)
{
    return static_cast<int>(send(fd, buffer, static_cast<std::size_t>(size), 0));
}
#endif

static bool send_all(socket_t fd, const uint8_t *bytes, std::size_t size,
                     const std::atomic<bool> &running)
{
    std::size_t offset = 0;
    while (offset < size && running.load()) {
        fd_set write_fds;
        FD_ZERO(&write_fds);
        FD_SET(fd, &write_fds);
        timeval timeout{};
        timeout.tv_sec = 0;
        timeout.tv_usec = 200000;

        const int ready = socket_select(fd, nullptr, &write_fds, &timeout);
        if (ready == 0)
            continue;
        if (ready < 0) {
            const int error = socket_error();
            if (error == SOCK_EINTR)
                continue;
            return false;
        }

        const int sent = socket_send(
            fd, reinterpret_cast<const char *>(bytes + offset),
            static_cast<int>(size - offset));
        if (sent > 0) {
            offset += static_cast<std::size_t>(sent);
            continue;
        }
        if (sent < 0 && socket_would_block(socket_error()))
            continue;
        return false;
    }
    return offset == size;
}

static bool send_control_frame(socket_t fd, ojowaptm::FrameType type,
                               uint32_t sequence,
                               const std::atomic<bool> &running)
{
    ojowaptm::FrameHeader header;
    header.type = type;
    header.sequence = sequence;
    std::array<uint8_t, ojowaptm::kHeaderSize> bytes{};
    ojowaptm::encode_header(header, bytes);
    return send_all(fd, bytes.data(), bytes.size(), running);
}

static void update_source_properties(ojowaptm_audio_data *data,
                                     const char *listener_status,
                                     const char *connection_status,
                                     const char *connected_ip,
                                     const char *listener_error)
{
    if (!data->source)
        return;

    std::lock_guard<std::mutex> lock(data->settings_mutex);
    obs_data_t *settings = obs_source_get_settings(data->source);
    obs_data_set_string(settings, "listener_status", listener_status);
    obs_data_set_string(settings, "connection_status", connection_status);
    obs_data_set_string(settings, "connected_ip", connected_ip);
    obs_data_set_string(settings, "listener_error", listener_error);
    obs_data_set_string(settings, "bound_port",
                        std::to_string(data->bound_listen_port.load()).c_str());
    obs_data_set_string(settings, "queue_depth_ms",
                        std::to_string(data->queue_depth_ms.load()).c_str());
    obs_data_set_string(settings, "queue_age_ms",
                        std::to_string(data->queue_age_ms.load()).c_str());
    obs_data_set_string(settings, "dropped_frames",
                        std::to_string(data->dropped_frames.load()).c_str());
    obs_data_set_string(
        settings, "audio_status",
        data->unsupported_obs_format.load()
            ? "OBS output must be 48 kHz and have at most 8 channels"
            : "s16le mono input at 48 kHz");
    obs_source_update(data->source, settings);
    obs_data_release(settings);
}

static bool enqueue_audio_frame(ojowaptm_audio_data *data,
                               const ojowaptm::Frame &frame)
{
    ojowaptm_audio_data::QueuedAudio queued;
    queued.samples.resize(frame.payload.size() / sizeof(int16_t));
    for (std::size_t i = 0; i < queued.samples.size(); ++i)
        queued.samples[i] =
            ojowaptm::decode_s16le_sample(frame.payload.data() + i * 2);
    queued.received_at = std::chrono::steady_clock::now();

    constexpr std::size_t max_queued_samples =
        ojowaptm::kSampleRate * 250 / 1000;
    std::lock_guard<std::mutex> lock(data->queue_mutex);
    while (!data->pcm_queue.empty() &&
           data->queued_samples + queued.samples.size() > max_queued_samples) {
        const auto remaining = data->pcm_queue.front().samples.size() -
                               data->pcm_queue.front().offset;
        data->queued_samples -= remaining;
        data->pcm_queue.pop_front();
        data->dropped_frames.fetch_add(1);
    }
    if (queued.samples.size() > max_queued_samples)
        return false;

    data->queued_samples += queued.samples.size();
    data->pcm_queue.push_back(std::move(queued));
    data->queue_depth_ms.store(static_cast<uint32_t>(
        data->queued_samples * 1000 / ojowaptm::kSampleRate));
    return true;
}

static void *net_thread_proc(void *param);
static std::string get_local_ip();

static socket_t open_tcp_listener(uint16_t port)
{
#ifdef _WIN32
    socket_t server_fd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (server_fd == INVALID_SOCKET)
        return INVALID_SOCKET_T;
#else
    socket_t server_fd = socket(AF_INET, SOCK_STREAM, 0);
    if (server_fd < 0)
        return INVALID_SOCKET_T;
#endif

    int option = 1;
    setsockopt(server_fd, SOL_SOCKET, SO_REUSEADDR,
               reinterpret_cast<const char *>(&option), sizeof(option));
    if (set_nonblocking(server_fd) < 0) {
        blog(LOG_ERROR, "ojowaPTM: failed to make listener nonblocking (err=%d)",
             socket_error());
        SOCK_CLOSE(server_fd);
        return INVALID_SOCKET_T;
    }

    sockaddr_in address{};
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = INADDR_ANY;
    address.sin_port = htons(port);
    if (bind(server_fd, reinterpret_cast<sockaddr *>(&address),
             sizeof(address)) < 0) {
        blog(LOG_ERROR, "ojowaPTM: bind failed on port %u (err=%d)",
             port, socket_error());
        SOCK_CLOSE(server_fd);
        return INVALID_SOCKET_T;
    }
    if (listen(server_fd, 1) < 0) {
        blog(LOG_ERROR, "ojowaPTM: listen failed on port %u (err=%d)",
             port, socket_error());
        SOCK_CLOSE(server_fd);
        return INVALID_SOCKET_T;
    }
    return server_fd;
}

static void *net_thread_proc(void *param) {
    ojowaptm_audio_data *data = static_cast<ojowaptm_audio_data *>(param);

#ifdef _WIN32
    WSADATA wsaData;
    if (WSAStartup(MAKEWORD(2, 2), &wsaData) != 0) {
        blog(LOG_ERROR, "ojowaPTM: WSAStartup failed (err=%d)", SOCK_ERRNO);
        update_source_properties(data, "Error", "Disconnected", "",
                                 "Winsock initialization failed");
        return nullptr;
    }
#endif

    socket_t server_fd = INVALID_SOCKET_T;
    uint16_t bound_port = 0;
    auto last_metrics_update = std::chrono::steady_clock::now();

    while (data->running.load()) {
        const uint16_t requested_port = data->listen_port.load();
        if (server_fd == INVALID_SOCKET_T || requested_port != bound_port) {
            if (server_fd != INVALID_SOCKET_T) {
                SOCK_CLOSE(server_fd);
                server_fd = INVALID_SOCKET_T;
            }
            bound_port = 0;
            data->bound_listen_port.store(0);
            update_source_properties(data, "Starting", "Disconnected", "", "");

            server_fd = open_tcp_listener(requested_port);
            if (server_fd == INVALID_SOCKET_T) {
                update_source_properties(data, "Error", "Disconnected", "",
                                         "Could not bind TCP listener; check port and firewall");
                std::this_thread::sleep_for(500ms);
                continue;
            }

            bound_port = requested_port;
            data->bound_listen_port.store(bound_port);
            blog(LOG_INFO, "ojowaPTM: listening on port %u", bound_port);
            const std::string local_ip = get_local_ip();
            blog(LOG_INFO, "ojowaPTM: OBS PC IP: %s", local_ip.c_str());
            update_source_properties(data, "Listening", "Disconnected", "", "");
        }

        fd_set read_fds;
        FD_ZERO(&read_fds);
        FD_SET(server_fd, &read_fds);
        timeval timeout{};
        timeout.tv_sec = 0;
        timeout.tv_usec = 200000;
        const int ready = socket_select(server_fd, &read_fds, nullptr, &timeout);
        if (ready < 0) {
            const int error = socket_error();
            if (error == SOCK_EINTR)
                continue;
            blog(LOG_ERROR, "ojowaPTM: listener select failed (err=%d)", error);
            SOCK_CLOSE(server_fd);
            server_fd = INVALID_SOCKET_T;
            bound_port = 0;
            data->bound_listen_port.store(0);
            update_source_properties(data, "Error", "Disconnected", "",
                                     "TCP listener select failed");
            continue;
        }
        if (ready == 0)
            continue;

        sockaddr_in client_address{};
#ifdef _WIN32
        int client_address_length = sizeof(client_address);
#else
        socklen_t client_address_length = sizeof(client_address);
#endif
        socket_t client_fd = accept(server_fd,
                                    reinterpret_cast<sockaddr *>(&client_address),
                                    &client_address_length);
        if (client_fd == INVALID_SOCKET_T) {
            const int error = socket_error();
            if (!socket_would_block(error) && error != SOCK_EINTR)
                blog(LOG_ERROR, "ojowaPTM: accept failed (err=%d)", error);
            continue;
        }
        if (set_nonblocking(client_fd) < 0) {
            blog(LOG_ERROR, "ojowaPTM: could not configure client socket (err=%d)",
                 socket_error());
            SOCK_CLOSE(client_fd);
            continue;
        }

        char client_ip[INET_ADDRSTRLEN] = "unknown";
        inet_ntop(AF_INET, &client_address.sin_addr, client_ip, sizeof(client_ip));
        data->client_connected.store(true);
        blog(LOG_INFO, "ojowaPTM: client connected from %s", client_ip);
        update_source_properties(data, "Listening", "Connected", client_ip, "");

        ojowaptm::FrameParser parser;
        uint32_t previous_sequence = 0;
        bool have_previous_sequence = false;
        bool protocol_error = false;
        char receive_buffer[4096];

        auto last_client_activity = std::chrono::steady_clock::now();
        while (data->running.load() && data->listen_port.load() == bound_port) {
            fd_set client_read_fds;
            FD_ZERO(&client_read_fds);
            FD_SET(client_fd, &client_read_fds);
            timeval client_timeout{};
            client_timeout.tv_sec = 0;
            client_timeout.tv_usec = 100000;
            const int client_ready = socket_select(
                client_fd, &client_read_fds, nullptr, &client_timeout);
            if (client_ready < 0) {
                const int error = socket_error();
                if (error == SOCK_EINTR)
                    continue;
                blog(LOG_ERROR, "ojowaPTM: client select failed (err=%d)", error);
                break;
            }
            if (client_ready == 0) {
                const auto now = std::chrono::steady_clock::now();
                if (now - last_client_activity > 10s) {
                    blog(LOG_INFO, "ojowaPTM: client %s timed out", client_ip);
                    break;
                }
                if (now - last_metrics_update >= 1s) {
                    update_source_properties(data, "Listening", "Connected",
                                             client_ip, "");
                    last_metrics_update = now;
                }
                continue;
            }

            const int received = socket_recv(client_fd, receive_buffer,
                                             sizeof(receive_buffer));
            if (received == 0) {
                blog(LOG_INFO, "ojowaPTM: client closed connection");
                break;
            }
            if (received < 0) {
                const int error = socket_error();
                if (socket_would_block(error) || error == SOCK_EINTR)
                    continue;
                blog(LOG_ERROR, "ojowaPTM: recv failed (err=%d)", error);
                break;
            }
            last_client_activity = std::chrono::steady_clock::now();

            std::string parse_error;
            if (!parser.append(reinterpret_cast<const uint8_t *>(receive_buffer),
                               static_cast<std::size_t>(received), parse_error)) {
                blog(LOG_WARNING, "ojowaPTM: invalid stream from %s: %s",
                     client_ip, parse_error.c_str());
                protocol_error = true;
                break;
            }

            while (data->running.load()) {
                ojowaptm::Frame frame;
                const auto result = parser.next(frame, parse_error);
                if (result == ojowaptm::ParseResult::NeedMoreData)
                    break;
                if (result == ojowaptm::ParseResult::Invalid) {
                    blog(LOG_WARNING, "ojowaPTM: invalid frame from %s: %s",
                         client_ip, parse_error.c_str());
                    protocol_error = true;
                    break;
                }

                if (frame.header.type == ojowaptm::FrameType::Ping) {
                    if (!send_control_frame(client_fd, ojowaptm::FrameType::Pong,
                                            frame.header.sequence,
                                            data->running)) {
                        blog(LOG_WARNING, "ojowaPTM: failed to send PONG to %s",
                             client_ip);
                        protocol_error = true;
                        break;
                    }
                    continue;
                }

                if (frame.header.type != ojowaptm::FrameType::Audio) {
                    blog(LOG_WARNING, "ojowaPTM: unexpected control frame from %s",
                         client_ip);
                    protocol_error = true;
                    break;
                }

                if (have_previous_sequence &&
                    frame.header.sequence != previous_sequence + 1) {
                    blog(LOG_WARNING,
                         "ojowaPTM: audio sequence discontinuity from %s "
                         "(expected %u, received %u)",
                         client_ip, previous_sequence + 1, frame.header.sequence);
                }
                previous_sequence = frame.header.sequence;
                have_previous_sequence = true;

                if (!enqueue_audio_frame(data, frame)) {
                    blog(LOG_WARNING, "ojowaPTM: audio frame rejected from %s",
                         client_ip);
                    protocol_error = true;
                    break;
                }
                if (!send_control_frame(client_fd, ojowaptm::FrameType::Ack,
                                        frame.header.sequence, data->running)) {
                    blog(LOG_WARNING, "ojowaPTM: failed to acknowledge frame to %s",
                         client_ip);
                    protocol_error = true;
                    break;
                }
            }
            if (protocol_error)
                break;
            const auto now = std::chrono::steady_clock::now();
            if (now - last_metrics_update >= 1s) {
                update_source_properties(data, "Listening", "Connected",
                                         client_ip, "");
                last_metrics_update = now;
            }
        }

        if (parser.has_pending_data() && !protocol_error && data->running.load())
            blog(LOG_WARNING, "ojowaPTM: client disconnected with an incomplete frame");

        SOCK_CLOSE(client_fd);
        data->client_connected.store(false);
        {
            std::lock_guard<std::mutex> lock(data->queue_mutex);
            data->pcm_queue.clear();
            data->queued_samples = 0;
            data->queue_depth_ms.store(0);
        }
        data->queue_age_ms.store(0);

        if (protocol_error)
            update_source_properties(data, "Listening", "Protocol error", client_ip,
                                     "Client sent an unsupported or malformed frame");
        else
            update_source_properties(data, "Listening", "Disconnected", "", "");
        blog(LOG_INFO, "ojowaPTM: client disconnected");
    }

    if (server_fd != INVALID_SOCKET_T)
        SOCK_CLOSE(server_fd);
    data->bound_listen_port.store(0);
    update_source_properties(data, "Stopped", "Disconnected", "", "");
#ifdef _WIN32
    WSACleanup();
#endif
    return nullptr;
}

// Discovery thread for auto-discovery by phone app
static void *discovery_thread_proc(void *param) {
    ojowaptm_audio_data *data = static_cast<ojowaptm_audio_data *>(param);

#ifdef _WIN32
    WSADATA wsaData;
    if (WSAStartup(MAKEWORD(2, 2), &wsaData) != 0) {
        blog(LOG_ERROR, "ojowaPTM: discovery WSAStartup failed (err=%d)", SOCK_ERRNO);
        return nullptr;
    }
#endif

#ifdef _WIN32
    SOCKET sockfd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
#else
    int sockfd = socket(AF_INET, SOCK_DGRAM, 0);
#endif

#ifdef _WIN32
    if (sockfd == INVALID_SOCKET) {
#else
    if (sockfd < 0) {
#endif
        blog(LOG_ERROR, "ojowaPTM: failed to create discovery socket (err=%d)", SOCK_ERRNO);
#ifdef _WIN32
        WSACleanup();
#endif
        return nullptr;
    }

    int opt = 1;
    setsockopt(sockfd, SOL_SOCKET, SO_REUSEADDR, (const char *)&opt, sizeof(opt));
    setsockopt(sockfd, SOL_SOCKET, SO_BROADCAST, (const char *)&opt, sizeof(opt));
    set_nonblocking(sockfd);

    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = INADDR_ANY;
    addr.sin_port = htons(DEFAULT_DISCOVERY_PORT);

    if (bind(sockfd, (sockaddr *)&addr, sizeof(addr)) < 0) {
        blog(LOG_ERROR, "ojowaPTM: discovery bind failed on port %d (err=%d)", DEFAULT_DISCOVERY_PORT, SOCK_ERRNO);
        SOCK_CLOSE(sockfd);
#ifdef _WIN32
        WSACleanup();
#endif
        return nullptr;
    }

    blog(LOG_INFO, "ojowaPTM: discovery listening on port %d", DEFAULT_DISCOVERY_PORT);

    const char *DISCOVERY_MAGIC = "OPTM_DISCOVER";
    fd_set readfds;
    timeval timeout;
    uint8_t buf[1024];

    while (data->running.load()) {
        FD_ZERO(&readfds);
        FD_SET(sockfd, &readfds);
        timeout.tv_sec = 0;
        timeout.tv_usec = 200000;

        int activity = select((int)sockfd + 1, &readfds, nullptr, nullptr, &timeout);
        if (activity < 0) {
            if (SOCK_ERRNO == SOCK_EINTR) continue;
            break;
        }
        if (activity == 0) continue;

        if (FD_ISSET(sockfd, &readfds)) {
            sockaddr_in client_addr{};
#ifdef _WIN32
            int client_addr_len = sizeof(sockaddr_in);
#else
            socklen_t client_addr_len = sizeof(sockaddr_in);
#endif
            ssize_t n = recvfrom(sockfd, reinterpret_cast<char *>(buf), sizeof(buf), 0,
                                 (sockaddr *)&client_addr, &client_addr_len);
            if (n <= 0) continue;

            // Check if it's a discovery request
            if (n >= (ssize_t)strlen(DISCOVERY_MAGIC) && 
                memcmp(buf, DISCOVERY_MAGIC, strlen(DISCOVERY_MAGIC)) == 0) {
                
                // Send discovery response with actual listen_port from data
                const uint16_t port = data->bound_listen_port.load();
                if (port == 0)
                    continue;
                std::string response = std::string("OPTM_DISC_RESP|") + 
                    std::to_string(port) + "|" + "OBS Studio";
                
                sendto(sockfd, response.c_str(), response.length(), 0,
                       (sockaddr *)&client_addr, sizeof(client_addr));
                blog(LOG_INFO, "ojowaPTM: discovery response sent to client");
            }
        }
    }

    SOCK_CLOSE(sockfd);
#ifdef _WIN32
    WSACleanup();
#endif
    return nullptr;
}

// Check if IP is a private LAN address (not virtual/VPN)
static bool is_lan_ip(const char* ip_str) {
    if (!ip_str) return false;
    int a, b, c, d;
    if (sscanf(ip_str, "%d.%d.%d.%d", &a, &b, &c, &d) != 4) return false;
    // 10.x.x.x
    if (a == 10) return true;
    // 192.168.x.x
    if (a == 192 && b == 168) return true;
    // 172.16.x.x - 172.31.x.x (but exclude common WSL2/Docker ranges)
    if (a == 172 && b >= 16 && b <= 31) {
        // Exclude common WSL2 ranges: 172.16-31.x.x where it's likely virtual
        // But still allow if it's the only option
        return true;
    }
    return false;
}

// Get local IP address of the machine (prefers LAN IPs over virtual/VPN)
static std::string get_local_ip() {
    std::string local_ip = "unknown";
    std::string fallback_ip = "unknown";
    
#ifdef _WIN32
    WSADATA wsaData;
    if (WSAStartup(MAKEWORD(2, 2), &wsaData) != 0) {
        return local_ip;
    }
    
    // Use GetAdaptersAddresses to enumerate all interfaces
    ULONG flags = GAA_FLAG_INCLUDE_PREFIX;
    ULONG family = AF_INET;
    ULONG buf_size = 15000;
    std::vector<char> buf(buf_size);
    
    IP_ADAPTER_ADDRESSES* adapters = reinterpret_cast<IP_ADAPTER_ADDRESSES*>(buf.data());
    DWORD result = GetAdaptersAddresses(family, flags, nullptr, adapters, &buf_size);
    
    if (result == ERROR_BUFFER_OVERFLOW) {
        buf.resize(buf_size);
        adapters = reinterpret_cast<IP_ADAPTER_ADDRESSES*>(buf.data());
        result = GetAdaptersAddresses(family, flags, nullptr, adapters, &buf_size);
    }
    
    if (result == NO_ERROR) {
        for (IP_ADAPTER_ADDRESSES* adapter = adapters; adapter != nullptr; adapter = adapter->Next) {
            // Skip loopback, tunnel, and virtual adapters
            if (adapter->IfType == IF_TYPE_SOFTWARE_LOOPBACK) continue;
            if (adapter->OperStatus != IfOperStatusUp) continue;
            
            // Skip common virtual adapter names
            std::wstring desc;
            if (adapter->FriendlyName) {
                desc = std::wstring(adapter->FriendlyName);
            }
            std::string name;
            if (adapter->AdapterName) {
                name = std::string(adapter->AdapterName);
            }
            if (desc.find(L"WSL") != std::wstring::npos) continue;
            if (desc.find(L"Docker") != std::wstring::npos) continue;
            if (desc.find(L"vEthernet") != std::wstring::npos) continue;
            if (desc.find(L"Hyper-V") != std::wstring::npos) continue;
            if (desc.find(L"VPN") != std::wstring::npos) continue;
            if (desc.find(L"Virtual") != std::wstring::npos) continue;
            if (name.find("WSL") != std::string::npos) continue;
            
            for (IP_ADAPTER_UNICAST_ADDRESS* ua = adapter->FirstUnicastAddress; ua != nullptr; ua = ua->Next) {
                if (ua->Address.lpSockaddr->sa_family == AF_INET) {
                    sockaddr_in* sin = reinterpret_cast<sockaddr_in*>(ua->Address.lpSockaddr);
                    char ip_str[INET_ADDRSTRLEN];
                    inet_ntop(AF_INET, &sin->sin_addr, ip_str, INET_ADDRSTRLEN);
                    
                    if (is_lan_ip(ip_str)) {
                        // Prefer non-WSL2 172.x ranges
                        int a, b, c, d;
                        sscanf(ip_str, "%d.%d.%d.%d", &a, &b, &c, &d);
                        if (!(a == 172 && b >= 24 && b <= 31)) { // Avoid 172.24-31.x.x (WSL2)
                            WSACleanup();
                            return std::string(ip_str);
                        }
                        fallback_ip = ip_str;
                    }
                }
            }
        }
    }
    
    // If we found a fallback LAN IP, use it
    if (fallback_ip != "unknown") {
        WSACleanup();
        return fallback_ip;
    }
    
    // Fallback to gethostbyname method
    char hostname[256];
    if (gethostname(hostname, sizeof(hostname)) == 0) {
        struct hostent *host = gethostbyname(hostname);
        if (host && host->h_addr_list[0]) {
            struct in_addr addr;
            memcpy(&addr, host->h_addr_list[0], sizeof(struct in_addr));
            char ip_str[INET_ADDRSTRLEN];
            inet_ntop(AF_INET, &addr, ip_str, INET_ADDRSTRLEN);
            local_ip = ip_str;
        }
    }
    WSACleanup();
#else
    int sockfd = socket(AF_INET, SOCK_DGRAM, 0);
    if (sockfd >= 0) {
        sockaddr_in serv{};
        serv.sin_family = AF_INET;
        serv.sin_addr.s_addr = inet_addr("8.8.8.8");
        serv.sin_port = htons(53);
        
        if (connect(sockfd, (struct sockaddr*)&serv, sizeof(serv)) == 0) {
            sockaddr_in name{};
            socklen_t namelen = sizeof(name);
            if (getsockname(sockfd, (struct sockaddr*)&name, &namelen) == 0) {
                char ip_str[INET_ADDRSTRLEN];
                inet_ntop(AF_INET, &name.sin_addr, ip_str, INET_ADDRSTRLEN);
                local_ip = ip_str;
            }
        }
        close(sockfd);
    }
#endif
    
    return local_ip;
}

static void *ojowaptm_audio_create(obs_data_t *settings, obs_source_t *source) {
    auto data = new ojowaptm_audio_data();
    data->source = source;
    data->running.store(true);

    obs_data_set_default_int(settings, "listen_port", DEFAULT_OBS_PORT);
    const long long configured_port = obs_data_get_int(settings, "listen_port");
    if (configured_port >= 1024 && configured_port <= 65535) {
        data->listen_port.store(static_cast<uint16_t>(configured_port));
    } else {
        data->listen_port.store(DEFAULT_OBS_PORT);
        blog(LOG_WARNING, "ojowaPTM: invalid configured port; using %u",
             DEFAULT_OBS_PORT);
    }

    std::string local_ip = get_local_ip();
    obs_data_set_string(settings, "obs_pc_ip", local_ip.c_str());
    obs_data_set_string(settings, "listener_status", "Starting");
    obs_data_set_string(settings, "connection_status", "Disconnected");
    obs_data_set_string(settings, "connected_ip", "");
    obs_data_set_string(settings, "listener_error", "");
    obs_data_set_string(settings, "bound_port", "0");
    obs_data_set_string(settings, "queue_depth_ms", "0");
    obs_data_set_string(settings, "queue_age_ms", "0");
    obs_data_set_string(settings, "dropped_frames", "0");
    obs_data_set_string(settings, "audio_status", "Waiting for audio");

    data->net_thread = new std::thread(net_thread_proc, data);
    data->discovery_thread = new std::thread(discovery_thread_proc, data);
    return data;
}

static void ojowaptm_audio_destroy(void *data) {
    auto *d = static_cast<ojowaptm_audio_data *>(data);
    d->running.store(false);
    if (d->net_thread) {
        d->net_thread->join();
        delete d->net_thread;
    }
    if (d->discovery_thread) {
        d->discovery_thread->join();
        delete d->discovery_thread;
    }
    delete d;
}

static bool ojowaptm_audio_render(void *data, uint64_t *ts_out,
                                   struct obs_source_audio_mix *audio_output,
                                   uint32_t mixers, size_t channels,
                                   size_t sample_rate) {
    auto *d = static_cast<ojowaptm_audio_data *>(data);
    if (channels == 0 || channels > MAX_AUDIO_CHANNELS ||
        sample_rate != ojowaptm::kSampleRate) {
        d->unsupported_obs_format.store(true);
        return false;
    }
    d->unsupported_obs_format.store(false);
    if (mixers == 0)
        return false;

    std::array<std::array<float, AUDIO_OUTPUT_FRAMES>, MAX_AUDIO_CHANNELS>
        output_samples{};
    std::size_t written_frames = 0;
    uint32_t queue_age_ms = 0;
    {
        std::lock_guard<std::mutex> lock(d->queue_mutex);
        while (written_frames < AUDIO_OUTPUT_FRAMES && !d->pcm_queue.empty()) {
            auto &queued = d->pcm_queue.front();
            if (written_frames == 0) {
                const auto age = std::chrono::steady_clock::now() -
                                 queued.received_at;
                queue_age_ms = static_cast<uint32_t>(
                    std::chrono::duration_cast<std::chrono::milliseconds>(age)
                        .count());
            }

            const std::size_t available = queued.samples.size() - queued.offset;
            const std::size_t count = (std::min)(
                available, AUDIO_OUTPUT_FRAMES - written_frames);
            std::array<float *, MAX_AUDIO_CHANNELS> channel_buffers{};
            for (std::size_t channel = 0; channel < channels; ++channel)
                channel_buffers[channel] =
                    output_samples[channel].data() + written_frames;
            ojowaptm::mono_s16_to_planar(
                queued.samples.data() + queued.offset, count,
                channel_buffers.data(), channels);

            queued.offset += count;
            written_frames += count;
            d->queued_samples -= count;
            if (queued.offset == queued.samples.size())
                d->pcm_queue.pop_front();
        }
        d->queue_depth_ms.store(static_cast<uint32_t>(
            d->queued_samples * 1000 / ojowaptm::kSampleRate));
    }

    d->queue_age_ms.store(queue_age_ms);
    if (written_frames == 0)
        return false;

    for (std::size_t mix = 0; mix < MAX_AUDIO_MIXES; ++mix) {
        if ((mixers & (1u << mix)) == 0)
            continue;
        for (std::size_t channel = 0; channel < channels; ++channel) {
            float *destination = audio_output->output[mix].data[channel];
            if (destination)
                std::copy(output_samples[channel].begin(),
                          output_samples[channel].end(), destination);
        }
    }

    if (ts_out)
        *ts_out = os_gettime_ns();
    return true;
}

static void ojowaptm_audio_update(void *data, obs_data_t *settings) {
    auto *d = static_cast<ojowaptm_audio_data *>(data);
    if (obs_data_has_user_value(settings, "listen_port")) {
        const long long port = obs_data_get_int(settings, "listen_port");
        if (port < 1024 || port > 65535) {
            blog(LOG_WARNING, "ojowaPTM: ignored invalid listen port %lld", port);
            return;
        }
        d->listen_port.store(static_cast<uint16_t>(port));
    }
}

static obs_properties_t *ojowaptm_audio_properties(void *data) {
    UNUSED_PARAMETER(data);
    obs_properties_t *props = obs_properties_create();
    
    // OBS PC IP address display (read-only)
    std::string local_ip = get_local_ip();
    obs_properties_add_text(props, "obs_pc_ip", "OBS PC IP Address", OBS_TEXT_INFO);
    
    obs_properties_add_text(props, "listener_status", "Listener Status", OBS_TEXT_INFO);
    obs_properties_add_text(props, "connection_status", "Connection Status", OBS_TEXT_INFO);
    obs_properties_add_text(props, "connected_ip", "Connected Phone IP", OBS_TEXT_INFO);
    obs_properties_add_text(props, "listener_error", "Listener Error", OBS_TEXT_INFO);
    obs_properties_add_text(props, "bound_port", "Active TCP Port", OBS_TEXT_INFO);
    obs_properties_add_text(props, "queue_depth_ms", "Audio Queue (ms)", OBS_TEXT_INFO);
    obs_properties_add_text(props, "queue_age_ms", "Oldest Audio (ms)", OBS_TEXT_INFO);
    obs_properties_add_text(props, "dropped_frames", "Dropped Audio Frames",
                            OBS_TEXT_INFO);
    obs_properties_add_text(props, "audio_status", "Audio Status", OBS_TEXT_INFO);
    obs_properties_add_int(props, "listen_port", "Listen Port", 1024, 65535, 1);
    obs_properties_add_text(props, "device_id", "Device ID", OBS_TEXT_DEFAULT);
    
    return props;
}

static const char *ojowaptm_audio_get_name(void *unused) {
    UNUSED_PARAMETER(unused);
    return OBS_SOURCE_NAME;
}

static obs_source_info ojowaptm_audio_source_info{};

static void initialize_source_info() {
    ojowaptm_audio_source_info.id = OBS_SOURCE_ID;
    ojowaptm_audio_source_info.type = OBS_SOURCE_TYPE_INPUT;
    ojowaptm_audio_source_info.output_flags = OBS_SOURCE_AUDIO;
    ojowaptm_audio_source_info.get_name = ojowaptm_audio_get_name;
    ojowaptm_audio_source_info.create = ojowaptm_audio_create;
    ojowaptm_audio_source_info.destroy = ojowaptm_audio_destroy;
    ojowaptm_audio_source_info.audio_render = ojowaptm_audio_render;
    ojowaptm_audio_source_info.get_properties = ojowaptm_audio_properties;
    ojowaptm_audio_source_info.update = ojowaptm_audio_update;
}

bool obs_module_load(void) {
    initialize_source_info();
    obs_register_source(&ojowaptm_audio_source_info);
    blog(LOG_INFO, "ojowaPTM OBS plugin loaded");
    return true;
}

void obs_module_unload(void) {
    blog(LOG_INFO, "ojowaPTM OBS plugin unloaded");
}

const char *obs_module_name(void) {
    return "ojowaPTM Microphone";
}

