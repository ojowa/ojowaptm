# ojowaPTM — System Architecture

Turn your Android phone into a wireless microphone for OBS over WiFi.

```
Phone (Android, React Native)  ◄──WebSocket WiFi──►  PC (OBS + ojowaPTM plugin)
  • AudioRecord (48kHz s16le mono)                  • Binary PCM receiver
  • Versioned messages and ACKs                       • OBS audio_render source
```

---

## Architecture Overview

The system has two independent audio paths and a shared OBS plugin receiver.

### Path 1: Standard Mode (JS Bridge)

```
Android Mic
  → AudioRecord (48kHz, mono, s16le, 20ms chunks)
  → Base64-encode PCM
  → React Native bridge (AudioMicModule → AudioCaptureService)
  → JavaScript (WebSocketStreamService)
  → WebSocket binary frames (ojowaptm-audio-v1)
  → OBS plugin WebSocket server
  → PcmJitterBuffer (250 ms max)
  → OBS audio render callback (float planar)
```

PCM is Base64-encoded when crossing the native↔JS boundary, then re-encoded to
binary before sending over WebSocket.

### Path 2: Ultra-Low-Latency Mode (Native)

```
Android Mic
  → AudioRecord (48kHz, mono, s16le, 5ms chunks)
  → Native OkHttp WebSocket (bypasses JS bridge)
  → WebSocket binary frames (ojowaptm-audio-v1)
  → OBS plugin WebSocket server
  → PcmJitterBuffer (250 ms max)
  → OBS audio render callback (float planar)
```

Audio data never crosses the JS bridge. Only control events (RTT, stats, level,
errors) cross the bridge via React Native NativeEventEmitter.

### OBS Plugin Receiver

```
Phone WebSocket client
  → AudioWebSocketServer (websocket++)
     → Validates subprotocol (ojowaptm-audio-v1)
     → One-client policy
     → Decodes audio message (4-byte LE seq + s16le PCM)
     → Sends 4-byte LE binary ACK
     → Enqueues into PcmJitterBuffer
  → OBS audio_render callback
     → Reads from jitter buffer
     → Duplicates mono to all output channels
     → Outputs float planar to OBS
```

---

## Component Diagram

```
┌─────────────────────────────────────────────────────────────────────┐
│                         ANDROID PHONE                               │
│  ┌─────────────┐  ┌──────────────────┐  ┌─────────────────────┐   │
│  │  HomeScreen │  │ StreamingScreen  │  │  StreamingScreen    │   │
│  │  (React)    │  │   (React)        │  │   (React Native)    │   │
│  └──────┬──────┘  └────────┬─────────┘  └──────────┬──────────┘   │
│         │                  │                         │              │
│         ▼                  ▼                         ▼              │
│  ┌─────────────────────────────────────────────────────────────┐   │
│  │  AudioCaptureService (standard)      ULLStreamService       │   │
│  │  └─ AudioMicModule (native)          └─ UltraLowLatencyAudio│   │
│  │       (AudioRecord)                    (OkHttp WS)           │   │
│  └─────────────────────────────────────────────────────────────┘   │
│                          │                                          │
│                          ▼                                          │
│                   WiFi (LAN)                                        │
│                          │                                          │
│                          ▼                                          │
│  ┌─────────────────────────────────────────────────────────────┐   │
│  │                    OBS + ojowaPTM PLUGIN                      │   │
│  │  ┌─────────────────┐                        ┌───────────────┐  │   │
│  │  │  WebSocket++    │                        │  OBS Source   │  │   │
│  │  │  Server         │                        │  Render CB    │  │   │
│  │  │  (port 4455)    │                        │  (48 kHz)     │  │   │
│  │  └────────┬────────┘                        └───────┬───────┘  │   │
│  │           │                                         │           │   │
│  │           ▼                                         ▼           │   │
│  │     PcmJitterBuffer ◄───────────────────────────────┘           │   │
│  │     (250 ms max)                                                 │   │
│  └─────────────────────────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────────────┘
```

## Data Flow Details

### Standard Mode PCM Path

1. `AudioMicModule` reads `AudioRecord` → byte[]
2. Byte[] → Base64 string → `onAudioData` event → JS
3. `AudioCaptureService` decodes Base64 → `Int16Array`
4. JS callback: if muted, `pcm.fill(0)`; then `WebSocketStreamService.sendPcm()`
5. `sendPcm` validates config (48k/16/mono/s16le), size ≤ 8192 bytes
6. `ObsProtocol.encodeAudioMessage(seq, pcm)` → `Uint8Array`
7. `socket.send(bytes)` → WebSocket binary frame
8. Plugin receives, validates, queues, ACKs
9. JS `AckTracker.acknowledge(seq)` → RTT in ms → UI

### Ultra-Low-Latency PCM Path

1. `UltraLowLatencyAudioModule.captureLoop` reads `AudioRecord` → byte[]
2. If muted, `Arrays.fill(pcm, 0)`
3. `buildAudioMessage(sequence, pcm)` → byte[] (4-byte LE seq + PCM)
4. Push to `ArrayBlockingQueue<AudioPacket>` (capacity 4, drop-oldest)
5. `networkLoop` pops packet → `webSocket.send(ByteString.of(bytes))`
6. Plugin receives → same as standard path
7. Plugin ACK → `handleAcknowledgement` → `sendRtt` event → JS UI

---

## State Machine

```
IDLE ──(START)──► CONNECTING ──(WS open + subprotocol)──► STREAMING
   ▲                │  │                                  │
   │                │  └─(failure)──► RECONNECTING (≤10)──┘
   │                │                                      │
   │                └─(retry exhausted)──► ERROR ──(STOP)─┘
   │                                               │
   └─(STOP / disconnect / error / unmount)─────────┘
         (idempotent teardown: stops capture, closes WS,
          clears timers, resets metrics)
```

---

## Ports

| Service | Port | Protocol | Purpose |
|---------|------|----------|---------|
| WebSocket audio | 4455 (configurable) | TCP | PCM audio from phone to OBS plugin |
| OBS built-in WS | 4455 | TCP | **Conflict** — plugin uses same default port |

Port 4455 is also used by OBS's built-in obs-websocket server. If the plugin
cannot bind, change `listen_port` in the OBS source properties and configure
the phone app to use the same port.

---

## Thread Safety

| Component | Threads | Synchronization |
|-----------|---------|-----------------|
| `AudioCaptureService` | JS + native capture | Promise queue serialization, generation counter |
| `ULLStreamService` | JS + capture + network | Static generation flag, operation IDs |
| `AudioMicModule` | RN thread + capture thread | `lifecycleLock` + `AtomicBoolean` |
| `UltraLowLatencyAudioModule` | RN thread + capture + network | `Atomic*` fields + `synchronized` |
| `PcmJitterBuffer` | Network + OBS render | `std::mutex` |
| `AudioWebSocketServer` | Asio io_service thread | Single-threaded event loop |
