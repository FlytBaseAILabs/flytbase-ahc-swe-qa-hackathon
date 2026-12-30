import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyFreshness, freshnessAgeMs } from './freshness';

afterEach(() => vi.restoreAllMocks());

describe('classifyFreshness', () => {
  it('uses live, delayed, stale, disconnected, and unavailable states consistently', () => {
    expect(classifyFreshness(0, true, true, true)).toBe('live');
    expect(classifyFreshness(5_000, true, true, true)).toBe('delayed');
    expect(classifyFreshness(9_999, true, true, true)).toBe('delayed');
    expect(classifyFreshness(10_000, true, true, true)).toBe('stale');
    expect(classifyFreshness(12_000, true, true, true)).toBe('stale');
    expect(classifyFreshness(0, false, true, true)).toBe('disconnected');
    expect(classifyFreshness(0, true, false, true)).toBe('disconnected');
    expect(classifyFreshness(null, true, true, true)).toBe('unavailable');
    expect(classifyFreshness(0, true, true, false)).toBe('unavailable');
  });

  it.each([-30_000, 30_000])('ignores a client wall-clock skew of %i ms', (clockSkewMs) => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000 + clockSkewMs);
    const ageMs = freshnessAgeMs({ ageMsAtReceipt: 9_500, receivedAtMonotonicMs: 1_000 }, 1_500);

    expect(ageMs).toBe(10_000);
    expect(classifyFreshness(ageMs, true, true)).toBe('stale');
  });
});
