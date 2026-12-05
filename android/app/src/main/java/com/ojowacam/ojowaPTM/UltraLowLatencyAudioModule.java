package com.ojowacam.ojowaPTM;

import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.SystemClock;
import android.util.Log;

import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.WritableMap;
import com.facebook.react.modules.core.DeviceEventManagerModule;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Arrays;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

public class UltraLowLatencyAudioModule extends ReactContextBaseJavaModule {

    private static final String TAG = "UltraLowLatencyAudio";
    private static final int SAMPLE_RATE = 48000;
    private static final int CHANNEL_CONFIG = AudioFormat.CHANNEL_IN_MONO;
    private static final int AUDIO_FORMAT = AudioFormat.ENCODING_PCM_16BIT;
    private static final int CHUNK_MS = 5;

    private static final String WEBSOCKET_SUBPROTOCOL = "ojowaptm-audio-v1";
    private static final String WEBSOCKET_PATH = "/audio";
    private static final int SEQUENCE_SIZE = 4;
    private static final int MAX_PAYLOAD_SIZE = 8192;
    private static final int MAX_PENDING_ACKS = 256;
    private static final int MAX_QUEUED_AUDIO_FRAMES = 4;
    private static final int CONNECT_TIMEOUT_MS = 2000;
    private static final int ACK_TIMEOUT_MS = 2000;
    private static final int THREAD_STOP_TIMEOUT_MS = 5000;
    private static final long AUDIO_LEVEL_INTERVAL_MS = 50;
    private static final OkHttpClient WEB_SOCKET_CLIENT = new OkHttpClient.Builder()
        .connectTimeout(CONNECT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .pingInterval(15, TimeUnit.SECONDS)
        .build();

    private final ReactApplicationContext reactContext;
    private final AtomicBoolean isRunning = new AtomicBoolean(false);
    private final AtomicBoolean failureReported = new AtomicBoolean(false);
    private final AtomicBoolean isMuted = new AtomicBoolean(false);
    private final AtomicInteger nextSequence = new AtomicInteger(0);
    private final AtomicLong framesSent = new AtomicLong(0);
    private final AtomicLong droppedAudioPackets = new AtomicLong(0);
    private final BlockingQueue<AudioPacket> audioQueue =
        new ArrayBlockingQueue<>(MAX_QUEUED_AUDIO_FRAMES);
    private final Map<Integer, Long> pendingAcks = new ConcurrentHashMap<>();

    private Thread captureThread;
    private Thread networkThread;
    private volatile AudioRecord audioRecord;
    private volatile WebSocket webSocket;
    private volatile int selectedAudioSource = MediaRecorder.AudioSource.MIC;
    private volatile String serverHost = "";
    private volatile int serverPort = 4455;
    private volatile int sourceId = 1;

    private static final class AudioPacket {
        final int sequence;
        final int sampleFrames;
        final byte[] bytes;

        AudioPacket(int sequence, int sampleFrames, byte[] bytes) {
            this.sequence = sequence;
            this.sampleFrames = sampleFrames;
            this.bytes = bytes;
        }
    }

    public UltraLowLatencyAudioModule(ReactApplicationContext reactContext) {
        super(reactContext);
        this.reactContext = reactContext;
    }

    @Override
    public String getName() {
        return "UltraLowLatencyAudio";
    }

    @ReactMethod
    public synchronized void setAudioSource(String source, Promise promise) {
        if (isRunning.get()) {
            promise.reject("E_AUDIO_SOURCE_ACTIVE", "Stop audio capture before changing its source");
            return;
        }
        switch (source) {
            case "jack":
            case "voice_communication":
                selectedAudioSource = MediaRecorder.AudioSource.VOICE_COMMUNICATION;
                break;
            case "default":
                selectedAudioSource = MediaRecorder.AudioSource.DEFAULT;
                break;
            case "voice_recognition":
                selectedAudioSource = MediaRecorder.AudioSource.VOICE_RECOGNITION;
                break;
            case "camcorder":
                selectedAudioSource = MediaRecorder.AudioSource.CAMCORDER;
                break;
            case "mic":
                selectedAudioSource = MediaRecorder.AudioSource.MIC;
                break;
            default:
                promise.reject("E_AUDIO_SOURCE", "Unsupported audio source: " + source);
                return;
        }
        Log.i(TAG, "Audio source set to: " + source);
        promise.resolve(null);
    }

    @ReactMethod
    public void setServer(String host, int port, int sourceId) {
        serverHost = host == null ? "" : host.trim();
        serverPort = port;
        this.sourceId = sourceId < 1 ? 1 : sourceId;
        Log.i(TAG, "Server set to " + serverHost + ":" + serverPort +
            " source=" + this.sourceId);
    }

    @ReactMethod
    public void setMuted(boolean muted) {
        isMuted.set(muted);
        Log.i(TAG, "Mute set to: " + muted);
    }

    @ReactMethod
    public synchronized void startCapture(Promise promise) {
        if (isRunning.get()) {
            Log.w(TAG, "Already running");
            promise.resolve(null);
            return;
        }
        if (serverHost.isEmpty() || serverPort < 1 || serverPort > 65535) {
            sendError("Server host or port is invalid");
            promise.reject("E_AUDIO_CONFIG", "Server host or port is invalid");
            return;
        }
        if (!stopAndReleaseResources()) {
            sendError("Previous audio workers did not stop");
            promise.reject("E_AUDIO_BUSY", "Previous audio workers did not stop");
            return;
        }

        try {
            int minBufferSize =
                AudioRecord.getMinBufferSize(SAMPLE_RATE, CHANNEL_CONFIG, AUDIO_FORMAT);
            if (minBufferSize <= 0) {
                throw new IOException("AudioRecord returned invalid buffer size " + minBufferSize);
            }
            int framesPerChunk = (SAMPLE_RATE * CHUNK_MS) / 1000;
            int chunkBytes = framesPerChunk * 2;
            int bufferSize = Math.max(minBufferSize, chunkBytes);
            bufferSize = ((bufferSize + 1) / 2) * 2;

            AudioRecord recorder = new AudioRecord(
                selectedAudioSource,
                SAMPLE_RATE,
                CHANNEL_CONFIG,
                AUDIO_FORMAT,
                bufferSize
            );
            audioRecord = recorder;
            if (recorder.getState() != AudioRecord.STATE_INITIALIZED) {
                int state = recorder.getState();
                recorder.release();
                audioRecord = null;
                throw new IOException("AudioRecord failed to initialize (state=" + state + ")");
            }

            connectWebSocket();

            audioQueue.clear();
            pendingAcks.clear();
            failureReported.set(false);

            recorder.startRecording();
            if (recorder.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
                throw new IOException("AudioRecord did not enter recording state");
            }
            isRunning.set(true);

            networkThread = new Thread(this::networkLoop, "UltraLowLatency-Network");
            captureThread = new Thread(
                () -> captureLoop(recorder, new byte[chunkBytes]),
                "UltraLowLatency-Capture"
            );
            networkThread.start();
            captureThread.start();
            Log.i(TAG, "WebSocket audio streaming started");
            promise.resolve(null);
        } catch (Exception e) {
            isRunning.set(false);
            stopAndReleaseResources();
            String message = "Failed to start: " + e.getClass().getSimpleName() +
                ": " + e.getMessage();
            Log.e(TAG, message, e);
            sendError(message);
            promise.reject("E_AUDIO_START", message, e);
        }
    }

    private void captureLoop(AudioRecord recorder, byte[] audioBuffer) {
        double accumulatedSquares = 0.0;
        long accumulatedSamples = 0;
        long lastLevelEventAt = SystemClock.elapsedRealtime();
        long lastStatsEventAt = lastLevelEventAt;

        while (isRunning.get()) {
            int read = recorder.read(audioBuffer, 0, audioBuffer.length);
            if (read < 0) {
                if (isRunning.get()) {
                    signalFailure("AudioRecord read failed: " + read);
                }
                break;
            }
            if (read == 0 || !isRunning.get()) continue;
            if ((read & 1) != 0) {
                signalFailure("AudioRecord returned a partial 16-bit sample");
                break;
            }
            if (read > MAX_PAYLOAD_SIZE) {
                signalFailure("AudioRecord chunk exceeds the protocol payload limit");
                break;
            }

            int sequence = nextSequence.getAndIncrement();
            byte[] pcm = Arrays.copyOf(audioBuffer, read);
            if (isMuted.get()) Arrays.fill(pcm, (byte) 0);
            for (int i = 0; i < read; i += 2) {
                int sample = (pcm[i] & 0xff) | ((pcm[i + 1] & 0xff) << 8);
                if (sample >= 0x8000) sample -= 0x10000;
                double normalized = sample / 32768.0;
                accumulatedSquares += normalized * normalized;
                accumulatedSamples += 1;
            }

            long now = SystemClock.elapsedRealtime();
            if (now - lastLevelEventAt >= AUDIO_LEVEL_INTERVAL_MS) {
                double rms = accumulatedSamples == 0
                    ? 0.0
                    : Math.sqrt(accumulatedSquares / accumulatedSamples);
                sendAudioLevel(Math.min(1.0, rms * 6.0));
                accumulatedSquares = 0.0;
                accumulatedSamples = 0;
                lastLevelEventAt = now;
            }
            if (now - lastStatsEventAt >= 1000) {
                sendAudioStats();
                lastStatsEventAt = now;
            }

            byte[] frame = buildAudioMessage(sequence, pcm);
            AudioPacket packet = new AudioPacket(sequence, read / 2, frame);
            if (!audioQueue.offer(packet)) {
                audioQueue.poll();
                droppedAudioPackets.incrementAndGet();
                if (!audioQueue.offer(packet)) {
                    signalFailure("Could not queue captured audio");
                    break;
                }
            }
        }
        Log.i(TAG, "Capture worker stopped");
    }

    private void connectWebSocket() throws Exception {
        CountDownLatch opened = new CountDownLatch(1);
        AtomicReference<IOException> handshakeFailure = new AtomicReference<>();
        String host = serverHost.contains(":") &&
            !(serverHost.startsWith("[") && serverHost.endsWith("]"))
            ? "[" + serverHost + "]"
            : serverHost;
        Request request = new Request.Builder()
            .url("ws://" + host + ":" + serverPort + WEBSOCKET_PATH +
                "?source=" + sourceId)
            .addHeader("Sec-WebSocket-Protocol", WEBSOCKET_SUBPROTOCOL)
            .build();

        WebSocket connectingSocket = WEB_SOCKET_CLIENT.newWebSocket(
            request,
            new WebSocketListener() {
                @Override
                public void onOpen(WebSocket socket, Response response) {
                    if (!WEBSOCKET_SUBPROTOCOL.equals(
                            response.header("Sec-WebSocket-Protocol"))) {
                        handshakeFailure.set(new IOException(
                            "OBS did not select the required audio WebSocket subprotocol"
                        ));
                        socket.close(1002, "Unsupported audio subprotocol");
                    } else {
                        webSocket = socket;
                    }
                    opened.countDown();
                }

                @Override
                public void onMessage(WebSocket socket, ByteString bytes) {
                    handleAcknowledgement(bytes);
                }

                @Override
                public void onMessage(WebSocket socket, String text) {
                    signalFailure("OBS sent a text message instead of a binary acknowledgement");
                }

                @Override
                public void onFailure(
                    WebSocket socket,
                    Throwable error,
                    Response response
                ) {
                    if (opened.getCount() > 0) {
                        handshakeFailure.set(new IOException(
                            "WebSocket connection failed: " + error.getMessage(),
                            error
                        ));
                        opened.countDown();
                    } else if (isRunning.get()) {
                        signalFailure("WebSocket connection failed: " + error.getMessage());
                    }
                }

                @Override
                public void onClosed(WebSocket socket, int code, String reason) {
                    if (opened.getCount() > 0) {
                        handshakeFailure.set(new IOException(
                            reason.isEmpty()
                                ? "OBS closed the WebSocket during connection"
                                : reason
                        ));
                        opened.countDown();
                    } else if (isRunning.get()) {
                        signalFailure(
                            reason.isEmpty()
                                ? "OBS closed the WebSocket connection"
                                : "OBS closed the WebSocket connection: " + reason
                        );
                    }
                }
            }
        );

        boolean connected;
        try {
            connected = opened.await(CONNECT_TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            connectingSocket.cancel();
            throw error;
        }
        if (!connected) {
            connectingSocket.cancel();
            throw new IOException("WebSocket handshake timed out");
        }
        IOException error = handshakeFailure.get();
        if (error != null) {
            connectingSocket.cancel();
            throw error;
        }
        if (webSocket == null) {
            connectingSocket.cancel();
            throw new IOException("WebSocket handshake completed without an active socket");
        }
    }

    private void networkLoop() {
        WebSocket currentWebSocket = webSocket;
        if (currentWebSocket == null) {
            signalFailure("Audio WebSocket is unavailable");
            return;
        }
        while (isRunning.get()) {
            try {
                AudioPacket packet = audioQueue.poll(100, TimeUnit.MILLISECONDS);
                if (packet == null) {
                    if (hasTimedOutAck()) break;
                    continue;
                }
                if (pendingAcks.size() >= MAX_PENDING_ACKS) {
                    signalFailure("OBS acknowledgements are not keeping up");
                    break;
                }

                pendingAcks.put(packet.sequence, SystemClock.elapsedRealtimeNanos());
                if (!currentWebSocket.send(ByteString.of(packet.bytes))) {
                    pendingAcks.remove(packet.sequence);
                    signalFailure("WebSocket rejected an audio message");
                    break;
                }
                framesSent.addAndGet(packet.sampleFrames);
            } catch (InterruptedException e) {
                if (isRunning.get()) Thread.currentThread().interrupt();
                break;
            } catch (Exception e) {
                if (isRunning.get()) {
                    signalFailure("WebSocket send failed: " + e.getMessage());
                }
                break;
            }
        }
        Log.i(TAG, "Network worker stopped; dropped packets=" + droppedAudioPackets.get());
    }

    private void handleAcknowledgement(ByteString message) {
        if (message.size() != SEQUENCE_SIZE) {
            signalFailure("OBS sent an invalid audio acknowledgement");
            return;
        }
        int sequence = ByteBuffer.wrap(message.toByteArray())
            .order(ByteOrder.LITTLE_ENDIAN)
            .getInt();
        Long sentAt = pendingAcks.remove(sequence);
        if (sentAt != null) {
            double rttMs =
                (SystemClock.elapsedRealtimeNanos() - sentAt) / 1_000_000.0;
            sendRtt(sequence, rttMs);
        }
    }

    private boolean hasTimedOutAck() {
        long now = SystemClock.elapsedRealtimeNanos();
        for (Map.Entry<Integer, Long> entry : pendingAcks.entrySet()) {
            if (now - entry.getValue() > ACK_TIMEOUT_MS * 1_000_000L) {
                signalFailure("Timed out waiting for an OBS acknowledgement");
                return true;
            }
        }
        return false;
    }

    private void signalFailure(String message) {
        if (!isRunning.compareAndSet(true, false)) return;
        Log.e(TAG, message);
        closeWebSocket();
        AudioRecord recorder = audioRecord;
        if (recorder != null) {
            try {
                recorder.stop();
            } catch (IllegalStateException ignored) {
                Log.w(TAG, "AudioRecord was already stopped");
            }
        }
        if (failureReported.compareAndSet(false, true)) sendError(message);
    }

    @ReactMethod
    public void stopCapture(Promise promise) {
        if (!stopAndReleaseResources()) {
            promise.reject("E_STOP_TIMEOUT", "Audio workers did not stop in time");
            return;
        }
        Log.i(TAG, "Audio capture stopped");
        promise.resolve("stopped");
    }

    @ReactMethod
    public void resetSessionMetrics(Promise promise) {
        if (isRunning.get()) {
            promise.reject("E_AUDIO_BUSY", "Cannot reset metrics while streaming");
            return;
        }
        framesSent.set(0);
        droppedAudioPackets.set(0);
        nextSequence.set(0);
        promise.resolve(null);
    }

    private synchronized boolean stopAndReleaseResources() {
        isRunning.set(false);
        closeWebSocket();

        AudioRecord recorder = audioRecord;
        if (recorder != null) {
            try {
                if (recorder.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                    recorder.stop();
                }
            } catch (IllegalStateException e) {
                Log.w(TAG, "AudioRecord stop failed", e);
            }
        }

        boolean captureStopped = joinWorker(captureThread);
        boolean networkStopped = joinWorker(networkThread);
        if (!captureStopped || !networkStopped) {
            return false;
        }
        captureThread = null;
        networkThread = null;

        if (recorder != null) {
            recorder.release();
            audioRecord = null;
        }
        audioQueue.clear();
        pendingAcks.clear();
        webSocket = null;
        return true;
    }

    private boolean joinWorker(Thread worker) {
        if (worker == null || worker == Thread.currentThread()) return true;
        worker.interrupt();
        try {
            worker.join(THREAD_STOP_TIMEOUT_MS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return false;
        }
        if (worker.isAlive()) {
            Log.e(TAG, "Worker failed to stop: " + worker.getName());
            return false;
        }
        return true;
    }

    private void closeWebSocket() {
        WebSocket current = webSocket;
        webSocket = null;
        if (current != null) {
            if (!current.close(1000, "Audio capture stopped")) current.cancel();
        }
    }

    @ReactMethod
    public void testConnection(String host, int port, Promise promise) {
        if (host == null || host.trim().isEmpty() || port < 1 || port > 65535) {
            promise.reject("E_OBS_CONNECTION_TEST", "OBS host or port is invalid");
            return;
        }
        Thread testThread = new Thread(() -> {
            CountDownLatch acknowledged = new CountDownLatch(1);
            AtomicReference<Exception> failure = new AtomicReference<>();
            AtomicLong sentAt = new AtomicLong(0);
            String requestHost = host.trim().contains(":") &&
                !(host.trim().startsWith("[") && host.trim().endsWith("]"))
                ? "[" + host.trim() + "]"
                : host.trim();
            Request request = new Request.Builder()
                .url("ws://" + requestHost + ":" + port + WEBSOCKET_PATH +
                    "?source=" + sourceId)
                .addHeader("Sec-WebSocket-Protocol", WEBSOCKET_SUBPROTOCOL)
                .build();
            WebSocket testSocket = WEB_SOCKET_CLIENT.newWebSocket(
                request,
                new WebSocketListener() {
                    @Override
                    public void onOpen(WebSocket socket, Response response) {
                        if (!WEBSOCKET_SUBPROTOCOL.equals(
                                response.header("Sec-WebSocket-Protocol"))) {
                            failure.set(new IOException(
                                "OBS did not select the required audio WebSocket subprotocol"
                            ));
                            acknowledged.countDown();
                            socket.close(1002, "Unsupported audio subprotocol");
                            return;
                        }
                        sentAt.set(SystemClock.elapsedRealtimeNanos());
                        byte[] silence = new byte[] {0, 0};
                        if (!socket.send(ByteString.of(buildAudioMessage(1, silence)))) {
                            failure.set(new IOException("WebSocket rejected the test message"));
                            acknowledged.countDown();
                        }
                    }

                    @Override
                    public void onMessage(WebSocket socket, ByteString message) {
                        if (message.size() != SEQUENCE_SIZE ||
                            ByteBuffer.wrap(message.toByteArray())
                                .order(ByteOrder.LITTLE_ENDIAN)
                                .getInt() != 1) {
                            failure.set(new IOException("OBS returned an invalid test acknowledgement"));
                        }
                        acknowledged.countDown();
                    }

                    @Override
                    public void onMessage(WebSocket socket, String text) {
                        failure.set(new IOException(
                            "OBS sent a text message instead of a binary acknowledgement"
                        ));
                        acknowledged.countDown();
                    }

                    @Override
                    public void onFailure(
                        WebSocket socket,
                        Throwable error,
                        Response response
                    ) {
                        failure.set(new IOException(
                            "WebSocket connection test failed: " + error.getMessage(),
                            error
                        ));
                        acknowledged.countDown();
                    }

                    @Override
                    public void onClosed(WebSocket socket, int code, String reason) {
                        if (acknowledged.getCount() > 0) {
                            failure.set(new IOException(
                                reason.isEmpty()
                                    ? "OBS closed the test WebSocket"
                                    : reason
                            ));
                            acknowledged.countDown();
                        }
                    }
                }
            );
            try {
                if (!acknowledged.await(
                        CONNECT_TIMEOUT_MS + ACK_TIMEOUT_MS,
                        TimeUnit.MILLISECONDS)) {
                    throw new IOException("Timed out waiting for an OBS audio acknowledgement");
                }
                Exception error = failure.get();
                if (error != null) throw error;
                double rttMs = (SystemClock.elapsedRealtimeNanos() - sentAt.get()) /
                    1_000_000.0;
                promise.resolve(rttMs);
            } catch (Exception e) {
                Log.w(TAG, "OBS WebSocket connection test failed", e);
                promise.reject("E_OBS_CONNECTION_TEST", e.getMessage(), e);
            } finally {
                testSocket.close(1000, "Connection test complete");
            }
        }, "OBS-WebSocket-Connection-Test");
        testThread.start();
    }

    private static byte[] buildAudioMessage(int sequence, byte[] pcm) {
        ByteBuffer frame = ByteBuffer.allocate(SEQUENCE_SIZE + pcm.length)
            .order(ByteOrder.LITTLE_ENDIAN);
        frame.putInt(sequence);
        frame.put(pcm);
        return frame.array();
    }

    private void sendAudioLevel(double level) {
        WritableMap params = Arguments.createMap();
        params.putDouble("level", level);
        reactContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
            .emit("onAudioLevel", params);
    }

    private void sendRtt(int sequence, double rttMs) {
        WritableMap params = Arguments.createMap();
        params.putInt("sequence", sequence);
        params.putDouble("rttMs", rttMs);
        reactContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
            .emit("onRtt", params);
    }

    private void sendAudioStats() {
        WritableMap params = Arguments.createMap();
        params.putDouble("droppedPackets", droppedAudioPackets.get());
        params.putInt("queuedPackets", audioQueue.size());
        params.putInt("pendingAcks", pendingAcks.size());
        reactContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
            .emit("onAudioStats", params);
    }

    private void sendError(String message) {
        WritableMap params = Arguments.createMap();
        params.putString("message", message);
        reactContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
            .emit("onAudioError", params);
    }

    @ReactMethod(isBlockingSynchronousMethod = true)
    public boolean isCapturing() {
        return isRunning.get();
    }

    @ReactMethod
    public long getFramesSent() {
        return framesSent.get();
    }

    @ReactMethod
    public void addListener(String eventName) {
    }

    @ReactMethod
    public void removeListeners(double count) {
    }
}
