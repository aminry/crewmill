import { expect, test } from 'vitest';
import { checkRunnerExposure, FORK_APPROVAL } from '../runner-exposure.ts';
import type { RunResult, Runner } from '../runner.ts';

const ok = (body: unknown): RunResult => ({
  code: 0,
  stdout: JSON.stringify(body),
  stderr: '',
});

/** GitHub as a map of API path to answer; anything else fails. */
function github(answers: Record<string, RunResult>) {
  const calls: string[] = [];
  const run: Runner = (command, args) => {
    expect(command).toBe('gh');
    const path = args[1]!;
    calls.push(path);
    return answers[path] ?? { code: 1, stdout: '', stderr: 'HTTP 404' };
  };
  return { run, calls };
}

const repo = 'example-owner/factory';
const publicRepo = (runners: number, policy: string) => ({
  [`repos/${repo}`]: ok({ private: false }),
  [`repos/${repo}/actions/runners?per_page=1`]: ok({ total_count: runners }),
  [`repos/${repo}/actions/permissions/fork-pr-contributor-approval`]: ok({
    approval_policy: policy,
  }),
});

test('only a public repository missing an identity gets a warning', () => {
  const { run } = github(publicRepo(0, FORK_APPROVAL));
  expect(checkRunnerExposure(run, [repo], repo).lines.join(' ')).toContain(
    'commitIdentity',
  );
  expect(
    checkRunnerExposure(run, [repo], undefined).lines.join(' '),
  ).not.toContain('commitIdentity');
  const hidden = github({ ['repos/' + repo]: ok({ private: true }) });
  expect(
    checkRunnerExposure(hidden.run, [repo], repo).lines.join(' '),
  ).not.toContain('commitIdentity');
});

test('a public repository with no self-hosted runner and approval for every outside contributor passes', () => {
  const { run } = github(publicRepo(0, FORK_APPROVAL));
  expect(checkRunnerExposure(run, [repo])).toEqual({
    ok: true,
    lines: [
      `runner exposure ${repo}: public, no self-hosted runner, approval all_external_contributors`,
    ],
  });
});

test('a public repository with a self-hosted runner alerts', () => {
  const { run } = github(publicRepo(6, FORK_APPROVAL));
  const report = checkRunnerExposure(run, [repo]);
  expect(report.ok).toBe(false);
  expect(report.lines).toEqual([
    `runner exposure ${repo}: ALERT public, 6 self-hosted runner(s) registered, which a fork's pull request can name`,
  ]);
});

test('a public repository that does not ask before every outside contributor alerts', () => {
  const { run } = github(publicRepo(0, 'first_time_contributors'));
  const report = checkRunnerExposure(run, [repo]);
  expect(report.ok).toBe(false);
  expect(report.lines).toEqual([
    `runner exposure ${repo}: ALERT public, fork pull request approval is first_time_contributors, not all_external_contributors`,
  ]);
});

test('both problems are named together', () => {
  const { run } = github(
    publicRepo(1, 'first_time_contributors_new_to_github'),
  );
  expect(checkRunnerExposure(run, [repo]).lines[0]).toBe(
    `runner exposure ${repo}: ALERT public, 1 self-hosted runner(s) registered, which a fork's pull request can name; fork pull request approval is first_time_contributors_new_to_github, not all_external_contributors`,
  );
});

test('a private repository is not checked further, and a repository listed twice is read once', () => {
  const { run, calls } = github({ [`repos/${repo}`]: ok({ private: true }) });
  expect(checkRunnerExposure(run, [repo, repo.toUpperCase()])).toEqual({
    ok: true,
    lines: [`runner exposure ${repo}: private, not checked`],
  });
  expect(calls).toEqual([`repos/${repo}`]);
});

test.each([
  ['the repository', `repos/${repo}`],
  ['the runners', `repos/${repo}/actions/runners?per_page=1`],
  [
    'the approval policy',
    `repos/${repo}/actions/permissions/fork-pr-contributor-approval`,
  ],
])('a failed read of %s alerts instead of passing', (_, path) => {
  const answers: Record<string, RunResult> = publicRepo(0, FORK_APPROVAL);
  delete answers[path];
  const report = checkRunnerExposure(github(answers).run, [repo]);
  expect(report.ok).toBe(false);
  expect(report.lines[0]).toMatch(
    new RegExp(`^runner exposure ${repo}: ALERT could not check \\(`),
  );
});

test('an answer without a visibility or a count alerts', () => {
  for (const answers of [
    { ...publicRepo(0, FORK_APPROVAL), [`repos/${repo}`]: ok({}) },
    {
      ...publicRepo(0, FORK_APPROVAL),
      [`repos/${repo}/actions/runners?per_page=1`]: ok({}),
    },
  ])
    expect(checkRunnerExposure(github(answers).run, [repo]).ok).toBe(false);
});
