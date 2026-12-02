import {
  AckTracker,
  encodeAudioFrame,
  encodeControlFrame,
  ObsFrameParser,
  ObsFrameType,
  OBS_HEADER_SIZE,
} from '../ObsProtocol';

describe('OBS protocol v1 encoding', () => {
  it('encodes an audio frame using the v1 golden wire bytes', () => {
    const frame = encodeAudioFrame(0x12345678, new Int16Array([0x1234, -2]));
    expect(Array.from(frame)).toEqual([
      0x4f, 0x50, 0x54, 0x4d, 1, 1, 24, 0,
      0x78, 0x56, 0x34, 0x12, 4, 0, 0, 0,
      0x80, 0xbb, 0, 0, 1, 0, 16, 0,
      0x34, 0x12, 0xfe, 0xff,
    ]);
  });

  it('encodes a ping control frame with an echoed sequence number', () => {
    const frame = encodeControlFrame(ObsFrameType.Ping, 42);
    expect(frame.length).toBe(OBS_HEADER_SIZE);
    expect(Array.from(frame.slice(0, 12))).toEqual([
      0x4f, 0x50, 0x54, 0x4d, 1, 2, 24, 0, 42, 0, 0, 0,
    ]);
    expect(Array.from(frame.slice(12))).toEqual(new Array(12).fill(0));
  });

  it('rejects empty and oversized audio payloads', () => {
    expect(() => encodeAudioFrame(0, new Int16Array(0))).toThrow(/payload size/i);
    expect(() => encodeAudioFrame(0, new Int16Array(4097))).toThrow(/payload size/i);
  });
});

describe('OBS response frame parsing', () => {
  it('parses fragmented and coalesced control responses', () => {
    const ack = encodeControlFrame(ObsFrameType.Ack, 7);
    const pong = encodeControlFrame(ObsFrameType.Pong, 8);
    const parser = new ObsFrameParser();

    parser.append(ack.slice(0, 9));
    expect(parser.next()).toBeNull();
    parser.append(ack.slice(9));
    parser.append(pong);
    expect(parser.next()).toEqual({
      type: ObsFrameType.Ack,
      sequence: 7,
      payload: new Uint8Array(0),
    });
    expect(parser.next()).toEqual({
      type: ObsFrameType.Pong,
      sequence: 8,
      payload: new Uint8Array(0),
    });
    expect(parser.next()).toBeNull();
  });

  it('rejects malformed or unexpected control fields', () => {
    const parser = new ObsFrameParser();
    const badVersion = encodeControlFrame(ObsFrameType.Ack, 1);
    badVersion[4] = 2;
    parser.append(badVersion);
    expect(() => parser.next()).toThrow(/version/i);

    const badPayload = encodeControlFrame(ObsFrameType.Ack, 1);
    new DataView(badPayload.buffer).setUint32(12, 1, true);
    const payloadParser = new ObsFrameParser();
    payloadParser.append(badPayload);
    expect(() => payloadParser.next()).toThrow(/control response/i);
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
