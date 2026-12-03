# OBS Plugin Architecture Audit and Implementation

**Status:** First hardening and separation pass implemented  
**Scope:** `obs-plugin/` and its integration with the mobile protocol  
**Compatibility goal:** Keep the existing OBS source ID and protocol-v1 wire format

## Summary

The OBS plugin already has a dedicated top-level directory, `obs-plugin/`, which
contains its CMake build, source, tests, and MSI definition. Moving it again
would break established paths in the CI workflow, deployment scripts, and
documentation without making it more independent. This change keeps that
directory as the plugin boundary and improves its internal organization.

The most important architectural issue is that
`obs-plugin/src/ojowaPTM-audio-source.cpp` still owns OBS registration,
TCP serving, UDP discovery, status updates, and thread lifecycle. The protocol
parser and audio rendering are now better separated and unit-testable, but
transport extraction is a follow-up task rather than a completed claim.

## Current Architecture

```text
Mobile app
  ├─ UDP discovery request → OBS plugin on port 8766
  └─ TCP protocol-v1 frames → OBS plugin on configured port (default 8765)
                                  ├─ frame parser
                                  ├─ audio jitter buffer
                                  └─ OBS audio source/render callback
```

Protocol v1 uses a 24-byte little-endian header and binary PCM payloads. Audio
is 48 kHz mono signed 16-bit little-endian. The server ACKs accepted audio
sequence numbers; mobile round-trip time is measured against those ACKs. The
legacy 18-byte timestamp format is not the active protocol.

The plugin accepts one TCP client at a time. Discovery returns the active TCP
port using the existing `OPTM_DISC_RESP|port|OBS Studio` response. The
connection is unencrypted and intended for trusted local networks.

## Findings

### Addressed in this pass

- Protocol and PCM conversion headers are now under
  `obs-plugin/include/ojowaptm/`, separate from OBS integration code.
- The receive/render queue is now `PcmJitterBuffer`, an independently testable
  bounded PCM buffer.
- The queue cap remains 250 ms and preserves drop-oldest behavior on overflow.
- The render path now fills underruns with silence rather than returning an
  empty audio block.
- The buffer owns its synchronization and reports queue depth, oldest-frame
  age, and dropped-frame metrics.
- Network-thread status updates are marshalled to the OBS UI task queue, with
  an explicit source reference held until each update completes.
- CMake accepts explicit OBS SDK/library paths and retains the existing local
  OBS source-tree defaults for current developer and CI workflows.
- Focused tests cover ordered reads, underrun silence, overflow/drop-oldest,
  and invalid buffer frames.

### Remaining risks and recommended next phases

1. **Transport and lifecycle extraction:** Move TCP and UDP code into
   independently owned `TcpServer` and `DiscoveryService` classes. Give them
   explicit start, stop, and error states, and test shutdown and listener
   reconfiguration without OBS.
2. **Status update coalescing:** UI-safe status updates currently enqueue one
   task per state/metrics update. Coalesce queued updates if profiling shows
   avoidable UI-queue pressure; keep the render callback free of settings
   access and network work.
3. **Connection policy:** Define explicit behavior for a second phone while
   one is connected, and add idle/partial-frame timeouts and clear recovery
   status. Currently a single client is serviced at a time.
4. **Discovery and compatibility:** Extend discovery with protocol version,
   source instance ID, and capabilities while preserving the current response
   until mobile fallback compatibility can be removed.
5. **Audio clock and format handling:** Add measured drift correction and
   format conversion if variable OBS rates/channels become a requirement. The
   current plugin explicitly expects a 48 kHz OBS output format.
6. **Security:** The current LAN TCP/UDP protocol has no authentication or
   encryption. Keep it limited to trusted networks; evaluate a pairing token
   and authenticated session before supporting untrusted networks.
7. **Build portability:** The plugin directory now takes explicit SDK paths,
   but building still requires OBS headers and a matching OBS library. A
   separately versioned SDK/package input is preferable to compiling the full
   OBS checkout as part of every plugin build.

## Plugin Directory Layout

```text
obs-plugin/
├── CMakeLists.txt
├── CMakePresets.json
├── docs/
│   ├── DEPLOYMENT.md
│   └── OBS_PLUGIN_ARCHITECTURE.md
├── include/
│   └── ojowaptm/
│       ├── audio_conversion.hpp
│       ├── jitter_buffer.hpp
│       └── protocol.hpp
├── src/
│   └── ojowaPTM-audio-source.cpp
├── tests/
│   ├── audio-conversion-tests.cpp
│   ├── jitter-buffer-tests.cpp
│   └── protocol-tests.cpp
├── scripts/
│   ├── deploy.ps1
│   └── generate-import-libs.ps1
└── ojowaptm-obs-plugin.wxs
```

The OBS-specific source is still a large translation unit. The next refactor
should extract transport and OBS source lifecycle into separate components
without changing protocol bytes, discovery response compatibility, source ID,
or installer target paths.

The GitHub Actions workflow remains under `.github/workflows/` because GitHub
requires that location. Plugin-specific build, deployment, dependency-helper,
test, and documentation files otherwise live under `obs-plugin/`.

## Validation

The implementation adds a CTest target for jitter-buffer behavior. Run the
existing CMake configure/build/test workflow with an OBS SDK/library available;
the mobile and plugin sides should continue to use the same protocol-v1
constants and 24-byte header.
