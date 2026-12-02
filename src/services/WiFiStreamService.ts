/**
 * WiFiStreamService.ts
 * TCP client that streams protocol-v1 PCM frames to the OBS plugin.
 *
 * Audio frames are length-prefixed; ACKs are parsed as a TCP byte stream and
 * matched by sequence number to measure phone-local round-trip time.
 */

import TcpSocket from 'react-native-tcp-socket';
import type { AudioConfig, ObsConnection, StreamErrorType } from '../types';
import {
  AckTracker,
  encodeAudioFrame,
  monotonicNowMs,
  ObsFrameParser,
  ObsFrameType,
} from './ObsProtocol';

type StateChange = (state: {
  connected: boolean;
  error: string | null;
  errorType?: StreamErrorType | null;
  nativeError?: string | null;
  lastRttMs?: number | null;
}) => void;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let socket: any = null;
let isConnected = false;
let reconnectTimer: any = null;
let reconnectAttempts = 0;
let isIntentionalDisconnect = false;
const MAX_RECONNECT = 10;
let isReconnecting = false;
let writeBlocked = false;
let backpressureReported = false;
let nextSequence = 0;
const ackTracker = new AckTracker(monotonicNowMs);
let frameParser = new ObsFrameParser();

export class WiFiStreamService {
  private static onStateChange: StateChange | null = null;

  static connect(
    connection: ObsConnection,
    onStateChange: StateChange
  ): Promise<boolean> {
    return WiFiStreamService.connectInternal(connection, onStateChange, false);
  }

  private static connectInternal(
    connection: ObsConnection,
    onStateChange: StateChange,
    isRetry: boolean
  ): Promise<boolean> {
    WiFiStreamService.onStateChange = onStateChange;
    isIntentionalDisconnect = false;
    return new Promise((resolve) => {
      if (socket) {
        socket.destroy();
        socket = null;
      }
      isConnected = false;
      writeBlocked = false;
      backpressureReported = false;
      ackTracker.clear();
      frameParser = new ObsFrameParser();
      if (!isRetry) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
        reconnectAttempts = 0;
        isReconnecting = false;
      }

      const currentSocket = TcpSocket.createConnection({
        port: connection.port,
        host: connection.host,
        tls: false,
      });
      socket = currentSocket;
      currentSocket.setNoDelay(true);

      const CONNECT_TIMEOUT_MS = 5000;
      let settled = false;
      const resolveOnce = (result: boolean) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      const connectTimer: any = setTimeout(() => {
        if (socket !== currentSocket) return;
        isConnected = false;
        writeBlocked = false;
        backpressureReported = false;
        const msg = `Connection timed out after ${CONNECT_TIMEOUT_MS / 1000}s`;
        console.error(msg);
        WiFiStreamService.onStateChange?.({ connected: false, error: msg, errorType: 'network' });
        currentSocket.destroy();
        resolveOnce(false);
      }, CONNECT_TIMEOUT_MS);

      currentSocket.on('connect', () => {
        if (socket !== currentSocket) return;
        clearTimeout(connectTimer);
        isConnected = true;
        isReconnecting = false;
        reconnectAttempts = 0;
        writeBlocked = false;
        clearTimeout(reconnectTimer);
        WiFiStreamService.onStateChange?.({
          connected: true,
          error: null,
          errorType: null,
        });
        console.log('Connected to OBS at', connection.host + ':' + connection.port);
        resolveOnce(true);
      });

      currentSocket.on('data', (data: Uint8Array | string) => {
        if (socket !== currentSocket) return;
        try {
          if (typeof data === 'string') {
            throw new Error('OBS response must use binary TCP data');
          }
          const chunk = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          frameParser.append(chunk);
          let frame = frameParser.next();
          while (frame) {
            if (frame.type !== ObsFrameType.Ack && frame.type !== ObsFrameType.Pong) {
              throw new Error(`Unexpected OBS response frame type: ${frame.type}`);
            }
            const rtt = ackTracker.acknowledge(frame.sequence);
            if (rtt !== null) {
              WiFiStreamService.onStateChange?.({
                connected: true,
                error: null,
                errorType: null,
                lastRttMs: rtt,
              });
            }
            frame = frameParser.next();
          }
        } catch (err) {
          WiFiStreamService.failSocket(
            currentSocket,
            err instanceof Error ? err.message : String(err)
          );
        }
      });

      currentSocket.on('error', (err: Error) => {
        if (socket !== currentSocket) return;
        clearTimeout(connectTimer);
        isConnected = false;
        const msg = err?.message || 'Socket error';
        console.error('Socket error:', msg);
        ackTracker.clear();
        WiFiStreamService.onStateChange?.({
          connected: false,
          error: msg,
          errorType: 'network',
        });
        resolveOnce(false);
      });

      currentSocket.on('close', (hadError: boolean) => {
        if (socket !== currentSocket) return;
        clearTimeout(connectTimer);
        isConnected = false;
        writeBlocked = false;
        ackTracker.clear();
        frameParser = new ObsFrameParser();
        console.log('Socket closed, hadError=', hadError);
        WiFiStreamService.onStateChange?.({
          connected: false,
          error: hadError ? 'Connection lost' : 'Disconnected',
          errorType: hadError ? 'network' : null,
        });
        if (hadError && !isIntentionalDisconnect) {
          WiFiStreamService._scheduleReconnect(connection, onStateChange);
        }
        if (socket === currentSocket) socket = null;
        isIntentionalDisconnect = false;
      });
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private static failSocket(currentSocket: any, message: string): void {
    if (socket !== currentSocket) return;
    isConnected = false;
    ackTracker.clear();
    console.error('OBS protocol/socket failure:', message);
    WiFiStreamService.onStateChange?.({
      connected: false,
      error: message,
      errorType: 'network',
    });
    currentSocket.destroy();
  }

  private static _scheduleReconnect(
    connection: ObsConnection,
    onStateChange: StateChange
  ): void {
    if (reconnectAttempts >= MAX_RECONNECT) {
      console.log('Max reconnect attempts reached');
      isReconnecting = false;
      WiFiStreamService.onStateChange?.({
        connected: false,
        error: 'Connection lost - max retries reached',
        errorType: 'network',
      });
      return;
    }
    isReconnecting = true;
    reconnectAttempts++;
    const delay = Math.min(1000 * reconnectAttempts, 10000);
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      console.log('Reconnect attempt', reconnectAttempts);
      WiFiStreamService.connectInternal(connection, onStateChange, true);
    }, delay);
  }

  static getIsReconnecting(): boolean {
    return isReconnecting;
  }

  static sendPcm(config: AudioConfig, pcm: Int16Array): boolean {
    if (!socket || !isConnected) return false;
    if (writeBlocked) {
      if (!backpressureReported) {
        backpressureReported = true;
        WiFiStreamService.onStateChange?.({
          connected: true,
          error: 'Network send buffer is full; dropping new audio frames',
          errorType: 'network',
        });
      }
      return false;
    }
    if (pcm.length === 0) return false;
    if (
      config.sampleRate !== 48000 ||
      config.channels !== 1 ||
      config.bitDepth !== 16 ||
      config.format !== 's16le'
    ) {
      WiFiStreamService.onStateChange?.({
        connected: false,
        error: 'Protocol v1 requires 48 kHz mono s16le audio',
        errorType: 'config',
      });
      return false;
    }
    if (pcm.byteLength > 8192) {
      WiFiStreamService.onStateChange?.({
        connected: true,
        error: 'PCM frame exceeds the protocol v1 payload limit',
        errorType: 'config',
      });
      return false;
    }

    const currentSocket = socket;
    const sequence = nextSequence;
    nextSequence = (nextSequence + 1) >>> 0;
    try {
      const frame = encodeAudioFrame(sequence, pcm);
      ackTracker.begin(sequence);
      let accepted = false;
      let writeCompleted = false;
      accepted = currentSocket.write(frame, undefined, (err?: Error) => {
        writeCompleted = true;
        if (err) {
          WiFiStreamService.failSocket(currentSocket, err.message);
        } else if (!accepted && socket === currentSocket) {
          writeBlocked = false;
          if (backpressureReported) {
            backpressureReported = false;
            WiFiStreamService.onStateChange?.({
              connected: true,
              error: null,
              errorType: null,
            });
          }
        }
      });
      if (!accepted && !writeCompleted) {
        writeBlocked = true;
        if (!backpressureReported) {
          backpressureReported = true;
          WiFiStreamService.onStateChange?.({
            connected: true,
            error: 'Network send buffer is full; dropping new audio frames',
            errorType: 'network',
          });
        }
      }
      return true;
    } catch (err) {
      WiFiStreamService.failSocket(
        currentSocket,
        err instanceof Error ? err.message : String(err)
      );
      return false;
    }
  }

  static isConnected(): boolean {
    return isConnected;
  }

  static disconnect(): void {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    reconnectAttempts = 0;
    isReconnecting = false;
    isIntentionalDisconnect = true;
    ackTracker.clear();
    frameParser = new ObsFrameParser();
    writeBlocked = false;
    backpressureReported = false;
    if (socket) {
      const currentSocket = socket;
      socket = null;
      currentSocket.destroy();
    }
    isConnected = false;
    WiFiStreamService.onStateChange?.({
      connected: false,
      error: null,
      errorType: null,
    });
  }
}