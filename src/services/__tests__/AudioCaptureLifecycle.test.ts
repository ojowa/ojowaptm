jest.mock('react-native', () => {
  const audioMicModule = {
    addListener: jest.fn(),
    removeListeners: jest.fn(),
    setAudioSource: jest.fn().mockResolvedValue(undefined),
    startCapture: jest.fn().mockResolvedValue(undefined),
    stopCapture: jest.fn().mockResolvedValue(undefined),
    isCapturing: jest.fn().mockReturnValue(true),
  };
  return {
    NativeModules: { AudioMicModule: audioMicModule },
    NativeEventEmitter: jest.fn().mockImplementation(() => ({
      addListener: jest.fn(() => ({ remove: jest.fn() })),
    })),
  };
});

import { AudioCaptureService } from '../AudioCaptureService';
import { DEFAULT_AUDIO_CONFIG } from '../../types';

const audioMic = jest.requireMock('react-native').NativeModules
  .AudioMicModule as {
    setAudioSource: jest.Mock;
    startCapture: jest.Mock;
    stopCapture: jest.Mock;
    isCapturing: jest.Mock;
  };

describe('AudioCaptureService lifecycle', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    audioMic.setAudioSource.mockResolvedValue(undefined);
    audioMic.startCapture.mockResolvedValue(undefined);
    audioMic.stopCapture.mockResolvedValue(undefined);
    audioMic.isCapturing.mockReturnValue(true);
  });

  afterEach(async () => {
    await AudioCaptureService.stopCapture();
  });

  it('serializes stop after an in-flight start', async () => {
    let finishStart: (() => void) | undefined;
    let startEntered: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => { startEntered = resolve; });
    audioMic.startCapture.mockImplementationOnce(
      () => {
        startEntered?.();
        return new Promise<void>((resolve) => { finishStart = resolve; });
      }
    );

    const start = AudioCaptureService.startCapture(
      DEFAULT_AUDIO_CONFIG,
      jest.fn(),
      jest.fn()
    );
    const stop = AudioCaptureService.stopCapture();

    await entered;
    expect(audioMic.stopCapture).not.toHaveBeenCalled();
    finishStart?.();
    await expect(start).resolves.toBe(true);
    await expect(stop).resolves.toBeUndefined();
    expect(audioMic.stopCapture).toHaveBeenCalledTimes(1);
  });

  it('restarts active capture with the selected source', async () => {
    await AudioCaptureService.startCapture(DEFAULT_AUDIO_CONFIG, jest.fn(), jest.fn());
    await AudioCaptureService.setAudioSource('camcorder');

    expect(audioMic.stopCapture).toHaveBeenCalledTimes(1);
    expect(audioMic.setAudioSource).toHaveBeenLastCalledWith('camcorder');
    expect(audioMic.startCapture).toHaveBeenCalledTimes(2);
    expect(AudioCaptureService.isCapturing()).toBe(true);
  });

  it('reports start failures and leaves capture stopped', async () => {
    audioMic.startCapture.mockRejectedValueOnce(new Error('AudioRecord failed'));
    const onError = jest.fn();

    await expect(
      AudioCaptureService.startCapture(DEFAULT_AUDIO_CONFIG, jest.fn(), jest.fn(), onError)
    ).resolves.toBe(false);

    expect(onError).toHaveBeenCalledWith('AudioRecord failed', 'audio');
    expect(AudioCaptureService.isCapturing()).toBe(false);
    expect(audioMic.stopCapture).toHaveBeenCalled();
  });
});
