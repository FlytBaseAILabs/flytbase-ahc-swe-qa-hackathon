export type Freshness = 'live' | 'delayed' | 'stale' | 'disconnected' | 'unavailable';


export const LIVE_MAX_MS = 3_000;/**live */
export const DELAYED_MAX_MS = 10_000;/**delayed */

export interface FreshnessInput {
    updatedAt: number | null;/**information or null */
    now: number;/**now time */
    connected: boolean;/**true = connected, false = connection lost */
}

/** checking correctness logic */
export function freshnessOf({ updatedAt, now, connected }: FreshnessInput): Freshness {
    if (updatedAt === null) return 'unavailable';
    if (!connected) return 'disconnected';
    const age = now - updatedAt;
    if (age <= LIVE_MAX_MS) return 'live';
    if (age <= DELAYED_MAX_MS) return 'delayed';
    return 'stale';
}