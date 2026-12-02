#include "../src/ojowaPTM-protocol.h"

#include <cstdlib>
#include <iostream>
#include <vector>

using namespace ojowaptm;

static void require(bool condition, const char *message)
{
    if (!condition) {
        std::cerr << "FAILED: " << message << '\n';
        std::exit(1);
    }
}

static std::vector<uint8_t> make_audio_frame(uint32_t sequence,
                                             const std::vector<uint8_t> &payload)
{
    FrameHeader header;
    header.type = FrameType::Audio;
    header.sequence = sequence;
    header.payload_size = static_cast<uint32_t>(payload.size());
    header.sample_rate = kSampleRate;
    header.channels = kChannels;
    header.bit_depth = kBitDepth;

    std::array<uint8_t, kHeaderSize> encoded{};
    encode_header(header, encoded);

    std::vector<uint8_t> frame(encoded.begin(), encoded.end());
    frame.insert(frame.end(), payload.begin(), payload.end());
    return frame;
}

static void test_header_wire_bytes()
{
    const auto bytes = make_audio_frame(0x12345678, {0x34, 0x12});
    const uint8_t expected[] = {
        'O', 'P', 'T', 'M', 1, 1, 24, 0,
        0x78, 0x56, 0x34, 0x12, 2, 0, 0, 0,
        0x80, 0xBB, 0, 0, 1, 0, 16, 0,
        0x34, 0x12,
    };
    require(bytes.size() == sizeof(expected), "golden frame size");
    for (std::size_t i = 0; i < bytes.size(); ++i)
        require(bytes[i] == expected[i], "golden frame bytes");
}

static void test_fragmented_frame()
{
    const auto bytes = make_audio_frame(7, {1, 2, 3, 4});
    FrameParser parser;
    Frame frame;
    std::string error;

    for (std::size_t i = 0; i + 1 < bytes.size(); ++i) {
        require(parser.append(&bytes[i], 1, error), "append partial frame");
        require(parser.next(frame, error) == ParseResult::NeedMoreData,
                "partial frame waits for remaining bytes");
    }
    require(parser.append(&bytes.back(), 1, error), "append final byte");
    require(parser.next(frame, error) == ParseResult::FrameReady,
            "completed frame is returned");
    require(frame.header.sequence == 7, "sequence is decoded");
    require(frame.payload == std::vector<uint8_t>({1, 2, 3, 4}),
            "payload is decoded");
    require(!parser.has_pending_data(), "parser has no trailing bytes");
}

static void test_coalesced_frames()
{
    auto bytes = make_audio_frame(1, {1, 2});
    const auto second = make_audio_frame(2, {3, 4, 5, 6});
    bytes.insert(bytes.end(), second.begin(), second.end());

    FrameParser parser;
    Frame frame;
    std::string error;
    require(parser.append(bytes.data(), bytes.size(), error),
            "append coalesced frames");
    require(parser.next(frame, error) == ParseResult::FrameReady &&
                frame.header.sequence == 1,
            "first coalesced frame is returned");
    require(parser.next(frame, error) == ParseResult::FrameReady &&
                frame.header.sequence == 2,
            "second coalesced frame is returned");
    require(parser.next(frame, error) == ParseResult::NeedMoreData,
            "parser waits after complete coalesced frames");
}

static void test_rejects_bad_headers()
{
    auto bytes = make_audio_frame(1, {1, 2});
    FrameParser parser;
    Frame frame;
    std::string error;

    bytes[0] = 'X';
    require(parser.append(bytes.data(), bytes.size(), error), "append bad magic");
    require(parser.next(frame, error) == ParseResult::Invalid,
            "bad magic is rejected");

    FrameHeader oversized;
    oversized.type = FrameType::Audio;
    oversized.payload_size = static_cast<uint32_t>(kMaxAudioPayloadSize + 2);
    oversized.sample_rate = kSampleRate;
    oversized.channels = kChannels;
    oversized.bit_depth = kBitDepth;
    std::array<uint8_t, kHeaderSize> encoded{};
    encode_header(oversized, encoded);
    write_u32_le(encoded.data() + 12, static_cast<uint32_t>(kMaxAudioPayloadSize + 2));

    FrameParser oversized_parser;
    require(oversized_parser.append(encoded.data(), encoded.size(), error),
            "append oversized header");
    require(oversized_parser.next(frame, error) == ParseResult::Invalid,
            "oversized payload is rejected before allocation");

    auto invalid_version = make_audio_frame(2, {1, 2});
    invalid_version[4] = 2;
    FrameParser version_parser;
    require(version_parser.append(invalid_version.data(), invalid_version.size(),
                                  error),
            "append unsupported version");
    require(version_parser.next(frame, error) == ParseResult::Invalid,
            "unsupported version is rejected");

    FrameHeader odd_payload;
    odd_payload.type = FrameType::Audio;
    odd_payload.payload_size = 3;
    odd_payload.sample_rate = kSampleRate;
    odd_payload.channels = kChannels;
    odd_payload.bit_depth = kBitDepth;
    encode_header(odd_payload, encoded);
    FrameParser odd_payload_parser;
    require(odd_payload_parser.append(encoded.data(), encoded.size(), error),
            "append odd audio payload header");
    require(odd_payload_parser.next(frame, error) == ParseResult::Invalid,
            "non-sample-aligned payload is rejected");
}

static void test_control_frame_and_truncated_stream()
{
    FrameHeader ping;
    ping.type = FrameType::Ping;
    ping.sequence = 42;
    std::array<uint8_t, kHeaderSize> encoded{};
    encode_header(ping, encoded);

    FrameParser parser;
    Frame frame;
    std::string error;
    require(parser.append(encoded.data(), encoded.size(), error),
            "append ping frame");
    require(parser.next(frame, error) == ParseResult::FrameReady,
            "ping frame is parsed");
    require(frame.header.type == FrameType::Ping &&
                frame.header.sequence == 42 && frame.payload.empty(),
            "ping fields are decoded");

    const auto partial = make_audio_frame(43, {1, 2});
    require(parser.append(partial.data(), kHeaderSize + 1, error),
            "append truncated audio frame");
    require(parser.next(frame, error) == ParseResult::NeedMoreData,
            "truncated audio frame waits for the remaining payload");
    require(parser.has_pending_data(), "truncated stream is detectable");
}

int main()
{
    test_header_wire_bytes();
    test_fragmented_frame();
    test_coalesced_frames();
    test_rejects_bad_headers();
    test_control_frame_and_truncated_stream();
    std::cout << "Protocol tests passed\n";
    return 0;
}
