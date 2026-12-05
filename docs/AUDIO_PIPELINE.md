# ojowaPTM Audio Pipeline

The OBS transport architecture is described in
[OBS Plugin Architecture](./obs-plugin-architecture.md).

## Data Flow

```text
Android microphone
  → AudioRecord capture
  → binary WebSocket messages
  → OBS WebSocket server at /audio
  → bounded PCM jitter buffer
  → OBS audio render callback
```

The standard React Native path sends through the global WebSocket API. The
ultra-low-latency path captures and sends natively with OkHttp. Both negotiate
the same `ojowaptm-audio-v1` subprotocol and use
`ws://<OBS-host>:4455/audio?source=<source_id>` by default (source ID defaults
to `1` when omitted). Network failures retry up to 10 consecutive times with a
capped increasing delay; a successful reconnection resets the retry budget.

## WebSocket Audio Contract

Every client audio message is a WebSocket **binary** message. Message boundaries
are significant; no stream parser or length prefix is used.

| Offset | Size | Field |
|---:|---:|---|
| 0 | 4 bytes | Unsigned sequence number, little-endian |
| 4 | 1–8192 bytes | Mono signed 16-bit little-endian PCM |

PCM is captured at 48 kHz. Payloads must be non-empty, even-sized, and no
larger than 8192 bytes. The plugin ACKs accepted audio with a binary WebSocket
message containing only the matching 4-byte little-endian sequence number.
ACKs confirm validation and queueing, not that OBS has rendered the samples.
The phone calculates RTT from its own monotonic clock and the matching ACK.
WebSocket ping/pong is reserved for transport keepalive.

The connection-test action negotiates the same endpoint and subprotocol, sends
a silent audio test message, and waits for its sequence ACK without starting
microphone capture. WebSocket connections are unencrypted; only use trusted
local networks. Deploy compatible app and plugin versions together.

## Plugin Audio Buffer

`obs-plugin/include/ojowaptm/jitter_buffer.hpp` contains the bounded
`PcmJitterBuffer` between network receive and OBS rendering:

- Maximum buffered duration: 250 ms at 48 kHz.
- Overflow behavior: drop oldest queued frames until the new frame fits.
- Partial reads are supported across message boundaries.
- Mono samples are copied to each requested output channel.
- Missing samples are zero-filled, so a temporary underrun produces silence.
- Queue depth, oldest-frame age, and dropped-packet count are exposed in source
  properties.

The OBS render callback only consumes already-decoded samples. The plugin
currently requires OBS output at 48 kHz and reports unsupported output formats
rather than resampling. The phone UI reports native phone-queue depth,
outstanding ACKs, and dropped packets. ACK RTT measures packet receipt and
queueing, not OBS playback.

## Ports

- WebSocket audio listener: configured in OBS; defaults to `4455`.
- WebSocket endpoint: `/audio`.
- WebSocket subprotocol: `ojowaptm-audio-v1`.

Port 4455 is also commonly used by OBS's built-in WebSocket server. If the
plugin reports a bind error, choose another port in the plugin source
properties; the app can use the manually configured port.

## Source Locations

| Path | Responsibility |
|---|---|
| `src/services/AudioCaptureService.ts` | Standard mobile audio bridge and PCM conversion |
| `src/services/WebSocketStreamService.ts` | Standard WebSocket client, reconnects, backpressure, ACK RTT |
| `src/services/UltraLowLatencyStreamService.ts` | Mobile native capture lifecycle, reconnects, and transport metrics |
| `android/app/src/main/java/com/ojowacam/ojowaPTM/UltraLowLatencyAudioModule.java` | Native AudioRecord, reconnecting OkHttp transport, and packet metrics |
| `src/services/ObsProtocol.ts` | Shared TypeScript message encoding and ACK tracking |
| `obs-plugin/include/ojowaptm/protocol.hpp` | C++ message validation and ACK encoding |
| `obs-plugin/src/audio_websocket_server.cpp` | Plugin WebSocket endpoint and client lifecycle |
| `obs-plugin/src/ojowaPTM-audio-source.cpp` | OBS source, WebSocket server, jitter-buffer ingestion, rendering |

## Build and Tests

The plugin build requires OBS headers and a matching OBS library, plus
WebSocket++ and standalone Asio headers from the OBS dependency package. CTest
covers protocol encoding/validation, sample conversion, and jitter-buffer
behavior.
