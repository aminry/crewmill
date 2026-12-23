// The Actions budget or artifact quota as one incident (issue 4952), proven on
// the jobs and annotations GitHub returned for real runs of the example
// project's CI on 2026-12-05, 2026-12-16 and 2026-12-17, when the account's
// Actions budget stopped hosted jobs and its artifact quota stopped uploads.
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  budgetIncidentLines,
  budgetIncidentSubject,
  budgetStatusLine,
  consequenceOf,
  countHeld,
  holdRun,
  judgeJobs,
  readBudget,
  type BudgetDeps,
  type BudgetJob,
  type Note,
} from '../actions-budget.ts';
import { withLock } from '../lock.ts';
import { factoryPaths } from '../log.ts';
import { PROJECT } from '../project.ts';
import { judgeQueueWait, recordQueueWait } from '../queue-wait.ts';
import type { Runner, RunResult } from '../runner.ts';
import { current, recordBatch } from '../state.ts';
import { ACKABLE, ackCommand, acknowledged, ackLines } from '../watch-acks.ts';
import { lineKey, notifyRoutes, ROUTES } from '../watch-notify.ts';
import { watchOperations, type WatchEvidence } from '../watch-operations.ts';

interface RecordedRun {
  run: number;
  jobs: BudgetJob[];
  notes: Record<string, Note[]>;
}

const recorded = JSON.parse(
  readFileSync(
    join(import.meta.dirname, 'fixtures/actions-budget-runs.json'),
    'utf8',
  ),
) as Record<
  | 'reviewGatesBudget'
  | 'reviewGatesReal'
  | 'nightlyQuota'
  | 'safetyNetQuota'
  | 'safetyNetReal',
  RecordedRun
>;

const EVIDENCE_JOB = 'Full-run criterion coverage';
const consequence = consequenceOf(EVIDENCE_JOB);
const judge = (run: RecordedRun, notes = run.notes) =>
  judgeJobs(run.jobs, (job) => notes[String(job.id)] ?? [], consequence);

/** The same run with one job's annotations replaced. */
function withNotes(run: RecordedRun, job: string, replaced: Note[]) {
  const target = run.jobs.find((one) => one.name === job)!;
  return { ...run.notes, [String(target.id)]: replaced };
}

const testFailure: Note[] = [
  {
    annotation_level: 'failure',
    message: 'Process completed with exit code 1.',
  },
];

describe('judging a run from its failed jobs’ annotations', () => {
  test('a Review gates run whose job the Actions budget never started', () => {
    expect(judge(recorded.reviewGatesBudget)).toEqual({
      verdict: 'budget',
      blocked: { budget: '2026-12-17T05:40:13.000Z' },
      refused: ['publish'],
    });
  });

  test('a nightly whose test jobs passed and then hit the artifact quota', () => {
    // Fourteen shards failed only at their uploads, and the roll-up, the
    // visual merge and the evidence job failed for the reports left out.
    const judged = judge(recorded.nightlyQuota);
    expect(judged?.verdict).toBe('budget');
    expect(Object.keys(judged!.blocked)).toEqual(['quota']);
  });

  test('a safety net that hit the artifact quota', () => {
    expect(judge(recorded.safetyNetQuota)?.verdict).toBe('budget');
  });

  test('runs that failed for reasons of their own', () => {
    expect(judge(recorded.reviewGatesReal)).toEqual({
      verdict: 'none',
      blocked: {},
    });
    expect(judge(recorded.safetyNetReal)?.verdict).toBe('none');
  });

  test('a real test failure in the same run makes it mixed', () => {
    const notes = withNotes(
      recorded.nightlyQuota,
      'Local stack browser tests (firefox 1)',
      [
        ...testFailure,
        ...recorded.nightlyQuota.notes[
          String(
            recorded.nightlyQuota.jobs.find(
              (job) => job.name === 'Local stack browser tests (firefox 1)',
            )!.id,
          )
        ]!,
      ],
    );
    expect(judge(recorded.nightlyQuota, notes)?.verdict).toBe('mixed');
  });

  test('only the jobs that report others fail for what was left out', () => {
    // Without the evidence job named, its own notes are a failure of its own.
    expect(
      judgeJobs(
        recorded.nightlyQuota.jobs,
        (job) => recorded.nightlyQuota.notes[String(job.id)] ?? [],
        consequenceOf(undefined),
      )?.verdict,
    ).toBe('mixed');
  });

  test('a failed job without annotations is a failure of its own', () => {
    const notes = withNotes(
      recorded.safetyNetQuota,
      'Local stack browser tests (webkit 5)',
      [],
    );
    expect(judge(recorded.safetyNetQuota, notes)?.verdict).toBe('mixed');
  });

  test('a notice or warning that quotes the text does not count', () => {
    const notes = withNotes(recorded.reviewGatesBudget, 'publish', [
      ...testFailure,
      {
        annotation_level: 'warning',
        message:
          'The job was not started because an Actions budget is preventing further use.',
      },
    ]);
    expect(judge(recorded.reviewGatesBudget, notes)?.verdict).toBe('none');
  });

  test('a refusal text that a step printed does not count: the runner’s record must agree', () => {
    // A job the budget did not start ran no step.
    const started = {
      ...recorded.reviewGatesBudget,
      jobs: recorded.reviewGatesBudget.jobs.map((job) => ({
        ...job,
        steps: [{ name: 'Publish the verdict', conclusion: 'failure' }],
      })),
    };
    expect(judge(started)?.verdict).toBe('none');
    // An upload the quota refused failed in an artifact step only.
    const shard = recorded.safetyNetQuota.jobs.find(
      (job) => job.name === 'Local stack browser tests (webkit 5)',
    )!;
    const printed = {
      ...recorded.safetyNetQuota,
      jobs: recorded.safetyNetQuota.jobs.map((job) =>
        job === shard
          ? {
              ...job,
              steps: [
                {
                  name: 'Run local stack browser tests',
                  conclusion: 'failure',
                },
              ],
            }
          : job,
      ),
    };
    expect(judge(printed)?.verdict).toBe('mixed');
  });

  test('an unreadable annotation list judges nothing', () => {
    expect(
      judgeJobs(recorded.nightlyQuota.jobs, () => null, consequence),
    ).toBeNull();
  });
});

const ok = (value: unknown): RunResult => ({
  code: 0,
  stdout: JSON.stringify(value),
  stderr: '',
});
const refused: RunResult = { code: 1, stdout: '', stderr: 'refused' };

/**
 * GitHub as the recorded runs answer it, under their own ids and any others
 * given, with the account's newest artifact and runs.
 */
function gitHub(runs: Record<number, RecordedRun>) {
  const calls: string[] = [];
  const account = {
    artifact: '2026-12-17T04:00:00Z',
    runs: [] as { id: number; created_at: string; conclusion: string }[],
    jobs: {} as Record<number, BudgetJob[]>,
    /** The blocked run itself can no longer be read (deleted, say). */
    runGone: false,
  };
  const run: Runner = (command, args) => {
    const path = args[1] ?? '';
    calls.push(path);
    if (command !== 'gh' || args[0] !== 'api') return refused;
    const jobs = /actions\/runs\/(\d+)\/jobs\?/.exec(path);
    if (jobs) {
      const id = Number(jobs[1]);
      const listed = runs[id]?.jobs ?? account.jobs[id];
      return listed
        ? ok({ jobs: listed, total_count: listed.length })
        : refused;
    }
    const notes = /check-runs\/(\d+)\/annotations/.exec(path);
    if (notes) {
      const found = Object.values(runs).find(
        (one) => one.notes[notes[1]!] !== undefined,
      );
      return found ? ok(found.notes[notes[1]!]) : ok([]);
    }
    if (path.includes('/actions/artifacts?'))
      return ok({ artifacts: [{ created_at: account.artifact }] });
    // The blocked runs are of one workflow, whose later runs are read.
    if (/actions\/runs\/\d+$/.test(path))
      return account.runGone ? refused : ok({ workflow_id: 77 });
    // As GitHub filters them by conclusion.
    const listing =
      /\/actions\/(?:workflows\/77\/)?runs\?per_page=20&status=(\w+)$/.exec(
        path,
      );
    if (listing)
      return ok({
        workflow_runs: account.runs.filter(
          (one) => one.conclusion === listing[1],
        ),
      });
    return refused;
  };
  return { run, calls, account };
}

function paths() {
  const root = testTempDir('actions-budget-');
  return {
    root,
    log: join(root, 'events.jsonl'),
    lock: join(root, 'events.lock'),
    state: join(root, 'state.json'),
  };
}

/** After the recorded blocks (05:40Z to 06:34Z), as the watch saw them. */
const start = Date.parse('2026-12-17T07:00:00Z');
const MINUTE = 60_000;

describe('the watch holds a blocked run’s alerts in one incident', () => {
  const nightly = recorded.nightlyQuota;
  /** Which runs besides Review gates the watch sees: all of them by default. */
  interface Seen {
    nightly?: string[];
    main?: boolean;
  }
  const evidence = (review: number[], seen: Seen = {}): WatchEvidence => ({
    reachability: [],
    externalAnswered: true,
    staging: [],
    main:
      seen.main === false
        ? { lines: [], failures: [] }
        : {
            lines: [
              `ACTION main-push-red run:${recorded.safetyNetQuota.run} failed 0 landings since the last green run: #12`,
              `ACTION main-push-red run:${recorded.safetyNetReal.run} failed 0 landings since the last green run: #13`,
            ],
            failures: [recorded.safetyNetQuota, recorded.safetyNetReal].map(
              ({ run }, index) => ({
                conclusion: 'failure',
                databaseId: run,
                headSha: String(index).repeat(40),
                updatedAt: '2026-12-17T05:00:00Z',
                latest: index === 0,
              }),
            ),
          },
    reviewGates: review.map(
      (id) => `ACTION review-gates-red run:${id} failed 0`,
    ),
    nightly: seen.nightly ?? [
      `ACTION nightly-red run:${nightly.run} failed 0`,
      'ACTION nightly-new-failure job:firefox-1 red 0',
      'ACTION nightly-new-failure job:lighthouse red 0',
    ],
  });

  function watch(
    github: ReturnType<typeof gitHub>,
    where: ReturnType<typeof paths>,
    at: number,
    review: number[],
    reverted: number[] = [],
    seen: Seen = {},
  ) {
    const deps: BudgetDeps = {
      paths: where,
      run: github.run,
      repo: 'o/r',
      now: new Date(at),
      consequence,
    };
    return watchOperations(
      github.run,
      { now: new Date(at), stateFile: join(where.root, 'watch-nightly') },
      {
        kinds: new Set(['review-gates-red']),
        fallback: (failure) => {
          reverted.push(failure.databaseId);
          return [];
        },
        budget: {
          hold: (kind, id) => holdRun(deps, kind, id),
          lines: () => budgetIncidentLines(deps),
        },
      },
      () => evidence(review, seen),
      () => [],
    ).lines;
  }

  const blockedReview = recorded.reviewGatesBudget;
  const realReview = recorded.reviewGatesReal;
  /** A second Review gates run the budget stopped, a few minutes later. */
  const laterBlocked: RecordedRun = {
    ...blockedReview,
    run: 49985514999,
    jobs: blockedReview.jobs.map((job) => ({
      ...job,
      id: job.id + 1,
      started_at: '2026-12-17T05:48:00Z',
      completed_at: '2026-12-17T05:48:04Z',
    })),
    notes: Object.fromEntries(
      Object.entries(blockedReview.notes).map(([id, notes]) => [
        String(Number(id) + 1),
        notes,
      ]),
    ),
  };
  const all = Object.fromEntries(
    [
      blockedReview,
      realReview,
      nightly,
      recorded.safetyNetQuota,
      recorded.safetyNetReal,
      laterBlocked,
    ].map((one) => [one.run, one]),
  );

  test('raises one incident, holds and counts the blocked runs, and still alerts the others', () => {
    const github = gitHub(all);
    const where = paths();
    const reverted: number[] = [];
    const lines = watch(
      github,
      where,
      start,
      [blockedReview.run, realReview.run],
      reverted,
    );
    const incident = lines.filter((line) => line.startsWith('INCIDENT '));
    expect(incident).toEqual([
      `INCIDENT actions-budget github:actions open 3 alerts held since ${new Date(start).toISOString()}, causes budget and quota`,
    ]);
    expect(lines.filter((line) => !line.startsWith('INCIDENT '))).toEqual([
      `ACTION main-push-red run:${recorded.safetyNetReal.run} failed 0 landings since the last green run: #13`,
      `ACTION review-gates-red run:${realReview.run} failed 0`,
    ]);
    // A blocked push to main opens no revert; a real one still does.
    expect(reverted).toEqual([recorded.safetyNetReal.run]);
    expect([...readBudget(where.root).incident!.held].sort()).toEqual(
      [
        `main-push-red run:${recorded.safetyNetQuota.run}`,
        `nightly-red run:${nightly.run}`,
        `review-gates-red run:${blockedReview.run}`,
      ].sort(),
    );
    expect(budgetStatusLine(where.root)).toContain(
      'Settings, Billing and licensing, Budgets and alerts',
    );
  });

  test('a later blocked run extends the incident, and the lead hears it once', () => {
    const github = gitHub(all);
    const where = paths();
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
    // The budget alone first: the quota joining later is the same incident.
    const first = watch(github, where, start, [blockedReview.run], [], {
      nightly: [],
      main: false,
    });
    notify(first, start);
    const second = watch(github, where, start + 5 * MINUTE, [
      laterBlocked.run,
      blockedReview.run,
    ]);
    notify(second, start + 5 * MINUTE);
    const line = (lines: string[]) =>
      lines.find((one) => one.startsWith('INCIDENT '))!;
    expect(line(first)).toContain(' 1 alerts held ');
    expect(line(first)).toMatch(/causes budget$/);
    expect(line(second)).toContain(' 4 alerts held ');
    expect(line(second)).toMatch(/causes budget and quota$/);
    expect(lineKey(line(second))).toBe(lineKey(line(first)));
    // The incident once; the second tick sends only the real push failure.
    expect(sent).toHaveLength(2);
    expect(sent[0]).toContain('INCIDENT actions-budget github:actions open');
    expect(sent[0]).toContain('Budgets and alerts');
    expect(sent[1]).toContain(
      `main-push-red run:${recorded.safetyNetReal.run}`,
    );
    for (const message of sent) {
      expect(message).not.toContain('review-gates-red');
      expect(message).not.toContain('nightly');
      expect(message).not.toContain(
        `main-push-red run:${recorded.safetyNetQuota.run}`,
      );
    }
    expect(sent[1]).not.toContain('INCIDENT');
  });

  test('a real test failure during the incident still alerts', () => {
    const shard = nightly.jobs.find(
      (job) => job.name === 'Local stack browser tests (webkit 1)',
    )!;
    const failing: RecordedRun = {
      ...nightly,
      notes: {
        ...nightly.notes,
        [String(shard.id)]: [
          ...testFailure,
          ...nightly.notes[String(shard.id)]!,
        ],
      },
    };
    const github = gitHub({ ...all, [nightly.run]: failing });
    const lines = watch(github, paths(), start, [blockedReview.run]);
    expect(lines).toContain(`ACTION nightly-red run:${nightly.run} failed 0`);
    expect(lines).toContain('ACTION nightly-new-failure job:firefox-1 red 0');
    expect(
      lines.filter((line) => line.startsWith('INCIDENT actions-budget ')),
    ).toHaveLength(1);
  });

  test('a state that cannot be written leaves the alerts as they were', () => {
    const github = gitHub(all);
    const blocked = paths();
    writeFileSync(join(blocked.root, 'file'), '');
    const where = { ...blocked, root: join(blocked.root, 'file', 'home') };
    const lines = watch(github, where, start, [blockedReview.run]);
    expect(lines).toContain(
      `ACTION review-gates-red run:${blockedReview.run} failed 0`,
    );
    expect(lines).toContain(`ACTION nightly-red run:${nightly.run} failed 0`);
  });

  test('an unreadable run alerts as before', () => {
    const github = gitHub({});
    const lines = watch(github, paths(), start, [blockedReview.run]);
    expect(lines).toContain(
      `ACTION review-gates-red run:${blockedReview.run} failed 0`,
    );
    expect(lines.some((line) => line.startsWith('INCIDENT '))).toBe(false);
  });

  test('ends when a refused job starts again and an artifact uploads after the last block', () => {
    const github = gitHub(all);
    const where = paths();
    watch(github, where, start, [blockedReview.run]);
    // An artifact alone is not enough while jobs are refused.
    github.account.artifact = '2026-12-17T07:05:00Z';
    let at = start + 11 * MINUTE;
    expect(
      watch(github, where, at, [blockedReview.run]).some((line) =>
        line.startsWith('INCIDENT '),
      ),
    ).toBe(true);
    // The refused job refused again, another job of the workflow that ran,
    // and a run whose every job was skipped say nothing.
    github.account.runs = [
      { id: 902, created_at: '2026-12-17T07:17:00Z', conclusion: 'skipped' },
      { id: 901, created_at: '2026-12-17T07:16:00Z', conclusion: 'success' },
      { id: 900, created_at: '2026-12-17T07:15:00Z', conclusion: 'failure' },
    ];
    const ran = {
      conclusion: 'success',
      steps: [{ name: 'Set up job', conclusion: 'success' }],
    };
    github.account.jobs[900] = blockedReview.jobs.map((job) => ({
      ...job,
      id: 9001,
      started_at: '2026-12-17T07:15:01Z',
    }));
    github.account.jobs[901] = [
      {
        ...nightly.jobs[0]!,
        ...ran,
        id: 9011,
        started_at: '2026-12-17T07:16:01Z',
      },
    ];
    github.account.jobs[902] = [
      {
        ...blockedReview.jobs[0]!,
        ...ran,
        id: 9021,
        started_at: '2026-12-17T07:17:01Z',
      },
    ];
    at += 11 * MINUTE;
    expect(
      watch(github, where, at, [blockedReview.run]).some((line) =>
        line.startsWith('INCIDENT '),
      ),
    ).toBe(true);
    // Not checked again within ten minutes.
    const before = github.calls.length;
    watch(github, where, at + MINUTE, [blockedReview.run]);
    expect(
      github.calls.slice(before).some((path) => path.includes('/artifacts')),
    ).toBe(false);
    // The refused job runs again, here on a self-hosted runner the project
    // moved it to.
    github.account.jobs[901] = [
      {
        ...blockedReview.jobs[0]!,
        ...ran,
        id: 9012,
        labels: ['self-hosted', 'light'],
        started_at: '2026-12-17T07:16:01Z',
      },
    ];
    at += 11 * MINUTE;
    const lines = watch(github, where, at, [blockedReview.run]);
    expect(lines.some((line) => line.startsWith('INCIDENT '))).toBe(false);
    // The blocked run's own alert is still held: its only failure was the budget.
    expect(lines).not.toContain(
      `ACTION review-gates-red run:${blockedReview.run} failed 0`,
    );
    expect(budgetStatusLine(where.root)).toBeNull();
    expect(readBudget(where.root).outages).toEqual([
      {
        since: new Date(start).toISOString(),
        until: new Date(at).toISOString(),
      },
    ]);
    // The watch also published and resolved the incident in events.jsonl as
    // collector:actions-budget, so queue-wait replay works from the ledger alone.
    const subject = budgetIncidentSubject(new Date(start).toISOString());
    expect(current(where).subjects[subject]).toMatchObject({
      state: 'resolved',
      fields: {
        severity: 'ci',
        detected: '2026-12-17T07:00:00Z',
        resolved_at: '2026-12-17T07:33:00Z',
        outage_by: 'collector:actions-budget',
      },
    });
    const replayPaths = factoryPaths({
      FACTORY_HOME: testTempDir('actions-budget-replay-'),
    });
    writeFileSync(replayPaths.log, readFileSync(where.log, 'utf8'));
    const replayNow = new Date(at + 10 * MINUTE);
    for (let index = 0; index < 10; index++)
      recordQueueWait(replayPaths, {
        at: new Date(at + 9 * MINUTE).toISOString(),
        number: index + 1,
        head: 'a'.repeat(40),
        minutes: 45,
      });
    judgeQueueWait(replayPaths, [], replayNow, 15);
    expect(existsSync(join(replayPaths.root, 'queue-gate.off'))).toBe(false);
    const logged = readFileSync(where.log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { subject: string; state?: string });
    expect(
      logged.filter((entry) => entry.subject === subject).map((e) => e.state),
    ).toEqual(['open', 'resolved']);
    // A run blocked before the recovery does not open it again, when it is
    // judged again half an hour later.
    at += 31 * MINUTE;
    expect(
      watch(github, where, at, [blockedReview.run]).some((line) =>
        line.startsWith('INCIDENT '),
      ),
    ).toBe(false);
    // A block after the recovery is a new incident.
    const fresh: RecordedRun = {
      ...laterBlocked,
      run: 49985515000,
      jobs: laterBlocked.jobs.map((job) => ({
        ...job,
        completed_at: new Date(at).toISOString(),
      })),
    };
    const next = gitHub({ ...all, [fresh.run]: fresh });
    next.account.artifact = github.account.artifact;
    expect(
      watch(next, where, at + MINUTE, [fresh.run]).filter((line) =>
        line.startsWith('INCIDENT '),
      ),
    ).toEqual([
      `INCIDENT actions-budget github:actions open 1 alerts held since ${new Date(at + MINUTE).toISOString()}, causes budget`,
    ]);
  });

  test('a flood of skipped runs does not hide the run where the refused job started again', () => {
    const github = gitHub(all);
    const where = paths();
    const only = { nightly: [], main: false };
    watch(github, where, start, [blockedReview.run], [], only);
    // A skipped run per comment, every few seconds, after the one that ran.
    github.account.runs = [
      ...Array.from({ length: 30 }, (_, index) => ({
        id: 1000 + index,
        created_at: new Date(start + (index + 2) * 10_000).toISOString(),
        conclusion: 'skipped',
      })),
      { id: 920, created_at: '2026-12-17T07:00:05Z', conclusion: 'success' },
    ];
    github.account.jobs[920] = [
      {
        ...blockedReview.jobs[0]!,
        conclusion: 'success',
        steps: [{ name: 'Set up job', conclusion: 'success' }],
        labels: ['self-hosted', 'light'],
        id: 9201,
        started_at: '2026-12-17T07:00:06Z',
      },
    ];
    expect(
      watch(
        github,
        where,
        start + 11 * MINUTE,
        [blockedReview.run],
        [],
        only,
      ).some((line) => line.startsWith('INCIDENT ')),
    ).toBe(false);
    expect(
      github.calls.filter((path) => /runs\/10\d\d\/jobs/.test(path)),
    ).toEqual([]);
  });

  test('when the blocked run can no longer be read, a GitHub-hosted job after the block ends it', () => {
    const github = gitHub(all);
    const where = paths();
    const only = { nightly: [], main: false };
    watch(github, where, start, [blockedReview.run], [], only);
    github.account.runGone = true;
    github.account.runs = [
      { id: 910, created_at: '2026-12-17T07:05:00Z', conclusion: 'success' },
    ];
    const ran = {
      conclusion: 'success',
      steps: [{ name: 'Set up job', conclusion: 'success' }],
      started_at: '2026-12-17T07:05:01Z',
    };
    // A self-hosted job says nothing about the budget.
    github.account.jobs[910] = [
      { ...nightly.jobs[0]!, ...ran, id: 9101, labels: ['self-hosted'] },
    ];
    let at = start + 11 * MINUTE;
    expect(
      watch(github, where, at, [blockedReview.run], [], only).some((line) =>
        line.startsWith('INCIDENT '),
      ),
    ).toBe(true);
    github.account.jobs[910] = [
      { ...nightly.jobs[0]!, ...ran, id: 9102, labels: ['ubuntu-latest'] },
    ];
    at += 11 * MINUTE;
    expect(
      watch(github, where, at, [blockedReview.run], [], only).some((line) =>
        line.startsWith('INCIDENT '),
      ),
    ).toBe(false);
    expect(github.calls).toContain(
      'repos/o/r/actions/runs?per_page=20&status=success',
    );
  });

  test('a held nightly holds its own line and its class lines, not another nightly’s', () => {
    const github = gitHub(all);
    const lines = watch(github, paths(), start, [], [], {
      main: false,
      nightly: [
        `ACTION nightly-red run:${nightly.run} failed 0`,
        `ACTION nightly-red run:${realReview.run} failed 0`,
        'ACTION nightly-new-failure job:firefox-1 red 0',
      ],
    });
    expect(lines).toContain(
      `ACTION nightly-red run:${realReview.run} failed 0`,
    );
    expect(lines).not.toContain(
      `ACTION nightly-red run:${nightly.run} failed 0`,
    );
    expect(lines).not.toContain(
      'ACTION nightly-new-failure job:firefox-1 red 0',
    );
  });

  test('a held alert that cannot be counted goes out', () => {
    const blocked = paths();
    writeFileSync(join(blocked.root, 'file'), '');
    const deps: BudgetDeps = {
      paths: { ...blocked, root: join(blocked.root, 'file', 'home') },
      run: gitHub(all).run,
      repo: 'o/r',
      now: new Date(start),
      consequence,
    };
    expect(
      countHeld(deps, 'review-gates-red run:1', {
        verdict: 'budget',
        blocked: { budget: '2026-12-17T05:40:00.000Z' },
      }),
    ).toBe(false);
  });

  test('backfills a pre-existing actions-budget.json outage into events.jsonl on the next tick', () => {
    const where = paths();
    const since = '2026-12-17T04:40:00.000Z';
    const until = '2026-12-17T07:16:00.000Z';
    writeFileSync(
      join(where.root, 'actions-budget.json'),
      JSON.stringify({
        runs: {},
        recovered: until,
        outages: [{ since, until }],
      }),
    );
    const deps: BudgetDeps = {
      paths: where,
      run: gitHub(all).run,
      repo: 'o/r',
      now: new Date('2026-12-17T07:20:00Z'),
      consequence,
    };
    expect(budgetIncidentLines(deps)).toEqual([]);
    const subject = budgetIncidentSubject(since);
    expect(current(where).subjects[subject]).toMatchObject({
      state: 'resolved',
      fields: {
        detected: '2026-12-17T04:40:00Z',
        resolved_at: '2026-12-17T07:16:00Z',
        outage_by: 'collector:actions-budget',
      },
    });
  });

  test('resolves an orphaned open collector:actions-budget incident when actions-budget.json is deleted, without closing manual lead incidents', () => {
    const github = gitHub(all);
    const where = paths();
    watch(github, where, start, [blockedReview.run]);
    const autoSubject = budgetIncidentSubject(new Date(start).toISOString());
    expect(current(where).subjects[autoSubject]).toMatchObject({
      state: 'open',
      fields: {
        detected: '2026-12-17T07:00:00Z',
        outage_by: 'collector:actions-budget',
      },
    });
    // Record a separate manual lead incident in the same ledger.
    expect(
      recordBatch(where, () => ({
        drafts: [
          {
            by: 'lead:69d7e7e6',
            op: 'set',
            subject: 'incident:actions-budget-quota-manual',
            title: 'Manual outage',
            state: 'open',
            fields: { severity: 'ci', detected: '2026-12-17T06:50:00Z' },
          },
        ],
      })).written,
    ).toBe(true);

    // Delete actions-budget.json while the automatic event-log incident is open.
    unlinkSync(join(where.root, 'actions-budget.json'));
    const later = new Date(start + 20 * MINUTE);
    const deps: BudgetDeps = {
      paths: where,
      run: github.run,
      repo: 'o/r',
      now: later,
      consequence,
    };
    expect(budgetIncidentLines(deps)).toEqual([]);
    expect(current(where).subjects[autoSubject]).toMatchObject({
      state: 'resolved',
      fields: {
        detected: '2026-12-17T07:00:00Z',
        resolved_at: '2026-12-17T07:20:00Z',
        outage_by: 'collector:actions-budget',
      },
    });
    // The manual lead incident remains open.
    expect(
      current(where).subjects['incident:actions-budget-quota-manual']?.state,
    ).toBe('open');

    // Waits recorded after the cleanup time are no longer discounted by the orphaned automatic incident.
    const replayPaths = factoryPaths({
      FACTORY_HOME: testTempDir('actions-budget-orphan-'),
    });
    const onlyAutoLines = readFileSync(where.log, 'utf8')
      .trim()
      .split('\n')
      .filter((line) => !line.includes('actions-budget-quota-manual'));
    writeFileSync(replayPaths.log, `${onlyAutoLines.join('\n')}\n`);
    const postNow = new Date(later.getTime() + 60 * MINUTE);
    for (let index = 0; index < 10; index++)
      recordQueueWait(replayPaths, {
        at: new Date(later.getTime() + 55 * MINUTE).toISOString(),
        number: index + 1,
        head: 'a'.repeat(40),
        minutes: 40,
      });
    judgeQueueWait(replayPaths, [], postNow, 15);
    expect(existsSync(join(replayPaths.root, 'queue-gate.off'))).toBe(true);
  });

  test('preserves a lead edit to detected when collector:actions-budget resolves an open incident', () => {
    const github = gitHub(all);
    const where = paths();
    watch(github, where, start, [blockedReview.run]);
    const subject = budgetIncidentSubject(new Date(start).toISOString());
    // Lead adjusts detected earlier while the incident is open.
    expect(
      recordBatch(where, () => ({
        drafts: [
          {
            by: 'lead:69d7e7e6',
            op: 'set',
            subject,
            fields: { detected: '2026-12-17T06:45:00Z' },
          },
        ],
      })).written,
    ).toBe(true);
    // Simulate recovery persisted in actions-budget.json.
    const until = new Date(start + 30 * MINUTE).toISOString();
    writeFileSync(
      join(where.root, 'actions-budget.json'),
      JSON.stringify({
        runs: {},
        recovered: until,
        outages: [{ since: new Date(start).toISOString(), until }],
      }),
    );
    const deps: BudgetDeps = {
      paths: where,
      run: github.run,
      repo: 'o/r',
      now: new Date(start + 31 * MINUTE),
      consequence,
    };
    expect(budgetIncidentLines(deps)).toEqual([]);
    expect(current(where).subjects[subject]).toMatchObject({
      state: 'resolved',
      fields: {
        detected: '2026-12-17T06:45:00Z',
        resolved_at: '2026-12-17T07:30:00Z',
        outage_by: 'collector:actions-budget',
      },
    });
  });

  test('GitHub is read outside the state lock, so another watch never waits on it', () => {
    const github = gitHub(all);
    const where = paths();
    const busy: string[] = [];
    const run: Runner = (command, args, options) => {
      try {
        withLock(join(where.root, 'actions-budget.lock'), () => {}, {
          timeoutMs: 0,
        });
      } catch {
        busy.push(args[1] ?? '');
      }
      return github.run(command, args, options);
    };
    watch({ ...github, run }, where, start, [blockedReview.run]);
    watch({ ...github, run }, where, start + 11 * MINUTE, [blockedReview.run]);
    expect(github.calls.some((path) => path.includes('/annotations'))).toBe(
      true,
    );
    expect(github.calls.some((path) => path.includes('/artifacts'))).toBe(true);
    expect(busy).toEqual([]);
  });

  test('a judged run is listed again after half an hour, and its annotations read again only when its jobs changed', () => {
    const github = gitHub(all);
    const where = paths();
    watch(github, where, start, [blockedReview.run]);
    const notes = () =>
      github.calls.filter((path) => path.includes('/annotations')).length;
    const read = notes();
    watch(github, where, start + 5 * MINUTE, [blockedReview.run]);
    watch(github, where, start + 40 * MINUTE, [blockedReview.run]);
    expect(notes()).toBe(read);
    expect(
      github.calls.filter((path) => path.includes(`runs/${nightly.run}/jobs`)),
    ).toHaveLength(2);
  });
});

describe('crewmill ack <kind>', () => {
  const now = new Date(start);

  test('acknowledges a repeated reminder until a time, at most a week', () => {
    const where = paths();
    expect(
      ackCommand(where, now, [
        'main-push-red',
        '--until',
        '2026-12-18T06:00:00Z',
        'budget incident, owner asked',
      ]),
    ).toEqual({
      code: 0,
      out: 'acknowledged: main-push-red until 2026-12-18T06:00:00.000Z\n',
    });
    // Status shows no note: it is free text from any session.
    expect(ackLines(where.root, now)).toEqual([
      `main-push-red until 2026-12-18T06:00:00.000Z (given ${now.toISOString()})`,
    ]);
    expect(ackCommand(where, now, ['list'])).toEqual({
      code: 0,
      out: `main-push-red until 2026-12-18T06:00:00.000Z (given ${now.toISOString()}): budget incident, owner asked\n`,
    });
    expect(acknowledged(where.root, now)('main-push-red')).toBe(true);
    expect(
      acknowledged(
        where.root,
        new Date('2026-12-18T06:00:00Z'),
      )('main-push-red'),
    ).toBe(false);
    expect(
      ackCommand(where, now, [
        'main-push-red',
        '--until',
        '2026-12-30T00:00:00Z',
        'too long',
      ])?.code,
    ).toBe(2);
    expect(
      ackCommand(where, now, [
        'main-push-red',
        '--until',
        '2026-12-18T00:00:00Z',
      ])?.code,
    ).toBe(2);
    expect(ackCommand(where, now, ['hw-battery', 'host:a'])).toBeNull();
    expect(ackCommand(where, now, ['clear', 'main-push-red'])).toEqual({
      code: 0,
      out: 'cleared: main-push-red\n',
    });
    expect(ackLines(where.root, now)).toEqual([]);
  });

  test('refuses security, outage and once-only alerts', () => {
    const where = paths();
    for (const kind of [
      'merge-bypass',
      'merge-bypass-unreadable',
      'factory-release-ci',
      'main-revert',
      'smoke-red',
      'health-not-ok',
      'agent-error',
      'collector-failing',
      'collector-stale',
      'review-gates-red',
      'quota-low',
      'pr-blocked',
    ]) {
      const answer = ackCommand(where, now, [
        kind,
        '--until',
        '2026-12-18T00:00:00Z',
        'x',
      ]);
      expect(answer?.code, kind).toBe(2);
      expect(answer?.out, kind).toContain('cannot be acknowledged');
      expect(ackCommand(where, now, ['clear', kind])?.code, kind).toBe(2);
      expect(acknowledged(where.root, now)(kind), kind).toBe(false);
    }
    // One written into the file by hand counts for nothing.
    writeFileSync(
      join(where.root, 'watch-acks.json'),
      JSON.stringify({
        'merge-bypass': { until: '2026-12-18T00:00:00Z', note: 'x', at: '' },
      }),
    );
    expect(acknowledged(where.root, now)('merge-bypass')).toBe(false);
    // Every kind that can be acknowledged is the lead's and comes back after
    // its interval, so an acknowledgement never loses a line for good.
    for (const kind of ACKABLE) {
      const route = ROUTES[kind]!;
      expect(route.to, kind).toBe('lead');
      expect(route.once, kind).toBeFalsy();
      expect(Number.isFinite(route.everyMin), kind).toBe(true);
    }
  });

  test('an acknowledged line is logged and recorded, not sent', () => {
    const where = paths();
    const lead = 'b7654321-b765-b765-b765-b76543217654';
    ackCommand(where, now, [
      'main-push-red',
      '--until',
      '2026-12-18T06:00:00Z',
      'known',
    ]);
    const sent: string[] = [];
    const logged: string[] = [];
    const deps = {
      run: ((_command, args) => {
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
      }) as Runner,
      now,
      stateFile: join(where.root, 'notified.json'),
      jobFile: join(where.root, 'job.json'),
      roster: { lead } as never,
      out: (line: string) => logged.push(line),
    };
    const lines = [
      'ACTION review-gates-red run:7 failed 0',
      'ACTION main-push-red run:8 failed 0 landings since the last green run: #1',
    ];
    notifyRoutes(lines, {
      ...deps,
      acknowledged: acknowledged(where.root, now),
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('review-gates-red');
    expect(sent[0]).not.toContain('main-push-red');
    expect(logged).toContain(
      'acknowledged, not sent: ACTION main-push-red run:8 failed 0 landings since the last green run: #1',
    );
    // Once the acknowledgement ends, the reminder comes back at its interval.
    const later = new Date('2026-12-18T07:00:00Z');
    notifyRoutes(lines, {
      ...deps,
      now: later,
      acknowledged: acknowledged(where.root, later),
    });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain('main-push-red');
    expect(sent[1]).not.toContain('review-gates-red');
  });
});
