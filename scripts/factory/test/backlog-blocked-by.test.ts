import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { candidates } from '../claims.ts';
import { collect } from '../collect.ts';
import { backlog } from '../collectors/backlog.ts';
import { factoryPaths } from '../log.ts';
import { PRODUCT_REPO } from '../project.ts';
import type { Runner } from '../runner.ts';
import { watchLines } from '../resets/watch.ts';
import { current } from '../state.ts';
import { statusLines } from '../status.ts';

const now = new Date('2026-12-14T07:00:00Z');
const repoUrl = `https://api.github.com/repos/${PRODUCT_REPO}`;
const endpoint = `repos/${PRODUCT_REPO}/issues`;
const ok = (data: unknown) => ({
  code: 0,
  stdout: JSON.stringify(data),
  stderr: '',
});

interface Fake {
  number: number;
  state: 'open' | 'closed';
  state_reason: string | null;
  body: string;
  blockedBy: number[];
  /** Left out of the closed list, as an issue of a wave the backlog does not list. */
  hidden?: boolean;
  /** Another repository's issue of that number blocks it instead. */
  foreign?: boolean;
}

/** Ten open issues and one closed: 11 is done, 12 is open, 13 closed as not planned. */
function world(
  issues: Fake[],
  options: {
    failBlockers?: boolean;
    /** What the dependencies read returns, whatever the issue's blockers are. */
    respond?: (issue: number) => unknown;
    remaining?: number;
  } = {},
) {
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('shop-blocked-by-') });
  const labels = ['role:platform', 'wave:factory'].map((name) => ({ name }));
  const byNumber = new Map(issues.map((one) => [one.number, one]));
  const shape = (one: Fake) => ({
    number: one.number,
    id: 10_000 + one.number,
    title: `Work ${one.number}`,
    labels,
    state: one.state,
    state_reason: one.state_reason,
    closed_at: null,
    body: one.body,
    repository_url: repoUrl,
    issue_dependencies_summary: {
      blocked_by: one.blockedBy.filter((n) => byNumber.get(n)?.state === 'open')
        .length,
      total_blocked_by: one.blockedBy.length,
      blocking: 0,
      total_blocking: 0,
    },
  });
  const calls: string[] = [];
  const run: Runner = (command, args) => {
    const path = args[1] ?? '';
    calls.push(path);
    if (path === 'rate_limit')
      return ok({
        resources: {
          core: { limit: 5000, remaining: options.remaining ?? 5000 },
        },
      });
    if (path.startsWith(`${endpoint}?state=open&`))
      return ok(issues.filter((one) => one.state === 'open').map(shape));
    if (path.startsWith(`${endpoint}?state=closed&`))
      return ok(
        issues
          .filter((one) => one.state === 'closed' && !one.hidden)
          .map(shape),
      );
    const blocked =
      /\/issues\/(\d+)\/dependencies\/blocked_by\?per_page=100$/.exec(path);
    if (blocked) {
      if (options.failBlockers)
        return { code: 1, stdout: '', stderr: 'HTTP 502' };
      if (options.respond) return ok(options.respond(Number(blocked[1])));
      return ok(
        byNumber.get(Number(blocked[1]))!.blockedBy.map((n) => {
          const one = byNumber.get(n)!;
          return one.foreign
            ? {
                ...shape(one),
                repository_url: 'https://api.github.com/repos/acme/other',
              }
            : shape(one);
        }),
      );
    }
    const single = /\/issues\/(\d+)$/.exec(path);
    if (single && byNumber.has(Number(single[1])))
      return ok(shape(byNumber.get(Number(single[1]))!));
    throw new Error(`unexpected: ${command} ${args.join(' ')}`);
  };
  const sync = () => {
    const result = collect([backlog], { paths, run, now: () => now })[0];
    return { ok: result?.ok, state: current(paths) };
  };
  return { sync, calls };
}

const issue = (number: number, extra: Partial<Fake> = {}): Fake => ({
  number,
  state: 'open',
  state_reason: null,
  body: '',
  blockedBy: [],
  ...extra,
});

const blockers = [
  issue(11, { state: 'closed', state_reason: 'completed' }),
  issue(12),
  issue(13, { state: 'closed', state_reason: 'not_planned' }),
];

const waiting = (state: ReturnType<typeof current>, number: number) =>
  state.subjects[`issue:${number}`]?.fields.waiting_for_issues;

describe('GitHub "blocked by" issue dependencies', () => {
  test('backlog skips all issue reads below the shared quota floor and preserves its state', () => {
    const quota = { remaining: 5000 };
    const w = world([issue(20)], quota);
    expect(w.sync().state.subjects['issue:20']?.state).toBe('open');
    quota.remaining = 1999;
    w.calls.length = 0;
    const skipped = w.sync();
    expect(skipped.ok).toBe(false);
    expect(w.calls).toEqual(['rate_limit']);
    expect(skipped.state.subjects['issue:20']?.state).toBe('open');
    expect(skipped.state.collectors.backlog?.error).toContain('under 40%');
  });
  test('an issue blocked only through GitHub waits for its open blocker', () => {
    const w = world([...blockers, issue(20, { blockedBy: [11, 12] })]);
    const { ok: collected, state } = w.sync();
    expect(collected).toBe(true);
    expect(state.subjects['issue:20']?.fields.issue_dependencies).toEqual([
      '11',
      '12',
    ]);
    expect(waiting(state, 20)).toEqual(['12']);
    expect(
      candidates(state, 'platform', now).map(({ id }) => id),
    ).not.toContain('20');
  });

  test('an issue blocked only through its body line waits as before', () => {
    const w = world([...blockers, issue(21, { body: 'Depends on: #12, #11' })]);
    const { state } = w.sync();
    expect(state.subjects['issue:21']?.fields.issue_dependencies).toEqual([
      '12',
      '11',
    ]);
    expect(waiting(state, 21)).toEqual(['12']);
    expect(w.calls.some((path) => path.includes('/dependencies/'))).toBe(false);
  });

  test('an issue blocked through both lists each blocker once', () => {
    const w = world([
      ...blockers,
      issue(22, { body: 'Depends on: #12, #13', blockedBy: [13, 11] }),
    ]);
    const { state } = w.sync();
    expect(state.subjects['issue:22']?.fields.issue_dependencies).toEqual([
      '12',
      '13',
      '11',
    ]);
    expect(waiting(state, 22)).toEqual(['12', '13']);
  });

  test('an issue whose blockers are all completed is claimable', () => {
    const w = world([...blockers, issue(23, { blockedBy: [11] })]);
    const { state } = w.sync();
    expect(waiting(state, 23)).toEqual([]);
    expect(candidates(state, 'platform', now).map(({ id }) => id)).toContain(
      '23',
    );
  });

  test('an issue with no blockers costs no dependency read', () => {
    const w = world([...blockers, issue(24)]);
    w.sync();
    expect(w.calls.some((path) => path.includes('/dependencies/'))).toBe(false);
  });

  test('a failed blocker read fails the pass instead of freeing the issue', () => {
    const w = world([...blockers, issue(25, { blockedBy: [12] })], {
      failBlockers: true,
    });
    const { ok: collected, state } = w.sync();
    expect(collected).toBe(false);
    expect(state.subjects['issue:25']).toBeUndefined();
  });

  test('a blocker that is open in another repository waits under its own name', () => {
    // The same number is done here, and 26 itself shares its number with the blocker.
    const w = world([
      ...blockers,
      issue(26, { blockedBy: [11, 12] }),
      { ...issue(12), foreign: true },
    ]);
    const { state } = w.sync();
    expect(waiting(state, 26)).toEqual(['acme/other#12']);
    expect(
      candidates(state, 'platform', now).map(({ id }) => id),
    ).not.toContain('26');
  });

  test('a blocker from a foreign repository that is done frees the issue', () => {
    const w = world([
      ...blockers,
      issue(27, { blockedBy: [11] }),
      {
        ...issue(11, { state: 'closed', state_reason: 'completed' }),
        foreign: true,
      },
    ]);
    expect(waiting(w.sync().state, 27)).toEqual([]);
  });

  test('closed blockers cost no read of their own', () => {
    const w = world([
      issue(28, { blockedBy: [31, 32], state: 'open' }),
      issue(31, { state: 'closed', state_reason: 'completed', hidden: true }),
      issue(32, { state: 'closed', state_reason: 'completed', hidden: true }),
    ]);
    const { state } = w.sync();
    expect(waiting(state, 28)).toEqual([]);
    expect(w.calls.filter((path) => /\/issues\/3[12]$/.test(path))).toEqual([]);
  });

  test.each([
    {
      name: 'a full page',
      respond: () => Array.from({ length: 100 }, (_, i) => ({ number: i + 1 })),
    },
    { name: 'fewer blockers than GitHub counts', respond: () => [] },
    { name: 'a blocker without a number', respond: () => [{ state: 'open' }] },
    {
      name: 'a blocker that is a pull request',
      respond: () => [
        {
          number: 12,
          state: 'open',
          repository_url: repoUrl,
          pull_request: {},
        },
      ],
    },
    {
      name: 'a blocker of an unknown repository',
      respond: () => [
        { number: 12, state: 'open', repository_url: 'https://example.com/x' },
      ],
    },
    {
      name: 'the issue as its own blocker',
      respond: () => [{ number: 29, state: 'open', repository_url: repoUrl }],
    },
    { name: 'a payload that is no list', respond: () => ({ number: 12 }) },
    {
      name: 'a blocker named twice',
      respond: () => [
        { number: 12, state: 'open', repository_url: repoUrl },
        { number: 12, state: 'open', repository_url: repoUrl },
      ],
      blockedBy: [12, 13],
    },
  ] as { name: string; respond: () => unknown; blockedBy?: number[] }[])(
    'fails the pass on $name',
    ({ respond, blockedBy }) => {
      const w = world(
        [...blockers, issue(29, { blockedBy: blockedBy ?? [12] })],
        { respond },
      );
      const { ok: collected, state } = w.sync();
      expect(collected).toBe(false);
      expect(state.subjects['issue:29']).toBeUndefined();
    },
  );

  test('a blocker GitHub now reports open waits though a closed list said done', () => {
    // 11 is closed as completed in the backlog's list, and open in the blocker read.
    const w = world([...blockers, issue(30, { blockedBy: [11] })], {
      respond: () => [{ number: 11, state: 'open', repository_url: repoUrl }],
    });
    expect(waiting(w.sync().state, 30)).toEqual(['11']);
  });
});

// A chain filed with `Depends on: issue N` lines read as no dependencies, so
// builders started tasks before their prerequisites (issue 362).
describe('Depends on lines through the backlog collector', () => {
  const report = (state: ReturnType<typeof current>) =>
    statusLines({
      state,
      now,
      watch: [],
      capacity: [],
      cost: null,
      costAt: null,
      factoryMerge: null,
    });
  // The line is left out when there is none, for the report's line budget.
  const listsUnread = (state: ReturnType<typeof current>) =>
    report(state).some((line) => line.startsWith('Unread Depends on lines'));

  test('an issue whose line names issue N waits for that issue as one naming #N does', () => {
    const w = world([
      ...blockers,
      issue(31, { body: '## Goal\nDepends on: issue 12, issue 11\n' }),
      issue(32, { body: 'Depends on: #12, issue #11' }),
    ]);
    const { state } = w.sync();
    for (const number of [31, 32]) {
      expect(
        state.subjects[`issue:${number}`]?.fields.issue_dependencies,
      ).toEqual(['12', '11']);
      expect(waiting(state, number)).toEqual(['12']);
      expect(state.subjects[`issue:${number}`]?.fields).not.toHaveProperty(
        'depends_on_unread',
      );
    }
    const offered = candidates(state, 'platform', now).map(({ id }) => id);
    expect(offered).not.toContain('31');
    expect(offered).not.toContain('32');
    expect(listsUnread(state)).toBe(false);
  });

  test('an issue whose line names nothing read is told to the lead once and listed in status', () => {
    const unread = issue(33, {
      body: '## Goal\n- Depends on: #12, PR #456\n',
    });
    const w = world([...blockers, unread, issue(34)]);
    const { state } = w.sync();
    expect(state.subjects['issue:33']?.fields.depends_on_unread).toEqual([
      '- Depends on: #12, PR #456',
    ]);
    // It waits for nothing, which is why the lead hears of it.
    expect(waiting(state, 33)).toEqual([]);
    expect(
      watchLines(state, now).filter((line) =>
        line.startsWith('ACTION issue-depends-unread '),
      ),
    ).toEqual(['ACTION issue-depends-unread issue:33 unread 0']);
    const lines = report(state);
    const at = lines.findIndex((line) =>
      line.startsWith('Unread Depends on lines: '),
    );
    expect(lines[at]).toBe(
      'Unread Depends on lines: 1 (write Depends on: #N or Depends on: issue N, comma separated, on a line of its own)',
    );
    expect(lines[at + 1]).toBe(
      '  #33: "- Depends on: #12, PR #456" names nothing dispatch reads, so it starts without waiting (Work 33)',
    );
    // Fixed on the issue, the next pass clears it from both.
    unread.body = '## Goal\nDepends on: #12\n';
    const after = w.sync().state;
    expect(after.subjects['issue:33']?.fields).not.toHaveProperty(
      'depends_on_unread',
    );
    expect(waiting(after, 33)).toEqual(['12']);
    expect(
      watchLines(after, now).some((line) =>
        line.startsWith('ACTION issue-depends-unread '),
      ),
    ).toBe(false);
    expect(listsUnread(after)).toBe(false);
  });

  test('a Markdown Depends on table row holds dispatch on open issues and warns on unread cells', () => {
    const tableWaiting = issue(35, {
      body: '| Field | Value |\n| --- | --- |\n| Depends on | #12, issue 11 |\n',
    });
    const tableNone = issue(36, {
      body: '| Field | Value |\n| --- | --- |\n| Depends on | - |\n',
    });
    const tableUnread = issue(37, {
      body: '| Field | Value |\n| --- | --- |\n| Depends on | auth migration |\n',
    });
    const w = world([...blockers, tableWaiting, tableNone, tableUnread]);
    const { state } = w.sync();

    expect(state.subjects['issue:35']?.fields.issue_dependencies).toEqual([
      '12',
      '11',
    ]);
    expect(waiting(state, 35)).toEqual(['12']);
    expect(state.subjects['issue:35']?.fields).not.toHaveProperty(
      'depends_on_unread',
    );
    expect(state.subjects['issue:36']?.fields.issue_dependencies).toEqual([]);
    expect(state.subjects['issue:36']?.fields).not.toHaveProperty(
      'depends_on_unread',
    );
    expect(state.subjects['issue:37']?.fields.depends_on_unread).toEqual([
      '| Depends on | auth migration |',
    ]);

    const offered = candidates(state, 'platform', now).map(({ id }) => id);
    expect(offered).not.toContain('35');
    expect(offered).toContain('36');

    expect(
      watchLines(state, now).filter((line) =>
        line.startsWith('ACTION issue-depends-unread '),
      ),
    ).toEqual(['ACTION issue-depends-unread issue:37 unread 0']);
    const lines = report(state);
    const at = lines.findIndex((line) =>
      line.startsWith('Unread Depends on lines: '),
    );
    expect(at).toBeGreaterThanOrEqual(0);
    expect(lines[at + 1]).toBe(
      '  #37: "| Depends on | auth migration |" names nothing dispatch reads, so it starts without waiting (Work 37)',
    );

    // Replacing the unread cell with an issue number clears the warning and waits on it.
    tableUnread.body =
      '| Field | Value |\n| --- | --- |\n| Depends on | #12 |\n';
    const after = w.sync().state;
    expect(after.subjects['issue:37']?.fields).not.toHaveProperty(
      'depends_on_unread',
    );
    expect(waiting(after, 37)).toEqual(['12']);
    expect(listsUnread(after)).toBe(false);
  });
});
