import { writeFileSync } from 'node:fs';
import { test, expect, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { fullRunFixes, personCancelled } from '../full-run-fixes.ts';
import { withHeavyRuns } from '../heavy-runs.ts';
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
  const comment = { ...owner, body: 'See #3' };
  const run = vi.fn<Runner>((_, args) => {
    const path = args[1]!;
    const number = Number(path.split('/').at(-1));
    const response = path.includes('/pulls?')
      ? pulls
      : path.includes('/comments?')
        ? [comment]
        : {
            ...owner,
            number,
            title: tests[number - 1]?.file ?? 'Main full CI red',
            comments: 1,
            body: '',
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
test('a new attempt or a later green releases the hold before dispatch', () => {
  const h = setup();
  withHeavyRuns(h.root, (heavy) => heavy.fixes(h.decide().hold));
  expect(h.decide(now, true, [{ ...red, run_attempt: 2 }])).toEqual({
    due: true,
  });
  h.state.records.push({
    ...h.record,
    verdict: 'green',
    id: 202,
    created: new Date(now).toISOString(),
  });
  expect(h.decide()).toEqual({});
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
