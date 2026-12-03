# OBS Plugin Architecture

## Summary

The OBS plugin remains contained in `obs-plugin/`; moving it elsewhere would
duplicate the existing build, CI, packaging, and deployment boundary. The
transport is now separated from OBS source registration and rendering: a
WebSocket server handles HTTP upgrade, binary message boundaries, protocol
validation, acknowledgements, client lifecycle, and port rebinding, while the
OBS source owns audio buffering, discovery, status, and rendering.

## Runtime Architecture

```text
Android app
  ├─ UDP discovery → plugin discovery service (port 8766)
  └─ ws://<OBS-host>:4455/audio
       subprotocol: ojowaptm-audio-v1
       binary PCM messages and binary sequence ACKs
          ↓
obs-plugin/src/audio_websocket_server.cpp
  ├─ one-client policy, endpoint and subprotocol validation
  ├─ bounded WebSocket message size, close/error handling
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

The plugin accepts one audio client at a time and only upgrades `/audio`
requests offering the expected subprotocol. It closes malformed, text, oversized,
or rejected messages with a protocol error. An idle client is closed after ten
seconds. Discovery retains the existing `OPTM_DISC_RESP|port|OBS Studio`
response and advertises the active WebSocket port only after the listener binds.
The default WebSocket port is 4455; UDP discovery remains on 8766. Because
4455 is also commonly used by OBS's built-in WebSocket server, bind failures
are surfaced in the source properties and the port can be changed there.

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
- `ojowaPTM-audio-source.cpp` owns OBS source registration, UDP discovery,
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
the repository's `README.md` and `docs/AUDIO_PIPELINE.md`.
