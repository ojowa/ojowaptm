# ojowaPTM Changelog

## [1.0.6] — 2026-12-02

### Changed
- Migrated both mobile audio senders from raw TCP to WebSocket (`ws://<host>:4455/audio`, subprotocol `ojowaptm-audio-v1`)
- Replaced Android signing certificate (previous material exposed in repository history; existing sideloaded installs must be uninstalled before upgrading)
- Consolidated ABI-split APKs into one universal debug/release APK plus one release AAB

### Added
- Bounded four-frame producer/consumer queue for native low-latency sender
- Separate network writer and ACK reader threads for low-latency mode
- Matching-ACK round-trip time (RTT) metrics for both sender modes
- Serialized start/stop lifecycle with idempotent cleanup
- Capped reconnect retries (10 attempts, 1–10 s increasing delay)

### Fixed
- Standard-mode mute now reads current state via ref (no stale closure)
- Connection test no longer captures or transmits microphone audio
- Port change rebinds the listener and advertises the active bound port

## [1.0.5] — 2026-11-XX

### Added
- Android release signing via protected CI secrets
- Windows OBS plugin Authenticode signing (SHA-256, RFC 3161 timestamps)
- MSI installer packaging via WiX

## [1.0.0] — Initial release

### Added
- Android phone as wireless microphone for OBS
- OBS plugin (C++) with WebSocket audio ingestion
- Standard React Native audio bridge and ultra-low-latency native path
