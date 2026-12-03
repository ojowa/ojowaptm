#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace ojowaptm {

constexpr std::size_t kHeaderSize = 24;
constexpr std::size_t kMaxAudioPayloadSize = 8192;
constexpr std::size_t kMaxBufferedSize = kHeaderSize + kMaxAudioPayloadSize + 4096;
constexpr uint8_t kProtocolVersion = 1;
constexpr uint32_t kSampleRate = 48000;
constexpr uint16_t kChannels = 1;
constexpr uint16_t kBitDepth = 16;

enum class FrameType : uint8_t {
    Audio = 1,
    Ping = 2,
    Ack = 3,
    Pong = 4,
};

struct FrameHeader {
    FrameType type = FrameType::Audio;
    uint32_t sequence = 0;
    uint32_t payload_size = 0;
    uint32_t sample_rate = 0;
    uint16_t channels = 0;
    uint16_t bit_depth = 0;
};

struct Frame {
    FrameHeader header;
    std::vector<uint8_t> payload;
};

enum class ParseResult {
    NeedMoreData,
    FrameReady,
    Invalid,
};

inline uint16_t read_u16_le(const uint8_t *p)
{
    return static_cast<uint16_t>(p[0]) |
           (static_cast<uint16_t>(p[1]) << 8);
}

inline uint32_t read_u32_le(const uint8_t *p)
{
    return static_cast<uint32_t>(p[0]) |
           (static_cast<uint32_t>(p[1]) << 8) |
           (static_cast<uint32_t>(p[2]) << 16) |
           (static_cast<uint32_t>(p[3]) << 24);
}

inline void write_u16_le(uint8_t *p, uint16_t value)
{
    p[0] = static_cast<uint8_t>(value & 0xFF);
    p[1] = static_cast<uint8_t>((value >> 8) & 0xFF);
}

inline void write_u32_le(uint8_t *p, uint32_t value)
{
    p[0] = static_cast<uint8_t>(value & 0xFF);
    p[1] = static_cast<uint8_t>((value >> 8) & 0xFF);
    p[2] = static_cast<uint8_t>((value >> 16) & 0xFF);
    p[3] = static_cast<uint8_t>((value >> 24) & 0xFF);
}

inline void encode_header(const FrameHeader &header,
                          std::array<uint8_t, kHeaderSize> &bytes)
{
    bytes.fill(0);
    bytes[0] = 'O';
    bytes[1] = 'P';
    bytes[2] = 'T';
    bytes[3] = 'M';
    bytes[4] = kProtocolVersion;
    bytes[5] = static_cast<uint8_t>(header.type);
    write_u16_le(bytes.data() + 6, static_cast<uint16_t>(kHeaderSize));
    write_u32_le(bytes.data() + 8, header.sequence);
    write_u32_le(bytes.data() + 12, header.payload_size);
    write_u32_le(bytes.data() + 16, header.sample_rate);
    write_u16_le(bytes.data() + 20, header.channels);
    write_u16_le(bytes.data() + 22, header.bit_depth);
}

inline bool decode_header(const uint8_t *bytes, FrameHeader &header,
                          std::string &error)
{
    if (bytes[0] != 'O' || bytes[1] != 'P' ||
        bytes[2] != 'T' || bytes[3] != 'M') {
        error = "Invalid frame magic";
        return false;
    }
    if (bytes[4] != kProtocolVersion) {
        error = "Unsupported protocol version";
        return false;
    }
    if (read_u16_le(bytes + 6) != kHeaderSize) {
        error = "Invalid frame header size";
        return false;
    }

    switch (bytes[5]) {
    case static_cast<uint8_t>(FrameType::Audio):
        header.type = FrameType::Audio;
        break;
    case static_cast<uint8_t>(FrameType::Ping):
        header.type = FrameType::Ping;
        break;
    case static_cast<uint8_t>(FrameType::Ack):
        header.type = FrameType::Ack;
        break;
    case static_cast<uint8_t>(FrameType::Pong):
        header.type = FrameType::Pong;
        break;
    default:
        error = "Unsupported frame type";
        return false;
    }

    header.sequence = read_u32_le(bytes + 8);
    header.payload_size = read_u32_le(bytes + 12);
    header.sample_rate = read_u32_le(bytes + 16);
    header.channels = read_u16_le(bytes + 20);
    header.bit_depth = read_u16_le(bytes + 22);

    if (header.payload_size > kMaxAudioPayloadSize) {
        error = "Frame payload exceeds maximum size";
        return false;
    }

    if (header.type == FrameType::Audio) {
        if (header.payload_size == 0 || (header.payload_size % 2) != 0) {
            error = "Invalid audio payload size";
            return false;
        }
        if (header.sample_rate != kSampleRate ||
            header.channels != kChannels ||
            header.bit_depth != kBitDepth) {
            error = "Unsupported audio format";
            return false;
        }
    } else if (header.payload_size != 0 || header.sample_rate != 0 ||
               header.channels != 0 || header.bit_depth != 0) {
        error = "Control frame contains audio fields or payload";
        return false;
    }
    return true;
}

class FrameParser {
public:
    bool append(const uint8_t *bytes, std::size_t size, std::string &error)
    {
        if (size > kMaxBufferedSize - buffer_.size()) {
            error = "TCP receive buffer exceeds maximum size";
            return false;
        }
        buffer_.insert(buffer_.end(), bytes, bytes + size);
        return true;
    }

    ParseResult next(Frame &frame, std::string &error)
    {
        if (buffer_.size() < kHeaderSize)
            return ParseResult::NeedMoreData;

        FrameHeader header;
        if (!decode_header(buffer_.data(), header, error))
            return ParseResult::Invalid;

        const std::size_t frame_size = kHeaderSize + header.payload_size;
        if (buffer_.size() < frame_size)
            return ParseResult::NeedMoreData;

        frame.header = header;
        frame.payload.assign(buffer_.begin() + kHeaderSize,
                             buffer_.begin() + frame_size);
        buffer_.erase(buffer_.begin(), buffer_.begin() + frame_size);
        return ParseResult::FrameReady;
    }

    bool has_pending_data() const
    {
        return !buffer_.empty();
    }

private:
    std::vector<uint8_t> buffer_;
};

} // namespace ojowaptm
