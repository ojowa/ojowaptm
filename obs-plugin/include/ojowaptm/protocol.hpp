#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <string>

namespace ojowaptm {

constexpr char kWebSocketSubprotocol[] = "ojowaptm-audio-v1";
constexpr std::size_t kSequenceSize = 4;
constexpr std::size_t kAckSize = kSequenceSize;
constexpr std::size_t kMaxAudioPayloadSize = 8192;
constexpr uint32_t kSampleRate = 48000;
constexpr uint16_t kChannels = 1;
constexpr uint16_t kBitDepth = 16;

struct AudioMessageView {
    uint32_t sequence;
    const uint8_t *pcm;
    std::size_t pcm_size;
};

inline uint32_t read_u32_le(const uint8_t *bytes)
{
    return static_cast<uint32_t>(bytes[0]) |
           (static_cast<uint32_t>(bytes[1]) << 8) |
           (static_cast<uint32_t>(bytes[2]) << 16) |
           (static_cast<uint32_t>(bytes[3]) << 24);
}

inline void write_u32_le(uint8_t *bytes, uint32_t value)
{
    bytes[0] = static_cast<uint8_t>(value & 0xFF);
    bytes[1] = static_cast<uint8_t>((value >> 8) & 0xFF);
    bytes[2] = static_cast<uint8_t>((value >> 16) & 0xFF);
    bytes[3] = static_cast<uint8_t>((value >> 24) & 0xFF);
}

inline bool offers_audio_websocket_subprotocol(const std::string &header)
{
    std::size_t start = 0;
    while (start < header.size()) {
        const std::size_t end = header.find(',', start);
        std::size_t token_start = start;
        std::size_t token_end = end == std::string::npos ? header.size() : end;
        while (token_start < token_end &&
               (header[token_start] == ' ' || header[token_start] == '\t'))
            ++token_start;
        while (token_end > token_start &&
               (header[token_end - 1] == ' ' || header[token_end - 1] == '\t'))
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

inline bool decode_audio_message(const uint8_t *bytes, std::size_t size,
                                 AudioMessageView &message,
                                 std::string &error)
{
    if (!bytes || size < kSequenceSize + sizeof(int16_t)) {
        error = "Audio message must contain a sequence and PCM samples";
        return false;
    }

    const std::size_t pcm_size = size - kSequenceSize;
    if (pcm_size > kMaxAudioPayloadSize) {
        error = "Audio message exceeds the PCM payload limit";
        return false;
    }
    if ((pcm_size & 1) != 0) {
        error = "Audio message contains an incomplete PCM sample";
        return false;
    }

    message.sequence = read_u32_le(bytes);
    message.pcm = bytes + kSequenceSize;
    message.pcm_size = pcm_size;
    return true;
}

inline std::array<uint8_t, kAckSize> encode_audio_ack(uint32_t sequence)
{
    std::array<uint8_t, kAckSize> bytes{};
    write_u32_le(bytes.data(), sequence);
    return bytes;
}

} // namespace ojowaptm
