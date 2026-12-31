import type { FreshnessState } from '@cockpit/protocol';

export const FRESHNESS_THRESHOLDS = {
  liveMaxMs: 3_000,
  delayedMaxMs: 10_000,
  staleMaxMs: 30_000,
} as const;

export interface FreshnessAnchor {
  ageMsAtReceipt: number;
  receivedAtMonotonicMs: number;
}

export function freshnessAgeMs(
  anchor: FreshnessAnchor | null | undefined,
  nowMonotonicMs = performance.now(),
): number | null {
  if (
    !anchor ||
    !Number.isFinite(anchor.ageMsAtReceipt) ||
    anchor.ageMsAtReceipt < 0 ||
    !Number.isFinite(anchor.receivedAtMonotonicMs) ||
    !Number.isFinite(nowMonotonicMs) ||
    nowMonotonicMs < anchor.receivedAtMonotonicMs
  ) return null;
  return anchor.ageMsAtReceipt + nowMonotonicMs - anchor.receivedAtMonotonicMs;
}

export function classifyFreshness(
  ageMs: number | null | undefined,
  viewerConnected: boolean,
  sourceConnected: boolean,
  exists = true,
  closed = false,
): FreshnessState {
  if (closed || !exists) return 'unavailable';
  if (!viewerConnected) return 'disconnected';
  if (!sourceConnected) return 'disconnected';
  if (ageMs == null || !Number.isFinite(ageMs) || ageMs < 0) return 'unavailable';
  if (ageMs < FRESHNESS_THRESHOLDS.liveMaxMs) return 'live';
  if (ageMs < FRESHNESS_THRESHOLDS.delayedMaxMs) return 'delayed';
  if (ageMs < FRESHNESS_THRESHOLDS.staleMaxMs) return 'stale';
  return 'stale';
}

export function freshnessLabel(state: FreshnessState, timestamp?: string | null): string {
  const lastSeen = timestamp ? ` · last ${new Date(timestamp).toLocaleTimeString()}` : '';
  return `${state}${lastSeen}`;
}
