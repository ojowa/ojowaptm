jest.mock('react-native', () => {
  const listeners = new Map();
  const audioModule = {
    setAudioSource: jest.fn().mockResolvedValue(undefined),
    setServer: jest.fn(),
    setMuted: jest.fn(),
    resetSessionMetrics: jest.fn().mockResolvedValue(undefined),
    startCapture: jest.fn().mockResolvedValue(undefined),
    stopCapture: jest.fn().mockResolvedValue(undefined),
    isCapturing: jest.fn().mockReturnValue(true),
    getFramesSent: jest.fn().mockReturnValue(0),
    testConnection: jest.fn().mockResolvedValue(10),
  };
  return {
    NativeModules: { UltraLowLatencyAudio: audioModule },
    NativeEventEmitter: jest.fn().mockImplementation(() => ({
      addListener: jest.fn((event: string, listener: (params: { level?: number }) => void) => {
        listeners.set(event, listener);
        return { remove: jest.fn(() => listeners.delete(event)) };
      }),
    })),
    __mockListeners: listeners,
    __mockAudioModule: audioModule,
  };
});

import { UltraLowLatencyStreamService } from '../UltraLowLatencyStreamService';

const reactNativeMock = jest.requireMock('react-native') as {
  __mockListeners: Map<string, (params: any) => void>;
  __mockAudioModule: {
    isCapturing: jest.Mock;
    startCapture: jest.Mock;
    stopCapture: jest.Mock;
  };
};

describe('UltraLowLatencyStreamService audio levels', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    reactNativeMock.__mockListeners.clear();
    reactNativeMock.__mockAudioModule.isCapturing.mockReturnValue(true);
  });

  afterEach(async () => {
    await UltraLowLatencyStreamService.disconnect();
    jest.useRealTimers();
  });

  it('forwards native microphone levels to the stream state callback', async () => {
    const onStateChange = jest.fn();
    await UltraLowLatencyStreamService.connect(
      { host: '127.0.0.1', port: 4455, sourceId: 1 },
      'mic',
      onStateChange
    );

    reactNativeMock.__mockListeners.get('onAudioLevel')?.({ level: 0.4 });

    expect(onStateChange).toHaveBeenLastCalledWith({
      connected: true,
      error: null,
      errorType: null,
      nativeError: null,
      level: 0.4,
    });
  });

  it('reconnects after a native WebSocket failure and resets retries on success', async () => {
    jest.useFakeTimers();
    const onStateChange = jest.fn();
    const startCapture = reactNativeMock.__mockAudioModule.startCapture;
    startCapture.mockClear();
    startCapture.mockResolvedValue(undefined);
    await UltraLowLatencyStreamService.connect(
      { host: '127.0.0.1', port: 4455, sourceId: 1 },
      'mic',
      onStateChange
    );
    expect(startCapture).toHaveBeenCalledTimes(1);

    reactNativeMock.__mockAudioModule.isCapturing.mockReturnValue(false);
    reactNativeMock.__mockListeners.get('onAudioError')?.({
      message: 'WebSocket connection failed: connection reset',
    });
    expect(onStateChange).toHaveBeenLastCalledWith(expect.objectContaining({
      connected: false,
      reconnecting: true,
      retryAttempt: 1,
    }));

    startCapture.mockImplementationOnce(async () => {
      reactNativeMock.__mockAudioModule.isCapturing.mockReturnValue(true);
    });
    await jest.advanceTimersByTimeAsync(1000);

    expect(startCapture).toHaveBeenCalledTimes(2);
    expect(onStateChange).toHaveBeenLastCalledWith(expect.objectContaining({
      connected: true,
      reconnecting: false,
      retryAttempt: null,
    }));

    reactNativeMock.__mockAudioModule.isCapturing.mockReturnValue(false);
    reactNativeMock.__mockListeners.get('onAudioError')?.({
      message: 'WebSocket connection failed: connection reset',
    });
    expect(onStateChange).toHaveBeenLastCalledWith(expect.objectContaining({
      connected: false,
      reconnecting: true,
      retryAttempt: 1,
    }));
  });

  it('reports native phone queue and packet-drop metrics', async () => {
    const onStateChange = jest.fn();
    await UltraLowLatencyStreamService.connect(
      { host: '127.0.0.1', port: 4455, sourceId: 1 },
      'mic',
      onStateChange
    );

    reactNativeMock.__mockListeners.get('onAudioStats')?.({
      droppedPackets: 3,
      queuedPackets: 2,
      pendingAcks: 1,
    });

    expect(onStateChange).toHaveBeenLastCalledWith(expect.objectContaining({
      phoneDroppedPackets: 3,
      phoneQueuedPackets: 2,
      pendingAcknowledgements: 1,
    }));
  });

  it('stops retrying after the configured native reconnect budget', async () => {
    jest.useFakeTimers();
    const onStateChange = jest.fn();
    const startCapture = reactNativeMock.__mockAudioModule.startCapture;
    startCapture.mockRejectedValue(new Error('WebSocket connection failed'));
    reactNativeMock.__mockAudioModule.isCapturing.mockReturnValue(false);

    const connection = UltraLowLatencyStreamService.connect(
      { host: '127.0.0.1', port: 4455, sourceId: 1 },
      'mic',
      onStateChange
    );
    await jest.advanceTimersByTimeAsync(60000);

    await expect(connection).resolves.toBe(false);
    expect(startCapture).toHaveBeenCalledTimes(11);
    expect(reactNativeMock.__mockAudioModule.stopCapture).toHaveBeenCalledTimes(2);
    expect(onStateChange).toHaveBeenLastCalledWith(expect.objectContaining({
      connected: false,
      reconnecting: false,
      retryLimit: 10,
    }));
  });
});
