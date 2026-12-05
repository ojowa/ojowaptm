# ojowaPTM OBS Source Properties Reference

When you add the **ojowaptm** audio source in OBS Studio, its properties dialog exposes the following fields. These reflect the plugin's actual runtime state.

| Property | Description |
|----------|-------------|
| **OBS PC IP Address** | The local IP address of this PC running OBS. Enter this IP in the ojowaPTM phone app. |
| **WebSocket Listen Port** | The TCP port the plugin listens on for audio connections. Default `4455`. Changes take effect by rebinding the listener while the source is active. |
| **Active Port** | The port the listener is actually bound to. Normally matches the listen port, but may differ if the configured port was already in use (auto-assigned to the next free port). |
| **Connection Status** | `Starting`, `Listening`, `Connected`, `Protocol error: ...`, `Error: ...`, or `Stopped`. Reflects the listener and client state. |
| **Connected Phone IP** | The IP address of the currently connected phone, or empty if no client is connected. |
| **Audio Status** | `Waiting for audio`, `Audio received; input is silent`, `Signal rendered; input/output RMS X%/Y%`, or `Hidden` when the source is hidden in OBS. |

## Multi-Source Support

You can add **multiple ojowaptm sources** to OBS. Each source:

- Runs its **own WebSocket listener** on its own port
- Has its **own jitter buffer** and render callback
- Accepts **one audio client** independently

When a source starts, it tries to bind to the configured **WebSocket Listen Port**. If that port is already in use (e.g. by another ojowaptm source), it automatically scans up to 100 ports to find a free one. Check the **Active Port** field to see which port each source is actually using, then enter that port in the phone app.

## Notes

- Each source accepts **one audio client at a time**. A second connection attempt is rejected while a session is active.
- An idle client is closed after ten seconds.
- The transport uses `ws://` without TLS or authentication. Use only on trusted local networks.
- Port `4455` conflicts with OBS's built-in obs-websocket server. If the plugin reports a bind error, change the **WebSocket Listen Port** and configure the phone app to use the same port.
- There is **no UDP discovery**. You must manually enter the OBS PC IP address and port in the phone app.
