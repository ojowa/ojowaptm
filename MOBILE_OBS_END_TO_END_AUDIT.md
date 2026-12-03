# Mobile-to-OBS End-to-End Audit

**Date:** 2026-12-02
**Scope:** Android mobile audio capture, connection and discovery, transport, OBS plugin ingestion and rendering, mobile UI state, and latency reporting.
**Type:** Code audit and phased remediation record. Findings describe the original code; implementation status is tracked below.

## Executive summary

The project has two audio paths:

1. **Standard mode:** Android `AudioRecord` emits Base64 PCM through the React Native bridge; JavaScript decodes and packages it; a TCP client sends it to the OBS plugin.
2. **Ultra-low-latency mode:** Android `AudioRecord` and a Java TCP socket send PCM directly to the OBS plugin.

The OBS plugin accepts the connection, interprets a custom header, queues received bytes, and exposes an OBS audio source. The main reliability and correctness concerns are:

- The TCP protocol has no payload-length framing, although the receiver assumes packet boundaries that TCP does not provide.
- The timestamp encoding in standard mode is reversed, and the low-latency mode uses a clock that the OBS plugin cannot compare.
- The mobile latency display does not receive a latency measurement; it references state that is not defined.
- Standard-mode mute uses a stale React state value.
- Disconnect and error paths can leave microphone capture running.
- OBS rendering does not properly convert the phone's mono stream to OBS's requested channel layout.
- The documented first-time setup order can attempt a connection before the OBS source has started its listener.

These are code-inspection findings. No physical-device or live OBS network test was performed.

## Current transport status

The TCP-specific findings and phase notes below document the audited baseline;
they are historical and are superseded for the current transport by the
WebSocket migration. Both Android senders now use `ws://<OBS-host>:4455/audio`
with subprotocol `ojowaptm-audio-v1`; binary message boundaries carry a
little-endian sequence number and mono s16le PCM, and the plugin returns
four-byte binary ACKs. UDP discovery remains on port 8766. The plugin's
WebSocket endpoint is separated into `obs-plugin/src/audio_websocket_server.*`,
and its source properties expose WebSocket port/status and bind failures.

The current protocol, deployment caveats, and plugin structure are documented
in [AUDIO_PIPELINE.md](./docs/AUDIO_PIPELINE.md),
[OBS_PLUGIN_ARCHITECTURE.md](./obs-plugin/docs/OBS_PLUGIN_ARCHITECTURE.md), and
the [README protocol section](./README.md#websocket-protocol). This migration
was build- and unit-validated; live Android/OBS network behavior still needs
device-level testing.

## Phase 1 implementation status

Phase 1 implemented the OBS/plugin receiver and protocol-v1 contract. At that stage, the Android senders still used the old 18-byte format; Phase 2 has since upgraded them as recorded below.

- **Protocol contract:** Defined the 24-byte little-endian v1 header in the README and plugin protocol header. It includes magic, version, frame type, header size, sequence, payload size, sample rate, channels, and bit depth. Audio is currently limited to 48 kHz mono s16le with payloads up to 8192 bytes.
- **TCP parsing and responses:** Added a buffered parser for fragmented and coalesced TCP data, validates header and payload bounds, queues complete frames, replies with ACK after accepting audio into the queue, and replies with PONG to pings.
- **Queue and audio output:** Queue is bounded to approximately 250 ms and reports depth, age, and dropped-frame metrics. OBS rendering converts mono s16le to float planar output, duplicates mono to each requested output channel (up to 8), fills fixed 1024-frame blocks, and reports unsupported OBS output sample rates/channel counts.
- **Listener lifecycle and documentation:** Listener and discovery remain tied to an OBS source instance. Port changes trigger a rebind, discovery reports the active bound port, and source properties expose listener/connection status and errors. README now instructs users to add the OBS source before scanning or connecting.
- **Verification:** Windows Release build succeeded for `ojowaPTM-obs` and `ojowaPTM-protocol-tests`; CTest passed the protocol test (1/1). Tests cover golden bytes, fragmented/coalesced frames, malformed headers, control frames, and truncated input. No live OBS/Android integration test was performed.
- **Still requiring integration verification:** Phase 2 has since updated both mobile senders and added ACK/PONG handling (see below). The complete app/plugin path, conversion behavior, and listener rebind have not yet been exercised against a running OBS instance and phone.

## Phase 2 implementation status

Both Android sender paths now use protocol v1. The README's old-build warning has been replaced with a coordinated app/plugin compatibility note.

- **Standard React Native sender:** Added the production frame encoder and incremental ACK/PONG parser in [ObsProtocol.ts](./src/services/ObsProtocol.ts). The service assigns wrapping sequence numbers, matches acknowledgements using `performance.now()`, parses fragmented/coalesced responses, honors the TCP library's write backpressure, and drops new audio rather than growing a stale-data queue. Protocol tests exercise golden audio bytes, fragmented/coalesced control responses, malformed control frames, duplicate/unknown ACKs, and fake-clock RTT.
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

- **Discovery ownership:** Each native scan now owns its UDP socket, worker future, cancellation flag, and scan ID. Scans execute serially; cancellation closes only the matching scan. HomeScreen owns and removes the exact event subscriptions and timeout, ignores stale scan IDs, validates IPv4/port/response fields, and offers an explicit cancel action. Empty scans show a listener/firewall message distinct from malformed-response errors.
- **Reconnect behavior:** Wi-Fi retries now share one connection session and retry budget across all attempts. There are up to 10 retries with increasing 1–10 second delays. Explicit stop cancels the retry timer and resolves a pending connect; socket callbacks are guarded by session and socket identity. The UI shows retry progress and permits cancelling an initial connection or stopping a live reconnect.
- **Port behavior:** The plugin already rebinds when `listen_port` changes. It clears the advertised bound port before rebinding, sets it only after a successful bind, clears it on failure, and discovery skips responses while the bound port is zero. README now documents the live rebind, active port, discovery/TCP firewall ports, and retry/cancel behavior.
- **Verification:** `npm test -- --runInBand` passes (4 suites, 20 tests), including retry exhaustion, budget preservation across successful retry, explicit and reentrant cancellation, and stale socket close. `tsc --noEmit`, Android `:app:compileDebugJavaWithJavac`, and `git diff --check` pass. Targeted ESLint reports no errors (three existing HomeScreen warnings remain).
- **Still requiring device verification:** UDP broadcast discovery, real firewall outcomes, and OBS listener rebind behavior have not been tested with a phone and running OBS instance.

## Severity guide

- **P1 — High:** Likely to block setup, corrupt/lose audio, misreport important state, or violate an expected control such as mute.
- **P2 — Medium:** Causes mode-specific failures, unreliable recovery, misleading behavior, or a significant operational limitation.
- **P3 — Lower:** Documentation, test quality, or hardening concerns that should be resolved but are not the primary runtime blockers.

## Findings

### P1 — New-user setup order can connect before the OBS listener exists

The plugin registers its source during module load, but the TCP listener and discovery listener are started by the source instance's create callback. The README instructs users to tap **START STREAMING** before adding the OBS source. On a fresh setup, the connection or discovery scan can therefore happen before the listener exists.

**Evidence:** [README setup steps](./README.md#usage), [OBS source creation and listener startup](./obs-plugin/src/ojowaPTM-audio-source.cpp#L598), [module registration](./obs-plugin/src/ojowaPTM-audio-source.cpp#L726).

**Recommendation:** Either start the listener independently of an OBS source instance, or make the required order explicit: add the `ojowaPTM Microphone` source in OBS first, then scan/connect from the phone.

### P1 — TCP stream has no payload framing

The mobile sender writes an 18-byte header followed by PCM for every audio callback. The OBS receiver reads 18 bytes as a header and then treats subsequent `recv` data as PCM, without knowing the payload length. TCP is a byte stream: a read may return only part of a write or combine bytes from multiple writes. If a body read includes the next header, those header bytes are queued as audio and the following PCM can be interpreted as a header. This can cause audio corruption, bad-magic disconnects, and timing-dependent behavior.

**Evidence:** [Mobile packet construction](./src/services/WiFiStreamService.ts#L176), [OBS header and body reads](./obs-plugin/src/ojowaPTM-audio-source.cpp#L227), [OBS body queueing](./obs-plugin/src/ojowaPTM-audio-source.cpp#L308).

**Recommendation:** Add explicit framing, such as a payload length, and parse a buffered TCP stream. Do not rely on `write`/`recv` boundaries as audio packet boundaries.

### P1 — Standard-mode timestamp is encoded in the wrong 32-bit order

The standard sender writes the high 32 bits first and low 32 bits second, both little-endian. The OBS plugin reconstructs the complete 64-bit value as little-endian, where the low 32 bits must come first. The resulting timestamp is not the original send time and can produce invalid or ignored latency values.

The unit test repeats the same high-then-low construction instead of testing the production helper against the receiver's interpretation, so it does not catch this mismatch.

**Evidence:** [Standard timestamp encoding](./src/services/WiFiStreamService.ts#L213), [OBS timestamp decoding](./obs-plugin/src/ojowaPTM-audio-source.cpp#L257), [duplicated test helper](./src/services/__tests__/WiFiStreamService.test.ts#L12), [timestamp test](./src/services/__tests__/WiFiStreamService.test.ts#L65).

**Recommendation:** Encode and decode the timestamp using one specified 64-bit little-endian representation, and add a test that uses the production encoder and independently validates the exact wire bytes.

### P1 — Low-latency timestamps use incompatible clocks

The low-latency Android sender uses `SystemClock.elapsedRealtimeNanos()`, which is monotonic time since device boot. The OBS plugin subtracts this value from `std::chrono::system_clock`, which is wall-clock epoch time. These clocks do not share an origin, so the subtraction does not measure transport latency.

**Evidence:** [Android timestamp generation](./android/app/src/main/java/com/ojowacam/ojowaPTM/UltraLowLatencyAudioModule.java#L256), [OBS wall-clock latency calculation](./obs-plugin/src/ojowaPTM-audio-source.cpp#L274).

**Recommendation:** Use a clock model that is meaningful across devices. A sender timestamp requires clock synchronization to provide one-way latency; otherwise measure a round trip or report a more limited metric.

### P1 — Mobile latency UI has no valid latency data source

`StreamingScreen` reads `state.last_latency_ms`, but `StreamState` does not define this property and the mobile code does not transfer the plugin's latency setting into mobile state. The “Last send” label instead reports elapsed time since the JavaScript audio callback timestamp; it is not network latency or end-to-end latency. The UI also displays fixed latency estimates that are not measured.

**Evidence:** [Latency display](./src/screens/StreamingScreen.tsx#L112), [stream state type](./src/types.ts#L15), [fixed latency estimate](./src/screens/HomeScreen.tsx#L478).

**Recommendation:** Establish a real latency data path and label the measured quantity precisely. Until then, remove or rename the latency meter and avoid fixed estimates presented as measured performance.

### P1 — OBS audio rendering does not properly map mono input to output channels

The mobile default is mono. The plugin parses the incoming channel count, but its render callback calculates frame count using OBS's requested output channel count and writes only `output[0].data[0]`. It does not populate the remaining output channel planes or explicitly convert the incoming mono samples to the requested layout. With a multichannel OBS output, the source can produce incorrectly arranged or incomplete audio.

**Evidence:** [Incoming channel field](./obs-plugin/src/ojowaPTM-audio-source.cpp#L272), [OBS render conversion](./obs-plugin/src/ojowaPTM-audio-source.cpp#L635), [single output-plane assignment](./obs-plugin/src/ojowaPTM-audio-source.cpp#L666).

**Recommendation:** Convert input samples to the requested OBS layout explicitly, populate every required output plane, and validate with mono and stereo OBS configurations.

### P1 — Standard-mode mute can leave the microphone transmitting

The standard-mode PCM callback checks `state.isMuted`, but that callback closes over the state value from when streaming started. A later React state update does not update the captured value. The UI can therefore indicate that the microphone is muted while the callback continues to send PCM. The low-latency path separately calls the native mute method, so behavior differs by mode.

**Evidence:** [Mute toggle](./src/screens/HomeScreen.tsx#L111), [standard-mode PCM callback](./src/screens/HomeScreen.tsx#L211), [native mute call](./src/screens/HomeScreen.tsx#L114).

**Recommendation:** Use a current mutable ref or an explicit mute control in the standard capture/send path. Verify that no non-silent PCM is sent while muted.

### P1 — Connection loss can leave standard-mode capture running

When the transport reports a disconnect, `handleStateChange` changes `isStreaming` to false but does not stop `AudioCaptureService`. The active screen is removed, while the microphone module can continue capturing. The home-screen unmount cleanup disconnects Wi-Fi but does not stop audio capture. A later start can hit the capture service's “already capturing” early return, retaining the previous callback.

The asynchronous audio-error callback also updates the error state without stopping capture or transport.

**Evidence:** [Connection state handler](./src/screens/HomeScreen.tsx#L242), [screen cleanup effect](./src/screens/HomeScreen.tsx#L268), [capture service early return](./src/services/AudioCaptureService.ts#L24), [audio error callback](./src/screens/HomeScreen.tsx#L222).

**Recommendation:** Centralize stream teardown and invoke it for explicit stop, TCP disconnect, capture errors, startup failures, and component unmount. Ensure capture is stopped before a new session can start.

### P1 — “Test” can start and transmit a real microphone stream

The connection-test button calls the low-latency `connect` method, which configures microphone capture and sends PCM after connecting. It waits 3.5 seconds before reporting the result. The test path does not request microphone permission itself, and it calls async disconnect without awaiting completion.

**Evidence:** [Test handler](./src/screens/HomeScreen.tsx#L297), [low-latency capture startup](./src/services/UltraLowLatencyStreamService.ts#L146), [disconnect method](./src/services/UltraLowLatencyStreamService.ts#L234).

**Recommendation:** Make connection testing a network-only operation. It should not capture or transmit microphone audio, and it should await socket cleanup before reporting success.

### P2 — Wi-Fi connection timeouts can become unhandled rejections

The TCP service rejects its connection promise on timeout. `toggleStream` has a `try/finally` but no `catch`, so it clears the connecting state without reliably translating the rejection into a user-visible error.

**Evidence:** [Wi-Fi connection promise and timeout](./src/services/WiFiStreamService.ts#L78), [stream-start handler](./src/screens/HomeScreen.tsx#L168).

**Recommendation:** Catch connection errors, update the UI with a useful network error, and ensure partially initialized capture/socket resources are cleaned up.

### P2 — Changing the OBS port can advertise a port that is not listening

The network thread reads the configured port once and binds its TCP listener to that port. The OBS settings update callback later changes `data->listen_port`, and discovery uses the new value, but the existing listener is not rebound. After a port change, discovery can direct the phone to a port that is not accepting TCP connections.

**Evidence:** [Initial listener port and bind](./obs-plugin/src/ojowaPTM-audio-source.cpp#L114), [discovery response port](./obs-plugin/src/ojowaPTM-audio-source.cpp#L449), [settings update callback](./obs-plugin/src/ojowaPTM-audio-source.cpp#L674).

**Recommendation:** Restart/rebind the TCP listener when the port changes, or make the setting immutable while the source is active and report that clearly.

### P2 — Reconnect retry limit is reset on every attempt

The reconnect scheduler increments `reconnectAttempts`, then calls `connect`. `connect` resets the counter to zero before starting the socket. Consequently, the `MAX_RECONNECT` limit may never be reached and the intended bounded retry behavior is not enforced.

**Evidence:** [Counter reset in connect](./src/services/WiFiStreamService.ts#L78), [reconnect scheduler](./src/services/WiFiStreamService.ts#L152).

**Recommendation:** Reset the counter only for a new user-initiated session or after a successful connection; keep retry state across scheduled attempts.

### P2 — Low-latency socket writes run on the capture thread

The low-latency capture loop writes directly to `OutputStream`. The separately named network thread only sleeps and checks whether the socket is closed. A slow or blocked socket can therefore stall microphone reads, adding buffering and latency or causing audio loss.

**Evidence:** [Capture loop socket write](./android/app/src/main/java/com/ojowacam/ojowaPTM/UltraLowLatencyAudioModule.java#L183), [network loop](./android/app/src/main/java/com/ojowacam/ojowaPTM/UltraLowLatencyAudioModule.java#L223).

**Recommendation:** Separate capture from network I/O using a bounded queue and explicit overflow policy, or otherwise ensure socket writes cannot block the capture loop indefinitely.

### P2 — Runtime native errors stop being observed after startup

The JavaScript low-latency service removes its native error listener after the fixed 3.5-second startup check. Later failures can set native `isRunning` to false and emit an error, but the service no longer listens and does not reliably update mobile connection/streaming state.

**Evidence:** [Listener removal during startup check](./src/services/UltraLowLatencyStreamService.ts#L158), [native capture error handling](./android/app/src/main/java/com/ojowacam/ojowaPTM/UltraLowLatencyAudioModule.java#L214).

**Recommendation:** Keep runtime error/status reporting active for the whole stream and transition the UI to a stopped/error state when native capture or transport ends.

### P2 — Audio-source selection is inconsistent in low-latency mode

The UI allows source changes while streaming, but the low-latency service always configures `"mic"` on start. The UI update handler only applies changes through `AudioCaptureService`, which is the standard-mode service. Also, the `voice_recognition` mapping differs between the two native modules.

**Evidence:** [UI audio-source update](./src/screens/HomeScreen.tsx#L155), [low-latency hard-coded source](./src/services/UltraLowLatencyStreamService.ts#L151), [native source mapping](./android/app/src/main/java/com/ojowacam/ojowaPTM/UltraLowLatencyAudioModule.java#L66).

**Recommendation:** Route source changes to the active capture implementation and use consistent Android source mappings. Disable unavailable controls rather than implying they apply.

### P2 — Standard capture teardown does not join its worker thread

`AudioMicModule.stopCapture` stops the recorder and interrupts the worker, then clears the thread reference without joining it. The capture worker also accesses shared `audioRecord` fields during cleanup. A rapid restart can overlap the old worker with a new capture and create races around recorder ownership.

**Evidence:** [Capture worker and cleanup](./android/app/src/main/java/com/ojowacam/ojowaPTM/AudioMicModule.java#L112), [stop implementation](./android/app/src/main/java/com/ojowacam/ojowaPTM/AudioMicModule.java#L136).

**Recommendation:** Make start/stop lifecycle serialized, join the old capture thread before creating another recorder, and keep recorder references local to the worker or otherwise safely owned.

### P2 — Discovery stop/restart can race

The UI manages a single subscription reference and stops discovery using a delayed timeout. The native worker uses shared `isRunning` and `socket` fields. If a scan is stopped and restarted before the old worker finishes, its cleanup can affect the new scan; overlapping UI timeouts can also remove the current subscription.

**Evidence:** [UI discovery subscription and timeout](./src/screens/HomeScreen.tsx#L323), [native discovery start/stop](./android/app/src/main/java/com/ojowacam/ojowaPTM/ObsDiscoveryModule.java#L45).

**Recommendation:** Give each scan a distinct lifecycle/token, close and await the old worker before starting another, and bind subscription cleanup to the scan that created it.

## P3 — Documentation, tests, and operational hardening

- **Protocol documentation is stale.** The README's protocol omits the timestamp field and describes a TCP “message,” although TCP does not preserve message boundaries. Update it alongside the protocol implementation. See [README protocol section](./README.md#protocol).
- **Tests do not exercise production packet code.** The Wi-Fi test contains its own header builder, so production encoding can diverge while the test remains green. Extract or expose a production encoder and test its exact bytes and parser behavior.
- **Test command is unavailable in the current environment.** `npm test -- --runInBand` failed because `jest` was not installed or available.
- **Type-check currently fails.** A `tsc --noEmit` run reported, among other issues, a mismatch between the Wi-Fi state callback and `handleStateChange`, a `string` versus `AudioSource` callback mismatch, and `StreamingScreen` references to `last_latency_ms` that is absent from `StreamState`.
- **Transport is unauthenticated and unencrypted.** The plugin listens on all interfaces and accepts plain TCP audio. The README already warns to use trusted networks; treat network trust as a deployment requirement.
- **Release signing configuration contains hard-coded credentials.** Move signing configuration to protected local/CI secrets and ensure credentials are not committed. See [Android release build configuration](./android/app/build.gradle).

## Recommended remediation order

1. Define and implement robust TCP framing; add production-code protocol tests.
2. Fix timestamp encoding and choose a valid cross-device latency measurement strategy.
3. Correct OBS channel conversion and provide a real latency data path to the mobile UI.
4. Fix standard-mode mute and centralize stream teardown for disconnect/error/stop.
5. Correct first-time setup order and make port changes restart or safely reconfigure the listener.
6. Repair reconnect/error handling, low-latency I/O isolation, audio-source selection, and discovery lifecycle.
7. Update the README, restore a runnable test setup, and resolve TypeScript/build errors before release.

## Detailed implementation task plan

The following phased plan tracks implementation status. It assumes a **coordinated breaking protocol change**: ship the updated Android app and OBS plugin together. The plugin rejects an old or unsupported protocol rather than attempting to decode it as audio.

### Phase 0 — Define the wire contract

#### Task 0.1 — Specify protocol v1

**Files:** [src/types.ts](./src/types.ts), [WiFiStreamService.ts](./src/services/WiFiStreamService.ts), [UltraLowLatencyAudioModule.java](./android/app/src/main/java/com/ojowacam/ojowaPTM/UltraLowLatencyAudioModule.java), [ojowaPTM-audio-source.cpp](./obs-plugin/src/ojowaPTM-audio-source.cpp), [README.md](./README.md).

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

**Files:** [ojowaPTM-audio-source.cpp](./obs-plugin/src/ojowaPTM-audio-source.cpp), optionally a dedicated protocol header/source under `obs-plugin/src`.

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

**Files:** [ojowaPTM-audio-source.cpp](./obs-plugin/src/ojowaPTM-audio-source.cpp).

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

**Files:** [ojowaPTM-audio-source.cpp](./obs-plugin/src/ojowaPTM-audio-source.cpp), [README.md](./README.md).

**Implementation:**

- Choose and implement one lifecycle: either start networking when the plugin loads, or retain per-source listeners and document that the OBS source must be added before scanning/connecting.
- Ensure TCP and discovery listeners refer to the same active port.
- When a configured port changes, stop and rebind the listener safely before advertising the new port; alternatively disable the setting while active and communicate that it requires source restart.
- Publish connection status, connected peer, queue/drop metrics, and listener errors in OBS properties without racing settings updates.
- Ensure destruction terminates both listeners and their workers even when a client is connected.

**Acceptance criteria:**

- On a clean install, following the documented order results in a successful discovery and TCP connection.
- Changing the configured port either takes effect immediately and is discoverable, or is explicitly blocked until restart.
- OBS shows the actual listener state and port, not merely the requested setting.

**Depends on:** Task 1.1.

**Status:** Implemented using the per-source listener lifecycle. The active port is rebound and reported, discovery advertises the bound port, and README documents the required setup order. Runtime rebind/discovery behavior remains unverified against OBS and a phone.

### Phase 2 — Update both mobile senders to protocol v1

#### Task 2.1 — Standard React Native TCP sender

**Files:** [WiFiStreamService.ts](./src/services/WiFiStreamService.ts), [AudioCaptureService.ts](./src/services/AudioCaptureService.ts), [WiFiStreamService.test.ts](./src/services/__tests__/WiFiStreamService.test.ts).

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

**Files:** [UltraLowLatencyAudioModule.java](./android/app/src/main/java/com/ojowacam/ojowaPTM/UltraLowLatencyAudioModule.java), [UltraLowLatencyStreamService.ts](./src/services/UltraLowLatencyStreamService.ts).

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

**Files:** [HomeScreen.tsx](./src/screens/HomeScreen.tsx), [AudioCaptureService.ts](./src/services/AudioCaptureService.ts), [WiFiStreamService.ts](./src/services/WiFiStreamService.ts), [UltraLowLatencyStreamService.ts](./src/services/UltraLowLatencyStreamService.ts), [AudioMicModule.java](./android/app/src/main/java/com/ojowacam/ojowaPTM/AudioMicModule.java).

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

**Files:** [HomeScreen.tsx](./src/screens/HomeScreen.tsx), [StreamingScreen.tsx](./src/screens/StreamingScreen.tsx), [AudioCaptureService.ts](./src/services/AudioCaptureService.ts), [UltraLowLatencyStreamService.ts](./src/services/UltraLowLatencyStreamService.ts), both native audio modules.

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

**Files:** [types.ts](./src/types.ts), [HomeScreen.tsx](./src/screens/HomeScreen.tsx), [StreamingScreen.tsx](./src/screens/StreamingScreen.tsx), [UltraLowLatencyStreamService.ts](./src/services/UltraLowLatencyStreamService.ts), [WiFiStreamService.ts](./src/services/WiFiStreamService.ts).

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

### Phase 4 — Repair discovery, retry, and configuration behavior

#### Task 4.1 — Make discovery scan lifecycle single-owner

**Files:** [HomeScreen.tsx](./src/screens/HomeScreen.tsx), [ObsDiscoveryModule.java](./android/app/src/main/java/com/ojowacam/ojowaPTM/ObsDiscoveryModule.java), [ojowaPTM-audio-source.cpp](./obs-plugin/src/ojowaPTM-audio-source.cpp).

**Implementation:**

- Associate each scan with one native worker and one JS subscription. Stop and join/finish the prior worker before starting another.
- Avoid shared old-worker cleanup mutating a newer scan's socket or running flag.
- Cancel the exact timeout/subscription created by a scan when it ends or the screen unmounts.
- Validate discovered port range and response format; report no listener/firewall outcomes distinctly from malformed response.

**Acceptance criteria:**

- Rapid repeated scan/start/stop actions neither leak subscriptions nor suppress results from a newer scan.
- Scan completion, cancellation, and unmount all leave the discovery socket closed.

**Depends on:** Task 1.3.

**Status:** Implemented. Native scans are single-owner and ID-scoped; JS subscriptions/timeouts are per-scan and canceled on completion, explicit cancel, replacement, or unmount. Response port and format validation distinguish malformed replies from no listener/firewall responses. Android compilation passes; live UDP integration remains outstanding.

#### Task 4.2 — Correct reconnect and port reconfiguration

**Files:** [WiFiStreamService.ts](./src/services/WiFiStreamService.ts), [HomeScreen.tsx](./src/screens/HomeScreen.tsx), [ojowaPTM-audio-source.cpp](./obs-plugin/src/ojowaPTM-audio-source.cpp).

**Implementation:**

- Separate a user-initiated connection attempt from a scheduled retry so retries do not reset their own counter.
- Define a capped retry/backoff policy, cancellation on explicit stop, and UI states for reconnecting/exhausted.
- Ensure reconnect callbacks cannot update state for an obsolete socket/session; associate callbacks with a connection generation or socket identity.
- Make port updates rebind safely or require a source restart, and keep discovery response port equal to the actual bound TCP port.

**Acceptance criteria:**

- A deterministic test proves retries stop at the configured maximum and explicit stop cancels pending retry timers.
- A stale socket close cannot tear down a newer connection.
- Changing the OBS port never advertises an unbound port.

**Depends on:** Tasks 1.3 and 3.1.

**Status:** Implemented. Retry counters persist across scheduled retries and successful reconnects, use a 10-retry cap with a 10-second delay cap, and are canceled on disconnect. Session/socket identity suppresses stale callbacks. UI exposes retry progress and cancel/stop. Plugin live rebind/actual-bound-port discovery behavior was verified by code inspection; no live OBS port-change test was run.

### Phase 5 — Tests, build gates, documentation, and release

#### Task 5.1 — Establish runnable project checks

**Files:** [package.json](./package.json), [package-lock.json](./package-lock.json), [jest.config.js](./jest.config.js), [tsconfig.json](./tsconfig.json), existing service tests.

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

**Files:** [README.md](./README.md), [MOBILE_OBS_END_TO_END_AUDIT.md](./MOBILE_OBS_END_TO_END_AUDIT.md).

**Implementation:**

- Replace the old protocol description with the final versioned header/frame-type specification and examples.
- Correct the first-time setup order and explain when the OBS listener/discovery service is active.
- Document which metric the UI reports (RTT versus receiver queue age), supported sample formats, port changes, and expected firewall/network setup.
- Remove unsubstantiated fixed latency promises unless backed by reproducible measurements on named test configurations.
- Preserve the security note that transport is unauthenticated/unencrypted until a separate secure transport design is implemented.

**Acceptance criteria:**

- A new user can install the plugin, create/configure the source, discover/connect from the phone, and stop streaming by following the README alone.
- The README protocol matches golden-byte tests and production code.

**Status:** Implemented. README now documents setup order, active OBS listeners/discovery, protocol-v1 framing, ACK/RTT semantics, queue behavior, ports/firewall, the unauthenticated transport warning, test commands, and release-signing setup.

**Depends on:** Tasks 0.1, 1.3, and 3.3.

#### Task 5.3 — Remove release signing secrets from source configuration

**Files:** [android/app/build.gradle](./android/app/build.gradle), [project ignore/config files](./.gitignore).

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
- A fresh installation can discover/connect in the documented order, and a test connection does not capture audio.
- Standard and low-latency mute, stop, disconnect, reconnect, and error flows leave no microphone capture or worker running unexpectedly.
- OBS receives correctly converted audio in supported channel layouts.
- Latency is an explicitly named, measured metric; it is not inferred from `Date.now()` or mismatched clocks.
- Unit/integration tests cover framing, timestamps/RTT, channel conversion, lifecycle, retries, discovery, and port changes.
- TypeScript, Android compilation, plugin build, and the documented tests all pass from a clean build.
