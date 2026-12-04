# ojowaPTM — Development Guide

Build, test, and release instructions for the ojowaPTM project.

---

## Repository Layout

```
ojowaPTM/
├── android/                 # React Native Android app (bare workflow)
├── obs-plugin/              # C++ OBS Studio plugin
├── obs-studio/              # OBS Studio source (built by CI, gitignored locally)
├── src/                     # React Native TypeScript source
│   ├── App.tsx              # App root + error boundary
│   ├── types.ts             # Shared types & constants
│   ├── services/            # Audio, WebSocket, protocol
│   │   ├── AudioCaptureService.ts
│   │   ├── ObsProtocol.ts
│   │   ├── UltraLowLatencyStreamService.ts
│   │   ├── WebSocketStreamService.ts
│   │   └── __tests__/       # Jest test suites
│   ├── screens/             # HomeScreen, StreamingScreen
│   ├── styles/              # Design tokens (common.ts)
│   └── utils/               # Logger
├── docs/                    # All documentation
│   ├── ARCHITECTURE.md
│   ├── API_REFERENCE.md
│   ├── AUDIO_PIPELINE.md
│   ├── CONNECTION-AUDIT (historical)
│   ├── MOBILE-OBS-END-TO-END-AUDIT
│   ├── NATIVE_MODULES.md
│   ├── OBS_SOURCE_PROPERTIES.md
│   ├── PLUGIN_API.md
│   ├── PROTOCOL_SPEC.md
│   └── (deployment docs)
├── .github/workflows/
│   ├── android-ci.yml       # Android CI/CD
│   └── obs-plugin-ci.yml    # OBS plugin CI/CD
├── README.md                # User + developer guide
├── CHANGELOG.md
├── CONTRIBUTING.md
├── SECURITY.md
├── LICENSE
├── package.json
├── package-lock.json
├── jest.config.js
├── tsconfig.json
├── eslint.config.js
├── babel.config.js
└── metro.config.js
```

---

## Prerequisites

### Mobile (Android)

| Tool | Version |
|------|---------|
| Node.js | 20 |
| npm | bundled with Node |
| Android Studio | with SDK API 33 |
| React Native CLI | from project dependencies |
| JDK | 17 |

### OBS Plugin (Windows)

| Tool | Version |
|------|---------|
| CMake | 3.28+ |
| WiX Toolset | v7 (`wix.exe`) |
| MSVC x64 | Visual Studio 2022 BuildTools |
| OBS Studio | 33.0.1 (source or install prefix) |
| WebSocket++ | from OBS dependency package |
| standalone Asio | from OBS dependency package |

---

## Mobile Development

### Install Dependencies

```bash
cd C:\Users\aojow\Project\ojowaPTM
npm ci --legacy-peer-deps
```

### Run on Android

```bash
# Start Metro bundler (one terminal)
npm start

# Build and install debug APK (another terminal)
npm run android
```

### Run Tests

```bash
# Jest unit tests
npm test -- --runInBand

# TypeScript type-check
npx tsc --noEmit

# ESLint
npx eslint src/
```

### Release Signing

Debug builds work without signing credentials. For release builds:

1. Copy `android/key.properties.example` to `android/key.properties`
2. Fill in local values
3. Place the keystore at the configured path

OR provide environment variables:

```
ANDROID_KEYSTORE_PATH
ANDROID_KEYSTORE_PASSWORD
KEY_ALIAS
KEY_PASSWORD
```

CI uses protected secrets:
`ANDROID_RELEASE_KEYSTORE_BASE64`, `ANDROID_RELEASE_KEYSTORE_PASSWORD`,
`ANDROID_RELEASE_KEY_ALIAS`, `ANDROID_RELEASE_KEY_PASSWORD`.

> **Certificate rotation:** Version 1.0.6 uses a replacement certificate.
> Existing sideloaded installs signed with the previous certificate must be
> uninstalled before installing this build (uninstalling may remove local app
> data).

---

## OBS Plugin Development (Windows)

### Build DLL Only

```powershell
powershell -ExecutionPolicy Bypass -File obs-plugin\scripts\deploy.ps1 -BuildOnly
```

### Build + Package MSI

```powershell
powershell -ExecutionPolicy Bypass -File obs-plugin\scripts\deploy.ps1
```

Produces: `obs-plugin/build/ojowaptm-obs-plugin-setup.msi`

### Build + Install to OBS

```powershell
powershell -ExecutionPolicy Bypass -File obs-plugin\scripts\deploy.ps1 -Install
```

### Custom OBS Version

```powershell
powershell -ExecutionPolicy Bypass -File obs-plugin\scripts\deploy.ps1 -ObsVersion 30.2.2
```

### Build Requirements

- `OBS_DEPS_DIR` must point to the OBS dependency package containing
  `include/websocketpp/server.hpp` and `include/asio.hpp`
- Set `OBS_DEPS_DIR` if headers are not under the OBS source tree's `.deps`
  directory

---

## CI/CD

### Android CI (`android-ci.yml`)

**Triggers:** Push to `main`, tag push `v*`, PR, workflow_dispatch

**Jobs:**

| Job | Runs on | Description |
|-----|---------|-------------|
| `test-mobile` | ubuntu-latest | Jest + TypeScript type-check |
| `build-android` | ubuntu-latest | Debug APK + optional release APK/AAB |
| `publish-release` | ubuntu-latest | GitHub Release (tags only) |
| `lint-android` | ubuntu-latest | ESLint |

Release tags require migrated Android signing secrets; otherwise the tag build
fails (no debug fallback).

### OBS Plugin CI (`obs-plugin-ci.yml`)

**Triggers:** Push to `main`, tag push `v*`, PR, workflow_dispatch

**Jobs:**

| Job | Runs on | Description |
|-----|---------|-------------|
| `build-windows` | windows-2022 | Clone OBS, build plugin, CTest, sign (if secrets), MSI |
| `deploy-release` | ubuntu-latest | GitHub Release with MSI artifact |

Windows Authenticode signing (SHA-256, RFC 3161 timestamps) is applied when
`WINDOWS_SIGNING_CERT` and `WINDOWS_SIGNING_CERT_PASSWORD` secrets are
configured. Self-signed certs are temporarily trusted on the runner for
verification only.

---

## Releasing

1. Ensure all changes are committed on `main`
2. Create and push a release tag:
   ```bash
   git tag v1.0.7
   git push origin v1.0.7
   ```
3. Android CI builds debug + release APK/AAB and creates a GitHub Release
4. OBS plugin CI builds and signs the MSI and creates a GitHub Release
5. Users download from the GitHub Releases page

---

## Test Suites

### Mobile (Jest)

| Test File | Coverage |
|-----------|----------|
| `ObsProtocol.test.ts` | Golden bytes, fragmentation, malformed frames, duplicate/unknown ACKs, fake-clock RTT |
| `WebSocketStreamService.test.ts` | Connect, test connection, backpressure, reconnect, ACK matching |
| `UltraLowLatencyStreamService.test.ts` | Native lifecycle, retry, error classification |
| `AudioCaptureService.test.ts` | Start/stop, source change, error handling |
| `AudioCaptureLifecycle.test.ts` | Serialized lifecycle, concurrent operations |

### OBS Plugin (CTest)

| Test | Coverage |
|------|----------|
| `ojowaPTM-protocol-tests` | Golden bytes, fragmented/coalesced frames, malformed headers, control frames, truncated input |
| `ojowaPTM-audio-conversion-tests` | s16le → float conversion, mono to planar |
| `ojowaPTM-jitter-buffer-tests` | Enqueue/dequeue, overflow drop-oldest, underrun silence, depth/age metrics |

Run plugin tests:
```powershell
ctest --test-dir obs-plugin/build -C Release --output-on-failure
```

---

## Code Style

- TypeScript: `strict: true`, `noEmit: true`, `esModuleInterop`
- ESLint: `@typescript-eslint`, `react`, `react-native` plugins
- Prettier is not configured; follow existing file conventions
- Java: standard Android conventions, 4-space indentation

---

## Troubleshooting

| Issue | Solution |
|-------|----------|
| `jest` not found | Run `npm ci` first; `jest` is in `devDependencies` |
| TypeScript errors | Run `npx tsc --noEmit` to see all errors |
| `obs.lib not found` | Build OBS Studio first or set `OBS_INSTALL_DIR` |
| `wix.exe` not found | Install WiX Toolset v7 |
| MSI install fails (1603) | Install OBS Studio first |
| Port 4455 bind failure | Change `listen_port` in OBS source properties; 4455 conflicts with OBS built-in WebSocket |
| Old APK won't install over new | Uninstall previous version (certificate changed in 1.0.6) |
