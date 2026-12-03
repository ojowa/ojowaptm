package com.ojowacam.ojowaPTM;

import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.util.Log;

import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.WritableMap;
import com.facebook.react.modules.core.DeviceEventManagerModule;

import java.util.concurrent.atomic.AtomicBoolean;

public class AudioMicModule extends ReactContextBaseJavaModule {

    private static final String TAG = "AudioMicModule";
    private static final int SAMPLE_RATE = 48000;
    private static final int CHANNEL_CONFIG = AudioFormat.CHANNEL_IN_MONO;
    private static final int AUDIO_FORMAT = AudioFormat.ENCODING_PCM_16BIT;
    private static final int BUFFER_SIZE_MS = 20;

    private final ReactApplicationContext reactContext;
    private final AtomicBoolean isRunning = new AtomicBoolean(false);
    private final Object lifecycleLock = new Object();
    private Thread captureThread;
    private AudioRecord activeRecorder;
    private int selectedAudioSource = MediaRecorder.AudioSource.MIC;

    public AudioMicModule(ReactApplicationContext reactContext) {
        super(reactContext);
        this.reactContext = reactContext;
    }

    @Override
    public String getName() {
        return "AudioMicModule";
    }

    @ReactMethod
    public void setAudioSource(String source, Promise promise) {
        Integer audioSource = audioSourceForName(source);
        if (audioSource == null) {
            promise.reject("E_AUDIO_SOURCE", "Unsupported audio source: " + source);
            return;
        }

        synchronized (lifecycleLock) {
            if (isRunning.get() || (captureThread != null && captureThread.isAlive())) {
                promise.reject("E_AUDIO_SOURCE_ACTIVE", "Stop audio capture before changing its source");
                return;
            }
            selectedAudioSource = audioSource;
        }
        Log.i(TAG, "Audio source set to: " + source + " (android source=" + audioSource + ")");
        promise.resolve(null);
    }

    @ReactMethod
    public void startCapture(Promise promise) {
        synchronized (lifecycleLock) {
            if (isRunning.get()) {
                promise.resolve(null);
                return;
            }
            if (captureThread != null && captureThread.isAlive()) {
                promise.reject("E_AUDIO_BUSY", "Previous audio capture worker has not stopped");
                return;
            }

            AudioRecord recorder = null;
            try {
                int minBufferSize = AudioRecord.getMinBufferSize(
                    SAMPLE_RATE,
                    CHANNEL_CONFIG,
                    AUDIO_FORMAT
                );
                if (minBufferSize <= 0) {
                    throw new IllegalStateException("AudioRecord returned invalid buffer size " + minBufferSize);
                }
                int framesPerBuffer = (SAMPLE_RATE * BUFFER_SIZE_MS) / 1000;
                int desiredSize = Math.max(framesPerBuffer * 2, minBufferSize);
                desiredSize = ((desiredSize + 1) / 2) * 2;

                recorder = new AudioRecord(
                    selectedAudioSource,
                    SAMPLE_RATE,
                    CHANNEL_CONFIG,
                    AUDIO_FORMAT,
                    desiredSize
                );
                if (recorder.getState() != AudioRecord.STATE_INITIALIZED) {
                    throw new IllegalStateException("AudioRecord failed to initialize");
                }

                recorder.startRecording();
                if (recorder.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
                    throw new IllegalStateException("AudioRecord did not enter recording state");
                }

                byte[] audioBuffer = new byte[desiredSize];
                AudioRecord workerRecorder = recorder;
                isRunning.set(true);
                captureThread = new Thread(
                    () -> captureLoop(workerRecorder, audioBuffer),
                    "AudioMicCaptureThread"
                );
                activeRecorder = recorder;
                captureThread.setPriority(Thread.MAX_PRIORITY);
                captureThread.start();
                Log.i(TAG, "Audio capture started, bufferSize=" + desiredSize);
                promise.resolve(null);
            } catch (Exception e) {
                isRunning.set(false);
                if (recorder != null) {
                    try {
                        if (recorder.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                            recorder.stop();
                        }
                    } catch (Exception stopError) {
                        Log.w(TAG, "Stopping failed AudioRecord initialization", stopError);
                    }
                    try {
                        recorder.release();
                    } catch (Exception releaseError) {
                        Log.w(TAG, "Releasing failed AudioRecord initialization", releaseError);
                    }
                }
                activeRecorder = null;
                captureThread = null;
                Log.e(TAG, "Failed to start audio capture", e);
                sendEvent("onAudioError", e.getMessage() == null ? e.toString() : e.getMessage());
                promise.reject("E_AUDIO_START", "Failed to start audio capture", e);
            }
        }
    }

    private void captureLoop(AudioRecord recorder, byte[] audioBuffer) {
        try {
            while (isRunning.get()) {
                int read = recorder.read(audioBuffer, 0, audioBuffer.length);
                if (read > 0 && isRunning.get()) {
                    sendPcmEvent(audioBuffer, read);
                } else if (read < 0 && isRunning.get()) {
                    sendEvent("onAudioError", "AudioRecord read failed: " + read);
                    break;
                }
            }
        } catch (Exception e) {
            if (isRunning.get()) {
                Log.e(TAG, "Audio capture worker failed", e);
                sendEvent("onAudioError", e.getMessage() == null ? e.toString() : e.getMessage());
            }
        } finally {
            isRunning.set(false);
            try {
                if (recorder.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                    recorder.stop();
                }
            } catch (Exception e) {
                Log.w(TAG, "Stopping AudioRecord worker", e);
            }
            try {
                recorder.release();
            } catch (Exception e) {
                Log.w(TAG, "Releasing AudioRecord worker", e);
            }
            synchronized (lifecycleLock) {
                if (activeRecorder == recorder) activeRecorder = null;
                if (captureThread == Thread.currentThread()) captureThread = null;
            }
        }
    }

    @ReactMethod
    public void stopCapture(Promise promise) {
        Thread worker;
        AudioRecord recorder;
        synchronized (lifecycleLock) {
            isRunning.set(false);
            worker = captureThread;
            recorder = activeRecorder;
        }

        if (recorder != null) {
            try {
                if (recorder.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                    recorder.stop();
                }
            } catch (Exception e) {
                Log.w(TAG, "Stopping AudioRecord to unblock capture worker", e);
            }
        }
        if (worker != null && worker != Thread.currentThread()) {
            worker.interrupt();
            try {
                worker.join(3000);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                promise.reject("E_AUDIO_STOP_INTERRUPTED", "Interrupted while stopping audio capture", e);
                return;
            }
            if (worker.isAlive()) {
                promise.reject("E_AUDIO_STOP_TIMEOUT", "Audio capture worker did not stop in time");
                return;
            }
        }
        synchronized (lifecycleLock) {
            if (captureThread == worker) captureThread = null;
            if (activeRecorder == recorder) activeRecorder = null;
        }
        promise.resolve(null);
    }

    @ReactMethod(isBlockingSynchronousMethod = true)
    public boolean isCapturing() {
        return isRunning.get();
    }

    private Integer audioSourceForName(String source) {
        if (source == null) return null;
        switch (source) {
            case "jack":
            case "voice_communication":
                return MediaRecorder.AudioSource.VOICE_COMMUNICATION;
            case "default":
                return MediaRecorder.AudioSource.DEFAULT;
            case "voice_recognition":
                return MediaRecorder.AudioSource.VOICE_RECOGNITION;
            case "camcorder":
                return MediaRecorder.AudioSource.CAMCORDER;
            case "mic":
                return MediaRecorder.AudioSource.MIC;
            default:
                return null;
        }
    }

    private void sendPcmEvent(byte[] pcmBytes, int length) {
        byte[] trimmed = new byte[length];
        System.arraycopy(pcmBytes, 0, trimmed, 0, length);

        String base64 = android.util.Base64.encodeToString(trimmed, android.util.Base64.NO_WRAP);

        WritableMap params = Arguments.createMap();
        params.putString("pcm", base64);
        params.putInt("length", length);
        params.putInt("sampleRate", SAMPLE_RATE);
        params.putInt("channels", 1);
        params.putString("format", "s16le");

        reactContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
            .emit("onAudioData", params);
    }

    private void sendEvent(String eventName, String message) {
        WritableMap params = Arguments.createMap();
        params.putString("message", message);
        reactContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
            .emit(eventName, params);
    }

    @ReactMethod
    public void addListener(String eventName) {
    }

    @ReactMethod
    public void removeListeners(double count) {
    }
}
