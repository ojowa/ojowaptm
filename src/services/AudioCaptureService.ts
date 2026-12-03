/**
 * Captures s16le mono PCM from Android AudioRecord and delivers chunks to JS.
 */

import { NativeEventEmitter, NativeModules } from 'react-native';
import type { AudioConfig, AudioSource, StreamErrorType } from '../types';
import { Logger } from '../utils/Logger';

type PcmCallback = (pcm: Int16Array) => void;
type LevelCallback = (level: number) => void;
type ErrorCallback = (message: string, type: StreamErrorType) => void;

type CaptureSession = {
  config: AudioConfig;
  onPcm: PcmCallback;
  onLevel: LevelCallback;
  onError: ErrorCallback | null;
};

type AudioMicNativeModule = {
  addListener(eventType: string): void;
  removeListeners(count: number): void;
  setAudioSource(source: AudioSource): Promise<void>;
  startCapture(): Promise<void>;
  stopCapture(): Promise<void>;
  isCapturing(): boolean;
};

const { AudioMicModule } = NativeModules as {
  AudioMicModule?: AudioMicNativeModule;
};

let isCapturing = false;
let session: CaptureSession | null = null;
let captureGeneration = 0;
let lifecycleQueue: Promise<void> = Promise.resolve();
let pcmSubscription: { remove(): void } | null = null;
let levelSubscription: { remove(): void } | null = null;
let errorSubscription: { remove(): void } | null = null;

export class AudioCaptureService {
  private static serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = lifecycleQueue.then(operation, operation);
    lifecycleQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  static startCapture(
    config: AudioConfig,
    onPcm: PcmCallback,
    onLevel: LevelCallback,
    onError?: ErrorCallback
  ): Promise<boolean> {
    return this.serialize(() =>
      this.startInternal({
        config,
        onPcm,
        onLevel,
        onError: onError ?? null,
      })
    );
  }

  static stopCapture(): Promise<void> {
    return this.serialize(() => this.stopInternal());
  }

  static setAudioSource(source: AudioSource): Promise<void> {
    return this.serialize(async () => {
      if (!AudioMicModule) throw new Error('AudioMicModule is not available');
      const current = session;
      if (!isCapturing || !current) return;

      const updatedSession = {
        ...current,
        config: { ...current.config, audioSource: source },
      };
      await this.stopInternal();
      const restarted = await this.startInternal(updatedSession);
      if (!restarted) {
        throw new Error(`Could not restart capture using audio source "${source}"`);
      }
    });
  }

  static isCapturing(): boolean {
    return isCapturing;
  }

  private static async startInternal(nextSession: CaptureSession): Promise<boolean> {
    if (!AudioMicModule) {
      nextSession.onError?.('AudioMicModule native module not available', 'config');
      return false;
    }

    if (isCapturing || session) await this.stopInternal();

    const generation = ++captureGeneration;
    session = nextSession;
    const eventEmitter = new NativeEventEmitter(AudioMicModule);

    pcmSubscription = eventEmitter.addListener('onAudioData', (event: { pcm?: string }) => {
      if (generation !== captureGeneration || !session) return;
      if (typeof event?.pcm !== 'string') {
        this.reportCaptureError(generation, 'Audio module returned invalid PCM data');
        return;
      }

      const bytes = base64ToBytes(event.pcm);
      if ((bytes.length & 1) !== 0) {
        this.reportCaptureError(generation, 'Audio module returned an incomplete PCM sample');
        return;
      }
      const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2);

      if (session.onLevel && pcm.length > 0) {
        session.onLevel(computeRmsLevel(pcm));
      }
      session.onPcm(pcm.slice());
    });

    levelSubscription = eventEmitter.addListener(
      'onAudioLevel',
      (event: { level?: number }) => {
        if (generation !== captureGeneration || !session) return;
        if (typeof event?.level === 'number') session.onLevel(event.level);
      }
    );

    errorSubscription = eventEmitter.addListener(
      'onAudioError',
      (event: { message?: string }) => {
        if (generation !== captureGeneration) return;
        this.reportCaptureError(generation, event?.message ?? 'Unknown audio error');
      }
    );

    try {
      await AudioMicModule.setAudioSource(nextSession.config.audioSource);
      await AudioMicModule.startCapture();
      if (!AudioMicModule.isCapturing()) {
        throw new Error('AudioRecord did not enter the capturing state');
      }
      isCapturing = true;
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      let cleanupMessage = '';
      try {
        await this.stopInternal();
      } catch (cleanupError) {
        cleanupMessage = cleanupError instanceof Error
          ? `; cleanup failed: ${cleanupError.message}`
          : `; cleanup failed: ${String(cleanupError)}`;
      }
      nextSession.onError?.(`${message}${cleanupMessage}`, 'audio');
      return false;
    }
  }

  private static async stopInternal(): Promise<void> {
    isCapturing = false;
    captureGeneration += 1;
    let stopError: unknown;
    if (AudioMicModule) {
      try {
        await AudioMicModule.stopCapture();
      } catch (error) {
        stopError = error;
      }
    }
    this.cleanupSubscriptions();
    session = null;
    if (stopError) throw stopError;
  }

  private static reportCaptureError(generation: number, message: string): void {
    if (generation !== captureGeneration) return;
    isCapturing = false;
    const errorType: StreamErrorType = /audio|microphone|record|permission/i.test(message)
      ? 'audio'
      : 'unknown';
    const onError = session?.onError;
    if (onError) {
      onError(message, errorType);
    } else {
      void this.stopCapture().catch((error) => {
        Logger.error('Failed to clean up after an audio capture error:', error);
      });
    }
  }

  private static cleanupSubscriptions(): void {
    pcmSubscription?.remove();
    levelSubscription?.remove();
    errorSubscription?.remove();
    pcmSubscription = null;
    levelSubscription = null;
    errorSubscription = null;
  }
}

function computeRmsLevel(pcm: Int16Array): number {
  let sum = 0;
  for (let i = 0; i < pcm.length; i += 1) {
    const sample = pcm[i] / 32768;
    sum += sample * sample;
  }
  return Math.min(1, Math.sqrt(sum / pcm.length) * 6);
}

function base64ToBytes(base64: string): Uint8Array {
  const atobFunction = Reflect.get(globalThis, 'atob') as
    | ((value: string) => string)
    | undefined;
  const binary = atobFunction ? atobFunction(base64) : base64ToBinary(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function base64ToBinary(base64: string): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
  let output = '';
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < base64.length; i += 1) {
    const char = base64.charAt(i);
    if (char === '=') break;
    const index = chars.indexOf(char);
    if (index === -1) continue;
    buffer = (buffer << 6) | index;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      output += String.fromCharCode((buffer >> bits) & 0xff);
    }
  }
  return output;
}
