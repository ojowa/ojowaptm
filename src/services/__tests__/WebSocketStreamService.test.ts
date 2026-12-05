import {
  AUDIO_WEBSOCKET_SUBPROTOCOL,
  encodeAudioMessage,
} from '../ObsProtocol';
import {
  MAX_RECONNECT_ATTEMPTS,
  MAX_RECONNECT_DELAY_MS,
  RECONNECT_DELAY_STEP_MS,
  WebSocketStreamService,
} from '../WebSocketStreamService';
import { DEFAULT_AUDIO_CONFIG, type ObsConnection } from '../../types';

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readonly protocols: string | string[];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readyState = FakeWebSocket.CONNECTING;
  protocol = '';
  bufferedAmount = 0;
  sent: unknown[] = [];

  constructor(url: string, protocols: string | string[]) {
    this.url = url;
    this.protocols = protocols;
    FakeWebSocket.instances.push(this);
  }

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
  }

  triggerOpen(protocol?: string): void {
    this.readyState = FakeWebSocket.OPEN;
    this.protocol =
      protocol ??
      (typeof this.protocols === 'string' ? this.protocols : this.protocols[0]);
    this.onopen?.(new Event('open'));
  }

  triggerError(): void {
    this.onerror?.(new Event('error'));
  }

  triggerMessage(data: ArrayBuffer): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  triggerClose(reason = ''): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ reason } as CloseEvent);
  }
}

Object.defineProperty(globalThis, 'WebSocket', {
  configurable: true,
  value: FakeWebSocket,
});

const connection: ObsConnection = { host: '192.168.1.10', port: 4455, sourceId: 1 };
const sockets = FakeWebSocket.instances;

describe('WebSocketStreamService retry lifecycle', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    FakeWebSocket.instances.length = 0;
  });

  afterEach(() => {
    WebSocketStreamService.disconnect();
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('uses the audio endpoint and requires the versioned subprotocol', async () => {
    const connected = WebSocketStreamService.connect(connection, jest.fn());
    expect(sockets[0].url).toBe('ws://192.168.1.10:4455/audio?source=1');
    expect(sockets[0].protocols).toBe(AUDIO_WEBSOCKET_SUBPROTOCOL);

    sockets[0].triggerOpen();
    await expect(connected).resolves.toBe(true);
  });

  it('sends binary audio messages and enforces buffered backpressure', async () => {
    const onStateChange = jest.fn();
    const connected = WebSocketStreamService.connect(connection, onStateChange);
    sockets[0].triggerOpen();
    await expect(connected).resolves.toBe(true);

    const pcm = new Int16Array([0x1234, -2]);
    expect(WebSocketStreamService.sendPcm(DEFAULT_AUDIO_CONFIG, pcm)).toBe(true);
    expect(sockets[0].sent[0]).toEqual(encodeAudioMessage(0, pcm));

    sockets[0].bufferedAmount = 256 * 1024;
    expect(WebSocketStreamService.sendPcm(DEFAULT_AUDIO_CONFIG, pcm)).toBe(false);
    expect(onStateChange).toHaveBeenLastCalledWith({
      connected: true,
      error: 'Network send buffer is full; dropping new audio frames',
      errorType: 'network',
    });
  });

  it('caps retry attempts and reports exhaustion', async () => {
    const stateChanges: Array<{
      connected: boolean;
      error: string | null;
      reconnecting?: boolean;
      retryAttempt?: number | null;
      retryLimit?: number;
    }> = [];
    const connected = WebSocketStreamService.connect(connection, (state) => {
      stateChanges.push(state);
    });

    expect(sockets).toHaveLength(1);
    for (let retry = 0; retry <= MAX_RECONNECT_ATTEMPTS; retry += 1) {
      sockets[sockets.length - 1].triggerError();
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
    const connected = WebSocketStreamService.connect(connection, jest.fn());
    sockets[0].triggerError();

    WebSocketStreamService.disconnect();
    await expect(connected).resolves.toBe(false);
    jest.advanceTimersByTime(60000);

    expect(sockets).toHaveLength(1);
    expect(WebSocketStreamService.getIsReconnecting()).toBe(false);
  });

  it('does not leave a timer when a retry callback disconnects synchronously', async () => {
    const connected = WebSocketStreamService.connect(connection, (state) => {
      if (state.reconnecting) WebSocketStreamService.disconnect();
    });
    sockets[0].triggerError();

    await expect(connected).resolves.toBe(false);
    jest.advanceTimersByTime(60000);

    expect(sockets).toHaveLength(1);
    expect(WebSocketStreamService.getIsReconnecting()).toBe(false);
  });

  it('resets the retry budget after an automatic retry connects', async () => {
    const stateChanges: Array<{
      connected: boolean;
      error: string | null;
      reconnecting?: boolean;
      retryAttempt?: number | null;
    }> = [];
    const connected = WebSocketStreamService.connect(connection, (state) => {
      stateChanges.push(state);
    });

    sockets[0].triggerError();
    jest.advanceTimersByTime(RECONNECT_DELAY_STEP_MS);
    sockets[1].triggerOpen();
    await expect(connected).resolves.toBe(true);

    sockets[1].triggerClose('Connection lost');
    expect(stateChanges[stateChanges.length - 1]).toMatchObject({
      connected: false,
      reconnecting: true,
      retryAttempt: 1,
    });
  });

  it('ignores a stale socket close after a newer connection succeeds', async () => {
    const oldStateChanges = jest.fn();
    const oldConnection = WebSocketStreamService.connect(connection, oldStateChanges);
    const oldSocket = sockets[0];
    oldSocket.triggerOpen();
    await expect(oldConnection).resolves.toBe(true);

    const newStateChanges = jest.fn();
    const newConnection = WebSocketStreamService.connect(
      { host: '192.168.1.11', port: 4455, sourceId: 1 },
      newStateChanges
    );
    const newSocket = sockets[1];
    newSocket.triggerOpen();
    await expect(newConnection).resolves.toBe(true);

    const newStateChangeCount = newStateChanges.mock.calls.length;
    oldSocket.triggerClose('stale close');
    jest.advanceTimersByTime(60000);

    expect(WebSocketStreamService.isConnected()).toBe(true);
    expect(newStateChanges).toHaveBeenCalledTimes(newStateChangeCount);
    expect(sockets).toHaveLength(2);
  });

  it('tests reachability by awaiting an audio acknowledgement', async () => {
    const test = WebSocketStreamService.testConnection(connection);
    sockets[0].triggerOpen();
    expect(sockets[0].sent).toHaveLength(1);
    const acknowledgement = new ArrayBuffer(4);
    new DataView(acknowledgement).setUint32(0, 0x7ffffffe, true);
    sockets[0].triggerMessage(acknowledgement);

    await expect(test).resolves.toBeGreaterThanOrEqual(0);
    expect(sockets[0].url).toBe('ws://192.168.1.10:4455/audio?source=1');
  });

  it('rejects a test connection that does not negotiate the required protocol', async () => {
    const test = WebSocketStreamService.testConnection(connection);
    sockets[0].triggerOpen('other-protocol');

    await expect(test).rejects.toThrow(/required audio WebSocket subprotocol/i);
  });
});
