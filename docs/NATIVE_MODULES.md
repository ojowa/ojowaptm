# ojowaPTM — Android Native Modules Reference

This document describes the Android native modules exposed to React Native via
`AudioMicPackage`. All modules live under
`android/app/src/main/java/com/ojowacam/ojowaPTM/`.

## Module Registration

**File:** `AudioMicPackage.java`

```java
new AudioMicPackage()
  .createNativeModules(reactContext) → [
    new AudioMicModule(reactContext),
    new UltraLowLatencyAudioModule(reactContext),
    new PowerManagerModule(reactContext),
    new NetworkInfoModule(reactContext)
  ]
```

All modules extend `ReactContextBaseJavaModule` and use
`DeviceEventManagerModule.RCTDeviceEventEmitter` to send events to JavaScript.

---

## 1. AudioMicModule — Standard Audio Capture

**File:** `AudioMicModule.java` | **JS Name:** `AudioMicModule`

Captures s16le mono PCM from Android `AudioRecord` and delivers Base64-encoded
chunks to JavaScript for the standard (JS bridge) audio path.

### Configuration

| Constant | Value |
|----------|-------|
| `SAMPLE_RATE` | `48000` Hz |
| `CHANNEL_CONFIG` | `CHANNEL_IN_MONO` |
| `AUDIO_FORMAT` | `ENCODING_PCM_16BIT` |
| `BUFFER_SIZE_MS` | `20` ms |

### Native Methods

| Method | Signature | Description |
|--------|-----------|-------------|
| `setAudioSource` | `(String source, Promise) → void` | Sets `MediaRecorder.AudioSource` before capture starts. Rejects if already running. |
| `startCapture` | `(Promise) → void` | Creates `AudioRecord`, starts recording, launches capture thread. |
| `stopCapture` | `(Promise) → void` | Stops recorder, interrupts and joins capture thread (3 s timeout). |
| `isCapturing` | `() → boolean` (sync) | Returns whether capture is active. |
| `addListener` | `(String) → void` | RN required no-op. |
| `removeListeners` | `(double) → void` | RN required no-op. |

### Events

| Event | Payload | Meaning |
|-------|---------|---------|
| `onAudioData` | `{ pcm: string (base64), length, sampleRate, channels, format }` | PCM chunk from `AudioRecord` |
| `onAudioLevel` | `{ level: number }` | RMS level (not currently emitted by this module) |
| `onAudioError` | `{ message: string }` | Capture or recorder error |

### Audio Source Mapping

| JS Name | Android Constant |
|---------|-----------------|
| `mic` | `MIC` |
| `jack` | `VOICE_COMMUNICATION` |
| `voice_communication` | `VOICE_COMMUNICATION` |
| `default` | `DEFAULT` |
| `voice_recognition` | `VOICE_RECOGNITION` |
| `camcorder` | `CAMCORDER` |

### Capture Thread

- Priority: `Thread.MAX_PRIORITY`
- Reads `AudioRecord` in a loop while `isRunning` is true
- Sends PCM as Base64 via `onAudioData` event
- On stop: interrupts thread, joins with 3 s timeout, releases recorder

---

## 2. UltraLowLatencyAudioModule — Native WebSocket Audio

**File:** `UltraLowLatencyAudioModule.java` | **JS Name:** `UltraLowLatencyAudio`

Native-only ultra-low-latency path. Bypasses the JS bridge for audio data:
`Mic → AudioRecord (5 ms) → Native OkHttp WebSocket → OBS Plugin`.

### Configuration

| Constant | Value |
|----------|-------|
| `SAMPLE_RATE` | `48000` Hz |
| `CHANNEL_CONFIG` | `CHANNEL_IN_MONO` |
| `AUDIO_FORMAT` | `ENCODING_PCM_16BIT` |
| `CHUNK_MS` | `5` ms |
| `WEBSOCKET_SUBPROTOCOL` | `"ojowaptm-audio-v1"` |
| `WEBSOCKET_PATH` | `"/audio?source=<source_id>"` (source ID defaults to 1) |
| `SEQUENCE_SIZE` | `4` bytes |
| `MAX_PAYLOAD_SIZE` | `8192` bytes |
| `MAX_PENDING_ACKS` | `256` |
| `MAX_QUEUED_AUDIO_FRAMES` | `4` |
| `CONNECT_TIMEOUT_MS` | `2000` |
| `ACK_TIMEOUT_MS` | `2000` |

### Native Methods

| Method | Signature | Description |
|--------|-----------|-------------|
| `setAudioSource` | `(String, Promise) → void` | Sets audio source before capture starts. |
| `setServer` | `(String host, int port) → void` | Configures OBS WebSocket host and port. |
| `setMuted` | `(boolean) → void` | Applies mute natively (fills PCM with silence). |
| `startCapture` | `(Promise) → void` | Starts `AudioRecord`, connects WebSocket, launches capture + network threads. |
| `stopCapture` | `(Promise) → void` | Stops all workers, closes socket, releases recorder. |
| `resetSessionMetrics` | `(Promise) → void` | Resets frame/drop/sequence counters (only when idle). |
| `isCapturing` | `() → boolean` (sync) | Whether capture is active. |
| `getFramesSent` | `() → long` | Total frames sent to OBS. |
| `testConnection` | `(String host, int port, Promise) → void` | Network-only ping/PONG test; resolves with RTT in ms. |

### Threads

| Thread | Name | Responsibility |
|--------|------|----------------|
| Capture | `UltraLowLatency-Capture` | Reads `AudioRecord`, builds protocol frames, queues to `audioQueue` |
| Network | `UltraLowLatency-Network` | Pops from `audioQueue`, sends via OkHttp WebSocket |

### Audio Packet Format

Each frame sent over WebSocket:

| Offset | Size | Field |
|--------|------|-------|
| 0 | 4 bytes | Sequence number (LE uint32) |
| 4 | N bytes | Mono s16le PCM (1–8192 bytes) |

### Events

| Event | Payload | Meaning |
|-------|---------|---------|
| `onAudioError` | `{ message: string }` | Capture/transport failure |
| `onRtt` | `{ rttMs: number }` | Send-to-ACK round-trip time |
| `onAudioStats` | `{ droppedPackets, queuedPackets, pendingAcks }` | Per-second transport stats |
| `onAudioLevel` | `{ level: number }` | Mic RMS level (0..1) |

### Retry Behavior

On retryable network failure, `startCaptureWithRetry` retries up to 10 times
with 1–10 s increasing delay. Non-retryable errors stop streaming immediately.

### Queue Policy

- `audioQueue` is bounded to 4 frames (`ArrayBlockingQueue`)
- On overflow: `poll()` drops the oldest, then `offer()` the new frame
- `droppedAudioPackets` counter tracks overflows

---

## 3. PowerManagerModule — Wake Lock

**File:** `PowerManagerModule.java` | **JS Name:** `PowerManager`

Acquires/releases a `PARTIAL_WAKE_LOCK` to keep the CPU awake during streaming.

| Method | Signature | Description |
|--------|-----------|-------------|
| `acquireWakeLock` | `() → void` | Acquires partial wake lock named `"ojowaPTM::WakeLock"` |
| `releaseWakeLock` | `() → void` | Releases and nulls the wake lock |

Called from `HomeScreen.useKeepAwake(state.isStreaming)`.

---

## 4. NetworkInfoModule — IP Address

**File:** `NetworkInfoModule.java` | **JS Name:** `NetworkInfo`

Resolves the phone's local IPv4 address.

| Method | Signature | Description |
|--------|-----------|-------------|
| `getIpAddress` | `(Promise) → void` | Tries WiFi `WifiInfo.getIpAddress()`, falls back to iterating network interfaces. Resolves `"unknown"` on failure. |

---

## Common Patterns

### Error Rejection

All modules reject Promises with error codes prefixed `E_*`:

| Code | Module | Meaning |
|------|--------|---------|
| `E_AUDIO_SOURCE` | AudioMic / ULL | Unsupported audio source name |
| `E_AUDIO_SOURCE_ACTIVE` | AudioMic / ULL | Cannot change source while capturing |
| `E_AUDIO_BUSY` | AudioMic / ULL | Previous worker still running |
| `E_AUDIO_START` | AudioMic / ULL | Capture failed to start |
| `E_AUDIO_STOP_INTERRUPTED` | AudioMic | Stop was interrupted |
| `E_AUDIO_STOP_TIMEOUT` | AudioMic | Worker did not stop in 3 s |
| `E_AUDIO_CONFIG` | ULL | Invalid host/port |
| `E_STOP_TIMEOUT` | ULL | Workers did not stop in time |
| `E_OBS_CONNECTION_TEST` | ULL | Connection test failed |

### Thread Safety

- `AudioMicModule`: uses `lifecycleLock` + `AtomicBoolean isRunning`
- `UltraLowLatencyAudioModule`: uses `AtomicBoolean` fields + `synchronized` methods
