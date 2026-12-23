import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  LISTING_LAG_MS,
  SKEW_MS,
  WAITING_MS,
  withHeavyRuns,
} from '../heavy-runs.ts';

const at = Date.parse('2026-12-21T03:05:00Z');

test('a fresh dispatch of one heavy run holds the other until GitHub can list it', () => {
  const root = testTempDir('heavy-runs-');
  withHeavyRuns(root, (heavy) => heavy.dispatched('nightly', at));
  withHeavyRuns(root, (heavy) => {
    expect(heavy.hold('safety-net', at + 1000)).toBe(
      'nightly full CI was dispatched at 2026-12-21T03:05:00.000Z',
    );
    // Its own kind is not held by itself.
    expect(heavy.hold('nightly', at + 1000)).toBeNull();
    expect(heavy.hold('safety-net', at + LISTING_LAG_MS)).toBeNull();
  });
  withHeavyRuns(root, (heavy) => heavy.dispatched('safety-net', at));
  withHeavyRuns(root, (heavy) =>
    expect(heavy.hold('nightly', at + 1000)).toBe(
      'main CI safety net was dispatched at 2026-12-21T03:05:00.000Z',
    ),
  );
});

test('a due safety net that waits keeps the nightly back, and its dispatch ends the wait', () => {
  const root = testTempDir('heavy-runs-');
  withHeavyRuns(root, (heavy) => heavy.waiting('safety-net', at));
  withHeavyRuns(root, (heavy) => {
    expect(heavy.hold('nightly', at + 60_000)).toBe(
      'a due main CI safety net waits to go first',
    );
    // A wait no tick has renewed holds nothing.
    expect(heavy.hold('nightly', at + WAITING_MS)).toBeNull();
    // The safety net is never held by its own wait.
    expect(heavy.hold('safety-net', at + 60_000)).toBeNull();
  });
  withHeavyRuns(root, (heavy) =>
    heavy.dispatched('safety-net', at - LISTING_LAG_MS),
  );
  withHeavyRuns(root, (heavy) =>
    expect(heavy.hold('nightly', at + 60_000)).toBeNull(),
  );
});

test('an unreadable record holds nothing back', () => {
  const root = testTempDir('heavy-runs-');
  writeFileSync(join(root, 'heavy-runs.json'), '{not json');
  withHeavyRuns(root, (heavy) => {
    expect(heavy.hold('nightly', at)).toBeNull();
    expect(heavy.hold('safety-net', at)).toBeNull();
  });
});

test('a record a little ahead of the caller still holds, one far ahead is taken as corrupt', () => {
  const root = testTempDir('heavy-runs-');
  // A concurrent caller read its time before slow reads, or the clock stepped back.
  withHeavyRuns(root, (heavy) => {
    heavy.dispatched('nightly', at + 60_000);
    heavy.waiting('safety-net', at + 60_000);
  });
  withHeavyRuns(root, (heavy) => {
    expect(heavy.hold('safety-net', at)).toContain(
      'nightly full CI was dispatched',
    );
    expect(heavy.hold('nightly', at)).toBe(
      'a due main CI safety net waits to go first',
    );
  });
  withHeavyRuns(root, (heavy) => {
    heavy.dispatched('nightly', at + SKEW_MS + 1);
    heavy.waiting('safety-net', at + SKEW_MS + 1);
  });
  withHeavyRuns(root, (heavy) => {
    expect(heavy.hold('safety-net', at)).toBeNull();
    expect(heavy.hold('nightly', at)).toBeNull();
  });
});
