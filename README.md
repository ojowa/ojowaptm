# ojowaPTM — Phone as Mic for OBS

Turn your Android phone into a wireless microphone for OBS over WiFi.

## Architecture

```
Phone (Android, React Native)  ◄──TCP WiFi──►  PC (OBS + ojowaPTM plugin)
  • AudioRecord (48kHz s16le mono)              • Framed TCP receiver
  • Versioned PCM frames and ACKs                • OBS audio_render source
```

## Mobile App (Android)

Built with React Native (Expo) + a native `AudioMicModule` using Android `AudioRecord` for real-time PCM capture.

### Prerequisites
- Node.js + npm
- Android Studio with Android SDK
- Expo CLI (`npx expo`)

### Install
```bash
cd C:\Users\aojow\Project\ojowaPTM
npm install
```

### Run on Android
```bash
npx expo run:android
```

Or start the dev server:
```bash
npx expo start
```

### Usage
1. Connect your phone and PC to the same WiFi network.
2. Find your phone's IP address shown on the app screen.
3. In OBS, add the **ojowaPTM Microphone** audio source. The plugin starts its
   TCP and discovery listeners when this source instance is created.
4. In the app, scan for OBS or enter the **OBS PC IP address** and active port
   shown in the OBS source properties (default `8765`).
5. Tap **START STREAMING**.
6. Your phone's mic audio now appears in OBS.

## Security Note

All audio is transported over plain TCP (no TLS/encryption) on your local WiFi network. Anyone on the same WiFi can send audio to OBS. Only use on trusted networks.

## OBS Plugin (C++)

The plugin source instance listens for versioned TCP frames, validates and
queues complete PCM audio frames, converts mono s16le samples to OBS float
planar output, and replies to audio frames and connection-test pings.

### Build
Requires OBS Studio headers (obs-module.h, obs.h, etc.).

```bash
cd C:\Users\aojow\Project\ojowaPTM\obs-plugin
mkdir build && cd build
cmake ..
cmake --build .
```

Copy the resulting `ojowaPTM-obs.dll` (Windows) or `.so` (Linux) to the OBS
plugin directory, restart OBS, and add "ojowaPTM Microphone" as an audio
source. The listener and discovery service are active while that source
instance exists.

### Protocol
Protocol v1 uses a 24-byte little-endian header followed by exactly the
declared payload length. TCP read/write boundaries are not frame boundaries.

| Offset | Size | Field |
|---:|---:|---|
| 0 | 4 | Magic `OPTM` |
| 4 | 1 | Protocol version (`1`) |
| 5 | 1 | Frame type: audio `1`, ping `2`, ACK `3`, PONG `4` |
| 6 | 2 | Header size (`24`) |
| 8 | 4 | Sequence number |
| 12 | 4 | Payload size in bytes |
| 16 | 4 | Sample rate (`48000` for audio; `0` for control frames) |
| 20 | 2 | Channels (`1` for audio; `0` for control frames) |
| 22 | 2 | Bit depth (`16` for audio; `0` for control frames) |

Client-to-OBS audio frames contain mono `s16le` PCM. Payloads must be non-empty,
sample-aligned, and no larger than 8192 bytes. A ping has no payload or audio
format fields. OBS replies with an ACK for an accepted audio frame or a PONG
for a ping, echoing the sequence number. Control replies have no payload or
audio format fields.

The sequence number is an unsigned 32-bit value and wraps modulo 2^32. The OBS
ACK confirms that a complete frame was validated and queued; it does not mean
the frame has already been rendered. Protocol v1 contains no cross-device
timestamp, so it does not provide one-way latency. A mobile client can measure
round-trip time by timing a request and its matching ACK/PONG on the same
device.

Both Android sender paths now use protocol v1. The connection-test action sends
a ping and waits for its matching PONG without starting microphone capture.
During streaming, the app matches audio ACKs to sent sequence numbers and
measures round-trip time with the phone's monotonic clock.
The standard sender drops new frames while its TCP send buffer is backpressured;
the native sender uses a four-frame queue and drops the oldest queued frame on
overflow to keep stale audio from accumulating.

> **Compatibility:** Protocol v1 is not wire-compatible with older app/plugin
> builds. Deploy the updated mobile app and OBS plugin together.

The OBS source properties report the active listener port, connection status,
connected phone, listener errors, audio queue depth/age, dropped frames, and
whether the OBS output format is supported. Audio is currently accepted only
at 48 kHz mono s16le; OBS output must be 48 kHz.

## Files
- `src/App.tsx` — Navigation root
- `src/screens/HomeScreen.tsx` — Main UI: connect, stream, mute, level meter
- `src/services/AudioCaptureService.ts` — Bridge to native AudioRecord
- `src/services/WiFiStreamService.ts` — TCP client to OBS
- `src/types.ts` — Shared types & constants
- `android/app/src/main/java/com/ojowacam/ojowaPTM/AudioMicModule.java` — Native AudioRecord capture
- `obs-plugin/src/ojowaPTM-audio-source.cpp` — OBS TCP audio source plugin
