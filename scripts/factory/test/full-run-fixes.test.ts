import { writeFileSync } from 'node:fs';
import { test, expect, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { fullRunFixes, personCancelled } from '../full-run-fixes.ts';
import { fixRunAt, withHeavyRuns } from '../heavy-runs.ts';
import { stateFile } from '../main-health-state.ts';
import { mainSafetyLine } from '../main-safety.ts';
import type { Runner } from '../runner.ts';
import type { CIRun } from '../release-ci.ts';

const project = {
  repo: 'owner/repo',
  base: 'main',
  workflow: 'ci.yml',
  owner: 'owner',
};
const now = Date.parse('2026-12-28T03:05:00Z');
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
const owner = { user: { login: 'owner' }, author_association: 'OWNER' };
function setup() {
  const root = testTempDir('fixes-');
  const tests = [1, 2, 3].map((id) => ({
    suite: 'browser',
    file: `spec/test${id}.spec.ts`,
    title: 'shows a page',
  }));
  const record = {
    unread: false,
    id: red.id,
    sha: red.head_sha,
    verdict: 'red',
    whole: true,
    tests,
    checks: [] as { job: string; step: string }[],
    updated: end,
    created: red.created_at,
    conclusion: red.conclusion,
  };
  const state = {
    records: [record],
    reasons: [],
    standing: { number: 10 },
    failing: tests.map((test, i) => ({ ...test, issues: [i + 1] })),
  };
  const pulls = tests.map((test, i) => ({
    ...owner,
    number: 100 + i,
    state: 'open',
    merged_at: null as string | null,
    body: `Fixes: issue ${i + 1}`,
    head: { repo: { full_name: project.repo } },
  }));
  const comment = { ...owner, id: 72, body: 'See #3' };
  const run = vi.fn<Runner>((_, args) => {
    const path = args.at(-1)!;
    const number = Number(path.split('/').at(-1));
    const response = path.includes('/issues?')
      ? tests.map((test, i) => ({
          ...owner,
          number: i + 1,
          title: test.file,
          state: 'closed',
          labels: [],
          body: '',
        }))
      : path.includes('/pulls?')
        ? pulls.filter((pull) => path.includes('state=' + pull.state + '&'))
        : path.includes('/comments?')
          ? [[comment]]
          : {
              ...owner,
              number,
              ...(number >= 100 ? { pull_request: {} } : {}),
              title: tests[number - 1]?.file ?? 'Main full CI red',
              comments: 1,
              labels: [],
              state: 'open',
              body: number === 10 ? 'draft #106 of #105' : '',
            };
    return { code: 0, stdout: JSON.stringify(response), stderr: '' };
  });
  const decide = (at = now, enabled = true, runs = [red]) => {
    writeFileSync(stateFile(root), JSON.stringify(state));
    return fullRunFixes(root, at, run, project, enabled, runs, []);
  };
  const land = (i: number) => {
    pulls[i]!.state = 'closed';
    pulls[i]!.merged_at = new Date(now).toISOString();
  };
  return { decide, land, root, state, record, pulls, run, comment };
}

test('all three fixes wait, partial landings and restarts retain the completion deadline, all landed make one run due', () => {
  const h = setup();
  const until = Date.parse(end) + 12 * 3600000;
  const first = h.decide().hold;
  expect(first).toMatchObject({ pulls: [100, 101, 102], until });
  withHeavyRuns(h.root, (heavy) => heavy.fixes(first));
  expect(mainSafetyLine(h.root, new Date(now))).toContain(
    '#100, #101, #102 until ' + new Date(until).toISOString(),
  );
  h.land(0);
  h.state.failing[0]!.issues = [];
  expect(h.decide(until - 1).hold).toMatchObject({ pulls: [101, 102], until });
  expect(h.decide(until)).toEqual({ due: true });
  h.land(1);
  h.land(2);
  expect(h.decide()).toEqual({ due: true });
});
test('a closed unmerged fix or a mere mention leaves one failing test uncovered', () => {
  const h = setup();
  h.pulls[0]!.state = 'closed';
  expect(h.decide().hold).toBeUndefined();
  h.pulls[0]!.state = 'open';
  h.pulls[0]!.body = 'See #1, spec/test1.spec.ts';
  expect(h.decide().hold).toBeUndefined();
});
test('only a trusted link from the standing issue covers the remaining spec', () => {
  const h = setup();
  h.state.failing[2]!.issues = [];
  expect(h.decide().hold?.pulls).toContain(102);
  h.comment.user = { login: 'outsider' };
  h.comment.author_association = 'NONE';
  expect(h.decide().hold).toBeUndefined();
});
test('unreadable pulls, a run-level failure, or an opt-out let dispatch proceed', () => {
  const h = setup();
  expect(h.decide(now, false).hold).toBeUndefined();
  h.record.tests[0]!.file = '<run-level failure>';
  expect(h.decide().hold).toBeUndefined();
  h.record.tests[0]!.file = 'spec/test1.spec.ts';
  h.record.checks.push({ job: 'build', step: 'compile' });
  expect(h.decide().hold).toBeUndefined();
  h.record.checks = [];
  h.run.mockReturnValue({ code: 1, stdout: '', stderr: '' });
  expect(h.decide().hold).toBeUndefined();
});
test('a cancellation preserves the red, a subsequent full dispatch takes its place', () => {
  const h = setup();
  withHeavyRuns(h.root, (heavy) => heavy.fixes(h.decide().hold));
  const next = { ...red, id: 202, conclusion: 'cancelled' };
  expect(h.decide(now, true, [next, red]).hold?.id).toBe(201);
  for (const display_title of [
    'Nightly full CI',
    'Full CI',
    'Main CI safety net',
  ]) {
    expect(
      h.decide(now, true, [
        { ...next, display_title, status: 'queued', conclusion: null },
        red,
      ]),
    ).toEqual({});
  }
});
test('skips cancellation as a verdict and uses the original red completion after a restart', () => {
  const h = setup();
  const cancelled = {
    ...h.record,
    id: 202,
    created: new Date(now).toISOString(),
    conclusion: 'cancelled',
    updated: new Date(now).toISOString(),
  };
  h.state.records.push(cancelled);
  expect(
    h.decide(now, true, [red, { ...red, id: 202, conclusion: 'cancelled' }])
      .hold?.until,
  ).toBe(Date.parse(end) + 12 * 3600000);
});
test('an unjudged attempt waits from completion, then returns to normal cadence and a green clears it', () => {
  const h = setup();
  withHeavyRuns(h.root, (heavy) => heavy.fixes(h.decide().hold));
  expect(h.decide(now, true, [{ ...red, run_attempt: 2 }])).toEqual({
    awaiting: red.id,
  });
  expect(
    h.decide(Date.parse(end) + 30 * 60_000, true, [{ ...red, run_attempt: 2 }]),
  ).toEqual({});
  h.state.records.push({
    ...h.record,
    verdict: 'green',
    id: 202,
    created: new Date(now).toISOString(),
  });
  expect(h.decide()).toEqual({});
  expect(
    h.decide(now, true, [{ ...red, id: 202, conclusion: 'success' }, red]),
  ).toEqual({});
});
test('a listed manual dispatch replaces the held run without a second dispatch even after a client timeout', () => {
  const h = setup();
  withHeavyRuns(h.root, (heavy) => heavy.fixes(h.decide().hold));
  const manual = {
    ...red,
    id: 214,
    created_at: new Date(now).toISOString(),
    status: 'in_progress',
    conclusion: null,
    display_title: 'Full CI',
  };
  expect(h.decide(now, true, [manual, red])).toEqual({});
  expect(fixRunAt(h.root)).toBe(now);
});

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

test.each(['red', 'green'])(
  'a finished red 210 waits for health still judging 201 %s, bounded by completion across restarts',
  (verdict) => {
    const h = setup();
    h.record.verdict = verdict;
    const latest = {
      ...red,
      id: 210,
      created_at: new Date(now - 50000).toISOString(),
      updated_at: new Date(now - 10000).toISOString(),
    };
    const runs = [latest, red];
    const deadline = Date.parse(latest.updated_at) + 30 * 60_000;
    expect(h.decide(now, true, runs)).toEqual({ awaiting: 210 });
    expect(h.decide(deadline - 1, true, runs)).toEqual({ awaiting: 210 });
    expect(h.decide(deadline, true, runs)).toEqual({});
    h.state.records.push({
      ...h.record,
      id: 210,
      created: latest.created_at,
      updated: latest.updated_at,
      verdict: 'red',
    });
    expect(h.decide(now, true, runs).hold?.id).toBe(210);
    h.state.records.at(-1)!.verdict = 'green';
    expect(h.decide(now, true, runs)).toEqual({});
  },
);
test('a skipped duplicate nightly and a cancellation leave the previous red in force', () => {
  const h = setup();
  const duplicate = {
    ...red,
    id: 210,
    event: 'schedule',
    conclusion: 'success',
  };
  h.state.records.push({
    ...h.record,
    verdict: 'skip',
    id: 210,
    conclusion: 'success',
  });
  expect(h.decide(now, true, [duplicate, red]).hold?.id).toBe(red.id);
  expect(
    h.decide(now, true, [
      { ...duplicate, id: 211, conclusion: 'cancelled' },
      duplicate,
      red,
    ]).hold?.id,
  ).toBe(red.id);
});
test('a refused read, disabled waits and closed unmerged fixes release an existing hold at ordinary cadence', () => {
  const h = setup();
  withHeavyRuns(h.root, (heavy) => heavy.fixes(h.decide().hold));
  expect(h.decide(now, false)).toEqual({});
  h.pulls[0]!.state = 'closed';
  expect(h.decide()).toEqual({});
  h.pulls[0]!.state = 'open';
  h.run.mockReturnValueOnce({ code: 1, stdout: '', stderr: 'timeout' });
  expect(h.decide()).toEqual({});
  expect(h.decide().hold?.pulls).toHaveLength(3);
});
test('a landing during CI covers its spec even if health first saw the already closed issue', () => {
  const h = setup();
  h.state.failing[0]!.issues = [];
  h.land(0);
  h.pulls[0]!.merged_at = new Date(Date.parse(end) - 60000).toISOString();
  expect(h.decide().hold?.pulls).toEqual([101, 102]);
  expect(
    h.run.mock.calls.some(([, args]) => args[1]?.includes('state=closed')),
  ).toBe(true);
  h.pulls[0]!.merged_at = new Date(
    Date.parse(red.created_at) - 1,
  ).toISOString();
  expect(h.decide()).toEqual({});
});
test('one landed fix and two open need a complete closed list even if the listing times out', () => {
  const h = setup();
  withHeavyRuns(h.root, (heavy) => heavy.fixes(h.decide().hold));
  h.land(0);
  const read = h.run.getMockImplementation()!;
  h.run.mockImplementation((cmd, args, opts) =>
    args[1]?.includes('state=closed')
      ? { code: 1, stderr: 'timeout', stdout: '' }
      : read(cmd, args, opts),
  );
  expect(h.decide()).toEqual({});
});

test('a trusted repository member can supply the link through TaskStore and a missing author cannot', () => {
  const h = setup();
  h.state.failing[2]!.issues = [];
  h.comment.user = { login: 'maintainer' };
  h.comment.author_association = 'MEMBER';
  expect(h.decide().hold?.pulls).toContain(102);
  h.comment.author_association = 'NONE';
  expect(h.decide().hold).toBeUndefined();
});
test('a full page of closed pulls reaches the next page only as far back as the tested SHA', () => {
  const h = setup();
  h.land(0);
  const read = h.run.getMockImplementation()!;
  let last = red.created_at;
  h.run.mockImplementation((cmd, args, opts) => {
    const path = args[1]!;
    if (path.includes('state=closed') && path.includes('&page=1')) {
      const records = Array.from({ length: 100 }, (_, i) => ({
        ...h.pulls[0],
        number: 500 + i,
        body: 'unrelated',
        updated_at: last,
      }));
      return { code: 0, stdout: JSON.stringify(records), stderr: '' };
    }
    return read(cmd, args, opts);
  });
  expect(h.decide().hold?.pulls).toEqual([101, 102]);
  expect(h.run.mock.calls.some(([, args]) => args[1]?.endsWith('page=2'))).toBe(
    true,
  );
  last = new Date(Date.parse(red.created_at) - 1).toISOString();
  h.run.mockClear();
  expect(h.decide()).toEqual({});
  expect(h.run.mock.calls.some(([, args]) => args[1]?.endsWith('page=2'))).toBe(
    false,
  );
});

test('draft references and a trusted comment naming a pull do not erase coverage, but unreadable issue evidence does', () => {
  const h = setup();
  h.comment.body = 'See #3 and pending PR #100';
  h.pulls[0]!.body = 'Closes #106\nFixes: issue 1';
  expect(h.decide().hold?.pulls).toEqual([100, 101, 102]);
  expect(
    h.run.mock.calls.filter(([, args]) => args[1]?.endsWith('/106')),
  ).toHaveLength(2);
  const read = h.run.getMockImplementation()!;
  h.run.mockImplementation((cmd, args, opts) =>
    args[1]?.endsWith('/1')
      ? { code: 1, stdout: '', stderr: 'timeout' }
      : read(cmd, args, opts),
  );
  expect(h.decide()).toEqual({});
});

test('unrelated landings never consume the issue budget when one of three fixes has landed', () => {
  const h = setup();
  withHeavyRuns(h.root, (heavy) => heavy.fixes(h.decide().hold));
  h.land(0);
  h.state.failing[0]!.issues = [];
  const template = h.pulls[0]!;
  const unrelated = Array.from({ length: 45 }, (_, i) => ({
    ...template,
    number: 800 + i,
    body: 'Fixes: issue ' + (500 + i),
  }));
  h.pulls.unshift(...unrelated);
  h.run.mockClear();
  expect(h.decide().hold?.pulls).toEqual([101, 102]);
  expect(
    h.run.mock.calls.filter(([, args]) => args[1]?.includes('state=closed')),
  ).toHaveLength(1);
  expect(h.run.mock.calls.some(([, args]) => args[1]?.match(/\/5\d\d$/))).toBe(
    false,
  );
});

test('closed issue recovery after forty unrelated merges reads one task list and stops at coverage', () => {
  const h = setup();
  h.land(0);
  h.state.failing[0]!.issues = [];
  const landed = h.pulls[0]!;
  h.pulls.unshift(
    ...Array.from({ length: 40 }, (_, i) => ({
      ...landed,
      number: 800 + i,
      body: 'Closes #' + (500 + i),
    })),
  );
  const read = h.run.getMockImplementation()!;
  h.run.mockImplementation((cmd, args, opts) => {
    const response = read(cmd, args, opts);
    if (args[1]?.includes('state=closed') && args[1]?.includes('/pulls?')) {
      const page = JSON.parse(response.stdout);
      page.push(
        ...Array.from({ length: 100 - page.length }, () => ({ state: 'open' })),
      );
      return { ...response, stdout: JSON.stringify(page) };
    }
    return response;
  });
  expect(h.decide().hold?.pulls).toEqual([101, 102]);
  expect(
    h.run.mock.calls.filter(([, args]) => args[1]?.includes('/issues?')),
  ).toHaveLength(1);
  expect(h.run.mock.calls.some(([, args]) => args[1]?.endsWith('page=2'))).toBe(
    false,
  );
});

test.each(['red', 'skip'])(
  'an unread %s verdict waits for evidence through the same deadline as a missing attempt',
  (verdict) => {
    const h = setup();
    const next = { ...red, id: 209 };
    h.state.records.push({ ...h.record, id: 209, verdict, unread: true });
    expect(h.decide(now, true, [next, red])).toEqual({ awaiting: 209 });
    const deadline = Date.parse(end) + 30 * 60000;
    expect(h.decide(deadline - 1, true, [next, red])).toEqual({
      awaiting: 209,
    });
    expect(h.decide(deadline, true, [next, red])).toEqual({});
    h.state.records.at(-1)!.unread = false;
    expect(h.decide(now, true, [next, red]).hold?.id).toBe(
      verdict === 'red' ? 209 : red.id,
    );
  },
);
