# ojowaPTM — System Architecture

Turn your Android phone into a wireless microphone for OBS over WiFi.

```
Phone (Android, React Native)  ◄──WebSocket WiFi──►  PC (OBS + ojowaPTM plugin)
  • AudioRecord (48kHz s16le mono)                  • Binary PCM receiver
  • Versioned messages and ACKs                       • OBS audio_render source
```

---

## Architecture Overview

The phone captures audio natively and sends it over a single WebSocket path to
the shared OBS plugin receiver.

### Audio Path (Native, Ultra-Low-Latency)

```
Android Mic
  → AudioRecord (48kHz, mono, s16le, 5ms chunks)
  → Native OkHttp WebSocket (bypasses JS bridge)
  → WebSocket binary frames (ojowaptm-audio-v1)
     ws://<OBS-host>:4455/audio?source=<source_id>
  → OBS plugin shared WebSocket server (one port for all sources)
  → PcmJitterBuffer (250 ms max, per source)
  → OBS audio render callback (float planar)
```

Audio data never crosses the JS bridge. Only control events (RTT, stats, level,
errors) cross the bridge via React Native NativeEventEmitter. Connecting starts
microphone capture and audio transmission immediately — there is no separate
start step after the connection succeeds.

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
│  ┌─────────────┐  ┌──────────────────────────────────────────────┐ │
│  │  HomeScreen │  │  ConnectedScreen (connected view)            │ │
│  │  (React)    │  │  (React)                                     │ │
│  └──────┬──────┘  └────────────────────┬─────────────────────────┘ │
│         │                              │                            │
│         ▼                              ▼                            │
│  ┌──────────────────────────────────────────────────────────────┐   │
│  │  UltraLowLatencyAudioService (JS facade)                     │   │
│  │  └─ UltraLowLatencyAudio (native)                            │   │
│  │       (AudioRecord capture + OkHttp WebSocket)               │   │
│  └────────────────────────────┬─────────────────────────────────┘   │
│                               │                                     │
│                               ▼                                     │
│                        WiFi (LAN)                                   │
│                               │                                     │
│                               ▼                                     │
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
│  │     (250 ms max, per source)                                     │   │
│  └─────────────────────────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────────────┘
```

## Data Flow Details

### PCM Path

1. `UltraLowLatencyAudioModule.captureLoop` reads `AudioRecord` → byte[]
2. If muted, `Arrays.fill(pcm, 0)`
3. `buildAudioMessage(sequence, pcm)` → byte[] (4-byte LE seq + PCM)
4. Push to `ArrayBlockingQueue<AudioPacket>` (capacity 4, drop-oldest)
5. `networkLoop` pops packet → `webSocket.send(ByteString.of(bytes))`
6. Plugin receives, validates, queues, ACKs
7. Plugin ACK → `handleAcknowledgement` → `sendRtt` event → JS UI

---

## State Machine

```
IDLE ──(CONNECT)──► CONNECTING ──(WS open + capture started)──► LIVE
   ▲                │  │                                  │
   │                │  └─(failure)──► RECONNECTING (≤10)──┘
   │                │                                      │
   │                └─(retry exhausted)──► ERROR ──(DISCONNECT)─┘
   │                                               │
   └─(DISCONNECT / error / unmount)────────────────┘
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
| `UltraLowLatencyAudioService` | JS + capture + network | Static generation flag, operation IDs |
| `UltraLowLatencyAudioModule` | RN thread + capture + network | `Atomic*` fields + `synchronized` |
| `PcmJitterBuffer` | Network + OBS render | `std::mutex` |
| `AudioWebSocketServer` | Asio io_service thread | Single-threaded event loop |
