# ojowaPTM OBS Source Properties Reference

When you add the **ojowaptm** audio source in OBS Studio, its properties dialog exposes the following fields. These reflect the plugin's actual runtime state.

| Property | Description |
|----------|-------------|
| **OBS PC IP Address** | The local IP address of this PC running OBS. Enter this IP in the ojowaPTM phone app. |
| **WebSocket Listen Port** | The TCP port the plugin listens on for audio connections. Default `4455`. Changes take effect by rebinding the listener while the source is active. |
| **Connection Status** | `Disconnected`, `Connecting`, `Connected`, or `Protocol error`. Reflects whether an audio client (phone) is currently connected. |
| **Connected Phone IP** | The IP address of the currently connected phone, or empty if no client is connected. |
| **Audio Status** | `Waiting for audio`, `Audio received; input is silent`, `Signal rendered; input/output RMS X%/Y%`, or `Hidden` when the source is hidden in OBS. |

## Notes

- The plugin accepts **one audio client at a time**. A second connection attempt is rejected while a session is active.
- An idle client is closed after ten seconds.
- The transport uses `ws://` without TLS or authentication. Use only on trusted local networks.
- Port `4455` conflicts with OBS's built-in obs-websocket server. If the plugin reports a bind error, change the **WebSocket Listen Port** and configure the phone app to use the same port.
- There is **no UDP discovery**. You must manually enter the OBS PC IP address and port in the phone app.
