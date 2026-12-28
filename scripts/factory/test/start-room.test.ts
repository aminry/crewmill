import { hostReadings } from '../host-readings.ts';
// The task runner's room to start a builder seat (start-room.ts, issue 121):
// each limit through the one function the runner and the pull request
// mover's takeover share.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { pairedRole, SEATS } from '../builders.ts';
import { emptyState, foldLines, type FactoryState } from '../fold.ts';
import { factoryPaths, type Paths } from '../log.ts';
import { HEALTH_SUBJECT } from '../main-health.ts';
import { PROJECT, TASK_PROJECT } from '../project.ts';
import { REVIEW_ROLLOUT } from '../review-request.ts';
import {
  installationUsage,
  roomRefusal,
  startLimits,
  takeoverRefusal,
  type InstallationUsage,
  type StartLimits,
} from '../start-room.ts';
import { freshStartHolds, slotIssues } from '../task-runner.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

// The start wave list as a getter, so a test can empty it.
vi.mock('../project.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../project.ts')>();
  return {
    ...actual,
    TASK_PROJECT: {
      ...actual.TASK_PROJECT,
      get startWaves() {
        return actual.TASK_PROJECT.startWaves;
      },
    },
  };
});

afterEach(() => vi.mocked(hostReadings).mockReset());
const STAMP = '2026-12-25T12:00:00Z';
const NOW = new Date(STAMP);
const id = (n: number) =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const builder = (
  n: number,
  role: string,
  labels: Record<string, unknown> = {},
) => ({
  id: id(n),
  status: 'running',
  labels: { team: PROJECT.team, role, ...labels },
});
const limits = (given: Partial<StartLimits> = {}): StartLimits => ({
  maxBuilders: 10,
  maxSecond: 10,
  caps: { siblings: [] },
  ...given,
});
const usage =
  (given: Partial<InstallationUsage> = {}) =>
  () => ({
    ownBuilders: 0,
    ownReviews: 0,
    siblingBuilders: 0,
    siblingReviews: 0,
    total: 0,
    totalReviews: 0,
    queued: 0,
    reservedForReviews: 0,
    ...given,
  });
const unread = () => {
  throw new Error('the installation is read only when it has a cap');
};

const [first, second, third] = SEATS.map(({ role }) => role);
const pairOf = (role: string) => pairedRole(role)!;

describe('the room left to start a slot', () => {
  test('pressure allows the first builder only and includes pending launches', () => {
    vi.mocked(hostReadings).mockReturnValue({ cpu: 200, memory: 50, free: 50 });
    const capped = limits({ caps: { installation: 3, siblings: [] } });
    expect(roomRefusal(first!, [], limits(), unread)).toBeNull();
    expect(roomRefusal(second!, [first!], limits(), unread)).toContain(
      'CPU load',
    );
    expect(
      roomRefusal(second!, [], capped, usage({ ownBuilders: 1 })),
    ).toContain('CPU load');
    expect(
      roomRefusal(first!, [], capped, usage({ siblingBuilders: 1 })),
    ).toBeNull();
  });

  test('a slot under every cap has room, and the installation is not read without its cap', () => {
    expect(roomRefusal(third!, [first!, second!], limits(), unread)).toBe(null);
  });

  test('a local builder and a builder on another runner use the same project cap', () => {
    const elsewhere = { ...builder(2, second!), host: 'runner-1' };
    const roles = [builder(1, first!), elsewhere].map((one) => one.labels.role);
    expect(
      roomRefusal(third!, roles, limits({ maxBuilders: 2 }), unread),
    ).toContain('2 builder sessions run');
    expect(
      roomRefusal(third!, roles, limits({ maxBuilders: 3 }), unread),
    ).toBeNull();
  });

  test("the builder cap counts each seat's first session", () => {
    expect(
      roomRefusal(
        third!,
        [first!, second!],
        limits({ maxBuilders: 2 }),
        unread,
      ),
    ).toBe(
      '2 builder sessions run, the builder limit is 2 (maxBuilderSessions)',
    );
    // A seat's second session does not take a first one's place.
    expect(
      roomRefusal(
        third!,
        [first!, pairOf(first!)],
        limits({ maxBuilders: 2 }),
        unread,
      ),
    ).toBe(null);
  });

  test("the project's cap counts every builder session", () => {
    expect(
      roomRefusal(
        third!,
        [first!, pairOf(first!)],
        limits({ caps: { project: 2, siblings: [] } }),
        unread,
      ),
    ).toBe(
      "2 builder sessions run, this project's cap is 2 builder sessions (the installation registry's: crewmill project cap)",
    );
  });

  test('the second-session limit counts the seats that run two', () => {
    expect(
      roomRefusal(
        pairOf(second!),
        [first!, pairOf(first!), second!],
        limits({ maxSecond: 1 }),
        unread,
      ),
    ).toBe('1 seats run a second session, the most is 1 (maxSecondSessions)');
    // A seat's first session is not a second one.
    expect(
      roomRefusal(
        third!,
        [first!, pairOf(first!), second!],
        limits({ maxSecond: 1 }),
        unread,
      ),
    ).toBe(null);
  });

  test("the installation's cap counts every project's sessions and the room kept for reviews", () => {
    const caps = { installation: 3, siblings: [] };
    expect(
      roomRefusal(
        third!,
        [first!],
        limits({ caps }),
        usage({ ownBuilders: 1, siblingBuilders: 2 }),
      ),
    ).toBe(
      "3 builder sessions run in all projects (2 in the others), the installation's cap is 3 builder and review sessions (crewmill project cap)",
    );
    expect(
      roomRefusal(
        third!,
        [first!],
        limits({ caps }),
        usage({
          ownBuilders: 1,
          ownReviews: 1,
          queued: 1,
          reservedForReviews: 1,
        }),
      ),
    ).toBe(
      "2 sessions run in all projects (1 builder, 1 review, reserving 1 for queued reviews), the installation's cap is 3 builder and review sessions (crewmill project cap)",
    );
    expect(
      roomRefusal(
        third!,
        [first!],
        limits({ caps }),
        usage({ ownBuilders: 1 }),
      ),
    ).toBe(null);
  });

  test('the limits are the given ones, else the project settings and the environment', () => {
    expect(startLimits({})).toEqual({
      maxBuilders: TASK_PROJECT.maxBuilderSessions,
      maxSecond: TASK_PROJECT.maxSecondSessions ?? SEATS.length,
      caps: { siblings: [] },
    });
    expect(
      startLimits(
        {
          FACTORY_PROJECT_MAX_SESSIONS: '3',
          FACTORY_INSTALLATION_MAX_SESSIONS: '5',
        },
        { maxBuilderSessions: 1, maxSecondSessions: 0 },
      ),
    ).toEqual({
      maxBuilders: 1,
      maxSecond: 0,
      caps: { project: 3, installation: 5, siblings: [] },
    });
  });
});

describe("the installation's usage", () => {
  let paths: Paths;
  beforeEach(() => {
    paths = factoryPaths({ FACTORY_HOME: testTempDir('start-room-') });
  });

  test('with review sessions on and none running, one session is kept for reviews', () => {
    const caps = { installation: 3, siblings: [] };
    const agents = [builder(1, first!)];
    expect(installationUsage(paths, agents, caps, NOW.getTime())).toMatchObject(
      { ownBuilders: 1, reservedForReviews: 0 },
    );
    writeFileSync(join(paths.root, REVIEW_ROLLOUT), '');
    expect(installationUsage(paths, agents, caps, NOW.getTime())).toMatchObject(
      { ownBuilders: 1, reservedForReviews: 1 },
    );
    // A session this pass archived does not count.
    expect(
      installationUsage(paths, agents, caps, NOW.getTime(), new Set([id(1)])),
    ).toMatchObject({ ownBuilders: 0 });
  });
});

describe("a takeover's seat start", () => {
  let paths: Paths;
  let state: FactoryState;
  afterEach(() => vi.restoreAllMocks());
  beforeEach(() => {
    paths = factoryPaths({ FACTORY_HOME: testTempDir('start-room-') });
    state = emptyState();
    foldLines(state, [
      JSON.stringify({
        v: 1,
        ts: STAMP,
        by: 'collector:backlog',
        op: 'set',
        subject: 'issue:40',
        state: 'open',
        fields: { task_role: 'platform' },
      }),
    ]);
  });
  const issue = () => state.subjects['issue:40']!;
  const refusal = (
    sessions: ReturnType<typeof builder>[],
    given: Partial<StartLimits> = {},
  ) =>
    takeoverRefusal({
      paths,
      state,
      now: NOW,
      sessions,
      slot: third!,
      issues: [issue()],
      limits: limits(given),
    });

  test('pressure holds a takeover while its owner is live', () => {
    vi.mocked(hostReadings).mockReturnValue({ cpu: 0, memory: 99, free: 50 });
    expect(refusal([builder(1, first!)])).toContain('memory use');
  });

  test("counts this project's own top-level builder sessions only, the owner it would stop included", () => {
    const sessions = [
      builder(1, first!),
      // Another project's, a child session and a standing seat do not count.
      { ...builder(2, second!), labels: { team: 'other', role: second! } },
      builder(3, second!, { 'paseo.parent-agent-id': id(1) }),
      builder(4, 'lead'),
    ];
    expect(refusal(sessions, { maxBuilders: 1 })).toBe(
      '1 builder sessions run, the builder limit is 1 (maxBuilderSessions)',
    );
    expect(refusal(sessions, { maxBuilders: 2 })).toBe(null);
  });

  test("main health's pause holds a fresh start on the issue but lets its takeover through, as the runner's recovery start does", () => {
    const ids = () => slotIssues(state, third!, NOW).map(({ id }) => id);
    expect(ids()).toEqual(['40']);
    foldLines(state, [
      JSON.stringify({
        v: 1,
        ts: STAMP,
        by: 'collector:main-health',
        op: 'note',
        subject: HEALTH_SUBJECT,
        note: 'paused',
        fields: { paused: true, pause_until: NOW.getTime() + 3_600_000 },
      }),
    ]);
    expect(freshStartHolds(state, NOW)(issue())).toBe(
      'main health paused fresh starts and it is outside what still starts',
    );
    expect(ids()).toEqual([]);
    expect(refusal([builder(1, first!)])).toBe(null);
  });

  test('an empty start wave list holds a fresh start but allows a takeover', () => {
    vi.spyOn(TASK_PROJECT, 'startWaves', 'get').mockReturnValue([]);
    expect(freshStartHolds(state, NOW)(issue())).toBe(
      'task.startWaves is empty, so no fresh task session starts',
    );
    expect(refusal([builder(1, first!)])).toBe(null);
  });

  test("a takeover starts whether or not the list includes the issue's wave", () => {
    const waves = vi.spyOn(TASK_PROJECT, 'startWaves', 'get');
    waves.mockReturnValue(['alpha']);
    expect(freshStartHolds(state, NOW)(issue())).toBe(
      'its wave is not in task.startWaves',
    );
    expect(refusal([builder(1, first!)])).toBe(null);
    foldLines(state, [
      JSON.stringify({
        v: 1,
        ts: STAMP,
        by: 'collector:backlog',
        op: 'set',
        subject: 'issue:40',
        fields: { wave: 'alpha' },
      }),
    ]);
    expect(refusal([builder(1, first!)])).toBe(null);
    waves.mockReturnValue(['beta']);
    expect(refusal([builder(1, first!)])).toBe(null);
  });

  test("the installation's cap reads the sessions Paseo lists and the review reserve", () => {
    writeFileSync(join(paths.root, REVIEW_ROLLOUT), '');
    const sessions = [builder(1, first!)];
    expect(refusal(sessions, { caps: { installation: 2, siblings: [] } })).toBe(
      "1 sessions run in all projects (1 builder, 0 review, reserving 1 for reviews), the installation's cap is 2 builder and review sessions (crewmill project cap)",
    );
    expect(refusal(sessions, { caps: { installation: 3, siblings: [] } })).toBe(
      null,
    );
  });
});
