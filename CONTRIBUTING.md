# Contributing to ojowaPTM

Thank you for contributing! This guide covers how to build, test, and submit changes.

## Repository Layout

```
ojowaPTM/
├── android/                 # React Native Android app (bare workflow)
├── obs-plugin/              # C++ OBS Studio plugin
├── docs/                    # All documentation (architecture, deployment, pipeline, audits)
├── src/                     # React Native TypeScript source
│   ├── services/            # Audio capture, WebSocket stream, protocol
│   └── screens/             # HomeScreen, StreamingScreen
├── .github/workflows/       # CI/CD (Android CI, OBS plugin CI)
├── README.md                # User + developer guide
└── docs/mobile-obs-end-to-end-audit.md  # Code audit and remediation record
```

## Prerequisites

### Mobile (Android)
- Node.js 20 + npm
- Android Studio with Android SDK (API 33)
- React Native CLI

### OBS Plugin (Windows)
- CMake 3.28+
- WiX Toolset v7 (`wix.exe`)
- MSVC x64 toolchain (Visual Studio 2022 BuildTools)
- OBS Studio 33.0.1 source or install prefix
- WebSocket++ and standalone Asio headers (from OBS dependency package)

## Local Development

### Mobile app

```bash
cd C:\Users\aojow\Project\ojowaPTM
npm ci --legacy-peer-deps
npm run android          # build and install debug APK
npm start                # start Metro bundler
```

### OBS plugin

```powershell
cd C:\Users\aojow\Project\ojowaPTM\obs-plugin
powershell -ExecutionPolicy Bypass -File scripts\deploy.ps1 -BuildOnly
```

## Required Checks

Before opening a pull request, run:

```bash
npm ci --legacy-peer-deps
npm test -- --runInBand     # Jest unit tests
npx tsc --noEmit            # TypeScript type-check
npx eslint src/             # ESLint
```

Android CI additionally runs `:app:compileDebugJavaWithJavac` and builds a debug APK. The Windows OBS workflow builds the plugin from a clean checkout and runs CTest.

## Submitting Changes

1. Fork the repository and create a feature branch from `main`
2. Make your changes, including tests where applicable
3. Run the required checks above
4. Open a pull request against `main`
5. For releases, push a tag matching `v*` (e.g. `git tag v1.0.1 && git push origin v1.0.1`) to trigger the GitHub Actions release pipeline

## Signing

Release signing credentials are never committed. Android release builds require protected CI secrets (`ANDROID_RELEASE_KEYSTORE_BASE64`, etc.). Windows signing requires `WINDOWS_SIGNING_CERT` and `WINDOWS_SIGNING_CERT_PASSWORD`. Without these, release artifacts are unsigned.

## Code of Conduct

Be respectful and constructive in discussions, code reviews, and issue reports.
