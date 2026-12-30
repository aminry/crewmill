import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  CANCEL_WAIT_LIMIT_MS,
  FLEET_STUCK_WAIT_MS,
  FLEET_WATCHDOG_STATE,
  MAX_JOB_READS_PER_PASS,
  fleetWatchdog,
  pendingFleetWatchdogRuns,
} from '../fleet-watchdog.ts';
import type { Runner } from '../runner.ts';
import { exposeGit, fixtureGit, projectFixture } from './project-fixture.ts';

const REPO = 'example-owner/factory';
const WORKFLOW = 'ci.yml';
const FLEET_LABEL = 'crewmill-fleet-train';
const NOW = new Date('2026-12-19T03:00:00Z');
const cli = fileURLToPath(new URL('../factory.ts', import.meta.url));

const isoAgo = (ms: number, from = NOW) =>
  new Date(from.getTime() - ms).toISOString();

const RATE_OK = JSON.stringify({
  resources: {
    core: { limit: 5000, remaining: 4500 },
    graphql: { limit: 5000, remaining: 4500 },
  },
});

const RATE_LOW = JSON.stringify({
  resources: {
    core: { limit: 5000, remaining: 1000 },
    graphql: { limit: 5000, remaining: 4500 },
  },
});

function workflowRun(
  id: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    path: `.github/workflows/${WORKFLOW}`,
    status: 'in_progress',
    conclusion: null,
    event: 'pull_request',
    head_branch: `feature-${id}`,
    run_attempt: 1,
    created_at: isoAgo(15 * 60_000),
    run_started_at: isoAgo(15 * 60_000),
    head_repository: { full_name: REPO },
    ...overrides,
  };
}

function job(
  id: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    name: 'Typecheck, lint and tests',
    status: 'queued',
    created_at: isoAgo(12 * 60_000),
    runner_id: null,
    runner_name: null,
    labels: [FLEET_LABEL],
    ...overrides,
  };
}

interface MockResponses {
  rateLimit?: string;
  runs?: Record<string, unknown>[];
  branchRuns?: Record<string, Record<string, unknown>[] | null>;
  jobsByRun?: Record<string, Record<string, unknown>[] | null>;
  runDetails?: Record<number, Record<string, unknown> | null>;
  cancel?: (runId: number) => {
    code: number;
    stdout?: string;
    stderr?: string;
  };
  rerun?: (runId: number) => { code: number; stdout?: string; stderr?: string };
}

function mockRunner(responses: MockResponses) {
  const calls: string[][] = [];
  const run: Runner = (_command, args) => {
    calls.push([...args]);
    const endpoint = args[1] ?? '';
    const method = args.includes('--method')
      ? args[args.indexOf('--method') + 1]
      : 'GET';

    if (endpoint === 'rate_limit') {
      return { code: 0, stdout: responses.rateLimit ?? RATE_OK, stderr: '' };
    }
    if (
      method === 'GET' &&
      endpoint ===
        `repos/${REPO}/actions/workflows/${WORKFLOW}/runs?status=in_progress&per_page=100`
    ) {
      return {
        code: 0,
        stdout: JSON.stringify({ workflow_runs: responses.runs ?? [] }),
        stderr: '',
      };
    }
    const branchRunsPrefix = `repos/${REPO}/actions/workflows/${WORKFLOW}/runs?`;
    if (
      method === 'GET' &&
      endpoint.startsWith(branchRunsPrefix) &&
      (endpoint.includes('event=pull_request') ||
        endpoint.includes('event=push'))
    ) {
      const params = new URLSearchParams(
        endpoint.slice(branchRunsPrefix.length),
      );
      const branch = params.get('branch') ?? '';
      const event = params.get('event') ?? '';
      const entry =
        responses.branchRuns?.[`${event}:${branch}`] ??
        responses.branchRuns?.[branch];
      if (entry === null) {
        return { code: 1, stdout: '', stderr: 'HTTP 503' };
      }
      return {
        code: 0,
        stdout: JSON.stringify({ workflow_runs: entry ?? [] }),
        stderr: '',
      };
    }
    const jobsMatch = new RegExp(
      `^repos/${REPO}/actions/runs/(\\d+)/attempts/(\\d+)/jobs\\?per_page=100$`,
    ).exec(endpoint);
    if (method === 'GET' && jobsMatch) {
      const key = `${jobsMatch[1]}:${jobsMatch[2]}`;
      const jobs = responses.jobsByRun?.[key];
      if (jobs === null)
        return { code: 1, stdout: '{"status":"404"}', stderr: '' };
      if (!jobs) return { code: 1, stdout: '', stderr: 'HTTP 500' };
      return {
        code: 0,
        stdout: JSON.stringify({ total_count: jobs.length, jobs }),
        stderr: '',
      };
    }
    const detailMatch = new RegExp(`^repos/${REPO}/actions/runs/(\\d+)$`).exec(
      endpoint,
    );
    if (method === 'GET' && detailMatch) {
      const detail = responses.runDetails?.[Number(detailMatch[1])];
      if (detail === null) return { code: 1, stdout: '', stderr: 'HTTP 503' };
      if (!detail) return { code: 1, stdout: '', stderr: 'HTTP 404' };
      return { code: 0, stdout: JSON.stringify(detail), stderr: '' };
    }
    const cancelMatch = new RegExp(
      `^repos/${REPO}/actions/runs/(\\d+)/cancel$`,
    ).exec(endpoint);
    if (method === 'POST' && cancelMatch) {
      const res = responses.cancel?.(Number(cancelMatch[1])) ?? { code: 0 };
      return {
        code: res.code,
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? '',
      };
    }
    const rerunMatch = new RegExp(
      `^repos/${REPO}/actions/runs/(\\d+)/rerun$`,
    ).exec(endpoint);
    if (method === 'POST' && rerunMatch) {
      const res = responses.rerun?.(Number(rerunMatch[1])) ?? { code: 0 };
      return {
        code: res.code,
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? '',
      };
    }
    throw new Error(`Unexpected gh api call: ${args.join(' ')}`);
  };
  return { run, calls };
}

describe('fleetWatchdog', () => {
  test.each(['run', 'jobs'])(
    'ends cancellation with an unknown result on a missing %s',
    (missing) => {
      const stateFile = join(testTempDir('fleet-gone-'), FLEET_WATCHDOG_STATE);
      const options = {
        repo: REPO,
        workflow: WORKFLOW,
        fleetLabel: FLEET_LABEL,
        stateFile,
        now: NOW,
        write: true,
      };
      const first = mockRunner({
        runs: [workflowRun(6021)],
        jobsByRun: { '6021:1': [job(1, { created_at: isoAgo(12 * 60_000) })] },
        rerun: () => ({ code: 1, stderr: 'HTTP 500' }),
      });
      // Allow the immediate status lookup to lag, then check again next pass.
      expect(
        fleetWatchdog({ ...options, run: first.run }).pendingRerun,
      ).toEqual([6021]);
      const next = mockRunner({
        runDetails: missing === 'jobs' ? { 6021: workflowRun(6021) } : {},
        jobsByRun: { '6021:1': null },
      });
      const logs: string[] = [];
      const result = fleetWatchdog({
        ...options,
        run: next.run,
        out: (line) => logs.push(line),
      });
      expect(logs).toContainEqual(
        expect.stringContaining('gone, result unknown'),
      );
      expect(next.calls.flat()).not.toContain('POST');
      expect(pendingFleetWatchdogRuns(stateFile, NOW.getTime())).toEqual(
        new Set(),
      );
      expect(result.pendingRerun).toEqual([]);
      expect(result.ok).toBe(true);
      expect(
        JSON.parse(readFileSync(stateFile, 'utf8')).runs['6021'].state,
      ).toBe('gone');
      const later = mockRunner({ runs: [workflowRun(6021)] });
      const reloaded = fleetWatchdog({ ...options, run: later.run });
      expect(reloaded.ok).toBe(true);
      expect(later.calls.flat()).toContain(
        `repos/${REPO}/actions/workflows/${WORKFLOW}/runs?status=in_progress&per_page=100`,
      );
      expect(later.calls.flat().some((arg) => arg.includes('/runs/6021'))).toBe(
        false,
      );
    },
  );

  test('retries missing jobs on discovery and keeps cancellation pending on a transient run error', () => {
    const stateFile = join(testTempDir('fleet-retry-'), FLEET_WATCHDOG_STATE);
    const options = {
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    };
    const runs = [workflowRun(6022)];
    const fresh = mockRunner({ runs, jobsByRun: { '6022:1': null } });
    expect(fleetWatchdog({ ...options, run: fresh.run }).ok).toBe(true);
    expect(fresh.calls.flat()).not.toContain('POST');
    if (existsSync(stateFile)) {
      expect(
        JSON.parse(readFileSync(stateFile, 'utf8')).runs['6022'],
      ).toBeUndefined();
    }

    const visible = mockRunner({
      runs,
      jobsByRun: { '6022:1': [job(1)] },
      rerun: () => ({ code: 1, stderr: 'HTTP 500' }),
    });
    const retry = fleetWatchdog({ ...options, run: visible.run });
    expect(retry.cancelled).toEqual([6022]);
    expect(retry.pendingRerun).toEqual([6022]);

    const unavailable = mockRunner({ runDetails: { 6022: null } });
    const deferred = fleetWatchdog({ ...options, run: unavailable.run });
    expect(deferred.ok).toBe(false);
    expect(deferred.pendingRerun).toEqual([6022]);
    expect(JSON.parse(readFileSync(stateFile, 'utf8')).runs['6022'].state).toBe(
      'cancelling',
    );
  });

  test('cancels and re-runs the whole workflow for a stuck fleet run', () => {
    const dir = testTempDir('fleet-watchdog-stuck-');
    const stateFile = join(dir, FLEET_WATCHDOG_STATE);
    const logs: string[] = [];
    const { run, calls } = mockRunner({
      runs: [workflowRun(5001)],
      jobsByRun: {
        '5001:1': [
          job(1, {
            name: 'Select CI runner',
            status: 'completed',
            labels: ['crewmill'],
            runner_id: 11,
            runner_name: 'slot-1',
          }),
          job(2, {
            name: 'Typecheck, lint and tests',
            status: 'queued',
            created_at: isoAgo(11 * 60_000),
            labels: [FLEET_LABEL],
          }),
        ],
      },
    });

    const result = fleetWatchdog({
      run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
      out: (line) => logs.push(line),
    });

    expect(result).toEqual({
      ok: true,
      cancelled: [5001],
      reran: [5001],
      pendingRerun: [],
      limitReached: [],
    });
    expect(calls).toContainEqual([
      'api',
      `repos/${REPO}/actions/runs/5001/cancel`,
      '--method',
      'POST',
    ]);
    // Full workflow re-run (/rerun), never rerun-failed-jobs, so `route` runs again.
    expect(calls).toContainEqual([
      'api',
      `repos/${REPO}/actions/runs/5001/rerun`,
      '--method',
      'POST',
    ]);
    expect(
      calls.some((args) => args.some((a) => a.includes('rerun-failed-jobs'))),
    ).toBe(false);
    expect(statSync(stateFile).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(readFileSync(stateFile, 'utf8')) as {
      runs: Record<string, { state: string }>;
    };
    expect(saved.runs['5001']?.state).toBe('reran');
    expect(logs.join('\n')).toContain(
      'cancelled and re-ran stuck fleet run 5001',
    );
  });

  test('does not touch a fleet run whose heavy job already started', () => {
    const dir = testTempDir('fleet-watchdog-started-');
    const stateFile = join(dir, FLEET_WATCHDOG_STATE);
    const { run, calls } = mockRunner({
      runs: [workflowRun(5002)],
      jobsByRun: {
        '5002:1': [
          job(1, {
            name: 'Select CI runner',
            status: 'completed',
            labels: ['crewmill'],
            runner_id: 11,
            runner_name: 'slot-1',
          }),
          job(2, {
            name: 'Typecheck, lint and tests',
            status: 'in_progress',
            created_at: isoAgo(14 * 60_000),
            runner_id: 99,
            runner_name: 'spot-1',
            labels: [FLEET_LABEL],
          }),
          job(3, {
            name: 'Contract of example-owner/project',
            status: 'completed',
            created_at: isoAgo(14 * 60_000),
            runner_id: 100,
            runner_name: 'spot-2',
            labels: [FLEET_LABEL],
          }),
        ],
      },
    });

    const result = fleetWatchdog({
      run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });

    expect(result).toEqual({
      ok: true,
      cancelled: [],
      reran: [],
      pendingRerun: [],
      limitReached: [],
    });
    expect(calls.some((args) => args.includes('POST'))).toBe(false);
  });

  test('enforces a re-run limit of one per workflow run', () => {
    const dir = testTempDir('fleet-watchdog-limit-');
    const stateFile = join(dir, FLEET_WATCHDOG_STATE);
    const logs: string[] = [];

    // Pass 1: attempt 1 stuck -> cancelled and re-run once.
    const pass1Mock = mockRunner({
      runs: [workflowRun(5003, { run_attempt: 1 })],
      jobsByRun: {
        '5003:1': [
          job(1, {
            created_at: isoAgo(12 * 60_000),
            labels: [FLEET_LABEL],
          }),
        ],
      },
    });
    const pass1 = fleetWatchdog({
      run: pass1Mock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
      out: (line) => logs.push(line),
    });
    expect(pass1.reran).toEqual([5003]);

    // Pass 2 (20 minutes later): attempt 2 is stuck on the fleet label again ->
    // must NOT cancel or re-run a second time.
    const later = new Date(NOW.getTime() + 20 * 60_000);
    const pass2Mock = mockRunner({
      runs: [
        workflowRun(5003, {
          run_attempt: 2,
          run_started_at: isoAgo(13 * 60_000, later),
        }),
      ],
      jobsByRun: {
        '5003:2': [
          job(2, {
            created_at: isoAgo(12 * 60_000, later),
            labels: [FLEET_LABEL],
          }),
        ],
      },
    });
    const pass2 = fleetWatchdog({
      run: pass2Mock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: later,
      write: true,
      out: (line) => logs.push(line),
    });
    expect(pass2).toEqual({
      ok: true,
      cancelled: [],
      reran: [],
      pendingRerun: [],
      limitReached: [5003],
    });
    expect(pass2Mock.calls.some((args) => args.includes('POST'))).toBe(false);
    expect(
      logs.filter((line) => line.includes('one-rerun limit')),
    ).toHaveLength(1);

    // Pass 3 (2 minutes later): still limited and does not spam duplicate logs.
    const pass3Time = new Date(later.getTime() + 2 * 60_000);
    const pass3 = fleetWatchdog({
      run: pass2Mock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: pass3Time,
      write: true,
      out: (line) => logs.push(line),
    });
    expect(pass3.limitReached).toEqual([5003]);
    expect(
      logs.filter((line) => line.includes('one-rerun limit')),
    ).toHaveLength(1);
  });

  test('waits for asynchronous GitHub cancellation and re-runs on the next pass', () => {
    const dir = testTempDir('fleet-watchdog-async-');
    const stateFile = join(dir, FLEET_WATCHDOG_STATE);

    // Pass 1: cancel returns 202 (code 0), immediate rerun returns 403 still in progress.
    const pass1Mock = mockRunner({
      runs: [workflowRun(5004)],
      jobsByRun: {
        '5004:1': [job(1, { created_at: isoAgo(11 * 60_000) })],
      },
      rerun: () => ({
        code: 1,
        stderr:
          'gh: Cannot re-run a workflow run that is still in progress (HTTP 403)',
      }),
    });
    const pass1 = fleetWatchdog({
      run: pass1Mock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(pass1).toEqual({
      ok: true,
      cancelled: [5004],
      reran: [],
      pendingRerun: [5004],
      limitReached: [],
    });
    expect(pendingFleetWatchdogRuns(stateFile, NOW.getTime())).toEqual(
      new Set([5004]),
    );

    // Pass 2 (2 minutes later): run finished cancelling -> Phase 1 calls /rerun.
    const pass2Time = new Date(NOW.getTime() + 2 * 60_000);
    const pass2Mock = mockRunner({
      runs: [],
      branchRuns: {
        'feature-5004': [
          workflowRun(5004, {
            status: 'completed',
            conclusion: 'cancelled',
            run_attempt: 1,
          }),
        ],
      },
      runDetails: {
        5004: workflowRun(5004, {
          status: 'completed',
          conclusion: 'cancelled',
          run_attempt: 1,
        }),
      },
    });
    const pass2 = fleetWatchdog({
      run: pass2Mock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: pass2Time,
      write: true,
    });
    expect(pass2).toEqual({
      ok: true,
      cancelled: [],
      reran: [5004],
      pendingRerun: [],
      limitReached: [],
    });
    expect(pass2Mock.calls).toContainEqual([
      'api',
      `repos/${REPO}/actions/runs/5004/rerun`,
      '--method',
      'POST',
    ]);
    expect(pendingFleetWatchdogRuns(stateFile, pass2Time.getTime())).toEqual(
      new Set(),
    );
  });

  test('ignores runs queued at or under the wait bound and caches non-fleet runs', () => {
    const dir = testTempDir('fleet-watchdog-bounds-');
    const stateFile = join(dir, FLEET_WATCHDOG_STATE);
    const { run, calls } = mockRunner({
      runs: [
        // Exactly at the 10-minute bound: not strictly longer than bound.
        workflowRun(5005, { run_started_at: isoAgo(11 * 60_000) }),
        // Non-fleet run on factory slots.
        workflowRun(5006, { run_started_at: isoAgo(15 * 60_000) }),
        // Fresh run started 5 minutes ago: pre-filtered without reading jobs.
        workflowRun(5007, { run_started_at: isoAgo(5 * 60_000) }),
      ],
      jobsByRun: {
        '5005:1': [job(1, { created_at: isoAgo(FLEET_STUCK_WAIT_MS) })],
        '5006:1': [
          job(1, {
            name: 'Select CI runner',
            status: 'completed',
            labels: ['crewmill'],
            runner_id: 1,
            runner_name: 'slot-1',
          }),
          job(2, {
            name: 'Typecheck, lint and tests',
            status: 'queued',
            created_at: isoAgo(14 * 60_000),
            labels: ['crewmill'],
          }),
        ],
      },
    });

    const pass1 = fleetWatchdog({
      run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(pass1).toEqual({
      ok: true,
      cancelled: [],
      reran: [],
      pendingRerun: [],
      limitReached: [],
    });
    // Run 5007 was pre-filtered; no job read for it.
    expect(calls.some((args) => args[1]?.includes('/runs/5007/'))).toBe(false);

    // Second pass: run 5006 is cached in nonFleetAttempts, so no job read occurs.
    calls.length = 0;
    fleetWatchdog({
      run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(calls.some((args) => args[1]?.includes('/runs/5006/'))).toBe(false);
  });

  test('cancels and re-runs when one heavy job started but another heavy job is stuck on the fleet', () => {
    const dir = testTempDir('fleet-watchdog-partial-');
    const stateFile = join(dir, FLEET_WATCHDOG_STATE);
    const { run } = mockRunner({
      runs: [workflowRun(5008)],
      jobsByRun: {
        '5008:1': [
          job(1, {
            name: 'Typecheck, lint and tests',
            status: 'in_progress',
            created_at: isoAgo(12 * 60_000),
            runner_id: 50,
            runner_name: 'spot-1',
            labels: [FLEET_LABEL],
          }),
          job(2, {
            name: 'Contract of example-owner/project',
            status: 'queued',
            created_at: isoAgo(12 * 60_000),
            labels: [FLEET_LABEL],
          }),
        ],
      },
    });

    const result = fleetWatchdog({
      run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(result.cancelled).toEqual([5008]);
    expect(result.reran).toEqual([5008]);
  });

  test('dry-run reports stuck runs without calling POST or writing state', () => {
    const dir = testTempDir('fleet-watchdog-dry-');
    const stateFile = join(dir, FLEET_WATCHDOG_STATE);
    const logs: string[] = [];
    const { run, calls } = mockRunner({
      runs: [workflowRun(5009)],
      jobsByRun: {
        '5009:1': [job(1, { created_at: isoAgo(12 * 60_000) })],
      },
    });

    const result = fleetWatchdog({
      run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: false,
      out: (line) => logs.push(line),
    });
    expect(result).toEqual({
      ok: true,
      cancelled: [5009],
      reran: [5009],
      pendingRerun: [],
      limitReached: [],
    });
    expect(calls.some((args) => args.includes('POST'))).toBe(false);
    expect(existsSync(stateFile)).toBe(false);
    expect(logs.join('\n')).toContain(
      'would cancel and re-run stuck fleet run 5009',
    );
  });

  test('skips fork runs, low quota, superseded cancellations, and unreadable or symlinked state', () => {
    const dir = testTempDir('fleet-watchdog-guards-');
    const stateFile = join(dir, FLEET_WATCHDOG_STATE);

    // Fork run: ignored with zero job reads or mutations.
    const forkMock = mockRunner({
      runs: [
        workflowRun(5010, {
          head_repository: { full_name: 'stranger/factory' },
        }),
      ],
    });
    expect(
      fleetWatchdog({
        run: forkMock.run,
        repo: REPO,
        workflow: WORKFLOW,
        fleetLabel: FLEET_LABEL,
        stateFile,
        now: NOW,
        write: true,
      }),
    ).toEqual({
      ok: true,
      cancelled: [],
      reran: [],
      pendingRerun: [],
      limitReached: [],
    });
    expect(forkMock.calls.some((args) => args[1]?.includes('/jobs'))).toBe(
      false,
    );

    // Low quota: skips cleanly before listing runs.
    const quotaMock = mockRunner({ rateLimit: RATE_LOW });
    expect(
      fleetWatchdog({
        run: quotaMock.run,
        repo: REPO,
        workflow: WORKFLOW,
        fleetLabel: FLEET_LABEL,
        stateFile,
        now: NOW,
        write: true,
      }).ok,
    ).toBe(true);
    expect(quotaMock.calls).toEqual([['api', 'rate_limit']]);

    // Superseded PR run during async cancel wait when the newer run is still
    // queued (not in `status=in_progress`): skips /rerun and marks done.
    writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        runs: {
          '5011': {
            state: 'cancelling',
            attempt: 1,
            cancelledAt: NOW.getTime() - 2 * 60_000,
          },
        },
        nonFleetAttempts: {},
      }),
    );
    const supersededMock = mockRunner({
      runs: [],
      branchRuns: {
        'feature-5011': [
          workflowRun(5012, {
            status: 'waiting',
            event: 'pull_request',
            head_branch: 'feature-5011',
            run_started_at: isoAgo(60_000),
          }),
          workflowRun(5011, {
            status: 'completed',
            conclusion: 'cancelled',
            event: 'pull_request',
            head_branch: 'feature-5011',
            run_attempt: 1,
          }),
        ],
      },
      runDetails: {
        5011: workflowRun(5011, {
          status: 'completed',
          conclusion: 'cancelled',
          event: 'pull_request',
          head_branch: 'feature-5011',
          run_attempt: 1,
        }),
      },
    });
    const superseded = fleetWatchdog({
      run: supersededMock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(superseded.reran).toEqual([]);
    expect(supersededMock.calls.some((args) => args.includes('POST'))).toBe(
      false,
    );
    expect(
      (
        JSON.parse(readFileSync(stateFile, 'utf8')) as {
          runs: Record<string, { state: string }>;
        }
      ).runs['5011']?.state,
    ).toBe('done');

    // Superseded by a completed newer run on the same branch: skips /rerun too.
    writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        runs: {
          '5014': {
            state: 'cancelling',
            attempt: 1,
            cancelledAt: NOW.getTime() - 2 * 60_000,
          },
        },
        nonFleetAttempts: {},
      }),
    );
    const completedSupersederMock = mockRunner({
      runs: [],
      branchRuns: {
        'feature-5014': [
          workflowRun(5015, {
            status: 'completed',
            conclusion: 'failure',
            event: 'pull_request',
            head_branch: 'feature-5014',
          }),
        ],
      },
      runDetails: {
        5014: workflowRun(5014, {
          status: 'completed',
          conclusion: 'cancelled',
          event: 'pull_request',
          head_branch: 'feature-5014',
          run_attempt: 1,
        }),
      },
    });
    const completedSuperseder = fleetWatchdog({
      run: completedSupersederMock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(completedSuperseder.reran).toEqual([]);
    expect(
      completedSupersederMock.calls.some((args) => args.includes('POST')),
    ).toBe(false);

    // Unreadable branch-runs listing fails closed (defers /rerun).
    writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        runs: {
          '5016': {
            state: 'cancelling',
            attempt: 1,
            cancelledAt: NOW.getTime() - 2 * 60_000,
          },
        },
        nonFleetAttempts: {},
      }),
    );
    const branchErrMock = mockRunner({
      runs: [],
      branchRuns: { 'feature-5016': null },
      runDetails: {
        5016: workflowRun(5016, {
          status: 'completed',
          conclusion: 'cancelled',
          event: 'pull_request',
          head_branch: 'feature-5016',
          run_attempt: 1,
        }),
      },
    });
    const branchErr = fleetWatchdog({
      run: branchErrMock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(branchErr.ok).toBe(false);
    expect(branchErr.pendingRerun).toEqual([5016]);
    expect(branchErrMock.calls.some((args) => args.includes('POST'))).toBe(
      false,
    );

    const emptyEvent = mockRunner({
      runs: [],
      runDetails: {
        5016: workflowRun(5016, {
          status: 'completed',
          conclusion: 'cancelled',
          event: '',
        }),
      },
    });
    const invalid = fleetWatchdog({
      run: emptyEvent.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(invalid.pendingRerun).toEqual([]);
    expect(emptyEvent.calls.flat()).not.toContain('POST');
    expect(JSON.parse(readFileSync(stateFile, 'utf8')).runs['5016'].state).toBe(
      'failed',
    );

    // Expired cancelling entry times out after CANCEL_WAIT_LIMIT_MS.
    writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        runs: {
          '5013': {
            state: 'cancelling',
            attempt: 1,
            cancelledAt: NOW.getTime() - CANCEL_WAIT_LIMIT_MS - 60_000,
          },
        },
        nonFleetAttempts: {},
      }),
    );
    const stuckCancelMock = mockRunner({
      runs: [],
      runDetails: {
        5013: workflowRun(5013, { status: 'in_progress', run_attempt: 1 }),
      },
    });
    const stuckCancel = fleetWatchdog({
      run: stuckCancelMock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(stuckCancel.ok).toBe(false);
    expect(
      (
        JSON.parse(readFileSync(stateFile, 'utf8')) as {
          runs: Record<string, { state: string }>;
        }
      ).runs['5013']?.state,
    ).toBe('failed');

    // Corrupt state fails closed rather than resetting the re-run limit.
    writeFileSync(stateFile, '{not json');
    const corrupt = fleetWatchdog({
      run: forkMock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(corrupt.ok).toBe(false);

    // Symlinked state file fails closed.
    const linkTarget = join(dir, 'target.json');
    const linkState = join(dir, 'link.json');
    writeFileSync(
      linkTarget,
      JSON.stringify({ version: 1, runs: {}, nonFleetAttempts: {} }),
    );
    symlinkSync(linkTarget, linkState);
    expect(
      fleetWatchdog({
        run: forkMock.run,
        repo: REPO,
        workflow: WORKFLOW,
        fleetLabel: FLEET_LABEL,
        stateFile: linkState,
        now: NOW,
        write: true,
      }).ok,
    ).toBe(false);
  });

  test('retries transient cancel failures in Phase 1 and handles 409 completed cancel', () => {
    const dir = testTempDir('fleet-watchdog-cancel-errors-');
    const stateFile = join(dir, FLEET_WATCHDOG_STATE);

    // Non-409 cancel failure: record stays `cancelling`, ok is false, no /rerun.
    const pass1Mock = mockRunner({
      runs: [workflowRun(5020)],
      jobsByRun: {
        '5020:1': [job(1, { created_at: isoAgo(12 * 60_000) })],
      },
      cancel: () => ({ code: 1, stderr: 'gh: HTTP 502 Bad Gateway' }),
    });
    const pass1 = fleetWatchdog({
      run: pass1Mock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(pass1).toEqual({
      ok: false,
      cancelled: [],
      reran: [],
      pendingRerun: [],
      limitReached: [],
    });
    expect(pass1Mock.calls.some((args) => args[1]?.endsWith('/rerun'))).toBe(
      false,
    );
    expect(
      (
        JSON.parse(readFileSync(stateFile, 'utf8')) as {
          runs: Record<string, { state: string }>;
        }
      ).runs['5020']?.state,
    ).toBe('cancelling');

    // Pass 2 (2 minutes later): Phase 1 re-reads jobs, confirms the heavy job
    // is still stuck queued, retries idempotent /cancel, and rescues via /rerun.
    const pass2Time = new Date(NOW.getTime() + 2 * 60_000);
    const pass2Mock = mockRunner({
      runs: [workflowRun(5020)],
      branchRuns: {
        'feature-5020': [
          workflowRun(5021, {
            head_branch: 'feature-5020',
            status: 'completed',
            conclusion: 'skipped',
          }),
          workflowRun(5020),
        ],
      },
      jobsByRun: {
        '5020:1': [job(1, { created_at: isoAgo(14 * 60_000, pass2Time) })],
      },
      runDetails: {
        5020: workflowRun(5020, { status: 'in_progress', run_attempt: 1 }),
      },
    });
    const pass2 = fleetWatchdog({
      run: pass2Mock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: pass2Time,
      write: true,
    });
    expect(pass2).toEqual({
      ok: true,
      cancelled: [5020],
      reran: [5020],
      pendingRerun: [],
      limitReached: [],
    });
    expect(pass2Mock.calls).toContainEqual([
      'api',
      `repos/${REPO}/actions/runs/5020/cancel`,
      '--method',
      'POST',
    ]);
    expect(pass2Mock.calls).toContainEqual([
      'api',
      `repos/${REPO}/actions/runs/5020/rerun`,
      '--method',
      'POST',
    ]);
    expect(
      (
        JSON.parse(readFileSync(stateFile, 'utf8')) as {
          runs: Record<string, { state: string }>;
        }
      ).runs['5020']?.state,
    ).toBe('reran');

    // 409 "completed" on /cancel: record becomes `done`, ok is true, no /rerun.
    const completedMock = mockRunner({
      runs: [workflowRun(5021)],
      jobsByRun: {
        '5021:1': [job(1, { created_at: isoAgo(12 * 60_000) })],
      },
      cancel: () => ({
        code: 1,
        stderr:
          'gh: Cannot cancel a workflow run that is completed. (HTTP 409)',
      }),
    });
    const completed = fleetWatchdog({
      run: completedMock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(completed).toEqual({
      ok: true,
      cancelled: [],
      reran: [],
      pendingRerun: [],
      limitReached: [],
    });
    expect(
      completedMock.calls.some((args) => args[1]?.endsWith('/rerun')),
    ).toBe(false);
    expect(
      (
        JSON.parse(readFileSync(stateFile, 'utf8')) as {
          runs: Record<string, { state: string }>;
        }
      ).runs['5021']?.state,
    ).toBe('done');

    // Transient cancel failure followed by the heavy job acquiring a runner
    // before the next pass: Phase 1 re-reads jobs, marks `done`, and sends no
    // /cancel or /rerun.
    const startedPass1Mock = mockRunner({
      runs: [workflowRun(5022)],
      jobsByRun: {
        '5022:1': [job(1, { created_at: isoAgo(12 * 60_000) })],
      },
      cancel: () => ({ code: 1, stderr: 'gh: HTTP 503 Service Unavailable' }),
    });
    expect(
      fleetWatchdog({
        run: startedPass1Mock.run,
        repo: REPO,
        workflow: WORKFLOW,
        fleetLabel: FLEET_LABEL,
        stateFile,
        now: NOW,
        write: true,
      }).ok,
    ).toBe(false);
    const startedPass2Mock = mockRunner({
      runs: [workflowRun(5022)],
      jobsByRun: {
        '5022:1': [
          job(1, {
            status: 'in_progress',
            created_at: isoAgo(14 * 60_000, pass2Time),
            runner_id: 77,
            runner_name: 'spot-77',
          }),
        ],
      },
      runDetails: {
        5022: workflowRun(5022, { status: 'in_progress', run_attempt: 1 }),
      },
    });
    const startedPass2 = fleetWatchdog({
      run: startedPass2Mock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: pass2Time,
      write: true,
    });
    expect(startedPass2).toEqual({
      ok: true,
      cancelled: [],
      reran: [],
      pendingRerun: [],
      limitReached: [],
    });
    expect(startedPass2Mock.calls.some((args) => args.includes('POST'))).toBe(
      false,
    );
    expect(
      (
        JSON.parse(readFileSync(stateFile, 'utf8')) as {
          runs: Record<string, { state: string }>;
        }
      ).runs['5022']?.state,
    ).toBe('done');
  });

  test('guards push supersession, Phase 2 immediate supersession, fork branch collision, and Phase 1 retry-cancel/live-status/empty-branch edges', () => {
    const dir = testTempDir('fleet-watchdog-edge-guards-');
    const stateFile = join(dir, FLEET_WATCHDOG_STATE);
    const readRunState = (id: number) =>
      (
        JSON.parse(readFileSync(stateFile, 'utf8')) as {
          runs: Record<string, { state: string }>;
        }
      ).runs[String(id)]?.state;

    // 1. Newer pending `push` run on `main` supersedes a Phase 1 deferred re-run.
    writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        runs: {
          '6001': {
            state: 'cancelling',
            attempt: 1,
            cancelledAt: NOW.getTime() - 2 * 60_000,
          },
        },
        nonFleetAttempts: {},
      }),
    );
    const pushSupersededMock = mockRunner({
      runs: [],
      branchRuns: {
        'push:main': [
          workflowRun(6002, {
            event: 'push',
            head_branch: 'main',
            status: 'queued',
          }),
          workflowRun(6001, {
            event: 'push',
            head_branch: 'main',
            status: 'completed',
            conclusion: 'cancelled',
          }),
        ],
      },
      runDetails: {
        6001: workflowRun(6001, {
          event: 'push',
          head_branch: 'main',
          status: 'completed',
          conclusion: 'cancelled',
          run_attempt: 1,
        }),
      },
    });
    const pushSuperseded = fleetWatchdog({
      run: pushSupersededMock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(pushSuperseded).toEqual({
      ok: true,
      cancelled: [],
      reran: [],
      pendingRerun: [],
      limitReached: [],
    });
    expect(pushSupersededMock.calls.some((args) => args.includes('POST'))).toBe(
      false,
    );
    expect(readRunState(6001)).toBe('done');

    // 2. Phase 2 immediate re-run skips /rerun when a newer `push` run exists.
    writeFileSync(
      stateFile,
      JSON.stringify({ version: 1, runs: {}, nonFleetAttempts: {} }),
    );
    const phase2PushMock = mockRunner({
      runs: [
        workflowRun(6003, {
          event: 'push',
          head_branch: 'main',
          run_started_at: isoAgo(15 * 60_000),
        }),
      ],
      jobsByRun: {
        '6003:1': [job(1, { created_at: isoAgo(12 * 60_000) })],
      },
      branchRuns: {
        'push:main': [
          workflowRun(6004, {
            event: 'push',
            head_branch: 'main',
            status: 'queued',
          }),
        ],
      },
    });
    const phase2Push = fleetWatchdog({
      run: phase2PushMock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(phase2Push).toEqual({
      ok: true,
      cancelled: [6003],
      reran: [],
      pendingRerun: [],
      limitReached: [],
    });
    expect(
      phase2PushMock.calls.some((args) => args[1]?.endsWith('/rerun')),
    ).toBe(false);
    expect(readRunState(6003)).toBe('done');

    // 3. A newer fork PR run on the same branch name does NOT supersede an
    // own-repo run.
    writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        runs: {
          '6005': {
            state: 'cancelling',
            attempt: 1,
            cancelledAt: NOW.getTime() - 2 * 60_000,
          },
        },
        nonFleetAttempts: {},
      }),
    );
    const forkCollisionMock = mockRunner({
      runs: [],
      branchRuns: {
        'pull_request:main-fix': [
          workflowRun(6006, {
            event: 'pull_request',
            head_branch: 'main-fix',
            status: 'queued',
            head_repository: { full_name: 'stranger/factory' },
          }),
        ],
      },
      runDetails: {
        6005: workflowRun(6005, {
          event: 'pull_request',
          head_branch: 'main-fix',
          status: 'completed',
          conclusion: 'cancelled',
          run_attempt: 1,
        }),
      },
    });
    const forkCollision = fleetWatchdog({
      run: forkCollisionMock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(forkCollision.reran).toEqual([6005]);
    expect(readRunState(6005)).toBe('reran');

    // 4. Phase 1 cancel retry fails with non-409: ok false, stays `cancelling`, no /rerun.
    writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        runs: {
          '6010': {
            state: 'cancelling',
            attempt: 1,
            cancelledAt: NOW.getTime() - 2 * 60_000,
          },
        },
        nonFleetAttempts: {},
      }),
    );
    const retryNon409Mock = mockRunner({
      runs: [],
      jobsByRun: { '6010:1': [job(1, { created_at: isoAgo(12 * 60_000) })] },
      runDetails: {
        6010: workflowRun(6010, { status: 'in_progress', run_attempt: 1 }),
      },
      cancel: () => ({ code: 1, stderr: 'gh: HTTP 503 Service Unavailable' }),
    });
    const retryNon409 = fleetWatchdog({
      run: retryNon409Mock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(retryNon409).toEqual({
      ok: false,
      cancelled: [],
      reran: [],
      pendingRerun: [6010],
      limitReached: [],
    });
    expect(
      retryNon409Mock.calls.some((args) => args[1]?.endsWith('/rerun')),
    ).toBe(false);
    expect(readRunState(6010)).toBe('cancelling');

    // 5. Phase 1 cancel retry gets 409 "completed": pendingRerun, ok true, no /rerun.
    const retry409Mock = mockRunner({
      runs: [],
      jobsByRun: { '6010:1': [job(1, { created_at: isoAgo(12 * 60_000) })] },
      runDetails: {
        6010: workflowRun(6010, { status: 'in_progress', run_attempt: 1 }),
      },
      cancel: () => ({
        code: 1,
        stderr:
          'gh: Cannot cancel a workflow run that is completed. (HTTP 409)',
      }),
    });
    const retry409 = fleetWatchdog({
      run: retry409Mock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(retry409).toEqual({
      ok: true,
      cancelled: [],
      reran: [],
      pendingRerun: [6010],
      limitReached: [],
    });
    expect(retry409Mock.calls.some((args) => args[1]?.endsWith('/rerun'))).toBe(
      false,
    );
    expect(readRunState(6010)).toBe('cancelling');

    // 6. Phase 1 cancel retry succeeds, but a newer run supersedes it: `done`, no /rerun.
    const retrySupersededMock = mockRunner({
      runs: [],
      jobsByRun: { '6010:1': [job(1, { created_at: isoAgo(12 * 60_000) })] },
      branchRuns: {
        'pull_request:feature-6010': [
          workflowRun(6011, {
            event: 'pull_request',
            head_branch: 'feature-6010',
            status: 'queued',
          }),
        ],
      },
      runDetails: {
        6010: workflowRun(6010, { status: 'in_progress', run_attempt: 1 }),
      },
    });
    const retrySuperseded = fleetWatchdog({
      run: retrySupersededMock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(retrySuperseded).toEqual({
      ok: true,
      cancelled: [6010],
      reran: [],
      pendingRerun: [],
      limitReached: [],
    });
    expect(
      retrySupersededMock.calls.some((args) => args[1]?.endsWith('/rerun')),
    ).toBe(false);
    expect(readRunState(6010)).toBe('done');

    // 7. attemptImmediateRerun sees live GET moved to attempt 2: marks `reran`,
    // ok true, and next pass sends no second /rerun.
    writeFileSync(
      stateFile,
      JSON.stringify({ version: 1, runs: {}, nonFleetAttempts: {} }),
    );
    const movedAttemptMock = mockRunner({
      runs: [workflowRun(6020)],
      jobsByRun: { '6020:1': [job(1, { created_at: isoAgo(12 * 60_000) })] },
      rerun: () => ({ code: 1, stderr: 'gh: HTTP 500 Internal Server Error' }),
      runDetails: {
        6020: workflowRun(6020, { status: 'queued', run_attempt: 2 }),
      },
    });
    const movedAttempt = fleetWatchdog({
      run: movedAttemptMock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(movedAttempt).toEqual({
      ok: true,
      cancelled: [6020],
      reran: [6020],
      pendingRerun: [],
      limitReached: [],
    });
    expect(readRunState(6020)).toBe('reran');
    const movedNextMock = mockRunner({
      runs: [workflowRun(6020, { run_attempt: 2 })],
      jobsByRun: { '6020:2': [job(2, { created_at: isoAgo(12 * 60_000) })] },
    });
    const movedNext = fleetWatchdog({
      run: movedNextMock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(movedNext.limitReached).toEqual([6020]);
    expect(movedNextMock.calls.some((args) => args.includes('POST'))).toBe(
      false,
    );

    // 8. attemptImmediateRerun cannot read live status: stays `cancelling`, ok false.
    writeFileSync(
      stateFile,
      JSON.stringify({ version: 1, runs: {}, nonFleetAttempts: {} }),
    );
    const unreadableStatusMock = mockRunner({
      runs: [workflowRun(6021)],
      jobsByRun: { '6021:1': [job(1, { created_at: isoAgo(12 * 60_000) })] },
      rerun: () => ({ code: 1, stderr: 'gh: HTTP 500 Internal Server Error' }),
      // Missing runDetails entry returns 404/error from mockRunner.
    });
    const unreadableStatus = fleetWatchdog({
      run: unreadableStatusMock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(unreadableStatus).toEqual({
      ok: false,
      cancelled: [6021],
      reran: [],
      pendingRerun: [6021],
      limitReached: [],
    });
    expect(readRunState(6021)).toBe('cancelling');

    // 9. Empty head_branch fails closed (`failed`, no /rerun) in Phase 1
    // completed, Phase 1 retry-cancel, and Phase 2 immediate re-run.
    writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        runs: {
          '6030': {
            state: 'cancelling',
            attempt: 1,
            cancelledAt: NOW.getTime() - 2 * 60_000,
          },
          '6031': {
            state: 'cancelling',
            attempt: 1,
            cancelledAt: NOW.getTime() - 60_000,
          },
        },
        nonFleetAttempts: {},
      }),
    );
    const emptyBranchMock = mockRunner({
      runs: [workflowRun(6032, { head_branch: '' })],
      jobsByRun: {
        '6031:1': [job(1, { created_at: isoAgo(12 * 60_000) })],
        '6032:1': [job(2, { created_at: isoAgo(12 * 60_000) })],
      },
      runDetails: {
        6030: workflowRun(6030, {
          head_branch: '',
          status: 'completed',
          conclusion: 'cancelled',
          run_attempt: 1,
        }),
        6031: workflowRun(6031, {
          head_branch: '',
          status: 'in_progress',
          run_attempt: 1,
        }),
      },
    });
    const emptyBranch = fleetWatchdog({
      run: emptyBranchMock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(emptyBranch.reran).toEqual([]);
    expect(
      emptyBranchMock.calls.some((args) => args[1]?.endsWith('/rerun')),
    ).toBe(false);
    expect(readRunState(6030)).toBe('failed');
    expect(readRunState(6031)).toBe('failed');
    expect(readRunState(6032)).toBe('failed');
  });

  test('keeps cancelling while a cancelled fleet job settles under an in-progress result job, and honors Phase 1 job-read errors and shared cap', () => {
    const dir = testTempDir('fleet-watchdog-settling-');
    const stateFile = join(dir, FLEET_WATCHDOG_STATE);
    const readRunState = (id: number) =>
      (
        JSON.parse(readFileSync(stateFile, 'utf8')) as {
          runs: Record<string, { state: string }>;
        }
      ).runs[String(id)]?.state;

    // Pass 1: cancel succeeds and immediate /rerun gets 403 still in progress.
    const pass1Mock = mockRunner({
      runs: [workflowRun(7001)],
      jobsByRun: {
        '7001:1': [job(1, { created_at: isoAgo(12 * 60_000) })],
      },
      rerun: () => ({
        code: 1,
        stderr:
          'gh: Cannot re-run a workflow run that is still in progress (HTTP 403)',
      }),
    });
    const pass1 = fleetWatchdog({
      run: pass1Mock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(pass1).toEqual({
      ok: true,
      cancelled: [7001],
      reran: [],
      pendingRerun: [7001],
      limitReached: [],
    });

    // Pass 2 (1 minute later): fleet job is already completed/cancelled with no
    // runner, while `Factory CI result` (if: always()) keeps the run in_progress.
    // Must keep `cancelling`, send no /cancel or /rerun, and keep notice deferral.
    const pass2Time = new Date(NOW.getTime() + 60_000);
    const pass2Mock = mockRunner({
      runs: [workflowRun(7001)],
      runDetails: {
        7001: workflowRun(7001, { status: 'in_progress', run_attempt: 1 }),
      },
      jobsByRun: {
        '7001:1': [
          job(1, {
            name: 'Typecheck, lint and tests',
            status: 'completed',
            conclusion: 'cancelled',
            runner_id: null,
            runner_name: null,
            labels: [FLEET_LABEL],
          }),
          job(2, {
            name: 'Factory CI result',
            status: 'in_progress',
            runner_id: 12,
            runner_name: 'slot-2',
            labels: ['crewmill'],
          }),
        ],
      },
    });
    const pass2 = fleetWatchdog({
      run: pass2Mock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: pass2Time,
      write: true,
    });
    expect(pass2).toEqual({
      ok: true,
      cancelled: [],
      reran: [],
      pendingRerun: [7001],
      limitReached: [],
    });
    expect(pass2Mock.calls.some((args) => args.includes('POST'))).toBe(false);
    expect(readRunState(7001)).toBe('cancelling');
    expect(pendingFleetWatchdogRuns(stateFile, pass2Time.getTime())).toEqual(
      new Set([7001]),
    );

    // Pass 3 (2 minutes later): run finished cancelling -> sends exactly one /rerun.
    const pass3Time = new Date(NOW.getTime() + 2 * 60_000);
    const pass3Mock = mockRunner({
      runs: [],
      branchRuns: { 'feature-7001': [workflowRun(7001)] },
      runDetails: {
        7001: workflowRun(7001, {
          status: 'completed',
          conclusion: 'cancelled',
          run_attempt: 1,
        }),
      },
    });
    const pass3 = fleetWatchdog({
      run: pass3Mock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: pass3Time,
      write: true,
    });
    expect(pass3).toEqual({
      ok: true,
      cancelled: [],
      reran: [7001],
      pendingRerun: [],
      limitReached: [],
    });
    expect(
      pass3Mock.calls.filter((args) => args[1]?.endsWith('/rerun')),
    ).toHaveLength(1);
    expect(readRunState(7001)).toBe('reran');
    expect(pendingFleetWatchdogRuns(stateFile, pass3Time.getTime())).toEqual(
      new Set(),
    );

    // Unreadable jobs read in Phase 1 fails closed: ok false, stays `cancelling`, no /cancel.
    writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        runs: {
          '7002': {
            state: 'cancelling',
            attempt: 1,
            cancelledAt: NOW.getTime() - 60_000,
          },
        },
        nonFleetAttempts: {},
      }),
    );
    const unreadableJobsMock = mockRunner({
      runs: [],
      runDetails: {
        7002: workflowRun(7002, { status: 'in_progress', run_attempt: 1 }),
      },
      // Missing jobsByRun entry returns HTTP 500 from mockRunner.
    });
    const unreadableJobs = fleetWatchdog({
      run: unreadableJobsMock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(unreadableJobs).toEqual({
      ok: false,
      cancelled: [],
      reran: [],
      pendingRerun: [7002],
      limitReached: [],
    });
    expect(unreadableJobsMock.calls.some((args) => args.includes('POST'))).toBe(
      false,
    );
    expect(readRunState(7002)).toBe('cancelling');

    // Shared MAX_JOB_READS_PER_PASS cap across Phase 1 and Phase 2: when Phase 1
    // consumes the full job-read budget, Phase 2 reads zero additional runs.
    const phase1Runs: Record<
      string,
      { state: 'cancelling'; attempt: number; cancelledAt: number }
    > = {};
    const runDetails: Record<number, Record<string, unknown>> = {};
    const jobsByRun: Record<string, Record<string, unknown>[]> = {};
    for (let i = 0; i < MAX_JOB_READS_PER_PASS; i++) {
      const id = 7100 + i;
      phase1Runs[String(id)] = {
        state: 'cancelling',
        attempt: 1,
        cancelledAt: NOW.getTime() - (MAX_JOB_READS_PER_PASS - i) * 1000,
      };
      runDetails[id] = workflowRun(id, {
        status: 'in_progress',
        run_attempt: 1,
      });
      jobsByRun[`${id}:1`] = [
        job(1, {
          status: 'completed',
          conclusion: 'cancelled',
          runner_id: null,
          runner_name: null,
        }),
      ];
    }
    writeFileSync(
      stateFile,
      JSON.stringify({ version: 1, runs: phase1Runs, nonFleetAttempts: {} }),
    );
    const capMock = mockRunner({
      runs: [workflowRun(7200)],
      runDetails,
      jobsByRun: {
        ...jobsByRun,
        '7200:1': [job(99, { created_at: isoAgo(12 * 60_000) })],
      },
    });
    const capResult = fleetWatchdog({
      run: capMock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(capResult.ok).toBe(true);
    expect(capResult.pendingRerun).toHaveLength(MAX_JOB_READS_PER_PASS);
    expect(capMock.calls.some((args) => args[1]?.includes('/runs/7200/'))).toBe(
      false,
    );
  });

  test('verifies live status on non-matching /rerun failure and refuses double-rerun on ambiguous failure', () => {
    const dir = testTempDir('fleet-watchdog-rerun-errors-');
    const stateFile = join(dir, FLEET_WATCHDOG_STATE);

    // Case 1: /rerun returns an unrecognized error wording while the run is
    // still cancelling -> live GET confirms status !== 'completed', so record
    // stays `cancelling` and Phase 1 re-runs it on the next pass.
    const unrecPass1Mock = mockRunner({
      runs: [workflowRun(5030)],
      jobsByRun: {
        '5030:1': [job(1, { created_at: isoAgo(12 * 60_000) })],
      },
      rerun: () => ({
        code: 1,
        stderr: 'gh: This workflow run cannot be retried (HTTP 403)',
      }),
      runDetails: {
        5030: workflowRun(5030, { status: 'in_progress', run_attempt: 1 }),
      },
    });
    const unrecPass1 = fleetWatchdog({
      run: unrecPass1Mock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(unrecPass1).toEqual({
      ok: true,
      cancelled: [5030],
      reran: [],
      pendingRerun: [5030],
      limitReached: [],
    });
    expect(
      (
        JSON.parse(readFileSync(stateFile, 'utf8')) as {
          runs: Record<string, { state: string }>;
        }
      ).runs['5030']?.state,
    ).toBe('cancelling');

    const unrecPass2Mock = mockRunner({
      runs: [],
      branchRuns: { 'feature-5030': [workflowRun(5030)] },
      runDetails: {
        5030: workflowRun(5030, {
          status: 'completed',
          conclusion: 'cancelled',
          run_attempt: 1,
        }),
      },
    });
    const unrecPass2 = fleetWatchdog({
      run: unrecPass2Mock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: new Date(NOW.getTime() + 2 * 60_000),
      write: true,
    });
    expect(unrecPass2).toEqual({
      ok: true,
      cancelled: [],
      reran: [5030],
      pendingRerun: [],
      limitReached: [],
    });

    // Case 2: /rerun fails ambiguously (HTTP 500) when live GET shows the run
    // is already completed on the same attempt -> record becomes `failed`,
    // ok is false, and the next pass makes no second /rerun.
    const ambigPass1Mock = mockRunner({
      runs: [workflowRun(5031)],
      jobsByRun: {
        '5031:1': [job(1, { created_at: isoAgo(12 * 60_000) })],
      },
      rerun: () => ({
        code: 1,
        stderr: 'gh: Internal Server Error (HTTP 500)',
      }),
      runDetails: {
        5031: workflowRun(5031, {
          status: 'completed',
          conclusion: 'cancelled',
          run_attempt: 1,
        }),
      },
    });
    const ambigPass1 = fleetWatchdog({
      run: ambigPass1Mock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: NOW,
      write: true,
    });
    expect(ambigPass1).toEqual({
      ok: false,
      cancelled: [5031],
      reran: [],
      pendingRerun: [],
      limitReached: [],
    });
    expect(
      (
        JSON.parse(readFileSync(stateFile, 'utf8')) as {
          runs: Record<string, { state: string }>;
        }
      ).runs['5031']?.state,
    ).toBe('failed');

    const ambigPass2Mock = mockRunner({
      runs: [workflowRun(5031)],
      jobsByRun: {
        '5031:1': [job(1, { created_at: isoAgo(14 * 60_000) })],
      },
    });
    const ambigPass2 = fleetWatchdog({
      run: ambigPass2Mock.run,
      repo: REPO,
      workflow: WORKFLOW,
      fleetLabel: FLEET_LABEL,
      stateFile,
      now: new Date(NOW.getTime() + 2 * 60_000),
      write: true,
    });
    expect(ambigPass2).toEqual({
      ok: true,
      cancelled: [],
      reran: [],
      pendingRerun: [],
      limitReached: [5031],
    });
    expect(ambigPass2Mock.calls.some((args) => args.includes('POST'))).toBe(
      false,
    );
  });

  test('CLI skips non-factory projects with zero GitHub calls', () => {
    const home = testTempDir('fleet-watchdog-cli-');
    const product = projectFixture(join(home, 'product'));
    const bin = join(home, 'bin');
    const ghCalls = join(home, 'gh-calls');
    mkdirSync(bin);
    standIn(join(bin, 'gh'), `#!/bin/sh\necho "$@" >> '${ghCalls}'\nexit 1\n`);

    const out = spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        cli,
        'fleet-watchdog',
        '--write',
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: home,
          FACTORY_HOME: home,
          FACTORY_PRODUCT_DIR: product,
          PATH: `${bin}:${process.env.PATH}`,
        },
      },
    );
    expect(out.status, out.stderr).toBe(0);
    expect(existsSync(ghCalls)).toBe(false);
  });

  test('CLI cancels and re-runs stuck runs for a self-hosted factory project and honors fleet-watchdog.off', () => {
    const home = testTempDir('fleet-watchdog-self-cli-');
    const product = projectFixture(join(home, 'product'));
    // Configure the fixture so product.repo === factory.repo (self-hosted).
    const projectFile = join(product, '.factory/project.yml');
    const updated = readFileSync(projectFile, 'utf8')
      .replace('repo: acme/shop', 'repo: acme/crewmill')
      .replace('train: shop-fleet-train', 'train: crewmill-fleet-train');
    writeFileSync(projectFile, updated);
    fixtureGit(product, 'commit', '-qam', 'Self-hosted factory fixture');
    fixtureGit(product, 'update-ref', 'refs/remotes/origin/main', 'HEAD');

    const bin = join(home, 'bin');
    const ghCalls = join(home, 'gh-calls');
    mkdirSync(bin);
    exposeGit(bin);
    const oldTime = new Date(Date.now() - 20 * 60_000).toISOString();
    standIn(
      join(bin, 'gh'),
      `#!/bin/sh
echo "$@" >> '${ghCalls}'
case "$2" in
  rate_limit)
    printf '%s' '{"resources":{"core":{"limit":5000,"remaining":4500},"graphql":{"limit":5000,"remaining":4500}}}'
    ;;
  repos/acme/crewmill/actions/workflows/ci.yml/runs*)
    printf '%s' '{"workflow_runs":[{"id":9101,"path":".github/workflows/ci.yml","status":"in_progress","event":"pull_request","head_branch":"b","run_attempt":1,"created_at":"${oldTime}","run_started_at":"${oldTime}","head_repository":{"full_name":"acme/crewmill"}}]}'
    ;;
  repos/acme/crewmill/actions/runs/9101/attempts/1/jobs*)
    printf '%s' '{"total_count":1,"jobs":[{"id":1,"name":"Typecheck, lint and tests","status":"queued","created_at":"${oldTime}","runner_id":null,"runner_name":null,"labels":["crewmill-fleet-train"]}]}'
    ;;
  repos/acme/crewmill/actions/runs/9101/cancel|repos/acme/crewmill/actions/runs/9101/rerun)
    printf '{}'
    ;;
  *)
    exit 1
    ;;
esac
`,
    );

    const runCli = () =>
      spawnSync(
        process.execPath,
        [
          '--disable-warning=ExperimentalWarning',
          '--experimental-strip-types',
          cli,
          'fleet-watchdog',
          '--write',
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            HOME: home,
            FACTORY_HOME: home,
            FACTORY_PRODUCT_DIR: product,
            PATH: `${bin}:${process.env.PATH}`,
          },
        },
      );

    // Pause switch stops writes before any GitHub call.
    writeFileSync(join(home, 'fleet-watchdog.off'), '');
    const paused = runCli();
    expect(paused.status, paused.stderr).toBe(0);
    expect(paused.stdout).toContain('paused by fleet-watchdog.off');
    expect(existsSync(ghCalls)).toBe(false);

    // Removing the pause switch lets the watchdog cancel and re-run run 9101.
    unlinkSync(join(home, 'fleet-watchdog.off'));
    const active = runCli();
    expect(active.status, active.stderr).toBe(0);
    expect(active.stdout).toContain(
      'cancelled and re-ran stuck fleet run 9101',
    );
    const logged = readFileSync(ghCalls, 'utf8');
    expect(logged).toContain(
      'api repos/acme/crewmill/actions/runs/9101/cancel --method POST',
    );
    expect(logged).toContain(
      'api repos/acme/crewmill/actions/runs/9101/rerun --method POST',
    );
  });
});
