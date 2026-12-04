# ojowaPTM OBS Source Properties Reference

When you add the **ojowaPTM Microphone** audio source in OBS Studio, its
properties dialog exposes the following fields. These reflect the plugin's
actual runtime state, not merely the configured values.

## Connection

| Property | Description |
|----------|-------------|
| **WebSocket Listen Port** | The TCP port the plugin listens on for audio connections. Default `4455`. Changes take effect by rebinding the listener while the source is active. |
| **Connection Status** | `Disconnected`, `Connecting`, `Connected`, or `Reconnecting (N/10)`. Reflects whether an audio client (phone) is currently connected. |
| **Connected Phone** | The IP address of the currently connected phone, or `None` if no client is connected. |
| **Listener Errors** | Bind failures (e.g. port already in use) or other listener errors. Port `4455` is also used by OBS's built-in WebSocket server; choose a different port if binding fails. |

## Audio

| Property | Description |
|----------|-------------|
| **Audio Queue Depth** | Current buffered audio duration in the jitter buffer (target max ~250 ms at 48 kHz). |
| **Oldest Frame Age** | Age of the oldest queued audio frame. |
| **Dropped Packets** | Count of audio frames dropped due to queue overflow. |
| **Output Format Supported** | Whether the OBS output sample rate is 48 kHz. The plugin accepts 48 kHz mono s16le only and reports unsupported rates rather than resampling. |

## Notes

- The plugin accepts **one audio client at a time**. A second connection attempt is rejected while a session is active.
- An idle client is closed after ten seconds.
- The transport uses `ws://` without TLS or authentication. Use only on trusted local networks and restrict access with firewall rules.
- Port `4455` conflicts with OBS's built-in obs-websocket server. If the plugin reports a bind error, change the **WebSocket Listen Port** in the source properties and configure the phone app to use the same port.

## Related Documentation

- `ojowaPTM/README.md` — User setup and WebSocket protocol
- `./AUDIO_PIPELINE.md` — Audio pipeline and jitter buffer details
- `./obs-plugin-architecture.md` — Plugin architecture
- `./obs-plugin-deployment.md` — MSI build and deployment
