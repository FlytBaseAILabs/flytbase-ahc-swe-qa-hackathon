import type { FreshnessState } from '@cockpit/protocol';

export const FRESHNESS_THRESHOLDS = {
  liveMaxMs: 3_000,
  delayedMaxMs: 10_000,
  staleMaxMs: 30_000,
} as const;

export function classifyFreshness(
  serverTimestamp: string | number | null | undefined,
  viewerConnected: boolean,
  sourceConnected: boolean,
  exists = true,
  closed = false,
): FreshnessState {
  if (closed || !exists) return 'unavailable';
  if (!viewerConnected) return 'disconnected';
  if (!sourceConnected) return 'disconnected';
  if (serverTimestamp == null) return 'unavailable';
  const timestamp = typeof serverTimestamp === 'string'
    ? Date.parse(serverTimestamp)
    : serverTimestamp;
  if (!Number.isFinite(timestamp)) return 'unavailable';
  const age = Math.max(0, Date.now() - timestamp);
  if (age < FRESHNESS_THRESHOLDS.liveMaxMs) return 'live';
  if (age < FRESHNESS_THRESHOLDS.delayedMaxMs) return 'delayed';
  if (age < FRESHNESS_THRESHOLDS.staleMaxMs) return 'stale';
  return 'stale';
}

export function freshnessLabel(state: FreshnessState, timestamp?: string | null): string {
  const lastSeen = timestamp ? ` · last ${new Date(timestamp).toLocaleTimeString()}` : '';
  return `${state}${lastSeen}`;
}
