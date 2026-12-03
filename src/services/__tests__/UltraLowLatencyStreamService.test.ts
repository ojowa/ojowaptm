jest.mock('react-native', () => {
  const listeners = new Map();
  const audioModule = {
    setAudioSource: jest.fn().mockResolvedValue(undefined),
    setServer: jest.fn(),
    setMuted: jest.fn(),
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
  __mockListeners: Map<string, (params: { level?: number }) => void>;
  __mockAudioModule: { isCapturing: jest.Mock };
};

describe('UltraLowLatencyStreamService audio levels', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    reactNativeMock.__mockListeners.clear();
    reactNativeMock.__mockAudioModule.isCapturing.mockReturnValue(true);
  });

  afterEach(async () => {
    await UltraLowLatencyStreamService.disconnect();
  });

  it('forwards native microphone levels to the stream state callback', async () => {
    const onStateChange = jest.fn();
    await UltraLowLatencyStreamService.connect(
      { host: '127.0.0.1', port: 4455 },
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
});
