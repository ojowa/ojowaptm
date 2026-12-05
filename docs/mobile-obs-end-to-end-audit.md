# Mobile-to-OBS End-to-End Audit (HISTORICAL)

> **⚠️ This document is historical.** It audits an earlier version of the code
> with **two audio paths** (standard JS bridge + ultra-low-latency) and six
> audio source options. The app now has **one native path**
> (`UltraLowLatencyStreamService` + `UltraLowLatencyAudioModule`) and two audio
> source options (`mic`, `jack`). Findings below are retained as a record of
> past remediation; do not use this document to describe the current code.

**Date:** 2026-12-02
**Scope:** Android mobile audio capture, connection, transport, OBS plugin ingestion and rendering, mobile UI state, and latency reporting.
**Type:** Code audit and phased remediation record. Findings describe the original code; implementation status is tracked below.

## Executive summary

The project streams Android microphone audio to OBS over WiFi using WebSocket.

**Transport:** Both Android senders use `ws://<OBS-host>:4455/audio` with subprotocol
`ojowaptm-audio-v1`; binary messages carry a little-endian sequence number and
mono s16le PCM (48 kHz).

**Two sender paths:**

1. **Standard mode:** Android `AudioRecord` emits PCM through the React Native
   bridge; TypeScript packages it into WebSocket binary messages.
2. **Ultra-low-latency mode:** Android `AudioRecord` and a native WebSocket send
   PCM directly, bypassing the JS bridge for audio data.

**OBS plugin:** Accepts the WebSocket connection, validates the protocol,
queues audio in a bounded jitter buffer (~250 ms), and exposes an OBS audio
source that renders mono s16le to float planar output.

The main operational concerns remaining before release:

- Live device testing has not yet been performed against a phone and OBS.
- First-time setup order should be explicit (add OBS source before connecting).
- OBS channel conversion needs live validation in mono/stereo configurations.
- Old signing material remains in Git history and must be cleaned up.

These are code-inspection findings. No physical-device or live OBS network test was performed.

## Current state summary (WebSocket transport)

The project has migrated from raw TCP to WebSocket. Both Android senders now use
`ws://<OBS-host>:4455/audio` with subprotocol `ojowaptm-audio-v1`; binary message
boundaries carry a little-endian sequence number and mono s16le PCM, and the
plugin returns four-byte binary ACKs.

| Area | Status |
|------|--------|
| Protocol framing | ✅ WebSocket message boundaries replace TCP stream framing |
| Timestamp/RTT | ✅ Matching-ACK RTT using phone monotonic clock (`performance.now()`) |
| Mute | ✅ Standard mode sends silence PCM via `isMutedRef`; low-latency uses native mute |
| Teardown | ✅ Centralized, idempotent stop/cleanup across stop, disconnect, error, unmount |
| Connection test | ✅ Network-only ping/PONG; no microphone capture |
| Retries | ✅ Capped at 10 attempts with 1–10 s increasing delay, shared session budget |
| Port changes | ✅ Listener rebinds and advertises active bound port |
| TypeScript | ✅ `tsc --noEmit` passes |
| Tests | ✅ 4 suites, 20 tests pass (`npm test -- --runInBand`) |
| Android build | ✅ `:app:compileDebugJavaWithJavac` passes |
| Plugin build | ✅ Windows DLL builds; CTest passes (2/2) |
| Live device testing | ⚠️ Not yet performed against a phone + running OBS |

## Current transport status

The TCP-specific findings and phase notes below document the audited baseline;
they are historical and are superseded for the current transport by the
WebSocket migration. Both Android senders now use `ws://<OBS-host>:4455/audio`
with subprotocol `ojowaptm-audio-v1`; binary message boundaries carry a
little-endian sequence number and mono s16le PCM, and the plugin returns
four-byte binary ACKs. The plugin's
WebSocket endpoint is separated into `obs-plugin/src/audio_websocket_server.*`,
and its source properties expose WebSocket port/status and bind failures.

The current protocol, deployment caveats, and plugin structure are documented
in [AUDIO_PIPELINE.md](./AUDIO_PIPELINE.md),
[OBS Plugin Architecture](./obs-plugin-architecture.md), and
the [README protocol section](../README.md#websocket-protocol). This migration
was build- and unit-validated; live Android/OBS network behavior still needs
device-level testing.

## Phase 1 implementation status

Phase 1 implemented the OBS/plugin receiver and protocol-v1 contract. At that stage, the Android senders still used the old 18-byte format; Phase 2 has since upgraded them as recorded below.

- **Protocol contract:** Defined the 24-byte little-endian v1 header in the README and plugin protocol header. It includes magic, version, frame type, header size, sequence, payload size, sample rate, channels, and bit depth. Audio is currently limited to 48 kHz mono s16le with payloads up to 8192 bytes.
- **TCP parsing and responses:** Added a buffered parser for fragmented and coalesced TCP data, validates header and payload bounds, queues complete frames, replies with ACK after accepting audio into the queue, and replies with PONG to pings.
- **Queue and audio output:** Queue is bounded to approximately 250 ms and reports depth, age, and dropped-frame metrics. OBS rendering converts mono s16le to float planar output, duplicates mono to each requested output channel (up to 8), fills fixed 1024-frame blocks, and reports unsupported OBS output sample rates/channel counts.
- **Listener lifecycle and documentation:** Listener remains tied to an OBS source instance. Port changes trigger a rebind, and source properties expose listener/connection status and errors. README now instructs users to add the OBS source before connecting.
- **Verification:** Windows Release build succeeded for `ojowaPTM-obs` and `ojowaPTM-protocol-tests`; CTest passed the protocol test (1/1). Tests cover golden bytes, fragmented/coalesced frames, malformed headers, control frames, and truncated input. No live OBS/Android integration test was performed.
- **Still requiring integration verification:** Phase 2 has since updated both mobile senders and added ACK/PONG handling (see below). The complete app/plugin path, conversion behavior, and listener rebind have not yet been exercised against a running OBS instance and phone.

## Phase 2 implementation status

Both Android sender paths now use protocol v1. The README's old-build warning has been replaced with a coordinated app/plugin compatibility note.

- **Standard React Native sender:** Added the production frame encoder and incremental ACK/PONG parser in [ObsProtocol.ts](./../src/services/ObsProtocol.ts). The service assigns wrapping sequence numbers, matches acknowledgements using `performance.now()`, parses fragmented/coalesced responses, honors the TCP library's write backpressure, and drops new audio rather than growing a stale-data queue. Protocol tests exercise golden audio bytes, fragmented/coalesced control responses, malformed control frames, duplicate/unknown ACKs, and fake-clock RTT.
- **Native low-latency sender:** Replaced capture-thread socket writes with a bounded four-frame producer/consumer queue, a network writer, and a dedicated ACK reader. ACKs are matched by sequence using Android's monotonic clock. Oldest queued audio is discarded on overflow; ACK timeout, socket, and capture failures emit native errors for the JS stream service to stop and clean up.
- **Connection test and UI:** The Test button now calls a native ping/PONG check on a temporary socket. It does not request microphone permission or start `AudioRecord`. Streaming UI reports **OBS round-trip time** from matching audio ACKs, not one-way latency.
- **Verification:** `npm test -- --runInBand` passes (2 suites, 12 tests); `tsc --noEmit` passes; Android `:app:compileDebugJavaWithJavac` succeeds; targeted ESLint reports no errors (three existing HomeScreen warnings remain). `npm audit --omit=dev` reports 10 dependency advisories, including critical `cross-spawn` and high `image-size`; no broad dependency upgrades were applied because some suggested fixes require a breaking React Native upgrade.
- **Not yet verified:** No live phone-to-OBS session or forced network-stall test was performed. Native queue behavior, runtime failure cleanup, ping/PONG on-device, and actual RTT display still require Android/OBS integration testing. A successful ACK means the plugin validated and queued the audio frame, not that OBS has rendered it.

## Phase 3 implementation status

Phase 3 hardens lifecycle ownership, makes mute/source controls truthful, and reports fresh ACK-based RTT for both sender modes.

- **Lifecycle and teardown:** HomeScreen now uses one idempotent cleanup operation for user stop, transport disconnect, startup/audio/native errors, and unmount. It invalidates stale async operations, resets stream state and metrics, closes both transports, and surfaces cleanup errors. Standard capture operations are serialized; Android AudioRecord uses a worker-owned recorder and stop waits for its thread to exit and release it. Native startup methods now resolve/reject promises instead of relying on a fixed delay.
- **Mute and sources:** Standard mode reads mute from a ref and sends silence PCM while muted; low-latency mode applies the same mute state natively. Standard source changes serialize stop/source/restart. Low-latency source selection is passed to the native module; active-mode changes are explicitly rejected in the UI. Both Android modules now reject unknown source names, and `voice_recognition` maps to Android's `VOICE_RECOGNITION`.
- **Metrics and UI:** Both transport callbacks deliver matching-ACK RTT into one typed metric state. Metric renders are throttled to at most four per second; the streaming screen shows no RTT before the first ACK and marks the last measured RTT stale after two seconds without one. Last-send age was removed. Backpressure warnings remain visible while connected.
- **Focused tests:** Added tests for serialized start/stop, active source restart, and capture-start failure cleanup.
- **Verification:** `npm test -- --runInBand` passes (3 suites, 15 tests); `tsc --noEmit` passes; Android `:app:compileDebugJavaWithJavac` succeeds; `git diff --check` passes. Targeted ESLint reports no errors (three existing HomeScreen warnings remain).
- **Still requiring device verification:** No live Android/OBS run has confirmed repeated physical start/stop cycles, hardware source routing, mute audibility, or unplugged/network-stall behavior. Those checks require a phone and active OBS plugin.

## Phase 4 implementation status

- **Reconnect behavior:** Wi-Fi retries now share one connection session and retry budget across all attempts. There are up to 10 retries with increasing 1–10 second delays. Explicit stop cancels the retry timer and resolves a pending connect; socket callbacks are guarded by session and socket identity. The UI shows retry progress and permits cancelling an initial connection or stopping a live reconnect.
- **Port behavior:** The plugin already rebinds when `listen_port` changes. It clears the advertised bound port before rebinding, sets it only after a successful bind, clears it on failure. README now documents the live rebind, active port, TCP firewall ports, and retry/cancel behavior.
- **Verification:** `npm test -- --runInBand` passes (4 suites, 20 tests), including retry exhaustion, budget preservation across successful retry, explicit and reentrant cancellation, and stale socket close. `tsc --noEmit`, Android `:app:compileDebugJavaWithJavac`, and `git diff --check` pass. Targeted ESLint reports no errors (three existing HomeScreen warnings remain).
- **Still requiring device verification:** Real firewall outcomes, and OBS listener rebind behavior have not been tested with a phone and running OBS instance.

## Severity guide

- **P1 — High:** Likely to block setup, corrupt/lose audio, misreport important state, or violate an expected control such as mute.
- **P2 — Medium:** Causes mode-specific failures, unreliable recovery, misleading behavior, or a significant operational limitation.
- **P3 — Lower:** Documentation, test quality, or hardening concerns that should be resolved but are not the primary runtime blockers.

## Findings

### Current findings (WebSocket transport)

These findings apply to the current WebSocket-based transport and require
attention before release.

#### P1 — New-user setup order can connect before the OBS listener exists

The plugin registers its source during module load, but the WebSocket listener
is started by the source instance's create callback. The README instructs users
to add the OBS source before connecting from the phone. On a fresh setup, the
connection can therefore happen before the listener exists.

**Evidence:** [README setup steps](./../README.md#usage), [OBS source creation and listener startup](./../obs-plugin/src/ojowaPTM-audio-source.cpp), [module registration](./../obs-plugin/src/ojowaPTM-audio-source.cpp).

**Recommendation:** Either start the listener independently of an OBS source
instance, or make the required order explicit: add the `ojowaptm`
source in OBS first, then scan/connect from the phone.

#### P1 — OBS audio rendering channel mapping not live-tested

The plugin converts mono s16le input to float planar output and duplicates mono
to each requested output channel (up to 8). This is build-verified and covered
by unit tests, but tone/channel behavior has not been tested in a live OBS
session with mono and stereo output configurations.

**Evidence:** [OBS render conversion](./../obs-plugin/src/ojowaPTM-audio-source.cpp).

**Recommendation:** Validate mono input produces correct audio without
speed/pitch change in mono and stereo OBS configurations; confirm all output
channel planes are populated.

#### P1 — Transport is unauthenticated and unencrypted

The plugin listens on all interfaces and accepts plain `ws://` audio. There is
no TLS and no authentication. The README already warns to use trusted networks;
treat network trust as a deployment requirement.

**Recommendation:** Preserve the security note. Consider TLS and authentication
as a separate future design; do not ship without the trusted-network warning.

#### P3 — Release signing credentials must not be committed

The previously used Android signing material was present in repository history.
A replacement certificate is configured for app version 1.0.6 (version code 4).
The old signing material remains in Git history and must not be reused.

**Recommendation:** Keep signing configuration in protected local/CI secrets.
Perform repository-history cleanup and remove old remote secrets. Existing
sideloaded installs signed with the previous certificate must be uninstalled
before installing the replacement build.

---

### Legacy findings (superseded by WebSocket migration)

The following findings described the pre-migration raw TCP transport. They are
retained for historical reference only; all have been resolved by the WebSocket
migration documented in [Phase 2](#phase-2-implementation-status).

| # | Legacy finding | Resolution |
|---|---------------|------------|
| P1 | TCP stream has no payload framing; receiver assumes packet boundaries TCP does not provide | WebSocket message boundaries replace TCP stream reads; each binary message is a complete frame |
| P1 | Standard-mode 64-bit timestamp encoded high-then-low, mismatching receiver's little-endian reconstruction | Replaced with matching-ACK RTT using phone monotonic clock (`performance.now()`); no sender-vs-receiver clock comparison |
| P1 | Low-latency timestamps use `SystemClock.elapsedRealtimeNanos()` vs OBS `system_clock` — incompatible clock origins | RTT measured locally from ping/audio send to matching ACK; no cross-device clock subtraction |
| P1 | Mobile latency UI reads `state.last_latency_ms`, absent from `StreamState`; fixed estimates presented as measured | Typed `StreamMetrics` with `rttMs` and `lastAckAtMonotonicMs`; UI shows no RTT before first ACK, marks stale after 2s |
| P1 | Standard-mode mute uses stale React state closure; UI indicates muted while PCM still sent | Mute read via `isMutedRef`; standard mode sends silence PCM (`pcm.fill(0)`) while muted |
| P1 | Connection loss leaves standard-mode `AudioCaptureService` running; home-screen unmount doesn't stop capture | Centralized idempotent teardown invoked on stop, disconnect, capture error, startup failure, and unmount |
| P1 | Connection-test button starts real microphone capture and transmits PCM | Test sends a silent audio test message (`Int16Array([0])`) without starting `AudioRecord`; awaits socket cleanup |
| P2 | Wi-Fi connection timeout rejection unhandled in `toggleStream` (no `catch`) | Connection errors caught; UI shows actionable network error; resources cleaned up |
| P2 | Reconnect retry counter reset on every `connect`; `MAX_RECONNECT` never reached | Retry counter persists across scheduled attempts; capped at 10 with 1–10 s delay; canceled on explicit stop |
| P2 | Low-latency socket writes run on capture thread; blocked socket stalls mic reads | Separate network writer thread with bounded four-frame queue; capture loop never blocks on socket I/O |
| P2 | Native error listener removed after 3.5s startup check; later failures unobserved | Error/status subscriptions remain active for the whole stream; failures transition UI to stopped/error |
| P2 | Low-latency audio source hard-coded to `"mic"`; source changes don't route to active module | Source changes route to active native module; invalid sources explicitly rejected; `voice_recognition` maps to `VOICE_RECOGNITION` |
| P2 | Standard capture teardown doesn't join worker thread; rapid restart causes recorder races | Start/stop serialized; old capture thread joined before new recorder created |

## P3 — Documentation, tests, and operational hardening

- **Protocol documentation.** README now documents the WebSocket audio contract
  (sequence number + mono s16le PCM, ACK semantics, ports/firewall), setup order,
  RTT vs queue age, and the unauthenticated transport warning. See
  [README protocol section](./../README.md#websocket-protocol).
- **Tests exercise production packet code.** `ObsProtocol.ts` encodes/decodes
  the exact wire bytes used in production; Jest tests cover golden bytes,
  fragmented/coalesced responses, malformed frames, duplicate/unknown ACKs, and
  fake-clock RTT. CTest covers protocol encoding/validation, PCM conversion, and
  jitter-buffer behavior.
- **Test command is available.** `jest` is a devDependency; `npm test -- --runInBand`
  runs the mobile test suite successfully.
- **Type-check passes.** `tsc --noEmit` completes without errors. `StreamState`
  uses typed `StreamMetrics`; `updateAudioSource` takes `AudioSource`.
- **Transport is unauthenticated and unencrypted.** The plugin listens on all
  interfaces and accepts plain `ws://` audio. The README already warns to use
  trusted networks; treat network trust as a deployment requirement.
- **Release signing configuration.** Credentials are not committed; protected CI
  secrets (`ANDROID_RELEASE_KEYSTORE_BASE64`, `WINDOWS_SIGNING_CERT`, etc.) are
  used. Debug builds work without release signing secrets.

## Recommended remediation order

The following items remain outstanding before release:

1. [ ] **Live device testing** — Run a phone-to-OBS session to confirm
   connection, audio rendering, RTT display, and reconnect behavior
   end-to-end.
2. [ ] **First-time setup order** — Make the OBS-source-first order explicit in
   the README, or start the listener independently of a source instance.
3. [ ] **OBS channel conversion live validation** — Verify mono input produces
   correct audio in mono and stereo OBS configurations.
4. [ ] **Repository-history cleanup** — Remove old signing material from Git
   history and rotate any exposed remote secrets.

Previously listed items 1–4 (TCP framing, timestamps, mute, teardown) are
resolved by the WebSocket migration and are tracked as legacy findings above.

## Detailed implementation task plan

The following phased plan tracks implementation status. It assumes a **coordinated breaking protocol change**: ship the updated Android app and OBS plugin together. The plugin rejects an old or unsupported protocol rather than attempting to decode it as audio.

### Phase 0 — Define the wire contract

#### Task 0.1 — Specify protocol v1

**Files:** [src/types.ts](./../src/types.ts), [WebSocketStreamService.ts](./../src/services/WebSocketStreamService.ts), [ObsProtocol.ts](./../src/services/ObsProtocol.ts), [UltraLowLatencyAudioModule.java](./../android/app/src/main/java/com/ojowacam/ojowaPTM/UltraLowLatencyAudioModule.java), [ojowaPTM-audio-source.cpp](./../obs-plugin/src/ojowaPTM-audio-source.cpp), [README.md](./../README.md).

**Implementation:**

- Replace the implicit `header + remaining TCP data` convention with a fixed, versioned header and a declared payload length.
- Define fixed byte offsets, integer widths, byte order, allowed frame types, sample formats, and maximum payload size in one written protocol specification.
- Include at minimum: magic, protocol version, frame type, header size, sequence number, payload length, sample rate, channel count, and bit depth.
- Use frame types for audio, connection-test ping, and acknowledgements. Ping must not require opening the microphone.
- Echo the sequence number in an acknowledgement after a complete frame is received and accepted. The app can then measure round-trip time using a monotonic clock local to the phone. Label this value as **OBS round-trip time**, not one-way latency.
- Do not compare Android monotonic timestamps directly to a Windows wall clock. If a separate receiver-side queue metric is added, calculate it entirely with the OBS host's monotonic clock and label it separately.
- Validate the header and payload bounds before allocating or queuing audio. Reject unsupported versions, types, sample formats, and payload sizes.

**Acceptance criteria:**

- The protocol document gives byte-for-byte layouts and at least one golden audio frame, ping, and acknowledgement.
- Both mobile implementations and the plugin use the same version and framing rules.
- Unknown versions, malformed headers, truncated frames, and oversized payloads fail cleanly with a diagnosable error.
- The app and plugin are released together; no silent fallback to the old unframed protocol remains.

**Depends on:** none.

**Status:** The protocol contract is implemented on the plugin/documentation side. Mobile encoding, response parsing, and coordinated deployment remain in Phase 2.

### Phase 1 — Make the OBS receiver correct and observable

#### Task 1.1 — Implement a framed TCP decoder

**Files:** [ojowaPTM-audio-source.cpp](./../obs-plugin/src/ojowaPTM-audio-source.cpp), optionally a dedicated protocol header/source under `obs-plugin/src`.

**Implementation:**

- Replace the separate “read fixed header, then read body until the next header” loops with a buffered decoder that can consume arbitrary TCP fragments and multiple coalesced frames.
- Read exactly the declared payload length before exposing an audio frame to the audio queue.
- Treat `recv == 0` as peer closure, regardless of the current socket error value. Handle nonblocking `EWOULDBLOCK` separately from EOF and fatal socket errors.
- Validate channels, bit depth, sample rate, payload alignment, and maximum frame length; track sequence continuity and log discontinuities.
- Queue complete audio frames only. Bound the queue by audio duration/bytes rather than `recv` call count; count and expose dropped frames.
- Send a matching ACK for accepted audio frames and a PONG for test pings. Do not ACK malformed frames as successful.
- Ensure plugin shutdown and client disconnect reliably close sockets and wake/join worker threads.

**Acceptance criteria:**

- Decoder tests pass for one-byte fragmentation, split headers, split payloads, multiple frames in one read, malformed magic/version, short EOF, invalid payload size, and disconnect during a frame.
- Repeated audio frames never cause PCM bytes to be interpreted as a header.
- A client disconnect is detected promptly without a busy loop.
- Queue depth stays within the configured bound under a simulated slow renderer.

**Depends on:** Task 0.1.

**Status:** Implemented. Parser and queue behavior are covered by protocol unit tests. Network disconnect/EOF behavior and slow-renderer queue behavior still need integration coverage.

#### Task 1.2 — Correct OBS audio conversion

**Files:** [ojowaPTM-audio-source.cpp](./../obs-plugin/src/ojowaPTM-audio-source.cpp).

**Implementation:**

- Convert each complete mono `s16le` frame to the float planar format expected by OBS.
- Use the incoming channel count to interpret input data, and the callback's output channel count only to select the output conversion.
- Populate every requested output channel plane. For mono input, explicitly duplicate to left/right where the requested OBS layout requires it; define behavior for unsupported layouts.
- Keep frame count and sample-rate handling correct; reject unsupported sample rates or implement explicit resampling instead of silently interpreting them.
- Ensure audio buffers remain valid for the duration required by OBS and do not overwrite storage still in use.
- Handle empty queue/silence according to the OBS audio callback contract; do not return success with uninitialized output.

**Acceptance criteria:**

- A mono tone is audible without speed/pitch change in mono and stereo OBS configurations.
- Channel planes contain the expected samples and silence is deterministic when no frame is queued.
- Queue drops, underflows, and unsupported formats are observable in logs or source properties.

**Depends on:** Task 1.1.

**Status:** Implemented for 48 kHz mono input and 1–8 OBS output channels. Build verified; tone/channel behavior has not been tested in a live OBS session.

#### Task 1.3 — Make listener lifecycle and port configuration truthful

**Files:** [ojowaPTM-audio-source.cpp](./../obs-plugin/src/ojowaPTM-audio-source.cpp), [README.md](./../README.md).

**Implementation:**

- Choose and implement one lifecycle: either start networking when the plugin loads, or retain per-source listeners and document that the OBS source must be added before connecting.
- Ensure the listener refers to the active port.
- When a configured port changes, stop and rebind the listener safely before advertising the new port; alternatively disable the setting while active and communicate that it requires source restart.
- Publish connection status, connected peer, queue/drop metrics, and listener errors in OBS properties without racing settings updates.
- Ensure destruction terminates the listener and its workers even when a client is connected.

**Acceptance criteria:**

- On a clean install, following the documented order results in a successful TCP connection.
- Changing the configured port either takes effect immediately and is connectable, or is explicitly blocked until restart.
- OBS shows the actual listener state and port, not merely the requested setting.

**Depends on:** Task 1.1.

**Status:** Implemented using the per-source listener lifecycle. The active port is rebound and reported, and README documents the required setup order. Runtime rebind behavior remains unverified against OBS and a phone.

### Phase 2 — Update both mobile senders to protocol v1

#### Task 2.1 — Standard React Native TCP sender

**Files:** [WebSocketStreamService.ts](./../src/services/WebSocketStreamService.ts), [AudioCaptureService.ts](./../src/services/AudioCaptureService.ts), [WebSocketStreamService.test.ts](./../src/services/__tests__/WebSocketStreamService.test.ts).

**Implementation:**

- Move header/frame construction into production code that can be unit-tested directly; remove the test's independent duplicate encoder.
- Encode all multi-byte fields using the specified byte order and exact field widths.
- Assign monotonically increasing sequence numbers, track pending ACKs, and calculate RTT with a monotonic phone clock.
- Add a receive parser for ACK/PONG frames. Handle fragmented and coalesced server responses just as carefully as the plugin handles incoming frames.
- Respect send-buffer/backpressure behavior. Bound pending data and define whether stale audio is dropped rather than allowing latency to grow without limit.
- Return structured connect/send errors rather than logging and silently continuing when audio cannot be delivered.

**Acceptance criteria:**

- Golden-byte tests match the protocol specification exactly.
- ACK sequence matching produces expected RTT in a fake-clock test and ignores duplicate/unknown ACKs.
- Simulated disconnect, partial response, and full send buffer do not create an unbounded queue or unhandled promise rejection.

**Depends on:** Tasks 0.1 and 1.1.

**Status:** Implemented. Production v1 encoding, buffered response parsing, bounded ACK tracking, monotonic RTT, and write-backpressure dropping are in place. Golden-byte, parser-fragmentation, and fake-clock ACK tests pass; live socket backpressure/disconnect simulation remains unverified.

#### Task 2.2 — Native low-latency sender and connection test

**Files:** [UltraLowLatencyAudioModule.java](./../android/app/src/main/java/com/ojowacam/ojowaPTM/UltraLowLatencyAudioModule.java), [UltraLowLatencyStreamService.ts](./../src/services/UltraLowLatencyStreamService.ts).

**Implementation:**

- Use the same protocol-v1 frame builder and sequence/ACK semantics as standard mode.
- Make the network worker responsible for socket I/O. Use a bounded producer/consumer queue between capture and network writing, with an explicit low-latency overflow policy.
- Add a dedicated ACK/PONG reader so the capture loop does not block waiting for network responses.
- Use monotonic time only for measuring local send-to-ACK RTT; do not send a boot-relative timestamp for subtraction against OBS wall-clock time.
- Keep native error/status subscription active throughout the stream. Propagate socket closure, write failure, capture failure, and ACK timeout to the JS stream controller.
- Turn the Test button into a ping/pong check that never starts `AudioRecord`; await completion and close its socket before showing success.
- Ensure failed AudioRecord initialization releases any partially created recorder and socket resources.

**Acceptance criteria:**

- The connection test works without microphone permission and sends no audio frames.
- A forced network stall does not block the AudioRecord read loop indefinitely.
- Runtime socket/capture failure changes the app to an error/stopped state and leaves no worker or socket behind.
- RTT is measured locally from ping/audio send to matching ACK and is clearly labelled as RTT.

**Depends on:** Tasks 0.1, 1.1, and 2.1's agreed protocol behavior.

**Status:** Implemented and Android-compiled. Native audio uses protocol v1 and a four-frame bounded queue with separate writer/ACK reader threads. The Test button performs ping/PONG without capture, and runtime native errors remain subscribed while streaming. Device-level network-stall and lifecycle tests remain outstanding.

### Phase 3 — Make mobile stream state and controls reliable

#### Task 3.1 — Centralize lifecycle and teardown

**Files:** [HomeScreen.tsx](./../src/screens/HomeScreen.tsx), [AudioCaptureService.ts](./../src/services/AudioCaptureService.ts), [WebSocketStreamService.ts](./../src/services/WebSocketStreamService.ts), [UltraLowLatencyStreamService.ts](./../src/services/UltraLowLatencyStreamService.ts), [AudioMicModule.java](./../android/app/src/main/java/com/ojowacam/ojowaPTM/AudioMicModule.java).

**Implementation:**

- Model transitions explicitly: idle → connecting → streaming → reconnecting/error → stopping → idle.
- Add one idempotent stop/cleanup operation that stops the active capture mode, closes TCP, cancels timers/retries, removes subscriptions, resets metrics, and then updates UI state.
- Invoke teardown on stop, socket close, startup failure, audio error, native error, and screen/app unmount.
- Make the capture service's start/stop operations serialized. Do not report stop complete until the old AudioRecord worker has exited and released its own recorder.
- Avoid shared mutable recorder references being reused by an old thread after a new capture starts.
- Catch and surface connection promise rejections. Never leave `isConnecting`, `isStreaming`, or `isConnected` inconsistent after an exception.

**Acceptance criteria:**

- Repeated start/stop cycles do not leak threads, subscriptions, sockets, or microphone ownership.
- Disconnecting OBS stops capture and updates the UI within the expected timeout.
- Starting again after a disconnect uses a fresh callback and sends audio to the new socket.
- A connection timeout always produces a visible, actionable error and no unhandled rejection.

**Depends on:** Tasks 2.1 and 2.2.

**Status:** Implemented. Android and JS lifecycle operations are serialized/awaited, teardown is centralized and idempotent, and stale operations cannot restore streaming state. Android compile and targeted lifecycle tests pass; repeated device start/stop and forced-disconnect checks remain outstanding.

#### Task 3.2 — Fix mute, audio source, and stream-screen controls

**Files:** [HomeScreen.tsx](./../src/screens/HomeScreen.tsx), [StreamingScreen.tsx](./../src/screens/StreamingScreen.tsx), [AudioCaptureService.ts](./../src/services/AudioCaptureService.ts), [UltraLowLatencyStreamService.ts](./../src/services/UltraLowLatencyStreamService.ts), both native audio modules.

**Implementation:**

- Ensure the standard-mode audio callback reads current mute state rather than a stale render-time closure.
- Apply mute to both modes consistently; if implementing silence frames, preserve protocol timing and acknowledge them consistently.
- Route audio-source changes to the currently active native capture module. Map each UI choice to the correct Android `MediaRecorder.AudioSource` value and surface unsupported choices rather than silently substituting.
- Type the callback parameter as `AudioSource`, not general `string`.
- Keep stop/mute controls available and truthful during transitions; disable controls only when the underlying operation cannot safely be performed.

**Acceptance criteria:**

- A test that toggles mute during standard streaming verifies that transmitted samples become silence or stop according to the defined mute policy.
- The same test passes in low-latency mode.
- Each source selection either applies to the active recorder or presents an explicit unsupported/error result.

**Depends on:** Task 3.1.

**Status:** Implemented. Standard mode sends silence while muted; native mode uses the native mute flag. Standard source changes restart capture, while low-latency mode reports that a stop/restart is required. Native source mappings and invalid-source handling are explicit. Physical mute/source behavior has not been verified.

#### Task 3.3 — Implement honest latency and connection UI

**Files:** [types.ts](./../src/types.ts), [HomeScreen.tsx](./../src/screens/HomeScreen.tsx), [StreamingScreen.tsx](./../src/screens/StreamingScreen.tsx), [UltraLowLatencyStreamService.ts](./../src/services/UltraLowLatencyStreamService.ts), [WebSocketStreamService.ts](./../src/services/WebSocketStreamService.ts).

**Implementation:**

- Add a typed metrics shape for connection state, current RTT, last ACK time, and (if implemented) receiver-side queue age. Do not add a loosely typed `last_latency_ms` property directly to unrelated stream state.
- Feed matching ACK measurements from both transport modes into the same UI contract.
- Replace fixed estimated-latency copy with measured RTT, or label estimates clearly as estimates and keep them separate from measurements.
- Rename “Last send” if retained; it is not latency. Prefer showing “last ACK”/“round-trip” and stale/no-data state.
- Update metrics at a bounded UI refresh rate rather than forcing a screen render for every audio packet.
- Ensure disconnect resets metrics and a missing ACK becomes a visible degraded/error state.

**Acceptance criteria:**

- TypeScript has no missing latency-property errors.
- UI shows no numeric RTT before a valid ACK; after ACKs it displays the measured value and units.
- Displayed RTT stops updating and becomes stale/disconnected after ACKs stop.

**Depends on:** Tasks 2.1, 2.2, and 3.1.

**Status:** Implemented. Both modes feed typed matching-ACK RTT and monotonic last-ACK time; UI updates are throttled and RTT becomes visibly stale after two seconds. Unit/build checks pass; live RTT freshness against OBS has not been exercised.

### Phase 4 — Retry and configuration behavior

#### Task 4.1 — Correct reconnect and port reconfiguration

**Files:** [WebSocketStreamService.ts](./../src/services/WebSocketStreamService.ts), [HomeScreen.tsx](./../src/screens/HomeScreen.tsx), [ojowaPTM-audio-source.cpp](./../obs-plugin/src/ojowaPTM-audio-source.cpp).

**Implementation:**

- Separate a user-initiated connection attempt from a scheduled retry so retries do not reset their own counter.
- Define a capped retry/backoff policy, cancellation on explicit stop, and UI states for reconnecting/exhausted.
- Ensure reconnect callbacks cannot update state for an obsolete socket/session; associate callbacks with a connection generation or socket identity.
- Make port updates rebind safely or require a source restart.

**Acceptance criteria:**

- A deterministic test proves retries stop at the configured maximum and explicit stop cancels pending retry timers.
- A stale socket close cannot tear down a newer connection.
- Changing the OBS port never advertises an unbound port.

**Depends on:** Tasks 1.3 and 3.1.

**Status:** Implemented. Retry counters persist across scheduled retries and successful reconnects, use a 10-retry cap with a 10-second delay cap, and are canceled on disconnect. Session/socket identity suppresses stale callbacks. UI exposes retry progress and cancel/stop. Plugin live rebind behavior was verified by code inspection; no live OBS port-change test was run.

### Phase 5 — Tests, build gates, documentation, and release

#### Task 5.1 — Establish runnable project checks

**Files:** [package.json](./../package.json), [package-lock.json](./../package-lock.json), [jest.config.js](./../jest.config.js), [tsconfig.json](./../tsconfig.json), existing service tests.

**Implementation:**

- Use the checked-in lockfile for CI installs and run Jest, TypeScript, and Android Java compilation as required checks.
- Keep protocol codec/parser, mobile lifecycle, retry/timeout, and source conversion behavior covered by focused tests.
- Build the Windows OBS plugin from the workflow's clean checkout, then run CTest against protocol and audio-conversion targets.
- Keep TypeScript errors resolved for callback types, `AudioSource`, latency metrics, and style values.

**Acceptance criteria:**

- `npm test -- --runInBand` runs the intended test suite successfully.
- `tsc --noEmit` completes without errors.
- Android Java compilation and Windows OBS plugin build pass from a clean checkout/configuration.

**Status:** Implemented. Android CI uses `npm ci --legacy-peer-deps`, runs Jest and TypeScript checks, and compiles Android Java before producing the debug APK. The Windows OBS workflow builds the plugin from a fresh checkout and runs CTest. The plugin's production s16le decode/normalization/mono-to-planar conversion is shared with focused tests. Hosted GitHub Actions was not executed in this session.

**Validation:** `npm test -- --runInBand` passed (4 suites, 20 tests); `npx tsc --noEmit` passed; `:app:compileDebugJavaWithJavac` passed; the Windows plugin DLL built locally and CTest passed (2/2). The release-signing validation task rejects missing credentials and is present in the `assembleRelease` task graph. Both workflow YAML files parsed successfully. ESLint reported 0 errors and 3 existing HomeScreen warnings. GitHub-hosted CI itself was not run, and the local plugin build reused the available OBS source/build tree rather than a clean checkout.

**Depends on:** Phases 1–4; test scaffolding may start in parallel with Task 0.1.

#### Task 5.2 — Update operating and protocol documentation

**Files:** [README.md](../README.md), [mobile-obs-end-to-end-audit.md](./mobile-obs-end-to-end-audit.md).

**Implementation:**

- Replace the old protocol description with the final versioned header/frame-type specification and examples.
- Correct the first-time setup order and explain when the OBS listener is active.
- Document which metric the UI reports (RTT versus receiver queue age), supported sample formats, port changes, and expected firewall/network setup.
- Remove unsubstantiated fixed latency promises unless backed by reproducible measurements on named test configurations.
- Preserve the security note that transport is unauthenticated/unencrypted until a separate secure transport design is implemented.

**Acceptance criteria:**

- A new user can install the plugin, create/configure the source, connect from the phone, and stop streaming by following the README alone.
- The README protocol matches golden-byte tests and production code.

**Status:** Implemented. README now documents setup order, active OBS listeners, protocol-v1 framing, ACK/RTT semantics, queue behavior, ports/firewall, the unauthenticated transport warning, test commands, and release-signing setup.

**Depends on:** Tasks 0.1, 1.3, and 3.3.

#### Task 5.3 — Remove release signing secrets from source configuration

**Files:** [android/app/build.gradle](./../android/app/build.gradle), [project ignore/config files](./../.gitignore).

**Implementation:**

- Move signing credentials to protected environment variables or an untracked local properties file used by CI/local release builds.
- Fail release builds with a clear message when required signing configuration is missing; do not embed fallback credentials.
- Rotate any signing credentials that may have been exposed in source or build logs, and verify the keystore is handled as a protected release artifact.

**Acceptance criteria:**

- Repository source and build logs contain no signing passwords.
- Release builds work only when secure signing configuration is supplied.
- Debug builds remain usable without release signing secrets.

**Status:** A replacement RSA signing identity has been generated and validated locally. Its keystore and random passwords are stored only in ignored, current-user-protected local files; Gradle reads `android/key.properties`. Android release metadata is version 1.0.6 / version code 4. The old local keystore was removed after the replacement APKs verified. Earlier ABI APKs built successfully and passed Android v2 signature verification. The app was distributed as sideloaded APKs, so users must uninstall builds signed by the previous certificate before installing this one; uninstalling may remove local app data. Protected CI signing was confirmed by the successful v1.0.5 Android release workflow. The old signing material remains in Git history and must not be reused; repository-history cleanup and removal of any old remote secrets remain operational follow-ups.

**APK naming:** ABI-split APKs were used during this audit. Packaging has since
been consolidated: Gradle now emits one universal APK per build type
(`ojowaptm-debug.apk` / `ojowaptm-release.apk`) and one release Android App
Bundle. Google Play can continue to generate device-optimized APK splits from
the AAB.

**Depends on:** none; can proceed independently.

## Cross-phase definition of done

- Both mobile modes and the OBS plugin use the same versioned, framed protocol.
- A fresh installation can connect in the documented order, and a test connection does not capture audio.
- Standard and low-latency mute, stop, disconnect, reconnect, and error flows leave no microphone capture or worker running unexpectedly.
- OBS receives correctly converted audio in supported channel layouts.
- Latency is an explicitly named, measured metric; it is not inferred from `Date.now()` or mismatched clocks.
- Unit/integration tests cover framing, timestamps/RTT, channel conversion, lifecycle, retries, and port changes.
- TypeScript, Android compilation, plugin build, and the documented tests all pass from a clean build.
