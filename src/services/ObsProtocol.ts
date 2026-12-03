export const AUDIO_WEBSOCKET_SUBPROTOCOL = 'ojowaptm-audio-v1';
export const OBS_MAX_AUDIO_PAYLOAD_SIZE = 8192;
const SEQUENCE_SIZE = 4;

export function encodeAudioMessage(sequence: number, pcm: Int16Array): Uint8Array {
  const payloadSize = pcm.length * 2;
  if (payloadSize === 0 || payloadSize > OBS_MAX_AUDIO_PAYLOAD_SIZE) {
    throw new Error(`Invalid PCM payload size: ${payloadSize}`);
  }

  const message = new Uint8Array(SEQUENCE_SIZE + payloadSize);
  const view = new DataView(message.buffer);
  view.setUint32(0, sequence >>> 0, true);
  for (let i = 0; i < pcm.length; i += 1) {
    view.setInt16(SEQUENCE_SIZE + i * 2, pcm[i], true);
  }
  return message;
}

export function decodeAudioAckMessage(message: ArrayBuffer): number {
  if (message.byteLength !== SEQUENCE_SIZE) {
    throw new Error('OBS audio acknowledgement must contain one sequence number');
  }
  return new DataView(message).getUint32(0, true);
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
