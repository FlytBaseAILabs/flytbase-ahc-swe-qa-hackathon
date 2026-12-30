import assert from 'node:assert/strict';
import test from 'node:test';
import {
  coordinateErrorMeters,
  observedFreshness,
  uniqueOrderedSequences,
  VIDEO_AGE_LIMITS_MS,
} from './oracles.js';

test('freshness oracle uses independent telemetry and video thresholds', () => {
  assert.equal(observedFreshness(2_999, true, true), 'live');
  assert.equal(observedFreshness(3_000, true, true), 'delayed');
  assert.equal(observedFreshness(10_000, true, true), 'stale');
  assert.equal(observedFreshness(0, false, true), 'disconnected');
  assert.equal(observedFreshness(null, true, true, false), 'unavailable');
  assert.equal(
    observedFreshness(5_000, true, true, true, VIDEO_AGE_LIMITS_MS),
    'delayed',
  );
});

test('coordinate oracle is zero for matching map entities and detects displacement', () => {
  const point = { latitude: 37.422, longitude: -122.084 };
  assert.equal(coordinateErrorMeters(point, point), 0);
  assert.ok(coordinateErrorMeters(point, { latitude: 37.423, longitude: -122.084 }) > 100);
});

test('sequence oracle rejects duplicates and out-of-order events', () => {
  assert.equal(uniqueOrderedSequences([1, 2, 4]), true);
  assert.equal(uniqueOrderedSequences([1, 2, 2]), false);
  assert.equal(uniqueOrderedSequences([2, 1]), false);
});
