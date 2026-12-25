// The task check-in's diagnosis (issue 3, rule 6): the wake an idle session
// gets names each pull request's mover state and the step it asks of it.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import {
  contractStep,
  diagnosePulls,
  keptPools,
  ownerStep,
  pullText,
  wakeMessage,
  type PullDiagnosis,
} from '../check-in-diagnosis.ts';
import {
  CONTRACT_RUNS_STATE,
  CONTRACT_RUNS_SWITCH,
  emptyContractState,
} from '../contract-runs.ts';
import { factoryPaths } from '../log.ts';
import type { PoolWait } from '../runner-pools.ts';
import { parseCostBook } from '../task-runner.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { MOVER_STATES } from '../pr-mover.ts';
import { FACTORY, PRODUCT_REPO } from '../project.ts';

const NOW = new Date('2026-12-24T10:00:00Z');
const SESSION = '3c7d9fd3-3ec5-42c7-9efb-a6b10827ca31';
const HEAD = 'd69d13370db6134f90d32844ce2931370580c715';
const pull = { repo: PRODUCT_REPO, number: 4007, head: HEAD, draft: true };

describe('the step a mover state asks of the owner', () => {
  test("only the owner's states ask a step", () => {
    expect(
      Object.fromEntries(
        MOVER_STATES.map((state) => [state, ownerStep(state) !== null]),
      ),
    ).toEqual({
      held: false,
      queued: false,
      changes: true,
      'draft-red': true,
      'in-review': false,
      'review-blocked': true,
      'review-owed': false,
      'approved-dirty': true,
      'approved-waiting': true,
      working: true,
    });
    expect(ownerStep('approved-dirty')).toBe(
      'it is approved but conflicts with main: merge main and push',
    );
  });
});

describe('the wake', () => {
  test("names each pull request's state, its age, its step and a pool wait", () => {
    const facts: PullDiagnosis[] = [
      {
        pull,
        mover: {
          state: 'changes',
          since: '2026-12-24T09:20:00Z',
          owner: SESSION,
        },
        pool: {
          runId: 7001,
          jobId: 9002,
          job: 'checks-web',
          labels: ['self-hosted', 'ci-light'],
          waitedMs: 35 * 60_000,
          total: 1,
          free: 0,
        },
      },
      {
        pull: { repo: FACTORY.repo, number: 12, head: null, draft: false },
      },
    ];
    expect(wakeMessage(SESSION, '4099', facts, NOW)).toBe(
      `CHECK-IN: your elapsed-time check-in on issue 4099 has no answer in your handover yet. #4007 (draft, head d69d133, changes for 40m): a gate asked for changes on this head: answer the verdict; waiting 35 min on runner pool self-hosted,ci-light: 0 of 1 runner free, which is the pool's wait, not yours. factory #12 (ready). In the current section of your handover, add one line starting TASK BACKSTOP ${SESSION} followed by "done soon", "blocked: <what>", or "needs more time: <why>", then keep working.`,
    );
  });

  test('says when there is no pull request, and claims none when they could not be read', () => {
    expect(wakeMessage(SESSION, '4099', [], NOW)).toContain(
      'has no answer in your handover yet. You have no open pull request. In the current section',
    );
    expect(wakeMessage(SESSION, '4099', null, NOW)).toBe(
      `CHECK-IN: your elapsed-time check-in on issue 4099 has no answer in your handover yet. In the current section of your handover, add one line starting TASK BACKSTOP ${SESSION} followed by "done soon", "blocked: <what>", or "needs more time: <why>", then keep working.`,
    );
  });

  test('a state the factory holds asks no step of the owner', () => {
    expect(
      pullText(
        {
          pull,
          mover: {
            state: 'in-review',
            since: '2026-12-24T09:59:00Z',
            owner: 'g5',
          },
        },
        NOW,
      ),
    ).toBe('#4007 (draft, head d69d133, in-review for 1m)');
    expect(
      wakeMessage(
        SESSION,
        '4099',
        [
          {
            pull,
            mover: {
              state: 'in-review',
              since: '2026-12-24T09:59:00Z',
              owner: 'g5',
            },
          },
        ],
        NOW,
      ),
    ).toContain(
      '#4007 (draft, head d69d133, in-review for 1m). In the current',
    );
  });
});

describe('a red contract run (issue 190)', () => {
  const factoryPull = {
    repo: FACTORY.repo,
    number: 190,
    head: HEAD,
    draft: false,
  };
  const contracts = (subject: string) => {
    const state = emptyContractState();
    state.heads[HEAD] = {
      subject,
      pairs: '{}',
      contexts: ['Contract: project 1', 'Contract: project 2'],
      results: {
        'Contract: project 1': { state: 'passed', at: '2026-12-24T09:00:00Z' },
        'Contract: project 2': {
          state: 'failed',
          at: '2026-12-24T09:00:00Z',
          reason: 'the contract tests failed',
        },
      },
      at: '2026-12-24T09:00:00Z',
    };
    return { home: '/factory-home', state };
  };

  test("on a factory pull request's current head is its owner's next step in the wake", () => {
    const paths = factoryPaths({
      FACTORY_HOME: testTempDir('check-in-contract-'),
    });
    const facts = diagnosePulls(
      {
        paths,
        run: () => {
          throw new Error('no runs are read');
        },
        limits: { defaultMin: 30, byLabel: {} },
        readRuns: false,
        contracts: contracts('pr:190'),
      },
      [factoryPull],
      NOW,
    );
    expect(facts).toEqual([
      { pull: factoryPull, contractRed: ['Contract: project 2'] },
    ]);
    expect(wakeMessage(SESSION, '190', facts, NOW)).toContain(
      `factory #190 (ready, head d69d133, contract-red): ${contractStep(['Contract: project 2'])}.`,
    );
    expect(contractStep(['Contract: project 2'])).toBe(
      'its contract runs failed on this head (Contract: project 2): read the log the contract notice named, fix the cause and push',
    );
  });

  test("is read from the home of the installation's factory project while its contract runs are on", () => {
    const root = testTempDir('check-in-installation-');
    const factoryHome = join(root, 'projects', 'factory');
    mkdirSync(factoryHome, { recursive: true });
    writeFileSync(
      join(root, 'projects.json'),
      JSON.stringify({
        version: 1,
        projects: [
          { id: 'other', repo: 'example/other', home: 'other', enabled: true },
          {
            id: 'factory',
            repo: FACTORY.repo,
            home: 'projects/factory',
            enabled: true,
          },
        ],
      }),
    );
    writeFileSync(
      join(factoryHome, CONTRACT_RUNS_STATE),
      JSON.stringify(contracts('pr:190').state),
    );
    vi.stubEnv('FACTORY_INSTALLATION_HOME', root);
    try {
      const paths = factoryPaths({ FACTORY_HOME: join(root, 'other') });
      const read = () =>
        diagnosePulls(
          {
            paths,
            run: () => {
              throw new Error('no runs are read');
            },
            limits: { defaultMin: 30, byLabel: {} },
            readRuns: false,
          },
          [factoryPull],
          NOW,
        );
      // Switched off, the results are no fact.
      expect(read()).toEqual([{ pull: factoryPull }]);
      writeFileSync(join(factoryHome, CONTRACT_RUNS_SWITCH), '');
      expect(read()).toEqual([
        { pull: factoryPull, contractRed: ['Contract: project 2'] },
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("is no fact for another pull request's record or a product pull request", () => {
    const paths = factoryPaths({
      FACTORY_HOME: testTempDir('check-in-contract-'),
    });
    const read = (state: ReturnType<typeof contracts>) =>
      diagnosePulls(
        {
          paths,
          run: () => {
            throw new Error('no runs are read');
          },
          limits: { defaultMin: 30, byLabel: {} },
          readRuns: false,
          contracts: state,
        },
        [factoryPull, { ...factoryPull, repo: PRODUCT_REPO }],
        NOW,
      );
    expect(read(contracts('pr:7')).every((one) => !one.contractRed)).toBe(true);
    expect(read(contracts('pr:190'))[1]!.contractRed).toBeUndefined();
  });
});

describe('the waits kept for a retried line', () => {
  const wait: PoolWait = {
    runId: 7001,
    jobId: 9002,
    job: 'checks-web',
    labels: ['self-hosted', 'ci-light'],
    waitedMs: 43 * 60_000,
    total: 2,
    free: 0,
  };
  const book = (pools: unknown) => ({
    finished: {},
    told: {},
    backstops: {
      [SESSION]: {
        slot: 'backend-a',
        issue: '4099',
        startedAt: '2026-12-24T06:00:00Z',
        checkedAt: '2026-12-24T09:00:00Z',
        pools,
      },
    },
  });

  test("keep only keys the record's reader accepts, so the cost book stays readable", () => {
    const kept = keptPools(
      [
        { pull, pool: wait },
        // A repository name the registry allows but the record's key does not.
        { pull: { ...pull, repo: 'acme/.hidden', number: 5 }, pool: wait },
        { pull: { ...pull, repo: 'acme/a..b', number: 6 }, pool: wait },
        { pull: { ...pull, number: 7 } },
      ],
      NOW,
    );
    expect(kept).toEqual({
      [`${PRODUCT_REPO}#4007`]: {
        head: HEAD,
        since: '2026-12-24T09:17:00.000Z',
        labels: ['self-hosted', 'ci-light'],
        total: 2,
        free: 0,
      },
    });
    expect(
      parseCostBook(JSON.parse(JSON.stringify(book(kept)))),
    ).not.toBeNull();
    // What the guard prevents: one rejected key voids the whole book.
    expect(
      parseCostBook(
        book({ ...kept, 'acme/.hidden#5': kept[`${PRODUCT_REPO}#4007`] }),
      ),
    ).toBeNull();
    const many = keptPools(
      Array.from({ length: 25 }, (_, i) => ({
        pull: { ...pull, number: i + 1 },
        pool: wait,
      })),
      NOW,
    );
    expect(Object.keys(many)).toHaveLength(20);
    expect(parseCostBook(book(many))).not.toBeNull();
  });

  test('a read that fails keeps the wait the earlier one found, for the same head only', () => {
    const paths = factoryPaths({
      FACTORY_HOME: testTempDir('check-in-diagnosis-'),
    });
    const known = keptPools(
      [{ pull, pool: wait }],
      new Date('2026-12-24T09:50:00Z'),
    );
    const failing = () => ({
      code: 1,
      stdout: '',
      stderr: 'gh: Bad gateway (HTTP 502)',
    });
    const limits = { defaultMin: 30, byLabel: {} };
    const [found] = diagnosePulls(
      { paths, run: failing, limits, known },
      [pull],
      NOW,
    );
    expect(found!.pool).toMatchObject({
      waitedMs: 53 * 60_000,
      total: 2,
      free: 0,
    });
    const [moved] = diagnosePulls(
      { paths, run: failing, limits, known },
      [{ ...pull, head: 'e'.repeat(40) }],
      NOW,
    );
    expect(moved!.pool).toBeUndefined();
    // A read that succeeds and finds no wait (the job started, a runner
    // freed) drops the kept one: only a failed read keeps it.
    const finished = (_: string, args: string[]) =>
      args[1] ===
      `repos/${PRODUCT_REPO}/actions/runs?head_sha=${HEAD}&per_page=100`
        ? {
            code: 0,
            stdout: JSON.stringify({
              total_count: 1,
              workflow_runs: [
                { id: 7001, head_sha: HEAD, status: 'completed' },
              ],
            }),
            stderr: '',
          }
        : failing();
    const [started] = diagnosePulls(
      { paths, run: finished, limits, known },
      [pull],
      NOW,
    );
    expect(started!.pool).toBeUndefined();
  });
});
