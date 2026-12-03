#include <ojowaptm/protocol.hpp>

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

static void test_audio_message_wire_bytes()
{
    const std::vector<uint8_t> message = {
        0x78, 0x56, 0x34, 0x12, 0x34, 0x12, 0xFE, 0xFF,
    };
    AudioMessageView decoded{};
    std::string error;

    require(decode_audio_message(message.data(), message.size(), decoded, error),
            "valid binary WebSocket audio message is accepted");
    require(decoded.sequence == 0x12345678, "sequence is little-endian");
    require(decoded.pcm_size == 4, "PCM size excludes the sequence prefix");
    require(decoded.pcm[0] == 0x34 && decoded.pcm[1] == 0x12 &&
                decoded.pcm[2] == 0xFE && decoded.pcm[3] == 0xFF,
            "PCM bytes are preserved");
}

static void test_audio_ack_wire_bytes()
{
    const auto ack = encode_audio_ack(0x12345678);
    const uint8_t expected[] = {0x78, 0x56, 0x34, 0x12};
    for (std::size_t i = 0; i < ack.size(); ++i)
        require(ack[i] == expected[i], "ACK echoes sequence in little-endian");
}

static void test_subprotocol_negotiation()
{
    require(offers_audio_websocket_subprotocol(
                "other-protocol, \tojowaptm-audio-v1 "),
            "subprotocol is found in a comma-separated offer");
    require(!offers_audio_websocket_subprotocol("ojowaptm-audio-v10"),
            "a different protocol version is rejected");
    require(!offers_audio_websocket_subprotocol("other-protocol"),
            "an unsupported subprotocol is rejected");
}

static void test_rejects_invalid_audio_messages()
{
    AudioMessageView decoded{};
    std::string error;
    const uint8_t too_short[] = {1, 0, 0, 0, 0};
    require(!decode_audio_message(too_short, sizeof(too_short), decoded, error),
            "message without a complete PCM sample is rejected");

    const uint8_t odd_payload[] = {1, 0, 0, 0, 1, 2, 3};
    require(!decode_audio_message(odd_payload, sizeof(odd_payload), decoded, error),
            "non-sample-aligned PCM is rejected");

    std::vector<uint8_t> oversized(kSequenceSize + kMaxAudioPayloadSize + 2, 0);
    require(!decode_audio_message(oversized.data(), oversized.size(), decoded, error),
            "oversized PCM is rejected");
    require(!decode_audio_message(nullptr, 0, decoded, error),
            "null message is rejected");
}

int main()
{
    require(std::string(kWebSocketSubprotocol) == "ojowaptm-audio-v1",
            "subprotocol version is stable");
    test_audio_message_wire_bytes();
    test_audio_ack_wire_bytes();
    test_subprotocol_negotiation();
    test_rejects_invalid_audio_messages();
    std::cout << "WebSocket protocol tests passed\n";
    return 0;
}
