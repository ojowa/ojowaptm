import { EventEmitter } from 'events';

jest.mock('react-native-tcp-socket', () => ({
  __esModule: true,
  default: { createConnection: jest.fn() },
}));

import TcpSocket from 'react-native-tcp-socket';
import {
  MAX_RECONNECT_ATTEMPTS,
  MAX_RECONNECT_DELAY_MS,
  RECONNECT_DELAY_STEP_MS,
  WiFiStreamService,
} from '../WiFiStreamService';
import type { ObsConnection } from '../../types';

class FakeSocket extends EventEmitter {
  destroyed = false;

  setNoDelay(): void {}

  destroy(): void {
    this.destroyed = true;
  }

  write(
    _data: Uint8Array,
    _encoding?: unknown,
    callback?: (error?: Error) => void
  ): boolean {
    callback?.();
    return true;
  }
}

const connection: ObsConnection = { host: '192.168.1.10', port: 8765 };
const createConnection = TcpSocket.createConnection as jest.Mock;
let sockets: FakeSocket[];

function createSocket(): FakeSocket {
  const socket = new FakeSocket();
  sockets.push(socket);
  return socket;
}

describe('WiFiStreamService retry lifecycle', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    sockets = [];
    createConnection.mockImplementation(createSocket);
  });

  afterEach(() => {
    WiFiStreamService.disconnect();
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('caps retry attempts and reports exhaustion', async () => {
    const stateChanges: Array<{
      connected: boolean;
      error: string | null;
      reconnecting?: boolean;
      retryAttempt?: number | null;
      retryLimit?: number;
    }> = [];
    const connected = WiFiStreamService.connect(connection, (state) => {
      stateChanges.push(state);
    });

    expect(sockets).toHaveLength(1);
    for (let retry = 0; retry <= MAX_RECONNECT_ATTEMPTS; retry += 1) {
      sockets[sockets.length - 1].emit('error', new Error('Connection refused'));
      if (retry < MAX_RECONNECT_ATTEMPTS) {
        const retryNumber = retry + 1;
        expect(stateChanges[stateChanges.length - 1]).toMatchObject({
          connected: false,
          reconnecting: true,
          retryAttempt: retryNumber,
        });
        const delay = Math.min(
          retryNumber * RECONNECT_DELAY_STEP_MS,
          MAX_RECONNECT_DELAY_MS
        );
        jest.advanceTimersByTime(delay - 1);
        expect(sockets).toHaveLength(retry + 1);
        jest.advanceTimersByTime(1);
        expect(sockets).toHaveLength(retry + 2);
      }
    }

    await expect(connected).resolves.toBe(false);
    expect(sockets).toHaveLength(MAX_RECONNECT_ATTEMPTS + 1);
    expect(stateChanges[stateChanges.length - 1]).toMatchObject({
      connected: false,
      reconnecting: false,
      retryAttempt: MAX_RECONNECT_ATTEMPTS,
      retryLimit: MAX_RECONNECT_ATTEMPTS,
    });
  });

  it('cancels a scheduled retry on explicit disconnect', async () => {
    const connected = WiFiStreamService.connect(connection, jest.fn());
    sockets[0].emit('error', new Error('Connection refused'));

    WiFiStreamService.disconnect();
    await expect(connected).resolves.toBe(false);
    jest.advanceTimersByTime(60000);

    expect(sockets).toHaveLength(1);
    expect(WiFiStreamService.getIsReconnecting()).toBe(false);
  });

  it('does not leave a timer when a retry callback disconnects synchronously', async () => {
    const connected = WiFiStreamService.connect(connection, (state) => {
      if (state.reconnecting) WiFiStreamService.disconnect();
    });
    sockets[0].emit('error', new Error('Connection refused'));

    await expect(connected).resolves.toBe(false);
    jest.advanceTimersByTime(60000);

    expect(sockets).toHaveLength(1);
    expect(WiFiStreamService.getIsReconnecting()).toBe(false);
  });

  it('does not reset the retry budget when an automatic retry connects', async () => {
    const stateChanges: Array<{
      connected: boolean;
      error: string | null;
      reconnecting?: boolean;
      retryAttempt?: number | null;
    }> = [];
    const connected = WiFiStreamService.connect(connection, (state) => {
      stateChanges.push(state);
    });

    sockets[0].emit('error', new Error('Connection refused'));
    jest.advanceTimersByTime(RECONNECT_DELAY_STEP_MS);
    sockets[1].emit('connect');
    await expect(connected).resolves.toBe(true);

    sockets[1].emit('close', true);
    expect(stateChanges[stateChanges.length - 1]).toMatchObject({
      connected: false,
      reconnecting: true,
      retryAttempt: 2,
    });
  });

  it('ignores a stale socket close after a newer connection succeeds', async () => {
    const oldStateChanges = jest.fn();
    const oldConnection = WiFiStreamService.connect(connection, oldStateChanges);
    const oldSocket = sockets[0];
    oldSocket.emit('connect');
    await expect(oldConnection).resolves.toBe(true);

    const newStateChanges = jest.fn();
    const newConnection = WiFiStreamService.connect(
      { host: '192.168.1.11', port: 8765 },
      newStateChanges
    );
    const newSocket = sockets[1];
    newSocket.emit('connect');
    await expect(newConnection).resolves.toBe(true);

    const newStateChangeCount = newStateChanges.mock.calls.length;
    oldSocket.emit('close', true);
    jest.advanceTimersByTime(60000);

    expect(WiFiStreamService.isConnected()).toBe(true);
    expect(newStateChanges).toHaveBeenCalledTimes(newStateChangeCount);
    expect(sockets).toHaveLength(2);
  });
});
