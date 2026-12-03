/**
 * TCP client that streams protocol-v1 PCM frames to the OBS plugin.
 *
 * Audio frames are length-prefixed; ACKs are parsed as a TCP byte stream and
 * matched by sequence number to measure phone-local round-trip time.
 */

import TcpSocket from 'react-native-tcp-socket';
import type { AudioConfig, ObsConnection, StreamErrorType } from '../types';
import { Logger } from '../utils/Logger';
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
  reconnecting?: boolean;
  retryAttempt?: number | null;
  retryLimit?: number;
}) => void;

export const MAX_RECONNECT_ATTEMPTS = 10;
export const RECONNECT_DELAY_STEP_MS = 1000;
export const MAX_RECONNECT_DELAY_MS = 10000;
const CONNECT_TIMEOUT_MS = 5000;

type ConnectionSession = {
  connection: ObsConnection;
  onStateChange: StateChange;
  socket: any;
  connectTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  retryAttempts: number;
  intentionalDisconnect: boolean;
  connected: boolean;
  reconnecting: boolean;
  writeBlocked: boolean;
  backpressureReported: boolean;
  nextSequence: number;
  frameParser: ObsFrameParser;
  ackTracker: AckTracker;
  resolveInitialConnect: ((connected: boolean) => void) | null;
};

let activeSession: ConnectionSession | null = null;

export class WiFiStreamService {
  static connect(connection: ObsConnection, onStateChange: StateChange): Promise<boolean> {
    this.disconnectActive(false);
    const session: ConnectionSession = {
      connection,
      onStateChange,
      socket: null,
      connectTimer: null,
      reconnectTimer: null,
      retryAttempts: 0,
      intentionalDisconnect: false,
      connected: false,
      reconnecting: false,
      writeBlocked: false,
      backpressureReported: false,
      nextSequence: 0,
      frameParser: new ObsFrameParser(),
      ackTracker: new AckTracker(monotonicNowMs),
      resolveInitialConnect: null,
    };
    activeSession = session;
    return new Promise<boolean>((resolve) => {
      session.resolveInitialConnect = resolve;
      this.startAttempt(session);
    });
  }

  private static isCurrent(session: ConnectionSession): boolean {
    return activeSession === session && !session.intentionalDisconnect;
  }

  private static startAttempt(session: ConnectionSession): void {
    if (!this.isCurrent(session)) return;

    session.connected = false;
    session.writeBlocked = false;
    session.backpressureReported = false;
    session.ackTracker.clear();
    session.frameParser = new ObsFrameParser();

    let currentSocket: any;
    try {
      currentSocket = TcpSocket.createConnection({
        port: session.connection.port,
        host: session.connection.host,
        tls: false,
      });
      session.socket = currentSocket;
      currentSocket.setNoDelay(true);
    } catch (error) {
      this.failAttempt(
        session,
        currentSocket,
        error instanceof Error ? error.message : String(error)
      );
      return;
    }

    session.connectTimer = setTimeout(() => {
      if (!this.isCurrentSocket(session, currentSocket)) return;
      this.failAttempt(
        session,
        currentSocket,
        `Connection timed out after ${CONNECT_TIMEOUT_MS / 1000}s`
      );
    }, CONNECT_TIMEOUT_MS);

    currentSocket.on('connect', () => {
      if (!this.isCurrentSocket(session, currentSocket)) return;
      this.clearConnectTimer(session);
      session.connected = true;
      session.reconnecting = false;
      session.writeBlocked = false;
      session.backpressureReported = false;
      session.onStateChange({
        connected: true,
        error: null,
        errorType: null,
        reconnecting: false,
        retryAttempt: null,
        retryLimit: MAX_RECONNECT_ATTEMPTS,
      });
      this.resolveInitialConnect(session, true);
      Logger.info(
        'Connected to OBS at',
        session.connection.host + ':' + session.connection.port
      );
    });

    currentSocket.on('data', (data: Uint8Array | string) => {
      if (!this.isCurrentSocket(session, currentSocket)) return;
      try {
        if (typeof data === 'string') {
          throw new Error('OBS response must use binary TCP data');
        }
        const chunk = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        session.frameParser.append(chunk);
        let frame = session.frameParser.next();
        while (frame) {
          if (frame.type !== ObsFrameType.Ack && frame.type !== ObsFrameType.Pong) {
            throw new Error(`Unexpected OBS response frame type: ${frame.type}`);
          }
          const rtt = session.ackTracker.acknowledge(frame.sequence);
          if (rtt !== null) {
            session.onStateChange({
              connected: true,
              error: null,
              errorType: null,
              lastRttMs: rtt,
            });
          }
          frame = session.frameParser.next();
        }
      } catch (error) {
        this.failAttempt(
          session,
          currentSocket,
          error instanceof Error ? error.message : String(error)
        );
      }
    });

    currentSocket.on('error', (error: Error) => {
      if (!this.isCurrentSocket(session, currentSocket)) return;
      this.failAttempt(session, currentSocket, error?.message || 'Socket error');
    });

    currentSocket.on('close', (hadError: boolean) => {
      if (!this.isCurrentSocket(session, currentSocket)) return;
      this.failAttempt(
        session,
        currentSocket,
        hadError ? 'Connection lost' : 'OBS closed the connection',
        false
      );
    });
  }

  private static isCurrentSocket(
    session: ConnectionSession,
    currentSocket: any
  ): boolean {
    return this.isCurrent(session) && session.socket === currentSocket;
  }

  private static clearConnectTimer(session: ConnectionSession): void {
    if (session.connectTimer !== null) clearTimeout(session.connectTimer);
    session.connectTimer = null;
  }

  private static resolveInitialConnect(
    session: ConnectionSession,
    connected: boolean
  ): void {
    const resolve = session.resolveInitialConnect;
    if (!resolve) return;
    session.resolveInitialConnect = null;
    resolve(connected);
  }

  private static failAttempt(
    session: ConnectionSession,
    failedSocket: any,
    message: string,
    destroySocket = true
  ): void {
    if (!this.isCurrent(session)) return;
    if (failedSocket && session.socket !== failedSocket) return;

    this.clearConnectTimer(session);
    session.socket = null;
    session.connected = false;
    session.writeBlocked = false;
    session.backpressureReported = false;
    session.ackTracker.clear();
    session.frameParser = new ObsFrameParser();
    if (failedSocket && destroySocket) failedSocket.destroy();

    if (session.retryAttempts >= MAX_RECONNECT_ATTEMPTS) {
      session.reconnecting = false;
      session.onStateChange({
        connected: false,
        error: `Connection failed after ${MAX_RECONNECT_ATTEMPTS} retries: ${message}`,
        errorType: 'network',
        reconnecting: false,
        retryAttempt: MAX_RECONNECT_ATTEMPTS,
        retryLimit: MAX_RECONNECT_ATTEMPTS,
      });
      this.resolveInitialConnect(session, false);
      return;
    }

    session.retryAttempts += 1;
    session.reconnecting = true;
    const delay = Math.min(
      session.retryAttempts * RECONNECT_DELAY_STEP_MS,
      MAX_RECONNECT_DELAY_MS
    );
    if (session.reconnectTimer !== null) clearTimeout(session.reconnectTimer);
    session.reconnectTimer = setTimeout(() => {
      session.reconnectTimer = null;
      if (this.isCurrent(session)) this.startAttempt(session);
    }, delay);
    session.onStateChange({
      connected: false,
      error: `${message}; retrying in ${Math.ceil(delay / 1000)}s`,
      errorType: 'network',
      reconnecting: true,
      retryAttempt: session.retryAttempts,
      retryLimit: MAX_RECONNECT_ATTEMPTS,
    });
  }

  static getIsReconnecting(): boolean {
    return activeSession?.reconnecting ?? false;
  }

  static sendPcm(config: AudioConfig, pcm: Int16Array): boolean {
    const session = activeSession;
    if (!session?.socket || !session.connected) return false;
    if (session.writeBlocked) {
      if (!session.backpressureReported) {
        session.backpressureReported = true;
        session.onStateChange({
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
      session.onStateChange({
        connected: false,
        error: 'Protocol v1 requires 48 kHz mono s16le audio',
        errorType: 'config',
      });
      return false;
    }
    if (pcm.byteLength > 8192) {
      session.onStateChange({
        connected: true,
        error: 'PCM frame exceeds the protocol v1 payload limit',
        errorType: 'config',
      });
      return false;
    }

    const currentSocket = session.socket;
    const sequence = session.nextSequence;
    session.nextSequence = (session.nextSequence + 1) >>> 0;
    try {
      const frame = encodeAudioFrame(sequence, pcm);
      session.ackTracker.begin(sequence);
      let accepted = false;
      let writeCompleted = false;
      accepted = currentSocket.write(frame, undefined, (error?: Error) => {
        writeCompleted = true;
        if (error) {
          this.failAttempt(session, currentSocket, error.message);
        } else if (!accepted && this.isCurrentSocket(session, currentSocket)) {
          session.writeBlocked = false;
          if (session.backpressureReported) {
            session.backpressureReported = false;
            session.onStateChange({
              connected: true,
              error: null,
              errorType: null,
            });
          }
        }
      });
      if (!accepted && !writeCompleted) {
        session.writeBlocked = true;
        if (!session.backpressureReported) {
          session.backpressureReported = true;
          session.onStateChange({
            connected: true,
            error: 'Network send buffer is full; dropping new audio frames',
            errorType: 'network',
          });
        }
      }
      return true;
    } catch (error) {
      this.failAttempt(
        session,
        currentSocket,
        error instanceof Error ? error.message : String(error)
      );
      return false;
    }
  }

  static isConnected(): boolean {
    return activeSession?.connected ?? false;
  }

  static disconnect(): void {
    this.disconnectActive(true);
  }

  private static disconnectActive(notify: boolean): void {
    const session = activeSession;
    if (!session) return;

    activeSession = null;
    session.intentionalDisconnect = true;
    session.connected = false;
    session.reconnecting = false;
    this.clearConnectTimer(session);
    if (session.reconnectTimer !== null) clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
    session.ackTracker.clear();
    this.resolveInitialConnect(session, false);

    const currentSocket = session.socket;
    session.socket = null;
    if (currentSocket) currentSocket.destroy();

    if (notify) {
      session.onStateChange({
        connected: false,
        error: null,
        errorType: null,
        reconnecting: false,
        retryAttempt: null,
        retryLimit: MAX_RECONNECT_ATTEMPTS,
      });
    }
  }
}
