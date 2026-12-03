# ojowaPTM Audio Pipeline

This is the current mobile-to-OBS audio path. The OBS-specific architecture
audit and follow-up recommendations are in
[OBS_PLUGIN_ARCHITECTURE.md](../obs-plugin/docs/OBS_PLUGIN_ARCHITECTURE.md).

## Data Flow

```text
Android microphone
  → native AudioRecord capture
  → mobile PCM framing and TCP client
  → OBS TCP listener and protocol-v1 frame parser
  → bounded PCM jitter buffer
  → OBS audio render callback
```

The standard mobile capture path passes PCM through the React Native native
event bridge. Ultra-low-latency mode captures and sends PCM natively. Both paths
send the same protocol-v1 audio frames to the plugin.

## Protocol v1

Each TCP frame starts with a 24-byte little-endian header:

| Offset | Size | Field |
|---|---:|---|
| 0 | 4 | `OPTM` magic |
| 4 | 1 | Protocol version (`1`) |
| 5 | 1 | Frame type: audio, ping, ACK, or pong |
| 6 | 2 | Header size (`24`) |
| 8 | 4 | Sequence number |
| 12 | 4 | Payload size |
| 16 | 4 | Sample rate (`48000` for audio) |
| 20 | 2 | Channels (`1` for audio) |
| 22 | 2 | Bit depth (`16` for audio) |

Audio payloads are mono signed 16-bit little-endian PCM. Control frames have no
payload or audio-format fields. The plugin validates the magic, version,
header-size, frame type, payload limit, and audio format before accepting a
frame. Accepted audio sequence numbers are acknowledged; the phone measures
round-trip time using the matching ACK.

The protocol-v1 header does not carry the old wall-clock timestamp. Do not use
the historical 18-byte format or timestamp-latency calculations.

## Plugin Audio Buffer

`obs-plugin/include/ojowaptm/jitter_buffer.hpp` contains the bounded
`PcmJitterBuffer` used between network receive and OBS rendering:

- Maximum buffered duration: 250 ms at 48 kHz.
- Overflow behavior: drop oldest queued frames until the new frame fits.
- Partial reads are supported across frame boundaries.
- Mono samples are copied to each requested output channel.
- Missing samples are zero-filled, so a temporary underrun produces silence.
- Queue depth, oldest-frame age, and dropped-frame count are exposed in source
  properties.

The OBS render callback only consumes already-decoded samples. The existing
plugin currently requires OBS output at 48 kHz and reports unsupported output
formats rather than resampling.

## Discovery and Ports

- TCP audio listener: configured in OBS; defaults to `8765`.
- UDP discovery listener: `8766`.
- Current discovery response: `OPTM_DISC_RESP|<tcp-port>|OBS Studio`.
- The server services a single TCP client at a time.

## Source Locations

| Path | Responsibility |
|---|---|
| `src/services/AudioCaptureService.ts` | Standard mobile audio bridge and PCM conversion |
| `src/services/WiFiStreamService.ts` | Mobile TCP protocol client |
| `src/services/UltraLowLatencyStreamService.ts` | Mobile native capture path |
| `obs-plugin/include/ojowaptm/protocol.hpp` | Protocol-v1 framing and validation |
| `obs-plugin/include/ojowaptm/audio_conversion.hpp` | PCM sample conversion helpers |
| `obs-plugin/include/ojowaptm/jitter_buffer.hpp` | Bounded synchronized audio buffer |
| `obs-plugin/src/ojowaPTM-audio-source.cpp` | OBS source, TCP listener, UDP discovery, render integration |

## Build and Tests

The plugin build still requires OBS headers and a matching OBS library. Set
`OBS_INCLUDE_DIR`, `OBS_CONFIG_INCLUDE_DIR`, `OBS_W32_PTHREADS_INCLUDE_DIR`, and
`OBS_LIBRARY` when using a non-default SDK layout. CTest includes protocol,
sample-conversion, and jitter-buffer tests.

The transport is unencrypted. Use only on trusted local networks. For the
architecture audit and the remaining reliability/security work, see
[OBS_PLUGIN_ARCHITECTURE.md](../obs-plugin/docs/OBS_PLUGIN_ARCHITECTURE.md).
