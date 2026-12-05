/**
 * WebSocket client that streams binary PCM messages to the OBS plugin.
 */

import type { AudioConfig, ObsConnection, StreamErrorType } from '../types';
import { Logger } from '../utils/Logger';
import {
  AckTracker,
  AUDIO_WEBSOCKET_SUBPROTOCOL,
  decodeAudioAckMessage,
  encodeAudioMessage,
  monotonicNowMs,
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
const MAX_BUFFERED_BYTES = 256 * 1024;
const AUDIO_WEBSOCKET_PATH = '/audio';

type ConnectionSession = {
  connection: ObsConnection;
  onStateChange: StateChange;
  socket: WebSocket | null;
  connectTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  retryAttempts: number;
  intentionalDisconnect: boolean;
  connected: boolean;
  reconnecting: boolean;
  backpressureReported: boolean;
  nextSequence: number;
  ackTracker: AckTracker;
  resolveInitialConnect: ((connected: boolean) => void) | null;
};

let activeSession: ConnectionSession | null = null;

export class WebSocketStreamService {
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
      backpressureReported: false,
      nextSequence: 0,
      ackTracker: new AckTracker(monotonicNowMs),
      resolveInitialConnect: null,
    };
    activeSession = session;
    return new Promise<boolean>((resolve) => {
      session.resolveInitialConnect = resolve;
      this.startAttempt(session);
    });
  }

  static testConnection(connection: ObsConnection): Promise<number> {
    const testSequence = 0x7ffffffe;
    return new Promise<number>((resolve, reject) => {
      let socket: WebSocket | null = null;
      let settled = false;
      let sentAt = 0;
      let timeout: ReturnType<typeof setTimeout> | null = null;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        if (timeout !== null) clearTimeout(timeout);
        if (socket && socket.readyState !== WebSocket.CLOSED) {
          try {
            socket.close(1000, 'Connection test complete');
          } catch (closeError) {
            Logger.warn('Failed to close test WebSocket:', closeError);
          }
        }
        if (error) reject(error);
        else resolve(monotonicNowMs() - sentAt);
      };

      try {
        socket = new WebSocket(
          this.webSocketUrl(connection),
          AUDIO_WEBSOCKET_SUBPROTOCOL
        );
        socket.binaryType = 'arraybuffer';
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
        return;
      }

      timeout = setTimeout(
        () => finish(new Error(`Connection timed out after ${CONNECT_TIMEOUT_MS / 1000}s`)),
        CONNECT_TIMEOUT_MS
      );
      socket.onopen = () => {
        if (socket?.protocol !== AUDIO_WEBSOCKET_SUBPROTOCOL) {
          finish(new Error('OBS did not select the required audio WebSocket subprotocol'));
          return;
        }
        try {
          sentAt = monotonicNowMs();
          socket.send(encodeAudioMessage(testSequence, new Int16Array([0])));
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      };
      socket.onmessage = (event: MessageEvent) => {
        try {
          if (!(event.data instanceof ArrayBuffer)) {
            throw new Error('OBS acknowledgement must use a binary WebSocket message');
          }
          if (decodeAudioAckMessage(event.data) !== testSequence) {
            throw new Error('OBS returned a mismatched audio acknowledgement');
          }
          finish();
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      };
      socket.onerror = () => finish(new Error('WebSocket connection failed'));
      socket.onclose = (event: CloseEvent) => {
        if (!settled) {
          finish(new Error(event.reason || 'OBS closed the test WebSocket'));
        }
      };
    });
  }

  private static webSocketUrl(connection: ObsConnection): string {
    const host = connection.host.includes(':') &&
      !(connection.host.startsWith('[') && connection.host.endsWith(']'))
      ? `[${connection.host}]`
      : connection.host;
    const sourceId = connection.sourceId || 1;
    return `ws://${host}:${connection.port}${AUDIO_WEBSOCKET_PATH}?source=${sourceId}`;
  }

  private static isCurrent(session: ConnectionSession): boolean {
    return activeSession === session && !session.intentionalDisconnect;
  }

  private static startAttempt(session: ConnectionSession): void {
    if (!this.isCurrent(session)) return;

    session.connected = false;
    session.backpressureReported = false;
    session.ackTracker.clear();

    let currentSocket: WebSocket;
    try {
      currentSocket = new WebSocket(
        this.webSocketUrl(session.connection),
        AUDIO_WEBSOCKET_SUBPROTOCOL
      );
      currentSocket.binaryType = 'arraybuffer';
    } catch (error) {
      this.failAttempt(
        session,
        null,
        error instanceof Error ? error.message : String(error)
      );
      return;
    }
    session.socket = currentSocket;

    session.connectTimer = setTimeout(() => {
      if (!this.isCurrentSocket(session, currentSocket)) return;
      this.failAttempt(
        session,
        currentSocket,
        `Connection timed out after ${CONNECT_TIMEOUT_MS / 1000}s`
      );
    }, CONNECT_TIMEOUT_MS);

    currentSocket.onopen = () => {
      if (!this.isCurrentSocket(session, currentSocket)) return;
      if (currentSocket.protocol !== AUDIO_WEBSOCKET_SUBPROTOCOL) {
        this.failAttempt(
          session,
          currentSocket,
          'OBS did not select the required audio WebSocket subprotocol'
        );
        return;
      }
      this.clearConnectTimer(session);
      session.connected = true;
      session.reconnecting = false;
      session.retryAttempts = 0;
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
        'Connected to OBS WebSocket at',
        session.connection.host + ':' + session.connection.port
      );
    };

    currentSocket.onmessage = (event: MessageEvent) => {
      if (!this.isCurrentSocket(session, currentSocket)) return;
      try {
        if (!(event.data instanceof ArrayBuffer)) {
          throw new Error('OBS acknowledgement must use a binary WebSocket message');
        }
        const sequence = decodeAudioAckMessage(event.data);
        const rtt = session.ackTracker.acknowledge(sequence);
        if (rtt !== null) {
          session.onStateChange({
            connected: true,
            error: null,
            errorType: null,
            lastRttMs: rtt,
          });
        }
      } catch (error) {
        this.failAttempt(
          session,
          currentSocket,
          error instanceof Error ? error.message : String(error)
        );
      }
    };

    currentSocket.onerror = () => {
      if (!this.isCurrentSocket(session, currentSocket)) return;
      this.failAttempt(session, currentSocket, 'WebSocket connection error');
    };

    currentSocket.onclose = (event: CloseEvent) => {
      if (!this.isCurrentSocket(session, currentSocket)) return;
      this.failAttempt(
        session,
        currentSocket,
        event.reason || 'OBS closed the WebSocket connection',
        false
      );
    };
  }

  private static isCurrentSocket(
    session: ConnectionSession,
    currentSocket: WebSocket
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
    failedSocket: WebSocket | null,
    message: string,
    destroySocket = true
  ): void {
    if (!this.isCurrent(session)) return;
    if (failedSocket && session.socket !== failedSocket) return;

    this.clearConnectTimer(session);
    session.socket = null;
    session.connected = false;
    session.backpressureReported = false;
    session.ackTracker.clear();
    if (failedSocket && destroySocket) {
      try {
        failedSocket.close(1000, 'Reconnecting');
      } catch (error) {
        Logger.warn('Failed to close OBS WebSocket:', error);
      }
    }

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
    const socket = session?.socket;
    if (!socket || !session.connected || socket.readyState !== WebSocket.OPEN) {
      return false;
    }
    if (socket.bufferedAmount >= MAX_BUFFERED_BYTES) {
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
    if (session.backpressureReported) {
      session.backpressureReported = false;
      session.onStateChange({
        connected: true,
        error: null,
        errorType: null,
      });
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
        error: 'The WebSocket audio protocol requires 48 kHz mono s16le audio',
        errorType: 'config',
      });
      return false;
    }
    if (pcm.byteLength > 8192) {
      session.onStateChange({
        connected: true,
        error: 'PCM message exceeds the WebSocket audio protocol limit',
        errorType: 'config',
      });
      return false;
    }

    const sequence = session.nextSequence;
    session.nextSequence = (session.nextSequence + 1) >>> 0;
    try {
      const message = encodeAudioMessage(sequence, pcm);
      session.ackTracker.begin(sequence);
      socket.send(message);
      return true;
    } catch (error) {
      this.failAttempt(
        session,
        socket,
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
    if (currentSocket) {
      try {
        currentSocket.close(1000, 'Stream stopped');
      } catch (error) {
        Logger.warn('Failed to close OBS WebSocket:', error);
      }
    }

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
