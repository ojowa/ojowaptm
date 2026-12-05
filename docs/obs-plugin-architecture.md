# OBS Plugin Architecture

## Summary

The OBS plugin remains contained in `obs-plugin/`; moving it elsewhere would
duplicate the existing build, CI, packaging, and deployment boundary. The
transport is now separated from OBS source registration and rendering: a
WebSocket server handles HTTP upgrade, binary message boundaries, protocol
validation, acknowledgements, client lifecycle, and port rebinding, while the
OBS source owns audio buffering, status, and rendering.

## Runtime Architecture

```text
Android app (source=1)     Android app (source=2)
  └─ ws://host:4455/audio?source=1    └─ ws://host:4455/audio?source=2
       subprotocol: ojowaptm-audio-v1      subprotocol: ojowaptm-audio-v1
       binary PCM messages and ACKs        binary PCM messages and ACKs
          ↓                                    ↓
obs-plugin/src/audio_server_manager.cpp   ← module-level singleton
  ├─ one shared AudioWebSocketServer on a single port
  ├─ routes each connection to the correct source by source ID
  ├─ per-source one-client policy, subprotocol validation
  └─ audio callback → PcmJitterBuffer → OBS audio render callback
```

Each client audio message contains a 4-byte little-endian unsigned sequence
number followed by mono signed 16-bit little-endian PCM. The audio payload must
be non-empty, sample-aligned, and no larger than 8192 bytes. The plugin
acknowledges each accepted message with a 4-byte binary sequence number.
WebSocket message boundaries replace the old TCP byte-stream framing; protocol
versioning is negotiated with the `ojowaptm-audio-v1` subprotocol. WebSocket
ping/pong frames provide transport keepalive; matching audio ACKs are used for
round-trip timing.

The plugin accepts one audio client at a time per source and only upgrades
`/audio` requests offering the expected subprotocol. The source ID is specified
via the `?source=<id>` query parameter (defaults to `1`). Each source has its
own jitter buffer and render callback, but all sources share a single WebSocket
server on one port. It closes malformed, text, oversized, or rejected messages
with a protocol error. An idle client is closed after ten seconds. The default
WebSocket port is 4455. Because
4455 is also commonly used by OBS's built-in WebSocket server, bind failures
are surfaced in the source properties and the port can be changed there. When
the port is in use, the server scans up to 100 ports to find a free one.

## Plugin Layout

```text
obs-plugin/
├── CMakeLists.txt
├── docs/
├── include/ojowaptm/
│   ├── audio_conversion.hpp
│   ├── jitter_buffer.hpp
│   └── protocol.hpp
├── src/
│   ├── audio_websocket_server.cpp
│   ├── audio_websocket_server.hpp
│   └── ojowaPTM-audio-source.cpp
├── tests/
└── ojowaptm-obs-plugin.wxs
```

- `audio_websocket_server.*` isolates the WebSocket lifecycle and maps each
  complete binary message to a validated audio callback.
- `ojowaPTM-audio-source.cpp` owns OBS source registration,
  active-port rebinds, audio status, jitter-buffer ingestion, and rendering.
- `include/ojowaptm/protocol.hpp` defines the language-independent message
  contract shared with the mobile app.
- `include/ojowaptm/jitter_buffer.hpp` provides a synchronized, bounded 250 ms
  audio queue with drop-oldest overflow handling and underrun silence.

## Operational and Security Notes

The connection uses `ws://` without TLS or authentication and is intended only
for trusted local networks. Any device that can reach the listener may attempt
to send audio; use firewall rules and do not expose the port to untrusted
networks. The current one-client policy rejects competing clients while an
audio session is active.

## Build and Validation

The plugin build requires OBS headers/library, WebSocket++, and standalone Asio
headers. The Windows CI build obtains these transport headers from the OBS
dependency package. Set `OBS_DEPS_DIR` when using a non-default dependency
location. CTest covers protocol encoding/validation, PCM conversion, and jitter
buffer behavior.

For the complete mobile/plugin message contract and operational steps, see
the repository's [`../README.md`](../README.md) and [`./AUDIO_PIPELINE.md`](./AUDIO_PIPELINE.md).
