# ojowaPTM OBS Source Properties Reference

When you add the **ojowaptm** audio source in OBS Studio, its properties dialog exposes the following fields. These reflect the plugin's actual runtime state.

| Property | Description |
|----------|-------------|
| **OBS PC IP Address** | The local IP address of this PC running OBS. Enter this IP in the ojowaPTM phone app. |
| **WebSocket Listen Port** | The TCP port the shared WebSocket server listens on. Default `4455`. All ojowaptm sources share one server on this port. |
| **Source ID** | The unique ID assigned to this source. Enter this ID in the phone app to route audio to this source. |
| **Active Port** | The port the server is actually bound to. Normally matches the listen port, but may differ if the configured port was already in use (auto-assigned to the next free port). |
| **Connection Status** | `Starting`, `Listening`, `Connected`, `Protocol error: ...`, `Error: ...`, or `Stopped`. Reflects the listener and client state for this source. |
| **Connected Phone IP** | The IP address of the phone currently connected to this source, or empty if no client is connected. |
| **Audio Status** | `Waiting for audio`, `Audio received; input is silent`, `Signal rendered; input/output RMS X%/Y%`, or `Hidden` when the source is hidden in OBS. |

## Multi-Source Support

You can add **multiple ojowaptm sources** to OBS. All sources share a **single WebSocket server** on one port. Each source:

- Has a **unique Source ID** (assigned automatically when created)
- Has its **own jitter buffer** and render callback
- Accepts **one audio client** independently
- Receives audio only from phones that specify its Source ID

### Connecting a phone to a specific source

1. In OBS, check the **Source ID** property of the source you want to feed
2. In the phone app, enter the OBS PC IP, the shared WebSocket port, and the **Source ID**
3. Start streaming — audio is routed only to the source matching that ID

### Port sharing

All sources listen on the same port. When the server starts, it tries the configured **WebSocket Listen Port** (default `4455`). If that port is in use (e.g. by OBS's built-in WebSocket server), it scans up to 100 ports to find a free one. Check the **Active Port** field to see which port is actually in use.

## Notes

- Each source accepts **one audio client at a time**. A second connection attempt is rejected while a session is active.
- An idle client is closed after ten seconds.
- The transport uses `ws://` without TLS or authentication. Use only on trusted local networks.
- Port `4455` conflicts with OBS's built-in obs-websocket server. If the plugin reports a bind error, change the **WebSocket Listen Port** and configure the phone app to use the same port.
- There is **no UDP discovery**. You must manually enter the OBS PC IP address, port, and Source ID in the phone app.
