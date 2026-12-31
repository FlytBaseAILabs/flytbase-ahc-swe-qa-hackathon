import { describe, expect, it } from 'vitest';
import { BugSwitches } from '../src/control/bug-switches.js';

describe('BugSwitches', () => {
  it('starts with every injected bug disabled and can toggle switches independently', () => {
    const bugs = new BugSwitches();
    expect(bugs.list()).toEqual([]);

    bugs.set('double-join', true);
    bugs.set('out-of-order-timeline', true);
    expect(bugs.list()).toEqual(['double-join', 'out-of-order-timeline']);
    expect(bugs.isEnabled('double-join')).toBe(true);

    bugs.set('double-join', false);
    expect(bugs.list()).toEqual(['out-of-order-timeline']);
  });

  it('clears every switch', () => {
    const bugs = new BugSwitches();
    bugs.set('frozen-video-live', true);
    expect(bugs.clear()).toEqual([]);
    expect(bugs.isEnabled('frozen-video-live')).toBe(false);
  });
});
