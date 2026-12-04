# ojowaPTM OBS Source Properties Reference

When you add the **ojowaPTM Microphone** audio source in OBS Studio, its
properties dialog exposes the following fields. These reflect the plugin's
actual runtime state, not merely the configured values.

## Connection Info (enter these on the phone app)

| Property | Description |
|----------|-------------|
| **OBS PC IP Address** | The local IP address of this PC running OBS. Enter this IP in the ojowaPTM phone app. |
| **WebSocket Listen Port** | The TCP port the plugin listens on for audio connections. Default `4455`. Changes take effect by rebinding the listener while the source is active. |

## Listener Status

| Property | Description |
|----------|-------------|
| **Listener Status** | `Starting`, `Listening`, `Error`, or `Stopped`. Reflects whether the WebSocket listener is active. |
| **Active Port** | The actual bound WebSocket port. May differ from the configured port if a rebind occurred. |
| **Listener Error** | Bind failures (e.g. port already in use) or other listener errors. Port `4455` is also used by OBS's built-in WebSocket server; choose a different port if binding fails. |

## Connection Status

| Property | Description |
|----------|-------------|
| **Connection Status** | `Disconnected`, `Connecting`, `Connected`, or `Protocol error`. Reflects whether an audio client (phone) is currently connected. |
| **Connected Phone IP** | The IP address of the currently connected phone, or empty if no client is connected. |

## Audio Metrics

| Property | Description |
|----------|-------------|
| **Audio Queue (ms)** | Current buffered audio duration in the jitter buffer (target max ~250 ms at 48 kHz). |
| **Oldest Audio (ms)** | Age of the oldest queued audio frame. |
| **Dropped Packets** | Count of audio frames dropped due to queue overflow. |
| **Audio Status** | `Waiting for audio`, `Audio received; input is silent`, `Signal received; source is not rendering in OBS`, `Signal received; OBS output is silent`, or `Signal rendered; input/output RMS X%/Y%`. |

## Notes

- The plugin accepts **one audio client at a time**. A second connection attempt is rejected while a session is active.
- An idle client is closed after ten seconds.
- The transport uses `ws://` without TLS or authentication. Use only on trusted local networks and restrict access with firewall rules.
- Port `4455` conflicts with OBS's built-in obs-websocket server. If the plugin reports a bind error, change the **WebSocket Listen Port** in the source properties and configure the phone app to use the same port.
- There is **no UDP discovery**. You must manually enter the OBS PC IP address and port in the phone app.

## Related Documentation

- `ojowaPTM/README.md` — User setup and WebSocket protocol
- `./AUDIO_PIPELINE.md` — Audio pipeline and jitter buffer details
- `./obs-plugin-architecture.md` — Plugin architecture
- `./obs-plugin-deployment.md` — MSI build and deployment
