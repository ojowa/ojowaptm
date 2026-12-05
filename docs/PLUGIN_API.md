# ojowaPTM — OBS Plugin C++ Reference

This document describes the C++ OBS Studio plugin source and headers.

## Directory Layout

```
obs-plugin/
├── CMakeLists.txt
├── CMakePresets.json
├── ojowaptm-obs-plugin.wxs          # WiX MSI source
├── scripts/
│   ├── deploy.ps1                   # Local build/deploy script
│   └── generate-import-libs.ps1     # Direct3D compiler import lib generator
├── include/
│   ├── ojowaPTM-audio-source.h      # OBS source data struct declaration
│   └── ojowaptm/
│       ├── protocol.hpp             # Wire protocol (shared with mobile)
│       ├── jitter_buffer.hpp        # Bounded PCM jitter buffer
│       └── audio_conversion.hpp     # s16le → float planar conversion
├── src/
│   ├── ojowaPTM-audio-source.cpp    # OBS source, WebSocket server, rendering
│   ├── audio_websocket_server.hpp   # WebSocket server interface
│   └── audio_websocket_server.cpp   # WebSocket++ server implementation
└── tests/
    ├── protocol-tests.cpp
    ├── audio-conversion-tests.cpp
    └── jitter-buffer-tests.cpp
```

---

## Wire Protocol (`include/ojowaptm/protocol.hpp`)

**Namespace:** `ojowaptm`

Language-independent specification shared between the C++ plugin and mobile
app. Mirrors `src/services/ObsProtocol.ts`.

### Constants

| Constant | Value |
|----------|-------|
| `kWebSocketSubprotocol` | `"ojowaptm-audio-v1"` |
| `kSequenceSize` | `4` bytes |
| `kAckSize` | `4` bytes |
| `kMaxAudioPayloadSize` | `8192` bytes |
| `kSampleRate` | `48000` Hz |
| `kChannels` | `1` (mono) |
| `kBitDepth` | `16` |

### Wire Format — Audio Message

| Offset | Size | Field | Encoding |
|--------|------|-------|----------|
| 0 | 4 bytes | Sequence number | Unsigned LE uint32 |
| 4 | 1–8192 bytes | PCM payload | Mono s16le (int16 LE), 48 kHz |

### Wire Format — Acknowledgement

| Offset | Size | Field |
|--------|------|-------|
| 0 | 4 bytes | Matching sequence number | Unsigned LE uint32 |

### Functions

| Function | Signature | Description |
|----------|-----------|-------------|
| `read_u32_le` | `(const uint8_t*) → uint32_t` | Reads little-endian uint32 |
| `write_u32_le` | `(uint8_t*, uint32_t) → void` | Writes little-endian uint32 |
| `offers_audio_websocket_subprotocol` | `(const std::string&) → bool` | Parses `Sec-WebSocket-Protocol` header |
| `decode_audio_message` | `(bytes, size, view, error) → bool` | Validates and parses an audio message |
| `encode_audio_ack` | `(uint32_t) → std::array<uint8_t, 4>` | Encodes a 4-byte LE ACK |

### `AudioMessageView`

```cpp
struct AudioMessageView {
    uint32_t        sequence;      // Sequence number
    const uint8_t  *pcm;           // Pointer to PCM payload
    std::size_t     pcm_size;      // Payload size in bytes
};
```

**Validation rules in `decode_audio_message`:**
- Must contain at least `kSequenceSize + sizeof(int16_t)` bytes
- Payload size ≤ `kMaxAudioPayloadSize`
- Payload size must be even (sample-aligned)

---

## Jitter Buffer (`include/ojowaptm/jitter_buffer.hpp`)

**Class:** `ojowaptm::PcmJitterBuffer`

Bounded PCM buffer between network receive and OBS render callback.

### Configuration

| Constant | Value |
|----------|-------|
| `kMaxDurationMs` | `250` ms |

### Methods

| Method | Signature | Description |
|--------|-----------|-------------|
| `enqueue` | `(std::vector<int16_t>) → bool` | Queues samples; drops oldest on overflow |
| `read` | `(float *const *, frame_count, channel_count) → size_t` | Reads frames into all output channels (mono duplicated) |
| `clear` | `() → void` | Empties the buffer |
| `depth_ms` | `() → uint32_t` | Buffered audio duration in ms |
| `age_ms` | `() → uint32_t` | Age of oldest queued frame |
| `dropped_frames` | `() → uint64_t` | Total frames dropped due to overflow |

### Overflow Policy

When the buffer would exceed 250 ms, the oldest frames are dropped until the
new frame fits. `dropped_frames_` is incremented per dropped frame.

### Underrun Policy

When the buffer is empty, `read` zero-fills all output channels (silence).

### Thread Safety

All methods are mutex-protected and safe to call from the network thread
(enqueue) and OBS render callback (read) concurrently.

---

## Audio Conversion (`include/ojowaptm/audio_conversion.hpp`)

**Namespace:** `ojowaptm`

Pure functions for PCM sample conversion.

| Function | Signature | Description |
|----------|-----------|-------------|
| `decode_s16le_sample` | `(const uint8_t*) → int16_t` | Decodes 2 bytes LE to signed int16 |
| `s16_to_float` | `(int16_t) → float` | Converts int16 to float in [-1.0, 1.0) |
| `s16_rms_level` | `(const int16_t*, size_t) → float` | Computes RMS level of a sample buffer |
| `mono_s16_to_planar` | `(samples, count, channels, channel_count) → void` | Duplicates mono to all output channels |

---

## WebSocket Server (`src/audio_websocket_server.{hpp,cpp}`)

**Class:** `ojowaptm::AudioWebSocketServer`

WebSocket++ server implementation handling one audio client at a time.

### Interface

```cpp
struct Callbacks {
    std::function<void()> on_listening;
    std::function<bool(uint32_t, const uint8_t*, std::size_t, std::string&)> on_audio_message;
    std::function<void(bool, const std::string&)> on_client_state;
    std::function<void(const std::string&)> on_protocol_error;
    std::function<void()> on_metrics;
};

bool run(uint16_t port, const KeepRunning& keep_running,
         const Callbacks& callbacks, std::string& error);
```

### Behavior

- Listens on `ws://<host>:<port>/audio`
- Requires `Sec-WebSocket-Protocol: ojowaptm-audio-v1`
- One-client policy: rejects additional clients while a session is active
- Max message size: 4 + 8192 = 8196 bytes
- Only binary messages accepted; text messages → protocol error
- Validates each audio message via `decode_audio_message`
- Sends 4-byte LE ACK for every accepted audio frame
- Idle client timeout: 10 seconds
- Metrics callback fires approximately every 1 second

---

## OBS Source (`src/ojowaPTM-audio-source.cpp`)

**Source ID:** `ojowaptm_audio_source`  
**Source Name:** `ojowaptm`  
**Type:** `OBS_SOURCE_TYPE_INPUT` with `OBS_SOURCE_AUDIO` output flag

### Source Properties (OBS UI)

| Property | Type | Description |
|----------|------|-------------|
| `obs_pc_ip` | Text (info) | OBS PC local IP address — enter this on the phone app |
| `listen_port` | Int (1024–65535) | Shared WebSocket listen port (default 4455) |
| `source_id` | Text (info) | Unique source ID — enter this in the phone app |
| `bound_port` | Text (info) | Actual bound port ("Active Port") — may differ if auto-assigned |
| `connection_status` | Text (info) | Starting / Listening / Connected / Protocol error / Error / Stopped |
| `connected_ip` | Text (info) | Connected phone IP |
| `audio_status` | Text (info) | Waiting / Silent / Rendered + RMS levels / Hidden |

### Multi-Source Support

Multiple ojowaptm sources share a **single WebSocket server** on one port.
Each source:

- Has a unique `source_id` assigned by `AudioServerManager::register_source()`
- Has its own `ojowaptm_audio_data` with a dedicated `PcmJitterBuffer`
- Registers per-source callbacks (`SourceCallbacks`) with the shared server
- Accepts one phone client independently

The phone specifies the target source via a query parameter:
`ws://host:port/audio?source=<source_id>`. When no source parameter is
provided, source ID `1` is used for backward compatibility.

When the server starts and its configured port is already in use, it scans
up to 100 consecutive ports to find a free one. The actual port is reported
in `bound_port`.

### No UDP Discovery

There is **no UDP discovery**. Users must manually enter the OBS PC IP address
and WebSocket port in the phone app. The `obs_pc_ip` property displays the
local IP address for this purpose.

### Threads

| Thread | Responsibility |
|--------|----------------|
| `net_thread` | WebSocket listener (`AudioWebSocketServer::run`) |

### Audio Render Callback

- Requires OBS output sample rate = 48 kHz
- Accepts 1–8 output channels
- Reads from `PcmJitterBuffer`, duplicates mono to all channels
- Zero-fills on underrun (silence)
- Reports `output_rms_level` and `input_rms_level` in source properties

### Port Rebind

When `listen_port` changes via `ojowaptm_audio_update`, the network thread
detects the change on its next loop iteration, resets `bound_listen_port` to 0,
and restarts the listener.

### Module Lifecycle

- `obs_module_load()` — registers the source
- `obs_module_unload()` — logs unload
- `ojowaptm_audio_create()` — starts network thread
- `ojowaptm_audio_destroy()` — joins and deletes the network thread
