import { describe, expect, test } from 'vitest';
import {
  OWNER_SESSIONS_TIMEOUT_MS,
  ownerSessions,
} from '../pr-owner-markers.ts';
import type { Runner } from '../runner.ts';

const LIVE = ['ls', '--json', '--background', '--global'];
const ALL = ['ls', '--global', '--all', '--json'];

const session = (n: number) => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  status: n === 0 ? 'running' : 'closed',
  archivedAt: n < 2 ? null : '2026-12-20T00:00:00.000Z',
});
const [running, closed, archived] = [session(0), session(1), session(2)];
const unfamiliar = session(9_999).id;

/**
 * Paseo with a long history: the live listing answers at once and the full one
 * takes `fullSeconds`, ended by the caller's timeout like the real runner (90 s
 * when the caller passes none). `fail` makes that listing unreadable.
 */
function paseo(
  options: {
    history?: number;
    fullSeconds?: number;
    fail?: 'live' | 'all';
    stdout?: string;
  } = {},
) {
  const sessions = Array.from({ length: options.history ?? 3 }, (_, n) =>
    session(n),
  );
  const reads: ('live' | 'all')[] = [];
  const run: Runner = (command, args, runOptions) => {
    expect(command).toBe('paseo');
    const kind = args.includes('--all') ? 'all' : 'live';
    expect(args).toEqual(kind === 'all' ? ALL : LIVE);
    expect(runOptions?.timeoutMs).toBe(OWNER_SESSIONS_TIMEOUT_MS);
    reads.push(kind);
    const seconds = kind === 'all' ? (options.fullSeconds ?? 6) : 0.1;
    if (
      options.fail === kind ||
      seconds * 1000 > (runOptions?.timeoutMs ?? 90_000)
    )
      return { code: 124, stdout: '', stderr: 'timed out' };
    if (options.stdout !== undefined)
      return { code: 0, stdout: options.stdout, stderr: '' };
    const listed =
      kind === 'all'
        ? sessions
        : sessions.filter(({ archivedAt }) => archivedAt === null);
    return { code: 0, stdout: JSON.stringify(listed), stderr: '' };
  };
  return { run, reads };
}

describe('ownerSessions', () => {
  test('a live owner passes on the live listing without reading the archive', () => {
    const { run, reads } = paseo({ history: 7_400 });
    const sessions = ownerSessions(run);
    expect(sessions.find(running.id)).toMatchObject(running);
    expect(sessions.find(closed.id)).toMatchObject(closed);
    expect(sessions.live()).toHaveLength(2);
    expect(reads).toEqual(['live']);
  });

  test('an archived owner reads as archived from the full listing', () => {
    const { run, reads } = paseo({ history: 7_400 });
    expect(ownerSessions(run).find(archived.id)).toMatchObject(archived);
    expect(reads).toEqual(['live', 'all']);
  });

  test('an id in neither listing reads as unfamiliar', () => {
    const { run, reads } = paseo();
    expect(ownerSessions(run).find(unfamiliar)).toBeUndefined();
    expect(reads).toEqual(['live', 'all']);
  });

  test('reads each listing once, a failed one included', () => {
    const ok = paseo();
    const sessions = ownerSessions(ok.run);
    sessions.find(running.id);
    sessions.find(archived.id);
    sessions.find(unfamiliar);
    sessions.live();
    expect(sessions.all()).toHaveLength(3);
    expect(ok.reads).toEqual(['live', 'all']);

    const failing = paseo({ fail: 'all' });
    const unreadable = ownerSessions(failing.run);
    expect(unreadable.find(archived.id)).toBeNull();
    expect(unreadable.find(unfamiliar)).toBeNull();
    expect(unreadable.all()).toBeNull();
    expect(failing.reads).toEqual(['live', 'all']);
  });

  test('once the full listing is read, a lookup uses it alone', () => {
    const { run, reads } = paseo();
    const sessions = ownerSessions(run);
    expect(sessions.all()).toHaveLength(3);
    expect(sessions.find(running.id)).toMatchObject(running);
    expect(sessions.find(unfamiliar)).toBeUndefined();
    expect(reads).toEqual(['all']);
  });

  test('reads a long session history that takes several seconds to list', () => {
    const { run } = paseo({ history: 7_400, fullSeconds: 6 });
    const all = ownerSessions(run).all();
    expect(all).toHaveLength(7_400);
    expect(all?.[0]).toMatchObject({ status: 'running', archivedAt: null });
  });

  test('an unreadable live listing fails every lookup closed', () => {
    const { run, reads } = paseo({ fail: 'live' });
    const sessions = ownerSessions(run);
    expect(sessions.live()).toBeNull();
    expect(sessions.find(running.id)).toBeNull();
    expect(sessions.find(archived.id)).toBeNull();
    expect(reads).toEqual(['live']);
  });

  test('a full listing past the limit fails closed, but a live owner still passes', () => {
    const { run } = paseo({
      fullSeconds: OWNER_SESSIONS_TIMEOUT_MS / 1000 + 1,
    });
    const sessions = ownerSessions(run);
    expect(sessions.find(running.id)).toMatchObject(running);
    expect(sessions.find(archived.id)).toBeNull();
    expect(sessions.all()).toBeNull();
  });

  test.each([
    ['not JSON', 'not json'],
    ['not a list', '{}'],
    ['an entry without a UUID', JSON.stringify([{ ...running, id: 'x' }])],
    [
      'an entry without an archive time',
      JSON.stringify([{ id: running.id, status: 'idle' }]),
    ],
    ['a repeated entry', JSON.stringify([running, running])],
  ])('a listing with %s is unreadable', (_, stdout) => {
    const sessions = ownerSessions(paseo({ stdout }).run);
    expect(sessions.live()).toBeNull();
    expect(sessions.all()).toBeNull();
  });
});
