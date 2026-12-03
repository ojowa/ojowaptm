/**
 * HomeScreen.tsx — ojowaPTM main screen.
 * Phone as Mic: connect to OBS and stream your Android microphone over WiFi.
 */

import React, { useEffect, useState, useCallback, useRef } from 'react';
import {
  StyleSheet,
  Text,
  View,
  TouchableOpacity,
  Switch,
  ScrollView,
  TextInput,
  ActivityIndicator,
  Alert,
  StatusBar,
  Platform,
  PermissionsAndroid,
  NativeModules,
  NativeEventEmitter,
} from 'react-native';
import { AudioCaptureService } from '../services/AudioCaptureService';
import { monotonicNowMs } from '../services/ObsProtocol';
import {
  MAX_RECONNECT_ATTEMPTS,
  WebSocketStreamService,
} from '../services/WebSocketStreamService';
import { UltraLowLatencyStreamService } from '../services/UltraLowLatencyStreamService';
import StreamingScreen from './StreamingScreen';
import { Logger } from '../utils/Logger';
import type {
  AudioConfig,
  AudioSource,
  ObsConnection,
  StreamState,
  ObsServerInfo,
  StreamErrorType,
  StreamMetrics,
} from '../types';
import { DEFAULT_AUDIO_CONFIG, DEFAULT_OBS_PORT, DEFAULT_DISCOVERY_PORT, AUDIO_SOURCE_OPTIONS } from '../types';
import { baseStyles, buttonVariantStyles, statusBadgeStyles } from '../styles/common';

const DISCOVERY_TIMEOUT_MS = 4000;
const DISCOVERY_CLIENT_TIMEOUT_MS = DISCOVERY_TIMEOUT_MS + 2000;
const METRICS_UI_INTERVAL_MS = 250;

const EMPTY_METRICS: StreamMetrics = { rttMs: null, lastAckAtMonotonicMs: null };

type StreamStopReason = {
  message: string;
  errorType?: StreamErrorType | null;
  nativeError?: string | null;
};

type TransportState = {
  connected: boolean;
  error: string | null;
  errorType?: StreamErrorType | null;
  nativeError?: string | null;
  lastRttMs?: number | null;
  level?: number;
  reconnecting?: boolean;
  retryAttempt?: number | null;
  retryLimit?: number;
};

type DiscoveryResult = {
  scanId: number;
  foundCount: number;
  malformedCount: number;
  error: string | null;
};

type DiscoverySession = {
  id: number;
  timeout: ReturnType<typeof setTimeout> | null;
  subscriptions: Array<{ remove(): void }>;
};

const { ObsDiscovery } = NativeModules as {
  ObsDiscovery?: {
    startDiscovery(scanId: number): void;
    stopDiscovery(scanId: number): void;
  }
};

const discoveryEmitter = ObsDiscovery ? new NativeEventEmitter(ObsDiscovery as any) : null;

const useKeepAwake = (enabled: boolean) => {
  const wakeLockRef = useRef<any>(null);
  useEffect(() => {
    if (Platform.OS === 'android' && enabled) {
      const PowerManager = require('react-native').NativeModules.PowerManager;
      if (PowerManager && PowerManager.acquireWakeLock) {
        PowerManager.acquireWakeLock();
        wakeLockRef.current = true;
      }
    }
    return () => {
      if (wakeLockRef.current) {
        const PowerManager = require('react-native').NativeModules.PowerManager;
        if (PowerManager && PowerManager.releaseWakeLock) {
          PowerManager.releaseWakeLock();
          wakeLockRef.current = null;
        }
      }
    };
  }, [enabled]);
};

const getIpAddress = async (): Promise<string> => {
  if (Platform.OS === 'android') {
    const NetworkInfo = require('react-native').NativeModules.NetworkInfo;
    if (NetworkInfo && NetworkInfo.getIpAddress) {
      return await NetworkInfo.getIpAddress();
    }
  }
  return 'unknown';
};

// Check if two IPs are likely on different /24 subnets
const isDifferentSubnet = (ip1: string, ip2: string): boolean => {
  const parts1 = ip1.split('.');
  const parts2 = ip2.split('.');
  if (parts1.length !== 4 || parts2.length !== 4) return false;
  return parts1[0] !== parts2[0] || parts1[1] !== parts2[1] || parts1[2] !== parts2[2];
};

const isValidIpv4Address = (address: string): boolean => {
  const parts = address.split('.');
  return parts.length === 4 && parts.every((part) => {
    if (!/^\d+$/.test(part)) return false;
    const octet = Number(part);
    return octet >= 0 && octet <= 255;
  });
};

export default function HomeScreen() {
  const [config, setConfig] = useState<AudioConfig>(DEFAULT_AUDIO_CONFIG);
  const [connection, setConnection] = useState<ObsConnection>({
    host: '',
    port: DEFAULT_OBS_PORT,
  });
  const [state, setState] = useState<StreamState>({
    isConnected: false,
    isStreaming: false,
    isConnecting: false,
    isStopping: false,
    isReconnecting: false,
    retryAttempt: null,
    retryLimit: MAX_RECONNECT_ATTEMPTS,
    isMuted: false,
    level: 0,
    error: null,
    errorType: null,
    nativeError: null,
    obshost: null,
    obsport: null,
    lastConnectedIP: null,
    metrics: EMPTY_METRICS,
  });
  const [ipAddress, setIpAddress] = useState<string>('');
  const [audioSource, setAudioSource] = useState<AudioSource>('mic');
  const [ultraLowLatency, setUltraLowLatency] = useState<boolean>(false);
  const [isTestingConnection, setIsTestingConnection] = useState(false);
  const [discoveredServers, setDiscoveredServers] = useState<ObsServerInfo[]>([]);
  const [isDiscovering, setIsDiscovering] = useState(false);
  const discoverySessionRef = useRef<DiscoverySession | null>(null);
  const nextDiscoveryScanIdRef = useRef(0);
  const mountedRef = useRef(true);
  const operationRef = useRef(0);
  const stopPromiseRef = useRef<Promise<void> | null>(null);
  const isMutedRef = useRef(false);
  const metricsRef = useRef<StreamMetrics>(EMPTY_METRICS);
  const lastMetricsRenderAtRef = useRef(0);
  const metricsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearMetrics = useCallback(() => {
    metricsRef.current = EMPTY_METRICS;
    lastMetricsRenderAtRef.current = 0;
    if (metricsTimerRef.current) clearTimeout(metricsTimerRef.current);
    metricsTimerRef.current = null;
  }, []);

  const updateMetrics = useCallback((rttMs: number, operation: number) => {
    metricsRef.current = { rttMs, lastAckAtMonotonicMs: monotonicNowMs() };
    const now = monotonicNowMs();
    const elapsed = now - lastMetricsRenderAtRef.current;
    const flush = () => {
      metricsTimerRef.current = null;
      if (!mountedRef.current || operationRef.current !== operation) return;
      lastMetricsRenderAtRef.current = monotonicNowMs();
      setState((prev) => ({ ...prev, metrics: metricsRef.current }));
    };

    if (elapsed >= METRICS_UI_INTERVAL_MS) {
      if (metricsTimerRef.current) clearTimeout(metricsTimerRef.current);
      flush();
    } else if (!metricsTimerRef.current) {
      metricsTimerRef.current = setTimeout(flush, METRICS_UI_INTERVAL_MS - elapsed);
    }
  }, []);

  const stopStream = useCallback((reason?: StreamStopReason): Promise<void> => {
    if (stopPromiseRef.current) return stopPromiseRef.current;

    operationRef.current += 1;
    clearMetrics();
    isMutedRef.current = false;
    if (mountedRef.current) {
      setState((prev) => ({
        ...prev,
        isConnected: false,
        isStreaming: false,
        isConnecting: false,
        isStopping: true,
        isReconnecting: false,
        retryAttempt: null,
        isMuted: false,
        level: 0,
        metrics: EMPTY_METRICS,
        error: reason?.message ?? null,
        errorType: reason?.errorType ?? null,
        nativeError: reason?.nativeError ?? null,
      }));
    }

    const cleanupErrors: string[] = [];
    const task = Promise.resolve().then(async () => {
      try {
        await AudioCaptureService.stopCapture();
      } catch (error) {
        cleanupErrors.push(error instanceof Error ? error.message : String(error));
      }
      try {
        WebSocketStreamService.disconnect();
      } catch (error) {
        cleanupErrors.push(error instanceof Error ? error.message : String(error));
      }
      try {
        const stopped = await UltraLowLatencyStreamService.disconnect();
        if (!stopped) cleanupErrors.push('Native audio workers did not stop cleanly');
      } catch (error) {
        cleanupErrors.push(error instanceof Error ? error.message : String(error));
      }

      if (mountedRef.current) {
        const cleanupMessage = cleanupErrors.length > 0
          ? `Stream cleanup failed: ${cleanupErrors.join('; ')}`
          : null;
        setState((prev) => ({
          ...prev,
          isConnected: false,
          isStreaming: false,
          isConnecting: false,
          isStopping: false,
          isMuted: false,
          level: 0,
          metrics: EMPTY_METRICS,
          error: cleanupMessage ?? reason?.message ?? null,
          errorType: reason?.errorType ?? (cleanupMessage ? 'unknown' : null),
          nativeError: reason?.nativeError ?? (cleanupMessage ?? null),
        }));
      }
    }).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      Logger.error('Unexpected stream cleanup failure:', error);
      if (mountedRef.current) {
        setState((prev) => ({
          ...prev,
          isConnected: false,
          isStreaming: false,
          isConnecting: false,
          isStopping: false,
          isMuted: false,
          level: 0,
          metrics: EMPTY_METRICS,
          error: `Stream cleanup failed: ${message}`,
          errorType: 'unknown',
          nativeError: message,
        }));
      }
    });
    stopPromiseRef.current = task;
    void task.then(() => {
      if (stopPromiseRef.current === task) stopPromiseRef.current = null;
    });
    return task;
  }, [clearMetrics]);

  const toggleMute = useCallback(() => {
    const newMuted = !isMutedRef.current;
    try {
      if (ultraLowLatency) UltraLowLatencyStreamService.setMuted(newMuted);
      isMutedRef.current = newMuted;
      setState((prev) => ({ ...prev, isMuted: newMuted, level: newMuted ? 0 : prev.level }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      void stopStream({ message, errorType: 'audio' });
    }
  }, [stopStream, ultraLowLatency]);

  // T13: Reconnect UX helpers
  const getConnectionBadgeStyle = () => {
    if (state.isStopping) return styles.statusConnecting;
    if (state.isReconnecting) return styles.statusConnecting;
    if (state.isConnected) return styles.statusConnected;
    if (state.isConnecting) return styles.statusConnecting;
    if (WebSocketStreamService.getIsReconnecting()) return styles.statusConnecting;
    return styles.statusIdle;
  };

  const getConnectionStatusText = () => {
    if (state.isStopping) return 'STOPPING…';
    if (state.isReconnecting) {
      return `RECONNECTING (${state.retryAttempt ?? 0}/${state.retryLimit})…`;
    }
    if (state.isConnected) return 'CONNECTED';
    if (state.isConnecting) return 'CONNECTING…';
    if (WebSocketStreamService.getIsReconnecting()) return 'RECONNECTING…';
    return 'DISCONNECTED';
  };

  const updateHost = (text: string) => {
    setConnection((prev) => ({ ...prev, host: text }));
  };

  const updatePort = (text: string) => {
    const p = parseInt(text, 10) || DEFAULT_OBS_PORT;
    const port = Math.min(Math.max(p, 1024), 65535);
    setConnection((prev) => ({ ...prev, port }));
  };

  const updateAudioSource = async (source: AudioSource) => {
    if (state.isStreaming && ultraLowLatency) {
      Alert.alert(
        'Stop stream to change source',
        'The low-latency audio source can only be changed before starting a stream.'
      );
      return;
    }
    try {
      if (AudioCaptureService.isCapturing()) {
        await AudioCaptureService.setAudioSource(source);
      }
      setAudioSource(source);
      setConfig((prev) => ({ ...prev, audioSource: source }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      Alert.alert('Audio source change failed', message);
      if (state.isStreaming) void stopStream({ message, errorType: 'audio' });
    }
  };

  const handleStateChange = useCallback(
    ({
      connected,
      error,
      errorType,
      nativeError,
      lastRttMs,
      level,
      reconnecting,
      retryAttempt,
      retryLimit,
    }: TransportState, operation: number) => {
      if (!mountedRef.current || operationRef.current !== operation) return;
      if (!connected) {
        if (reconnecting) {
          clearMetrics();
          setState((prev) => ({
            ...prev,
            isConnected: false,
            isReconnecting: true,
            retryAttempt: retryAttempt ?? prev.retryAttempt,
            retryLimit: retryLimit ?? prev.retryLimit,
            metrics: EMPTY_METRICS,
            error,
            errorType: errorType ?? null,
            nativeError: nativeError ?? null,
          }));
          return;
        }
        if (stopPromiseRef.current) return;
        void stopStream({
          message: error ?? 'Connection to OBS was lost.',
          errorType: errorType ?? 'network',
          nativeError,
        });
        return;
      }

      setState((prev) => ({
        ...prev,
        isConnected: true,
        isReconnecting: false,
        retryAttempt: null,
        retryLimit: retryLimit ?? prev.retryLimit,
        error,
        errorType: errorType ?? null,
        nativeError: nativeError ?? null,
        lastConnectedIP: connection.host,
        level: typeof level === 'number' && Number.isFinite(level)
          ? (prev.isMuted ? 0 : Math.min(1, Math.max(0, level)))
          : prev.level,
      }));
      if (typeof lastRttMs === 'number' && Number.isFinite(lastRttMs)) {
        updateMetrics(lastRttMs, operation);
      }
    },
    [clearMetrics, connection.host, stopStream, updateMetrics]
  );

  const toggleStream = async () => {
    if (isTestingConnection) return;
    if (state.isConnecting) {
      await stopStream();
      return;
    }
    if (state.isStreaming) {
      await stopStream();
      return;
    }
    if (state.isStopping) return;
    if (!connection.host) {
      Alert.alert('Enter OBS IP', 'Please type the IP address of the PC running OBS.');
      return;
    }

    const operation = ++operationRef.current;
    clearMetrics();
    setState((prev) => ({
      ...prev,
      error: null,
      errorType: null,
      nativeError: null,
      isConnecting: true,
      isStreaming: false,
      isStopping: false,
      isReconnecting: false,
      retryAttempt: null,
      retryLimit: MAX_RECONNECT_ATTEMPTS,
      metrics: EMPTY_METRICS,
    }));

    try {
      if (Platform.OS === 'android') {
        const granted = await PermissionsAndroid.request(
          PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
          {
            title: 'Microphone Permission',
            message: 'ojowaPTM needs access to your microphone to stream audio to OBS.',
            buttonNeutral: 'Ask Me Later',
            buttonNegative: 'Cancel',
            buttonPositive: 'OK',
          }
        );
        if (granted !== PermissionsAndroid.RESULTS.GRANTED) {
          throw Object.assign(new Error('Microphone permission is required to stream audio.'), {
            errorType: 'audio' as StreamErrorType,
          });
        }
      }

      if (!mountedRef.current || operationRef.current !== operation) return;
      const onTransportState = (next: TransportState) => handleStateChange(next, operation);

      if (ultraLowLatency) {
        UltraLowLatencyStreamService.setMuted(isMutedRef.current);
        const connected = await UltraLowLatencyStreamService.connect(
          connection,
          audioSource,
          onTransportState
        );
        if (!mountedRef.current || operationRef.current !== operation) return;
        if (!connected) throw new Error('Failed to start ultra-low latency mode.');
      } else {
        const connected = await WebSocketStreamService.connect(connection, onTransportState);
        if (!mountedRef.current || operationRef.current !== operation) return;
        if (!connected) throw new Error('Failed to connect to OBS. Check IP and port.');

        const started = await AudioCaptureService.startCapture(
          config,
          (pcm) => {
            if (!mountedRef.current || operationRef.current !== operation) return;
            if (isMutedRef.current) pcm.fill(0);
            if (WebSocketStreamService.isConnected()) WebSocketStreamService.sendPcm(config, pcm);
          },
          (level) => {
            if (!mountedRef.current || operationRef.current !== operation) return;
            setState((prev) => ({ ...prev, level: isMutedRef.current ? 0 : level }));
          },
          (message, errorType) => {
            if (!mountedRef.current || operationRef.current !== operation) return;
            void stopStream({ message, errorType });
          }
        );
        if (!mountedRef.current || operationRef.current !== operation) return;
        if (!started) throw new Error('Failed to start microphone capture.');
      }

      setState((prev) => ({
        ...prev,
        isConnected: true,
        isStreaming: true,
        isConnecting: false,
        isReconnecting: false,
        retryAttempt: null,
      }));
    } catch (error) {
      if (mountedRef.current && operationRef.current === operation) {
        const message = error instanceof Error ? error.message : String(error);
        const errorType = error instanceof Error && 'errorType' in error
          && (error.errorType === 'network' || error.errorType === 'audio'
            || error.errorType === 'config' || error.errorType === 'unknown')
          ? error.errorType
          : 'unknown';
        await stopStream({ message, errorType });
      }
    } finally {
      if (mountedRef.current && operationRef.current === operation) {
        setState((prev) => ({ ...prev, isConnecting: false }));
      }
    }
  };

  const cancelDiscovery = useCallback((scanId?: number) => {
    const scan = discoverySessionRef.current;
    if (!scan || (scanId !== undefined && scan.id !== scanId)) return;

    discoverySessionRef.current = null;
    if (scan.timeout !== null) clearTimeout(scan.timeout);
    scan.subscriptions.forEach((subscription) => subscription.remove());
    if (ObsDiscovery) {
      try {
        ObsDiscovery.stopDiscovery(scan.id);
      } catch (error) {
        Logger.error('Could not cancel OBS discovery scan:', error);
      }
    }
    if (mountedRef.current) setIsDiscovering(false);
  }, []);

  const finishDiscovery = useCallback((result: DiscoveryResult) => {
    const scan = discoverySessionRef.current;
    if (!scan || scan.id !== result.scanId) return;

    discoverySessionRef.current = null;
    if (scan.timeout !== null) clearTimeout(scan.timeout);
    scan.subscriptions.forEach((subscription) => subscription.remove());
    if (ObsDiscovery) {
      try {
        ObsDiscovery.stopDiscovery(scan.id);
      } catch (error) {
        Logger.error('Could not finalize OBS discovery scan:', error);
      }
    }
    if (mountedRef.current) setIsDiscovering(false);
    if (!mountedRef.current) return;

    if (result.error) {
      Alert.alert('OBS Discovery Failed', result.error);
    } else if (result.foundCount === 0 && result.malformedCount > 0) {
      Alert.alert(
        'Invalid OBS Discovery Response',
        'A response was received but its format or WebSocket port was invalid. Update or reconfigure the ojowaPTM OBS plugin.'
      );
    } else if (result.foundCount === 0) {
      Alert.alert(
        'No OBS Server Found',
        'No listener responded. Add the ojowaPTM source in OBS, confirm both devices are on the same network, and allow UDP discovery and the configured WebSocket port through the firewall.'
      );
    }
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const ip = await getIpAddress();
        if (mountedRef.current) setIpAddress(ip);
      } catch {
        if (mountedRef.current) setIpAddress('unknown');
      }
    })();
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      void stopStream();
      cancelDiscovery();
    };
  }, [cancelDiscovery, stopStream]);

  useEffect(() => {
    if (
      discoveredServers.length === 1 &&
      connection.host === '' &&
      state.lastConnectedIP === null
    ) {
      const server = discoveredServers[0];
      setConnection((prev) => ({ ...prev, host: server.ip, port: server.port }));
      Alert.alert(
        'OBS Found',
        `Found OBS at ${server.ip}:${server.port}.\nTap START STREAMING to begin.`,
        [{ text: 'OK' }]
      );
    }
  }, [discoveredServers, connection.host, state.lastConnectedIP]);

  const testConnection = async () => {
    if (isTestingConnection || state.isConnecting || state.isStopping) return;
    if (!connection.host) {
      Alert.alert('Enter OBS IP', 'Please type the IP address of the PC running OBS.');
      return;
    }
    setIsTestingConnection(true);
    setState((prev) => ({ ...prev, isConnecting: true }));
    try {
      const rttMs = await WebSocketStreamService.testConnection(connection);
      Alert.alert('Connection Test', `OBS responded in ${rttMs.toFixed(1)} ms round-trip time.`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      Logger.error('Connection test error:', message);
      Alert.alert('Connection Test Failed', message);
    } finally {
      if (mountedRef.current) {
        setIsTestingConnection(false);
        setState((prev) => ({ ...prev, isConnecting: false }));
      }
    }
  };

  const discoverObsServers = useCallback(() => {
    if (!ObsDiscovery || !discoveryEmitter) {
      Alert.alert('OBS Discovery Unavailable', 'The native discovery service is not available.');
      return;
    }

    if (discoverySessionRef.current) {
      cancelDiscovery(discoverySessionRef.current.id);
    }
    const scanId = ++nextDiscoveryScanIdRef.current;
    const scan: DiscoverySession = { id: scanId, timeout: null, subscriptions: [] };
    discoverySessionRef.current = scan;
    setIsDiscovering(true);
    setDiscoveredServers([]);

    scan.subscriptions.push(discoveryEmitter.addListener('onObsDiscovered', (event: {
      scanId?: number;
      ip: string;
      port: number;
      deviceName: string;
    }) => {
      if (event?.scanId !== scanId) return;
      if (
        typeof event.ip !== 'string' ||
        !isValidIpv4Address(event.ip) ||
        !Number.isInteger(event.port) ||
        event.port < 1024 ||
        event.port > 65535 ||
        typeof event.deviceName !== 'string' ||
        event.deviceName.trim().length === 0
      ) {
        finishDiscovery({
          scanId,
          foundCount: 0,
          malformedCount: 1,
          error: null,
        });
        return;
      }
      setDiscoveredServers((prev) => {
        if (prev.some((s) => s.ip === event.ip && s.port === event.port)) {
          return prev;
        }
        return [...prev, { ip: event.ip, port: event.port, deviceName: event.deviceName }];
      });
    }));
    scan.subscriptions.push(
      discoveryEmitter.addListener('onObsDiscoveryComplete', (event: DiscoveryResult) => {
        if (event?.scanId !== scanId) return;
        if (
          !Number.isInteger(event.foundCount) ||
          event.foundCount < 0 ||
          !Number.isInteger(event.malformedCount) ||
          event.malformedCount < 0 ||
          (event.error !== null && typeof event.error !== 'string')
        ) {
          finishDiscovery({
            scanId,
            foundCount: 0,
            malformedCount: 1,
            error: null,
          });
          return;
        }
        finishDiscovery(event);
      })
    );
    scan.timeout = setTimeout(() => {
      finishDiscovery({
        scanId,
        foundCount: 0,
        malformedCount: 0,
        error: 'Discovery timed out before the native scan completed. Check Wi-Fi and local-network access.',
      });
    }, DISCOVERY_CLIENT_TIMEOUT_MS);

    try {
      ObsDiscovery.startDiscovery(scanId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      finishDiscovery({
        scanId,
        foundCount: 0,
        malformedCount: 0,
        error: message,
      });
    }
  }, [cancelDiscovery, finishDiscovery]);

  const handleDiscoverPress = useCallback(() => {
    if (discoverySessionRef.current) {
      cancelDiscovery(discoverySessionRef.current.id);
    } else {
      discoverObsServers();
    }
  }, [cancelDiscovery, discoverObsServers]);

  useKeepAwake(state.isStreaming);

  const handleStopStream = useCallback(() => {
    void stopStream();
  }, [stopStream]);

  if (state.isStreaming) {
    return (
      <StreamingScreen
        connection={connection}
        state={state}
        ultraLowLatency={ultraLowLatency}
        phoneIp={ipAddress}
        onStop={handleStopStream}
        onToggleMute={toggleMute}
        onToggleUltraLowLatency={setUltraLowLatency}
        onUpdateAudioSource={updateAudioSource}
        audioSource={audioSource}
      />
    );
  }

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <StatusBar barStyle="light-content" />

      <View style={styles.header}>
        <Text style={styles.title}>ojowaPTM</Text>
        <Text style={styles.subtitle}>Phone as Mic for OBS</Text>
      </View>

      <View style={styles.card}>
        <View style={styles.statusRow}>
          <Text style={styles.sectionTitle}>Connection</Text>
          <View style={[baseStyles.statusBadge, getConnectionBadgeStyle()]}>
            <Text style={baseStyles.statusText}>{getConnectionStatusText()}</Text>
          </View>
        </View>
        {state.lastConnectedIP && (
          <View style={styles.infoRow}>
            <Text style={styles.infoLabel}>Last Connected</Text>
            <Text style={styles.infoValue}>{state.lastConnectedIP}:{connection.port}</Text>
          </View>
        )}
      </View>

      <View style={styles.card}>
        <View style={styles.infoRow}>
          <Text style={styles.infoLabel}>Your Phone IP</Text>
          <Text style={styles.infoValue}>{ipAddress}</Text>
        </View>
      </View>

      <View style={styles.card}>
        <View style={styles.sectionHeader}>
          <Text style={styles.sectionTitle}>OBS PC (WiFi)</Text>
          <TouchableOpacity style={styles.discoverButton} onPress={handleDiscoverPress}>
            <Text style={styles.discoverButtonText}>{isDiscovering ? 'Cancel scan' : 'Scan for OBS'}</Text>
          </TouchableOpacity>
        </View>
        {isDiscovering && <ActivityIndicator size="small" color="#0a84ff" style={styles.smallSpinner} />}
        {discoveredServers.length > 0 && (
          <View style={styles.discoveredList}>
            <Text style={styles.discoveredTitle}>Discovered OBS Servers</Text>
            {discoveredServers.map((server, index) => (
              <TouchableOpacity
                key={index}
                style={styles.discoveredItem}
                onPress={() => setConnection(prev => ({ ...prev, host: server.ip, port: server.port }))}
                disabled={state.isConnecting || state.isStopping}
              >
                <View style={styles.discoveredItemInfo}>
                  <Text style={styles.discoveredItemIp}>{server.ip}:{server.port}</Text>
                  <Text style={styles.discoveredItemName}>{server.deviceName || 'OBS Studio'}</Text>
                </View>
                <Text style={styles.discoveredItemArrow}>▶</Text>
              </TouchableOpacity>
            ))}
          </View>
        )}
        <View style={styles.inputs}>
          <TextInput
            style={styles.input}
            placeholder="OBS PC IP address"
            value={connection.host}
            onChangeText={updateHost}
            autoCapitalize="none"
            spellCheck={false}
            editable={!state.isConnecting && !state.isStopping}
          />
          <TextInput
            style={[styles.input, styles.inputPort]}
            placeholder="Port"
            value={String(connection.port)}
            onChangeText={updatePort}
            keyboardType="numeric"
            editable={!state.isConnecting && !state.isStopping}
          />
          <TouchableOpacity style={styles.testButton} onPress={testConnection} disabled={state.isConnecting}>
            <Text style={styles.testButtonText}>Test</Text>
          </TouchableOpacity>
        </View>
      </View>

      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Audio Source</Text>
        <View style={styles.sourceRow}>
          {AUDIO_SOURCE_OPTIONS.map((opt) => (
            <TouchableOpacity
              key={opt.value}
              style={[styles.sourceButton, audioSource === opt.value ? styles.sourceButtonActive : null]}
              onPress={() => updateAudioSource(opt.value)}
              disabled={state.isConnecting || state.isStopping}
            >
              <Text style={[styles.sourceText, audioSource === opt.value ? styles.sourceTextActive : null]}>
                {opt.label}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      </View>

      <View style={styles.card}>
        <View style={styles.toggleRow}>
          <Text style={styles.sectionTitle}>Ultra-Low Latency</Text>
          <Switch
            value={ultraLowLatency}
            onValueChange={setUltraLowLatency}
            disabled={state.isStreaming || state.isConnecting || state.isStopping}
            thumbColor={ultraLowLatency ? '#30d158' : '#8e93a0'}
            trackColor={{ false: '#212833', true: '#1a3d2e' }}
          />
        </View>
        <Text style={styles.helpText}>
          {ultraLowLatency ? 'Native audio capture path' : 'Standard JavaScript audio bridge'}
        </Text>
      </View>

      <View style={styles.controls}>
        <TouchableOpacity
          style={[styles.button, state.isStreaming ? styles.buttonLive : styles.buttonIdle, state.isConnecting && styles.buttonConnecting]}
          onPress={toggleStream}
          disabled={state.isStopping || isTestingConnection}
        >
          {(state.isConnecting || state.isStopping) && <ActivityIndicator size="small" color="#fff" style={styles.buttonSpinner} />}
          <Text style={styles.buttonText}>
            {state.isStopping ? 'STOPPING…' : state.isConnecting ? 'CANCEL CONNECTION' : state.isStreaming ? 'STOP STREAMING' : 'START STREAMING'}
          </Text>
        </TouchableOpacity>

        <TouchableOpacity style={styles.muteButton} onPress={toggleMute} disabled={state.isConnecting || state.isStopping || !state.isConnected}>
          <Text style={[styles.muteText, state.isMuted && styles.muteTextActive]}>
            {state.isMuted ? 'UNMUTE' : 'MUTE MIC'}
          </Text>
        </TouchableOpacity>
      </View>

      {state.error && (
        <View style={styles.errorCard}>
          <Text style={styles.errorText}>{state.error}</Text>
          {state.errorType === 'network' && (
            <>
              <Text style={styles.errorHint}>
                Tip: Make sure OBS is running with the ojowaPTM plugin listening on port {connection.port}.
              </Text>
              {/* Subnet mismatch detection */}
              {connection.host && ipAddress && ipAddress !== 'unknown' && isDifferentSubnet(ipAddress, connection.host) && (
                <Text style={styles.errorHint}>
                  Tip: Phone IP ({ipAddress}) and OBS IP ({connection.host}) are on different subnets.
                  Make sure both devices are on the same WiFi network.
                </Text>
              )}
            </>
          )}
          {state.errorType === 'audio' && (
            <Text style={styles.errorHint}>
              Tip: Grant microphone permission and check the mic isn't in use by another app.
            </Text>
          )}
          {state.errorType === 'config' && (
            <Text style={styles.errorHint}>
              Tip: Check the OBS IP address and port settings.
            </Text>
          )}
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
  statusConnected: {
    backgroundColor: '#1a3d2e',
    borderWidth: 1,
    borderColor: '#30d158',
  },
  statusConnecting: {
    backgroundColor: '#3d3a1a',
    borderWidth: 1,
    borderColor: '#f0b429',
  },
  statusIdle: {
    backgroundColor: '#3d1a1a',
    borderWidth: 1,
    borderColor: '#ff453a',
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
  sectionHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 12,
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: '700',
    color: '#8e93a0',
    textTransform: 'uppercase',
    letterSpacing: 1,
  },
  discoverButton: {
    backgroundColor: '#0a84ff',
    borderRadius: 8,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  discoverButtonText: {
    color: '#fff',
    fontSize: 13,
    fontWeight: '600',
  },
  smallSpinner: {
    marginTop: 8,
  },
  inputs: {
    flexDirection: 'row',
    gap: 8,
  },
  input: {
    flex: 1,
    backgroundColor: '#0d1117',
    borderWidth: 1,
    borderColor: '#30363d',
    borderRadius: 10,
    color: '#c9d1d9',
    padding: 12,
    fontSize: 15,
  },
  inputPort: {
    width: 100,
  },
  testButton: {
    backgroundColor: '#8e93a0',
    borderRadius: 10,
    paddingVertical: 12,
    paddingHorizontal: 12,
    alignItems: 'center',
  },
  testButtonText: {
    color: '#ffffff',
    fontSize: 12,
    fontWeight: '700',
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
  buttonIdle: {
    backgroundColor: '#0a84ff',
  },
  buttonConnecting: {
    opacity: 0.6,
  },
  buttonSpinner: {
    marginRight: 8,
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
  errorCard: {
    backgroundColor: '#3d1a1a',
    borderRadius: 12,
    padding: 14,
    marginBottom: 16,
    borderWidth: 1,
    borderColor: '#ff453a',
  },
  errorText: {
    color: '#ff453a',
    fontSize: 13,
    fontWeight: '600',
    marginBottom: 4,
  },
  errorHint: {
    color: '#8e93a0',
    fontSize: 11,
    marginBottom: 2,
  },
  discoveredList: {
    marginTop: 12,
    padding: 12,
    backgroundColor: '#161b22',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#30363d',
  },
  discoveredTitle: {
    fontSize: 13,
    fontWeight: '600',
    color: '#8e93a0',
    marginBottom: 8,
  },
  discoveredItem: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: 12,
    backgroundColor: '#0d1117',
    borderRadius: 8,
    marginBottom: 8,
    borderWidth: 1,
    borderColor: '#30363d',
  },
  discoveredItemInfo: {
    flex: 1,
  },
  discoveredItemIp: {
    fontSize: 14,
    fontWeight: '600',
    color: '#0a84ff',
    fontFamily: 'monospace',
  },
  discoveredItemName: {
    fontSize: 12,
    color: '#8e93a0',
    marginTop: 2,
  },
  discoveredItemArrow: {
    color: '#8e93a0',
    fontSize: 16,
  },
});
