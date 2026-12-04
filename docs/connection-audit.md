# ojowaPTM → OBS Connection Audit (HISTORICAL / LEGACY)

> **⚠️ This document is historical and superseded.** It audits a connection to
> OBS Studio's built-in obs-websocket server (port 8765/4455), which is **not**
> the ojowaPTM plugin. ojowaPTM ships its own WebSocket server at
> `ws://<OBS-host>:4455/audio` with subprotocol `ojowaptm-audio-v1`, separate
> from obs-websocket. Do not use this document to configure the current plugin.
>
> For the current transport, see:
> - `../README.md` (usage, WebSocket protocol, ports)
> - `./AUDIO_PIPELINE.md` (audio pipeline contract)
> - `./obs-plugin-architecture.md` (plugin architecture)
> - `./mobile-obs-end-to-end-audit.md` (current code audit and remediation record)

**Device:** Android (Honor, MediaTek)  
**App:** `com.ojowacam.ojowaPTM` (PID 10455, UID 10373)  
**Target:** `192.168.0.143:8765`  
**Service:** `UltraLowLatencyStreamService` (React Native bridge)

---

## Timeline

### Initial Attempts (Failed)

| Time | Event |
|------|-------|
| 14:57:53.550 | `ReactNativeJS: '[ojowaPTM]', 'UltraLowLatencyStreamService.connect called', { host: '192.168.0.143', port: 8765 }` |
| 14:58:31.489 | Second `connect called` to same host:port |
| 14:57:53 – 14:58:48 | Microphone toggled on/off repeatedly (retry behavior) |
| — | **No `connected` message ever appeared** |
| — | `WifiNetworkStatsMonitor` showed `com.ojowacam.ojowaPTM/0/0` — **zero bytes transferred** |
| 14:59:48 | App went to background without establishing a stream |

### After Opening Port 8765 in Windows Firewall (Partial Success)

| Time | Event |
|------|-------|
| 15:25:02.470 | `ReactNativeJS: '[ojowaPTM]', 'Connected to OBS at', '192.168.0.143:8765'` |
| 15:25:02.557 | Microphone audio track created (`type=audio_in`, RECORD) |
| 15:25:02.583 | Local recording started (`本地录音`) |
| 15:25:02.959 | Audio capture stopped |
| 15:25:03.141 | Network data flowing: `com.ojowacam.ojowaPTM/170/205` bytes |

---

## Errors Observed

```
ERROR [ojowaPTM] UltraLowLatency native error:
  {"message": "Socket write failed: Software caused connection abort",
   "timestamp": 1796309834053, "type": "unknown"}

INFO  [ojowaPTM] UltraLowLatencyStreamService.connect called
  {"host": "192.168.0.143", "port": 8765}

ERROR [ojowaPTM] UltraLowLatency native error:
  {"message": "OBS response read failed: Software caused connection abort",
   "timestamp": 1796310018659, "type": "unknown"}
```

### What These Errors Mean

| Error | Meaning |
|-------|---------|
| `Socket write failed: Software caused connection abort` | Windows TCP stack (WSAECONNABORTED / 10053) killed an outbound socket write. The connection was alive, then abruptly terminated — typically because the remote side closed it, or a firewall/antivirus reset it. |
| `OBS response read failed: Software caused connection abort` | TCP handshake to `192.168.0.143:8765` succeeded, but when the app tried to read OBS's reply, the connection had already been aborted. |

**Conclusion:** The phone can reach the laptop, but the socket is being torn down immediately after acceptance — before a successful application-level handshake completes.

---

## Root Cause (per obs-websocket Documentation)

### 1. Port Mismatch

**obs-websocket defaults to port 4455, not 8765.**

From the official obs-websocket README:

> "The 5.x server is a typical WebSocket server running by default on port **4455** (the port number can be changed in the Settings dialog under `Tools`)."

Your app targets `192.168.0.143:8765`. Unless you explicitly changed OBS's WebSocket port to 8765, **OBS is not listening on that port.**

### 2. WebSocket Protocol Handshake Required

obs-websocket is a **proper WebSocket server**, not a raw TCP socket. The required handshake is:

1. **HTTP upgrade** to WebSocket (header: `Sec-WebSocket-Protocol: obswebsocket.json`)
2. **Server sends `Hello`** (OpCode 0) — includes RPC version + optional auth challenge
3. **Client sends `Identify`** (OpCode 1) — must include `rpcVersion` + authentication string if required
4. **Server sends `Identified`** (OpCode 2) — connection fully established

If the app performs a raw TCP `connect()` without the WebSocket upgrade handshake, OBS closes the connection — causing the "Software caused connection abort" errors.

### 3. Authentication

obs-websocket generates a password automatically on first load. If authentication is enabled, the client must complete a **SHA256 challenge-response** handshake (see `docs/generated/protocol.md`). Without valid authentication, OBS closes with `WebSocketCloseCode::AuthenticationFailed` (code 4009).

---

## Recommended Fixes

### Step 1: Verify OBS WebSocket Settings

In OBS Studio: **Tools → obs-websocket Settings**

| Setting | Value |
|---------|-------|
| WebSocket Server | **Enabled** |
| Server Port | `8765` (to match app) — or change app to `4455` |
| Password | Note the auto-generated password |
| Authentication | Enable/disable as needed |

### Step 2: Verify OBS Is Listening

On your laptop (PowerShell):

```powershell
# Check if anything is listening on 8765
netstat -ano | findstr :8765

# Test local loopback
Test-NetConnection -ComputerName 127.0.0.1 -Port 8765
```

If `netstat` shows nothing on port 8765, OBS isn't listening there.

### Step 3: Open Windows Firewall Port 8765

```powershell
# Run as Administrator
New-NetFirewallRule -DisplayName "OBS WebSocket 8765" `
  -Direction Inbound -Protocol TCP -LocalPort 8765 -Action Allow -Profile Any
```

Or via GUI: `wf.msc` → Inbound Rules → New Rule → Port → TCP 8765 → Allow.

### Step 4: Match App Config to OBS

Choose one:
- **Option A:** Change OBS obs-websocket port to `8765` (matches app)
- **Option B:** Change the app's target to `192.168.0.143:4455` (matches OBS default)

### Step 5: Handle Authentication (if enabled)

If obs-websocket has a password, the app must implement the SHA256 challenge-response:
1. Receive `challenge` + `salt` from server `Hello`
2. Compute `base64(SHA256(password + salt))` → base64 secret
3. Compute `base64(SHA256(base64_secret + challenge))` → authentication string
4. Send `Identify` with the authentication string

---

## Verification Commands

```powershell
# 1. Check OBS listening on 8765
netstat -ano | findstr :8765

# 2. Test from laptop
Test-NetConnection -ComputerName 192.168.0.143 -Port 8765

# 3. Check laptop IP
ipconfig | findstr IPv4

# 4. Confirm phone and laptop on same WiFi
```

---

## Logcat Monitoring

To monitor the connection in real time:

```powershell
adb logcat | Select-String -Pattern "ojowaPTM|UltraLowLatency|192\.168\.0\.143|8765"
```

To filter only the app's own process (PID 10455):

```powershell
adb logcat --pid=10455
```

To save to file:

```powershell
adb logcat -d > ojowaPTM_logcat.txt
```

---

## Summary

| Issue | Status |
|-------|--------|
| Phone reaches laptop on 8765 | ✅ Yes (after firewall rule) |
| TCP handshake succeeds | ✅ Yes |
| WebSocket upgrade handshake | ❌ Fails (connection abort) |
| Data stream established | ⚠️ Brief, then audio stopped |
| Root cause | Port/protocol/auth mismatch with obs-websocket |

**Next step:** Align the port (8765 vs 4455), ensure obs-websocket is enabled in OBS, handle authentication if required, then retry and monitor logcat for a `Connected` message followed by sustained network bytes.
