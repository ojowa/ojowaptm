import {
  AckTracker,
  decodeAudioAckMessage,
  encodeAudioMessage,
  AUDIO_WEBSOCKET_SUBPROTOCOL,
} from '../ObsProtocol';

describe('audio WebSocket subprotocol', () => {
  it('uses the versioned WebSocket subprotocol identifier', () => {
    expect(AUDIO_WEBSOCKET_SUBPROTOCOL).toBe('ojowaptm-audio-v1');
  });

  it('encodes sequence and PCM in one binary WebSocket message', () => {
    const message = encodeAudioMessage(0x12345678, new Int16Array([0x1234, -2]));
    expect(Array.from(message)).toEqual([
      0x78, 0x56, 0x34, 0x12, 0x34, 0x12, 0xfe, 0xff,
    ]);
  });

  it('rejects empty and oversized audio payloads', () => {
    expect(() => encodeAudioMessage(0, new Int16Array(0))).toThrow(/payload size/i);
    expect(() => encodeAudioMessage(0, new Int16Array(4097))).toThrow(/payload size/i);
  });

  it('decodes a four-byte binary acknowledgement', () => {
    const ack = new Uint8Array([0x78, 0x56, 0x34, 0x12]).buffer;
    expect(decodeAudioAckMessage(ack)).toBe(0x12345678);
    expect(() => decodeAudioAckMessage(new ArrayBuffer(3))).toThrow(/sequence number/i);
  });
});

describe('ACK round-trip tracking', () => {
  it('matches acknowledgements once and calculates RTT with the injected clock', () => {
    let now = 100;
    const tracker = new AckTracker(() => now);
    tracker.begin(17);
    now = 126.5;

    expect(tracker.acknowledge(17)).toBe(26.5);
    expect(tracker.acknowledge(17)).toBeNull();
    expect(tracker.acknowledge(99)).toBeNull();
  });
});
