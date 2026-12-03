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
# define SOCK_CLOSE close
#endif

#include "ojowaPTM-audio-source.h"
#include "audio_websocket_server.hpp"
#include <ojowaptm/audio_conversion.hpp>
#include <ojowaptm/jitter_buffer.hpp>
#include <ojowaptm/protocol.hpp>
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
#include <memory>
#include <string>
#include <thread>
#include <utility>
#include <vector>

// Required libobs module exports (obs_module_set_pointer / obs_module_ver).
OBS_DECLARE_MODULE()

static const uint16_t DEFAULT_OBS_PORT = 4455;
static const uint16_t DEFAULT_DISCOVERY_PORT = 8766;
static const char *OBS_SOURCE_ID = "ojowaptm_audio_source";
static const char *OBS_SOURCE_NAME = "ojowaPTM Microphone";

using namespace std::chrono_literals;

struct ojowaptm_audio_data {
    obs_source_t *source;
    std::thread *net_thread;
    std::thread *discovery_thread;
    std::atomic<bool> running{false};

    ojowaptm::PcmJitterBuffer audio_buffer;

    // Connection status tracking
    std::atomic<bool> client_connected{false};
    std::atomic<uint16_t> listen_port{DEFAULT_OBS_PORT};
    std::atomic<uint16_t> bound_listen_port{0};

    std::atomic<bool> unsupported_obs_format{false};
    std::atomic<bool> has_audio_frames{false};
    std::atomic<float> input_rms_level{0.0f};
    std::atomic<bool> has_rendered_audio{false};
    std::atomic<float> output_rms_level{0.0f};
};

struct source_property_update {
    obs_source_t *source;
    std::string listener_status;
    std::string connection_status;
    std::string connected_ip;
    std::string listener_error;
    uint16_t bound_port;
    uint32_t queue_depth_ms;
    uint32_t queue_age_ms;
    uint64_t dropped_frames;
    std::string audio_status;
};

#ifdef _WIN32
static int set_nonblocking(SOCKET fd) {
    u_long nonblocking = 1;
    return ioctlsocket(fd, FIONBIO, &nonblocking);
}
#else
static int set_nonblocking(int fd) {
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags < 0) return -1;
    return fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}
#endif

static void apply_source_properties(void *param)
{
    std::unique_ptr<source_property_update> update(
        static_cast<source_property_update *>(param));
    obs_data_t *settings = obs_source_get_settings(update->source);
    obs_data_set_string(settings, "listener_status",
                        update->listener_status.c_str());
    obs_data_set_string(settings, "connection_status",
                        update->connection_status.c_str());
    obs_data_set_string(settings, "connected_ip", update->connected_ip.c_str());
    obs_data_set_string(settings, "listener_error",
                        update->listener_error.c_str());
    obs_data_set_string(settings, "bound_port",
                        std::to_string(update->bound_port).c_str());
    obs_data_set_string(settings, "queue_depth_ms",
                        std::to_string(update->queue_depth_ms).c_str());
    obs_data_set_string(settings, "queue_age_ms",
                        std::to_string(update->queue_age_ms).c_str());
    obs_data_set_string(settings, "dropped_frames",
                        std::to_string(update->dropped_frames).c_str());
    obs_data_set_string(settings, "audio_status", update->audio_status.c_str());
    obs_source_update(update->source, settings);
    obs_data_release(settings);
    obs_source_release(update->source);
}

static void update_source_properties(ojowaptm_audio_data *data,
                                     const std::string &listener_status,
                                     const std::string &connection_status,
                                     const std::string &connected_ip,
                                     const std::string &listener_error)
{
    if (!data->source)
        return;

    auto update = std::make_unique<source_property_update>();
    update->source = obs_source_get_ref(data->source);
    if (!update->source)
        return;
    update->listener_status = listener_status;
    update->connection_status = connection_status;
    update->connected_ip = connected_ip;
    update->listener_error = listener_error;
    update->bound_port = data->bound_listen_port.load();
    update->queue_depth_ms = data->audio_buffer.depth_ms();
    update->queue_age_ms = data->audio_buffer.age_ms();
    update->dropped_frames = data->audio_buffer.dropped_frames();
    if (data->unsupported_obs_format.load()) {
        update->audio_status =
            "OBS output must be 48 kHz and have at most 8 channels";
    } else if (!data->has_audio_frames.load()) {
        update->audio_status = "Waiting for audio";
    } else {
        const float input_level = data->input_rms_level.load();
        if (input_level < 0.001f) {
            update->audio_status = "Audio received; input is silent";
        } else if (!data->has_rendered_audio.load()) {
            update->audio_status =
                "Signal received; source is not rendering in OBS";
        } else if (data->output_rms_level.load() < 0.001f) {
            update->audio_status = "Signal received; OBS output is silent";
        } else {
            update->audio_status =
                "Signal rendered; input/output RMS " +
                std::to_string(static_cast<int>(input_level * 100.0f)) + "%/" +
                std::to_string(static_cast<int>(
                    data->output_rms_level.load() * 100.0f)) + "%";
        }
    }

    if (obs_in_task_thread(OBS_TASK_UI)) {
        apply_source_properties(update.release());
    } else {
        obs_queue_task(OBS_TASK_UI, apply_source_properties, update.release(),
                       false);
    }
}

static bool enqueue_audio_message(ojowaptm_audio_data *data,
                                  const uint8_t *pcm, std::size_t pcm_size)
{
    if (!pcm || pcm_size == 0 || (pcm_size & 1) != 0)
        return false;
    std::vector<int16_t> samples(pcm_size / sizeof(int16_t));
    for (std::size_t i = 0; i < samples.size(); ++i)
        samples[i] =
            ojowaptm::decode_s16le_sample(pcm + i * 2);
    const float input_level =
        ojowaptm::s16_rms_level(samples.data(), samples.size());
    if (!data->audio_buffer.enqueue(std::move(samples)))
        return false;
    data->input_rms_level.store(input_level);
    data->has_audio_frames.store(true);
    return true;
}

static void *net_thread_proc(void *param);
static std::string get_local_ip();

static void *net_thread_proc(void *param) {
    auto *data = static_cast<ojowaptm_audio_data *>(param);

    while (data->running.load()) {
        const uint16_t requested_port = data->listen_port.load();
        data->bound_listen_port.store(0);
        update_source_properties(data, "Starting", "Disconnected", "", "");
        blog(LOG_INFO, "ojowaPTM: starting WebSocket listener on port %u",
             requested_port);

        std::string connected_ip;
        std::string protocol_error;
        ojowaptm::AudioWebSocketServer::Callbacks callbacks;
        callbacks.on_listening = [data, requested_port]() {
            data->bound_listen_port.store(requested_port);
            const std::string local_ip = get_local_ip();
            blog(LOG_INFO, "ojowaPTM: WebSocket listening on %u; OBS PC IP: %s",
                 requested_port, local_ip.c_str());
            update_source_properties(data, "Listening", "Disconnected", "", "");
        };
        callbacks.on_audio_message = [data](
            uint32_t sequence, const uint8_t *pcm, std::size_t pcm_size,
            std::string &error) {
            UNUSED_PARAMETER(sequence);
            if (enqueue_audio_message(data, pcm, pcm_size))
                return true;
            error = "Audio message could not be queued";
            return false;
        };
        callbacks.on_client_state = [data, &connected_ip, &protocol_error](
            bool connected, const std::string &ip) {
            data->client_connected.store(connected);
            if (connected) {
                connected_ip = ip;
                protocol_error.clear();
                data->has_audio_frames.store(false);
                data->input_rms_level.store(0.0f);
                data->has_rendered_audio.store(false);
                data->output_rms_level.store(0.0f);
                blog(LOG_INFO, "ojowaPTM: WebSocket client connected from %s",
                     ip.c_str());
                update_source_properties(data, "Listening", "Connected", ip, "");
                return;
            }

            data->audio_buffer.clear();
            data->has_audio_frames.store(false);
            data->input_rms_level.store(0.0f);
            data->has_rendered_audio.store(false);
            data->output_rms_level.store(0.0f);
            update_source_properties(
                data, "Listening",
                protocol_error.empty() ? "Disconnected" : "Protocol error",
                !protocol_error.empty() ? ip : "",
                protocol_error.empty() ? "" :
                    "Invalid WebSocket audio message: " + protocol_error);
            connected_ip.clear();
            blog(LOG_INFO, "ojowaPTM: WebSocket client disconnected");
        };
        callbacks.on_protocol_error = [data, &connected_ip, &protocol_error](
            const std::string &error) {
            protocol_error = error;
            update_source_properties(
                data, "Listening", "Protocol error", connected_ip,
                "Invalid WebSocket audio message: " + error);
        };
        callbacks.on_metrics = [data, &connected_ip, &protocol_error]() {
            update_source_properties(
                data, "Listening",
                !protocol_error.empty() ? "Protocol error" :
                    (data->client_connected.load() ? "Connected" : "Disconnected"),
                connected_ip,
                protocol_error.empty() ? "" :
                    "Invalid WebSocket audio message: " + protocol_error);
        };

        ojowaptm::AudioWebSocketServer server;
        std::string listener_error;
        const bool ran = server.run(
            requested_port,
            [data, requested_port]() {
                return data->running.load() &&
                    data->listen_port.load() == requested_port;
            },
            callbacks,
            listener_error);

        data->bound_listen_port.store(0);
        if (!data->running.load())
            break;
        if (data->listen_port.load() != requested_port)
            continue;

        if (!ran) {
            if (listener_error.empty())
                listener_error = "WebSocket listener could not start";
            blog(LOG_ERROR, "ojowaPTM: WebSocket listener failed: %s",
                 listener_error.c_str());
            update_source_properties(data, "Error", "Disconnected", "",
                                     "Could not bind WebSocket listener: " +
                                         listener_error);
            std::this_thread::sleep_for(500ms);
        } else {
            listener_error = "WebSocket listener stopped unexpectedly";
            blog(LOG_WARNING, "ojowaPTM: %s", listener_error.c_str());
            update_source_properties(data, "Error", "Disconnected", "",
                                     listener_error);
            std::this_thread::sleep_for(500ms);
        }
    }

    data->bound_listen_port.store(0);
    update_source_properties(data, "Stopped", "Disconnected", "", "");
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
    std::array<float *, MAX_AUDIO_CHANNELS> channel_buffers{};
    for (std::size_t channel = 0; channel < channels; ++channel)
        channel_buffers[channel] = output_samples[channel].data();
    d->audio_buffer.read(channel_buffers.data(), AUDIO_OUTPUT_FRAMES, channels);

    double output_sum_squares = 0.0;
    for (std::size_t channel = 0; channel < channels; ++channel) {
        for (std::size_t frame = 0; frame < AUDIO_OUTPUT_FRAMES; ++frame) {
            const double sample = output_samples[channel][frame];
            output_sum_squares += sample * sample;
        }
    }
    d->output_rms_level.store(static_cast<float>(std::sqrt(
        output_sum_squares / (AUDIO_OUTPUT_FRAMES * channels))));
    d->has_rendered_audio.store(true);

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
    obs_properties_add_text(props, "bound_port", "Active WebSocket Port", OBS_TEXT_INFO);
    obs_properties_add_text(props, "queue_depth_ms", "Audio Queue (ms)", OBS_TEXT_INFO);
    obs_properties_add_text(props, "queue_age_ms", "Oldest Audio (ms)", OBS_TEXT_INFO);
    obs_properties_add_text(props, "dropped_frames", "Dropped Audio Frames",
                            OBS_TEXT_INFO);
    obs_properties_add_text(props, "audio_status", "Audio Status", OBS_TEXT_INFO);
    obs_properties_add_int(props, "listen_port", "WebSocket Listen Port", 1024, 65535, 1);
    obs_properties_add_text(
        props, "port_hint",
        "Port 4455 can conflict with OBS WebSocket. Change this port if the listener cannot bind.",
        OBS_TEXT_INFO);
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

