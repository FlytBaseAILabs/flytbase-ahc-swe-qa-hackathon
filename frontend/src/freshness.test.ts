import { describe, expect, it } from 'vitest';
import { classifyFreshness } from './freshness';

describe('classifyFreshness', () => {
  it('uses live, delayed, stale, disconnected, and unavailable states consistently', () => {
    const now = Date.now();
    expect(classifyFreshness(new Date(now).toISOString(), true, true, true)).toBe('live');
    expect(classifyFreshness(new Date(now - 5_000).toISOString(), true, true, true)).toBe('delayed');
    expect(classifyFreshness(new Date(now - 12_000).toISOString(), true, true, true)).toBe('stale');
    expect(classifyFreshness(new Date(now).toISOString(), false, true, true)).toBe('disconnected');
    expect(classifyFreshness(new Date(now).toISOString(), true, false, true)).toBe('disconnected');
    expect(classifyFreshness(null, true, true, true)).toBe('unavailable');
    expect(classifyFreshness(new Date(now).toISOString(), true, true, false)).toBe('unavailable');
  });
});
