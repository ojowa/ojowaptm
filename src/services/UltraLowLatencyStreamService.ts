/**
 * UltraLowLatencyStreamService.ts
 * 
 * Native-only ultra-low latency audio streaming.
 * Bypasses JS bridge entirely for audio data path.
 * 
 * Architecture:
 *   Mic → AudioRecord (5ms) → Native WebSocket → OBS Plugin
 *   No JS bridge, no Base64, no event loop scheduling
 *   Transport RTT is measured from the matching OBS acknowledgement.
 */

import {
  NativeModules,
  NativeEventEmitter,
  EmitterSubscription,
} from 'react-native';
import type { AudioSource, ObsConnection } from '../types';
import { Logger } from '../utils/Logger';

export const MAX_RECONNECT_ATTEMPTS = 10;
export const RECONNECT_DELAY_STEP_MS = 1000;
export const MAX_RECONNECT_DELAY_MS = 10000;

const { UltraLowLatencyAudio } = NativeModules as {
  UltraLowLatencyAudio?: {
    setAudioSource(source: AudioSource): Promise<void>;
    setServer(host: string, port: number, sourceId: number): void;
    setMuted(muted: boolean): void;
    resetSessionMetrics(): Promise<void>;
    startCapture(): Promise<void>;
    stopCapture(): Promise<void>;
    isCapturing(): boolean;
    getFramesSent(): number;
    testConnection(host: string, port: number): Promise<number>;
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
  phoneDroppedPackets?: number;
  phoneQueuedPackets?: number;
  pendingAcknowledgements?: number;
  reconnecting?: boolean;
  retryAttempt?: number | null;
  retryLimit?: number;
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
  private static statsSubscription: EmitterSubscription | null = null;
  private static lastCaptureError: CaptureError | null = null;
  private static operationGeneration = 0;
  private static reconnecting = false;
  private static captureStartInProgress = false;
  private static retryTimer: ReturnType<typeof setTimeout> | null = null;
  private static cancelRetry: (() => void) | null = null;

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
      msg.includes('timed out') ||
      msg.includes('sockettimeout') ||
      msg.includes('websocket') ||
      msg.includes('acknowledg') ||
      msg.includes('unknownhost') ||
      msg.includes('noroutetohost') ||
      msg.includes('unreachable') ||
      msg.includes('no route') ||
      msg.includes('connection reset') ||
      msg.includes('connection closed')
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
        if (this.captureStartInProgress || this.reconnecting) return;
        if (this.isStreaming && this.isRetryable(this.lastCaptureError)) {
          this.reconnecting = true;
          void this.startCaptureWithRetry(
            this.operationGeneration,
            this.lastCaptureError
          );
          return;
        }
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
    this.statsSubscription = this.errorEmitter.addListener(
      'onAudioStats',
      (params: {
        droppedPackets?: number;
        queuedPackets?: number;
        pendingAcks?: number;
      }) => {
        if (!this.isStreaming) return;
        this.onStateChange?.({
          connected: this.isConnected(),
          error: null,
          errorType: null,
          nativeError: null,
          phoneDroppedPackets: params?.droppedPackets,
          phoneQueuedPackets: params?.queuedPackets,
          pendingAcknowledgements: params?.pendingAcks,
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
    this.statsSubscription?.remove();
    this.errorSubscription = null;
    this.rttSubscription = null;
    this.levelSubscription = null;
    this.statsSubscription = null;
    this.errorEmitter = null;
  }

  private static isRetryable(error: CaptureError): boolean {
    const message = error.message.toLowerCase();
    return error.type === 'network' &&
      !message.includes('subprotocol') &&
      !message.includes('invalid audio acknowledgement') &&
      !message.includes('text message');
  }

  private static waitForRetry(
    delay: number,
    generation: number
  ): Promise<boolean> {
    return new Promise((resolve) => {
      const finish = (continueRetry: boolean) => {
        if (this.retryTimer !== null) clearTimeout(this.retryTimer);
        this.retryTimer = null;
        this.cancelRetry = null;
        resolve(
          continueRetry &&
            this.isCurrentOperation(generation) &&
            this.isStreaming
        );
      };
      this.cancelRetry = () => finish(false);
      this.retryTimer = setTimeout(() => finish(true), delay);
    });
  }

  private static async startCaptureWithRetry(
    generation: number,
    initialFailure: CaptureError | null = null
  ): Promise<boolean> {
    let failure = initialFailure;
    let attempt = 0;

    while (this.isCurrentOperation(generation) && this.isStreaming) {
      if (failure) {
        if (!this.isRetryable(failure) || attempt >= MAX_RECONNECT_ATTEMPTS) {
          this.isStreaming = false;
          this.reconnecting = false;
          try {
            await UltraLowLatencyAudio!.stopCapture();
          } catch (stopError) {
            Logger.error('Failed to clean up failed native capture:', stopError);
          }
          if (!this.isCurrentOperation(generation)) return false;
          this.stopErrorListening();
          this.onStateChange?.({
            connected: false,
            error: failure.message,
            errorType: failure.type,
            nativeError: failure.message,
            reconnecting: false,
            retryAttempt: attempt || null,
            retryLimit: MAX_RECONNECT_ATTEMPTS,
          });
          return false;
        }

        attempt += 1;
        this.reconnecting = true;
        this.onStateChange?.({
          connected: false,
          error: `${failure.message}; reconnecting`,
          errorType: failure.type,
          nativeError: failure.message,
          reconnecting: true,
          retryAttempt: attempt,
          retryLimit: MAX_RECONNECT_ATTEMPTS,
        });
        const delay = Math.min(
          attempt * RECONNECT_DELAY_STEP_MS,
          MAX_RECONNECT_DELAY_MS
        );
        if (!(await this.waitForRetry(delay, generation))) return false;
      }

      failure = null;
      this.lastCaptureError = null;
      this.captureStartInProgress = true;
      try {
        await UltraLowLatencyAudio!.startCapture();
        if (!this.isCurrentOperation(generation)) return false;

        const capturedError = this.getLastError();
        if (capturedError) throw new Error(capturedError.message);
        if (!UltraLowLatencyAudio!.isCapturing()) {
          throw new Error('Native audio capture did not start');
        }

        this.isStreaming = true;
        this.reconnecting = false;
        this.onStateChange?.({
          connected: true,
          error: null,
          errorType: null,
          nativeError: null,
          reconnecting: false,
          retryAttempt: null,
          retryLimit: MAX_RECONNECT_ATTEMPTS,
        });
        return true;
      } catch (error) {
        if (!this.isCurrentOperation(generation)) return false;
        const captured = this.getLastError();
        failure = captured ?? this.classifyError(
          error instanceof Error ? error.message : String(error)
        );
      } finally {
        this.captureStartInProgress = false;
      }
    }

    return false;
  }

  static async connect(
    connection: ObsConnection,
    audioSource: AudioSource,
    onStateChange: StateChange
  ): Promise<boolean> {
    const generation = ++this.operationGeneration;
    this.cancelRetry?.();
    this.isStreaming = false;
    this.reconnecting = false;
    this.captureStartInProgress = true;
    UltraLowLatencyStreamService.onStateChange = onStateChange;
    Logger.info('UltraLowLatencyStreamService.connect called', connection);

    if (!UltraLowLatencyAudio) {
      this.captureStartInProgress = false;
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

    this.lastCaptureError = null;
    this.startErrorListening();
    try {
      await UltraLowLatencyAudio.stopCapture();
      if (!this.isCurrentOperation(generation)) return false;
      await UltraLowLatencyAudio.resetSessionMetrics();
      if (!this.isCurrentOperation(generation)) return false;
      UltraLowLatencyAudio.setServer(
        connection.host,
        connection.port,
        connection.sourceId || 1
      );
      await UltraLowLatencyAudio.setAudioSource(audioSource);
      if (!this.isCurrentOperation(generation)) return false;
      this.captureStartInProgress = false;
      this.isStreaming = true;
      return await this.startCaptureWithRetry(generation);
    } catch (error) {
      this.captureStartInProgress = false;
      if (!this.isCurrentOperation(generation)) return false;
      const captured = this.getLastError();
      const failure = this.classifyError(
        captured?.message ?? (error instanceof Error ? error.message : String(error))
      );
      this.isStreaming = false;
      this.reconnecting = false;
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
    } finally {
      if (this.isCurrentOperation(generation)) {
        this.captureStartInProgress = false;
      }
    }
  }

  static setMuted(muted: boolean): void {
    if (!UltraLowLatencyAudio) throw new Error('UltraLowLatencyAudio native module not available');
    UltraLowLatencyAudio.setMuted(muted);
  }

  /**
   * Network-only round-trip test against the OBS plugin. Opens a short-lived
   * WebSocket, sends one silent audio frame, and resolves with the measured
   * RTT in milliseconds. Does not start microphone capture.
   */
  static async testConnection(connection: ObsConnection): Promise<number> {
    if (!UltraLowLatencyAudio) {
      throw new Error('UltraLowLatencyAudio native module not available');
    }
    UltraLowLatencyAudio.setServer(
      connection.host,
      connection.port,
      connection.sourceId || 1
    );
    return UltraLowLatencyAudio.testConnection(connection.host, connection.port);
  }

  static isConnected(): boolean {
    return UltraLowLatencyStreamService.isStreaming && (UltraLowLatencyAudio?.isCapturing() ?? false);
  }

  static async disconnect(): Promise<boolean> {
    this.operationGeneration += 1;
    this.cancelRetry?.();
    this.reconnecting = false;
    this.isStreaming = false;
    this.captureStartInProgress = false;
    let stopSucceeded = true;
    if (UltraLowLatencyAudio) {
      try {
        await UltraLowLatencyAudio.stopCapture();
      } catch (err) {
        Logger.error('UltraLowLatencyAudio stopCapture error:', err);
        stopSucceeded = false;
      }
    }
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
