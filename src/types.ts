/**
 * ojowaPTM — shared types
 */

export type AudioSource = 'mic' | 'jack' | 'default' | 'voice_communication' | 'voice_recognition' | 'camcorder';

export interface AudioConfig {
  sampleRate: number;      // 48000
  channels: number;        // 1 = mono
  format: 's16le';
  bitDepth: 16;
  chunkMs: number;         // 20ms chunks
  audioSource: AudioSource;
}

export type StreamErrorType = 'network' | 'audio' | 'config' | 'unknown';

export interface StreamMetrics {
  rttMs: number | null;
  lastAckAtMonotonicMs: number | null;
  phoneDroppedPackets: number | null;
  phoneQueuedPackets: number | null;
  pendingAcknowledgements: number | null;
}

export interface StreamState {
  isConnected: boolean;
  isStreaming: boolean;
  isConnecting: boolean;
  isStopping: boolean;
  isReconnecting: boolean;
  retryAttempt: number | null;
  retryLimit: number;
  isMuted: boolean;
  level: number;           // 0..1 RMS
  error: string | null;
  errorType: StreamErrorType | null;
  nativeError: string | null;
  obshost: string | null;
  obsport: number | null;
  lastConnectedIP: string | null;
  metrics: StreamMetrics;
}

export interface ObsConnection {
  host: string;
  port: number;
  sourceId: number;
}

export interface ObsServerInfo {
  ip: string;
  port: number;
  deviceName?: string;
}

export const DEFAULT_AUDIO_CONFIG: AudioConfig = {
  sampleRate: 48000,
  channels: 1,
  format: 's16le',
  bitDepth: 16,
  chunkMs: 20,
  audioSource: 'mic',
};

export const AUDIO_SOURCE_OPTIONS: { value: AudioSource; label: string }[] = [
  { value: 'mic', label: 'Built-in Mic' },
  { value: 'jack', label: 'Headset Jack / Wired Mic' },
  { value: 'default', label: 'Default' },
  { value: 'voice_communication', label: 'Voice Communication' },
  { value: 'voice_recognition', label: 'Voice Recognition' },
  { value: 'camcorder', label: 'Camcorder' },
];

export const DEFAULT_OBS_PORT = 4455;