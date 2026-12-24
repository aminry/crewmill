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
import { PRODUCT_REPO } from '../project.ts';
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
  stalledTried,
  type ActionResult,
  type AskResult,
  type MoverAction,
  type MoverDeps,
} from '../pr-mover.ts';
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

  test('what was tried, once no action is left', () => {
    const at = '2026-12-24T10:00:00.000Z';
    const ask = (result?: ActionResult): MoverAction => ({
      kind: 'ask',
      at,
      ...(result ? { result } : {}),
    });
    const tell: MoverAction = { kind: 'tell', at, result: 'done' };
    const owed = (actions: MoverAction[], extra = {}) =>
      stalledTried({ state: 'review-owed', actions, ...extra }, true);
    expect(owed([])).toBeUndefined();
    expect(owed([ask()])).toBeUndefined();
    expect(owed([ask('error')])).toBeUndefined();
    expect(owed([ask('lost'), ask('error')])).toBeUndefined();
    expect(owed([ask('error'), ask('lost'), ask('error')])).toBe(
      'ask:error(2),ask:lost',
    );
    expect(owed([ask('none-owed')])).toBe('ask:none-owed');
    expect(owed([ask('done')])).toBe('ask:done');
    expect(owed([ask('refused')], { skip: 'base' })).toBeUndefined();
    expect(
      stalledTried({ state: 'review-owed', actions: [ask('refused')] }, false),
    ).toBeUndefined();
    const blocked = (actions: MoverAction[]) =>
      stalledTried({ state: 'review-blocked', actions }, true);
    expect(blocked([])).toBeUndefined();
    expect(blocked([tell])).toBe('tell:done');
    expect(blocked([tell, ask('error')])).toBeUndefined();
    expect(blocked([{ kind: 'head-line', at, result: 'error' }, tell])).toBe(
      'head-line:error,tell:done',
    );
    for (const state of [
      'draft-red',
      'in-review',
      'changes',
      'approved-dirty',
      'approved-waiting',
    ] as const)
      expect(
        stalledTried({ state, actions: [ask('refused'), tell] }, true),
      ).toBeUndefined();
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
      `pr-mover: the owed review ask of ${PRODUCT_REPO}#5 at ${HEAD} was cut off with no review row; it is lost and asked again`,
    );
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
    /** What an earlier pass left in its pr-mover.json record. */
    record?: (at: number) => Record<string, unknown>;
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
    { shared = false, readChecks = false } = {},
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
    for (const draft of drafts) {
      const { number, body, role = 'platform' } = draft;
      // What the GitHub collector saw: a draft of a builder's.
      recordEvent(
        home,
        () => ({
          by: 'collector:github',
          op: 'set',
          subject: `pr:${number}`,
          state: 'draft',
          sha: HEAD,
          fields: {
            labels: [],
            draft: true,
            foreign_head: false,
            branch: branchOf(draft),
            owner: PLATFORM,
            owner_role: role,
          },
        }),
        { now: () => new Date(at - 30 * MINUTE) },
      );
      records[number] = {
        head: HEAD,
        headSince: since,
        state: 'review-owed',
        since,
        owner: 'factory',
        actions: [],
        ...draft.record?.(at),
      };
      delivered[`${repo}#${number}`] = {
        head: HEAD,
        owner: PLATFORM,
        result: 'green',
      };
      replies[`repos/${repo}/pulls/${number}`] = {
        number,
        state: 'open',
        draft: true,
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
    { id: ${JSON.stringify(LEAD)}, labels: { team: ${JSON.stringify(config.project.team)} } },
    { id: ${JSON.stringify(PLATFORM)}, labels: { team: ${JSON.stringify(config.project.team)}, role: 'platform' } },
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
    return { root, home, tick, read, repo };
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
  test('a draft whose owed review was refused, with no action left, tells the lead once as a decision', () => {
    const iso = (ms: number) => new Date(ms).toISOString();
    const t = installation([
      {
        number: 5,
        body: `Refs: issue 4\n\n${complete(['g5'])}`,
        record: (at) => ({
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
        }),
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
    const t = installation([
      {
        number: 5,
        body: `Refs: issue 4\n\n${complete(['g5'])}`,
        record: (at) => ({
          actions: [
            {
              kind: 'ask',
              at: new Date(at - 15 * MINUTE).toISOString(),
              gates: ['g5'],
            },
          ],
        }),
      },
    ]);
    const tick = t.tick();
    expect(tick.stdout).toContain(
      `pr-mover: the owed review ask of ${PRODUCT_REPO}#5 at ${HEAD} was cut off with no review row; it is lost and asked again`,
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
