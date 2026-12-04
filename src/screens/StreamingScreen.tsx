/**
 * StreamingScreen.tsx — ojowaPTM active streaming screen.
 * Shows real-time meters, OBS round-trip time, and stop/mute controls.
 */

import React, { useEffect, useCallback, useState } from 'react';
import {
  StyleSheet,
  Text,
  View,
  TouchableOpacity,
  Switch,
  ScrollView,
  StatusBar,
} from 'react-native';
import type { AudioSource, ObsConnection, StreamState } from '../types';
import { AUDIO_SOURCE_OPTIONS } from '../types';
import { monotonicNowMs } from '../services/ObsProtocol';

type StreamingScreenProps = {
  connection: ObsConnection;
  state: StreamState;
  ultraLowLatency: boolean;
  phoneIp: string;
  onStop: () => void;
  onToggleMute: () => void;
  onToggleUltraLowLatency: (value: boolean) => void;
  onUpdateAudioSource: (source: AudioSource) => void;
  audioSource: AudioSource;
};

const RTT_STALE_AFTER_MS = 2000;

export default function StreamingScreen({
  connection,
  state,
  ultraLowLatency,
  phoneIp,
  onStop,
  onToggleMute,
  onToggleUltraLowLatency,
  onUpdateAudioSource,
  audioSource,
}: StreamingScreenProps) {
  const [now, setNow] = useState(monotonicNowMs());
  const levelWidth = `${state.level * 100}%` as `${number}%`;
  const rttMs = state.metrics.rttMs;
  const lastAckAtMs = state.metrics.lastAckAtMonotonicMs;
  const lastAckAgeMs = lastAckAtMs === null ? null : Math.max(0, now - lastAckAtMs);
  const hasFreshRtt = state.isConnected
    && rttMs !== null
    && lastAckAgeMs !== null
    && lastAckAgeMs <= RTT_STALE_AFTER_MS;
  const rttWidth = `${hasFreshRtt ? Math.min((rttMs ?? 0) / 100, 1) * 100 : 0}%` as `${number}%`;
  const handleStop = useCallback(() => {
    onStop();
  }, [onStop]);

  useEffect(() => {
    const timer = setInterval(() => setNow(monotonicNowMs()), 500);
    return () => clearInterval(timer);
  }, []);

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <StatusBar barStyle="light-content" />

      {/* Header */}
      <View style={styles.header}>
        <Text style={styles.title}>ojowaPTM</Text>
        <Text style={styles.subtitle}>Streaming to OBS</Text>
      </View>

      {/* Connection Status */}
      <View style={styles.card}>
        <View style={styles.statusRow}>
          <Text style={styles.sectionTitle}>Connection</Text>
          <View style={[styles.statusBadge, state.isConnected ? styles.statusStreaming : styles.statusConnecting]}>
            <Text style={styles.statusText}>
              {state.isConnected
                ? 'STREAMING'
                : state.isReconnecting
                  ? `RECONNECTING ${state.retryAttempt ?? 0}/${state.retryLimit}`
                  : 'DISCONNECTED'}
            </Text>
          </View>
        </View>
        <View style={styles.infoRow}>
          <Text style={styles.infoLabel}>OBS PC</Text>
          <Text style={styles.infoValue}>{connection.host}:{connection.port}</Text>
        </View>
        <View style={styles.infoRow}>
          <Text style={styles.infoLabel}>Your Phone IP</Text>
          <Text style={styles.infoValue}>{phoneIp || '—'}</Text>
        </View>
      </View>

      {/* Main Controls */}
      <View style={styles.controls}>
        <TouchableOpacity
          style={[styles.button, styles.buttonLive]}
          onPress={handleStop}
          disabled={state.isStopping}
        >
          <Text style={styles.buttonText}>STOP STREAMING</Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={styles.muteButton}
          onPress={onToggleMute}
          disabled={!state.isConnected || state.isStopping}
        >
          <Text style={[styles.muteText, state.isMuted && styles.muteTextActive]}>
            {state.isMuted ? 'UNMUTE' : 'MUTE MIC'}
          </Text>
        </TouchableOpacity>
      </View>

      {/* Meters */}
      <View style={styles.meterCard}>
        <View style={styles.meterHeader}>
          <Text style={styles.sectionTitle}>Mic Level</Text>
          <Text style={styles.levelText}>{Math.round(state.level * 100)}%</Text>
        </View>
        <View style={styles.meterTrack}>
          <View style={[styles.meterFill, { width: levelWidth }]} />
        </View>
      </View>

      <View style={styles.meterCard}>
        <View style={styles.meterHeader}>
          <Text style={styles.sectionTitle}>Transport ACK RTT</Text>
          <Text style={styles.levelText}>
            {rttMs === null ? '—' : `${rttMs.toFixed(1)} ms${hasFreshRtt ? '' : ' · stale'}`}
          </Text>
        </View>
        <View style={styles.meterTrack}>
          <View
            style={[
              styles.meterFill,
              { width: rttWidth },
            ]}
          />
        </View>
        <Text style={styles.latencyDetail}>
          {lastAckAgeMs === null
            ? 'Waiting for the first OBS acknowledgement.'
            : hasFreshRtt
              ? `Time from sending a packet to its ACK; it does not measure playback. Last ACK ${Math.round(lastAckAgeMs)} ms ago.`
              : `No OBS acknowledgement for ${Math.round(lastAckAgeMs)} ms. RTT is stale.`}
        </Text>
      </View>

      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Phone transport diagnostics</Text>
        <View style={styles.infoRow}>
          <Text style={styles.infoLabel}>Queued packets</Text>
          <Text style={styles.infoValue}>{state.metrics.phoneQueuedPackets ?? '—'}</Text>
        </View>
        <View style={styles.infoRow}>
          <Text style={styles.infoLabel}>Pending ACKs</Text>
          <Text style={styles.infoValue}>{state.metrics.pendingAcknowledgements ?? '—'}</Text>
        </View>
        <View style={styles.infoRow}>
          <Text style={styles.infoLabel}>Dropped packets</Text>
          <Text style={styles.infoValue}>{state.metrics.phoneDroppedPackets ?? '—'}</Text>
        </View>
        <Text style={styles.helpText}>
          {ultraLowLatency
            ? 'OBS receive queue depth and dropped packets are shown in the plugin source properties.'
            : 'Phone queue metrics require Ultra-Low Latency mode. OBS queue depth and drops are shown in the plugin source properties.'}
        </Text>
      </View>

      {/* Settings while streaming */}
      <View style={styles.card}>
        <View style={styles.toggleRow}>
          <Text style={styles.sectionTitle}>Ultra-Low Latency</Text>
          <Switch
            value={ultraLowLatency}
            onValueChange={onToggleUltraLowLatency}
            disabled={true}
            thumbColor={ultraLowLatency ? '#30d158' : '#8e93a0'}
            trackColor={{ false: '#212833', true: '#1a3d2e' }}
          />
        </View>
        <Text style={styles.helpText}>
          {ultraLowLatency ? 'Native audio capture path' : 'Standard JavaScript audio bridge'}
        </Text>
      </View>

      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Audio Source</Text>
        <View style={styles.sourceRow}>
          {AUDIO_SOURCE_OPTIONS.map(({ value: source, label }) => (
            <TouchableOpacity
              key={source}
              style={[styles.sourceButton, audioSource === source ? styles.sourceButtonActive : null]}
              onPress={() => onUpdateAudioSource(source)}
            >
              <Text style={[styles.sourceText, audioSource === source ? styles.sourceTextActive : null]}>
                {label}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      </View>

      {state.error && (
        <View style={styles.warningCard}>
          <Text style={styles.warningText}>{state.error}</Text>
        </View>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#0b0d12',
  },
  content: {
    padding: 20,
    paddingBottom: 40,
  },
  header: {
    alignItems: 'center',
    marginBottom: 24,
  },
  title: {
    fontSize: 34,
    fontWeight: '800',
    color: '#ffffff',
    letterSpacing: -1,
  },
  subtitle: {
    fontSize: 15,
    color: '#8e93a0',
    marginTop: 6,
  },
  card: {
    backgroundColor: '#161b22',
    borderRadius: 16,
    padding: 18,
    marginBottom: 16,
    borderWidth: 1,
    borderColor: '#212833',
  },
  statusRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 12,
  },
  statusBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 20,
  },
  statusStreaming: {
    backgroundColor: '#1a3d2e',
    borderWidth: 1,
    borderColor: '#30d158',
  },
  statusConnecting: {
    backgroundColor: '#3d321a',
    borderWidth: 1,
    borderColor: '#ff9f0a',
  },
  statusText: {
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 0.5,
  },
  infoRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 8,
  },
  infoLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: '#8e93a0',
    textTransform: 'uppercase',
    letterSpacing: 1,
  },
  infoValue: {
    fontSize: 16,
    fontWeight: '700',
    color: '#c9d1d9',
    fontFamily: 'monospace',
  },
  controls: {
    flexDirection: 'row',
    gap: 12,
    marginBottom: 24,
  },
  button: {
    flex: 1,
    borderRadius: 16,
    paddingVertical: 18,
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'center',
  },
  buttonLive: {
    backgroundColor: '#ff453a',
  },
  buttonText: {
    color: '#fff',
    fontSize: 17,
    fontWeight: '700',
  },
  muteButton: {
    width: 70,
    backgroundColor: '#30363d',
    borderRadius: 14,
    paddingVertical: 16,
    alignItems: 'center',
  },
  muteText: {
    color: '#c9d1d9',
    fontSize: 12,
    fontWeight: '700',
  },
  muteTextActive: {
    color: '#30d158',
  },
  meterCard: {
    backgroundColor: '#161b22',
    borderRadius: 16,
    padding: 18,
    marginBottom: 16,
    borderWidth: 1,
    borderColor: '#212833',
  },
  meterHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 8,
  },
  meterTrack: {
    width: '100%',
    height: 12,
    backgroundColor: '#212833',
    borderRadius: 6,
    overflow: 'hidden',
  },
  meterFill: {
    height: '100%',
    backgroundColor: '#30d158',
    width: '0%',
  },
  levelText: {
    fontSize: 14,
    fontWeight: '700',
    color: '#c9d1d9',
  },
  latencyDetail: {
    fontSize: 11,
    color: '#8e93a0',
    marginTop: 6,
  },
  warningCard: {
    backgroundColor: '#3d321a',
    borderRadius: 12,
    padding: 14,
    marginBottom: 16,
    borderWidth: 1,
    borderColor: '#ff9f0a',
  },
  warningText: {
    color: '#ffd60a',
    fontSize: 13,
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: '700',
    color: '#8e93a0',
    textTransform: 'uppercase',
    letterSpacing: 1,
  },
  toggleRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  helpText: {
    fontSize: 11,
    color: '#8e93a0',
    marginTop: 4,
  },
  sourceRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  sourceButton: {
    backgroundColor: '#212833',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderWidth: 1,
    borderColor: '#30363d',
  },
  sourceButtonActive: {
    backgroundColor: '#0a84ff',
    borderColor: '#0a84ff',
  },
  sourceText: {
    color: '#8e93a0',
    fontSize: 12,
    fontWeight: '600',
  },
  sourceTextActive: {
    color: '#ffffff',
  },
});
