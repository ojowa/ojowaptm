export const OBS_PROTOCOL_VERSION = 1;
export const OBS_HEADER_SIZE = 24;
export const OBS_MAX_AUDIO_PAYLOAD_SIZE = 8192;
const MAX_BUFFERED_SIZE = 64 * 1024;
const AUDIO_SAMPLE_RATE = 48000;
const AUDIO_CHANNELS = 1;
const AUDIO_BIT_DEPTH = 16;
const MAGIC = [0x4f, 0x50, 0x54, 0x4d];

export enum ObsFrameType {
  Audio = 1,
  Ping = 2,
  Ack = 3,
  Pong = 4,
}

export interface ObsFrame {
  type: ObsFrameType;
  sequence: number;
  payload: Uint8Array;
}

export function encodeAudioFrame(sequence: number, pcm: Int16Array): Uint8Array {
  const payloadSize = pcm.length * 2;
  if (payloadSize === 0 || payloadSize > OBS_MAX_AUDIO_PAYLOAD_SIZE) {
    throw new Error(`Invalid PCM payload size: ${payloadSize}`);
  }

  const frame = new Uint8Array(OBS_HEADER_SIZE + payloadSize);
  writeHeader(frame, ObsFrameType.Audio, sequence, payloadSize);
  const view = new DataView(frame.buffer);
  for (let i = 0; i < pcm.length; i += 1) {
    view.setInt16(OBS_HEADER_SIZE + i * 2, pcm[i], true);
  }
  return frame;
}

export function encodeControlFrame(
  type: ObsFrameType.Ping | ObsFrameType.Ack | ObsFrameType.Pong,
  sequence: number
): Uint8Array {
  const frame = new Uint8Array(OBS_HEADER_SIZE);
  writeHeader(frame, type, sequence, 0);
  return frame;
}

function writeHeader(
  frame: Uint8Array,
  type: ObsFrameType,
  sequence: number,
  payloadSize: number
): void {
  frame.set(MAGIC, 0);
  const view = new DataView(frame.buffer, frame.byteOffset, OBS_HEADER_SIZE);
  view.setUint8(4, OBS_PROTOCOL_VERSION);
  view.setUint8(5, type);
  view.setUint16(6, OBS_HEADER_SIZE, true);
  view.setUint32(8, sequence >>> 0, true);
  view.setUint32(12, payloadSize, true);
  if (type === ObsFrameType.Audio) {
    view.setUint32(16, AUDIO_SAMPLE_RATE, true);
    view.setUint16(20, AUDIO_CHANNELS, true);
    view.setUint16(22, AUDIO_BIT_DEPTH, true);
  }
}

export class ObsFrameParser {
  private buffer = new Uint8Array(0);

  append(chunk: Uint8Array): void {
    if (chunk.length > MAX_BUFFERED_SIZE - this.buffer.length) {
      throw new Error('OBS response buffer exceeded its limit');
    }
    const combined = new Uint8Array(this.buffer.length + chunk.length);
    combined.set(this.buffer);
    combined.set(chunk, this.buffer.length);
    this.buffer = combined;
  }

  next(): ObsFrame | null {
    if (this.buffer.length < OBS_HEADER_SIZE) return null;

    const header = new DataView(
      this.buffer.buffer,
      this.buffer.byteOffset,
      OBS_HEADER_SIZE
    );
    if (MAGIC.some((byte, index) => this.buffer[index] !== byte)) {
      throw new Error('OBS response has invalid frame magic');
    }
    if (header.getUint8(4) !== OBS_PROTOCOL_VERSION) {
      throw new Error('OBS response uses an unsupported protocol version');
    }
    if (header.getUint16(6, true) !== OBS_HEADER_SIZE) {
      throw new Error('OBS response has an invalid header size');
    }

    const type = header.getUint8(5) as ObsFrameType;
    if (
      type !== ObsFrameType.Audio &&
      type !== ObsFrameType.Ping &&
      type !== ObsFrameType.Ack &&
      type !== ObsFrameType.Pong
    ) {
      throw new Error('OBS response has an unsupported frame type');
    }

    const sequence = header.getUint32(8, true);
    const payloadSize = header.getUint32(12, true);
    const sampleRate = header.getUint32(16, true);
    const channels = header.getUint16(20, true);
    const bitDepth = header.getUint16(22, true);
    if (payloadSize > OBS_MAX_AUDIO_PAYLOAD_SIZE) {
      throw new Error('OBS response payload exceeds the protocol limit');
    }
    if (type === ObsFrameType.Audio) {
      if (
        payloadSize === 0 ||
        payloadSize % 2 !== 0 ||
        sampleRate !== AUDIO_SAMPLE_RATE ||
        channels !== AUDIO_CHANNELS ||
        bitDepth !== AUDIO_BIT_DEPTH
      ) {
        throw new Error('OBS response contains an invalid audio frame');
      }
    } else if (payloadSize !== 0 || sampleRate !== 0 || channels !== 0 || bitDepth !== 0) {
      throw new Error('OBS control response contains audio fields or payload');
    }

    const frameSize = OBS_HEADER_SIZE + payloadSize;
    if (this.buffer.length < frameSize) return null;

    const frame: ObsFrame = {
      type,
      sequence,
      payload: this.buffer.slice(OBS_HEADER_SIZE, frameSize),
    };
    this.buffer = this.buffer.slice(frameSize);
    return frame;
  }
}

export class AckTracker {
  private readonly pending = new Map<number, number>();

  constructor(
    private readonly now: () => number,
    private readonly maxPending = 64
  ) {}

  begin(sequence: number): void {
    if (this.pending.size >= this.maxPending) {
      const oldest = this.pending.keys().next().value as number | undefined;
      if (oldest !== undefined) this.pending.delete(oldest);
    }
    this.pending.set(sequence >>> 0, this.now());
  }

  acknowledge(sequence: number): number | null {
    const key = sequence >>> 0;
    const sentAt = this.pending.get(key);
    if (sentAt === undefined) return null;
    this.pending.delete(key);
    return Math.max(0, this.now() - sentAt);
  }

  clear(): void {
    this.pending.clear();
  }
}

export function monotonicNowMs(): number {
  if (typeof globalThis.performance?.now !== 'function') {
    throw new Error('A monotonic performance clock is not available');
  }
  return globalThis.performance.now();
}
