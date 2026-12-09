import { describe, expect, it } from 'vitest';
import { formatRelativeAge } from './relative-age';

const updatedAt = '2024-01-01T00:00:00.000Z';
const updatedAtMs = Date.parse(updatedAt);
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

describe('formatRelativeAge', () => {
  it.each([
    [-minute, '今'],
    [0, '今'],
    [minute - 1, '今'],
    [minute, '1分'],
    [hour - 1, '59分'],
    [hour, '1時間'],
    [day - 1, '23時間'],
    [day, '1日'],
    [7 * day - 1, '6日'],
    [7 * day, '1週'],
    [30 * day - 1, '4週'],
    [30 * day, '1か月'],
    [365 * day - 1, '12か月'],
    [365 * day, '1年'],
    [730 * day, '2年'],
  ])('formats %i ms elapsed as %s', (elapsed, expected) => {
    expect(formatRelativeAge(updatedAt, updatedAtMs + elapsed)).toBe(expected);
  });

  it.each(['', 'invalid date'])('returns an empty string for %j', (invalid) => {
    expect(formatRelativeAge(invalid, updatedAtMs)).toBe('');
  });
});
