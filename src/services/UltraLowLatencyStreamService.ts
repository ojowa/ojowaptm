/**
 * UltraLowLatencyStreamService.ts
 * 
 * Native-only ultra-low latency audio streaming.
 * Bypasses JS bridge entirely for audio data path.
 * 
 * Architecture:
 *   Mic → AudioRecord (5ms) → Native WebSocket → OBS Plugin
 *   No JS bridge, no Base64, no event loop scheduling
 *   Round-trip time is measured from the matching OBS acknowledgement.
 */

import {
  NativeModules,
  NativeEventEmitter,
  EmitterSubscription,
} from 'react-native';
import type { AudioSource, ObsConnection } from '../types';
import { Logger } from '../utils/Logger';

const { UltraLowLatencyAudio } = NativeModules as {
  UltraLowLatencyAudio?: {
    setAudioSource(source: AudioSource): Promise<void>;
    setServer(host: string, port: number): void;
    setMuted(muted: boolean): void;
    startCapture(): Promise<void>;
    stopCapture(): Promise<void>;
    isCapturing(): boolean;
    getFramesSent(): number;
  }
};

export type StreamErrorType = 'network' | 'audio' | 'config' | 'unknown';

type StateChange = (state: {
  connected: boolean;
  error: string | null;
  errorType: StreamErrorType | null;
  nativeError: string | null;
  lastRttMs?: number | null;
  level?: number;
}) => void;

type CaptureError = {
  message: string;
  type: StreamErrorType;
  timestamp: number;
};

export class UltraLowLatencyStreamService {
  private static onStateChange: StateChange | null = null;
  private static isStreaming = false;
  private static errorEmitter: NativeEventEmitter | null = null;
  private static errorSubscription: EmitterSubscription | null = null;
  private static rttSubscription: EmitterSubscription | null = null;
  private static levelSubscription: EmitterSubscription | null = null;
  private static lastCaptureError: CaptureError | null = null;
  private static operationGeneration = 0;

  private static isCurrentOperation(generation: number): boolean {
    return generation === this.operationGeneration;
  }

  /**
   * Classifies a native error message so the UI can show a targeted hint
   * (e.g. "start OBS" vs "grant microphone permission").
   */
  private static classifyError(message: string): CaptureError {
    const msg = (message || '').toLowerCase();
    let type: StreamErrorType = 'unknown';

    // Network / connection errors -> OBS not reachable
    if (
      msg.includes('connectexception') ||
      msg.includes('connection refused') ||
      msg.includes('connection timed out') ||
      msg.includes('sockettimeout') ||
      msg.includes('unknownhost') ||
      msg.includes('noroutetohost') ||
      msg.includes('unreachable') ||
      msg.includes('no route')
    ) {
      type = 'network';
    } else if (
      msg.includes('audiosource') ||
      msg.includes('audiorcord') ||
      msg.includes('audio record') ||
      msg.includes('audiorecord') ||
      msg.includes('audio source') ||
      msg.includes('permission') ||
      msg.includes('microphone') ||
      msg.includes('record_audio') ||
      msg.includes('state_initialized') ||
      msg.includes('failed to initialize')
    ) {
      type = 'audio';
    } else if (
      msg.includes('server host not set') ||
      msg.includes('host not set')
    ) {
      type = 'config';
    }

    return {
      message,
      type,
      timestamp: Date.now(),
    };
  }

  private static startErrorListening(): void {
    if (!UltraLowLatencyAudio || this.errorSubscription) return;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    this.errorEmitter = new NativeEventEmitter(UltraLowLatencyAudio as any);
    this.errorSubscription = this.errorEmitter.addListener(
      'onAudioError',
      (params: { message?: string }) => {
        this.lastCaptureError = this.classifyError(params?.message ?? '');
        Logger.error('UltraLowLatency native error:', this.lastCaptureError);
        this.isStreaming = false;
        this.onStateChange?.({
          connected: false,
          error: this.lastCaptureError.message,
          errorType: this.lastCaptureError.type,
          nativeError: this.lastCaptureError.message,
        });
      }
    );
    this.rttSubscription = this.errorEmitter.addListener(
      'onRtt',
      (params: { rttMs?: number }) => {
        if (typeof params?.rttMs !== 'number' || !Number.isFinite(params.rttMs)) return;
        if (!this.isStreaming || !UltraLowLatencyAudio?.isCapturing()) return;
        this.onStateChange?.({
          connected: true,
          error: null,
          errorType: null,
          nativeError: null,
          lastRttMs: params.rttMs,
        });
      }
    );
    this.levelSubscription = this.errorEmitter.addListener(
      'onAudioLevel',
      (params: { level?: number }) => {
        if (typeof params?.level !== 'number' || !Number.isFinite(params.level)) return;
        if (!this.isStreaming || !UltraLowLatencyAudio?.isCapturing()) return;
        this.onStateChange?.({
          connected: true,
          error: null,
          errorType: null,
          nativeError: null,
          level: Math.min(1, Math.max(0, params.level)),
        });
      }
    );
  }

  private static stopErrorListening(): void {
    this.errorSubscription?.remove();
    this.rttSubscription?.remove();
    this.levelSubscription?.remove();
    this.errorSubscription = null;
    this.rttSubscription = null;
    this.levelSubscription = null;
    this.errorEmitter = null;
  }

  static async connect(
    connection: ObsConnection,
    audioSource: AudioSource,
    onStateChange: StateChange
  ): Promise<boolean> {
    const generation = ++this.operationGeneration;
    UltraLowLatencyStreamService.onStateChange = onStateChange;
    Logger.info('UltraLowLatencyStreamService.connect called', connection);

    if (!UltraLowLatencyAudio) {
      const message = 'UltraLowLatencyAudio native module not available';
      Logger.error(message);
      onStateChange({
        connected: false,
        error: message,
        errorType: 'config',
        nativeError: message,
      });
      return false;
    }

    this.isStreaming = false;
    this.lastCaptureError = null;
    this.startErrorListening();
    try {
      UltraLowLatencyAudio.setServer(connection.host, connection.port);
      await UltraLowLatencyAudio.setAudioSource(audioSource);
      if (!this.isCurrentOperation(generation)) return false;
      await UltraLowLatencyAudio.startCapture();
      if (!this.isCurrentOperation(generation)) return false;
      const capturedError = this.getLastError();
      if (!UltraLowLatencyAudio.isCapturing() || capturedError) {
        throw new Error(capturedError?.message ?? 'Native audio capture did not start');
      }

      this.isStreaming = true;
      onStateChange({
        connected: true,
        error: null,
        errorType: null,
        nativeError: null,
      });
      return true;
    } catch (error) {
      if (!this.isCurrentOperation(generation)) return false;
      const captured = this.getLastError();
      const failure = this.classifyError(
        captured?.message ?? (error instanceof Error ? error.message : String(error))
      );
      this.isStreaming = false;
      onStateChange({
        connected: false,
        error: failure.message,
        errorType: captured?.type ?? failure.type,
        nativeError: captured?.message ?? failure.message,
      });
      try {
        await UltraLowLatencyAudio.stopCapture();
      } catch (stopError) {
        Logger.error('Failed to clean up failed native capture:', stopError);
      }
      this.stopErrorListening();
      return false;
    }
  }

  static setMuted(muted: boolean): void {
    if (!UltraLowLatencyAudio) throw new Error('UltraLowLatencyAudio native module not available');
    UltraLowLatencyAudio.setMuted(muted);
  }

  static isConnected(): boolean {
    return UltraLowLatencyStreamService.isStreaming && (UltraLowLatencyAudio?.isCapturing() ?? false);
  }

  static async disconnect(): Promise<boolean> {
    this.operationGeneration += 1;
    let stopSucceeded = true;
    if (UltraLowLatencyAudio) {
      try {
        await UltraLowLatencyAudio.stopCapture();
      } catch (err) {
        Logger.error('UltraLowLatencyAudio stopCapture error:', err);
        stopSucceeded = false;
      }
    }
    UltraLowLatencyStreamService.isStreaming = false;
    this.lastCaptureError = null;
    if (stopSucceeded) this.stopErrorListening();
    UltraLowLatencyStreamService.onStateChange?.({
      connected: false,
      error: stopSucceeded ? null : 'Failed to stop native audio workers',
      errorType: stopSucceeded ? null : 'unknown',
      nativeError: stopSucceeded ? null : 'stopCapture failed',
    });
    return stopSucceeded;
  }

  static getFramesSent(): number {
    return UltraLowLatencyAudio?.getFramesSent() ?? 0;
  }

  /** Last captured native error, if any. Useful for debugging. */
  static getLastError(): CaptureError | null {
    return this.lastCaptureError;
  }
}
