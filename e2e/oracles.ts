export type ObservedFreshness =
  | 'live'
  | 'delayed'
  | 'stale'
  | 'disconnected'
  | 'unavailable';

export const TELEMETRY_AGE_LIMITS_MS = {
  live: 3_000,
  delayed: 10_000,
} as const;

export const VIDEO_AGE_LIMITS_MS = {
  live: 5_000,
  delayed: 15_000,
} as const;

interface AgeLimits {
  live: number;
  delayed: number;
}

export function observedFreshness(
  ageMs: number | null,
  viewerConnected: boolean,
  sourceConnected: boolean,
  available = true,
  limits: AgeLimits = TELEMETRY_AGE_LIMITS_MS,
): ObservedFreshness {
  if (!available) return 'unavailable';
  if (!viewerConnected || !sourceConnected) return 'disconnected';
  if (ageMs === null || !Number.isFinite(ageMs) || ageMs < 0) return 'unavailable';
  if (ageMs < limits.live) return 'live';
  if (ageMs < limits.delayed) return 'delayed';
  return 'stale';
}

export function coordinateErrorMeters(
  actual: { latitude: number; longitude: number },
  expected: { latitude: number; longitude: number },
): number {
  const radians = Math.PI / 180;
  const latitudeDelta = (actual.latitude - expected.latitude) * radians;
  const longitudeDelta = (actual.longitude - expected.longitude) * radians;
  const meanLatitude = ((actual.latitude + expected.latitude) / 2) * radians;
  const north = latitudeDelta * 6_371_000;
  const east = longitudeDelta * 6_371_000 * Math.cos(meanLatitude);
  return Math.hypot(north, east);
}

export function uniqueOrderedSequences(values: number[]): boolean {
  return values.every(Number.isSafeInteger) &&
    new Set(values).size === values.length &&
    values.every((value, index) => index === 0 || values[index - 1] < value);
}
