/**
 * ojowaPTM — shared types
 */

export type AudioSource = 'mic' | 'jack';

export interface AudioConfig {
  sampleRate: number;      // 48000
  channels: number;        // 1 = mono
  format: 's16le';
  bitDepth: 16;
  chunkMs: number;         // 20ms chunks
  audioSource: AudioSource;
}

export type ConnectionErrorType = 'network' | 'audio' | 'config' | 'unknown';

export interface ConnectionMetrics {
  rttMs: number | null;
  lastAckAtMonotonicMs: number | null;
  phoneDroppedPackets: number | null;
  phoneQueuedPackets: number | null;
  pendingAcknowledgements: number | null;
}

export interface ConnectionState {
  isConnected: boolean;
  isActive: boolean;
  isConnecting: boolean;
  isStopping: boolean;
  isReconnecting: boolean;
  retryAttempt: number | null;
  retryLimit: number;
  isMuted: boolean;
  level: number;           // 0..1 RMS
  error: string | null;
  errorType: ConnectionErrorType | null;
  nativeError: string | null;
  obshost: string | null;
  obsport: number | null;
  lastConnectedIP: string | null;
  metrics: ConnectionMetrics;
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
];

export const DEFAULT_OBS_PORT = 4455;