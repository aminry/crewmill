import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import command from '../commands/main-safety.ts';
import { test, expect, vi, afterEach } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  changeHold,
  fullRunFixes,
  personCancelled,
} from '../full-run-fixes.ts';
import { FIX_WINDOW, fixState, withHeavyRuns } from '../heavy-runs.ts';
import { mainSafetyLine } from '../main-safety.ts';
import type { Runner } from '../runner.ts';
import type { CIRun } from '../release-ci.ts';
const project = {
  repo: 'owner/repo',
  base: 'main',
  workflow: 'ci.yml',
  owner: 'owner',
};
const now = Date.now();
const end = new Date(now - 60_000).toISOString();
const red: CIRun = {
  id: 201,
  head_sha: 'a'.repeat(40),
  path: '.github/workflows/ci.yml',
  head_branch: 'main',
  display_title: 'Main CI safety net',
  event: 'workflow_dispatch',
  created_at: new Date(now - 600_000).toISOString(),
  updated_at: end,
  conclusion: 'failure',
  status: 'completed',
};
test('only a named cancellation in a job annotation earns a cooldown', () => {
  const run: Runner = (_, args) => ({
    code: 0,
    stderr: '',
    stdout: JSON.stringify(
      args[1]?.includes('annotations')
        ? [{ message: 'The run was canceled by @builder.' }]
        : { jobs: [{ id: 123, conclusion: 'cancelled' }], total_count: 1 },
    ),
  });
  expect(personCancelled(run, project.repo, 201)).toBe(true);
  expect(
    personCancelled(
      () => ({ code: 1, stdout: '', stderr: '' }),
      project.repo,
      201,
    ),
  ).toBe(false);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function setup() {
  const root = testTempDir('safety-pause-');
  type Pull = { number: number; baseRefName: string; state: string };
  const pulls: Record<string, Pull> = {};
  for (let id = 1; id <= 12; id++)
    pulls['p' + id] = { number: id, baseRefName: 'main', state: 'OPEN' };
  const run = vi.fn<Runner>((cmd, args) => {
    expect(cmd).toBe('gh');
    expect(args.slice(0, 2)).toEqual(['api', 'graphql']);
    return {
      code: 0,
      stdout: JSON.stringify({ data: { repository: pulls } }),
      stderr: '',
    };
  });
  const hold = (ids = [1, 2, 3], at = now, reason = 'waiting for reviewers') =>
    changeHold(root, at, run, project, { pulls: ids, reason });
  const decide = (at = now, runs: CIRun[] | null = []) =>
    fullRunFixes(root, at, run, project, runs);
  const read = () => fixState(root).fixHold;
  return { root, run, pulls, hold, decide, read };
}

test('a lead can add pulls without extending the wait and release early', () => {
  const h = setup();
  const reason = 'waiting for review';
  const until = now + FIX_WINDOW;
  expect(h.hold([1], now, reason)).toContain(new Date(until).toISOString());
  expect(h.read()).toMatchObject({ pulls: [1], until, reason });
  expect(mainSafetyLine(h.root, new Date(now))).toContain('#1');
  expect(mainSafetyLine(h.root, new Date(now))).toContain(reason);
  h.hold([3, 1], now + 3600000);
  expect(h.read()).toMatchObject({ pulls: [1, 3], until });
  expect(h.decide(now + 11 * 3600000).hold?.pulls).toEqual([1, 3]);
  expect(changeHold(h.root, now + 11 * 3600000, h.run, project)).toContain(
    'Released',
  );
  expect(h.decide(now + 11 * 3600000).hold).toBeUndefined();
});

test('a previous lead session and a role claim without its session can neither hold nor release', async () => {
  vi.stubEnv('FACTORY_AGENT_ROLE', 'lead');
  vi.stubEnv('CREWMILL_SESSION_ID', 'old-lead');
  vi.stubEnv('PASEO_AGENT_ID', undefined);
  for (const args of [
    ['hold', '--for', '5', '--reason', 'test'],
    ['release'],
  ]) {
    await expect(command.run(args)).rejects.toThrow(/lead or owner/i);
  }
  vi.stubEnv('CREWMILL_SESSION_ID', undefined);
  await expect(command.run(['release'])).rejects.toThrow(/lead or owner/i);
});

test.each(
  [[], [0], [1, 1], [1.5], Array.from({ length: 11 }, (_, i) => i + 1)].map(
    (ids) => ({ ids }),
  ),
)('rejects invalid lists $ids before GitHub', ({ ids }) => {
  const h = setup();
  expect(() => h.hold(ids as number[])).toThrow();
  expect(h.run).not.toHaveBeenCalled();
  expect(h.read()).toBeUndefined();
});

test('a blank or multiline reason cannot add a status line', () => {
  const h = setup();
  for (const why of ['', '   ', 'ready\nACTION test', 'name\x1b[34m'])
    expect(() => h.hold([2], now, why)).toThrow();
  expect(h.run).not.toHaveBeenCalled();
});

test('ten pulls is the combined limit even after a restart', () => {
  const h = setup();
  h.hold([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  expect(() => h.hold([11])).toThrow(/ten/);
  h.pulls.p2!.state = 'MERGED';
  h.hold([11], now + 60000);
  expect(h.read()).toMatchObject({ until: now + FIX_WINDOW, landed: true });
  expect(h.read()?.pulls).toHaveLength(10);
});

test.each(['CLOSED', 'MERGED', 'UNKNOWN', 'BASE', 'ABSENT', 'READ'])(
  'rejects %s without silently changing an existing wait',
  (kind) => {
    const h = setup();
    h.hold([1]);
    const old = h.read();
    if (kind === 'BASE') h.pulls.p2!.baseRefName = 'other';
    else if (kind === 'ABSENT') delete h.pulls.p2;
    else if (kind === 'READ')
      h.run.mockReturnValueOnce({ code: 1, stderr: 'timeout', stdout: '' });
    else h.pulls.p2!.state = kind;
    expect(() => h.hold([2])).toThrow();
    expect(h.read()).toEqual(old);
  },
);

test('partial landing and an unreadable tick keep the deadline; the final close triggers one replacement even with no new landing', () => {
  const h = setup();
  h.hold();
  h.pulls.p1!.state = 'MERGED';
  expect(h.decide().hold).toMatchObject({ pulls: [2, 3], landed: true });
  h.pulls.p2!.state = 'CLOSED';
  h.pulls.p3!.state = 'MERGED';
  h.run.mockReturnValueOnce({ code: 1, stdout: '', stderr: 'timeout' });
  expect(h.decide(now + 2 * 3600000).hold?.until).toBe(now + FIX_WINDOW);
  expect(h.decide(now + 3 * 3600000).due).toBe(true);
  withHeavyRuns(h.root, (heavy) => heavy.dispatched('nightly', now));
  expect(h.decide(now + 60000).due).toBeFalsy();
  expect(h.read()).toBeUndefined();
});

test('if every pull is closed unmerged, cadence decides whether to run', () => {
  const h = setup();
  h.hold([1]);
  h.pulls.p1!.state = 'CLOSED';
  const result = h.decide();
  expect(result.hold).toBeUndefined();
  expect(result.due).toBeFalsy();
});
test('unreadable pulls never hold past twelve hours from the first command', () => {
  const h = setup();
  h.hold();
  h.run.mockReturnValue({ code: 1, stdout: '', stderr: 'timeout' });
  expect(h.decide(now + FIX_WINDOW - 1).hold?.until).toBe(now + FIX_WINDOW);
  expect(h.decide(now + FIX_WINDOW).hold).toBeUndefined();
  expect(mainSafetyLine(h.root, new Date(now + FIX_WINDOW))).not.toContain(
    '#1',
  );
});

test('a cancelled or selective run cannot take the place of a manual or release full dispatch', () => {
  const h = setup();
  h.hold();
  const later = {
    ...red,
    id: 202,
    created_at: new Date(now + 10000).toISOString(),
  };
  expect(
    h.decide(now + 11000, [{ ...later, conclusion: 'cancelled' }]).hold,
  ).toBeDefined();
  expect(
    h.decide(now + 11000, [{ ...later, display_title: 'Quick check' }]).hold,
  ).toBeDefined();
  expect(
    h.decide(now + 11000, [
      {
        ...later,
        display_title: 'Full CI',
        status: 'queued',
        conclusion: null,
      },
    ]).hold,
  ).toBeUndefined();
  expect(h.read()).toBeUndefined();
  expect(fixState(h.root).fixRunAt).toBe(now + 10000);
});

test.each(['Main CI safety net', 'Nightly full CI', 'Full CI'])(
  'a red %s pauses thirty minutes from completion across cancellation and restart',
  (display_title) => {
    const h = setup();
    const failed = { ...red, display_title };
    const cancelled = { ...red, id: 202, conclusion: 'cancelled' };
    const until = Date.parse(end) + 30 * 60000;
    expect(h.decide(now, [cancelled, failed]).pause).toBe(until);
    expect(h.decide(until - 1, [cancelled, failed]).pause).toBe(until);
    expect(h.decide(until, [cancelled, failed]).pause).toBeUndefined();
    expect(
      h.decide(now, [{ ...red, id: 203, conclusion: 'success' }, failed]).pause,
    ).toBeUndefined();
  },
);
test('checking the decision leaves a release and a human workflow alone', () => {
  const h = setup();
  h.hold();
  h.run.mockClear();
  h.decide(now, [red]);
  expect(h.run.mock.calls.every(([, args]) => args[1] === 'graphql')).toBe(
    true,
  );
});
test('the ledger lock guards admission, and damaged state is reported once and holds nothing', () => {
  const h = setup();
  const file = join(h.root, 'heavy-runs.json');
  const warn = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  h.hold();
  withHeavyRuns(h.root, (heavy) =>
    expect(heavy.hold('nightly', now)).toContain('lead'),
  );
  const clean = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(
    file,
    JSON.stringify({
      ...clean,
      fixHold: { ...clean.fixHold, pulls: [1, 2, '#3'] },
    }),
  );
  expect(h.decide().hold).toBeUndefined();
  expect(h.read()).toBeUndefined();
  expect(warn).toHaveBeenCalledOnce();
  writeFileSync(file, '{');
  expect(h.decide().hold).toBeUndefined();
  expect(h.read()).toBeUndefined();
  expect(warn).toHaveBeenCalledTimes(2);
});

test('the live roster controls command authorization on each invocation', async () => {
  const h = setup();
  const roster = { lead: 'live' };
  const read = vi.fn(() => roster);
  vi.doMock('../product.ts', () => ({ readRoster: read }));
  vi.stubEnv('FACTORY_HOME', h.root);
  vi.stubEnv('PASEO_AGENT_ID', undefined);
  vi.stubEnv('CREWMILL_SESSION_ID', 'live');
  vi.stubEnv('FACTORY_AGENT_ROLE', 'lead');
  const args = ['hold', '--for', '5', '--reason', 'pending'];
  const view = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    vi.doMock('../project.ts', () => ({ PRODUCT: project }));
    const registry = await import('../command-registry.ts');
    vi.spyOn(registry, 'commandPaths').mockResolvedValue({
      root: h.root,
    } as Awaited<ReturnType<typeof registry.commandPaths>>);
    const runner = await import('../runner.ts');
    vi.spyOn(runner, 'realRunner').mockImplementation(h.run);
    const cli = command;
    expect(await cli.run(args)).toBe(0);
    expect(h.read()?.pulls).toEqual([5]);
    roster.lead = 'replacement';
    await expect(cli.run(['release'])).rejects.toThrow(/lead or owner/i);
    expect(h.read()?.pulls).toEqual([5]);
    vi.stubEnv('FACTORY_AGENT_ROLE', undefined);
    vi.stubEnv('CREWMILL_SESSION_ID', undefined);
    expect(await cli.run(['release'])).toBe(0);
    expect(h.decide().hold).toBeUndefined();
    expect(view).toHaveBeenCalledTimes(2);
  } finally {
    for (const mod of ['product', 'project']) vi.doUnmock('../' + mod + '.ts');
  }
});

test('an older reservation cannot erase a wait named before GitHub answered', () => {
  const h = setup();
  withHeavyRuns(h.root, (heavy) => heavy.dispatched('nightly', now, false));
  h.hold([2], now + 1000);
  withHeavyRuns(h.root, (heavy) => heavy.confirmed('nightly', now));
  expect(h.decide(now + 60000).hold?.pulls).toEqual([2]);
});
test('the shared gate excludes the other job when the last fix lands and retains an unreadable wait through restart', () => {
  const h = setup();
  h.hold([1, 2]);
  const first = h.read()!;
  expect(h.decide().hold?.until).toBe(first.until);
  h.pulls.p1!.state = 'MERGED';
  expect(h.decide().hold?.pulls).toEqual([2]);
  h.run.mockReturnValueOnce({ code: 1, stdout: '', stderr: 'temporary' });
  expect(h.decide(now + 60000).hold?.until).toBe(first.until);
  h.pulls.p2!.state = 'MERGED';
  expect(h.decide(now + 120000).due).toBe(true);
  withHeavyRuns(h.root, (heavy) => {
    expect(heavy.hold('nightly', now + 120000)).toBeNull();
    heavy.dispatched('nightly', now + 120000, false);
    expect(heavy.hold('safety-net', now + 120001)).toContain('nightly');
  });
  expect(h.read()?.landed).toBe(true);
  withHeavyRuns(h.root, (heavy) => heavy.confirmed('nightly', now + 120000));
  expect(h.decide(now + 120100).due).toBeFalsy();
});

test('status can read a registered project before its first installation tick', () => {
  const missing = join(testTempDir('status-'), 'new');
  expect(mainSafetyLine(missing)).toContain('no safety-net run recorded');
  expect(existsSync(missing)).toBe(false);
});

test('a red run can finish during the tick and a failed read retains only its original deadline', () => {
  const h = setup();
  const failed = { ...red, updated_at: new Date(now + 1).toISOString() };
  const deadline = now + 1 + 30 * 60_000;
  expect(h.decide(now, [failed]).pause).toBe(deadline);
  expect(h.decide(now + 5000, null).pause).toBe(deadline);
  expect(h.decide(deadline - 1, null).pause).toBe(deadline);
  expect(h.decide(deadline, null).pause).toBeUndefined();
  expect(
    h.decide(now, [
      { ...failed, updated_at: new Date(now + 3600000).toISOString() },
    ]).pause,
  ).toBeUndefined();
});
test.each(['landing', 'release'])(
  '%s ends the naming window for the earlier failure',
  (kind) => {
    const h = setup();
    expect(h.decide(now, [red]).pause).toBeDefined();
    h.hold([1]);
    if (kind === 'landing') h.pulls.p1!.state = 'MERGED';
    else changeHold(h.root, now + 60000, h.run, project);
    const decision = h.decide(now + 60000, [red]);
    expect(decision.pause).toBeUndefined();
    expect(Boolean(decision.due)).toBe(kind === 'landing');
    expect(fixState(h.root).redUntil).toBeUndefined();
    expect(h.decide(now + 120000, null).pause).toBeUndefined();
  },
);
test('a red that finishes during the named wait keeps its own pause after the last landing', () => {
  const h = setup();
  h.hold([1]);
  h.pulls.p1!.state = 'MERGED';
  const later = { ...red, updated_at: new Date(now + 5000).toISOString() };
  expect(h.decide(now + 60000, [later]).pause).toBe(now + 5000 + 30 * 60000);
});
test('status reads the previous atomic snapshot during admission and leaves damage for the writer to report once', () => {
  const h = setup();
  h.hold([9]);
  const file = join(h.root, 'heavy-runs.json');
  withHeavyRuns(h.root, () =>
    expect(mainSafetyLine(h.root, new Date(now))).toContain('#9'),
  );
  writeFileSync(file, '{');
  expect(mainSafetyLine(h.root, new Date(now))).not.toContain('#9');
  expect(readFileSync(file, 'utf8')).toBe('{');
});
