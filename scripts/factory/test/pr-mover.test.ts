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
import { PRODUCT_REPO, PROJECT, SEATS } from '../project.ts';
import {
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
  type AskResult,
  type ListedSession,
  type MoverDeps,
  type RouteDeps,
} from '../pr-mover.ts';
import type { RecoveryTarget } from '../pr-recovery.ts';
import { selfCheckTemplate } from '../review-checklist.ts';
import {
  readReviews,
  REVIEW_QUEUE_BUSY,
  REVIEW_ROLLOUT,
  type ReadyPulls,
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
  const asks: string[] = [];
  const reads: string[] = [];
  const writes: string[] = [];
  const out: string[] = [];
  const rows: ReviewActivity[] = [];
  const w = {
    bodies,
    heads,
    bases,
    asks,
    reads,
    writes,
    out,
    rows,
    green: true,
    samePatch: false,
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
  const pulls = (run: Runner): ReadyPulls => ({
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
    ...(w.route ? { route: w.route } : {}),
  });
  const t = Object.assign(w, { pulls, pass: () => prMoverPass(deps()) });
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
    expect(record(5)!.actions.map((one) => one.result)).toEqual(
      Array(ASK_ATTEMPTS).fill('error'),
    );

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
    expect(record(6)!.actions).toMatchObject([
      { kind: 'ask', result: 'refused' },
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
    const r = {
      listing: live as ListedSession[] | null,
      told: true,
      result: true as boolean | null,
      targets: [] as RecoveryTarget[],
      messages: [] as string[],
      log: [] as string[],
    };
    t.route = {
      lead: LEAD,
      sessions: () => r.listing,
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

  test('a live owner the check-in found silent is past its deadline already: its fix goes to a seat at once', () => {
    const t = world();
    issue();
    pull();
    const r = routed(t);
    t.route = { ...t.route!, silent: () => new Set([OWNER]) };
    expect(t.pass()).toEqual([]);
    expect(r.log).toEqual(['tell a1b2c3d4 STOP', 'recover takeover']);
    expect(record(5)!.actions.map((one) => one.kind)).toEqual(['handoff']);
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
    expect(
      other
        .pass()
        .filter(
          (one) => one.includes('pr:6') && !one.includes('self-check pr'),
        ),
    ).toEqual([]);
    expect(record(6)!.actions.map((one) => one.kind)).toEqual(['tell']);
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
    expect(Object.values(file.hours)).toEqual([{ passes: 2, requests: 3 }]);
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

  test('an action is recorded before it is taken, and one that never finished is not taken again', () => {
    const t = world();
    t.bodies.set(5, complete(['g5']));
    seed({ number: 5 });
    settle(t);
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
    // A pass that stopped mid-ask left no result: never asked again.
    const file = readMoverFile(paths).file;
    delete file.prs['5']!.actions[0]!.result;
    writeFileSync(join(paths.root, 'pr-mover.json'), JSON.stringify(file));
    t.answer = () => ({ code: 0, out: [], err: [] });
    clock += ASK_RETRY_MS;
    t.pass();
    expect(t.asks).toEqual(['5 a']);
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
    /** A ready pull request rather than a draft. */
    ready?: boolean;
    /** More collected fields (a verdict, the issues it names). */
    fields?: Record<string, unknown>;
    /** Its record in pr-mover.json, in place of a settled review-owed one. */
    record?: Record<string, unknown>;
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
    { shared = false, readChecks = false, issues = [] as number[] } = {},
  ) {
    const root = testTempDir('pr-mover-cli-');
    const product = join(root, 'product');
    const config = parse(defaultProjectYaml()) as {
      project: { team: string };
      factory: { repo: string };
      ops: { scheduled: unknown[]; watchProbes: unknown[] };
    };
    config.ops = { scheduled: [], watchProbes: [] };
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
    const replies: Record<string, unknown> = {};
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
      const { number, body, role = 'platform', ready = false } = draft;
      // What the GitHub collector saw: a draft of a builder's.
      recordEvent(
        home,
        () => ({
          by: 'collector:github',
          op: 'set',
          subject: `pr:${number}`,
          state: ready ? 'review' : 'draft',
          sha: HEAD,
          fields: {
            labels: [],
            draft: !ready,
            foreign_head: false,
            branch: branchOf(draft),
            owner: PLATFORM,
            owner_role: role,
            ...draft.fields,
          },
        }),
        { now: () => new Date(at - 30 * MINUTE) },
      );
      records[number] = draft.record ?? {
        head: HEAD,
        headSince: since,
        state: 'review-owed',
        since,
        owner: 'factory',
        actions: [],
      };
      delivered[`${repo}#${number}`] = {
        head: HEAD,
        owner: PLATFORM,
        result: 'green',
      };
      replies[`repos/${repo}/pulls/${number}`] = {
        number,
        state: 'open',
        draft: !ready,
        body,
        labels: [],
        head: { sha: HEAD, ref: branchOf(draft), repo: { full_name: repo } },
        base: { ref: 'main', sha: sha('0'), repo: { full_name: repo } },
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
    { id: ${JSON.stringify(LEAD)}, status: 'idle', labels: { team: ${JSON.stringify(config.project.team)} } },
    { id: ${JSON.stringify(PLATFORM)}, status: 'idle', labels: { team: ${JSON.stringify(config.project.team)}, role: 'platform' } },
  ]));
} else if (args[0] === 'send') {
  fs.appendFileSync(${JSON.stringify(sends)}, args[1] + ' ' + args[2] + '\\n');
}
`,
    );
    const tick = () =>
      spawnSync(
        process.execPath,
        [
          '--experimental-strip-types',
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
  test("a CHANGES fix past its live owner's deadline is taken from it for an idle seat: the owner is told to stop first, then the hand-off is recorded", () => {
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
          ready: true,
          fields: { headReviews: [verdict], refs: ['issue:5'] },
          // Its owner had 30 minutes, then a deadline that has passed.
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
    const first = t.tick();
    expect(first.stdout).toContain(
      `pr-mover: handed the g5 fix of ${PRODUCT_REPO}#5 at ${HEAD} to a builder seat from its live owner: done`,
    );
    const sends = t.read('paseo-sends.log').trim().split('\n');
    expect(sends).toHaveLength(1);
    expect(sends[0]).toContain(
      `${PLATFORM} STOP: https://github.com/${PRODUCT_REPO}/pull/5 at ${HEAD} goes to another builder seat to fix the G5 CHANGES`,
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
      ['deadline', 'done'],
      ['handoff', 'done'],
    ]);
    // The next tick takes nothing again.
    const second = t.tick();
    expect(second.stdout).not.toContain('pr-mover: handed');
    expect(t.read('paseo-sends.log').trim().split('\n')).toHaveLength(1);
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
