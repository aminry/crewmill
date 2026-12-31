// pr-mover (issue 3), build step 1: the factory asks a settled draft's owed
// review itself, writes the Self-check head line where rule 1 allows, and
// otherwise tells the owner once per head what is missing.
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { standIn } from '../../testing/stand-in.ts';
import { collect, type Collector } from '../collect.ts';
import { factoryPaths, type Paths } from '../log.ts';
import {
  pairedRole,
  PRODUCT,
  PRODUCT_REPO,
  PROJECT,
  SEATS,
} from '../project.ts';
import {
  approvedOnHead,
  ASK_ATTEMPTS,
  ASK_RETRY_MS,
  BODY_RECHECK_MS,
  CHECKS_RECHECK_MS,
  deriveState,
  MOVER_READS,
  prMoverPass,
  readMoverFile,
  SETTLE_MS,
  STALE_WAIT_MS,
  STATE_LIMIT_MIN,
  type AskResult,
  type ConflictRead,
  type ListedSession,
  type MoverDeps,
  type MoverPulls,
  type RouteDeps,
} from '../pr-mover.ts';
import { recordRateLimitRetry } from '../installation-rate-limit.ts';
import type { RecoveryTarget } from '../pr-recovery.ts';
import { selfCheckTemplate } from '../review-checklist.ts';
import { startLimits } from '../start-room.ts';
import {
  readReviews,
  REVIEW_QUEUE_BUSY,
  REVIEW_ROLLOUT,
  type ReviewActivity,
  type Reviewer,
} from '../review-request.ts';
import type { Runner } from '../runner.ts';
import { current, record as recordEvent } from '../state.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { defaultProjectYaml, projectFixture } from './project-fixture.ts';

const sha = (digit: string) => digit.repeat(40);
const HEAD = sha('a');
const MINUTE = 60_000;
const OWNER = 'a1b2c3d4-0000-4000-8000-00000000f00d';

/** A Self-check complete for these gates on this head. */
const complete = (gates: Reviewer[], head = HEAD) =>
  selfCheckTemplate(gates, head).replaceAll('<what you checked>', 'checked');

let paths: Paths;
let clock: number;
beforeEach(() => {
  paths = factoryPaths({ FACTORY_HOME: testTempDir('pr-mover-') });
  clock = Date.parse('2026-12-24T10:00:00Z');
});

interface Pull {
  number: number;
  head?: string;
  draft?: boolean;
  labels?: string[];
  fields?: Record<string, unknown>;
  state?: string;
}

/** What the GitHub collector would have put in the state for these pull requests. */
function seed(...pulls: Pull[]) {
  const github: Collector = {
    name: 'github',
    collect: () => ({
      observations: pulls.map((pull) => ({
        subject: `pr:${pull.number}`,
        state: pull.state ?? (pull.draft === false ? 'review' : 'draft'),
        sha: pull.head ?? HEAD,
        fields: {
          labels: pull.labels ?? [],
          draft: pull.draft ?? true,
          foreign_head: false,
          mergeable: 'MERGEABLE',
          branch: `platform/issue-${pull.number}`,
          owner: OWNER,
          owner_role: 'platform',
          // A collector pass sets each of these, if only to null.
          train: null,
          queueBlockers: null,
          headReviews: null,
          g5Head: null,
          g5Verdict: null,
          ...pull.fields,
        },
      })),
    }),
  };
  collect([github], {
    paths,
    run: () => ({ code: 1, stdout: '', stderr: 'no tool in tests' }),
    env: {},
    now: () => new Date(clock),
  });
}

/** The fakes a pass reads and writes through, and what it did to them. */
function world() {
  const bodies = new Map<number, string>();
  const heads = new Map<number, string>();
  const bases = new Map<number, string>();
  const labels = new Map<number, string[]>();
  const asks: string[] = [];
  const reads: string[] = [];
  const writes: string[] = [];
  const out: string[] = [];
  const rows: ReviewActivity[] = [];
  const w = {
    bodies,
    heads,
    bases,
    labels,
    asks,
    reads,
    writes,
    out,
    rows,
    green: true,
    samePatch: false,
    baseMerges: false,
    /** Whether marking a draft ready succeeds. */
    marks: true,
    /** Paseo's listing: the owner live by default; null is unreadable. */
    sessions: [{ id: OWNER, status: 'running' }] as ListedSession[] | null,
    lead: undefined as string | undefined,
    conflict: {
      state: 'conflicts',
      paths: ['src/app.ts', 'docs/guide.md'],
    } as ConflictRead,
    gates: ['g5'] as Reviewer[],
    delivered: undefined as 'green' | 'red' | undefined,
    route: undefined as RouteDeps | undefined,
    gh: 0,
    answer: (number: number, head: string): AskResult => {
      for (const reviewer of w.gates)
        rows.push({
          repo: PRODUCT_REPO,
          number,
          reviewer,
          head,
          proofPlan: false,
          status: 'queued',
        });
      return { code: 0, out: ['queued: G5'], err: [] };
    },
  };
  const pulls = (run: Runner): MoverPulls => ({
    read: (number) => {
      run('gh', ['api', `pulls/${number}`]);
      reads.push(`read ${number}`);
      const body = bodies.get(number);
      return body === undefined
        ? null
        : {
            body,
            head: heads.get(number) ?? HEAD,
            branch: `platform/issue-${number}`,
            base: bases.get(number) ?? 'main',
            ...(labels.has(number)
              ? { labels: labels.get(number)!.map((name) => ({ name })) }
              : {}),
          };
    },
    write: (number, body) => {
      run('gh', ['api', '--method', 'PATCH', `pulls/${number}`]);
      writes.push(`${number}`);
      bodies.set(number, body);
      return true;
    },
    green: (number) => {
      run('gh', ['api', `runs/${number}`]);
      reads.push(`green ${number}`);
      return w.green;
    },
    samePatch: () => w.samePatch,
    baseMergesOnly: () => w.baseMerges,
    markReady: (number, head) => {
      run('gh', ['api', 'graphql']);
      writes.push(`ready ${number} ${head.slice(0, 1)}`);
      return w.marks;
    },
  });
  const deps = (): MoverDeps => ({
    paths,
    state: current(paths),
    now: new Date(clock),
    run: (command) => {
      if (command === 'gh') w.gh += 1;
      return { code: 0, stdout: '', stderr: '' };
    },
    pulls: (run) => t.pulls(run),
    ask: (run, number, head) => {
      asks.push(`${number} ${head.slice(0, 1)}`);
      run('gh', ['api', `pulls/${number}`]);
      return w.answer(number, head);
    },
    reviews: () => rows,
    delivered: () => w.delivered,
    out: (line) => out.push(line),
    gatesFor: () => w.gates,
    checkRequest: null,
    sessions: () => w.sessions,
    ...(w.lead ? { lead: w.lead } : {}),
    conflicts: (run, number, head) => {
      run('gh', ['api', 'git/ref/heads/main']);
      reads.push(`conflicts ${number} ${head.slice(0, 1)}`);
      return w.conflict;
    },
    ...(w.route ? { route: w.route } : {}),
  });
  const t = Object.assign(w, { pulls, deps, pass: () => prMoverPass(deps()) });
  return t;
}

const record = (number: number) => readMoverFile(paths).file.prs[number];

/** A first pass that starts the head's clock, then the clock past the settle time. */
function settle(t: ReturnType<typeof world>) {
  t.pass();
  clock += SETTLE_MS;
}

describe('the state of a pull request, from the facts', () => {
  const subject = (fields: Record<string, unknown>, state = 'draft') => {
    seed({ number: 5, state, fields });
    return current(paths).subjects['pr:5']!;
  };
  const derive = (
    fields: Record<string, unknown>,
    facts: Partial<Parameters<typeof deriveState>[1]> = {},
    state?: string,
  ) =>
    deriveState(subject(fields, state), {
      pending: new Set(),
      checks: undefined,
      told: false,
      ...facts,
    }).state;
  const verdict = (word: string, reviewer = 'G5') => ({
    headReviews: [
      { head: HEAD, reviewer, word, at: '2026-12-24T09:00:00Z', id: 1 },
    ],
  });

  test('each state of the table', () => {
    expect(derive({ labels: ['hold'] })).toBe('held');
    expect(derive({ labels: ['queued'] })).toBe('queued');
    expect(derive({ train: 'q12' })).toBe('queued');
    expect(derive(verdict('CHANGES'))).toBe('changes');
    expect(derive({}, { checks: 'red' })).toBe('draft-red');
    expect(derive({})).toBe('review-owed');
    expect(derive({}, { told: true })).toBe('review-blocked');
    expect(derive({}, { pending: new Set(['g5']), gates: ['g5'] })).toBe(
      'in-review',
    );
    expect(
      derive(
        { ...verdict('APPROVE'), g5Head: HEAD, g5Verdict: 'APPROVE' },
        { gates: ['g5'], checks: 'green' },
      ),
    ).toBe('approved-waiting');
    expect(derive({}, { gates: [] })).toBe('working');
    expect(
      derive(
        {
          draft: false,
          g5Head: HEAD,
          g5Verdict: 'APPROVE',
          queueBlockers: ['conflict'],
        },
        { gates: ['g5'] },
        'review',
      ),
    ).toBe('approved-dirty');
  });

  test('a later approval of the head replaces its CHANGES', () => {
    expect(
      derive(
        {
          headReviews: [
            {
              head: HEAD,
              reviewer: 'G5',
              word: 'CHANGES',
              at: '2026-12-24T09:00:00Z',
              id: 1,
            },
            {
              head: HEAD,
              reviewer: 'G5',
              word: 'APPROVE',
              at: '2026-12-24T09:30:00Z',
              id: 2,
            },
          ],
          g5Head: HEAD,
          g5Verdict: 'APPROVE',
        },
        { gates: ['g5'], checks: 'green' },
      ),
    ).toBe('approved-waiting');
  });

  test('a gate still owed beside one in review is owed', () => {
    expect(derive({}, { pending: new Set(['g5']), gates: ['g5', 'g6'] })).toBe(
      'review-owed',
    );
  });
});

describe('review-owed: a settled draft with a complete Self-check', () => {
  test.each(['CONFLICTING'])(
    'waits for a fresh collector result on %s',
    (mergeable) => {
      const t = world();
      t.bodies.set(5, complete(['g5']));
      seed({ number: 5, fields: { mergeable } });
      settle(t);
      t.pass();
      expect(t.asks).toEqual([]);
      seed({ number: 5, fields: { mergeable: 'MERGEABLE' } });
      t.pass();
      expect(t.asks).toEqual(['5 a']);
    },
  );

  test('a settled draft waits ten minutes for an unknown answer and asks once without changing the verdict', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    seed({ number: 5, fields: { mergeable: 'UNKNOWN' } });
    // The normal settle period is already time spent awaiting the batch.
    t.pass();
    clock += 9 * MINUTE;
    t.pass();
    expect(t.asks).toEqual([]);
    clock += MINUTE;
    t.pass();
    t.pass();
    expect(t.asks).toEqual(['5 a']);
    expect(
      t.out.filter((line) => line.includes('could not confirm mergeability')),
    ).toHaveLength(1);
    expect(current(paths).subjects['pr:5']!.fields.mergeable).toBe('UNKNOWN');
  });

  test('a failed collector after green holds even a previously clean draft', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    seed({ number: 5 });
    settle(t);
    const state = current(paths);
    state.collectors.github!.ok = false;
    expect(prMoverPass({ ...t.deps(), state })).toEqual([]);
    expect(t.asks).toEqual([]);
    expect(t.reads).toEqual([]);
  });

  test('is asked once, as its owner would, and is then in review', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    seed({ number: 5 });
    settle(t);
    t.pass();
    expect(t.asks).toEqual(['5 a']);
    const asked = record(5)!;
    expect(asked.state).toBe('in-review');
    expect(asked.owner).toBe('g5');
    expect(asked.gates).toEqual(['g5']);
    expect(asked.actions).toMatchObject([
      { kind: 'ask', gates: ['g5'], result: 'done' },
    ]);
    clock += 60 * MINUTE;
    t.pass();
    expect(t.asks).toEqual(['5 a']);
    expect(t.out).toContainEqual(
      `pr-mover: asked the owed review of ${PRODUCT_REPO}#5 at ${HEAD}: done`,
    );
  });

  test('waits for the head to settle, and a new head starts the clock again', () => {
    const t = world();
    t.bodies.set(5, complete(['g5'], sha('b')));
    seed({ number: 5 });
    t.pass();
    clock += SETTLE_MS - MINUTE;
    t.pass();
    expect(t.reads).toEqual([]);
    seed({ number: 5, head: sha('b') });
    clock += 2 * MINUTE;
    t.pass();
    expect(t.reads).toEqual([]);
    expect(record(5)!.head).toBe(sha('b'));
    clock += SETTLE_MS;
    t.heads.set(5, sha('b'));
    t.pass();
    expect(t.asks).toEqual(['5 b']);
  });

  test('waits for green checks, reading them again only now and then', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.green = false;
    seed({ number: 5 });
    settle(t);
    t.pass();
    t.pass();
    expect(t.reads).toEqual(['green 5']);
    expect(record(5)!.checks?.result).toBe('not-green');
    clock += CHECKS_RECHECK_MS;
    t.green = true;
    t.pass();
    expect(t.reads).toEqual(['green 5', 'green 5', 'read 5']);
    expect(t.asks).toEqual(['5 a']);
  });

  test("the check notice's green result needs no read, and its red one makes the draft red", () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.delivered = 'red';
    seed({ number: 5 });
    settle(t);
    t.pass();
    expect(record(5)!.state).toBe('draft-red');
    expect(t.reads).toEqual([]);
    t.delivered = 'green';
    t.pass();
    expect(t.reads).toEqual(['read 5']);
    expect(t.asks).toEqual(['5 a']);
  });

  test("the check notice's green outlasts the pass's own earlier not-green read", () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.green = false;
    seed({ number: 5 });
    settle(t);
    t.pass();
    expect(record(5)!.checks?.result).toBe('not-green');
    t.delivered = 'green';
    t.pass();
    expect(t.reads).toEqual(['green 5', 'read 5']);
    expect(t.asks).toEqual(['5 a']);
  });

  test('a told red whose owner is gone is read again, and a green head moves on (issue 110)', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.delivered = 'red';
    t.sessions = [];
    t.green = false;
    seed({ number: 5 });
    t.pass();
    t.pass();
    // A not-green read keeps the told red, and waits before reading again.
    expect(record(5)!.state).toBe('draft-red');
    expect(t.reads).toEqual(['green 5']);
    clock += SETTLE_MS;
    t.pass();
    expect(record(5)!.state).toBe('draft-red');
    expect(t.reads).toEqual(['green 5', 'green 5']);
    expect(t.asks).toEqual([]);
    clock += CHECKS_RECHECK_MS;
    t.green = true;
    t.pass();
    expect(record(5)!.checks?.result).toBe('green');
    expect(t.reads).toEqual(['green 5', 'green 5', 'green 5', 'read 5']);
    expect(t.asks).toEqual(['5 a']);
  });

  test('a told red of a live owner is read again only past its limit (issue 110)', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.delivered = 'red';
    seed({ number: 5 });
    settle(t);
    t.pass();
    clock += STATE_LIMIT_MIN['draft-red'].normal * 60_000 - SETTLE_MS - 1;
    t.pass();
    expect(record(5)!.state).toBe('draft-red');
    expect(t.reads).toEqual([]);
    clock += 1;
    t.pass();
    expect(t.reads).toEqual(['green 5', 'read 5']);
    expect(t.asks).toEqual(['5 a']);
  });

  test('a gate already in review is not asked again, and no gate owed asks nothing', () => {
    const t = world();
    t.bodies.set(5, complete(['g5', 'g6']));
    t.gates = ['g5', 'g6'];
    t.rows.push({
      repo: PRODUCT_REPO,
      number: 5,
      reviewer: 'g5',
      head: HEAD,
      proofPlan: false,
      status: 'active',
    });
    seed({ number: 5 });
    settle(t);
    t.pass();
    expect(record(5)!.actions).toMatchObject([{ kind: 'ask', gates: ['g6'] }]);
  });

  test('a head no gate is owed on asks nothing', () => {
    const t = world();
    t.gates = [];
    t.bodies.set(7, '');
    seed({ number: 7 });
    settle(t);
    t.pass();
    expect(t.asks).toEqual([]);
    // Green with nothing owed: it waits on its owner to mark it ready.
    expect(record(7)).toMatchObject({
      gates: [],
      state: 'approved-waiting',
    });
  });

  test('a passing failure is asked again later, a few times; a refusal is not', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.answer = () => ({ code: 1, out: [], err: [REVIEW_QUEUE_BUSY] });
    seed({ number: 5 });
    settle(t);
    for (let i = 0; i < ASK_ATTEMPTS + 2; i++) {
      t.pass();
      t.pass();
      clock += ASK_RETRY_MS;
    }
    expect(t.asks).toHaveLength(ASK_ATTEMPTS);
    // Its retries spent, the pass has no action left: the lead is told once.
    expect(
      record(5)!.actions.map((one) => `${one.kind}:${one.result}`),
    ).toEqual([...Array(ASK_ATTEMPTS).fill('ask:error'), 'stalled:done']);

    const refused = world();
    refused.bodies.set(6, complete(['g5']));
    refused.answer = () => ({
      code: 1,
      out: [],
      err: ['crewmill review: G5 has had its re-review on #6'],
    });
    seed({ number: 6 });
    settle(refused);
    refused.pass();
    clock += ASK_RETRY_MS;
    refused.pass();
    expect(refused.asks).toEqual(['6 a']);
    // A refusal is no action left either: the lead hears once it has lasted.
    expect(record(6)!.actions).toMatchObject([
      { kind: 'ask', result: 'refused' },
      { kind: 'stalled', state: 'review-owed' },
    ]);
  });
});

describe('review-blocked: a settled draft whose Self-check is not complete', () => {
  test('with only its head line missing, the factory writes it and asks', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']).replace(`Head: ${HEAD}\n`, ''));
    seed({ number: 5 });
    settle(t);
    t.pass();
    expect(t.writes).toEqual(['5']);
    expect(t.bodies.get(5)).toContain(`Head: ${HEAD}`);
    expect(t.asks).toEqual(['5 a']);
    expect(record(5)!.actions.map((one) => one.kind)).toEqual([
      'head-line',
      'ask',
    ]);
  });

  test('naming an earlier head, it writes the line only when only base merges came since', () => {
    const t = world();
    const stale = complete(['g5'], sha('b'));
    t.bodies.set(5, stale);
    t.bodies.set(6, stale);
    t.samePatch = true;
    seed({ number: 5 });
    settle(t);
    t.pass();
    expect(t.asks).toEqual(['5 a']);
    // The stale line is replaced by this head, in one write.
    expect(t.writes).toEqual(['5']);
    expect(t.bodies.get(5)).toBe(
      stale.replace(`Head: ${sha('b')}`, `Head: ${HEAD}`),
    );

    const moved = world();
    moved.bodies.set(6, stale);
    seed({ number: 6 });
    settle(moved);
    const lines = moved.pass();
    expect(moved.writes).toEqual([]);
    expect(moved.asks).toEqual([]);
    expect(lines).toEqual([
      `ACTION review-self-check pr:6 g5:${HEAD} head-line`,
    ]);
    expect(record(6)!.state).toBe('review-blocked');
    expect(record(6)!.owner).toBe('factory');
  });

  test('naming an earlier head since which only merges of the base came, a conflict resolution included, it writes the line and asks (rule 1)', () => {
    // G6 round 1 of the pull request for build step 4: the draft half of
    // "else the factory requests the scoped re-review".
    const t = world();
    const stale = complete(['g5'], sha('b'));
    t.bodies.set(5, stale);
    t.samePatch = false;
    t.baseMerges = true;
    seed({ number: 5 });
    settle(t);
    t.pass();
    expect(t.writes).toEqual(['5']);
    expect(t.bodies.get(5)).toBe(
      stale.replace(`Head: ${sha('b')}`, `Head: ${HEAD}`),
    );
    expect(t.asks).toEqual(['5 a']);
    expect(record(5)!.actions.map((one) => one.kind)).toEqual([
      'head-line',
      'ask',
    ]);
  });

  test('tells the owner once per head what is missing, keeps the line, and asks once the body is complete', () => {
    const t = world();
    t.gates = ['g5', 'g6'];
    t.bodies.set(5, `## Self-check\n\nHead: ${HEAD}\n`);
    seed({ number: 5 });
    settle(t);
    const told = t.pass();
    expect(told).toEqual([
      `ACTION review-self-check pr:5 g5:${HEAD} g5-criteria,g5-proof-plan,g5-defects,g5-assertions,g5-caps,g5-checks`,
      `ACTION review-self-check pr:5 g6:${HEAD} g6-boundaries,g6-authorization,g6-execution,g6-tests`,
    ]);
    expect(t.reads).toEqual(['green 5', 'read 5']);
    // The line stays, so the route keeps its receipt; nothing is read again yet.
    expect(t.pass()).toEqual(told);
    expect(t.reads).toEqual(['green 5', 'read 5']);
    expect(
      record(5)!.actions.filter((one) => one.kind === 'tell'),
    ).toHaveLength(1);
    // Completed without a push: the next body read asks the review.
    t.bodies.set(5, complete(['g5', 'g6']));
    clock += BODY_RECHECK_MS;
    expect(t.pass()).toEqual([]);
    expect(t.asks).toEqual(['5 a']);
    expect(record(5)!.state).toBe('in-review');
  });

  test.each([
    [
      'no head line',
      false,
      (body: string) => body.replace(`Head: ${HEAD}\n`, ''),
    ],
    [
      'an earlier head with only base merges since',
      true,
      (body: string) => body.replace(`Head: ${HEAD}`, `Head: ${sha('b')}`),
    ],
  ])(
    'with %s and an item not filled in, the body is not written and the owner is told once',
    (_case, samePatch, stale) => {
      const t = world();
      t.samePatch = samePatch;
      t.bodies.set(
        5,
        stale(complete(['g5'])).replace(
          '- g5-caps: checked',
          '- g5-caps: <what you checked>',
        ),
      );
      seed({ number: 5 });
      settle(t);
      expect(t.pass()).toEqual([
        `ACTION review-self-check pr:5 g5:${HEAD} head-line,g5-caps`,
      ]);
      t.pass();
      expect(t.writes).toEqual([]);
      expect(t.asks).toEqual([]);
      expect(record(5)!.actions.map((one) => one.kind)).toEqual(['tell']);
    },
  );

  test("a head line it could not write is the owner's, said once and not tried again", () => {
    const t = world();
    t.bodies.set(5, complete(['g5']).replace(`Head: ${HEAD}\n`, ''));
    seed({ number: 5 });
    settle(t);
    const pulls = t.pulls;
    t.pulls = (run) => ({ ...pulls(run), write: () => false });
    expect(t.pass()).toEqual([
      `ACTION review-self-check pr:5 g5:${HEAD} head-line`,
    ]);
    expect(t.out).toContain(
      `pr-mover: could not write the Self-check head line of ${PRODUCT_REPO}#5 for ${HEAD}`,
    );
    clock += BODY_RECHECK_MS;
    t.pass();
    expect(t.asks).toEqual([]);
    expect(record(5)!.actions.map((one) => [one.kind, one.result])).toEqual([
      ['head-line', 'error'],
      ['tell', 'done'],
    ]);
  });

  test('the Self-check covers every gate the head needs, a gate with its verdict included', () => {
    const t = world();
    t.gates = ['g5', 'g6'];
    // G5 approved this head; G6 still owes, and only G6 is filled in.
    t.bodies.set(5, complete(['g6']));
    seed({
      number: 5,
      fields: { g5Head: HEAD, g5Verdict: 'APPROVE' },
    });
    settle(t);
    const lines = t.pass();
    expect(t.asks).toEqual([]);
    expect(lines).toEqual([
      `ACTION review-self-check pr:5 g5:${HEAD} g5-criteria,g5-proof-plan,g5-defects,g5-assertions,g5-caps,g5-checks`,
    ]);
  });

  test('a missing Self-check section is said as such', () => {
    const t = world();
    t.bodies.set(5, 'No self-check yet.');
    seed({ number: 5 });
    settle(t);
    expect(t.pass()).toEqual([
      `ACTION review-self-check pr:5 g5:${HEAD} section`,
    ]);
  });
});

describe('build step 3: a fix goes to a seat with a deadline', () => {
  const LEAD = 'aaaabbbb-0000-4000-8000-000000000001';
  const SEAT = 'c0ffee00-0000-4000-8000-0000000000a1';
  /** A CHANGES verdict's wait: 30 minutes, the seat hand-off's (seat-handoff.ts). */
  const LIMIT = 30 * MINUTE;
  const listed = (
    id: string,
    role: string,
    status = 'idle',
  ): ListedSession => ({
    id,
    status,
    labels: { team: PROJECT.team, role },
  });
  const changes = (reviewer = 'G5', id = 9001) => ({
    headReviews: [
      { head: HEAD, reviewer, word: 'CHANGES', at: '2026-12-24T09:00:00Z', id },
    ],
  });
  /** The open issue the pull request names, of a builder area. */
  const issue = () =>
    recordEvent(
      paths,
      () => ({
        by: 'collector:backlog',
        op: 'set',
        subject: 'issue:40',
        state: 'open',
        fields: { task_role: 'platform' },
      }),
      { now: () => new Date(clock) },
    );
  /** A ready pull request of the Platform seat with this verdict on its head. */
  const pull = (fields: Record<string, unknown> = {}) =>
    seed({
      number: 5,
      draft: false,
      state: 'review',
      fields: { ...changes(), refs: ['issue:40'], ...fields },
    });
  const due = (ms: number) => new Date(ms).toISOString().slice(0, 16) + 'Z';
  const deadline = (at: string, cause = 'g5') =>
    `ACTION pr-deadline pr:5 ${cause}:${HEAD} ${at}`;
  const unrouted = (reason: string, cause = 'g5') =>
    `ACTION pr-unrouted pr:5 ${cause}:${HEAD} ${reason}`;

  /** The routing's fakes: Paseo's listing, the recovery and the owner's tell, in the order taken. */
  function routed(
    t: ReturnType<typeof world>,
    live: ListedSession[] = [listed(OWNER, 'platform')],
  ) {
    // The pull request's body, as the fresh read before a hand-off sees it.
    for (const number of [5, 6, 7, 8])
      if (!t.bodies.has(number)) t.bodies.set(number, 'Refs: issue 40');
    // Paseo's listing is the world's, which the pass reads for every step.
    t.sessions = live;
    t.lead = LEAD;
    const r = {
      get listing() {
        return t.sessions;
      },
      set listing(listing: ListedSession[] | null) {
        t.sessions = listing;
      },
      told: true,
      result: true as boolean | null,
      targets: [] as RecoveryTarget[],
      messages: [] as string[],
      log: [] as string[],
    };
    t.route = {
      recover: (target) => {
        r.log.push(`recover${target.takeover ? ' takeover' : ''}`);
        r.targets.push(target);
        return r.result;
      },
      tellOwner: (session, message) => {
        r.log.push(`tell ${session.slice(0, 8)} ${message.split(':')[0]}`);
        r.messages.push(message);
        return r.told;
      },
    };
    return r;
  }

  describe.each(['draft-red', 'dequeue'] as const)(
    '%s on a builder head',
    (cause) => {
      const wait = STATE_LIMIT_MIN['draft-red'].normal * MINUTE;
      function failed(status = 'idle') {
        const t = world();
        issue();
        const draft = cause === 'draft-red';
        seed({
          number: 5,
          draft,
          labels: draft ? [] : ['dequeued'],
          fields: { refs: ['issue:40'] },
        });
        t.delivered = draft ? 'red' : 'green';
        t.green = !draft;
        const r = routed(
          t,
          status === 'gone' ? [] : [listed(OWNER, 'platform', status)],
        );
        t.route!.needsFix = () => true;
        return { t, r };
      }

      test('an idle owner hears to stop before one takeover on the head', () => {
        const { t, r } = failed();
        t.pass();
        clock += wait;
        expect(t.pass()).toContain(deadline(due(clock + wait), cause));
        expect(r.log).toEqual([]);
        clock += wait;
        t.pass();
        clock += wait;
        t.pass();
        expect(r.log).toEqual(['tell a1b2c3d4 STOP', 'recover takeover']);
        expect(r.targets[0]).toMatchObject({
          head: HEAD,
          notice: { kind: cause },
          takeover: { owner: OWNER },
        });
      });

      test('a separate recovery starts its own wait after a failed attempt', () => {
        const { t, r } = failed('gone');
        r.result = false;
        t.pass();
        expect(record(5)!.actions.at(-1)).toMatchObject({
          kind: 'handoff',
          result: 'error',
        });
        clock += 2 * wait;
        recordEvent(paths, () => ({
          by: 'collector:recycle',
          op: 'set',
          subject: 'pr:5',
          fields: {
            pr_recovery: {
              repo: PRODUCT_REPO,
              number: 5,
              head: HEAD,
              owner: OWNER,
              notice: { kind: cause },
            },
          },
        }));
        expect(t.pass().join()).not.toContain('pr-unrouted');
        expect(
          record(5)!
            .actions.filter((one) => one.kind === 'handoff')
            .map((one) => one.result),
        ).toEqual(['error', 'done']);
        clock += wait;
        expect(t.pass()).toContain(unrouted('not-taken', cause));
        expect(r.log).toEqual(['recover']);
      });

      test('an unfinished unowned attempt is settled in place', () => {
        const { t, r } = failed('gone');
        recordEvent(paths, () => ({
          by: 'collector:recycle',
          op: 'set',
          subject: 'pr:5',
          fields: { owner: null },
        }));
        t.pass();
        expect(r.log).toEqual(['recover']);
        const file = readMoverFile(paths).file;
        delete file.prs['5']!.actions.at(-1)!.result;
        writeFileSync(join(paths.root, 'pr-mover.json'), JSON.stringify(file));
        recordEvent(paths, () => ({
          by: 'collector:recycle',
          op: 'set',
          subject: 'pr:5',
          fields: {
            pr_recovery: {
              repo: PRODUCT_REPO,
              number: 5,
              head: HEAD,
              owner: null,
              notice: { kind: cause },
            },
          },
        }));
        clock += ASK_RETRY_MS;
        t.pass();
        expect(
          record(5)!
            .actions.filter((one) => one.kind === 'handoff')
            .map((one) => one.result),
        ).toEqual(['done']);
        expect(r.log).toEqual(['recover']);
      });

      test.each([false, true])(
        'adoption cannot transfer this head twice (crash %s)',
        (crash) => {
          const { t, r } = failed();
          t.pass();
          clock += wait;
          t.pass();
          clock += wait;
          t.pass();
          expect(r.log).toEqual(['tell a1b2c3d4 STOP', 'recover takeover']);
          if (crash) {
            const file = readMoverFile(paths).file;
            delete file.prs['5']!.actions.at(-1)!.result;
            writeFileSync(
              join(paths.root, 'pr-mover.json'),
              JSON.stringify(file),
            );
            recordEvent(paths, () => ({
              by: 'collector:recycle',
              op: 'set',
              subject: 'pr:5',
              fields: {
                pr_recovery: {
                  repo: PRODUCT_REPO,
                  number: 5,
                  head: HEAD,
                  owner: OWNER,
                  notice: { kind: cause },
                  handoff: true,
                  takeover: true,
                },
              },
            }));
            clock += ASK_RETRY_MS;
            t.pass();
            expect(record(5)!.actions.at(-1)).toMatchObject({
              kind: 'handoff',
              result: 'done',
            });
          }
          recordEvent(paths, () => ({
            by: 'collector:recycle',
            op: 'set',
            subject: 'pr:5',
            fields: { pr_recovery: null, owner: SEAT },
          }));
          r.listing = [listed(SEAT, 'platform')];
          t.pass();
          clock += 2 * wait;
          expect(t.pass().join()).not.toContain('pr-deadline');
          clock += wait;
          t.pass();
          expect(r.log).toEqual(['tell a1b2c3d4 STOP', 'recover takeover']);
        },
      );

      test('a retry that fails on the same head needs its own warning', () => {
        const { t, r } = failed();
        t.pass();
        clock += wait;
        expect(t.pass()).toContain(deadline(due(clock + wait), cause));
        clock += wait;
        t.route!.needsFix = () => false;
        expect(t.pass().join()).not.toContain('pr-deadline');
        t.route!.needsFix = () => true;
        clock += CHECKS_RECHECK_MS;
        expect(t.pass()).toContain(deadline(due(clock + wait), cause));
        expect(r.log).toEqual([]);
      });

      test('a gone owner needs no warning', () => {
        const { t, r } = failed('gone');
        t.pass();
        expect(r.log).toEqual(['recover']);
        expect(r.targets[0]?.handoff).toBeUndefined();
        expect(r.targets[0]?.factoryAdmission).toBeUndefined();
        expect(r.targets[0]?.notice.kind).toBe(cause);
      });

      test('a turn prevents a warning and a takeover', () => {
        const { t, r } = failed('running');
        t.pass();
        clock += wait;
        expect(t.pass().join()).not.toContain('pr-deadline');
        r.listing = [listed(OWNER, 'platform')];
        expect(t.pass()).toContain(deadline(due(clock + wait), cause));
        r.listing = [listed(OWNER, 'platform', 'running')];
        clock += wait;
        expect(t.pass().join()).not.toContain('pr-deadline');
        expect(r.log).toEqual([]);
      });

      test('the lead hears when no seat is free', () => {
        const { t, r } = failed();
        r.listing = [
          listed(OWNER, 'platform'),
          ...SEATS.map((seat, i) =>
            listed(
              `0000000${i.toString(16)}-0000-4000-8000-000000000000`,
              seat.role,
            ),
          ),
        ];
        t.pass();
        clock += wait;
        t.pass();
        clock += wait;
        expect(t.pass()).toContain(unrouted('no-seat', cause));
        expect(r.log).toEqual([]);
      });

      test.each(['push', 'hold', 'decision', 'rerun'])(
        '%s interrupts a deadline',
        (change) => {
          const { t, r } = failed();
          t.pass();
          clock += wait;
          expect(t.pass()).toContain(deadline(due(clock + wait), cause));
          if (change === 'push')
            seed({ number: 5, head: sha('b'), fields: { refs: ['issue:40'] } });
          else if (change === 'hold')
            seed({
              number: 5,
              labels: ['hold'],
              fields: { refs: ['issue:40'] },
            });
          else if (change === 'decision')
            recordEvent(paths, () => ({
              by: 'collector:desk-issues',
              op: 'set',
              subject: 'issue:40',
              fields: { desk_handoff: 'lead decision' },
            }));
          else t.route!.needsFix = () => false;
          clock += wait;
          expect(t.pass().join()).not.toContain('pr-deadline');
          expect(r.log).toEqual([]);
        },
      );
    },
  );

  test('a live owner gets a deadline once its time is up, then an idle seat takes the fix from it', () => {
    const t = world();
    issue();
    pull();
    const r = routed(t);
    const start = clock;
    expect(t.pass()).toEqual([]);
    clock += LIMIT - MINUTE;
    expect(t.pass()).toEqual([]);
    clock += MINUTE;
    const line = deadline(due(start + 2 * LIMIT));
    expect(t.pass()).toEqual([line]);
    // The line stays while the deadline runs, so its route keeps its receipt.
    clock += LIMIT - MINUTE;
    expect(t.pass()).toEqual([line]);
    expect(r.log).toEqual([]);
    clock += MINUTE;
    expect(t.pass()).toEqual([line]);
    // Rule 3: the owner hears to stop before the hand-off is recorded.
    expect(r.log).toEqual(['tell a1b2c3d4 STOP', 'recover takeover']);
    expect(r.messages[0]).toBe(
      `STOP: https://github.com/${PRODUCT_REPO}/pull/5 at ${HEAD} goes to another builder seat to fix the G5 CHANGES, since its deadline passed with no push. Do not push to platform/issue-5 from now on: the factory releases your claim on its issue for that seat. End your turn.`,
    );
    expect(r.targets).toEqual([
      {
        repo: PRODUCT_REPO,
        number: 5,
        head: HEAD,
        notice: { kind: 'changes', reviewer: 'G5', comment: 9001 },
        handoff: true,
        takeover: { owner: OWNER },
      },
    ]);
    expect(record(5)!.actions.map((one) => [one.kind, one.result])).toEqual([
      ['deadline', 'done'],
      ['handoff', 'done'],
    ]);
    // Handed off, and nothing is taken twice while a seat starts.
    clock += MINUTE;
    expect(t.pass()).toEqual([]);
    expect(r.log).toHaveLength(2);
    // No seat took it within the wait: the lead hears once.
    clock += LIMIT;
    expect(t.pass()).toEqual([unrouted('not-taken')]);
    clock += MINUTE;
    expect(t.pass()).toEqual([unrouted('not-taken')]);
    expect(
      record(5)!.actions.filter((one) => one.kind === 'lead'),
    ).toHaveLength(1);
    // A push is the owner's answer: the new head starts again.
    seed({
      number: 5,
      draft: false,
      state: 'review',
      head: sha('c'),
      fields: { refs: ['issue:40'] },
    });
    expect(t.pass()).toEqual([]);
    expect(record(5)!.actions).toEqual([]);
  });

  test("a gone owner's fix goes to a seat at once, and the seat that takes it gets its own deadline, then the lead", () => {
    const t = world();
    issue();
    pull();
    const r = routed(t, []);
    expect(t.pass()).toEqual([]);
    expect(r.log).toEqual(['recover']);
    expect(r.targets).toEqual([
      {
        repo: PRODUCT_REPO,
        number: 5,
        head: HEAD,
        notice: { kind: 'changes', reviewer: 'G5', comment: 9001 },
      },
    ]);
    // A seat adopts it: the owner markers move to its session.
    clock += 5 * MINUTE;
    r.listing = [listed(SEAT, 'platform-b')];
    pull({ owner: SEAT, owner_role: 'platform-b' });
    const line = deadline(due(clock + LIMIT));
    expect(t.pass()).toEqual([line]);
    clock += LIMIT;
    expect(t.pass()).toEqual([line, unrouted('missed')]);
    // One take-over a head: the seat is not handed on again.
    expect(r.log).toEqual(['recover']);
  });

  test('a live owner the check-in found silent is past its deadline already, unless it is in a turn now: its fix goes to a seat at once', () => {
    const t = world();
    issue();
    pull();
    // In a turn (the verdict woke it): at work, whatever the check-in's
    // mark says until its next tick, so the normal wait and deadline.
    const r = routed(t, [listed(OWNER, 'platform', 'running')]);
    // Marked after the fix started (the pass that first sees it).
    const marked = new Date(clock + MINUTE / 2).toISOString();
    t.route = { ...t.route!, silent: () => new Map([[OWNER, marked]]) };
    expect(t.pass()).toEqual([]);
    expect(r.log).toEqual([]);
    expect(record(5)!.actions).toEqual([]);
    // Idle again with the mark: taken over at once, for that reason.
    r.listing = [listed(OWNER, 'platform')];
    clock += MINUTE;
    expect(t.pass()).toEqual([]);
    expect(r.log).toEqual(['tell a1b2c3d4 STOP', 'recover takeover']);
    expect(r.messages[0]).toContain(
      'goes to another builder seat to fix the G5 CHANGES, since it stayed silent after its check-in. Do not push',
    );
    expect(record(5)!.actions.map((one) => one.kind)).toEqual(['handoff']);
  });

  test("a check-in's silent mark made before the fix started does not count: the owner idle again gets the normal wait and deadline", () => {
    const t = world();
    issue();
    pull();
    // The verdict woke it after the mark; its turn ended with no push.
    const r = routed(t);
    const start = clock;
    const marked = new Date(start - MINUTE).toISOString();
    t.route = { ...t.route!, silent: () => new Map([[OWNER, marked]]) };
    expect(t.pass()).toEqual([]);
    expect(r.log).toEqual([]);
    clock += LIMIT;
    expect(t.pass()).toEqual([deadline(due(start + 2 * LIMIT))]);
    expect(r.log).toEqual([]);
  });

  test('a fresh read before the hand-off leaves a moved head to a later pass, tells the lead of another base once, and lets a fixed Self-check be asked', () => {
    const t = world();
    issue();
    pull();
    const r = routed(t);
    t.pass();
    clock += LIMIT;
    t.pass();
    clock += LIMIT;
    // The owner pushed just now; the collector has not seen it yet.
    t.heads.set(5, sha('c'));
    t.pass();
    expect(r.log).toEqual([]);
    expect(record(5)!.actions.map((one) => one.kind)).toEqual(['deadline']);
    expect(t.out).toContain(
      `pr-mover: ${PRODUCT_REPO}#5 at ${HEAD} changed since it was read; its g5 fix is not handed off this pass`,
    );
    // Back as the collector saw it: the next pass hands it off.
    t.heads.delete(5);
    clock += MINUTE;
    t.pass();
    expect(r.log).toEqual(['tell a1b2c3d4 STOP', 'recover takeover']);

    // A base the recovery would refuse does not change on a later pass:
    // the lead hears once, and nobody is told to stop.
    const based = world();
    seed({
      number: 7,
      draft: false,
      state: 'review',
      fields: { ...changes(), refs: ['issue:40'] },
    });
    const b = routed(based);
    based.bases.set(7, 'release/1');
    based.pass();
    clock += LIMIT;
    based.pass();
    clock += LIMIT;
    const lead = `ACTION pr-unrouted pr:7 g5:${HEAD} refused`;
    expect(based.pass().filter((one) => one.includes('pr:7'))).toContain(lead);
    const reads = based.reads.length;
    clock += MINUTE;
    expect(based.pass().filter((one) => one.includes('pr:7'))).toEqual([lead]);
    expect(based.reads).toHaveLength(reads);
    expect(b.log).toEqual([]);

    // A stale Self-check its owner fixed since the last body read: no
    // hand-off, and step 1's own recheck still comes due and asks.
    const fixed = world();
    fixed.bodies.set(
      6,
      complete(['g5']).replace(`Head: ${HEAD}`, `Head: ${sha('b')}`),
    );
    seed({ number: 6, fields: { refs: ['issue:40'] } });
    const f = routed(fixed);
    settle(fixed);
    fixed.pass();
    clock += STALE_WAIT_MS;
    fixed.pass();
    clock += LIMIT - 5 * MINUTE;
    fixed.pass();
    fixed.bodies.set(6, complete(['g5']));
    for (let i = 0; i < 10; i += 1) {
      clock += 2 * MINUTE;
      fixed.pass();
    }
    expect(f.log).toEqual([]);
    expect(fixed.out).toContain(
      `pr-mover: ${PRODUCT_REPO}#6 at ${HEAD} changed since it was read; its self-check fix is not handed off this pass`,
    );
    expect(fixed.asks).toEqual(['6 a']);
    expect(record(6)!.state).toBe('in-review');
  });

  test('a routing action or line the file cannot vouch for is dropped, and no decision uses it', () => {
    const t = world();
    issue();
    pull();
    const r = routed(t);
    t.pass();
    const file = readMoverFile(paths).file;
    const past = new Date(clock - 10 * MINUTE).toISOString();
    file.prs['5']!.actions = [
      // A deadline with no owner, or with no end, would let a hand-off start.
      { kind: 'deadline', at: past, cause: 'g5', due: past },
      { kind: 'deadline', at: past, cause: 'g5', owner: OWNER },
      // A lead line with no reason would silence the routing.
      { kind: 'lead', at: past, cause: 'g5' },
      { kind: 'handoff', at: past, result: 'done' },
      {
        kind: 'deadline',
        at: past,
        cause: 'g5',
        owner: OWNER,
        due: '2026-12-24T09:00Z',
        result: 'done',
        lines: [
          `ACTION pr-deadline pr:6 g5:${HEAD} 2026-12-24T09:00Z`,
          `ACTION pr-deadline pr:5 g5:${sha('c')} 2026-12-24T09:00Z`,
        ],
      },
    ] as never;
    writeFileSync(join(paths.root, 'pr-mover.json'), JSON.stringify(file));
    const read = readMoverFile(paths);
    expect(read.file.prs['5']!.actions).toEqual([
      {
        kind: 'deadline',
        at: past,
        cause: 'g5',
        owner: OWNER,
        due: '2026-12-24T09:00Z',
        result: 'done',
        lines: [],
      },
    ]);
    // Only the vouched deadline counts: it has passed, so the next pass
    // hands the fix on, sending none of the dropped lines.
    expect(t.pass().filter((one) => one.includes('pr:6'))).toEqual([]);
    expect(r.log).toEqual(['tell a1b2c3d4 STOP', 'recover takeover']);
  });

  test("a gone owner's fix the verdict already recorded is not recorded again", () => {
    const t = world();
    issue();
    pull({
      pr_recovery: {
        repo: PRODUCT_REPO,
        number: 5,
        head: HEAD,
        owner: OWNER,
        notice: { kind: 'changes', reviewer: 'G5', comment: 9001 },
      },
    });
    const r = routed(t, []);
    t.pass();
    expect(r.log).toEqual([]);
    expect(record(5)!.actions.map((one) => [one.kind, one.result])).toEqual([
      ['handoff', 'done'],
    ]);
  });

  test('with no idle seat, the lead hears once the deadline passes', () => {
    const t = world();
    issue();
    pull();
    const busy = SEATS.map((seat, i) =>
      listed(`0000000${i.toString(16)}-0000-4000-8000-000000000000`, seat.role),
    );
    const r = routed(t, [listed(OWNER, 'platform'), ...busy]);
    t.pass();
    clock += LIMIT;
    t.pass();
    clock += LIMIT;
    expect(t.pass()).toEqual([deadline(due(clock)), unrouted('no-seat')]);
    expect(r.log).toEqual([]);
    // That answer is final for the head: a seat that frees later does not
    // take the fix, since the lead decides it now.
    r.listing = [listed(OWNER, 'platform')];
    clock += MINUTE;
    expect(t.pass()).toEqual([unrouted('no-seat')]);
    expect(r.log).toEqual([]);
    expect(record(5)!.actions.map((one) => [one.kind, one.reason])).toEqual([
      ['deadline', undefined],
      ['lead', 'no-seat'],
    ]);
  });

  test('a free seat the task runner cannot start yet tells the lead once, and takes the fix once the cap frees', () => {
    const t = world();
    issue();
    pull();
    const r = routed(t);
    // The builder cap is full with the owner's own session.
    t.route!.startLimits = startLimits({}, { maxBuilderSessions: 1 });
    t.pass();
    clock += LIMIT;
    const line = deadline(due(clock + LIMIT));
    expect(t.pass()).toEqual([line]);
    clock += LIMIT;
    expect(t.pass()).toEqual([line, unrouted('no-room')]);
    expect(t.out).toContainEqual(
      expect.stringMatching(
        /^pr-mover: no idle builder seat can be started for the g5 fix .*: 1 builder sessions run, the builder limit is 1 \(maxBuilderSessions\)$/,
      ),
    );
    // Still full: tried again on every pass, with no second lead line.
    for (let i = 0; i < 3; i += 1) {
      clock += 10 * MINUTE;
      expect(t.pass()).toEqual([unrouted('no-room'), line]);
    }
    expect(r.log).toEqual([]);
    // A seat freed, then taken by another session: still the lead's one line.
    clock += MINUTE;
    t.route!.startLimits = startLimits({}, { maxBuilderSessions: 9 });
    const busy = SEATS.map((seat, i) =>
      listed(`0000000${i.toString(16)}-0000-4000-8000-000000000000`, seat.role),
    );
    r.listing = [listed(OWNER, 'platform'), ...busy];
    expect(t.pass()).toEqual([unrouted('no-room'), line]);
    expect(r.log).toEqual([]);
    // Room for a seat: the owner hears to stop, then the hand-off.
    r.listing = [listed(OWNER, 'platform')];
    clock += MINUTE;
    t.pass();
    expect(r.log).toEqual(['tell a1b2c3d4 STOP', 'recover takeover']);
    expect(record(5)!.actions.map((one) => [one.kind, one.reason])).toEqual([
      ['deadline', undefined],
      ['lead', 'no-room'],
      ['handoff', undefined],
    ]);
    // A hand-off no seat takes in time still goes to the lead, once.
    clock += LIMIT;
    expect(t.pass()).toContain(unrouted('not-taken'));
    clock += MINUTE;
    t.pass();
    expect(r.log).toHaveLength(2);
    expect(
      record(5)!
        .actions.filter((one) => one.kind === 'lead')
        .map((one) => one.reason),
    ).toEqual(['no-room', 'not-taken']);
  });

  test('a hand-off refused after a no-room wait goes to the lead with its own reason, and ends the routing', () => {
    const t = world();
    issue();
    pull();
    const r = routed(t);
    t.route!.startLimits = startLimits({}, { maxBuilderSessions: 1 });
    t.pass();
    clock += LIMIT;
    t.pass();
    clock += LIMIT;
    expect(t.pass()).toContain(unrouted('no-room'));
    t.route!.startLimits = startLimits({}, { maxBuilderSessions: 9 });
    r.result = null;
    clock += MINUTE;
    expect(t.pass()).toContain(unrouted('refused'));
    expect(r.log).toEqual([
      'tell a1b2c3d4 STOP',
      'recover takeover',
      'tell a1b2c3d4 CONTINUE',
    ]);
    clock += 10 * MINUTE;
    t.pass();
    expect(r.log).toHaveLength(3);
  });

  test("a stale head's owner is told once, has 10 minutes, then a deadline, then a seat takes the fix", () => {
    const t = world();
    issue();
    const stated = sha('b');
    t.bodies.set(
      5,
      complete(['g5']).replace(`Head: ${HEAD}`, `Head: ${stated}`),
    );
    seed({ number: 5, fields: { refs: ['issue:40'] } });
    const r = routed(t);
    settle(t);
    const told = `ACTION review-self-check pr:5 g5:${HEAD} head-line`;
    expect(t.pass()).toEqual([told]);
    expect(record(5)!.actions.at(-1)).toMatchObject({ kind: 'tell', stated });
    clock += STALE_WAIT_MS - MINUTE;
    expect(t.pass()).toEqual([told]);
    clock += MINUTE;
    const line = deadline(due(clock + LIMIT), 'self-check');
    expect(t.pass()).toEqual([told, line]);
    clock += LIMIT;
    t.pass();
    expect(r.log).toEqual(['tell a1b2c3d4 STOP', 'recover takeover']);
    expect(r.messages[0]).toContain('to complete its Self-check');
    expect(r.targets[0]).toMatchObject({
      notice: { kind: 'self-check', stated },
      handoff: true,
      takeover: { owner: OWNER },
    });
    // A Self-check that lacks more than its head line is its owner's alone.
    const other = world();
    other.bodies.set(
      6,
      complete(['g5'])
        .replace(`Head: ${HEAD}`, `Head: ${stated}`)
        .replace('- g5-caps: checked', '- g5-caps: <what you checked>'),
    );
    seed({ number: 6, fields: { refs: ['issue:40'] } });
    routed(other);
    settle(other);
    other.pass();
    clock += STALE_WAIT_MS + LIMIT;
    other.pass();
    clock += LIMIT;
    // Build step 3 routes it nowhere; once the owner lets it outlive twice
    // its limit, the pass has no action left and the lead is told once.
    expect(
      other
        .pass()
        .filter(
          (one) => one.includes('pr:6') && !one.includes('self-check pr'),
        ),
    ).toEqual([
      `ACTION pr-stalled pr:6 review-blocked:${HEAD} ${(STALE_WAIT_MS + 2 * LIMIT) / MINUTE} tell:done`,
    ]);
    expect(record(6)!.actions.map((one) => one.kind)).toEqual([
      'tell',
      'stalled',
    ]);
  });

  test("a stale head on a branch step 3 does not route is the stalled report's, and one it routes never is", () => {
    const stated = sha('b');
    const run = (number: number, branch?: string) => {
      const t = world();
      issue();
      t.bodies.set(
        number,
        complete(['g5']).replace(`Head: ${HEAD}`, `Head: ${stated}`),
      );
      seed({
        number,
        fields: { refs: ['issue:40'], ...(branch ? { branch } : {}) },
      });
      // No seat is free, so step 3's route ends with the lead.
      routed(t, [
        listed(OWNER, 'platform'),
        ...SEATS.map((seat, i) =>
          listed(
            `0000000${i.toString(16)}-0000-4000-8000-000000000000`,
            seat.role,
          ),
        ),
      ]);
      settle(t);
      const seen: string[] = [];
      for (let i = 0; i < 8; i += 1) {
        seen.push(...t.pass());
        clock += 15 * MINUTE;
      }
      return seen.filter(
        (one) =>
          one.includes(` pr:${number} `) &&
          !one.startsWith('ACTION review-self-check'),
      );
    };
    const told = run(7, 'release-notes');
    expect([...new Set(told)]).toEqual([
      expect.stringMatching(
        new RegExp(
          `^ACTION pr-stalled pr:7 review-blocked:${HEAD} \\d+ tell:done$`,
        ),
      ),
    ]);
    const lines = run(5);
    expect(lines.some((one) => one.includes('pr-stalled'))).toBe(false);
    expect(lines).toContain(unrouted('no-seat', 'self-check'));
  });

  test('a round past the limit goes to the lead, never to a seat, and a review in progress waits', () => {
    const t = world();
    issue();
    pull();
    const r = routed(t);
    for (const head of [sha('d'), HEAD])
      t.rows.push({
        repo: PRODUCT_REPO,
        number: 5,
        reviewer: 'g5',
        head,
        proofPlan: false,
        status: 'finished',
        verdict: { word: 'CHANGES', id: 1 },
      } as (typeof t.rows)[number]);
    t.pass();
    clock += LIMIT;
    expect(t.pass()).toEqual([unrouted('round-limit')]);
    expect(r.log).toEqual([]);

    const waiting = world();
    seed({
      number: 6,
      draft: false,
      state: 'review',
      fields: { ...changes(), refs: ['issue:40'] },
    });
    const w = routed(waiting);
    waiting.rows.push({
      repo: PRODUCT_REPO,
      number: 6,
      reviewer: 'g6',
      head: HEAD,
      proofPlan: false,
      status: 'active',
    });
    waiting.pass();
    clock += 3 * LIMIT;
    waiting.pass();
    clock += 3 * LIMIT;
    expect(waiting.pass().filter((one) => one.includes('pr:6'))).toEqual([]);
    expect(w.log).toEqual([]);
    expect(record(6)!.actions).toEqual([]);
  });

  test('a refused hand-off gives the fix back to its owner and tells the lead; a failed tell records nothing and is tried again', () => {
    const t = world();
    issue();
    pull();
    const r = routed(t);
    r.result = null;
    t.pass();
    clock += LIMIT;
    const line = deadline(due(clock + LIMIT));
    expect(t.pass()).toEqual([line]);
    clock += LIMIT;
    expect(t.pass()).toEqual([line, unrouted('refused')]);
    expect(r.log).toEqual([
      'tell a1b2c3d4 STOP',
      'recover takeover',
      'tell a1b2c3d4 CONTINUE',
    ]);

    const quiet = world();
    seed({
      number: 6,
      draft: false,
      state: 'review',
      fields: { ...changes(), refs: ['issue:40'] },
    });
    const q = routed(quiet);
    q.told = false;
    quiet.pass();
    clock += LIMIT;
    quiet.pass();
    clock += LIMIT;
    quiet.pass();
    quiet.pass();
    expect(q.log).toEqual(['tell a1b2c3d4 STOP']);
    clock += ASK_RETRY_MS;
    q.told = true;
    quiet.pass();
    expect(q.log).toEqual([
      'tell a1b2c3d4 STOP',
      'tell a1b2c3d4 STOP',
      'recover takeover',
    ]);

    // Tries that keep failing end with the lead, a few tries on a head.
    const stuck = world();
    seed({
      number: 8,
      draft: false,
      state: 'review',
      fields: { ...changes(), refs: ['issue:40'] },
    });
    const k = routed(stuck);
    k.told = false;
    stuck.pass();
    clock += LIMIT;
    stuck.pass();
    clock += LIMIT;
    for (let i = 0; i < ASK_ATTEMPTS; i += 1) {
      stuck.pass();
      clock += ASK_RETRY_MS;
    }
    expect(k.log).toHaveLength(ASK_ATTEMPTS);
    expect(
      stuck.pass().filter((one) => one.startsWith('ACTION pr-unrouted pr:8 ')),
    ).toEqual([`ACTION pr-unrouted pr:8 g5:${HEAD} refused`]);
    expect(k.log).toHaveLength(ASK_ATTEMPTS);
  });

  test('a take-over a stopped pass recorded is confirmed from the recovery, and the owner is not told again', () => {
    const t = world();
    issue();
    pull();
    const r = routed(t);
    t.pass();
    clock += LIMIT;
    t.pass();
    clock += LIMIT;
    // The pass stopped after the recovery was recorded, before its result.
    t.route = {
      ...t.route!,
      recover: () => {
        throw new Error('the pass stopped');
      },
    };
    t.pass();
    const file = readMoverFile(paths).file;
    delete file.prs['5']!.actions.at(-1)!.result;
    writeFileSync(join(paths.root, 'pr-mover.json'), JSON.stringify(file));
    pull({
      pr_recovery: {
        repo: PRODUCT_REPO,
        number: 5,
        head: HEAD,
        owner: OWNER,
        notice: { kind: 'changes', reviewer: 'G5', comment: 9001 },
        handoff: true,
        takeover: true,
      },
    });
    clock += ASK_RETRY_MS;
    const told = r.log.length;
    t.pass();
    expect(r.log).toHaveLength(told);
    expect(record(5)!.actions.at(-1)).toMatchObject({
      kind: 'handoff',
      result: 'done',
    });
  });

  test('a branch name that is not plain is never put in a message, so its fix is not routed', () => {
    const t = world();
    issue();
    pull({ branch: "platform/it's-done" });
    const r = routed(t);
    t.pass();
    clock += 3 * LIMIT;
    t.pass();
    clock += LIMIT;
    expect(t.pass()).toEqual([]);
    expect(r.log).toEqual([]);
  });

  test("the lead's own pull request and one off a builder branch are the seat hand-off's, and an unread listing waits", () => {
    const t = world();
    issue();
    seed(
      {
        number: 5,
        draft: false,
        state: 'review',
        fields: {
          ...changes(),
          refs: ['issue:40'],
          owner: LEAD,
          owner_role: 'lead',
        },
      },
      {
        number: 6,
        draft: false,
        state: 'review',
        fields: { ...changes(), refs: ['issue:40'], branch: 'fix/thing' },
      },
      {
        number: 7,
        draft: false,
        state: 'review',
        fields: { ...changes(), refs: ['issue:40'] },
      },
    );
    const r = routed(t, []);
    r.listing = null;
    t.pass();
    clock += 3 * LIMIT;
    expect(t.pass()).toEqual([]);
    expect(r.log).toEqual([]);
    r.listing = [];
    t.pass();
    expect(r.targets.map(({ number }) => number)).toEqual([7]);
  });
});

/** The collected facts of a head G5 approved, which needs G5 alone. */
const approved = (head = HEAD) => ({
  g5Head: head,
  g5Verdict: 'APPROVE',
  reviewGates: ['g5'],
  reviewGuarded: false,
  headReviews: [
    {
      head,
      reviewer: 'G5',
      word: 'APPROVE',
      at: '2026-12-24T09:00:00Z',
      id: 1,
    },
  ],
});
const PRIORITY_LABELS: [string, () => string][] = [
  ['train-priority', () => PRODUCT.labels.trainPriority],
  ['release-critical', () => PRODUCT.labels.releaseCritical],
];

describe('approved-dirty: an approved head that conflicts with the base', () => {
  const conflicting = (labels: string[] = [], fields = {}) =>
    seed({
      number: 5,
      draft: false,
      labels,
      fields: { ...approved(), queueBlockers: ['conflict'], ...fields },
    });
  const told = (minutes: number, files = 'src/app.ts,docs/guide.md') =>
    `ACTION merge-base pr:5 ${HEAD}:${files} ${minutes}`;

  test.each([
    ['a normal', [] as string[], STATE_LIMIT_MIN['approved-dirty'].normal],
    ...PRIORITY_LABELS.map(
      ([name, label]) =>
        [
          `a ${name}`,
          [label()],
          STATE_LIMIT_MIN['approved-dirty'].priority,
        ] as [string, string[], number],
    ),
  ])(
    '%s pull request tells its live owner to merge the base, with the conflicting paths, once its limit passed',
    (_case, labels, limit) => {
      const t = world();
      t.bodies.set(5, complete(['g5']));
      conflicting(labels);
      expect(t.pass()).toEqual([]);
      expect(record(5)).toMatchObject({
        state: 'approved-dirty',
        owner: OWNER,
      });
      clock += (limit - 1) * MINUTE;
      expect(t.pass()).toEqual([]);
      expect(t.reads).toEqual([]);
      clock += MINUTE;
      expect(t.pass()).toEqual([told(limit)]);
      expect(t.reads).toEqual(['read 5', 'conflicts 5 a']);
      expect(record(5)!.actions).toMatchObject([
        { kind: 'merge-base', result: 'done', lines: [told(limit)] },
      ]);
      // The routes send it once; the pass gives it to them while it lasts,
      // and merges no more. Twice the limit on, with the owner's limit since
      // the line gone by, the pass has nothing left: the lead hears.
      clock += (limit - 1) * MINUTE;
      expect(t.pass()).toEqual([told(limit)]);
      clock += MINUTE;
      const stalled = `ACTION pr-stalled pr:5 approved-dirty:${HEAD} ${2 * limit} merge-base:done`;
      expect(t.pass()).toEqual([told(limit), stalled]);
      clock += 30 * MINUTE;
      expect(t.pass()).toEqual([told(limit), stalled]);
      expect(t.reads).toHaveLength(2);
      expect(t.writes).toEqual([]);
      expect(t.asks).toEqual([]);
    },
  );

  test('a conflict dequeue is approved-dirty, whatever train the facts still name', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    conflicting(['dequeued'], { train: 'q12' });
    t.pass();
    expect(record(5)!.state).toBe('approved-dirty');
    clock += 15 * MINUTE;
    expect(t.pass()).toEqual([told(15)]);
    // Back in the queue, it is the queue's.
    conflicting(['dequeued', 'queued'], { train: 'q12' });
    expect(t.pass()).toEqual([]);
    expect(record(5)!.state).toBe('queued');
  });

  test.each([
    ['gone', () => [{ id: OWNER, status: 'closed' }]],
    ['no longer listed', () => []],
    ['the lead', () => [{ id: OWNER, status: 'running' }], true],
    ['unreadable', () => null],
  ] as [string, () => { id: string; status: string }[] | null, boolean?][])(
    'an owner %s gets no line: a seat takes it through the hand-off passes',
    (_case, sessions, lead) => {
      const t = world();
      t.bodies.set(5, complete(['g5']));
      t.sessions = sessions();
      if (lead) t.lead = OWNER;
      conflicting();
      t.pass();
      clock += 60 * MINUTE;
      expect(t.pass()).toEqual([]);
      expect(t.reads).toEqual([]);
      expect(record(5)!.actions).toEqual([]);
    },
  );

  test('a head that merges cleanly now waits for the facts, and is merged again only after a while', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.conflict = { state: 'clean', paths: [] };
    conflicting();
    t.pass();
    clock += 15 * MINUTE;
    expect(t.pass()).toEqual([]);
    expect(record(5)!.actions).toEqual([]);
    t.pass();
    expect(t.reads).toEqual(['read 5', 'conflicts 5 a']);
    clock += CHECKS_RECHECK_MS;
    t.conflict = { state: 'conflicts', paths: ['src/app.ts'] };
    expect(t.pass()).toEqual([told(20, 'src/app.ts')]);
  });

  test('a head the scratch merge keeps finding clean is merged at most a few times', () => {
    // GitHub and git merge-tree can disagree for good (G6 round 1, finding 3).
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.conflict = { state: 'clean', paths: [] };
    conflicting();
    t.pass();
    clock += 15 * MINUTE;
    for (let i = 0; i < ASK_ATTEMPTS + 2; i++) {
      expect(t.pass()).toEqual([]);
      clock += CHECKS_RECHECK_MS;
    }
    expect(t.reads.filter((one) => one.startsWith('conflicts'))).toHaveLength(
      ASK_ATTEMPTS,
    );
    // The facts still say it conflicts, and the pass merges no more: once
    // the last merge's limit has gone by, the lead hears.
    const stalled = `ACTION pr-stalled pr:5 approved-dirty:${HEAD} 40 merge-check:clean(3)`;
    expect(t.pass()).toEqual([stalled]);
    expect(record(5)).toMatchObject({
      mergedClean: ASK_ATTEMPTS,
      actions: [{ kind: 'stalled', state: 'approved-dirty', lines: [stalled] }],
    });
  });

  test('paths it cannot list are said as such', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.conflict = { state: 'unavailable', paths: [] };
    conflicting();
    t.pass();
    clock += 15 * MINUTE;
    expect(t.pass()).toEqual([told(15, '')]);
  });

  test('a path the line cannot carry is left out, and each is named once', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.conflict = {
      state: 'conflicts',
      paths: ['a b.ts', 'src/app.ts', 'src/app.ts', 'x,y.ts'],
    };
    conflicting();
    t.pass();
    clock += 15 * MINUTE;
    expect(t.pass()).toEqual([told(15, 'src/app.ts')]);
  });

  test('a new head starts the clock again', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    conflicting();
    t.pass();
    clock += 10 * MINUTE;
    seed({
      number: 5,
      draft: false,
      head: sha('b'),
      fields: { ...approved(sha('b')), queueBlockers: ['conflict'] },
    });
    t.heads.set(5, sha('b'));
    t.pass();
    clock += 10 * MINUTE;
    expect(t.pass()).toEqual([]);
    clock += 5 * MINUTE;
    expect(t.pass()).toEqual([
      `ACTION merge-base pr:5 ${sha('b')}:src/app.ts,docs/guide.md 15`,
    ]);
  });

  test('a pull request on a release branch is left to its owner', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.bases.set(5, 'release/1.2');
    conflicting();
    t.pass();
    clock += 15 * MINUTE;
    expect(t.pass()).toEqual([]);
    t.pass();
    expect(record(5)).toMatchObject({ skip: 'base', actions: [] });
    expect(t.reads).toEqual(['read 5']);
  });
});

describe('approved-waiting: an approved draft with green checks', () => {
  const GONE = [{ id: OWNER, status: 'closed' }];
  const waiting = (labels: string[] = [], fields = {}) =>
    seed({ number: 5, labels, fields: { ...approved(), ...fields } });

  test.each([
    ['a normal', [] as string[], STATE_LIMIT_MIN['approved-waiting'].normal],
    ...PRIORITY_LABELS.map(
      ([name, label]) =>
        [
          `a ${name}`,
          [label()],
          STATE_LIMIT_MIN['approved-waiting'].priority,
        ] as [string, string[], number],
    ),
  ])(
    '%s draft whose owner is gone is marked ready once its limit passed, once',
    (_case, labels, limit) => {
      const t = world();
      t.bodies.set(5, complete(['g5']));
      t.delivered = 'green';
      t.sessions = GONE;
      waiting(labels);
      t.pass();
      expect(record(5)).toMatchObject({ state: 'approved-waiting' });
      clock += (limit - 1) * MINUTE;
      t.pass();
      expect(t.writes).toEqual([]);
      clock += MINUTE;
      t.pass();
      expect(t.writes).toEqual(['ready 5 a']);
      expect(record(5)!.actions).toMatchObject([
        { kind: 'ready', result: 'done' },
      ]);
      expect(t.out).toContain(
        `pr-mover: marked ${PRODUCT_REPO}#5 ready at ${HEAD}: approved and green, its owner gone or the lead`,
      );
      clock += 30 * MINUTE;
      t.pass();
      expect(t.writes).toEqual(['ready 5 a']);
    },
  );

  test("the lead's own draft is marked ready, a live builder's is not", () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.delivered = 'green';
    t.lead = OWNER;
    waiting();
    t.pass();
    clock += 15 * MINUTE;
    t.pass();
    expect(t.writes).toEqual(['ready 5 a']);
    const u = world();
    u.bodies.set(5, complete(['g5']));
    u.delivered = 'green';
    seed({ number: 5, head: sha('b'), fields: approved(sha('b')) });
    u.pass();
    clock += 120 * MINUTE;
    u.pass();
    expect(u.writes).toEqual([]);
    expect(u.reads).toEqual([]);
  });

  test.each([
    ['its owner listing is unreadable', { sessions: null }],
    ['it has no owner marker', { fields: { owner: null } }],
    [
      'its approval lists fold-in items',
      {
        fields: {
          headReviews: [
            {
              head: HEAD,
              reviewer: 'G5',
              word: 'APPROVE',
              at: '2026-12-24T09:00:00Z',
              id: 1,
              foldIns: 2,
            },
          ],
        },
      },
    ],
    ['it is ready already', { fields: { draft: false } }],
    ['it is on hold', { labels: ['hold'] }],
  ] as [
    string,
    {
      sessions?: null;
      fields?: Record<string, unknown>;
      labels?: string[];
    },
  ][])('a draft is not marked ready when %s', (_case, setup) => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.delivered = 'green';
    t.sessions = setup.sessions === null ? null : GONE;
    waiting(setup.labels, setup.fields);
    t.pass();
    clock += 60 * MINUTE;
    t.pass();
    expect(t.writes).toEqual([]);
  });

  test("a gone owner's green draft whose head needs no gate is not marked ready", () => {
    // G6 round 1, finding 1: a builder gone partway through a docs change
    // left a green draft; nothing approved it, so the factory does not
    // finish it. The pass reads the gates the head needs: none.
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.delivered = 'green';
    t.sessions = GONE;
    t.gates = [];
    seed({ number: 5 });
    settle(t);
    t.pass();
    expect(record(5)).toMatchObject({ state: 'approved-waiting', gates: [] });
    clock += 60 * MINUTE;
    t.pass();
    expect(t.writes).toEqual([]);
  });

  test("a gone owner's green draft whose approval is carried from an earlier head is not marked ready", () => {
    // G6 round 1, finding 1: auto-queue holds the same for promoting a draft.
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.delivered = 'green';
    t.sessions = GONE;
    waiting([], {
      g5Head: sha('b'),
      g5Verdict: 'APPROVE',
      reviewCarry: { head: HEAD, g5: sha('b') },
      headReviews: [
        {
          head: sha('b'),
          reviewer: 'G5',
          word: 'APPROVE',
          at: '2026-12-24T09:00:00Z',
          id: 1,
        },
      ],
    });
    t.pass();
    expect(record(5)!.state).toBe('approved-waiting');
    clock += 60 * MINUTE;
    t.pass();
    expect(t.writes).toEqual([]);
    expect(t.reads).toEqual([]);
  });

  test('approvedOnHead needs each needed gate to approve this very head, and at least one gate', () => {
    seed({ number: 5, fields: approved() });
    const subject = current(paths).subjects['pr:5']!;
    expect(approvedOnHead(subject, ['g5'])).toBe(true);
    expect(approvedOnHead(subject, undefined)).toBe(true);
    expect(approvedOnHead(subject, ['g5', 'g6'])).toBe(false);
    expect(approvedOnHead(subject, [])).toBe(false);
    // A later CHANGES of the same gate on the head replaces the approval.
    seed({
      number: 5,
      fields: {
        ...approved(),
        headReviews: [
          ...approved().headReviews,
          {
            head: HEAD,
            reviewer: 'G5',
            word: 'CHANGES',
            at: '2026-12-24T09:30:00Z',
            id: 2,
          },
        ],
      },
    });
    expect(approvedOnHead(current(paths).subjects['pr:5']!, ['g5'])).toBe(
      false,
    );
    // Facts with no verdict list: G5's own fields, on this head, not carried.
    seed({
      number: 5,
      fields: { g5Head: HEAD, g5Verdict: 'APPROVE', headReviews: null },
    });
    expect(approvedOnHead(current(paths).subjects['pr:5']!, ['g5'])).toBe(true);
    expect(approvedOnHead(current(paths).subjects['pr:5']!, ['g6'])).toBe(
      false,
    );
  });

  test('a draft held by a decision on its issue is not marked ready', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.delivered = 'green';
    t.sessions = GONE;
    waiting([], { closes: [4] });
    // The desk records a lead handoff on the issue the draft closes.
    recordEvent(paths, () => ({
      by: 'collector:desk-issues',
      op: 'set',
      subject: 'issue:4',
      fields: { desk_handoff: 'needs the lead to land it' },
    }));
    expect(current(paths).subjects['issue:4']?.fields.desk_handoff).toBe(
      'needs the lead to land it',
    );
    t.pass();
    clock += 60 * MINUTE;
    t.pass();
    expect(t.writes).toEqual([]);
  });

  test('a mark a stopped pass cut off is lost and made again, and one on a draft now ready was made', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.delivered = 'green';
    t.sessions = GONE;
    waiting();
    t.pass();
    clock += 15 * MINUTE;
    t.pass();
    expect(t.writes).toEqual(['ready 5 a']);
    const cut = () => {
      const file = readMoverFile(paths).file;
      delete file.prs['5']!.actions.at(-1)!.result;
      writeFileSync(join(paths.root, 'pr-mover.json'), JSON.stringify(file));
    };
    cut();
    clock += ASK_RETRY_MS;
    t.pass();
    expect(t.writes).toEqual(['ready 5 a', 'ready 5 a']);
    expect(record(5)!.actions).toMatchObject([
      { kind: 'ready', result: 'lost' },
      { kind: 'ready', result: 'done' },
    ]);
    expect(t.out).toContain(
      `pr-mover: the ready mark of ${PRODUCT_REPO}#5 at ${HEAD} was cut off; it is lost`,
    );
    // Cut off again, but GitHub has it ready now: it was marked.
    cut();
    seed({ number: 5, draft: false, fields: approved() });
    t.pass();
    expect(t.writes).toHaveLength(2);
    expect(record(5)!.actions.at(-1)).toMatchObject({
      kind: 'ready',
      result: 'done',
    });
  });

  test('a failed mark is tried again later, a few times', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.delivered = 'green';
    t.sessions = GONE;
    t.marks = false;
    waiting();
    t.pass();
    clock += 15 * MINUTE;
    t.pass();
    t.pass();
    expect(t.writes).toEqual(['ready 5 a']);
    expect(record(5)!.actions).toMatchObject([
      { kind: 'ready', result: 'error' },
    ]);
    const lines: string[] = [];
    for (let i = 0; i < ASK_ATTEMPTS + 2; i++) {
      clock += ASK_RETRY_MS;
      lines.push(...t.pass());
    }
    expect(t.writes).toHaveLength(ASK_ATTEMPTS);
    // Its tries spent, the pass has nothing left: the lead hears once the
    // last one's limit has gone by (the marks at 15, 25 and 35 minutes).
    const stalled = `ACTION pr-stalled pr:5 approved-waiting:${HEAD} 55 ready:error(3)`;
    expect(lines).toEqual([stalled, stalled]);
  });

  test('with no check record, its checks are read, only for a draft the factory would mark ready', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    waiting();
    // A live owner: nothing is read.
    t.pass();
    clock += SETTLE_MS;
    t.pass();
    expect(t.reads).toEqual([]);
    expect(record(5)!.state).toBe('working');
    // Gone: the checks are read once the head settled.
    t.sessions = GONE;
    t.pass();
    expect(t.reads).toEqual(['green 5']);
    expect(record(5)!.state).toBe('approved-waiting');
    clock += 15 * MINUTE;
    t.pass();
    expect(t.writes).toEqual(['ready 5 a']);
  });
});

describe('stalled: a state the pass has no action left on', () => {
  const refuse = (): AskResult => ({
    code: 1,
    out: [],
    err: ['crewmill review: G5 has had its re-review on #5'],
  });
  const stalledLines = (lines: string[]) =>
    lines.filter((line) => line.startsWith('ACTION pr-stalled '));

  test('a refused ask tells the lead once, past twice the limit and one limit after the ask, with what was tried', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.answer = refuse;
    seed({ number: 5 });
    // The head's clock starts at 10:00, and the ask is refused at 10:10.
    settle(t);
    expect(stalledLines(t.pass())).toEqual([]);
    expect(record(5)!.state).toBe('review-owed');
    clock += 9 * MINUTE;
    expect(stalledLines(t.pass())).toEqual([]);
    clock += MINUTE;
    const line = `ACTION pr-stalled pr:5 review-owed:${HEAD} 20 ask:refused`;
    expect(t.pass()).toEqual([line]);
    expect(t.out).toContain(
      `pr-mover: ${PRODUCT_REPO}#5 has been review-owed for 20 min at ${HEAD} with no action left (ask:refused); the lead is told`,
    );
    // The line stays for the route's receipt, and is recorded once.
    clock += 60 * MINUTE;
    expect(t.pass()).toEqual([line]);
    expect(record(5)!.actions).toEqual([
      expect.objectContaining({ kind: 'ask', result: 'refused' }),
      {
        kind: 'stalled',
        at: '2026-12-24T10:20:00.000Z',
        state: 'review-owed',
        result: 'done',
        lines: [line],
      },
    ]);
    expect(t.asks).toEqual(['5 a']);
    expect(readMoverFile(paths).file.hours).toEqual({
      '2026-12-24T10': {
        passes: 4,
        requests: 3,
        actions: { ask: 1, stalled: 1 },
      },
      '2026-12-24T11': { passes: 1, requests: 0 },
    });
  });

  test('the last action gets a whole limit before the lead hears', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.answer = refuse;
    t.green = false;
    seed({ number: 5 });
    settle(t);
    t.pass();
    // The checks turn green late: the ask is refused at 10:30, when the
    // state is already 30 minutes old.
    clock += 20 * MINUTE;
    t.green = true;
    expect(t.pass()).toEqual([]);
    expect(t.asks).toEqual(['5 a']);
    clock += 9 * MINUTE;
    expect(t.pass()).toEqual([]);
    clock += MINUTE;
    expect(t.pass()).toEqual([
      `ACTION pr-stalled pr:5 review-owed:${HEAD} 40 ask:refused`,
    ]);
  });

  test('failed asks are reported once their retries are spent, and a lost one is retried first', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.answer = () => ({ code: 1, out: [], err: [REVIEW_QUEUE_BUSY] });
    seed({ number: 5 });
    settle(t);
    const seen: string[] = [];
    for (let i = 0; i < 6; i++) {
      seen.push(...stalledLines(t.pass()));
      // The second ask is cut off by a stopped pass.
      if (i === 1) {
        const file = readMoverFile(paths).file;
        delete file.prs['5']!.actions.at(-1)!.result;
        writeFileSync(join(paths.root, 'pr-mover.json'), JSON.stringify(file));
      }
      clock += ASK_RETRY_MS;
    }
    expect(t.asks).toHaveLength(ASK_ATTEMPTS);
    expect(
      record(5)!.actions.map((one) => `${one.kind}:${one.result}`),
    ).toEqual(['ask:error', 'ask:lost', 'ask:error', 'stalled:done']);
    expect(new Set(seen)).toEqual(
      new Set([
        `ACTION pr-stalled pr:5 review-owed:${HEAD} 40 ask:error(2),ask:lost`,
      ]),
    );
  });

  test("a blocked Self-check is reported at twice its owner's time, sooner for a priority pull request", () => {
    const t = world();
    t.bodies.set(5, 'No self-check yet.');
    t.bodies.set(6, 'No self-check yet.');
    seed({ number: 5 }, { number: 6, labels: ['train-priority'] });
    // Both owners are told at 10:10.
    settle(t);
    t.pass();
    expect(record(5)!.state).toBe('review-blocked');
    clock += 29 * MINUTE;
    expect(stalledLines(t.pass())).toEqual([]);
    clock += MINUTE;
    expect(stalledLines(t.pass())).toEqual([
      `ACTION pr-stalled pr:6 review-blocked:${HEAD} 30 tell:done`,
    ]);
    clock += 29 * MINUTE;
    expect(stalledLines(t.pass())).toHaveLength(1);
    clock += MINUTE;
    const lines = t.pass();
    // The owner's line stays beside the lead's.
    expect(lines).toEqual([
      `ACTION review-self-check pr:5 g5:${HEAD} section`,
      `ACTION pr-stalled pr:5 review-blocked:${HEAD} 60 tell:done`,
      `ACTION review-self-check pr:6 g5:${HEAD} section`,
      `ACTION pr-stalled pr:6 review-blocked:${HEAD} 30 tell:done`,
    ]);
  });

  test('a new head starts the clock again, and a report is once per head and state', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.answer = refuse;
    seed({ number: 5 });
    settle(t);
    t.pass();
    clock += 10 * MINUTE;
    expect(stalledLines(t.pass())).toHaveLength(1);
    seed({ number: 5, head: sha('b') });
    t.heads.set(5, sha('b'));
    t.bodies.set(5, complete(['g5'], sha('b')));
    t.pass();
    expect(record(5)!.actions).toEqual([]);
    clock += 19 * MINUTE;
    expect(stalledLines(t.pass())).toEqual([]);
    clock += 10 * MINUTE;
    expect(stalledLines(t.pass())).toEqual([
      `ACTION pr-stalled pr:5 review-owed:${sha('b')} 29 ask:refused`,
    ]);
  });

  test('a recorded lead hand-off on its issue holds the report', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.answer = refuse;
    seed({ number: 5, fields: { fixedIssues: [4] } });
    collect(
      [
        {
          // Only the desk writes a lead hand-off on an issue.
          name: 'desk-issues',
          collect: () => ({
            observations: [
              {
                subject: 'issue:4',
                state: 'open',
                fields: { desk_handoff: 'the lead holds it' },
              },
            ],
          }),
        },
      ],
      {
        paths,
        run: () => ({ code: 1, stdout: '', stderr: 'no tool in tests' }),
        env: {},
        now: () => new Date(clock),
      },
    );
    settle(t);
    t.pass();
    clock += 3 * 60 * MINUTE;
    expect(t.pass()).toEqual([]);
    expect(record(5)!.actions.map((one) => one.kind)).toEqual(['ask']);
  });

  test('a state another pass acts on, or with an action still left, is never reported', () => {
    const t = world();
    for (const number of [5, 6, 7, 8, 9])
      t.bodies.set(number, complete(['g5']));
    t.answer = refuse;
    t.green = false;
    seed(
      // A ready pull request's review is the review-ready pass's.
      { number: 5, draft: false },
      // Its checks never turn green, so nothing was asked.
      { number: 6 },
      // CHANGES, and a review in progress, have no action of this pass's.
      {
        number: 7,
        fields: {
          headReviews: [
            {
              head: HEAD,
              reviewer: 'G5',
              word: 'CHANGES',
              at: '2026-12-24T09:00:00Z',
              id: 1,
            },
          ],
        },
      },
      { number: 8 },
      { number: 9, labels: ['hold'] },
    );
    for (const reviewer of ['g5', 'g6'] as const)
      t.rows.push({
        repo: PRODUCT_REPO,
        number: 8,
        reviewer,
        head: HEAD,
        proofPlan: false,
        status: 'active',
      });
    settle(t);
    for (let i = 0; i < 18; i++) {
      expect(stalledLines(t.pass())).toEqual([]);
      clock += 10 * MINUTE;
    }
    const states = Object.fromEntries(
      Object.entries(readMoverFile(paths).file.prs).map(([n, r]) => [
        n,
        r.state,
      ]),
    );
    expect(states).toEqual({
      5: 'review-owed',
      6: 'review-owed',
      7: 'changes',
      8: 'in-review',
      9: 'held',
    });
    expect(t.asks).toEqual([]);
  });

  test('a stalled record read back keeps only its own line', () => {
    const t = world();
    seed({ number: 5 });
    t.pass();
    const file = readMoverFile(paths).file;
    const own = `ACTION pr-stalled pr:5 review-owed:${HEAD} 20 ask:refused`;
    file.prs['5']!.actions = [
      {
        kind: 'stalled',
        at: new Date(clock).toISOString(),
        state: 'review-owed',
        lines: [
          own,
          `ACTION pr-stalled pr:6 review-owed:${HEAD} 20 ask:refused`,
          `ACTION pr-stalled pr:5 review-blocked:${HEAD} 20 tell:done`,
          `ACTION pr-stalled pr:5 review-owed:${sha('b')} 20 ask:refused`,
          `ACTION pr-stalled pr:5 review-owed:${HEAD} 20 ask:refused; rm -rf`,
        ],
      },
      // A report that names no state is no report.
      { kind: 'stalled', at: new Date(clock).toISOString() },
    ];
    writeFileSync(join(paths.root, 'pr-mover.json'), JSON.stringify(file));
    const back = readMoverFile(paths);
    expect(back.file.prs['5']!.actions).toEqual([
      {
        kind: 'stalled',
        at: new Date(clock).toISOString(),
        state: 'review-owed',
        // One bad line drops the action's lines; the action itself stays.
      },
    ]);
  });
});

describe('what the pass leaves alone', () => {
  test('a held, ready, foreign or other-based pull request, and one past the read budget this pass', () => {
    const t = world();
    for (const number of [5, 6, 7, 8]) t.bodies.set(number, complete(['g5']));
    t.bases.set(8, 'feature');
    seed(
      { number: 5, labels: ['hold'] },
      { number: 6, draft: false },
      { number: 7, fields: { foreign_head: true } },
      { number: 8 },
    );
    settle(t);
    t.pass();
    clock += ASK_RETRY_MS;
    t.pass();
    expect(t.asks).toEqual([]);
    expect(record(5)!.state).toBe('held');
    expect(record(6)!.state).toBe('review-owed');
    expect(record(7)).toBeUndefined();
    expect(record(8)!.skip).toBe('base');
    expect(t.reads).toEqual(['green 8', 'read 8']);

    const many = world();
    const numbers = Array.from({ length: MOVER_READS + 2 }, (_, i) => i + 10);
    for (const number of numbers) many.bodies.set(number, complete(['g5']));
    many.green = false;
    seed(...numbers.map((number) => ({ number })));
    settle(many);
    many.pass();
    expect(many.reads).toHaveLength(MOVER_READS);
    many.pass();
    expect(many.reads).toHaveLength(MOVER_READS + 2);
  });

  test('a closed pull request leaves the file', () => {
    const t = world();
    seed({ number: 5 }, { number: 6 });
    t.pass();
    expect(Object.keys(readMoverFile(paths).file.prs)).toEqual(['5', '6']);
    seed({ number: 6, state: 'closed' });
    t.pass();
    expect(Object.keys(readMoverFile(paths).file.prs)).toEqual(['5']);
  });
});

describe('pr-mover.json', () => {
  test('counts the GitHub requests of each pass and hour', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    seed({ number: 5 });
    settle(t);
    t.pass();
    const { file } = readMoverFile(paths);
    // The second pass read the checks and the body, and asked.
    expect(
      file.passes.map(({ requests, actions }) => [requests, actions]),
    ).toEqual([
      [0, 0],
      [3, 1],
    ]);
    expect(Object.values(file.hours)).toEqual([
      { passes: 2, requests: 3, actions: { ask: 1 } },
    ]);
  });

  test('a pass that finds another holding the lock skips, and changes nothing', async () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    seed({ number: 5 });
    settle(t);
    const file = join(paths.root, 'pr-mover.json');
    const before = readFileSync(file, 'utf8');
    // Another process holds the lock for longer than a pass waits for it.
    const lockUrl = pathToFileURL(join(import.meta.dirname, '../lock.ts'));
    const holder = spawn(
      process.execPath,
      [
        '--experimental-strip-types',
        '--input-type=module',
        '--eval',
        `import { withLock } from ${JSON.stringify(lockUrl.href)};
withLock(${JSON.stringify(join(paths.root, 'pr-mover.lock'))}, () => {
  console.log('held');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
});`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.on('data', (chunk) => {
          if (String(chunk).includes('held')) resolve();
        });
        holder.on('exit', () => reject(new Error('the holder ended')));
      });
      expect(t.pass()).toEqual([]);
    } finally {
      holder.kill();
    }
    expect(t.out).toContain('pr-mover: another pass holds the lock; skipped');
    expect(t.asks).toEqual([]);
    expect(t.rows).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  test('a damaged file starts again from the facts without asking a review twice', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    seed({ number: 5 });
    settle(t);
    t.pass();
    expect(t.asks).toEqual(['5 a']);
    writeFileSync(join(paths.root, 'pr-mover.json'), '{damaged');
    clock += SETTLE_MS;
    t.pass();
    clock += SETTLE_MS;
    t.pass();
    expect(t.asks).toEqual(['5 a']);
    expect(t.out).toContain(
      'pr-mover: pr-mover.json was damaged; its pull requests start again from the collected facts',
    );
    expect(record(5)!.state).toBe('in-review');
  });

  test('an action is recorded before it is taken, and an ask cut off with no review row is lost and asked again', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    seed({ number: 5 });
    settle(t);
    const queue = t.answer;
    let recorded: unknown[] = [];
    t.answer = () => {
      recorded = (
        JSON.parse(readFileSync(join(paths.root, 'pr-mover.json'), 'utf8')) as {
          prs: Record<string, { actions: unknown[] }>;
        }
      ).prs['5']!.actions;
      throw new Error('the ask failed');
    };
    expect(() => t.pass()).not.toThrow();
    expect(recorded).toEqual([
      { kind: 'ask', at: new Date(clock).toISOString(), gates: ['g5'] },
    ]);
    // A thrown ask is a passing failure, asked again later.
    expect(record(5)!.actions).toMatchObject([
      { kind: 'ask', result: 'error' },
    ]);
    // A pass that stopped mid-ask left no result, and the ask left no
    // review row: it is lost, and asked again as a failed one is.
    const file = readMoverFile(paths).file;
    delete file.prs['5']!.actions[0]!.result;
    writeFileSync(join(paths.root, 'pr-mover.json'), JSON.stringify(file));
    t.answer = queue;
    clock += ASK_RETRY_MS;
    t.pass();
    expect(t.asks).toEqual(['5 a', '5 a']);
    expect(record(5)!.actions).toMatchObject([
      { kind: 'ask', result: 'lost' },
      { kind: 'ask', result: 'done' },
    ]);
    expect(t.out).toContain(
      `pr-mover: the owed review ask of ${PRODUCT_REPO}#5 at ${HEAD} was cut off before every review row was queued; it is lost and asked again`,
    );
  });

  test('an ask for two gates cut off with a row for only one is lost, and asked again', () => {
    const t = world();
    t.gates = ['g5', 'g6'];
    t.bodies.set(5, complete(['g5', 'g6']));
    seed({ number: 5 });
    settle(t);
    t.pass();
    expect(t.asks).toEqual(['5 a']);
    // The pass stopped after the G5 row and before the G6 one.
    t.rows.splice(
      t.rows.findIndex((row) => row.reviewer === 'g6'),
      1,
    );
    const file = readMoverFile(paths).file;
    delete file.prs['5']!.actions[0]!.result;
    writeFileSync(join(paths.root, 'pr-mover.json'), JSON.stringify(file));
    clock += ASK_RETRY_MS;
    t.pass();
    expect(t.asks).toEqual(['5 a', '5 a']);
    expect(record(5)!.actions).toMatchObject([
      { kind: 'ask', gates: ['g5', 'g6'], result: 'lost' },
      { kind: 'ask', gates: ['g6'], result: 'done' },
    ]);
  });

  test('an ask cut off after its review row was made reached the queue: it is done, and not asked again', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    seed({ number: 5 });
    settle(t);
    t.pass();
    expect(t.asks).toEqual(['5 a']);
    // The row is queued, and then done with no verdict on the head.
    t.rows[0]!.status = 'finished';
    const file = readMoverFile(paths).file;
    delete file.prs['5']!.actions[0]!.result;
    writeFileSync(join(paths.root, 'pr-mover.json'), JSON.stringify(file));
    clock += ASK_RETRY_MS;
    t.pass();
    expect(t.asks).toEqual(['5 a']);
    expect(record(5)!.actions).toEqual([
      expect.objectContaining({ kind: 'ask', result: 'done' }),
    ]);
  });
});

describe('through the real watch tick on the example project', () => {
  const LEAD = 'db9944b3-7b3c-404d-b1b3-86c34cd21375';
  const PLATFORM = '37ef5542-77b1-4679-adf9-d2c736527a03';

  interface Draft {
    number: number;
    body: string;
    /** The builder role its body names: none for another project's pull request. */
    role?: string | null;
    /** Its head, HEAD unless given. */
    head?: string;
    /** Its owner session, the live Platform one unless given. */
    owner?: string;
    /** More of what the collector saw: a ready pull request's, say. */
    fields?: Record<string, unknown>;
    /** The record a pass left, review-owed for 20 minutes unless given. */
    record?: Record<string, unknown>;
    /** More of GitHub's pull request. */
    pull?: Record<string, unknown>;
  }

  /**
   * A home with the project, the review queue on, a live Platform owner, and
   * stand-in gh and paseo. Each draft's head was first seen 20 minutes ago.
   * Its checks are green by the check notice's record, or, with `readChecks`,
   * by a green Factory CI or Draft checks run read from GitHub. `shared`
   * makes the project's repository the factory's, as the factory's own
   * project has it.
   */
  function installation(
    drafts: Draft[],
    {
      shared = false,
      readChecks = false,
      issues = [],
      status = 'running',
      replies: more = {},
      product: prepare,
      env: extra = {},
      task = {},
    }: {
      shared?: boolean;
      readChecks?: boolean;
      /** Open issues of the Platform area, as the backlog collector has them. */
      issues?: number[];
      /** The Platform owner's status in Paseo's listing. */
      status?: string;
      /** More of GitHub's answers, by path. */
      replies?: Record<string, unknown>;
      /** Prepare the product checkout, returning more of GitHub's answers. */
      product?: (product: string) => Record<string, unknown>;
      /** More of the tick's environment: a cap the project's run has, say. */
      env?: Record<string, string>;
      /** More of the project's task settings. */
      task?: Record<string, unknown>;
    } = {},
  ) {
    const root = testTempDir('pr-mover-cli-');
    const product = join(root, 'product');
    const config = parse(defaultProjectYaml()) as {
      project: { team: string };
      factory: { repo: string };
      ops: { scheduled: unknown[]; watchProbes: unknown[] };
      task: Record<string, unknown>;
    };
    config.ops = { scheduled: [], watchProbes: [] };
    Object.assign(config.task, task);
    let yaml = stringify(config);
    // The first `repo:` is the project's own.
    if (shared)
      yaml = yaml.replace(
        `repo: ${PRODUCT_REPO}`,
        `repo: ${config.factory.repo}`,
      );
    const repo = shared ? config.factory.repo : PRODUCT_REPO;
    projectFixture(product, yaml);
    // The project's input command, which says which paths need G6.
    cpSync(
      join(import.meta.dirname, '../example-project/scripts/ci'),
      join(product, 'scripts/ci'),
      { recursive: true },
    );
    writeFileSync(
      join(root, 'roster.md'),
      `## Roster\n| Role | Agent ID | Model |\n| --- | --- | --- |\n| Lead | ${LEAD} | Claude |\n| Platform | ${PLATFORM} | Claude |\n`,
    );
    writeFileSync(join(root, REVIEW_ROLLOUT), '');
    const home = factoryPaths({ FACTORY_HOME: root });
    const at = Date.now();
    const since = new Date(at - 20 * MINUTE).toISOString();
    const replies: Record<string, unknown> = {
      ...more,
      ...prepare?.(product),
    };
    const records: Record<string, unknown> = {};
    const delivered: Record<string, unknown> = {};
    const branchOf = ({ number, role = 'platform' }: Draft) =>
      `${role ?? 'other'}/issue-${number}`;
    for (const issue of issues) {
      // An open issue of the Platform area, as the backlog collector has it.
      recordEvent(
        home,
        () => ({
          by: 'collector:backlog',
          op: 'set',
          subject: `issue:${issue}`,
          state: 'open',
          fields: { task_role: 'platform' },
        }),
        { now: () => new Date(at - 30 * MINUTE) },
      );
      replies[`repos/${repo}/issues/${issue}`] = {
        number: issue,
        state: 'open',
        title: 'Task',
        labels: [{ name: 'role:platform' }],
      };
    }
    for (const draft of drafts) {
      const { number, body, role = 'platform', owner = PLATFORM } = draft;
      const head = draft.head ?? HEAD;
      const fields = {
        labels: [],
        draft: true,
        foreign_head: false,
        branch: branchOf(draft),
        owner,
        owner_role: role,
        ...draft.fields,
      };
      // What the GitHub collector saw: a draft of a builder's, unless told.
      recordEvent(
        home,
        () => ({
          by: 'collector:github',
          op: 'set',
          subject: `pr:${number}`,
          state: fields.draft === false ? 'review' : 'draft',
          sha: head,
          fields: { mergeable: 'MERGEABLE', ...fields },
        }),
        { now: () => new Date(at - 30 * MINUTE) },
      );
      records[number] = {
        head,
        headSince: since,
        state: 'review-owed',
        since,
        owner: 'factory',
        actions: [],
        ...draft.record,
      };
      delivered[`${repo}#${number}`] = {
        head,
        owner: PLATFORM,
        result: 'green',
      };
      replies[`repos/${repo}/pulls/${number}`] = {
        number,
        state: 'open',
        mergeable: true,
        draft: fields.draft,
        body,
        labels: [],
        head: { sha: head, ref: branchOf(draft), repo: { full_name: repo } },
        base: { ref: 'main', sha: sha('0'), repo: { full_name: repo } },
        ...draft.pull,
      };
      replies[`repos/${repo}/pulls/${number}/files`] = [
        {
          filename: 'src/app.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: '@@ -1 +1 @@\n-a\n+b',
        },
      ];
      replies[`repos/${repo}/issues/${number}/comments`] = [];
      // A green run of the workflow the head runs, with its required jobs.
      replies[`repos/${repo}/actions/runs/${700 + number}/attempts/1/jobs`] = {
        total_count: 3,
        jobs: [
          'Typecheck, lint and tests',
          'Factory CI result',
          'Draft checks',
        ].map((name) => ({ name, status: 'completed', conclusion: 'success' })),
      };
    }
    writeFileSync(
      join(root, 'pr-mover.json'),
      JSON.stringify({ v: 1, prs: records, passes: [], hours: {} }),
    );
    if (!readChecks)
      writeFileSync(
        join(root, 'pr-check-notices.json'),
        JSON.stringify(delivered),
      );
    const workflow = shared ? 'ci.yml' : 'draft-checks.yml';
    const runs = Object.fromEntries(
      drafts.map((draft) => [
        branchOf(draft),
        {
          total_count: 1,
          workflow_runs: [
            {
              id: 700 + draft.number,
              run_attempt: 1,
              status: 'completed',
              conclusion: 'success',
              event: 'pull_request',
              head_sha: HEAD,
              head_branch: branchOf(draft),
              head_repository: { full_name: repo },
              pull_requests: [{ number: draft.number }],
            },
          ],
        },
      ]),
    );
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const calls = join(root, 'gh-calls.log');
    standIn(
      join(bin, 'gh'),
      `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const path = args[0] === 'api' ? args.find((arg, i) => i > 0 && !arg.startsWith('-')) ?? '' : '';
fs.appendFileSync(${JSON.stringify(calls)}, args.join(' ') + '\\n');
const reply = (value) => { process.stdout.write(JSON.stringify(value)); process.exit(0); };
const replies = ${JSON.stringify(replies)};
const runs = ${JSON.stringify(runs)};
if (path === 'rate_limit') reply({ resources: { core: { limit: 5000, remaining: 5000 }, graphql: { limit: 5000, remaining: 5000 } } });
const [bare, query = ''] = path.split('?');
if (Object.hasOwn(replies, bare)) reply(replies[bare]);
if (bare === 'repos/${repo}/actions/workflows/${workflow}/runs') {
  const params = new URLSearchParams(query);
  if (params.get('event') === 'pull_request' && Object.hasOwn(runs, params.get('branch'))) reply(runs[params.get('branch')]);
  reply({ total_count: 0, workflow_runs: [] });
}
if (path.includes('/check-runs')) reply({ total_count: 0, check_runs: [] });
process.exit(1);
`,
    );
    const sends = join(root, 'paseo-sends.log');
    standIn(
      join(bin, 'paseo'),
      `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'ls') {
  process.stdout.write(JSON.stringify([
    { id: ${JSON.stringify(LEAD)}, status: 'running', labels: { team: ${JSON.stringify(config.project.team)} } },
    { id: ${JSON.stringify(PLATFORM)}, status: ${JSON.stringify(status)}, labels: { team: ${JSON.stringify(config.project.team)}, role: 'platform' } },
  ]));
} else if (args[0] === 'send') {
  fs.appendFileSync(${JSON.stringify(sends)}, args[1] + ' ' + args[2] + '\\n');
}
`,
    );
    /** One watch tick, with more of its environment (a cap that changed since, say). */
    const tick = (env: Record<string, string> = {}, preload?: string) =>
      spawnSync(
        process.execPath,
        [
          '--experimental-strip-types',
          ...(preload ? ['--import', preload] : []),
          join(import.meta.dirname, '..', 'factory.ts'),
          'watch',
          '--push',
          '--notify',
          '--only',
          'routed',
        ],
        {
          encoding: 'utf8',
          env: {
            PATH: bin + delimiter + process.env.PATH,
            HOME: root,
            TMPDIR: process.env.TMPDIR,
            VITEST: '1',
            FACTORY_HOME: root,
            FACTORY_DATA: root,
            FACTORY_PRODUCT_DIR: product,
            ...extra,
            ...env,
          },
          timeout: 90_000,
        },
      );
    const read = (name: string) => {
      try {
        return readFileSync(join(root, name), 'utf8');
      } catch {
        return '';
      }
    };
    return { root, home, tick, read, repo, at };
  }

  test('a settled green draft with a complete Self-check gets its review asked by the factory, once', () => {
    const t = installation([
      { number: 5, body: `Refs: issue 4\n\n${complete(['g5'])}` },
    ]);
    const first = t.tick();
    expect(first.stdout).toContain(
      `pr-mover: asked the owed review of ${PRODUCT_REPO}#5 at ${HEAD}: done`,
    );
    const queued = () =>
      readReviews(t.home).filter(
        (row) => row.number === 5 && row.head === HEAD,
      );
    expect(queued().map((row) => [row.reviewer, row.status])).toEqual([
      ['g5', 'queued'],
    ]);
    const second = t.tick();
    expect(second.stdout).not.toContain('pr-mover: asked');
    expect(queued()).toHaveLength(1);
    const { file } = readMoverFile(t.home);
    expect(file.prs['5']).toMatchObject({
      state: 'in-review',
      owner: 'g5',
      actions: [{ kind: 'ask', result: 'done' }],
    });
    expect(file.passes.at(-2)!.requests).toBeGreaterThan(0);
    expect(t.read('paseo-sends.log')).toBe('');
  }, 180_000);

  test('a settled green draft without a Self-check tells its live owner once what is missing', () => {
    const t = installation([
      { number: 5, body: 'Refs: issue 4\n\nWork in progress.' },
    ]);
    t.tick();
    t.tick();
    const sends = t.read('paseo-sends.log').trim().split('\n');
    expect(sends).toHaveLength(1);
    expect(sends[0]).toContain(PLATFORM);
    expect(sends[0]).toContain(
      `#5 is green at ${HEAD.slice(0, 9)}, but its G5 review cannot be asked: its Self-check is missing section.`,
    );
    expect(readReviews(t.home)).toEqual([]);
    expect(readMoverFile(t.home).file.prs['5']).toMatchObject({
      state: 'review-blocked',
      actions: [{ kind: 'tell', gates: ['g5'] }],
    });
  }, 180_000);
  test.each([
    ['past its deadline', false, {}],
    [
      'past its deadline with fresh starts paused',
      false,
      { task: { startWaves: [] } },
    ],
    ['the check-in found silent, at once', true, {}],
  ])(
    'a CHANGES fix of a live owner %s is taken from it for an idle seat: the owner is told to stop first, then the hand-off is recorded',
    (_, silent, room) => {
      const verdict = {
        head: HEAD,
        reviewer: 'G5',
        word: 'CHANGES',
        at: '2026-12-24T09:00:00Z',
        id: 9001,
      };
      const body = [
        `<!-- factory-owner: ${PLATFORM} -->`,
        '<!-- factory-owner-role: platform -->',
        'Refs: issue 5',
      ].join('\n');
      const long = new Date(Date.now() - 90 * MINUTE).toISOString();
      const t = installation(
        [
          {
            number: 5,
            body,
            fields: {
              draft: false,
              headReviews: [verdict],
              refs: ['issue:5'],
            },
            // Its owner had 30 minutes, then a deadline that has passed.
            record: {
              head: HEAD,
              headSince: long,
              state: 'changes',
              since: long,
              owner: PLATFORM,
              ownerSince: long,
              actions: silent
                ? []
                : [
                    {
                      kind: 'deadline',
                      at: new Date(Date.now() - 60 * MINUTE).toISOString(),
                      cause: 'g5',
                      owner: PLATFORM,
                      due: new Date(Date.now() - 30 * MINUTE)
                        .toISOString()
                        .slice(0, 16)
                        .concat('Z'),
                      result: 'done',
                      lines: [],
                    },
                  ],
            },
          },
        ],
        // A silent owner is idle: one in a turn is at work.
        { issues: [5], ...room, status: silent ? 'idle' : 'running' },
      );
      if (silent)
        // The check-in's record of its owner: woken, and silent since.
        writeFileSync(
          join(t.home.root, 'task-costs.json'),
          JSON.stringify({
            finished: {},
            told: {},
            backstops: {
              [PLATFORM]: {
                slot: 'platform',
                issue: '5',
                startedAt: long,
                checkedAt: long,
                wokeAt: long,
                silentAt: new Date(Date.now() - 5 * MINUTE).toISOString(),
              },
            },
          }),
        );
      // The mover checks builder headroom in the watch child, outside the
      // worker's mocks. Force the host past all three limits.
      const pressure = join(t.root, 'pressure.mjs');
      writeFileSync(
        pressure,
        `import fs from 'node:fs';
import os from 'node:os';
fs.statfsSync = () => ({ blocks: 1000, bavail: 49 });
os.loadavg = () => [2 * os.cpus().length, 0, 0];
os.platform = () => 'test';
os.freemem = () => Math.floor(os.totalmem() / 100);
`,
      );
      const first = t.tick({}, pathToFileURL(pressure).href);
      expect(first.stdout).toContain(
        `pr-mover: handed the g5 fix of ${PRODUCT_REPO}#5 at ${HEAD} to a builder seat from its live owner: done`,
      );
      const sends = t.read('paseo-sends.log').trim().split('\n');
      expect(sends).toHaveLength(1);
      expect(sends[0]).toContain(
        `${PLATFORM} STOP: https://github.com/${PRODUCT_REPO}/pull/5 at ${HEAD} goes to another builder seat to fix the G5 CHANGES, since ${silent ? 'it stayed silent after its check-in' : 'its deadline passed with no push'}.`,
      );
      const issue = current(t.home).subjects['issue:5']!;
      expect(issue.fields.pr_recovery).toEqual({
        repo: PRODUCT_REPO,
        number: 5,
        head: HEAD,
        notice: { kind: 'changes', reviewer: 'G5', comment: 9001 },
        owner: PLATFORM,
        handoff: true,
        takeover: true,
      });
      expect(
        readMoverFile(t.home).file.prs['5']!.actions.map((one) => [
          one.kind,
          one.result,
        ]),
      ).toEqual([
        ...(silent ? [] : [['deadline', 'done']]),
        ['handoff', 'done'],
      ]);
      // The next tick takes nothing again.
      const second = t.tick();
      expect(second.stdout).not.toContain('pr-mover: handed');
      expect(t.read('paseo-sends.log').trim().split('\n')).toHaveLength(1);
    },
    180_000,
  );

  test.each([
    [
      "the project's cap",
      { env: { FACTORY_PROJECT_MAX_SESSIONS: '1' } },
      "1 builder sessions run, this project's cap is 1 builder sessions (the installation registry's: crewmill project cap)",
    ],
    [
      "the installation's cap with its review reserve",
      { env: { FACTORY_INSTALLATION_MAX_SESSIONS: '2' } },
      "1 sessions run in all projects (1 builder, 0 review, reserving 1 for reviews), the installation's cap is 2 builder and review sessions (crewmill project cap)",
    ],
  ] as const)(
    'with no room for the task runner to start an idle seat (%s), a live owner past its deadline keeps its fix and the lead hears',
    (_, room, why) => {
      const verdict = {
        head: HEAD,
        reviewer: 'G5',
        word: 'CHANGES',
        at: '2026-12-24T09:00:00Z',
        id: 9001,
      };
      const body = [
        `<!-- factory-owner: ${PLATFORM} -->`,
        '<!-- factory-owner-role: platform -->',
        'Refs: issue 5',
      ].join('\n');
      const long = new Date(Date.now() - 90 * MINUTE).toISOString();
      const t = installation(
        [
          {
            number: 5,
            body,
            fields: {
              draft: false,
              headReviews: [verdict],
              refs: ['issue:5'],
            },
            record: {
              head: HEAD,
              headSince: long,
              state: 'changes',
              since: long,
              owner: PLATFORM,
              ownerSince: long,
              actions: [
                {
                  kind: 'deadline',
                  at: new Date(Date.now() - 60 * MINUTE).toISOString(),
                  cause: 'g5',
                  owner: PLATFORM,
                  due: new Date(Date.now() - 30 * MINUTE)
                    .toISOString()
                    .slice(0, 16)
                    .concat('Z'),
                  result: 'done',
                  lines: [],
                },
              ],
            },
          },
        ],
        { issues: [5], ...room },
      );
      const first = t.tick();
      expect(first.stdout).not.toContain('pr-mover: handed');
      // Every free seat, for one reason.
      const free = SEATS.map(({ role }) => role).filter(
        (role) => role !== 'platform' && pairedRole(role) !== 'platform',
      );
      expect(free.length).toBeGreaterThan(1);
      expect(first.stdout).toContain(
        `pr-mover: no idle builder seat can be started for the g5 fix of ${PRODUCT_REPO}#5 at ${HEAD}: ${free.join(', ')}: ${why}\n`,
      );
      // Nobody is told to stop, and the issue gets no recovery.
      expect(t.read('paseo-sends.log')).not.toContain('STOP:');
      expect(current(t.home).subjects['issue:5']!.fields.pr_recovery).toBe(
        undefined,
      );
      expect(
        readMoverFile(t.home).file.prs['5']!.actions.map((one) => [
          one.kind,
          one.reason ?? one.result,
        ]),
      ).toEqual([
        ['deadline', 'done'],
        ['lead', 'no-room'],
      ]);
    },
    180_000,
  );

  test("a cap full at a live owner's deadline tells the lead once, and the takeover happens on the tick after it frees", () => {
    const verdict = {
      head: HEAD,
      reviewer: 'G5',
      word: 'CHANGES',
      at: '2026-12-24T09:00:00Z',
      id: 9001,
    };
    const body = [
      `<!-- factory-owner: ${PLATFORM} -->`,
      '<!-- factory-owner-role: platform -->',
      'Refs: issue 5',
    ].join('\n');
    const long = new Date(Date.now() - 90 * MINUTE).toISOString();
    const t = installation(
      [
        {
          number: 5,
          body,
          fields: { draft: false, headReviews: [verdict], refs: ['issue:5'] },
          record: {
            head: HEAD,
            headSince: long,
            state: 'changes',
            since: long,
            owner: PLATFORM,
            ownerSince: long,
            actions: [
              {
                kind: 'deadline',
                at: new Date(Date.now() - 60 * MINUTE).toISOString(),
                cause: 'g5',
                owner: PLATFORM,
                due: new Date(Date.now() - 30 * MINUTE)
                  .toISOString()
                  .slice(0, 16)
                  .concat('Z'),
                result: 'done',
                lines: [],
              },
            ],
          },
        },
      ],
      { issues: [5] },
    );
    // The project's cap is full with the owner's own session.
    const full = { FACTORY_PROJECT_MAX_SESSIONS: '1' };
    const sends = () => t.read('paseo-sends.log').trim().split('\n');
    const kinds = () =>
      readMoverFile(t.home).file.prs['5']!.actions.map((one) => [
        one.kind,
        one.reason ?? one.result,
      ]);
    const first = t.tick(full);
    expect(first.stdout).not.toContain('pr-mover: handed');
    expect(sends()).toEqual([
      expect.stringMatching(
        new RegExp(
          `^${LEAD} WATCH: ACTION pr-unrouted pr:5 g5:${HEAD} no-room \\| .*a builder seat is free, but the task runner cannot start it now .*: the factory hands the fix over once a seat can start`,
        ),
      ),
    ]);
    expect(kinds()).toEqual([
      ['deadline', 'done'],
      ['lead', 'no-room'],
    ]);
    // Still full: the takeover is tried again, and the lead hears nothing more.
    const second = t.tick(full);
    expect(second.stdout).toContain(
      `pr-mover: no idle builder seat can be started for the g5 fix of ${PRODUCT_REPO}#5 at ${HEAD}`,
    );
    expect(second.stdout).not.toContain('pr-mover: handed');
    expect(sends()).toHaveLength(1);
    expect(kinds()).toEqual([
      ['deadline', 'done'],
      ['lead', 'no-room'],
    ]);
    // The cap frees: the owner hears to stop, and the hand-off is recorded.
    const third = t.tick();
    expect(third.stdout).toContain(
      `pr-mover: handed the g5 fix of ${PRODUCT_REPO}#5 at ${HEAD} to a builder seat from its live owner: done`,
    );
    expect(sends()).toHaveLength(2);
    expect(sends()[1]).toContain(
      `${PLATFORM} STOP: https://github.com/${PRODUCT_REPO}/pull/5 at ${HEAD} goes to another builder seat to fix the G5 CHANGES, since its deadline passed with no push.`,
    );
    expect(current(t.home).subjects['issue:5']!.fields.pr_recovery).toEqual({
      repo: PRODUCT_REPO,
      number: 5,
      head: HEAD,
      notice: { kind: 'changes', reviewer: 'G5', comment: 9001 },
      owner: PLATFORM,
      handoff: true,
      takeover: true,
    });
    expect(kinds()).toEqual([
      ['deadline', 'done'],
      ['lead', 'no-room'],
      ['handoff', 'done'],
    ]);
    // Nothing is handed or said again.
    const fourth = t.tick();
    expect(fourth.stdout).not.toContain('pr-mover: handed');
    expect(sends()).toHaveLength(2);
  }, 240_000);

  /**
   * Two commits on the product checkout's tip that write the same file
   * differently, made with plumbing alone (no ref moves): the base's tip, and
   * a head that conflicts with it.
   */
  function conflictingCommits(product: string) {
    const index = join(testTempDir('pr-mover-index-'), 'index');
    const git = (args: string[], input?: string) => {
      const done = spawnSync('git', ['-C', product, ...args], {
        encoding: 'utf8',
        input,
        env: {
          ...process.env,
          GIT_INDEX_FILE: index,
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.com',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.com',
        },
      });
      expect(done.status, done.stderr).toBe(0);
      return done.stdout.trim();
    };
    const commit = (text: string) => {
      const blob = git(['hash-object', '-w', '--stdin'], text);
      git(['read-tree', 'HEAD']);
      git([
        'update-index',
        '--add',
        '--cacheinfo',
        `100644,${blob},src/app.ts`,
      ]);
      return git([
        'commit-tree',
        git(['write-tree']),
        '-p',
        'HEAD',
        '-m',
        text,
      ]);
    };
    return { base: commit('the base\n'), head: commit('the head\n') };
  }

  test('an approved ready pull request conflicting past its limit tells its live owner to merge the base, with the paths from a real merge, once', () => {
    let heads: { base: string; head: string } | undefined;
    const draft = (head: string): Draft => ({
      number: 5,
      body: `Refs: issue 4\n\n${complete(['g5'], head)}`,
      head,
      fields: {
        draft: false,
        ...approved(head),
        queueBlockers: ['conflict'],
      },
      record: { state: 'approved-dirty', owner: PLATFORM, gates: ['g5'] },
    });
    // The head is known only once the product checkout is made.
    const drafts: Draft[] = [];
    const t = installation(drafts, {
      product: (product) => {
        heads = conflictingCommits(product);
        drafts.push(draft(heads.head));
        return {
          [`repos/${PRODUCT_REPO}/git/ref/heads/main`]: {
            object: { sha: heads.base },
          },
        };
      },
    });
    const { head } = heads!;
    const first = t.tick();
    expect(first.stdout).toContain(
      `pr-mover: told the owner of ${PRODUCT_REPO}#5 to merge main at ${head} (src/app.ts)`,
    );
    const sent = () =>
      t
        .read('paseo-sends.log')
        .split('\n')
        .filter((line) => line.includes('ACTION merge-base'));
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toContain(PLATFORM);
    expect(sent()[0]).toContain(
      `#5 was approved at ${head.slice(0, 9)} and has conflicted with main for 20 min. Merge main into its branch`,
    );
    expect(sent()[0]).toContain('Conflicting files include src/app.ts.');
    t.tick();
    expect(sent()).toHaveLength(1);
    expect(readMoverFile(t.home).file.prs['5']).toMatchObject({
      state: 'approved-dirty',
      actions: [{ kind: 'merge-base', result: 'done' }],
    });
  }, 180_000);

  test('an approved green draft whose owner session is gone is marked ready by the factory, once', () => {
    const GONE = 'c0ffee00-0000-4000-8000-00000000dead';
    const node = 'PR_kwDOexample5';
    const t = installation(
      [
        {
          number: 5,
          body: `Refs: issue 4\n\n${complete(['g5'])}`,
          owner: GONE,
          fields: approved(),
          record: { state: 'approved-waiting', owner: GONE, gates: ['g5'] },
          pull: { node_id: node },
        },
      ],
      {
        replies: {
          graphql: {
            data: {
              markPullRequestReadyForReview: {
                pullRequest: { number: 5, isDraft: false, headRefOid: HEAD },
              },
            },
          },
        },
      },
    );
    const first = t.tick();
    expect(first.stdout).toContain(
      `pr-mover: marked ${PRODUCT_REPO}#5 ready at ${HEAD}: approved and green, its owner gone or the lead`,
    );
    const marks = () =>
      t
        .read('gh-calls.log')
        .split('\n')
        .filter((line) => line.includes('markPullRequestReadyForReview'));
    expect(marks()).toHaveLength(1);
    expect(marks()[0]).toContain(`id=${node}`);
    t.tick();
    expect(marks()).toHaveLength(1);
    expect(readMoverFile(t.home).file.prs['5']!.actions).toMatchObject([
      { kind: 'ready', result: 'done' },
    ]);
    expect(t.read('paseo-sends.log')).toBe('');
  }, 180_000);

  test('a draft whose owed review was refused, with no action left, tells the lead once as a decision', () => {
    const iso = (ms: number) => new Date(ms).toISOString();
    const at = Date.now();
    const t = installation([
      {
        number: 5,
        body: `Refs: issue 4\n\n${complete(['g5'])}`,
        record: {
          headSince: iso(at - 60 * MINUTE),
          since: iso(at - 60 * MINUTE),
          actions: [
            {
              kind: 'ask',
              at: iso(at - 30 * MINUTE),
              gates: ['g5'],
              result: 'refused',
            },
          ],
        },
      },
    ]);
    const first = t.tick();
    expect(first.stdout).toMatch(
      new RegExp(
        `pr-mover: ${PRODUCT_REPO}#5 has been review-owed for 6\\d min at ${HEAD} with no action left \\(ask:refused\\); the lead is told`,
      ),
    );
    t.tick();
    const sends = t.read('paseo-sends.log').trim().split('\n');
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatch(
      new RegExp(
        `^${LEAD} WATCH: DECISION pr-stalled pr:5 review-owed:${HEAD} 6\\d ask:refused \\| https://github.com/${PRODUCT_REPO}/pull/5 has been review-owed for 6\\d min at ${HEAD.slice(0, 9)}, and the factory has no action left on it \\(tried ask:refused\\): hand it to a seat, rule on it, or hold it\\.`,
      ),
    );
    // No second ask, and the lead's message is counted in the ledger.
    expect(readReviews(t.home)).toEqual([]);
    const month = new Date().toISOString().slice(0, 7);
    expect(
      t
        .read(`lead-messages-${month}.jsonl`)
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as unknown),
    ).toEqual([
      { at: expect.any(String), via: 'watch', kinds: ['pr-stalled'] },
    ]);
    expect(readMoverFile(t.home).file.prs['5']!.actions).toMatchObject([
      { kind: 'ask', result: 'refused' },
      { kind: 'stalled', state: 'review-owed', result: 'done' },
    ]);
  }, 180_000);

  test('an ask a stopped pass cut off with no review row is lost, and asked again', () => {
    const at = Date.now();
    const t = installation([
      {
        number: 5,
        body: `Refs: issue 4\n\n${complete(['g5'])}`,
        record: {
          actions: [
            {
              kind: 'ask',
              at: new Date(at - 15 * MINUTE).toISOString(),
              gates: ['g5'],
            },
          ],
        },
      },
    ]);
    const tick = t.tick();
    expect(tick.stdout).toContain(
      `pr-mover: the owed review ask of ${PRODUCT_REPO}#5 at ${HEAD} was cut off before every review row was queued; it is lost and asked again`,
    );
    expect(tick.stdout).toContain(
      `pr-mover: asked the owed review of ${PRODUCT_REPO}#5 at ${HEAD}: done`,
    );
    expect(
      readReviews(t.home).map((row) => [row.number, row.reviewer, row.status]),
    ).toEqual([[5, 'g5', 'queued']]);
    expect(readMoverFile(t.home).file.prs['5']).toMatchObject({
      state: 'in-review',
      actions: [
        { kind: 'ask', result: 'lost' },
        { kind: 'ask', result: 'done' },
      ],
    });
    expect(t.read('paseo-sends.log')).toBe('');
  }, 180_000);

  test("in the factory's own repository it reads Factory CI, and leaves another project's pull request alone", () => {
    // The factory's repository owes both gates on this change.
    const body = `Refs: issue 4\n\n${complete(['g5', 'g6'])}`;
    const t = installation(
      [
        { number: 5, body },
        { number: 6, body, role: null },
      ],
      { shared: true, readChecks: true },
    );
    const tick = t.tick();
    expect(tick.stdout).toContain(
      `pr-mover: asked the owed review of ${t.repo}#5 at ${HEAD}: done`,
    );
    expect(
      readReviews(t.home).map((row) => [row.number, row.reviewer]),
    ).toEqual([
      [5, 'g5'],
      [5, 'g6'],
    ]);
    expect(Object.keys(readMoverFile(t.home).file.prs)).toEqual(['5']);
    const calls = t.read('gh-calls.log');
    expect(calls).toContain(`repos/${t.repo}/actions/workflows/ci.yml/runs`);
    expect(calls).not.toContain('draft-checks.yml');
    expect(calls).not.toContain(`repos/${t.repo}/pulls/6`);
  }, 180_000);
});

describe('automatic retry after backoff on installation HTTP 403 rate limits', () => {
  const checkRequestSettings = {
    kind: 'label' as const,
    label: 'run-heavy',
    checks: ['Heavy suite'],
    alsoRequired: ['Draft checks'],
    graceSeconds: 60,
  };
  const oneFailedStep = [{ name: 'Run step', conclusion: 'failure' }];

  test('retries requested checks after bounded backoff up to the cap on installation 403, caches non-403 runs, and never retries ordinary check failures', () => {
    const askedAt = new Date(clock).toISOString();
    let failedAt = new Date(clock + 60_000).toISOString();
    let runId = 500;
    let mode: 'rate-limit' | 'ordinary' | 'unreadable' = 'ordinary';
    const labelWrites: string[] = [];
    let jobsReads = 0;

    const makeRun = (): Runner => (_command, args) => {
      const path = args.find((one) => one.startsWith('repos/')) ?? '';
      if (args.includes('graphql'))
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                object: {
                  requestSuites: {
                    pageInfo: { hasPreviousPage: false },
                    nodes: [
                      {
                        databaseId: 20,
                        status: 'COMPLETED',
                        conclusion: 'FAILURE',
                        workflowRun: {
                          databaseId: runId,
                          createdAt: failedAt,
                          event: 'pull_request',
                          file: { path: '.github/workflows/draft-checks.yml' },
                        },
                      },
                    ],
                  },
                },
              },
            },
          }),
          stderr: '',
        };
      if (path.includes('/check-runs') && !path.includes('/annotations'))
        return {
          code: 0,
          stdout: JSON.stringify({
            check_runs: [
              {
                id: 801,
                name: 'Heavy suite',
                status: 'completed',
                conclusion: 'failure',
                check_suite: { id: 20 },
              },
            ],
          }),
          stderr: '',
        };
      if (path.includes('/status'))
        return {
          code: 0,
          stdout: JSON.stringify({ statuses: [] }),
          stderr: '',
        };
      if (path.includes(`/actions/runs/${runId}/jobs?`)) {
        jobsReads += 1;
        return {
          code: 0,
          stdout: JSON.stringify({
            total_count: 1,
            jobs: [
              {
                id: 8010,
                name: 'Heavy suite',
                conclusion: 'failure',
                completed_at: failedAt,
                steps: oneFailedStep,
              },
            ],
          }),
          stderr: '',
        };
      }
      if (path.includes('/check-runs/8010/annotations'))
        return {
          code: 0,
          stdout: JSON.stringify([
            {
              annotation_level: 'failure',
              message: 'Process completed with exit code 1.',
            },
          ]),
          stderr: '',
        };
      if (path.includes('/actions/jobs/8010/logs')) {
        if (mode === 'unreadable')
          return { code: 1, stdout: '', stderr: 'HTTP 502' };
        return {
          code: 0,
          stdout:
            mode === 'rate-limit'
              ? '2026-12-24T10:01:00Z gh: API rate limit exceeded for installation ID 333444. (HTTP 403)\n##[error]Process completed with exit code 1.\n'
              : 'FAIL src/app.test.ts\nAssertionError: broken\n##[error]Process completed with exit code 1.\n',
          stderr: '',
        };
      }
      if (args.includes('DELETE') || args.includes('POST')) {
        labelWrites.push(`${args[2]}:${path}`);
        return { code: 0, stdout: '{}', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };

    const t = world();
    t.bodies.set(5, complete(['g5']));
    seed({
      number: 5,
      labels: ['run-heavy'],
      fields: {
        checksReadAt: clock + 2 * MINUTE,
        requestedChecks: 'failure',
      },
    });
    expect(
      recordEvent(paths, () => ({
        by: 'lead:00000000',
        op: 'set',
        subject: 'pr:5',
        fields: {
          checks_requested_head: HEAD,
          checks_requested_at: askedAt,
        },
      })).written,
    ).toBe(true);
    const runPass = () =>
      prMoverPass({
        ...t.deps(),
        run: makeRun(),
        checkRequest: checkRequestSettings,
      });

    // Ordinary check failure: never retried, and cached so subsequent passes skip re-judging the same run.
    clock += 10 * MINUTE;
    runPass();
    expect(labelWrites).toEqual([]);
    expect(jobsReads).toBe(1);
    expect(record(5)?.rateLimitChecksRun).toEqual({
      id: 500,
      rateLimit: false,
    });
    clock += 10 * MINUTE;
    runPass();
    expect(jobsReads).toBe(1);
    expect(
      record(5)?.actions.filter((one) => one.kind === 'retry-checks'),
    ).toEqual([]);

    // Unreadable log on a new run: fail-closed, never retried.
    mode = 'unreadable';
    runId += 1;
    clock += 10 * MINUTE;
    runPass();
    expect(labelWrites).toEqual([]);

    // Strict installation HTTP 403 on a newer run: waits for 5m backoff after failure.
    mode = 'rate-limit';
    runId += 1;
    failedAt = new Date(clock + 6 * MINUTE).toISOString();
    clock = Date.parse(failedAt) + 4 * MINUTE;
    runPass();
    expect(labelWrites).toEqual([]);

    // Retry 1 after 5m backoff.
    clock = Date.parse(failedAt) + 5 * MINUTE;
    runPass();
    expect(labelWrites).toHaveLength(2);
    expect(
      record(5)?.actions.filter((one) => one.kind === 'retry-checks'),
    ).toHaveLength(1);

    // Retry 2 waits 10m backoff after retry 1.
    runId += 1;
    clock += 9 * MINUTE;
    runPass();
    expect(labelWrites).toHaveLength(2);
    clock += MINUTE;
    runPass();
    expect(labelWrites).toHaveLength(4);

    // Retry 3 waits 20m backoff after retry 2.
    runId += 1;
    clock += 20 * MINUTE;
    runPass();
    expect(labelWrites).toHaveLength(6);

    // Retry 4 blocked by cap (3) even hours later.
    runId += 1;
    clock += 120 * MINUTE;
    runPass();
    expect(labelWrites).toHaveLength(6);
    expect(
      record(5)?.actions.filter((one) => one.kind === 'retry-checks'),
    ).toHaveLength(3);
  });

  test('dispatches Review gates only for runs matched to this PR, handles stale failing checks on re-judge, and enforces backoff and cap', () => {
    const startIso = new Date(clock).toISOString();
    interface GateRunMock {
      id: number;
      at: string;
      log: string | null;
    }
    let gateRuns: GateRunMock[] = [];
    let gateCheckOnHead: { conclusion: string; completedAt: string } | null =
      null;
    const dispatches: string[] = [];
    const workflowQueries: string[] = [];

    const makeRun = (): Runner => (_command, args) => {
      const path = args.find((one) => one.startsWith('repos/')) ?? '';
      if (path.includes(`/commits/${HEAD}/check-runs?`))
        return {
          code: 0,
          stdout: JSON.stringify({
            check_runs: gateCheckOnHead
              ? [
                  {
                    id: 9001,
                    name: PRODUCT.reviewGates.name,
                    head_sha: HEAD,
                    status: 'completed',
                    conclusion: gateCheckOnHead.conclusion,
                    completed_at: gateCheckOnHead.completedAt,
                    app: { id: PRODUCT.reviewGates.appId },
                  },
                ]
              : [],
          }),
          stderr: '',
        };
      if (
        path.includes(
          `/actions/workflows/${PRODUCT.workflows.reviewGates}/runs?`,
        )
      ) {
        workflowQueries.push(path);
        return {
          code: 0,
          stdout: JSON.stringify({
            workflow_runs: gateRuns.map((one) => ({
              id: one.id,
              status: 'completed',
              conclusion: 'failure',
              created_at: one.at,
              updated_at: one.at,
            })),
          }),
          stderr: '',
        };
      }
      const jobsMatch = /actions\/runs\/(\d+)\/jobs\?/.exec(path);
      if (jobsMatch) {
        const found = gateRuns.find((one) => one.id === Number(jobsMatch[1]));
        if (!found) return { code: 1, stdout: '', stderr: 'not found' };
        return {
          code: 0,
          stdout: JSON.stringify({
            total_count: 1,
            jobs: [
              {
                id: found.id * 10 + 1,
                name: 'Judge review gates',
                conclusion: 'failure',
                completed_at: found.at,
                steps: oneFailedStep,
              },
            ],
          }),
          stderr: '',
        };
      }
      const notesMatch = /check-runs\/(\d+)\/annotations/.exec(path);
      if (notesMatch)
        return {
          code: 0,
          stdout: JSON.stringify([
            {
              annotation_level: 'failure',
              message: 'Process completed with exit code 1.',
            },
          ]),
          stderr: '',
        };
      const logMatch = /actions\/jobs\/(\d+)\/logs$/.exec(path);
      if (logMatch) {
        const runId = Math.floor(Number(logMatch[1]) / 10);
        const found = gateRuns.find((one) => one.id === runId);
        if (!found || found.log === null)
          return { code: 1, stdout: '', stderr: 'HTTP 502' };
        return { code: 0, stdout: found.log, stderr: '' };
      }
      if (args.includes('POST') && path.endsWith('/dispatches')) {
        dispatches.push(args.join(' '));
        return { code: 0, stdout: '{}', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };

    const t = world();
    t.bodies.set(5, complete(['g5']));
    seed({
      number: 5,
      draft: false,
      state: 'review',
      fields: {
        headAt: startIso,
        queueBlockers: ['gate'],
        headReviews: [
          {
            head: HEAD,
            reviewer: 'G5',
            word: 'APPROVE',
            at: startIso,
            id: 1,
          },
        ],
        g5Head: HEAD,
        g5Verdict: 'APPROVE',
      },
    });
    const runPass = () => prMoverPass({ ...t.deps(), run: makeRun() });

    const realLog = (prNum: number) =>
      `  PR: ${prNum}\nreview-gates-publish: abc12345 judged, but main is at def67890: not published\n##[error]Process completed with exit code 1.\n`;
    const rate403Log = (prNum: number) =>
      `  PR: ${prNum}\nreview-gates-check: pulls/${prNum}: gh: API rate limit exceeded for installation ID 998877. (HTTP 403)\n##[error]Process completed with exit code 1.\n`;
    const unmatched403Log =
      'gh: API rate limit exceeded for installation ID 998877. (HTTP 403)\n##[error]Process completed with exit code 1.\n';

    // 1. PR #5's own run failed for a real reason at 10:01 while PR #6 hit 403 at 10:05 -> NO dispatch for PR #5.
    gateRuns = [
      {
        id: 702,
        at: new Date(clock + 5 * MINUTE).toISOString(),
        log: rate403Log(6),
      },
      {
        id: 701,
        at: new Date(clock + 1 * MINUTE).toISOString(),
        log: realLog(5),
      },
    ];
    clock += 12 * MINUTE;
    runPass();
    expect(dispatches).toEqual([]);
    // Listing must filter status=failure with a larger page so skipped runs do not hide failures.
    expect(workflowQueries.at(-1)).toContain('status=failure&per_page=50');

    // 2. Unmatched 403 run (no PR or head SHA in log) -> NO dispatch.
    gateRuns = [
      {
        id: 703,
        at: new Date(clock + 1 * MINUTE).toISOString(),
        log: unmatched403Log,
      },
    ];
    clock += 10 * MINUTE;
    runPass();
    expect(dispatches).toEqual([]);

    // 3. Genuine review-gate check failure newer than PR #5's 403 run -> NO dispatch.
    const older403At = new Date(clock + 1 * MINUTE).toISOString();
    gateRuns = [{ id: 704, at: older403At, log: rate403Log(5) }];
    gateCheckOnHead = {
      conclusion: 'failure',
      completedAt: new Date(clock + 2 * MINUTE).toISOString(),
    };
    clock += 10 * MINUTE;
    runPass();
    expect(dispatches).toEqual([]);

    // 4. Stale failing Review gates check (e.g. "Waiting for G6") BEFORE a newer re-judge 403 for PR #5,
    //    even while PR #6 has an even newer genuine failure -> DISPATCHES for PR #5 after 5m backoff!
    const staleCheckAt = new Date(clock + 1 * MINUTE).toISOString();
    const rejudge403At = new Date(clock + 3 * MINUTE).toISOString();
    const otherPrRealAt = new Date(clock + 5 * MINUTE).toISOString();
    gateCheckOnHead = { conclusion: 'failure', completedAt: staleCheckAt };
    gateRuns = [
      { id: 706, at: otherPrRealAt, log: realLog(6) },
      { id: 705, at: rejudge403At, log: rate403Log(5) },
    ];
    // Before 5m backoff (4m after re-judge 403) -> waits.
    clock = Date.parse(rejudge403At) + 4 * MINUTE;
    runPass();
    expect(dispatches).toEqual([]);

    // Retry 1 at 5m backoff.
    clock = Date.parse(rejudge403At) + 5 * MINUTE;
    runPass();
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]).toContain('inputs[pr]=5');

    // Retry 2 after 10m backoff, retry 3 after 20m backoff, retry 4 capped at 3.
    const retry2FailAt = new Date(clock + 1 * MINUTE).toISOString();
    gateRuns = [{ id: 707, at: retry2FailAt, log: rate403Log(5) }];
    clock += 9 * MINUTE;
    runPass();
    expect(dispatches).toHaveLength(1);
    clock = Date.parse(retry2FailAt) + 10 * MINUTE;
    runPass();
    expect(dispatches).toHaveLength(2);

    const retry3FailAt = new Date(clock + 1 * MINUTE).toISOString();
    gateRuns = [{ id: 708, at: retry3FailAt, log: rate403Log(5) }];
    clock = Date.parse(retry3FailAt) + 20 * MINUTE;
    runPass();
    expect(dispatches).toHaveLength(3);

    const retry4FailAt = new Date(clock + 1 * MINUTE).toISOString();
    gateRuns = [{ id: 709, at: retry4FailAt, log: rate403Log(5) }];
    clock += 120 * MINUTE;
    runPass();
    expect(dispatches).toHaveLength(3);
    expect(
      record(5)?.actions.filter((one) => one.kind === 'retry-gate'),
    ).toHaveLength(3);
  });

  test.each([
    'head-moved',
    'live-hold-label',
    'live-queued-label',
    'held-by-decision',
    'non-landing-base',
    'damaged-retry-ledger',
    'concurrent-retry-race',
  ] as const)(
    'pre-write guard (%s) prevents writes on both retry-checks and retry-gate',
    (guard) => {
      const askedAt = new Date(clock).toISOString();
      const failedAt = new Date(clock + MINUTE).toISOString();
      const writes: string[] = [];

      const runner: Runner = (_command, args) => {
        const path = args.find((one) => one.startsWith('repos/')) ?? '';
        if (args.includes('graphql'))
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                repository: {
                  object: {
                    requestSuites: {
                      pageInfo: { hasPreviousPage: false },
                      nodes: [
                        {
                          databaseId: 20,
                          status: 'COMPLETED',
                          conclusion: 'FAILURE',
                          workflowRun: {
                            databaseId: 600,
                            createdAt: failedAt,
                            event: 'pull_request',
                            file: {
                              path: '.github/workflows/draft-checks.yml',
                            },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            }),
            stderr: '',
          };
        if (path.includes(`/commits/${HEAD}/check-runs?check_name=`))
          return {
            code: 0,
            stdout: JSON.stringify({ check_runs: [] }),
            stderr: '',
          };
        if (path.includes('/check-runs') && !path.includes('/annotations'))
          return {
            code: 0,
            stdout: JSON.stringify({
              check_runs: [
                {
                  id: 801,
                  name: 'Heavy suite',
                  status: 'completed',
                  conclusion: 'failure',
                  check_suite: { id: 20 },
                },
              ],
            }),
            stderr: '',
          };
        if (path.includes('/status'))
          return {
            code: 0,
            stdout: JSON.stringify({ statuses: [] }),
            stderr: '',
          };
        if (
          path.includes(
            `/actions/workflows/${PRODUCT.workflows.reviewGates}/runs?`,
          )
        )
          return {
            code: 0,
            stdout: JSON.stringify({
              workflow_runs: [
                {
                  id: 700,
                  status: 'completed',
                  conclusion: 'failure',
                  created_at: failedAt,
                  updated_at: failedAt,
                },
              ],
            }),
            stderr: '',
          };
        if (path.includes('/actions/runs/600/jobs?'))
          return {
            code: 0,
            stdout: JSON.stringify({
              total_count: 1,
              jobs: [
                {
                  id: 6001,
                  name: 'Heavy suite',
                  conclusion: 'failure',
                  completed_at: failedAt,
                  steps: oneFailedStep,
                },
              ],
            }),
            stderr: '',
          };
        if (path.includes('/actions/runs/700/jobs?'))
          return {
            code: 0,
            stdout: JSON.stringify({
              total_count: 1,
              jobs: [
                {
                  id: 7001,
                  name: 'Judge review gates',
                  conclusion: 'failure',
                  completed_at: failedAt,
                  steps: oneFailedStep,
                },
              ],
            }),
            stderr: '',
          };
        if (path.includes('/annotations'))
          return {
            code: 0,
            stdout: JSON.stringify([
              {
                annotation_level: 'failure',
                message: 'Process completed with exit code 1.',
              },
            ]),
            stderr: '',
          };
        if (path.includes('/actions/jobs/6001/logs')) {
          if (guard === 'concurrent-retry-race')
            recordRateLimitRetry(paths, 'checks:5', {
              head: HEAD,
              at: failedAt,
              expectedCount: 0,
              runId: 600,
            });
          return {
            code: 0,
            stdout:
              'gh: API rate limit exceeded for installation ID 111222. (HTTP 403)\n##[error]Process completed with exit code 1.\n',
            stderr: '',
          };
        }
        if (path.includes('/actions/jobs/7001/logs')) {
          if (guard === 'concurrent-retry-race')
            recordRateLimitRetry(paths, 'gate:5', {
              head: HEAD,
              at: failedAt,
              expectedCount: 0,
              runId: 700,
            });
          return {
            code: 0,
            stdout:
              '  PR: 5\nreview-gates-check: pulls/5: gh: API rate limit exceeded for installation ID 111222. (HTTP 403)\n##[error]Process completed with exit code 1.\n',
            stderr: '',
          };
        }
        if (args.includes('DELETE') || args.includes('POST')) {
          writes.push(args.join(' '));
          return { code: 0, stdout: '{}', stderr: '' };
        }
        return { code: 1, stdout: '', stderr: 'unexpected' };
      };

      const t = world();
      t.bodies.set(5, complete(['g5']));
      if (guard === 'head-moved') t.heads.set(5, sha('b'));
      if (guard === 'live-hold-label') t.labels.set(5, ['run-heavy', 'hold']);
      if (guard === 'live-queued-label')
        t.labels.set(5, ['run-heavy', 'queued']);
      if (guard === 'non-landing-base') t.bases.set(5, 'feature/other');

      seed({
        number: 5,
        labels: ['run-heavy'],
        fields: {
          headAt: askedAt,
          queueBlockers: ['gate'],
          checksReadAt: clock + 2 * MINUTE,
          requestedChecks: 'failure',
          ...(guard === 'held-by-decision' ? { closes: [4] } : {}),
        },
      });
      expect(
        recordEvent(paths, () => ({
          by: 'lead:00000000',
          op: 'set',
          subject: 'pr:5',
          fields: {
            checks_requested_head: HEAD,
            checks_requested_at: askedAt,
          },
        })).written,
      ).toBe(true);
      if (guard === 'held-by-decision') {
        expect(
          recordEvent(paths, () => ({
            by: 'collector:desk-issues',
            op: 'set',
            subject: 'issue:4',
            fields: { desk_handoff: 'needs the lead to land it' },
          })).written,
        ).toBe(true);
      }
      if (guard === 'damaged-retry-ledger') {
        writeFileSync(join(paths.root, 'rate-limit-retries.json'), '{damaged');
      }

      clock = Date.parse(failedAt) + 10 * MINUTE;
      prMoverPass({
        ...t.deps(),
        run: runner,
        checkRequest: checkRequestSettings,
      });
      expect(writes).toEqual([]);
      expect(
        record(5)?.actions.filter(
          (one) => one.kind === 'retry-checks' || one.kind === 'retry-gate',
        ),
      ).toEqual([]);
    },
  );

  test('retry-gate base guard rejects a non-landing base when only retry-gate is due', () => {
    const startIso = new Date(clock).toISOString();
    const failedAt = new Date(clock + MINUTE).toISOString();
    const dispatches: string[] = [];
    const runner: Runner = (_command, args) => {
      const path = args.find((one) => one.startsWith('repos/')) ?? '';
      if (path.includes(`/commits/${HEAD}/check-runs?check_name=`))
        return {
          code: 0,
          stdout: JSON.stringify({ check_runs: [] }),
          stderr: '',
        };
      if (
        path.includes(
          `/actions/workflows/${PRODUCT.workflows.reviewGates}/runs?`,
        )
      )
        return {
          code: 0,
          stdout: JSON.stringify({
            workflow_runs: [
              {
                id: 750,
                status: 'completed',
                conclusion: 'failure',
                created_at: failedAt,
                updated_at: failedAt,
              },
            ],
          }),
          stderr: '',
        };
      if (path.includes('/actions/runs/750/jobs?'))
        return {
          code: 0,
          stdout: JSON.stringify({
            total_count: 1,
            jobs: [
              {
                id: 7501,
                name: 'Judge review gates',
                conclusion: 'failure',
                completed_at: failedAt,
                steps: oneFailedStep,
              },
            ],
          }),
          stderr: '',
        };
      if (path.includes('/annotations'))
        return {
          code: 0,
          stdout: JSON.stringify([
            {
              annotation_level: 'failure',
              message: 'Process completed with exit code 1.',
            },
          ]),
          stderr: '',
        };
      if (path.includes('/actions/jobs/7501/logs'))
        return {
          code: 0,
          stdout:
            '  PR: 5\nreview-gates-check: pulls/5: gh: API rate limit exceeded for installation ID 998877. (HTTP 403)\n##[error]Process completed with exit code 1.\n',
          stderr: '',
        };
      if (args.includes('POST') && path.endsWith('/dispatches')) {
        dispatches.push(args.join(' '));
        return { code: 0, stdout: '{}', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };

    const t = world();
    t.bodies.set(5, complete(['g5']));
    t.bases.set(5, 'feature/other');
    seed({
      number: 5,
      draft: false,
      state: 'review',
      fields: {
        headAt: startIso,
        queueBlockers: ['gate'],
        headReviews: [
          {
            head: HEAD,
            reviewer: 'G5',
            word: 'APPROVE',
            at: startIso,
            id: 1,
          },
        ],
        g5Head: HEAD,
        g5Verdict: 'APPROVE',
      },
    });
    clock = Date.parse(failedAt) + 10 * MINUTE;
    prMoverPass({ ...t.deps(), run: runner, checkRequest: null });
    expect(t.reads).toContain('read 5');
    expect(dispatches).toEqual([]);
    expect(
      record(5)?.actions.filter((one) => one.kind === 'retry-gate'),
    ).toEqual([]);
  });

  test('retry-gate reaches a PR past 10 newer other-PR failures across passes via cached judgements, and fails closed on a newer unreadable run', () => {
    const startIso = new Date(clock).toISOString();
    const dispatches: string[] = [];
    const jobReads: number[] = [];
    let gateRuns: { id: number; at: string; log: string | null }[] = [];

    const makeRun = (): Runner => (_command, args) => {
      const path = args.find((one) => one.startsWith('repos/')) ?? '';
      if (path.includes(`/commits/${HEAD}/check-runs?check_name=`))
        return {
          code: 0,
          stdout: JSON.stringify({ check_runs: [] }),
          stderr: '',
        };
      if (
        path.includes(
          `/actions/workflows/${PRODUCT.workflows.reviewGates}/runs?`,
        )
      )
        return {
          code: 0,
          stdout: JSON.stringify({
            workflow_runs: gateRuns.map((one) => ({
              id: one.id,
              status: 'completed',
              conclusion: 'failure',
              created_at: one.at,
              updated_at: one.at,
            })),
          }),
          stderr: '',
        };
      const jobsMatch = /actions\/runs\/(\d+)\/jobs\?/.exec(path);
      if (jobsMatch) {
        const runId = Number(jobsMatch[1]);
        jobReads.push(runId);
        const found = gateRuns.find((one) => one.id === runId);
        if (!found || found.log === null)
          return { code: 1, stdout: '', stderr: 'HTTP 502' };
        return {
          code: 0,
          stdout: JSON.stringify({
            total_count: 1,
            jobs: [
              {
                id: found.id * 10 + 1,
                name: 'Judge review gates',
                conclusion: 'failure',
                completed_at: found.at,
                steps: oneFailedStep,
              },
            ],
          }),
          stderr: '',
        };
      }
      if (path.includes('/annotations'))
        return {
          code: 0,
          stdout: JSON.stringify([
            {
              annotation_level: 'failure',
              message: 'Process completed with exit code 1.',
            },
          ]),
          stderr: '',
        };
      const logMatch = /actions\/jobs\/(\d+)\/logs$/.exec(path);
      if (logMatch) {
        const runId = Math.floor(Number(logMatch[1]) / 10);
        const found = gateRuns.find((one) => one.id === runId);
        if (!found || found.log === null)
          return { code: 1, stdout: '', stderr: 'HTTP 502' };
        return { code: 0, stdout: found.log, stderr: '' };
      }
      if (args.includes('POST') && path.endsWith('/dispatches')) {
        dispatches.push(args.join(' '));
        return { code: 0, stdout: '{}', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };

    const t = world();
    t.bodies.set(5, complete(['g5']));
    seed({
      number: 5,
      draft: false,
      state: 'review',
      fields: {
        headAt: startIso,
        queueBlockers: ['gate'],
        headReviews: [
          {
            head: HEAD,
            reviewer: 'G5',
            word: 'APPROVE',
            at: startIso,
            id: 1,
          },
        ],
        g5Head: HEAD,
        g5Verdict: 'APPROVE',
      },
    });
    const runPass = () =>
      prMoverPass({ ...t.deps(), run: makeRun(), checkRequest: null });
    const rate403Log = (prNum: number) =>
      `  PR: ${prNum}\nreview-gates-check: pulls/${prNum}: gh: API rate limit exceeded for installation ID 998877. (HTTP 403)\n##[error]Process completed with exit code 1.\n`;

    // 1. Newest run is unreadable (HTTP 502) while an older run is PR #5's 403 ->
    //    must stop fail-closed and NOT dispatch on the older run.
    gateRuns = [
      { id: 951, at: new Date(clock + 2 * MINUTE).toISOString(), log: null },
      {
        id: 950,
        at: new Date(clock + 1 * MINUTE).toISOString(),
        log: rate403Log(5),
      },
    ];
    clock += 10 * MINUTE;
    runPass();
    expect(dispatches).toEqual([]);
    expect(jobReads).toEqual([951]);

    // 2. 12 newer failed runs of other PRs ahead of PR #5's 403 run:
    //    Pass 1 judges and caches the first 10 uncached runs; Pass 2 reuses the
    //    cache for those 10, judges the remaining 3, and dispatches PR #5.
    jobReads.length = 0;
    const baseAt = clock + MINUTE;
    gateRuns = [
      ...Array.from({ length: 12 }, (_, idx) => ({
        id: 980 - idx,
        at: new Date(baseAt + (13 - idx) * 1000).toISOString(),
        log: rate403Log(100 + idx),
      })),
      {
        id: 960,
        at: new Date(baseAt).toISOString(),
        log: rate403Log(5),
      },
    ];
    clock = baseAt + 6 * MINUTE;
    runPass();
    expect(dispatches).toEqual([]);
    expect(jobReads).toHaveLength(10);

    jobReads.length = 0;
    clock += 5 * MINUTE;
    runPass();
    expect(jobReads).toEqual([970, 969, 960]);
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]).toContain('inputs[pr]=5');
  });
});
