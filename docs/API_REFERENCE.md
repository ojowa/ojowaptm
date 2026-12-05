# ojowaPTM — API Reference

This document is the complete API reference for the ojowaPTM TypeScript/JavaScript
source code. It covers the shared types, protocol encoder/decoder, the
ultra-low-latency audio service (the app's sole audio transport), screens,
utility logger, and design tokens.

---

## Table of Contents

1. [Shared Types (`src/types.ts`)](#shared-types-src-typests)
2. [Protocol (`src/services/ObsProtocol.ts`)](#protocol-src-services-obsp protocolts)
3. [Ultra-Low-Latency Audio Service (`src/services/UltraLowLatencyAudioService.ts`)](#ultra-low-latency-audio-service)
4. [Home Screen (`src/screens/HomeScreen.tsx`)](#home-screen)
5. [Connected Screen (`src/screens/ConnectedScreen.tsx`)](#connected-screen)
6. [App Root (`src/App.tsx`)](#app-root)
7. [Logger (`src/utils/Logger.ts`)](#logger)
8. [Design Tokens (`src/styles/common.ts`)](#design-tokens)

---

## Shared Types (`src/types.ts`)

**File:** `src/types.ts`

Central type definitions and constants used across the mobile app.

### `AudioSource`

```ts
export type AudioSource = 'mic' | 'jack';
```

Android `MediaRecorder.AudioSource` mapping:

| Value | Android Constant | Label |
|-------|------------------|-------|
| `mic` | `MIC` | Built-in Mic |
| `jack` | `VOICE_COMMUNICATION` | Headset Jack / Wired Mic |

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

### `ConnectionErrorType`

```ts
export type ConnectionErrorType = 'network' | 'audio' | 'config' | 'unknown';
```

### `ConnectionMetrics`

```ts
export interface ConnectionMetrics {
  rttMs: number | null;                    // Round-trip time to OBS ACK (ms)
  lastAckAtMonotonicMs: number | null;     // Monotonic timestamp of last ACK
  phoneDroppedPackets: number | null;      // Packets dropped by phone queue
  phoneQueuedPackets: number | null;       // Packets currently queued on phone
  pendingAcknowledgements: number | null;  // ACKs awaiting from OBS
}
```

### `ConnectionState`

```ts
export interface ConnectionState {
  isConnected: boolean;
  isActive: boolean;
  isConnecting: boolean;
  isStopping: boolean;
  isReconnecting: boolean;
  retryAttempt: number | null;
  retryLimit: number;
  isMuted: boolean;
  level: number;           // 0..1 RMS
  error: string | null;
  errorType: ConnectionErrorType | null;
  nativeError: string | null;
  obshost: string | null;
  obsport: number | null;
  lastConnectedIP: string | null;
  metrics: ConnectionMetrics;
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

## Ultra-Low-Latency Audio Service (`src/services/UltraLowLatencyAudioService.ts`)

**File:** `src/services/UltraLowLatencyAudioService.ts`

Native-only audio transport — the app's sole path for audio. Bypasses the JS
bridge for audio data: `Mic → AudioRecord (5 ms chunks) → Native WebSocket
(OkHttp) → OBS Plugin`.

### Constants

| Constant | Value |
|----------|-------|
| `MAX_RECONNECT_ATTEMPTS` | `10` |
| `RECONNECT_DELAY_STEP_MS` | `1000` |
| `MAX_RECONNECT_DELAY_MS` | `10000` |

### Class Methods

| Method | Signature | Description |
|--------|-----------|-------------|
| `connect` | `(connection, audioSource, onStateChange) → Promise<boolean>` | Configures server, source, starts capture with retry |
| `testConnection` | `(connection) → Promise<number>` | Network-only RTT test (no microphone capture) |
| `setMuted` | `(muted: boolean) → void` | Applies mute natively (fills PCM with silence) |
| `disconnect` | `() → Promise<boolean>` | Stops capture, closes socket, clears subscriptions |
| `isConnected` | `() → boolean` | True if connected and native module is capturing |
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
invalid ACK, text message) stop the connection immediately.

---

## Home Screen (`src/screens/HomeScreen.tsx`)

**File:** `src/screens/HomeScreen.tsx`

Main connection and configuration screen.

### Features

- **OBS connection:** IP + port + Source ID input, port validation (1024–65535)
- **Connection test:** Network-only RTT test via the native module (no
  microphone capture)
- **Audio source:** 2 source options (mic, jack)
- **Connect/Disconnect:** Connecting starts microphone capture and audio
  transmission immediately; idempotent cleanup on disconnect, error, unmount
- **Mute:** Applies mute natively via `setMuted` (PCM filled with silence)
- **Subnet mismatch detection:** Warns if phone and OBS PC are on different /24s

### Constants

| Constant | Value |
|----------|-------|
| `DISCOVERY_TIMEOUT_MS` | `4000` |
| `DISCOVERY_CLIENT_TIMEOUT_MS` | `6000` |
| `METRICS_UI_INTERVAL_MS` | `250` |

---

## Connected Screen (`src/screens/ConnectedScreen.tsx`)

**File:** `src/screens/ConnectedScreen.tsx`

Connected screen shown while audio is flowing to OBS, with real-time meters,
RTT, and transport diagnostics.

### Displayed Metrics

| Metric | Source | Notes |
|--------|--------|-------|
| Mic Level | `state.level` | 0..1 RMS from audio callback |
| Transport ACK RTT | `state.metrics.rttMs` | Send-to-ACK round trip, not playback |
| RTT Staleness | `state.metrics.lastAckAtMonotonicMs` | Stale after 2000 ms without ACK |
| Queued Packets | `state.metrics.phoneQueuedPackets` | Phone-side transport queue |
| Pending ACKs | `state.metrics.pendingAcknowledgements` | Awaiting OBS acknowledgement |
| Dropped Packets | `state.metrics.phoneDroppedPackets` | Phone-side dropped packets |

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
