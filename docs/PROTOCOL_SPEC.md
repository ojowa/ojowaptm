# ojowaPTM — WebSocket Audio Protocol Specification

**Version:** v1  
**Subprotocol:** `ojowaptm-audio-v1`  
**Endpoint:** `ws://<OBS-host>:<port>/audio?source=<source_id>` (default port 4455, default source ID 1)

This is the language-agnostic wire protocol between the ojowaPTM Android app
and the ojowaPTM OBS plugin. It is implemented in:

- TypeScript: `src/services/ObsProtocol.ts`
- C++: `obs-plugin/include/ojowaptm/protocol.hpp`
- Java (native): `android/app/.../UltraLowLatencyAudioModule.java`

---

## Transport

| Property | Value |
|----------|-------|
| Scheme | `ws://` (no TLS, no authentication) |
| Path | `/audio?source=<source_id>` (source ID defaults to `1` when omitted) |
| Subprotocol | `ojowaptm-audio-v1` (required in `Sec-WebSocket-Protocol`) |
| Message type | Binary frames only |
| Max message size | 8196 bytes (4-byte sequence + 8192-byte payload) |
| Idle timeout | 10 seconds (server closes idle clients) |
| Client policy | One audio client at a time |

> ⚠️ **Security:** Transport is unencrypted and unauthenticated. Use only on
> trusted local networks. Restrict access with firewall rules.

---

## Audio Message Format

The client sends one binary WebSocket message per audio frame.

| Offset | Size | Field | Encoding |
|--------|------|-------|----------|
| 0 | 4 bytes | Sequence number | Unsigned integer, little-endian |
| 4 | 1–8192 bytes | PCM payload | Mono signed 16-bit little-endian, 48 kHz |

### Constraints

- Payload must be non-empty
- Payload size must be even (sample-aligned: multiple of 2 bytes)
- Payload size ≤ 8192 bytes
- Sample rate must be 48 kHz, mono, 16-bit
- Sequence numbers wrap modulo 2³²

### Example (hex)

Sequence `1` with 4 samples `[100, -200, 300, -400]`:

```
01 00 00 00   64 00 38 FF 2C 01 F0 FF
 ^^^^^^^^^^   ------------------------
   seq=1        PCM: 100, -200, 300, -400
```

---

## Acknowledgement Format

The server replies to every accepted audio message with a binary WebSocket
message containing only the 4-byte little-endian sequence number.

| Offset | Size | Field |
|--------|------|-------|
| 0 | 4 bytes | Sequence number being acknowledged |

The client uses matching ACKs to measure round-trip time (RTT) from its own
monotonic clock. An ACK confirms that the plugin **validated and queued** the
audio — it does **not** confirm that OBS has rendered the samples.

---

## Connection Test

The client may open a test connection to the same endpoint and subprotocol,
send a silent audio test message (2 bytes of silence, sequence `0x7ffffffe`),
and wait for the matching ACK. The test:

- Does **not** start microphone capture
- Does **not** request microphone permission
- Measures RTT from send to matching ACK
- Closes the WebSocket after receiving the ACK or on timeout

---

## Error Handling

### Server-side rejections

| Condition | Close Code | Reason |
|-----------|------------|--------|
| Wrong resource (not `/audio`) | 404 | Not found |
| Unknown source ID (no registered source) | 404 | Not found |
| Missing/incorrect subprotocol | 400 | Bad request |
| Source already has a connected client | 503 | Service unavailable |
| Non-binary message | 1002 | Protocol error |
| Invalid audio message | 1008 | Policy violation |
| Send/ack failure | 1011 | Internal error |
| Idle > 10s | 1001 | Going away |

### Client-side detection

- WebSocket `onclose` / `onfailure` events
- ACK timeout (no matching ACK within ~2 s)
- Connection timeout (no open within 5 s)
- Retry exhaustion after 10 attempts

---

## RTT Measurement

Round-trip time is measured client-side:

```
sentAt = monotonic_clock()   // before sending audio frame
... wait for matching ACK ...
rttMs = monotonic_clock() - sentAt
```

This measures **OBS round-trip time** (send → plugin validation → queue → ACK → receive), not one-way latency and not OBS playback time.

---

## Implementation Locations

| Layer | File | Language |
|-------|------|----------|
| Protocol definitions | `obs-plugin/include/ojowaptm/protocol.hpp` | C++ |
| Encode/decode + ACK tracker | `src/services/ObsProtocol.ts` | TypeScript |
| Transport facade + RTT | `src/services/UltraLowLatencyStreamService.ts` | TypeScript |
| Native WebSocket + ACK | `android/.../UltraLowLatencyAudioModule.java` | Java |
| WebSocket server + ACK + source routing | `obs-plugin/src/audio_websocket_server.cpp` | C++ |
| Shared single-port server | `obs-plugin/src/audio_server_manager.cpp` | C++ |
| OBS render + jitter buffer | `obs-plugin/src/ojowaPTM-audio-source.cpp` | C++ |
