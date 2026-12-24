// Check notices of a project whose repository is the factory's, with a
// required check from a second workflow (issue 75): its pass read a Draft
// workflow the repository does not have, and its Factory CI runs never held
// the other workflow's check, so no owner heard of a result. A check that keeps
// failing is logged with its reason and told to the lead once.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { parse } from 'yaml';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  FAILED_TICKS,
  failureReason,
  prCheckNotices,
} from '../pr-check-notices.ts';
import { FACTORY, FACTORY_CI } from '../project.ts';
import type { Runner } from '../runner.ts';

vi.mock('../project.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../project.ts')>();
  const [check] = actual.FACTORY.requiredChecks;
  return {
    ...actual,
    PRODUCT: { ...actual.PRODUCT, repo: actual.FACTORY.repo },
    FACTORY: {
      ...actual.FACTORY,
      // The second workflow's check, as the factory's own public-text check.
      requiredChecks: [
        ...actual.FACTORY.requiredChecks,
        { ...check!, name: 'Public text' },
      ],
    },
    sharedRepository: () => true,
  };
});

const owner = '7a0d3c2e-51b4-4f6a-8e2d-9c1b0a3f4e5d';
const head = 'd'.repeat(40);
// A long branch, as a builder's: the runs query then outgrew the error's cut.
const branch = 'platform-c/issue-5-20261224-1650';
const number = 64;
const subject = `${FACTORY.repo}#${number}`;
const runId = 51636615460;

interface Job {
  name: string;
  status: string;
  conclusion: string;
}
const job = (name: string, conclusion = 'success'): Job => ({
  name,
  status: 'completed',
  conclusion,
});

function fixture() {
  const stateFile = join(testTempDir('pr-check-shared-'), 'notices.json');
  const notices: string[] = [];
  const told: string[] = [];
  const output: string[] = [];
  const github = {
    /** GitHub's answer to the runs query, or its error output. */
    runs: 'ok' as 'ok' | string,
    jobs: [
      job('Typecheck, lint and tests'),
      job('Contract projects', 'skipped'),
      job('Contract of ${{ matrix.project.repo }}', 'skipped'),
      job('Factory CI result'),
    ],
    leadAnswers: true,
  };
  const run = vi.fn<Runner>((command, args) => {
    expect(command).toBe('gh');
    const path = args[1]!;
    const answer = (value: unknown) => ({
      stdout: JSON.stringify(value),
      stderr: '',
      code: 0,
    });
    if (path === 'rate_limit') return answer({ resources: {} });
    const at = path.slice(`repos/${FACTORY.repo}/`.length);
    const pull = {
      number,
      state: 'open',
      draft: true,
      mergeable: true,
      title: 'A draft',
      body: `<!-- factory-owner: ${owner} -->`,
      labels: [],
      base: {
        sha: 'b'.repeat(40),
        ref: FACTORY.base,
        repo: { full_name: FACTORY.repo },
      },
      head: { sha: head, ref: branch, repo: { full_name: FACTORY.repo } },
    };
    if (at.startsWith('pulls?state=open&')) return answer([pull]);
    if (at === `pulls/${number}`) return answer(pull);
    if (at.startsWith(`commits/${head}/check-runs?`))
      return answer({ check_runs: [] });
    // The factory's repository has no Draft workflow.
    if (at.startsWith('actions/workflows/draft-checks.yml/'))
      return {
        stdout: '{"message":"Not Found","status":"404"}',
        stderr: 'gh: Not Found (HTTP 404)\n{"message":"Not Found"}',
        code: 1,
      };
    if (at.startsWith(`actions/workflows/${FACTORY_CI}/runs?`)) {
      if (github.runs !== 'ok')
        return { stdout: '', stderr: github.runs, code: 1 };
      const listed = [
        {
          id: runId,
          path: `.github/workflows/${FACTORY_CI}`,
          run_attempt: 1,
          event: 'pull_request',
          status: 'completed',
          conclusion: 'success',
          head_sha: head,
          head_branch: branch,
          head_repository: { full_name: FACTORY.repo },
          pull_requests: [{ number }],
        },
      ];
      return answer({ workflow_runs: listed, total_count: 1 });
    }
    if (at === `actions/runs/${runId}/attempts/1/jobs?per_page=100`)
      return answer({ jobs: github.jobs, total_count: github.jobs.length });
    throw new Error(`unexpected call ${path}`);
  });
  const tick = () =>
    prCheckNotices({
      run,
      stateFile,
      owners: new Set([owner]),
      notify: (_, message) => {
        notices.push(message);
        return true;
      },
      notifyLead: (message) => {
        told.push(message);
        return github.leadAnswers;
      },
      out: (line) => output.push(line),
      checkRequest: null,
    });
  const saved = () =>
    (JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, object>)[
      subject
    ];
  return { github, notices, output, run, saved, tick, told };
}

const green = `Factory CI green for ${subject} at ${head}. https://github.com/${FACTORY.repo}/actions/runs/${runId}`;

test('a project whose repository is the factory reads only Factory CI and hears its green', () => {
  const { notices, output, run, tick } = fixture();
  expect(tick()).toBe(true);
  expect(output).toEqual([]);
  expect(notices).toEqual([green]);
  expect(
    run.mock.calls.some(([, args]) => args[1]!.includes('draft-checks.yml')),
  ).toBe(false);
});

test('Factory CI runs the jobs its green needs, and not the public-text check', () => {
  const jobNames = (file: string) =>
    Object.values(
      (
        parse(
          readFileSync(
            join(import.meta.dirname, '../../../.github/workflows', file),
            'utf8',
          ),
        ) as { jobs: Record<string, { name?: string }> }
      ).jobs,
    ).map((one) => one.name);
  const ci = jobNames(FACTORY_CI);
  expect(ci).toEqual(
    expect.arrayContaining(['Typecheck, lint and tests', 'Factory CI result']),
  );
  expect(jobNames('public-text.yml')).toEqual(['Public text']);
  expect(ci).not.toContain('Public text');
});

test('a required check of another workflow does not hold back a green Factory CI run', () => {
  const { github, notices, tick } = fixture();
  // The run lists the second workflow's check only when it ran it: listed and
  // not passed, the run is not green.
  github.jobs.push(job('Public text', 'skipped'));
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);

  github.jobs.pop();
  expect(tick()).toBe(true);
  expect(notices).toEqual([green]);
});

test('a failed check logs its reason, and a streak is told to the lead once', () => {
  const { github, notices, output, saved, tick, told } = fixture();
  github.runs = 'gh: HTTP 502: Bad Gateway\n{"message":"Bad Gateway"}';
  const reason = `pr-check-notices: ${subject}: could not verify and report checks: gh api repos/${FACTORY.repo}/actions/workflows/${FACTORY_CI}/runs?event=pull_request`;
  for (let ticks = 1; ticks < FAILED_TICKS; ticks++) {
    expect(tick()).toBe(false);
    expect(told).toEqual([]);
  }
  expect(output).toHaveLength(FAILED_TICKS - 1);
  for (const line of output) {
    expect(line.startsWith(reason)).toBe(true);
    expect(line.endsWith('failed: gh: HTTP 502: Bad Gateway')).toBe(true);
  }

  // The lead is told on the streak's third tick, and a refused send is tried
  // on the next one.
  github.leadAnswers = false;
  expect(tick()).toBe(false);
  expect(output.at(-1)).toBe(
    `pr-check-notices: ${subject}: the lead could not be told of the repeated failure`,
  );
  github.leadAnswers = true;
  expect(tick()).toBe(false);
  expect(tick()).toBe(false);
  expect(told).toHaveLength(2);
  expect(told[0]).toBe(
    told[1]!.replace(`${FAILED_TICKS + 1} ticks`, `${FAILED_TICKS} ticks`),
  );
  expect(
    told[1]!.startsWith(
      `ACTION check-notices-failing ${subject} at ${head}: the check notice pass failed on ${FAILED_TICKS + 1} ticks in a row, so its owner gets no CI result notice. Reason: gh api repos/`,
    ),
  ).toBe(true);
  expect(told[1]!.endsWith('failed: gh: HTTP 502: Bad Gateway')).toBe(true);
  expect(saved()).toMatchObject({
    failedTicks: FAILED_TICKS + 2,
    failureTold: true,
  });
  expect(notices).toEqual([]);

  // A check that ends without an error ends the streak, and a new streak is
  // told again.
  github.runs = 'ok';
  expect(tick()).toBe(true);
  expect(notices).toEqual([green]);
  expect(saved()).not.toHaveProperty('failedTicks');
  expect(saved()).not.toHaveProperty('failureTold');
});

test('a new streak after a clean check is told again', () => {
  const { github, tick, told } = fixture();
  // Red, so each tick reads the runs again (a green head is not re-read).
  github.jobs[3] = job('Factory CI result', 'failure');
  github.runs = 'gh: HTTP 502: Bad Gateway';
  for (let ticks = 0; ticks < FAILED_TICKS; ticks++) tick();
  expect(told).toHaveLength(1);
  github.runs = 'ok';
  expect(tick()).toBe(true);
  github.runs = 'gh: HTTP 502: Bad Gateway';
  for (let ticks = 0; ticks < FAILED_TICKS; ticks++) tick();
  expect(told).toHaveLength(2);
});

test('a reason is one bounded printable line, withheld when it looks like a secret', () => {
  expect(failureReason(new Error('gh: Not Found (HTTP 404)\nbody'))).toBe(
    'gh: Not Found (HTTP 404)',
  );
  expect(failureReason(new Error(`x${'y'.repeat(300)}`))).toHaveLength(200);
  expect(failureReason(new Error('tab\there'))).toBe('tab?here');
  expect(failureReason(new Error(''))).toBe('the error has no message');
  expect(
    failureReason(new Error(`token=${'ghp_'}${'A1'.repeat(15)} rejected`)),
  ).toBe('the error is withheld, since it looks like it holds a GitHub token');
});
