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

import java.io.DataInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Arrays;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

public class UltraLowLatencyAudioModule extends ReactContextBaseJavaModule {

    private static final String TAG = "UltraLowLatencyAudio";
    private static final int SAMPLE_RATE = 48000;
    private static final int CHANNEL_CONFIG = AudioFormat.CHANNEL_IN_MONO;
    private static final int AUDIO_FORMAT = AudioFormat.ENCODING_PCM_16BIT;
    private static final int CHUNK_MS = 5;

    private static final byte[] MAGIC = new byte[] {0x4f, 0x50, 0x54, 0x4d};
    private static final int PROTOCOL_VERSION = 1;
    private static final int HEADER_SIZE = 24;
    private static final int AUDIO_FRAME = 1;
    private static final int PING_FRAME = 2;
    private static final int ACK_FRAME = 3;
    private static final int PONG_FRAME = 4;
    private static final int MAX_PAYLOAD_SIZE = 8192;
    private static final int MAX_PENDING_ACKS = 256;
    private static final int MAX_QUEUED_AUDIO_FRAMES = 4;
    private static final int CONNECT_TIMEOUT_MS = 2000;
    private static final int ACK_TIMEOUT_MS = 2000;
    private static final int SOCKET_READ_TIMEOUT_MS = 500;
    private static final int THREAD_STOP_TIMEOUT_MS = 5000;

    private final ReactApplicationContext reactContext;
    private final AtomicBoolean isRunning = new AtomicBoolean(false);
    private final AtomicBoolean failureReported = new AtomicBoolean(false);
    private final AtomicBoolean isMuted = new AtomicBoolean(false);
    private final AtomicInteger nextSequence = new AtomicInteger(0);
    private final AtomicLong framesSent = new AtomicLong(0);
    private final AtomicLong droppedAudioFrames = new AtomicLong(0);
    private final BlockingQueue<AudioPacket> audioQueue =
        new ArrayBlockingQueue<>(MAX_QUEUED_AUDIO_FRAMES);
    private final Map<Integer, Long> pendingAcks = new ConcurrentHashMap<>();

    private Thread captureThread;
    private Thread networkThread;
    private Thread ackReaderThread;
    private volatile AudioRecord audioRecord;
    private volatile Socket socket;
    private volatile OutputStream outputStream;
    private volatile int selectedAudioSource = MediaRecorder.AudioSource.MIC;
    private volatile String serverHost = "";
    private volatile int serverPort = 8765;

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
    public void setServer(String host, int port) {
        serverHost = host == null ? "" : host.trim();
        serverPort = port;
        Log.i(TAG, "Server set to " + serverHost + ":" + serverPort);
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

            Socket newSocket = new Socket();
            socket = newSocket;
            newSocket.setTcpNoDelay(true);
            newSocket.setSoTimeout(SOCKET_READ_TIMEOUT_MS);
            newSocket.connect(
                new InetSocketAddress(serverHost, serverPort),
                CONNECT_TIMEOUT_MS
            );
            outputStream = newSocket.getOutputStream();

            audioQueue.clear();
            pendingAcks.clear();
            nextSequence.set(0);
            framesSent.set(0);
            droppedAudioFrames.set(0);
            failureReported.set(false);

            recorder.startRecording();
            if (recorder.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
                throw new IOException("AudioRecord did not enter recording state");
            }
            isRunning.set(true);

            networkThread = new Thread(this::networkLoop, "UltraLowLatency-Network");
            ackReaderThread = new Thread(this::ackReaderLoop, "UltraLowLatency-ACK");
            captureThread = new Thread(
                () -> captureLoop(recorder, new byte[chunkBytes]),
                "UltraLowLatency-Capture"
            );
            networkThread.start();
            ackReaderThread.start();
            captureThread.start();
            Log.i(TAG, "Protocol v1 audio streaming started");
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
            byte[] frame = buildAudioFrame(sequence, pcm);
            AudioPacket packet = new AudioPacket(sequence, read / 2, frame);
            if (!audioQueue.offer(packet)) {
                audioQueue.poll();
                droppedAudioFrames.incrementAndGet();
                if (!audioQueue.offer(packet)) {
                    signalFailure("Could not queue captured audio");
                    break;
                }
            }
        }
        Log.i(TAG, "Capture worker stopped");
    }

    private void networkLoop() {
        OutputStream stream = outputStream;
        if (stream == null) {
            signalFailure("Audio socket output stream is unavailable");
            return;
        }
        while (isRunning.get()) {
            try {
                AudioPacket packet = audioQueue.poll(100, TimeUnit.MILLISECONDS);
                if (packet == null) continue;
                if (pendingAcks.size() >= MAX_PENDING_ACKS) {
                    signalFailure("OBS acknowledgements are not keeping up");
                    break;
                }

                pendingAcks.put(packet.sequence, SystemClock.elapsedRealtimeNanos());
                stream.write(packet.bytes);
                stream.flush();
                framesSent.addAndGet(packet.sampleFrames);
            } catch (InterruptedException e) {
                if (isRunning.get()) Thread.currentThread().interrupt();
                break;
            } catch (Exception e) {
                if (isRunning.get()) signalFailure("Socket write failed: " + e.getMessage());
                break;
            }
        }
        Log.i(TAG, "Network worker stopped; dropped frames=" + droppedAudioFrames.get());
    }

    private void ackReaderLoop() {
        Socket currentSocket = socket;
        if (currentSocket == null) {
            signalFailure("Audio socket is unavailable for acknowledgements");
            return;
        }
        byte[] buffer = new byte[64 * 1024];
        byte[] readBuffer = new byte[4096];
        int buffered = 0;
        try {
            InputStream input = currentSocket.getInputStream();
            while (isRunning.get()) {
                try {
                    int count = input.read(readBuffer);
                    if (count < 0) throw new IOException("OBS closed the connection");
                    if (count == 0) continue;
                    if (count > buffer.length - buffered) {
                        throw new IOException("OBS response buffer exceeded its limit");
                    }
                    System.arraycopy(readBuffer, 0, buffer, buffered, count);
                    buffered += count;

                    while (buffered >= HEADER_SIZE) {
                        validateControlResponse(buffer, buffered);
                        ByteBuffer header = ByteBuffer.wrap(buffer, 0, HEADER_SIZE)
                            .order(ByteOrder.LITTLE_ENDIAN);
                        int frameType = header.get(5) & 0xff;
                        int sequence = header.getInt(8);
                        Long sentAt = pendingAcks.remove(sequence);
                        if (sentAt != null) {
                            double rttMs =
                                (SystemClock.elapsedRealtimeNanos() - sentAt) / 1_000_000.0;
                            sendRtt(sequence, frameType, rttMs);
                        }
                        buffered -= HEADER_SIZE;
                        System.arraycopy(buffer, HEADER_SIZE, buffer, 0, buffered);
                    }
                } catch (SocketTimeoutException timeout) {
                    if (hasTimedOutAck()) break;
                }
            }
        } catch (Exception e) {
            if (isRunning.get()) signalFailure("OBS response read failed: " + e.getMessage());
        }
        Log.i(TAG, "ACK reader stopped");
    }

    private void validateControlResponse(byte[] bytes, int available) throws IOException {
        if (bytes[0] != MAGIC[0] || bytes[1] != MAGIC[1] ||
            bytes[2] != MAGIC[2] || bytes[3] != MAGIC[3]) {
            throw new IOException("OBS response has invalid frame magic");
        }
        ByteBuffer header = ByteBuffer.wrap(bytes, 0, HEADER_SIZE)
            .order(ByteOrder.LITTLE_ENDIAN);
        if ((header.get(4) & 0xff) != PROTOCOL_VERSION) {
            throw new IOException("OBS response uses an unsupported protocol version");
        }
        int frameType = header.get(5) & 0xff;
        if (frameType != ACK_FRAME && frameType != PONG_FRAME) {
            throw new IOException("OBS sent an unexpected frame type: " + frameType);
        }
        if ((header.getShort(6) & 0xffff) != HEADER_SIZE) {
            throw new IOException("OBS response has an invalid header size");
        }
        if (header.getInt(12) != 0 || header.getInt(16) != 0 ||
            header.getShort(20) != 0 || header.getShort(22) != 0) {
            throw new IOException("OBS control response contains payload or audio fields");
        }
        if (available < HEADER_SIZE) {
            throw new IOException("OBS response header is incomplete");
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
        closeSocket();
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
        framesSent.set(0);
        Log.i(TAG, "Audio capture stopped");
        promise.resolve("stopped");
    }

    private synchronized boolean stopAndReleaseResources() {
        isRunning.set(false);
        closeSocket();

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
        boolean ackReaderStopped = joinWorker(ackReaderThread);
        if (!captureStopped || !networkStopped || !ackReaderStopped) {
            return false;
        }
        captureThread = null;
        networkThread = null;
        ackReaderThread = null;

        if (recorder != null) {
            recorder.release();
            audioRecord = null;
        }
        OutputStream stream = outputStream;
        outputStream = null;
        if (stream != null) {
            try {
                stream.close();
            } catch (IOException e) {
                Log.w(TAG, "Closing audio output stream failed", e);
            }
        }
        audioQueue.clear();
        pendingAcks.clear();
        socket = null;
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

    private void closeSocket() {
        Socket current = socket;
        socket = null;
        if (current != null) {
            try {
                current.close();
            } catch (IOException e) {
                Log.w(TAG, "Closing audio socket failed", e);
            }
        }
    }

    @ReactMethod
    public void testConnection(String host, int port, Promise promise) {
        if (host == null || host.trim().isEmpty() || port < 1 || port > 65535) {
            promise.reject("E_OBS_CONNECTION_TEST", "OBS host or port is invalid");
            return;
        }
        Thread testThread = new Thread(() -> {
            try (Socket testSocket = new Socket()) {
                testSocket.setTcpNoDelay(true);
                testSocket.setSoTimeout(CONNECT_TIMEOUT_MS);
                testSocket.connect(
                    new InetSocketAddress(host.trim(), port),
                    CONNECT_TIMEOUT_MS
                );
                DataInputStream input = new DataInputStream(testSocket.getInputStream());
                OutputStream output = testSocket.getOutputStream();
                int sequence = 1;
                long sentAt = SystemClock.elapsedRealtimeNanos();
                output.write(buildControlFrame(PING_FRAME, sequence));
                output.flush();

                byte[] response = new byte[HEADER_SIZE];
                input.readFully(response);
                validateControlResponse(response, response.length);
                ByteBuffer header = ByteBuffer.wrap(response).order(ByteOrder.LITTLE_ENDIAN);
                if ((header.get(5) & 0xff) != PONG_FRAME ||
                    header.getInt(8) != sequence) {
                    throw new IOException("OBS returned a mismatched ping response");
                }
                double rttMs =
                    (SystemClock.elapsedRealtimeNanos() - sentAt) / 1_000_000.0;
                promise.resolve(rttMs);
            } catch (Exception e) {
                Log.w(TAG, "OBS connection test failed", e);
                promise.reject("E_OBS_CONNECTION_TEST", e.getMessage(), e);
            }
        }, "OBS-Connection-Test");
        testThread.start();
    }

    private byte[] buildAudioFrame(int sequence, byte[] pcm) {
        ByteBuffer frame = ByteBuffer.allocate(HEADER_SIZE + pcm.length)
            .order(ByteOrder.LITTLE_ENDIAN);
        writeHeader(frame, AUDIO_FRAME, sequence, pcm.length, true);
        frame.put(pcm);
        return frame.array();
    }

    private static byte[] buildControlFrame(int type, int sequence) {
        ByteBuffer frame = ByteBuffer.allocate(HEADER_SIZE).order(ByteOrder.LITTLE_ENDIAN);
        writeHeader(frame, type, sequence, 0, false);
        return frame.array();
    }

    private static void writeHeader(
        ByteBuffer buffer,
        int type,
        int sequence,
        int payloadLength,
        boolean audio
    ) {
        buffer.put(MAGIC);
        buffer.put((byte) PROTOCOL_VERSION);
        buffer.put((byte) type);
        buffer.putShort((short) HEADER_SIZE);
        buffer.putInt(sequence);
        buffer.putInt(payloadLength);
        if (audio) {
            buffer.putInt(SAMPLE_RATE);
            buffer.putShort((short) 1);
            buffer.putShort((short) 16);
        } else {
            buffer.putInt(0);
            buffer.putShort((short) 0);
            buffer.putShort((short) 0);
        }
    }

    private void sendRtt(int sequence, int frameType, double rttMs) {
        WritableMap params = Arguments.createMap();
        params.putInt("sequence", sequence);
        params.putInt("frameType", frameType);
        params.putDouble("rttMs", rttMs);
        reactContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
            .emit("onRtt", params);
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
