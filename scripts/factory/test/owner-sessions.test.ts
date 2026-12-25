import { describe, expect, test } from 'vitest';
import { ownerSessions } from '../pr-owner-markers.ts';
import type { Runner } from '../runner.ts';

/** A listing that takes `seconds`, ended by the caller's timeout like the real runner. */
const slowListing =
  (seconds: number, sessions: unknown[]): Runner =>
  (command, args, options) => {
    expect(command).toBe('paseo');
    expect(args).toEqual(['ls', '--global', '--all', '--json']);
    const limit = options?.timeoutMs ?? 90_000;
    return seconds * 1000 > limit
      ? { code: 124, stdout: '', stderr: 'timed out' }
      : { code: 0, stdout: JSON.stringify(sessions), stderr: '' };
  };

const session = (n: number) => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  status: n === 0 ? 'running' : 'closed',
  archivedAt: n === 0 ? null : '2026-12-20T00:00:00.000Z',
});

describe('ownerSessions', () => {
  test('reads a long session history that takes several seconds to list', () => {
    const sessions = Array.from({ length: 7_400 }, (_, n) => session(n));
    const read = ownerSessions(slowListing(6, sessions));
    expect(read).toHaveLength(7_400);
    expect(read?.[0]).toMatchObject({ status: 'running', archivedAt: null });
  });

  test('still reports an unreadable listing as unknown', () => {
    expect(ownerSessions(slowListing(120, []))).toBeNull();
  });
});
