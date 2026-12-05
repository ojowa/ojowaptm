# ojowaPTM — API Reference

This document is the complete API reference for the ojowaPTM TypeScript/JavaScript
source code. It covers the shared types, audio capture service, WebSocket stream
service, protocol encoder/decoder, ultra-low-latency stream service, screens,
utility logger, and design tokens.

---

## Table of Contents

1. [Shared Types (`src/types.ts`)](#shared-types-src-typests)
2. [Protocol (`src/services/ObsProtocol.ts`)](#protocol-src-services-obsp protocolts)
3. [WebSocket Stream Service (`src/services/WebSocketStreamService.ts`)](#websocket-stream-service)
4. [Audio Capture Service (`src/services/AudioCaptureService.ts`)](#audio-capture-service)
5. [Ultra-Low-Latency Stream Service (`src/services/UltraLowLatencyStreamService.ts`)](#ultra-low-latency-stream-service)
6. [Home Screen (`src/screens/HomeScreen.tsx`)](#home-screen)
7. [Streaming Screen (`src/screens/StreamingScreen.tsx`)](#streaming-screen)
8. [App Root (`src/App.tsx`)](#app-root)
9. [Logger (`src/utils/Logger.ts`)](#logger)
10. [Design Tokens (`src/styles/common.ts`)](#design-tokens)

---

## Shared Types (`src/types.ts`)

**File:** `src/types.ts`

Central type definitions and constants used across the mobile app.

### `AudioSource`

```ts
export type AudioSource =
  | 'mic'
  | 'jack'
  | 'default'
  | 'voice_communication'
  | 'voice_recognition'
  | 'camcorder';
```

Android `MediaRecorder.AudioSource` mapping:

| Value | Android Constant | Label |
|-------|------------------|-------|
| `mic` | `MIC` | Built-in Mic |
| `jack` | `VOICE_COMMUNICATION` | Headset Jack / Wired Mic |
| `default` | `DEFAULT` | Default |
| `voice_communication` | `VOICE_COMMUNICATION` | Voice Communication |
| `voice_recognition` | `VOICE_RECOGNITION` | Voice Recognition |
| `camcorder` | `CAMCORDER` | Camcorder |

### `AudioConfig`

```ts
export interface AudioConfig {
  sampleRate: number;      // 48000
  channels: number;        // 1 = mono
  format: 's16le';
  bitDepth: 16;
  chunkMs: number;         // 20ms chunks
  audioSource: AudioSource;
}
```

**Default:** `{ sampleRate: 48000, channels: 1, format: 's16le', bitDepth: 16, chunkMs: 20, audioSource: 'mic' }`

### `StreamErrorType`

```ts
export type StreamErrorType = 'network' | 'audio' | 'config' | 'unknown';
```

### `StreamMetrics`

```ts
export interface StreamMetrics {
  rttMs: number | null;                    // Round-trip time to OBS ACK (ms)
  lastAckAtMonotonicMs: number | null;     // Monotonic timestamp of last ACK
  phoneDroppedPackets: number | null;      // Packets dropped by phone queue
  phoneQueuedPackets: number | null;       // Packets currently queued on phone
  pendingAcknowledgements: number | null;  // ACKs awaiting from OBS
}
```

### `StreamState`

```ts
export interface StreamState {
  isConnected: boolean;
  isStreaming: boolean;
  isConnecting: boolean;
  isStopping: boolean;
  isReconnecting: boolean;
  retryAttempt: number | null;
  retryLimit: number;
  isMuted: boolean;
  level: number;           // 0..1 RMS
  error: string | null;
  errorType: StreamErrorType | null;
  nativeError: string | null;
  obshost: string | null;
  obsport: number | null;
  lastConnectedIP: string | null;
  metrics: StreamMetrics;
}
```

### `ObsConnection`

```ts
export interface ObsConnection {
  host: string;
  port: number;
}
```

### `ObsServerInfo`

```ts
export interface ObsServerInfo {
  ip: string;
  port: number;
  deviceName?: string;
}
```

### Constants

| Constant | Value | Description |
|----------|-------|-------------|
| `DEFAULT_OBS_PORT` | `4455` | Default WebSocket listen port |

---

## Protocol (`src/services/ObsProtocol.ts`)

**File:** `src/services/ObsProtocol.ts`

Language-specific TypeScript implementation of the `ojowaptm-audio-v1` WebSocket
audio protocol. Mirrors `obs-plugin/include/ojowaptm/protocol.hpp`.

### Constants

| Constant | Value |
|----------|-------|
| `AUDIO_WEBSOCKET_SUBPROTOCOL` | `'ojowaptm-audio-v1'` |
| `OBS_MAX_AUDIO_PAYLOAD_SIZE` | `8192` bytes |

### `encodeAudioMessage(sequence, pcm)`

```ts
export function encodeAudioMessage(sequence: number, pcm: Int16Array): Uint8Array
```

Encodes one audio WebSocket message.

**Wire format** (little-endian):

| Offset | Size | Field |
|--------|------|-------|
| 0 | 4 bytes | Unsigned sequence number (LE uint32) |
| 4 | 1–8192 bytes | Mono s16le PCM (int16 LE, 48 kHz) |

**Validation:** Throws if payload size is 0 or > 8192 bytes.

### `decodeAudioAckMessage(message)`

```ts
export function decodeAudioAckMessage(message: ArrayBuffer): number
```

Decodes an acknowledgement WebSocket message. Must be exactly 4 bytes containing
a little-endian uint32 sequence number. Throws otherwise.

### `AckTracker`

Tracks sent sequences and computes RTT on matching ACKs.

```ts
export class AckTracker {
  constructor(now: () => number, maxPending?: number);
  begin(sequence: number): void;
  acknowledge(sequence: number): number | null;
  clear(): void;
}
```

- `begin(sequence)` — Records the send time for a sequence. Evicts the oldest
  pending entry if `maxPending` (default 64) is reached.
- `acknowledge(sequence)` — Returns RTT in ms if the sequence was pending,
  otherwise `null`. Removes the entry.
- `clear()` — Clears all pending sequences.

### `monotonicNowMs()`

```ts
export function monotonicNowMs(): number
```

Returns `performance.now()` — a monotonic clock suitable for RTT measurement.
Throws if `performance.now` is unavailable.

---

## WebSocket Stream Service (`src/services/WebSocketStreamService.ts`)

**File:** `src/services/WebSocketStreamService.ts`

Standard-mode WebSocket client for streaming PCM to the OBS plugin. Uses the
global `WebSocket` API, reconnects automatically, and reports ACK-based RTT.

### Constants

| Constant | Value |
|----------|-------|
| `MAX_RECONNECT_ATTEMPTS` | `10` |
| `RECONNECT_DELAY_STEP_MS` | `1000` |
| `MAX_RECONNECT_DELAY_MS` | `10000` |
| `CONNECT_TIMEOUT_MS` (private) | `5000` |
| `MAX_BUFFERED_BYTES` (private) | `262144` (256 KiB) |
| `AUDIO_WEBSOCKET_PATH` (private) | `'/audio'` |

### `WebSocketStreamService.connect(connection, onStateChange)`

```ts
static connect(
  connection: ObsConnection,
  onStateChange: StateChange
): Promise<boolean>
```

Initiates a WebSocket connection to `ws://<host>:<port>/audio?source=<source_id>`
with subprotocol `ojowaptm-audio-v1`. Returns a promise that resolves when the
connection is established or fails after exhausting retries.

Automatically disconnects any existing active session before starting.

**Reconnect behavior:** Up to 10 attempts with linearly increasing delay
(1s, 2s, …, 10s). A successful connection resets the retry budget.

### `WebSocketStreamService.testConnection(connection)`

```ts
static testConnection(connection: ObsConnection): Promise<number>
```

Network-only connection test. Sends a silent audio frame (sequence
`0x7ffffffe`) and waits for the matching ACK. Resolves with RTT in ms.
Does **not** start microphone capture or request permissions.

### `WebSocketStreamService.sendPcm(config, pcm)`

```ts
static sendPcm(config: AudioConfig, pcm: Int16Array): boolean
```

Sends one PCM audio frame over the active WebSocket. Returns `true` on success,
`false` if the frame was dropped (backpressure, not connected, invalid config).

**Dropped when:**
- No active session or socket not open
- `bufferedAmount >= 256 KiB` (backpressure)
- PCM length is 0
- Config is not 48 kHz / mono / s16le / bitDepth 16
- Payload > 8192 bytes

### `WebSocketStreamService.isConnected()`

```ts
static isConnected(): boolean
```

Returns whether the active session is connected.

### `WebSocketStreamService.disconnect()`

```ts
static disconnect(): void
```

Closes the active WebSocket, cancels all timers, clears pending ACKs, and
notifies the state change callback.

### `WebSocketStreamService.getIsReconnecting()`

```ts
static getIsReconnecting(): boolean
```

Returns whether a reconnect is currently scheduled.

---

## Audio Capture Service (`src/services/AudioCaptureService.ts`)

**File:** `src/services/AudioCaptureService.ts`

Standard-mode audio capture bridge to the native `AudioMicModule`. Delivers
Base64-encoded PCM chunks from Android `AudioRecord` to JavaScript.

### Callbacks

```ts
type PcmCallback   = (pcm: Int16Array) => void;
type LevelCallback = (level: number) => void;   // 0..1 RMS
type ErrorCallback = (message: string, type: StreamErrorType) => void;
```

### `AudioCaptureService.startCapture(config, onPcm, onLevel, onError?)`

```ts
static startCapture(
  config: AudioConfig,
  onPcm: PcmCallback,
  onLevel: LevelCallback,
  onError?: ErrorCallback
): Promise<boolean>
```

Starts `AudioRecord` capture. Serialized via an internal promise queue so
start/stop/setAudioSource never overlap.

### `AudioCaptureService.stopCapture()`

```ts
static stopCapture(): Promise<void>
```

Stops capture, releases the native recorder, and removes event subscriptions.

### `AudioCaptureService.setAudioSource(source)`

```ts
static setAudioSource(source: AudioSource): Promise<void>
```

Stops capture, reconfigures the audio source, and restarts capture atomically.

### `AudioCaptureService.isCapturing()`

```ts
static isCapturing(): boolean
```

### Lifecycle Guarantees

- Start/stop are serialized; a new start waits for any in-flight stop.
- Capture generation counter prevents stale events from a previous session.
- On capture error, the service stops capture and reports via `onError`.

---

## Ultra-Low-Latency Stream Service (`src/services/UltraLowLatencyStreamService.ts`)

**File:** `src/services/UltraLowLatencyStreamService.ts`

Native-only ultra-low-latency audio streaming. Bypasses the JS bridge for audio
data: `Mic → AudioRecord (5 ms chunks) → Native WebSocket (OkHttp) → OBS Plugin`.

### Class Methods

| Method | Signature | Description |
|--------|-----------|-------------|
| `connect` | `(connection, audioSource, onStateChange) → Promise<boolean>` | Configures server, source, starts capture with retry |
| `setMuted` | `(muted: boolean) → void` | Applies mute natively (fills PCM with silence) |
| `disconnect` | `() → Promise<boolean>` | Stops capture, closes socket, clears subscriptions |
| `isConnected` | `() → boolean` | True if streaming and native module is capturing |
| `getFramesSent` | `() → number` | Total audio frames sent to OBS |
| `getLastError` | `() → CaptureError \| null` | Last native error for debugging |

### Native Events Subscribed

| Event | Payload | Meaning |
|-------|---------|---------|
| `onAudioError` | `{ message: string }` | Native capture/transport error |
| `onRtt` | `{ rttMs: number }` | Round-trip time from matching ACK |
| `onAudioStats` | `{ droppedPackets, queuedPackets, pendingAcks }` | Per-second transport stats |
| `onAudioLevel` | `{ level: number }` | Mic level (0..1 RMS) |

### Retry Behavior

On retryable network failure, the service retries up to `MAX_RECONNECT_ATTEMPTS`
(10) with 1–10 s increasing delay. Non-retryable errors (subprotocol mismatch,
invalid ACK, text message) stop streaming immediately.

---

## Home Screen (`src/screens/HomeScreen.tsx`)

**File:** `src/screens/HomeScreen.tsx`

Main connection and configuration screen.

### Features

- **OBS connection:** IP + port input, port validation (1024–65535)
- **Connection test:** Network-only ping/PONG (no microphone capture)
- **Audio source:** 6 source options (mic, jack, default, voice_communication,
  voice_recognition, camcorder)
- **Ultra-low-latency toggle:** Switch between standard JS bridge and native
  WebSocket path (disabled while streaming)
- **Start/Stop stream:** Idempotent stop/cleanup on disconnect, error, unmount
- **Mute:** Reads current mute state via `isMutedRef`; standard mode sends
  silence PCM while muted
- **Subnet mismatch detection:** Warns if phone and OBS PC are on different /24s

### Constants

| Constant | Value |
|----------|-------|
| `DISCOVERY_TIMEOUT_MS` | `4000` |
| `DISCOVERY_CLIENT_TIMEOUT_MS` | `6000` |
| `METRICS_UI_INTERVAL_MS` | `250` |

---

## Streaming Screen (`src/screens/StreamingScreen.tsx`)

**File:** `src/screens/StreamingScreen.tsx`

Active streaming screen showing real-time meters, RTT, and transport diagnostics.

### Displayed Metrics

| Metric | Source | Notes |
|--------|--------|-------|
| Mic Level | `state.level` | 0..1 RMS from audio callback |
| Transport ACK RTT | `state.metrics.rttMs` | Send-to-ACK round trip, not playback |
| RTT Staleness | `state.metrics.lastAckAtMonotonicMs` | Stale after 2000 ms without ACK |
| Queued Packets | `state.metrics.phoneQueuedPackets` | ULL mode only |
| Pending ACKs | `state.metrics.pendingAcknowledgements` | ULL mode only |
| Dropped Packets | `state.metrics.phoneDroppedPackets` | ULL mode only |

### Constants

| Constant | Value |
|----------|-------|
| `RTT_STALE_AFTER_MS` | `2000` |

---

## App Root (`src/App.tsx`)

**File:** `src/App.tsx`

React Native entry point. Wraps `HomeScreen` in a React `ErrorBoundary` that
catches JavaScript errors, displays an error message, and offers a restart
button instead of a red screen crash.

---

## Logger (`src/utils/Logger.ts`)

**File:** `src/utils/Logger.ts`

Minimal console logger with `[ojowaPTM]` prefix.

| Method | Behavior |
|--------|----------|
| `debug` | `console.debug` only in `__DEV__` |
| `info` | `console.info` |
| `warn` | `console.warn` |
| `error` | `console.error` |

---

## Design Tokens (`src/styles/common.ts`)

**File:** `src/styles/common.ts`

Shared color palette and base styles to prevent UI drift between screens.

### Color Palette

| Token | Hex | Usage |
|-------|-----|-------|
| `background` | `#0b0d12` | App background |
| `card` | `#161b22` | Card background |
| `cardBorder` | `#212833` | Card border |
| `surface` | `#0d1117` | Input surface |
| `surfaceBorder` | `#30363d` | Input border |
| `text` | `#c9d1d9` | Primary text |
| `textMuted` | `#8e93a0` | Secondary text |
| `textInverse` | `#ffffff` | Inverse text |
| `accent` | `#0a84ff` | Primary accent (blue) |
| `success` | `#30d158` | Success (green) |
| `successBg` | `#1a3d2e` | Success background |
| `warning` | `#f0b429` | Warning (amber) |
| `warningBg` | `#3d3a1a` | Warning background |
| `error` | `#ff453a` | Error (red) |
| `errorBg` | `#3d1a1a` | Error background |
| `buttonIdle` | `#0a84ff` | Idle button |
| `buttonLive` | `#ff453a` | Live/stop button |
| `meterFill` | `#30d158` | Meter fill |
| `meterTrack` | `#212833` | Meter track |

### Exports

- `COLORS` — Color token object
- `baseStyles` — `StyleSheet.create` result with layout/base styles
- `statusBadgeStyles` — `{ connected, connecting, idle }`
- `buttonVariantStyles` — `{ live, idle, connecting }`

---
