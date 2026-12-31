// Burst review-gates-red grouping and fail-closed detection for GitHub
// installation HTTP 403 API rate limits (issue 928).
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  extractReviewGatesTarget,
  holdReviewGatesRateLimit,
  isInstallationRateLimitText,
  isStrictInstallationRateLimitLog,
  judgeInstallationRateLimitJobs,
  judgeInstallationRateLimitRun,
  MAX_LOG_BYTES,
  RATE_LIMIT_KIND,
  RATE_LIMIT_MAX_RETRIES,
  rateLimitBackoffMs,
  rateLimitIncidentLines,
  rateLimitRetryGate,
  readRateLimitBurst,
  readRateLimitRetry,
  recordRateLimitRetry,
  reviewGatesTargetMatches,
  type RateLimitDeps,
  type RateLimitJob,
  type RateLimitNote,
} from '../installation-rate-limit.ts';
import { withLock } from '../lock.ts';
import { factoryPaths } from '../log.ts';
import { PROJECT } from '../project.ts';
import type { Runner, RunResult } from '../runner.ts';
import { lineKey, notifyRoutes } from '../watch-notify.ts';
import { watchOperations, type WatchEvidence } from '../watch-operations.ts';

const ok = (value: unknown): RunResult => ({
  code: 0,
  stdout: typeof value === 'string' ? value : JSON.stringify(value),
  stderr: '',
});
const refused: RunResult = { code: 1, stdout: '', stderr: 'HTTP 502' };
const oneFailedStep = [{ name: 'Run step', conclusion: 'failure' }];

interface MockRun {
  run: number;
  jobs: RateLimitJob[];
  notes: Record<string, RateLimitNote[] | null>;
  logs?: Record<string, RunResult>;
}

function makePaths() {
  return factoryPaths({ FACTORY_HOME: testTempDir('rate-limit-403-') });
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse('2026-12-31T17:00:00.000Z');

describe('strict detection of GitHub installation HTTP 403 rate limits', () => {
  test('matches installation primary and secondary HTTP 403 rate-limit texts, including truncated review-gates-check secondary limits', () => {
    expect(
      isInstallationRateLimitText(
        'gh: API rate limit exceeded for installation ID 98765432. (HTTP 403)',
      ),
    ).toBe(true);
    expect(
      isInstallationRateLimitText(
        'review-gates-check: pulls/42: gh: API rate limit exceeded for installation ID 12345. (HTTP 403)',
      ),
    ).toBe(true);
    expect(
      isInstallationRateLimitText(
        'HttpError: API rate limit exceeded for installation ID 12345.',
      ),
    ).toBe(true);
    expect(
      isInstallationRateLimitText(
        'gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (HTTP 403)',
      ),
    ).toBe(true);
    expect(
      isInstallationRateLimitText(
        '\u001b[31mHTTP 403: API rate limit exceeded\u001b[0m',
      ),
    ).toBe(true);
    // Real review-gates-check.ts 160-char stderr slice cuts off "(HTTP 403)" on
    // both secondary and primary-without-ID installation rate-limit messages.
    const fullSecondaryStderr =
      'gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. If you reach out to GitHub Support for help, please include id (HTTP 403)';
    const truncatedSecondary =
      'review-gates-check: pulls/42: ' + fullSecondaryStderr.slice(0, 160);
    expect(truncatedSecondary.endsWith('(HT')).toBe(true);
    expect(isInstallationRateLimitText(truncatedSecondary)).toBe(true);

    const fullPrimaryNoIdStderr =
      'gh: API rate limit exceeded for installation. If you reach out to GitHub Support for help, please include the request ID ABCD:1234:5678:9ABC:6789ABCD and timestamp 2026-12-31 17:00:00 UTC. (HTTP 403)';
    const truncatedPrimaryNoId =
      'review-gates-check: pulls/42: ' + fullPrimaryNoIdStderr.slice(0, 160);
    expect(truncatedPrimaryNoId).not.toContain('403');
    expect(isInstallationRateLimitText(truncatedPrimaryNoId)).toBe(true);
    expect(
      isInstallationRateLimitText(
        'API rate limit exceeded for installation. If you reach out to GitHub Support for help.',
      ),
    ).toBe(true);
  });

  test('rejects user-ID rate limits, permission 403s, non-403 HTTP errors, and ordinary error text', () => {
    expect(
      isInstallationRateLimitText(
        'API rate limit exceeded for user ID 1. (HTTP 403)',
      ),
    ).toBe(false);
    expect(
      isInstallationRateLimitText(
        'API rate limit exceeded for user. (HTTP 403)',
      ),
    ).toBe(false);
    expect(
      isInstallationRateLimitText(
        'gh: API rate limit exceeded for user ID 42. (HTTP 403)',
      ),
    ).toBe(false);
    expect(
      isInstallationRateLimitText(
        'Resource not accessible by integration (HTTP 403)',
      ),
    ).toBe(false);
    expect(
      isInstallationRateLimitText(
        "review-gates-publish: could not read main's tip (HTTP 403)",
      ),
    ).toBe(false);
    expect(
      isInstallationRateLimitText(
        'gh: API rate limit exceeded for installation ID 12345. (HTTP 500)',
      ),
    ).toBe(false);
    expect(
      isInstallationRateLimitText('You have exceeded a secondary rate limit.'),
    ).toBe(false);
    expect(
      isInstallationRateLimitText('Process completed with exit code 1.'),
    ).toBe(false);
  });

  test('accepts bounded job logs whose failing step ends strictly on an installation HTTP 403 rate limit', () => {
    const ghLog = [
      '2026-12-31T16:55:01.100Z Run gh api --method GET repos/o/r/pulls',
      '2026-12-31T16:55:01.500Z gh: API rate limit exceeded for installation ID 445566. (HTTP 403)',
      '2026-12-31T16:55:01.510Z ##[error]Process completed with exit code 1.',
    ].join('\n');
    expect(isStrictInstallationRateLimitLog(ghLog)).toBe(true);

    const multilineLog = [
      '2026-12-31T16:55:01.100Z HTTP/2 403',
      '2026-12-31T16:55:01.101Z {"message":"You have exceeded a secondary rate limit.","status":"403"}',
      '2026-12-31T16:55:01.105Z ##[error]Process completed with exit code 1.',
    ].join('\n');
    expect(isStrictInstallationRateLimitLog(multilineLog)).toBe(true);

    const truncatedJudgeSecondaryLog = [
      '2026-12-31T16:55:01.100Z   PR: 42',
      '2026-12-31T16:55:01.500Z review-gates-check: pulls/42: ' +
        'gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. If you reach out to GitHub Support for help, please include id (HTTP 403)'.slice(
          0,
          160,
        ),
      '2026-12-31T16:55:01.510Z ##[error]Process completed with exit code 1.',
    ].join('\n');
    expect(isStrictInstallationRateLimitLog(truncatedJudgeSecondaryLog)).toBe(
      true,
    );

    const truncatedJudgePrimaryNoIdLog = [
      '2026-12-31T16:55:01.100Z   PR: 42',
      '2026-12-31T16:55:01.500Z review-gates-check: pulls/42: ' +
        'gh: API rate limit exceeded for installation. If you reach out to GitHub Support for help, please include the request ID ABCD:1234:5678:9ABC:6789ABCD and timestamp 2026-12-31 17:00:00 UTC. (HTTP 403)'.slice(
          0,
          160,
        ),
      '2026-12-31T16:55:01.510Z ##[error]Process completed with exit code 1.',
    ].join('\n');
    expect(isStrictInstallationRateLimitLog(truncatedJudgePrimaryNoIdLog)).toBe(
      true,
    );

    // Direct ##[error] 403 immediately before ##[error]Process completed with exit code 1.
    // (and zero-failure summaries) still pass.
    const directBeforeExitLog = [
      '2026-12-31T16:55:00.500Z   0 failed',
      '2026-12-31T16:55:01.500Z ##[error]gh: API rate limit exceeded for installation ID 445566. (HTTP 403)',
      '2026-12-31T16:55:01.510Z ##[error]Process completed with exit code 1.',
    ].join('\n');
    expect(isStrictInstallationRateLimitLog(directBeforeExitLog)).toBe(true);
  });

  test('rejects swallowed 403 warnings or earlier ##[error] 403 followed by any real failure, real failures before trailing 403, oversized logs, and multi-step failures', () => {
    const swallowed403 =
      '2026-12-31T16:55:00Z warning: gh: API rate limit exceeded for installation ID 123. (HTTP 403)';
    const earlierDirect403 =
      '2026-12-31T16:55:00Z ##[error]gh: API rate limit exceeded for installation ID 123. (HTTP 403)';
    for (const realFailure of [
      '  1 failed\n    [chromium] › login.spec.ts:12:5 › signs in',
      'FAILED tests/test_auth.py::test_login - assert 200 == 500',
      '--- FAIL: TestServer (0.01s)\nFAIL\tgithub.com/example/pkg\t0.12s',
      'not ok 1 - handles empty input',
      '✖ 1 problem (1 error, 0 warnings)',
      "Error: Cannot find module './missing.js'",
      'error: build failed',
    ]) {
      expect(
        isStrictInstallationRateLimitLog(
          `${swallowed403}\n${realFailure}\n##[error]Process completed with exit code 1.\n`,
        ),
        `swallowed403 before ${realFailure}`,
      ).toBe(false);
      // Earlier continue-on-error ##[error] 403 followed by a genuine failure
      // and then ##[error]Process completed with exit code 1. must fail closed.
      expect(
        isStrictInstallationRateLimitLog(
          `${earlierDirect403}\n${realFailure}\n##[error]Process completed with exit code 1.\n`,
        ),
        `earlier ##[error] 403 before ${realFailure}`,
      ).toBe(false);
    }

    // Genuine runner failures (Playwright, pytest, Go, TAP) followed by a
    // swallowed 403 as the last line before exit must fail closed.
    for (const runnerFailure of [
      '  1 failed\n    [chromium] › login.spec.ts:12:5 › signs in',
      'FAILED tests/test_auth.py::test_login - assert 200 == 500',
      '--- FAIL: TestServer (0.01s)',
      'not ok 1 - handles empty input',
    ]) {
      expect(
        isStrictInstallationRateLimitLog(
          `${runnerFailure}\ngh: API rate limit exceeded for installation ID 123. (HTTP 403)\n##[error]Process completed with exit code 1.\n`,
        ),
        `runnerFailure before trailing 403: ${runnerFailure}`,
      ).toBe(false);
    }

    // Stepping backward must not cross a ##[group] step boundary into an earlier ##[error] 403.
    expect(
      isStrictInstallationRateLimitLog(
        [
          earlierDirect403,
          '##[group]Run build',
          '##[error]Process completed with exit code 1.',
        ].join('\n'),
      ),
    ).toBe(false);

    // Genuine AssertionError more than 64 KiB before the end is still inspected and rejected.
    const filler = 'info: step progress line\n'.repeat(3_500);
    expect(filler.length).toBeGreaterThan(65_536);
    expect(
      isStrictInstallationRateLimitLog(
        [
          'AssertionError: expected 1 to be 2',
          filler,
          'gh: API rate limit exceeded for installation ID 123. (HTTP 403)',
          '##[error]Process completed with exit code 1.',
        ].join('\n'),
      ),
    ).toBe(false);

    // Oversized log (> MAX_LOG_BYTES) fails closed.
    expect(
      isStrictInstallationRateLimitLog(
        'a'.repeat(MAX_LOG_BYTES + 1) +
          '\ngh: API rate limit exceeded for installation ID 123. (HTTP 403)\n##[error]Process completed with exit code 1.\n',
      ),
    ).toBe(false);

    // Log with two exit errors (e.g. failed test step + failed always() step) fails closed.
    expect(
      isStrictInstallationRateLimitLog(
        [
          'some test failed',
          '##[error]Process completed with exit code 1.',
          'gh: API rate limit exceeded for installation ID 123. (HTTP 403)',
          '##[error]Process completed with exit code 1.',
        ].join('\n'),
      ),
    ).toBe(false);

    // Log without any ##[error] anchor fails closed.
    expect(
      isStrictInstallationRateLimitLog(
        'gh: API rate limit exceeded for installation ID 123. (HTTP 403)\n',
      ),
    ).toBe(false);

    // Non-403 ##[error] or review-gates-publish error fails closed.
    expect(
      isStrictInstallationRateLimitLog(
        [
          'gh: API rate limit exceeded for installation ID 123. (HTTP 403)',
          '##[error]Not one pull request number.',
        ].join('\n'),
      ),
    ).toBe(false);
    expect(
      isStrictInstallationRateLimitLog(
        [
          'review-gates-publish: abc12345 judged, but main is at def67890: not published',
          '##[error]Process completed with exit code 1.',
        ].join('\n'),
      ),
    ).toBe(false);
  });

  test('judges runs fail-closed across steps, annotations, logs, roll-ups, mixed and unreadable jobs', () => {
    const exitCode: RateLimitNote[] = [
      {
        annotation_level: 'failure',
        message: 'Process completed with exit code 1.',
      },
    ];
    const direct403: RateLimitNote[] = [
      {
        annotation_level: 'failure',
        message:
          'gh: API rate limit exceeded for installation ID 445566. (HTTP 403)',
      },
    ];
    const log403 =
      '2026-12-31T16:55:01Z review-gates-check: pulls/9: gh: API rate limit exceeded for installation ID 445566. (HTTP 403)\n##[error]Process completed with exit code 1.\n';

    const jobA: RateLimitJob = {
      id: 11,
      name: 'Judge review gates',
      conclusion: 'failure',
      completed_at: '2026-12-31T16:55:05Z',
      steps: oneFailedStep,
    };
    const jobB: RateLimitJob = {
      id: 12,
      name: 'Publish review gates',
      conclusion: 'failure',
      completed_at: '2026-12-31T16:55:10Z',
      steps: oneFailedStep,
    };
    const rollup: RateLimitJob = {
      id: 13,
      name: 'CI result',
      conclusion: 'failure',
      completed_at: '2026-12-31T16:55:12Z',
      steps: oneFailedStep,
    };

    // Sole direct 403 annotation with single failed step avoids reading logs.
    let logReads = 0;
    expect(
      judgeInstallationRateLimitJobs(
        [jobA],
        () => direct403,
        () => {
          logReads++;
          return '';
        },
      ),
    ).toEqual({
      verdict: 'rate-limit',
      blockedAt: '2026-12-31T16:55:05.000Z',
    });
    expect(logReads).toBe(0);

    // One exit-code annotation plus one 403 annotation MUST read the log (e.g. failed test + always() step).
    const twoFailedStepsJob: RateLimitJob = {
      ...jobA,
      steps: [
        { name: 'Run tests', conclusion: 'failure' },
        { name: 'Always report', conclusion: 'failure' },
      ],
    };
    expect(
      judgeInstallationRateLimitJobs(
        [twoFailedStepsJob],
        () => [...exitCode, ...direct403],
        () => log403,
      ),
    ).toEqual({ verdict: 'none' });

    // Even with one failed step and both exit-code + 403 annotations, an
    // earlier ##[error] 403 followed by any genuine failure and an exit error
    // returns verdict: 'none'.
    for (const realFailure of [
      '  1 failed\n    [chromium] › login.spec.ts:12:5 › signs in',
      'FAILED tests/test_auth.py::test_login - assert 200 == 500',
      '--- FAIL: TestServer (0.01s)',
      'not ok 1 - handles empty input',
      "Error: Cannot find module './missing.js'",
      'error: build failed',
    ]) {
      expect(
        judgeInstallationRateLimitJobs(
          [jobA],
          () => [...direct403, ...exitCode],
          () =>
            `##[error]gh: API rate limit exceeded for installation ID 445566. (HTTP 403)\n${realFailure}\n##[error]Process completed with exit code 1.\n`,
        ),
        realFailure,
      ).toEqual({ verdict: 'none' });
    }

    // Missing steps array fails closed.
    expect(
      judgeInstallationRateLimitJobs(
        [{ id: 11, name: 'Judge review gates', conclusion: 'failure' }],
        () => direct403,
        () => log403,
      ),
    ).toEqual({ verdict: 'none' });

    // Exit-code annotation + bounded log + roll-up consequence job -> rate-limit with extracted PR target.
    expect(
      judgeInstallationRateLimitJobs(
        [jobA, rollup],
        () => exitCode,
        (job) => (job.id === 11 ? log403 : ''),
      ),
    ).toEqual({
      verdict: 'rate-limit',
      blockedAt: '2026-12-31T16:55:05.000Z',
      target: { prNumber: 9 },
    });

    // Mixed run (one 403 job + one real failure job) -> mixed.
    expect(
      judgeInstallationRateLimitJobs(
        [jobA, jobB],
        (job) => (job.id === 11 ? direct403 : exitCode),
        () =>
          'AssertionError: boom\n##[error]Process completed with exit code 1.',
      ),
    ).toEqual({
      verdict: 'mixed',
      blockedAt: '2026-12-31T16:55:05.000Z',
    });

    // Warning annotation quoting 403 text does not count.
    expect(
      judgeInstallationRateLimitJobs(
        [jobA],
        () => [
          ...exitCode,
          {
            annotation_level: 'warning',
            message:
              'gh: API rate limit exceeded for installation ID 445566. (HTTP 403)',
          },
        ],
        () => 'ordinary failure\n##[error]Process completed with exit code 1.',
      ),
    ).toEqual({ verdict: 'none' });

    // Unreadable annotations or unreadable job log -> null (fail-closed).
    expect(
      judgeInstallationRateLimitJobs(
        [jobA],
        () => null,
        () => log403,
      ),
    ).toBeNull();
    expect(
      judgeInstallationRateLimitJobs(
        [jobA],
        () => exitCode,
        () => null,
      ),
    ).toBeNull();

    // Truncated job log from runner -> null (fail-closed), and log read passes timeoutMs.
    const logOptions: unknown[] = [];
    const truncatedRunner: Runner = (_cmd, args, options) => {
      const path = args[1] ?? '';
      if (path.includes('/jobs?')) return ok({ jobs: [jobA], total_count: 1 });
      if (path.includes('/annotations')) return ok(exitCode);
      if (path.includes('/logs')) {
        logOptions.push(options);
        return { code: 0, stdout: log403, stderr: '', truncated: true };
      }
      return refused;
    };
    expect(
      judgeInstallationRateLimitRun(truncatedRunner, 'o/r', 900),
    ).toBeNull();
    expect(logOptions).toEqual([
      expect.objectContaining({ maxBuffer: MAX_LOG_BYTES, timeoutMs: 20_000 }),
    ]);
  });

  test('extracts and matches Review gates PR/head targets fail-closed', () => {
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    expect(
      extractReviewGatesTarget(
        `2026-12-31T17:00:00Z   PR: 42\n2026-12-31T17:00:00Z   HEAD: ${shaA}`,
      ),
    ).toEqual({ prNumber: 42, headSha: shaA });
    expect(
      extractReviewGatesTarget(
        'review-gates-check: pulls/77: gh: API rate limit exceeded',
      ),
    ).toEqual({ prNumber: 77 });
    // Conflicting PR numbers fail closed to empty target.
    expect(extractReviewGatesTarget('  PR: 42\n  PR: 43\n')).toEqual({});
    expect(
      reviewGatesTargetMatches({ prNumber: 42, headSha: shaA }, 42, shaA),
    ).toBe(true);
    expect(
      reviewGatesTargetMatches({ prNumber: 42, headSha: shaA }, 42, shaB),
    ).toBe(false);
    expect(reviewGatesTargetMatches({ prNumber: 42 }, 43, shaA)).toBe(false);
    expect(reviewGatesTargetMatches(undefined, 42, shaA)).toBe(false);
  });
});

describe('grouping burst installation HTTP 403 review-gates-red alerts', () => {
  const exitNote: RateLimitNote[] = [
    {
      annotation_level: 'failure',
      message: 'Process completed with exit code 1.',
    },
  ];
  const log403 =
    '2026-12-31T16:56:01Z gh: API rate limit exceeded for installation ID 991122. (HTTP 403)\n##[error]Process completed with exit code 1.\n';

  const run403Log1: MockRun = {
    run: 1001,
    jobs: [
      {
        id: 10011,
        name: 'Find the pull request',
        conclusion: 'failure',
        completed_at: '2026-12-31T16:56:05Z',
        steps: oneFailedStep,
      },
    ],
    notes: { '10011': exitNote },
    logs: { '10011': ok(log403) },
  };
  const run403Note2: MockRun = {
    run: 1002,
    jobs: [
      {
        id: 10021,
        name: 'Judge review gates',
        conclusion: 'failure',
        completed_at: '2026-12-31T16:57:05Z',
        steps: oneFailedStep,
      },
    ],
    notes: {
      '10021': [
        {
          annotation_level: 'failure',
          message:
            'gh: API rate limit exceeded for installation ID 991122. (HTTP 403)',
        },
      ],
    },
  };
  const run403Log3: MockRun = {
    run: 1003,
    jobs: [
      {
        id: 10031,
        name: 'Judge review gates',
        conclusion: 'failure',
        completed_at: '2026-12-31T17:02:05Z',
        steps: oneFailedStep,
      },
    ],
    notes: { '10031': exitNote },
    logs: { '10031': ok(log403) },
  };
  const runReal: MockRun = {
    run: 1004,
    jobs: [
      {
        id: 10041,
        name: 'Publish review gates',
        conclusion: 'failure',
        completed_at: '2026-12-31T16:58:05Z',
        steps: oneFailedStep,
      },
    ],
    notes: { '10041': exitNote },
    logs: {
      '10041': ok(
        'review-gates-publish: abc12345 judged, but main is at def67890: not published\n##[error]Process completed with exit code 1.\n',
      ),
    },
  };
  const runUnreadableLog: MockRun = {
    run: 1005,
    jobs: [
      {
        id: 10051,
        name: 'Find the pull request',
        conclusion: 'failure',
        completed_at: '2026-12-31T16:58:15Z',
        steps: oneFailedStep,
      },
    ],
    notes: { '10051': exitNote },
    logs: { '10051': refused },
  };

  function mockGitHub(runs: Record<number, MockRun>) {
    const calls: string[] = [];
    const state = {
      successRuns: [] as {
        id: number;
        created_at: string;
        updated_at?: string;
        status?: string;
        conclusion: string;
      }[],
    };
    const runner: Runner = (command, args) => {
      const path = args[1] ?? '';
      calls.push(path);
      if (command !== 'gh' || args[0] !== 'api') return refused;
      const jobsMatch = /actions\/runs\/(\d+)\/jobs\?/.exec(path);
      if (jobsMatch) {
        const found = runs[Number(jobsMatch[1])];
        return found
          ? ok({ jobs: found.jobs, total_count: found.jobs.length })
          : refused;
      }
      const notesMatch = /check-runs\/(\d+)\/annotations/.exec(path);
      if (notesMatch) {
        const found = Object.values(runs).find(
          (one) => one.notes[notesMatch[1]!] !== undefined,
        );
        if (!found) return refused;
        const notes = found.notes[notesMatch[1]!];
        return notes ? ok(notes) : refused;
      }
      const logMatch = /actions\/jobs\/(\d+)\/logs$/.exec(path);
      if (logMatch) {
        const found = Object.values(runs).find(
          (one) => one.logs?.[logMatch[1]!] !== undefined,
        );
        return found?.logs?.[logMatch[1]!] ?? refused;
      }
      if (path.includes('/actions/workflows/review-gates.yml/runs?'))
        return ok({ workflow_runs: state.successRuns });
      return refused;
    };
    return { runner, calls, state };
  }

  function runWatch(
    gh: ReturnType<typeof mockGitHub>,
    where: ReturnType<typeof makePaths>,
    at: number,
    reviewRuns: number[],
  ) {
    const deps: RateLimitDeps = {
      paths: where,
      run: gh.runner,
      repo: 'o/r',
      workflow: 'review-gates.yml',
      now: new Date(at),
    };
    const evidence: WatchEvidence = {
      reachability: [],
      externalAnswered: true,
      staging: [],
      main: { lines: [], failures: [] },
      reviewGates: reviewRuns.map(
        (id) => `ACTION review-gates-red run:${id} failed 0`,
      ),
      nightly: [],
    };
    return watchOperations(
      gh.runner,
      { now: new Date(at), stateFile: join(where.root, 'watch-nightly') },
      {
        kinds: new Set(['review-gates-red', RATE_LIMIT_KIND]),
        rateLimit: {
          hold: (id) => holdReviewGatesRateLimit(deps, id),
          lines: () => rateLimitIncidentLines(deps),
        },
      },
      () => evidence,
      () => [],
    ).lines;
  }

  const allRuns = Object.fromEntries(
    [run403Log1, run403Note2, run403Log3, runReal, runUnreadableLog].map(
      (one) => [one.run, one],
    ),
  );

  test('holds multiple 403 review-gates-red runs into one grouped alert while keeping real and unreadable alerts', () => {
    const gh = mockGitHub(allRuns);
    const where = makePaths();
    const lines = runWatch(gh, where, START, [
      run403Log1.run,
      run403Note2.run,
      runReal.run,
      runUnreadableLog.run,
    ]);
    expect(lines).toEqual([
      `ACTION review-gates-red run:${runReal.run} failed 0`,
      `ACTION review-gates-red run:${runUnreadableLog.run} failed 0`,
      `ACTION ${RATE_LIMIT_KIND} github:installation-403 open 2 review-gates-red alerts held since ${new Date(START).toISOString()}, cause installation-http-403-rate-limit`,
    ]);
    expect(readRateLimitBurst(where.root).burst?.held).toEqual([
      `review-gates-red run:${run403Log1.run}`,
      `review-gates-red run:${run403Note2.run}`,
    ]);
  });

  test('sends one grouped lead alert across 12 quiet hours, and clears once a subsequent run succeeds', () => {
    const gh = mockGitHub(allRuns);
    const where = makePaths();
    const lead = 'b7654321-b765-b765-b765-b76543217654';
    const sent: string[] = [];
    const notify = (lines: string[], at: number) =>
      notifyRoutes(lines, {
        run: (_command, args) => {
          if (args[0] === 'ls')
            return ok([
              {
                id: lead,
                status: 'idle',
                labels: { team: PROJECT.team, role: 'lead' },
              },
            ]);
          sent.push(args[2]!);
          return { code: 0, stdout: '', stderr: '' };
        },
        now: new Date(at),
        stateFile: join(where.root, 'notified.json'),
        jobFile: join(where.root, 'job.json'),
        roster: { lead } as never,
        out: () => {},
      });

    // Tick 1: two 403 runs -> one grouped alert to the lead.
    const first = runWatch(gh, where, START, [run403Log1.run, run403Note2.run]);
    notify(first, START);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(
      `ACTION ${RATE_LIMIT_KIND} github:installation-403 open 2 review-gates-red alerts held`,
    );
    expect(sent[0]).toContain('installation-http-403-rate-limit');
    expect(sent[0]).not.toContain(`review-gates-red run:${run403Log1.run}`);

    // Tick 2: a third 403 run joins -> count increases to 3, same lineKey, no second lead message.
    const second = runWatch(gh, where, START + 3 * MINUTE, [
      run403Log1.run,
      run403Note2.run,
      run403Log3.run,
    ]);
    expect(second).toEqual([
      `ACTION ${RATE_LIMIT_KIND} github:installation-403 open 3 review-gates-red alerts held since ${new Date(START).toISOString()}, cause installation-http-403-rate-limit`,
    ]);
    expect(lineKey(second[0]!)).toBe(lineKey(first[0]!));
    notify(second, START + 3 * MINUTE);
    expect(sent).toHaveLength(1);

    // Twelve quiet hours with no recovery still send only the single grouped alert (daily repeat).
    for (let hour = 1; hour <= 12; hour++) {
      const quiet = runWatch(gh, where, START + hour * HOUR, [run403Log3.run]);
      notify(quiet, START + hour * HOUR);
    }
    expect(sent).toHaveLength(1);

    // Subsequent Review gates run succeeds -> burst clears!
    const clearedAt = START + 13 * HOUR;
    gh.state.successRuns = [
      {
        id: 1099,
        created_at: new Date(clearedAt - MINUTE).toISOString(),
        status: 'completed',
        conclusion: 'success',
      },
    ];
    const third = runWatch(gh, where, clearedAt, [run403Log3.run]);
    expect(third).toEqual([]);
    expect(readRateLimitBurst(where.root).burst).toBeUndefined();
    notify(third, clearedAt);

    // A fresh 403 failure after recovery opens a new burst and alerts once.
    const fresh403: MockRun = {
      run: 1200,
      jobs: [
        {
          id: 12001,
          name: 'Find the pull request',
          conclusion: 'failure',
          completed_at: new Date(clearedAt + 2 * MINUTE).toISOString(),
          steps: oneFailedStep,
        },
      ],
      notes: { '12001': exitNote },
      logs: { '12001': ok(log403) },
    };
    const gh2 = mockGitHub({ ...allRuns, [fresh403.run]: fresh403 });
    gh2.state.successRuns = gh.state.successRuns;
    const fourthAt = clearedAt + 3 * MINUTE;
    const fourth = runWatch(gh2, where, fourthAt, [fresh403.run]);
    expect(fourth).toEqual([
      `ACTION ${RATE_LIMIT_KIND} github:installation-403 open 1 review-gates-red alert held since ${new Date(fourthAt).toISOString()}, cause installation-http-403-rate-limit`,
    ]);
    notify(fourth, fourthAt);
    expect(sent).toHaveLength(2);
  });

  test('fails closed when state cannot be written and reads GitHub outside the state lock', () => {
    const gh = mockGitHub(allRuns);
    const blocked = makePaths();
    writeFileSync(join(blocked.root, 'file'), '');
    const unwritable = {
      ...blocked,
      root: join(blocked.root, 'file', 'home'),
    };
    const lines = runWatch(gh, unwritable, START, [run403Log1.run]);
    expect(lines).toEqual([
      `ACTION review-gates-red run:${run403Log1.run} failed 0`,
    ]);

    const where = makePaths();
    const busy: string[] = [];
    const spyRunner: Runner = (command, args, options) => {
      try {
        withLock(join(where.root, 'review-gates-rate-limit.lock'), () => {}, {
          timeoutMs: 0,
        });
      } catch {
        busy.push(args[1] ?? '');
      }
      return gh.runner(command, args, options);
    };
    runWatch({ ...gh, runner: spyRunner }, where, START, [run403Log1.run]);
    expect(busy).toEqual([]);
  });
});

describe('bounded backoff, CAS concurrency, and retry cap for installation HTTP 403 failures', () => {
  test('applies bounded exponential backoff, enforces expectedCount CAS, stops at cap, and fails closed on damaged ledger', () => {
    expect(rateLimitBackoffMs(0)).toBe(5 * MINUTE);
    expect(rateLimitBackoffMs(1)).toBe(10 * MINUTE);
    expect(rateLimitBackoffMs(2)).toBe(20 * MINUTE);
    expect(rateLimitBackoffMs(3)).toBe(20 * MINUTE);

    const failedAt = '2026-12-31T17:00:00.000Z';
    expect(
      rateLimitRetryGate({
        count: 0,
        failedAt,
        nowMs: Date.parse(failedAt) + 4 * MINUTE,
      }),
    ).toEqual({
      allowed: false,
      reason: 'backoff',
      retryAt: '2026-12-31T17:05:00.000Z',
    });
    expect(
      rateLimitRetryGate({
        count: 0,
        failedAt,
        nowMs: Date.parse(failedAt) + 5 * MINUTE,
      }),
    ).toEqual({ allowed: true });
    expect(
      rateLimitRetryGate({
        count: RATE_LIMIT_MAX_RETRIES,
        failedAt,
        nowMs: Date.parse(failedAt) + 60 * MINUTE,
      }),
    ).toEqual({ allowed: false, reason: 'cap' });

    // CAS prevents two concurrent callers reading count=0 from both claiming a retry.
    const casPaths = makePaths();
    const headSha = 'a'.repeat(40);
    expect(
      recordRateLimitRetry(casPaths, 'checks:1', {
        head: headSha,
        at: failedAt,
        expectedCount: 0,
        runId: 1,
      }),
    ).toEqual({ head: headSha, count: 1, lastAt: failedAt, lastRunId: 1 });
    expect(
      recordRateLimitRetry(casPaths, 'checks:1', {
        head: headSha,
        at: failedAt,
        expectedCount: 0,
        runId: 1,
      }),
    ).toBeNull();
    expect(readRateLimitRetry(casPaths.root, 'checks:1', headSha).count).toBe(
      1,
    );

    // Damaged retry ledger fails closed at the retry cap and refuses writes.
    const where = makePaths();
    writeFileSync(join(where.root, 'rate-limit-retries.json'), '{not-json');
    expect(readRateLimitRetry(where.root, 'checks:1', headSha)).toEqual({
      count: RATE_LIMIT_MAX_RETRIES,
      unreadable: true,
    });
    expect(
      recordRateLimitRetry(where, 'checks:1', {
        head: headSha,
        at: failedAt,
        expectedCount: 0,
        runId: 1,
      }),
    ).toBeNull();
  });
});
