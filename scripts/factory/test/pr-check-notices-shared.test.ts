// Check notices of a project whose repository is the factory's, with a
// required check from a second workflow (issue 75): its pass read a Draft
// workflow the repository does not have, and its Factory CI runs never held
// the other workflow's check, so no owner heard of a result. A check that keeps
// failing is logged with its reason and told to the lead once.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { parse } from 'yaml';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  FAILED_TICKS,
  LISTING_FAILURES,
  failureReason,
  prCheckNotices,
} from '../pr-check-notices.ts';
import type { Contracts } from '../contract-notices.ts';
import { emptyContractState } from '../contract-runs.ts';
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

/** The pull requests whose owner marker repair the pass defers. */
const recovery = vi.hoisted(() => ({ deferred: new Set<number>() }));
vi.mock('../pr-owner-recovery.ts', () => ({
  ownerRecovery: () => (_repo: string, pull: { number: number }) =>
    recovery.deferred.has(pull.number) ? { kind: 'defer' } : { kind: 'none' },
}));

/** Whether the pass's private state writes fail, as on a read-only folder. */
const writes = vi.hoisted(() => ({ fail: false }));
vi.mock('../seat-state.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../seat-state.ts')>();
  return {
    ...actual,
    writePrivate: (path: string, text: string) => {
      if (writes.fail) throw new Error('EACCES: permission denied');
      actual.writePrivate(path, text);
    },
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
    /** GitHub's answer to the open pull requests listing, or its error output. */
    listing: 'ok' as 'ok' | string,
    /** The open pull requests beside #64, each on its own branch and head. */
    others: [] as number[],
    /** The pull requests whose runs query fails, when not every one. */
    failingOnly: undefined as number[] | undefined,
    /** Called as the open pull requests are listed. */
    onList: (): void => undefined,
    /** Called as a pull request's runs are read. */
    onRuns: (n: number): void => void n,
    /** The installation's contract results, while its contract runs are on. */
    contracts: null as Contracts | null,
    /** The body of the pull requests beside #64. */
    otherBody: `<!-- factory-owner: ${owner} -->`,
  };
  writes.fail = false;
  recovery.deferred.clear();
  const headOf = (n: number) =>
    n === number ? head : n.toString(16).padStart(40, 'e');
  const branchOf = (n: number) =>
    n === number ? branch : `backend-a/issue-${n}`;
  const runOf = (n: number) => runId + n - number;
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
    const pullOf = (n: number) => ({
      number: n,
      state: 'open',
      draft: true,
      mergeable: true,
      title: 'A draft',
      body:
        n === number ? `<!-- factory-owner: ${owner} -->` : github.otherBody,
      labels: [],
      base: {
        sha: 'b'.repeat(40),
        ref: FACTORY.base,
        repo: { full_name: FACTORY.repo },
      },
      head: {
        sha: headOf(n),
        ref: branchOf(n),
        repo: { full_name: FACTORY.repo },
      },
    });
    const numbers = [number, ...github.others];
    if (at.startsWith('pulls?state=open&')) github.onList();
    if (at.startsWith('pulls?state=open&'))
      return github.listing === 'ok'
        ? answer(numbers.map(pullOf))
        : { stdout: '', stderr: github.listing, code: 1 };
    const one = numbers.find((n) => at === `pulls/${n}`);
    if (one) return answer(pullOf(one));
    if (at.includes('/check-runs?')) return answer({ check_runs: [] });
    // The factory's repository has no Draft workflow.
    if (at.startsWith('actions/workflows/draft-checks.yml/'))
      return {
        stdout: '{"message":"Not Found","status":"404"}',
        stderr: 'gh: Not Found (HTTP 404)\n{"message":"Not Found"}',
        code: 1,
      };
    if (at.startsWith(`actions/workflows/${FACTORY_CI}/runs?`)) {
      const query = new URLSearchParams(at.split('?')[1]);
      const n = numbers.find((one) => branchOf(one) === query.get('branch'))!;
      github.onRuns(n);
      if (
        github.runs !== 'ok' &&
        (!github.failingOnly || github.failingOnly.includes(n))
      )
        return { stdout: '', stderr: github.runs, code: 1 };
      const listed = [
        {
          id: runOf(n),
          path: `.github/workflows/${FACTORY_CI}`,
          run_attempt: 1,
          event: 'pull_request',
          status: 'completed',
          conclusion: 'success',
          head_sha: headOf(n),
          head_branch: branchOf(n),
          head_repository: { full_name: FACTORY.repo },
          pull_requests: [{ number: n }],
        },
      ];
      return answer({ workflow_runs: listed, total_count: 1 });
    }
    if (/^actions\/runs\/\d+\/attempts\/1\/jobs\?per_page=100$/.test(at))
      return answer({ jobs: github.jobs, total_count: github.jobs.length });
    throw new Error(`unexpected call ${path}`);
  });
  const tick = () =>
    prCheckNotices({
      run,
      paths: {
        root: dirname(stateFile),
        log: join(dirname(stateFile), 'log'),
        lock: join(dirname(stateFile), 'lock'),
        state: join(dirname(stateFile), 'state'),
      },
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
      contracts: github.contracts,
    });
  const saved = (key = subject) =>
    (JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, object>)[
      key
    ];
  const listingSaved = () =>
    JSON.parse(
      readFileSync(join(dirname(stateFile), LISTING_FAILURES), 'utf8'),
    ) as Record<string, object>;
  return {
    github,
    stateFile,
    headOf,
    listingSaved,
    notices,
    output,
    run,
    saved,
    tick,
    told,
  };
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
    'pr-check-notices: the lead could not be told of 1 repeated failures',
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
      `ACTION check-notices-failing: the check notice pass failed on ${FAILED_TICKS} or more ticks in a row, so the owners of these get no CI result notice: ${subject} at ${head} (${FAILED_TICKS + 1} ticks): gh api repos/`,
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

test('the streaks of one tick reach the lead in one message', () => {
  const { github, headOf, saved, tick, told } = fixture();
  github.others = [65];
  github.runs = 'gh: HTTP 502: Bad Gateway';
  for (let ticks = 0; ticks < FAILED_TICKS + 1; ticks++) tick();
  expect(told).toHaveLength(1);
  const [message] = told;
  for (const n of [number, 65])
    expect(message).toContain(
      `${FACTORY.repo}#${n} at ${headOf(n)} (${FAILED_TICKS} ticks): gh api repos/`,
    );
  expect(message!.split('failed: gh: HTTP 502: Bad Gateway')).toHaveLength(3);
  for (const n of [number, 65])
    expect(saved(`${FACTORY.repo}#${n}`)).toMatchObject({ failureTold: true });
});

test('one message names at most ten streaks and counts the rest', () => {
  const { github, saved, tick, told } = fixture();
  github.others = Array.from({ length: 11 }, (_, at) => 65 + at);
  github.runs = 'gh: HTTP 502: Bad Gateway';
  for (let ticks = 0; ticks < FAILED_TICKS + 1; ticks++) tick();
  expect(told).toHaveLength(1);
  expect(told[0]!.match(/ ticks\): /g)).toHaveLength(10);
  expect(told[0]!.endsWith('; and 2 more in the watch log')).toBe(true);
  // Each one is told, named or counted, so none is told again.
  for (const n of [number, ...github.others])
    expect(saved(`${FACTORY.repo}#${n}`)).toMatchObject({ failureTold: true });
});

test("a failed write of one pull request's streak leaves the next one checked", () => {
  const { github, headOf, notices, output, tick } = fixture();
  github.others = [65];
  github.runs = 'gh: HTTP 502: Bad Gateway';
  github.failingOnly = [number];
  // The state folder refuses writes from #64's check until #65's.
  github.onRuns = (n) => {
    writes.fail = n === number;
  };
  expect(tick()).toBe(false);
  expect(output).toContain(
    `pr-check-notices: ${subject}: could not record its failed checks: EACCES: permission denied`,
  );
  expect(output.filter((line) => line.includes('could not verify'))).toEqual([
    expect.stringMatching(
      new RegExp(
        `^pr-check-notices: ${subject}: could not verify and report checks: gh api .* failed: gh: HTTP 502: Bad Gateway$`,
      ),
    ),
  ]);
  expect(notices).toEqual([
    `Factory CI green for ${FACTORY.repo}#65 at ${headOf(65)}. https://github.com/${FACTORY.repo}/actions/runs/${runId + 1}`,
  ]);
});

test('a repository whose open pull requests cannot be listed is told once', () => {
  const { github, listingSaved, output, tick, told } = fixture();
  github.listing = 'gh: HTTP 503: Service Unavailable';
  for (let ticks = 0; ticks < FAILED_TICKS + 1; ticks++)
    expect(tick()).toBe(false);
  expect(output.at(-1)).toMatch(
    new RegExp(
      `^pr-check-notices: ${FACTORY.repo}: could not list open pull requests: gh api .* failed: gh: HTTP 503: Service Unavailable$`,
    ),
  );
  expect(told).toHaveLength(1);
  expect(told[0]).toMatch(
    new RegExp(
      `so the owners of these get no CI result notice: ${FACTORY.repo}, listing its open pull requests \\(${FAILED_TICKS} ticks\\): gh api .* failed: gh: HTTP 503: Service Unavailable$`,
    ),
  );
  expect(listingSaved()).toEqual({
    [FACTORY.repo]: { failedTicks: FAILED_TICKS + 1, failureTold: true },
  });

  // A listing that works again ends the streak.
  github.listing = 'ok';
  expect(tick()).toBe(true);
  expect(listingSaved()).toEqual({});
});

test("a failed write of a listing's streak keeps the listing's reason", () => {
  const { github, output, tick } = fixture();
  github.listing = 'gh: HTTP 503: Service Unavailable';
  writes.fail = true;
  expect(tick()).toBe(false);
  expect(output).toEqual([
    `pr-check-notices: ${FACTORY.repo}: could not record its failed listings: EACCES: permission denied`,
    expect.stringMatching(
      new RegExp(
        `^pr-check-notices: ${FACTORY.repo}: could not list open pull requests: gh api .* failed: gh: HTTP 503: Service Unavailable$`,
      ),
    ),
  ]);
});

test("a failed write that clears a listing's streak leaves its pull requests checked", () => {
  const { github, listingSaved, notices, output, tick } = fixture();
  github.listing = 'gh: HTTP 503: Service Unavailable';
  expect(tick()).toBe(false);
  expect(listingSaved()).toEqual({ [FACTORY.repo]: { failedTicks: 1 } });

  // The listing works again, but its streak cannot be cleared from the file.
  github.listing = 'ok';
  github.onList = () => {
    writes.fail = true;
  };
  github.onRuns = () => {
    writes.fail = false;
  };
  expect(tick()).toBe(false);
  expect(output.at(-1)).toBe(
    `pr-check-notices: ${FACTORY.repo}: could not record its failed listings: EACCES: permission denied`,
  );
  expect(notices).toEqual([green]);
});

test('a repository no longer watched loses its listing streak', () => {
  const { listingSaved, stateFile, tick } = fixture();
  const file = join(dirname(stateFile), LISTING_FAILURES);
  writeFileSync(file, JSON.stringify({ 'other/repo': { failedTicks: 2 } }));
  expect(tick()).toBe(true);
  expect(listingSaved()).toEqual({});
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

test('a red contract run on a head tells its owner once beside the check notice, and the lead for a pull request with no live owner (issue 190)', () => {
  const { github, notices, output, tick, told } = fixture();
  const other = 65;
  github.others = [other];
  // The second pull request's owner is no session of this project.
  github.otherBody =
    '<!-- factory-owner: 00000000-0000-4000-8000-000000000000 -->';
  const state = emptyContractState();
  const red = (n: number, at: string) => {
    state.heads[at] = {
      subject: `pr:${n}`,
      pairs: '{}',
      contexts: ['Contract: project 1'],
      results: {
        'Contract: project 1': {
          state: 'failed',
          at: '2026-12-25T10:00:00Z',
          reason: 'the contract tests failed',
          test: 'scripts/factory/contract/hooks.test.ts > hooks > runs',
          log: `${at.slice(0, 12)}-p1-abcdef.log`,
        },
      },
      at: '2026-12-25T10:00:00Z',
    };
  };
  red(number, head);
  const otherHead = other.toString(16).padStart(40, 'e');
  red(other, otherHead);
  github.contracts = { home: '/factory-home', state };
  expect(tick()).toBe(true);
  expect(output).toEqual([]);
  expect(notices).toEqual([
    green,
    `Contract runs red for ${subject} at ${head}: Contract: project 1: the contract tests failed, first failing test scripts/factory/contract/hooks.test.ts > hooks > runs, log /factory-home/contract-runs/${head.slice(0, 12)}-p1-abcdef.log. The merge job does not land this head until every contract suite passes on it: read the log and fix the cause; a new head runs again, and so does a suite that failed against a project's default branch once that branch moves. https://github.com/${FACTORY.repo}/pull/${number}`,
  ]);
  expect(told).toEqual([
    expect.stringMatching(
      new RegExp(
        `^ACTION contract-red-unowned: ${FACTORY.repo}#${other} at eeeeeeee has no live builder session as its owner`,
      ),
    ),
  ]);
  // The next pass tells nobody again.
  expect(tick()).toBe(true);
  expect(notices).toHaveLength(2);
  expect(told).toHaveLength(1);
});

test('a pull request whose owner marker repair waits is told of its red contract run only once repaired, not to the lead meanwhile (issue 190)', () => {
  const { github, notices, tick, told } = fixture();
  const state = emptyContractState();
  state.heads[head] = {
    subject: `pr:${number}`,
    pairs: '{}',
    contexts: ['Contract: project 1'],
    results: {
      'Contract: project 1': {
        state: 'failed',
        at: '2026-12-25T10:00:00Z',
        reason: 'the contract tests failed',
      },
    },
    at: '2026-12-25T10:00:00Z',
  };
  github.contracts = { home: '/factory-home', state };
  // The stale marker names a session that is gone: the repair waits.
  github.otherBody = '';
  recovery.deferred.add(number);
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);
  expect(told).toEqual([]);
  // Repaired, the owner hears.
  recovery.deferred.clear();
  expect(tick()).toBe(true);
  expect(notices).toEqual([
    green,
    expect.stringMatching(
      new RegExp(`^Contract runs red for ${subject} at ${head}: `),
    ),
  ]);
  expect(told).toEqual([]);
});
