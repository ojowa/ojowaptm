# ojowaPTM — Phone as Mic for OBS

Turn your Android phone into a wireless microphone for OBS over WiFi.

## Architecture

```
Phone (Android, React Native)  ◄──WebSocket WiFi──►  PC (OBS + ojowaPTM plugin)
  • AudioRecord (48kHz s16le mono)                  • Binary PCM receiver
  • Versioned messages and ACKs                       • OBS audio_render source
```

## Mobile App (Android)

Built as a bare React Native app with a native `UltraLowLatencyAudioModule`
using Android `AudioRecord` for real-time PCM capture, sent directly over an
OkHttp WebSocket to the OBS plugin.

### Prerequisites
- Node.js + npm
- Android Studio with Android SDK
- React Native CLI (provided by the project dependencies)

### Install
```bash
cd C:\Users\aojow\Project\ojowaPTM
npm install
```

### Run on Android
```bash
npm run android
```

Or start Metro:
```bash
npm start
```

### Usage
1. Connect your phone and PC to the same WiFi network.
2. Find your phone's IP address shown on the app screen.
3. In OBS, add the **ojowaptm** audio source. The plugin starts its
   WebSocket listener when this source instance is created.
4. In the app, enter the **OBS PC IP address**, active port, and **Source ID**
   shown in the OBS source properties (default port `4455`, source ID `1`).
5. Tap **CONNECT**. Microphone capture and audio transmission start
   immediately — there is no separate step.
6. Your phone's mic audio now appears in OBS.

The source's **WebSocket Listen Port** setting is applied while the source is
running. The plugin reports port `0` during a rebind or bind failure.
Port `4455` is also commonly used by OBS's built-in WebSocket server,
so choose a different plugin port if it cannot bind.
The app automatically reconnects network failures with up to 10
consecutive retries and a 1–10 second increasing delay; a successful
reconnection resets the retry budget. Tap **CANCEL** while
connecting or **DISCONNECT** while live to cancel retries and release the
connection. The app locks its target host, port, and source ID for the
duration of a connection session; cancel or disconnect before changing them.
The OBS plugin applies its **Listen Port** change by rebinding its listener.

## Security Note

Audio is transported over unencrypted `ws://` on your local WiFi network.
Anyone on the same network who can reach the plugin listener may send audio to
OBS. Only use on trusted networks.

## OBS Plugin (C++)

The plugin source instance hosts the versioned WebSocket endpoint, validates
binary PCM messages, queues audio, converts mono s16le samples to OBS float
planar output, and acknowledges accepted audio messages.

### Build
Requires OBS Studio headers/library plus WebSocket++ and standalone Asio
headers. Set `OBS_DEPS_DIR` if those transport headers are not under the OBS
source tree's `.deps` directory.

```bash
cd C:\Users\aojow\Project\ojowaPTM\obs-plugin
mkdir build && cd build
cmake ..
cmake --build .
```

Copy the resulting `ojowaPTM-obs.dll` (Windows) or `.so` (Linux) to the OBS
plugin directory, restart OBS, and add "ojowaptm" as an audio
source. The WebSocket listener is active while that source instance exists.

## Checks and Android release signing

Run the mobile checks from the repository root:

```powershell
npm ci --legacy-peer-deps
npm test -- --runInBand
npx tsc --noEmit
```

The Android CI job also runs `:app:compileDebugJavaWithJavac` and builds one
universal debug APK (`ojowaptm-debug.apk`). Signed release builds produce one
universal installable APK (`ojowaptm-release.apk`) and one Android App Bundle
(`app-release.aab`). Play Store delivery from the AAB remains device-optimized.
The Windows OBS workflow builds the plugin and runs its CTest suites. When
`WINDOWS_SIGNING_CERT` (base64-encoded PFX) and
`WINDOWS_SIGNING_CERT_PASSWORD` are configured as repository secrets, it signs
and verifies both the plugin DLL and MSI with SHA-256 Authenticode signatures
and RFC 3161 timestamps. Without those secrets, the release artifacts are
unsigned; OBS itself does not require plugin signatures.
For a self-signed Windows certificate, CI temporarily trusts its public
certificate on the runner to verify the artifacts. This does not make the
signature trusted on users' computers; that requires a certificate issued by a
trusted code-signing authority.

Debug builds do not need release signing credentials. For a local signed
release, copy `android\key.properties.example` to `android\key.properties`,
fill in the local values, and place the keystore at the configured path.
`android\key.properties` and the configured keystore paths are ignored by Git.
Alternatively, provide `ANDROID_KEYSTORE_PATH`, `ANDROID_KEYSTORE_PASSWORD`,
`KEY_ALIAS`, and `KEY_PASSWORD` as environment variables. CI release builds use
protected repository secrets (`ANDROID_RELEASE_KEYSTORE_BASE64`,
`ANDROID_RELEASE_KEYSTORE_PASSWORD`, `ANDROID_RELEASE_KEY_ALIAS`, and
`ANDROID_RELEASE_KEY_PASSWORD`); a tag release fails if migrated signing
credentials are unavailable and never falls back to a debug APK.

The previously used Android signing material was present in repository history.
A replacement certificate is configured for app version 1.0.6 (version code 4).
Because the app has been distributed as sideloaded APKs, existing installs
signed with the previous certificate must be uninstalled before this build can
be installed; uninstalling may remove local app data. Do not reuse the exposed
key. Configure the new CI secrets from the replacement keystore before
publishing a tag release.

### WebSocket Protocol
Audio uses the `ojowaptm-audio-v1` WebSocket subprotocol at
`ws://<OBS-host>:4455/audio` by default. Each audio packet is one binary
WebSocket message; message boundaries delimit packets.

| Offset | Size | Field |
|---:|---:|---|
| 0 | 4 bytes | Unsigned sequence number (little-endian) |
| 4 | 1–8192 bytes | Mono signed 16-bit little-endian PCM (48 kHz) |

The sequence number wraps modulo 2^32. The OBS plugin acknowledges an accepted
message with a binary WebSocket message containing only the matching 4-byte
sequence number. An ACK confirms validation and queueing, not that OBS has
rendered the samples. The app measures RTT using its own monotonic clock and
the matching ACK. WebSocket ping/pong is reserved for transport keepalive.
Connection testing sends a silent audio test message and waits for its ACK
without starting microphone capture.

The standard sender drops new frames when its WebSocket send buffer reaches its
backpressure threshold. The native sender uses a four-frame queue and drops the
oldest queued frame on overflow to avoid stale audio accumulating.

> **Compatibility:** The WebSocket transport is not compatible with older
> TCP-based app/plugin builds. Deploy the updated mobile app and OBS plugin
> together.

The phone's connected screen reports native queue depth, pending acknowledgments,
and dropped packets; transport ACK RTT measures receipt/queueing, not playback.
The OBS source properties report the active listener port, connection status,
connected phone, listener errors, audio queue depth/age, dropped packets, and
whether the OBS output format is supported. Audio is currently accepted only
at 48 kHz mono s16le; OBS output must be 48 kHz.

## Files
- `src/App.tsx` — Navigation root
- `src/screens/HomeScreen.tsx` — Main UI: connect, mute, level meter
- `src/screens/ConnectedScreen.tsx` — Connected screen: RTT, meters, disconnect/mute
- `src/services/ObsProtocol.ts` — Shared message encoding and ACK tracking
- `src/services/UltraLowLatencyStreamService.ts` — Transport facade: connect, reconnects, connection test, transport metrics
- `src/types.ts` — Shared types & constants
- `android/app/src/main/java/com/ojowacam/ojowaPTM/UltraLowLatencyAudioModule.java` — Native AudioRecord capture + OkHttp WebSocket
- `obs-plugin/` — OBS plugin source, headers, tests, build, deployment scripts, documentation, and MSI definition
- `docs/obs-plugin-architecture.md` — OBS plugin architecture audit and implementation status
- `docs/obs-plugin-deployment.md` — MSI build and deployment guide
- `docs/AUDIO_PIPELINE.md` — Audio pipeline and WebSocket audio contract
