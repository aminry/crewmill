import { expect, test } from 'vitest';
import { ago, clockTime, otherDay, shortDate, until } from '../src/format.ts';
// @ts-expect-error: the page's plain module has no types.
import * as page from '../public/time.js';

const clock = {
  now: Date.parse('2026-12-01T10:55:00Z'),
  timeZone: 'America/Los_Angeles',
};

test('clock times are the owner’s', () => {
  expect(clockTime('2026-12-01T11:10:00Z', clock)).toBe('3:10 AM');
  expect(clockTime('2026-12-01T07:27:29Z', clock)).toBe('11:27 PM');
  expect(otherDay('2026-12-01T07:27:29Z', clock)).toBe(true);
  expect(otherDay('2026-12-01T09:00:00Z', clock)).toBe(false);
});

test('a plain date is a calendar day, whatever the zone', () => {
  expect(shortDate('2026-12-03', clock)).toBe('Dec 3');
  expect(
    shortDate('2026-12-03', { ...clock, timeZone: 'Pacific/Kiritimati' }),
  ).toBe('Dec 3');
});

test('relative times', () => {
  const now = clock.now;
  const at = (minutes: number) =>
    new Date(now + minutes * 60_000).toISOString();
  expect(ago(at(0), now)).toBe('now');
  expect(ago(at(-5), now)).toBe('5 min ago');
  expect(ago(at(-125), now)).toBe('2 h ago');
  expect(ago(at(-3 * 24 * 60), now)).toBe('3 days ago');
  expect(until(at(15), now)).toBe('in 15 min');
  expect(until(at(65), now)).toBe('in 1 h 5 min');
  expect(until(at(120), now)).toBe('in 2 h');
  expect(until(at(-1), now)).toBe('due');
  expect(ago(undefined, now)).toBe('');
});

test('the page’s clock says exactly what the server rendered', () => {
  const now = clock.now;
  for (let minutes = -5000; minutes <= 5000; minutes += 7) {
    const iso = new Date(now + minutes * 60_000 + 13_000).toISOString();
    expect(page.ago(iso, now)).toBe(ago(iso, now));
    expect(page.until(iso, now)).toBe(until(iso, now));
  }
});
