package com.ojowacam.ojowaPTM;

import android.content.Context;
import android.net.DhcpInfo;
import android.net.wifi.WifiManager;
import android.os.SystemClock;
import android.util.Log;

import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.WritableMap;
import com.facebook.react.modules.core.DeviceEventManagerModule;

import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.SocketException;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

public class ObsDiscoveryModule extends ReactContextBaseJavaModule {

    private static final String TAG = "ObsDiscovery";
    private static final int DISCOVERY_PORT = 8766;
    private static final String DISCOVERY_MAGIC = "OPTM_DISCOVER";
    private static final String RESPONSE_MAGIC = "OPTM_DISC_RESP";
    private static final int DISCOVERY_TIMEOUT_MS = 4000;

    private final Object scanLock = new Object();
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private Scan activeScan;

    private static final class Scan {
        final int id;
        volatile boolean cancelled;
        DatagramSocket socket;
        Future<?> future;

        Scan(int id) {
            this.id = id;
        }
    }

    public ObsDiscoveryModule(ReactApplicationContext reactContext) {
        super(reactContext);
    }

    @Override
    public String getName() {
        return "ObsDiscovery";
    }

    @ReactMethod
    public void startDiscovery(int scanId) {
        if (scanId <= 0) {
            sendComplete(scanId, 0, 0, "Invalid discovery scan identifier");
            return;
        }

        synchronized (scanLock) {
            cancelScanLocked(activeScan);
            Scan scan = new Scan(scanId);
            activeScan = scan;
            scan.future = executor.submit(() -> executeScan(scan));
        }
    }

    @ReactMethod
    public void stopDiscovery(int scanId) {
        synchronized (scanLock) {
            if (activeScan != null && activeScan.id == scanId) {
                Scan stopped = activeScan;
                activeScan = null;
                cancelScanLocked(stopped);
            }
        }
    }

    private void executeScan(Scan scan) {
        int foundCount = 0;
        int malformedCount = 0;
        String error = null;
        DatagramSocket scanSocket = null;
        long deadline = SystemClock.elapsedRealtime() + DISCOVERY_TIMEOUT_MS;

        try {
            scanSocket = new DatagramSocket();
            scanSocket.setBroadcast(true);
            synchronized (scanLock) {
                if (!isCurrent(scan)) {
                    scanSocket.close();
                    return;
                }
                scan.socket = scanSocket;
            }

            InetAddress broadcastAddress = getBroadcastAddress();
            if (broadcastAddress == null) {
                broadcastAddress = InetAddress.getByName("255.255.255.255");
            }

            byte[] request = DISCOVERY_MAGIC.getBytes(StandardCharsets.UTF_8);
            DatagramPacket requestPacket = new DatagramPacket(
                request,
                request.length,
                broadcastAddress,
                DISCOVERY_PORT
            );
            scanSocket.send(requestPacket);
            Log.i(
                TAG,
                "Discovery scan " + scan.id + " sent to " +
                    broadcastAddress.getHostAddress() + ":" + DISCOVERY_PORT
            );

            byte[] buffer = new byte[1024];
            while (isCurrent(scan)) {
                long remainingMs = deadline - SystemClock.elapsedRealtime();
                if (remainingMs <= 0) break;
                scanSocket.setSoTimeout((int) Math.min(remainingMs, DISCOVERY_TIMEOUT_MS));
                DatagramPacket responsePacket = new DatagramPacket(buffer, buffer.length);
                try {
                    scanSocket.receive(responsePacket);
                } catch (java.net.SocketTimeoutException timeout) {
                    break;
                }
                if (!isCurrent(scan)) break;

                String response = new String(
                    responsePacket.getData(),
                    responsePacket.getOffset(),
                    responsePacket.getLength(),
                    StandardCharsets.UTF_8
                ).trim();
                if (!response.startsWith(RESPONSE_MAGIC)) continue;

                String[] parts = response.split("\\|", -1);
                int port;
                if (parts.length != 3 || !RESPONSE_MAGIC.equals(parts[0]) ||
                    parts[2].trim().isEmpty()) {
                    malformedCount++;
                    Log.w(TAG, "Ignoring malformed OBS discovery response");
                    continue;
                }
                try {
                    port = Integer.parseInt(parts[1]);
                } catch (NumberFormatException exception) {
                    malformedCount++;
                    Log.w(TAG, "Ignoring OBS discovery response with invalid port");
                    continue;
                }
                if (port < 1024 || port > 65535) {
                    malformedCount++;
                    Log.w(TAG, "Ignoring OBS discovery response with out-of-range port");
                    continue;
                }

                String ip = responsePacket.getAddress().getHostAddress();
                if (ip == null || ip.trim().isEmpty()) {
                    malformedCount++;
                    Log.w(TAG, "Ignoring OBS discovery response without a sender address");
                    continue;
                }
                foundCount++;
                sendDiscovered(scan.id, ip, port, parts[2].trim());
                Log.i(TAG, "OBS discovered: " + ip + ":" + port + " (" + parts[2].trim() + ")");
            }
        } catch (SocketException exception) {
            if (!scan.cancelled) error = "Could not open discovery socket: " + exception.getMessage();
        } catch (Exception exception) {
            if (!scan.cancelled) error = "Discovery failed: " + exception.getMessage();
            Log.e(TAG, "Discovery scan " + scan.id + " failed", exception);
        } finally {
            if (scanSocket != null) scanSocket.close();
            boolean shouldNotify;
            synchronized (scanLock) {
                if (scan.socket == scanSocket) scan.socket = null;
                shouldNotify = activeScan == scan && !scan.cancelled;
                if (activeScan == scan) activeScan = null;
            }
            if (shouldNotify) sendComplete(scan.id, foundCount, malformedCount, error);
        }
    }

    private boolean isCurrent(Scan scan) {
        synchronized (scanLock) {
            return activeScan == scan && !scan.cancelled;
        }
    }

    private void cancelScanLocked(Scan scan) {
        if (scan == null) return;
        scan.cancelled = true;
        if (scan.socket != null) {
            scan.socket.close();
            scan.socket = null;
        }
        if (scan.future != null) scan.future.cancel(true);
    }

    private void sendDiscovered(int scanId, String ip, int port, String deviceName) {
        WritableMap event = Arguments.createMap();
        event.putInt("scanId", scanId);
        event.putString("ip", ip);
        event.putInt("port", port);
        event.putString("deviceName", deviceName);
        emit("onObsDiscovered", event);
    }

    private void sendComplete(int scanId, int foundCount, int malformedCount, String error) {
        WritableMap event = Arguments.createMap();
        event.putInt("scanId", scanId);
        event.putInt("foundCount", foundCount);
        event.putInt("malformedCount", malformedCount);
        if (error == null) event.putNull("error");
        else event.putString("error", error);
        emit("onObsDiscoveryComplete", event);
    }

    private void emit(String eventName, WritableMap event) {
        getReactApplicationContext()
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
            .emit(eventName, event);
    }

    private InetAddress getBroadcastAddress() {
        try {
            WifiManager wifi = (WifiManager) getReactApplicationContext()
                .getApplicationContext()
                .getSystemService(Context.WIFI_SERVICE);
            if (wifi != null) {
                DhcpInfo dhcp = wifi.getDhcpInfo();
                if (dhcp != null) {
                    int broadcast = (dhcp.ipAddress & dhcp.netmask) | ~dhcp.netmask;
                    return InetAddress.getByAddress(new byte[] {
                        (byte) (broadcast & 0xFF),
                        (byte) ((broadcast >> 8) & 0xFF),
                        (byte) ((broadcast >> 16) & 0xFF),
                        (byte) ((broadcast >> 24) & 0xFF)
                    });
                }
            }
        } catch (Exception exception) {
            Log.w(TAG, "Could not determine broadcast address", exception);
        }
        return null;
    }

    @ReactMethod
    public void addListener(String eventName) {
    }

    @ReactMethod
    public void removeListeners(double count) {
    }
}
