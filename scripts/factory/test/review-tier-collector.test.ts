import { measurePull } from '../pull-size.ts';
import { REVIEW_POLICY } from '../project.ts';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { collect, type Collector, type Observation } from '../collect.ts';
import {
  REVIEW_TIER_RULE,
  reviewTierCollector,
  TIER_READS_PER_PASS,
  TIER_RETRY_MS,
  type ReadFilesTier,
} from '../collectors/review-tier.ts';
import { factoryPaths, type Paths } from '../log.ts';
import { G6_APPROVAL, PRODUCT, PRODUCT_REPO } from '../project.ts';
import { compiledReviewPolicy } from '../review-policy.ts';
import type { ProjectFile, ReviewPolicy } from '../project-types.ts';
import {
  enqueueReview,
  queueOverdueReviews,
  READY_READS,
  READY_RECHECK_MS,
  readReviews,
  requestTier,
  withReviews,
} from '../review-request.ts';
import {
  settingsReads,
  policy as committedPolicy,
  HEAD as settingsHead,
} from './review-settings-fixture.ts';
import { FACTORY } from '../project.ts';
import {
  readFilesTier,
  guardedPathOf,
  HeadMoved,
} from '../review-tier-read.ts';
import { readStoredTier, type TierResult } from '../review-tier.ts';
import { readyPulls } from '../ready-pulls.ts';
import { kindLines, onlyKinds } from '../watch-notify.ts';
import type { RunResult, Runner } from '../runner.ts';
import { current } from '../state.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

test('factory review tier proves settings against its own default branch only', () => {
  const original = PRODUCT.base;
  try {
    PRODUCT.base = 'product-branch';
    const repo = FACTORY.repo;
    const target = settingsReads(repo, FACTORY.base);
    expect(
      readFilesTier(target.run, repo, 13, settingsHead, committedPolicy).tier,
    ).toBeLessThan(3);
    expect(target.calls).toContain(
      'compare/' + FACTORY.base + '...' + settingsHead,
    );
    const other = settingsReads(repo, PRODUCT.base);
    expect(
      readFilesTier(other.run, repo, 13, settingsHead, committedPolicy).tier,
    ).toBe(3);
    expect(other.calls.some((path) => path.startsWith('compare/'))).toBe(false);
  } finally {
    PRODUCT.base = original;
  }
});

const sha = (digit: string) => digit.repeat(40);
const deep: TierResult = {
  tier: 3,
  reasons: ['1500 changed lines (over 1000)'],
};
const light: TierResult = {
  tier: 1,
  reasons: ['3 changed lines in 1 files, nothing guarded'],
};

let paths: Paths;
let clock: number;
let rate = 5000;
beforeEach(() => {
  paths = factoryPaths({ FACTORY_HOME: testTempDir('review-tier-') });
  clock = Date.parse('2026-12-17T10:00:00Z');
  rate = 5000;
  api = undefined;
});

/** What GitHub answers for a `repos/...` path, when a test wants real file reads. */
let api: ((path: string) => unknown) | undefined;
const run: Runner = (_command, args): RunResult =>
  api && args[1]?.startsWith('repos/')
    ? { code: 0, stdout: JSON.stringify(api(args[1])), stderr: '' }
    : args[1] === 'rate_limit'
      ? {
          code: 0,
          stdout: JSON.stringify({
            resources: {
              core: { limit: 5000, remaining: rate },
              graphql: { limit: 5000, remaining: rate },
            },
          }),
          stderr: '',
        }
      : { code: 1, stdout: '', stderr: 'no tool in tests' };

const pass = (collectors: Collector[]) =>
  collect(collectors, {
    paths,
    run,
    env: {},
    now: () => new Date((clock += 60_000)),
  });

/** What the GitHub collector would have put in the state for these pull requests. */
function seed(
  ...pulls: {
    number: number;
    head: string;
    state?: string;
    labels?: string[];
    foreign?: boolean;
  }[]
) {
  const github: Collector = {
    name: 'github',
    collect: () => ({
      observations: pulls.map(
        ({ number, head, state, labels, foreign }): Observation => ({
          subject: `pr:${number}`,
          state: state ?? 'review',
          sha: head,
          fields: {
            mergeable: 'MERGEABLE',
            labels: labels ?? [],
            foreign_head: foreign ?? false,
          },
        }),
      ),
    }),
  };
  pass([github]);
}

const tierOf = (number: number) =>
  readStoredTier(current(paths).subjects[`pr:${number}`]?.fields.reviewTier);

function reader(results: Record<string, TierResult | 'fails'>) {
  const reads: string[] = [];
  const read: ReadFilesTier = (_run, repo, number, head) => {
    reads.push(`${repo}#${number}@${head.slice(0, 1)}`);
    const result = results[`${number}${head.slice(0, 1)}`];
    if (!result || result === 'fails') throw new Error('unreadable');
    return result;
  };
  return { read, reads };
}

test('a head gets its tier and reasons in the pull request facts, read once', () => {
  seed({ number: 5, head: sha('a') });
  const { read, reads } = reader({ '5a': deep });
  const collector = reviewTierCollector(read);
  const [report] = pass([collector]);
  expect(report?.ok).toBe(true);
  expect(tierOf(5)).toEqual({ ...deep, head: sha('a') });
  expect(reads).toEqual([`${PRODUCT_REPO}#5@a`]);
  // Nothing moved: no read, no new event.
  const [quiet] = pass([collector]);
  expect(reads).toHaveLength(1);
  expect(quiet?.events).toBe(0);
});

test('a smaller later head keeps the higher tier, and a bigger one raises it', () => {
  seed({ number: 5, head: sha('a') });
  const { read } = reader({ '5a': deep, '5b': light, '5c': deep });
  const collector = reviewTierCollector(read);
  pass([collector]);
  seed({ number: 5, head: sha('b') });
  pass([collector]);
  expect(tierOf(5)).toEqual({ ...deep, head: sha('a') });

  // From light to deep on a pull request that began light.
  seed({ number: 6, head: sha('b') });
  const second = reader({ '6b': light, '6c': deep });
  const other = reviewTierCollector(second.read);
  pass([other]);
  expect(tierOf(6)?.tier).toBe(1);
  seed({ number: 6, head: sha('c') });
  pass([other]);
  expect(tierOf(6)).toEqual({ ...deep, head: sha('c') });
});

test('a label that asks for G6 raises the tier without another read, also when the files cannot be read', () => {
  seed({ number: 5, head: sha('a') }, { number: 6, head: sha('a') });
  const { read, reads } = reader({ '5a': light, '6a': 'fails' });
  const collector = reviewTierCollector(read);
  pass([collector]);
  expect(tierOf(5)?.tier).toBe(1);
  expect(tierOf(6)).toBeUndefined();
  const before = reads.length;

  seed(
    { number: 5, head: sha('a'), labels: [PRODUCT.labels.needsG6] },
    { number: 6, head: sha('a'), labels: [`${PRODUCT.labels.risk}billing`] },
  );
  pass([collector]);
  expect(reads).toHaveLength(before);
  expect(tierOf(5)).toEqual({
    tier: 3,
    reasons: ['needs-g6 or risk label'],
    head: sha('a'),
  });
  expect(tierOf(6)?.tier).toBe(3);

  // Taking the label off does not lower it.
  seed({ number: 5, head: sha('a'), labels: [] });
  pass([collector]);
  expect(tierOf(5)?.tier).toBe(3);
});

test('a failed read is tried again after a while, not on every pass', () => {
  seed({ number: 5, head: sha('a') });
  let fails = true;
  const reads: number[] = [];
  const collector = reviewTierCollector(() => {
    reads.push(clock);
    if (fails) throw new Error('unreadable');
    return light;
  });
  pass([collector]);
  pass([collector]);
  expect(reads).toHaveLength(1);
  expect(tierOf(5)).toBeUndefined();
  clock += TIER_RETRY_MS;
  fails = false;
  pass([collector]);
  expect(reads).toHaveLength(2);
  expect(tierOf(5)?.tier).toBe(1);
});

test('only open pull requests of the repository itself are read, and a first run reads a few a pass', () => {
  const heads = Array.from({ length: TIER_READS_PER_PASS + 3 }, (_, i) => ({
    number: 100 + i,
    head: sha('a'),
  }));
  seed(
    ...heads,
    { number: 20, head: sha('a'), state: 'draft' },
    { number: 21, head: sha('a'), foreign: true },
    { number: 22, head: sha('a'), state: 'landed' },
    { number: 23, head: sha('a'), state: 'closed' },
  );
  const reads: number[] = [];
  const collector = reviewTierCollector((_run, _repo, number) => {
    reads.push(number);
    return light;
  });
  pass([collector]);
  expect(reads).toHaveLength(TIER_READS_PER_PASS);
  pass([collector]);
  expect(reads).toHaveLength(TIER_READS_PER_PASS + 3 + 1);
  // A draft is read; a fork, a landed and a closed pull request are not.
  expect(reads).toContain(20);
  expect(reads).not.toContain(21);
  expect(reads).not.toContain(22);
  expect(reads).not.toContain(23);
  expect(tierOf(21)).toBeUndefined();
});

test('a pass below the rate floor reads nothing and says so, and the cache follows the rules version', () => {
  seed({ number: 5, head: sha('a') });
  const { read, reads } = reader({ '5a': light });
  const collector = reviewTierCollector(read);
  rate = 100;
  const [skipped] = pass([collector]);
  expect(reads).toEqual([]);
  expect(skipped?.ok).toBe(false);
  expect(skipped?.error).toMatch(/skipped/);
  rate = 5000;
  pass([collector]);
  expect(reads).toHaveLength(1);
  const cache = JSON.parse(
    readFileSync(join(paths.root, 'review-tier-cache.json'), 'utf8'),
  ) as { rule: number };
  expect(cache.rule).toBe(REVIEW_TIER_RULE);
});

test('a quick request takes the ledger tier and the labels and reads no files', () => {
  seed({ number: 5, head: sha('a') });
  pass([reviewTierCollector(() => deep)]);
  const calls: string[] = [];
  const quiet: Runner = (command, args) => {
    calls.push([command, ...args].join(' '));
    return { code: 1, stdout: '', stderr: 'no tool in tests' };
  };
  // A later head of the same pull request: the ledger's tier is the floor.
  expect(
    requestTier(paths, quiet, PRODUCT_REPO, 5, sha('b'), [], false),
  ).toEqual({ ...deep, head: sha('a') });
  // A pull request the ledger does not know is deep by its label alone.
  expect(
    requestTier(
      paths,
      quiet,
      PRODUCT_REPO,
      9,
      sha('b'),
      [PRODUCT.labels.needsG6],
      false,
    ),
  ).toEqual({ tier: 3, reasons: ['needs-g6 or risk label'], head: sha('b') });
  expect(
    requestTier(paths, quiet, PRODUCT_REPO, 9, sha('b'), [], false),
  ).toBeUndefined();
  expect(calls).toEqual([]);
});

test('files read while the head moved are not kept under the head the state names', () => {
  seed({ number: 5, head: sha('a') });
  const big = [
    { filename: 'src/a.ts', additions: 2000, deletions: 0, patch: '' },
  ];
  let liveHead = sha('b');
  api = (path) =>
    path.includes('/files?') ? big : { head: { sha: liveHead } };
  const collector = reviewTierCollector(undefined, undefined, { lines: 100 });
  // The state names the older head; the files endpoint already answers for the newer one.
  const [moved] = pass([collector]);
  expect(tierOf(5)).toBeUndefined();
  expect(
    JSON.parse(readFileSync(join(paths.root, 'review-tier-cache.json'), 'utf8'))
      .prs[5],
  ).not.toHaveProperty('size');
  // Not a failure of the source, and not penalised: it is read again at once.
  expect(moved?.ok).toBe(true);
  liveHead = sha('a');
  pass([collector]);
  expect(tierOf(5)).toMatchObject({ tier: 3, head: sha('a') });
});

test('reads that fail show in the collector heartbeat, so a broken source is seen', () => {
  seed({ number: 5, head: sha('a') }, { number: 6, head: sha('a') });
  const [report] = pass([
    reviewTierCollector((_run, _repo, number) => {
      if (number === 5) throw new Error('product script failed');
      return light;
    }),
  ]);
  expect(report?.ok).toBe(false);
  expect(report?.error).toBe(
    'review tier: 1 of 2 open heads have no tier (their reads failed)',
  );
  expect(tierOf(6)?.tier).toBe(1);
});

test('a pull request in a train is not read, and keeps its cache', () => {
  seed({ number: 5, head: sha('a') });
  const { read, reads } = reader({ '5a': deep });
  const collector = reviewTierCollector(read);
  pass([collector]);
  seed({ number: 5, head: sha('a'), state: 'in-train' });
  pass([collector]);
  // Back in review on the same head: no second read.
  seed({ number: 5, head: sha('a'), state: 'review' });
  pass([collector]);
  expect(reads).toHaveLength(1);
});

test.each([
  ['CONFLICTING', 'Merge the base first'],
  ['UNKNOWN', ''],
  ['MERGEABLE', ''],
])(
  'automatic requests use the collected %s state for both watch lines',
  (mergeable, message) => {
    seed({ number: 5, head: sha('a') });
    const state = current(paths);
    state.subjects['pr:5']!.fields.mergeable = mergeable;
    const errors: string[] = [];
    const read = vi.fn(() => ({ head: sha('a'), body: '', branch: 'b' }));
    queueOverdueReviews(
      paths,
      state,
      [
        `ACTION review-ready pr:5 g5:${sha('a')} 12`,
        `ACTION review-waiting pr:5 g5:${sha('a')} 121`,
      ],
      new Date(clock),
      (text) => errors.push(text),
      {
        read,
        green: () => true,
        write: () => true,
        samePatch: () => true,
        baseMergesOnly: () => false,
      },
    );
    expect(readReviews(paths)).toHaveLength(mergeable === 'MERGEABLE' ? 1 : 0);
    if (message) {
      expect(errors.join(' ')).toContain(message);
      expect(read).not.toHaveBeenCalled();
    }
  },
);

test.each(['UNKNOWN', undefined])(
  'a watch waits at most ten minutes on %s, then queues the eligible gates with one information line',
  (mergeable) => {
    seed({ number: 5, head: sha('a') });
    const state = current(paths);
    state.subjects['pr:5']!.fields.mergeable = mergeable;
    const output: string[] = [];
    const run = (minutes: number) =>
      queueOverdueReviews(
        paths,
        state,
        ['g5', 'g6'].map(
          (gate) => `ACTION review-waiting pr:5 ${gate}:${sha('a')} 121`,
        ),
        new Date(clock + minutes * 60000),
        (line) => output.push(line),
      );
    run(0);
    run(9);
    expect(readReviews(paths)).toEqual([]);
    expect(output).toEqual([]);
    run(10);
    run(11);
    expect(readReviews(paths).map((r) => r.reviewer)).toEqual(['g5', 'g6']);
    expect(output).toEqual([
      expect.stringContaining('could not confirm mergeability'),
    ]);
    expect(state.subjects['pr:5']!.fields.mergeable).toBe(mergeable);
  },
);

test('a skipped collector at the rate floor cannot reuse a clean observation', () => {
  seed({ number: 5, head: sha('a') });
  const state = current(paths);
  state.collectors.github!.ok = false;
  const out: string[] = [];
  queueOverdueReviews(
    paths,
    state,
    [`ACTION review-waiting pr:5 g5:${sha('a')} 121`],
    new Date(clock),
    (text) => out.push(text),
  );
  expect(readReviews(paths)).toEqual([]);
  expect(out).toEqual([]);
  queueOverdueReviews(
    paths,
    state,
    [`ACTION review-waiting pr:5 g5:${sha('a')} 131`],
    new Date(clock + 10 * 60_000),
    (text) => out.push(text),
  );
  expect(readReviews(paths)).toHaveLength(1);
  expect(out).toEqual([
    expect.stringContaining('could not confirm mergeability'),
  ]);
});

test('an overdue review takes the ledger tier with no read, and one already asked is left alone', () => {
  seed(
    { number: 5, head: sha('a') },
    { number: 6, head: sha('a'), foreign: true },
  );
  pass([reviewTierCollector(() => deep)]);
  const state = current(paths);
  const line = (number: number, who: string) =>
    `ACTION review-waiting pr:${number} ${who}:${sha('a')} 121`;
  const left = queueOverdueReviews(
    paths,
    state,
    [line(5, 'g5'), line(6, 'g5'), 'ACTION red-main main 3'],
    new Date(clock),
    (text) => {
      throw new Error(text);
    },
  );
  // The overdue lines are consumed; other lines are left to notify.
  expect(left).toEqual(['ACTION red-main main 3']);
  const rows = readReviews(paths);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    repo: PRODUCT_REPO,
    number: 5,
    reviewer: 'g5',
    head: sha('a'),
    tier: { ...deep, head: sha('a') },
  });
  // The same line again queues nothing more.
  queueOverdueReviews(paths, state, [line(5, 'g5')], new Date(clock), () => {
    throw new Error('unexpected');
  });
  expect(readReviews(paths)).toHaveLength(1);
});

test('under a check request an overdue review waits for the requested checks to pass', () => {
  seed({ number: 5, head: sha('a') });
  const settings = {
    kind: 'label' as const,
    label: 'run-heavy',
    checks: ['Heavy suite'],
  };
  const line = `ACTION review-waiting pr:5 g5:${sha('a')} 121`;
  const fail = (text: string) => {
    throw new Error(text);
  };
  const state = current(paths);
  const fields = state.subjects['pr:5']!.fields;
  queueOverdueReviews(
    paths,
    state,
    [line],
    new Date(clock),
    fail,
    undefined,
    settings,
  );
  expect(readReviews(paths)).toEqual([]);
  fields.checks_requested_head = sha('a');
  fields.requestedChecks = 'pending';
  queueOverdueReviews(
    paths,
    state,
    [line],
    new Date(clock),
    fail,
    undefined,
    settings,
  );
  expect(readReviews(paths)).toEqual([]);
  fields.requestedChecks = 'success';
  queueOverdueReviews(
    paths,
    state,
    [line],
    new Date(clock),
    fail,
    undefined,
    settings,
  );
  expect(readReviews(paths)).toHaveLength(1);
});

describe('a ready head the owner did not ask a review for (owner, 2026-12-22)', () => {
  const complete = (head: string) =>
    [
      '## Proof plan',
      '',
      '## Self-check',
      '',
      `Head: ${head}`,
      '',
      ...[
        'g5-criteria',
        'g5-proof-plan',
        'g5-defects',
        'g5-assertions',
        'g5-caps',
        'g5-checks',
      ].map((id) => `- ${id}: checked`),
    ].join('\n');
  const ready = (number: number, age = 12) =>
    `ACTION review-ready pr:${number} g5:${sha('a')} ${age}`;
  function run(
    body: string,
    write = true,
    {
      green = true,
      same = true,
      merges = false,
      labels = [],
      age = 12,
    }: {
      green?: boolean;
      same?: boolean;
      merges?: boolean;
      labels?: string[];
      age?: number;
    } = {},
  ) {
    seed({ number: 5, head: sha('a'), labels });
    pass([reviewTierCollector(() => deep)]);
    // Each call is a head the pass has not seen before.
    rmSync(join(paths.root, 'review-ready.json'), { force: true });
    const bodies: string[] = [];
    let held = body;
    const left = queueOverdueReviews(
      paths,
      current(paths),
      [ready(5, age)],
      new Date(clock),
      () => {},
      {
        read: () => ({ body: held, head: sha('a'), branch: 'b' }),
        write: (_number, next) => {
          bodies.push(next);
          if (write) held = next;
          return write;
        },
        green: () => green,
        samePatch: () => same,
        baseMergesOnly: () => merges,
      },
    );
    return { left, bodies, rows: readReviews(paths) };
  }

  test('a complete Self-check is asked at once', () => {
    const { left, bodies, rows } = run(complete(sha('a')));
    expect(left).toEqual([]);
    expect(bodies).toEqual([]);
    expect(rows).toMatchObject([{ number: 5, reviewer: 'g5', head: sha('a') }]);
  });

  test('a stale head line is written, then the review is asked', () => {
    // #9799, #9801 and #9807 waited two hours for this.
    const stale = run(complete(sha('b')));
    expect(stale.bodies).toEqual([complete(sha('a'))]);
    expect(stale.rows).toHaveLength(1);
  });

  test('a missing head line is written after the heading, then the review is asked', () => {
    const missing = run(
      complete(sha('a')).replace(`Head: ${sha('a')}\n\n`, ''),
    );
    expect(missing.bodies[0]).toContain(`## Self-check\n\nHead: ${sha('a')}`);
    expect(missing.rows).toHaveLength(1);
  });

  test('more missing than the head line, or a failed write, tells the owner and asks nothing', () => {
    const items = run(complete(sha('b')).replace('- g5-caps: checked\n', ''));
    expect(items.bodies).toEqual([]);
    expect(items.rows).toEqual([]);
    expect(items.left).toEqual([
      `ACTION review-self-check pr:5 g5:${sha('a')} head-line,g5-caps`,
    ]);
    expect(run('No self-check here').left).toEqual([
      `ACTION review-self-check pr:5 g5:${sha('a')} section`,
    ]);
    const refused = run(complete(sha('b')), false);
    expect(refused.rows).toEqual([]);
    expect(refused.left).toEqual([
      `ACTION review-self-check pr:5 g5:${sha('a')} head-line`,
    ]);
  });

  test('a head whose Draft checks have not passed waits, telling nobody', () => {
    const red = run(complete(sha('a')), true, { green: false });
    expect(red).toEqual({ left: [], bodies: [], rows: [] });
  });

  const incomplete = () =>
    complete(sha('a')).replace('- g5-caps: checked\n', '');

  test.each([
    ['train-priority', () => PRODUCT.labels.trainPriority],
    ['queue priority', () => PRODUCT.labels.queuePriority!],
    ['release-critical', () => PRODUCT.labels.releaseCritical],
  ])(
    'a %s head under 20 minutes waits for its Self-check (issue 505, item 8)',
    (_, label) => {
      const early = run(incomplete(), true, { labels: [label()], age: 19 });
      expect(early.rows).toEqual([]);
      expect(early.left).toEqual([
        `ACTION review-self-check pr:5 g5:${sha('a')} g5-caps`,
      ]);
    },
  );

  test.each([
    ['train-priority', () => PRODUCT.labels.trainPriority],
    ['queue priority', () => PRODUCT.labels.queuePriority!],
    ['release-critical', () => PRODUCT.labels.releaseCritical],
  ])(
    'a %s head past 20 minutes still waits for green Draft checks',
    (_, label) => {
      const red = run(incomplete(), true, {
        labels: [label()],
        age: 20,
        green: false,
      });
      expect(red.rows).toEqual([]);
    },
  );

  test.each([
    ['train-priority', () => PRODUCT.labels.trainPriority],
    ['queue priority', () => PRODUCT.labels.queuePriority!],
    ['release-critical', () => PRODUCT.labels.releaseCritical],
  ])(
    'a green %s head past 20 minutes is asked whatever its Self-check says',
    (_, label) => {
      const due = run(incomplete(), true, { labels: [label()], age: 20 });
      expect(due.rows).toMatchObject([
        { number: 5, reviewer: 'g5', head: sha('a') },
      ]);
    },
  );

  test('a plain green head past 20 minutes keeps waiting for its owner', () => {
    const plain = run(incomplete(), true, { age: 20 });
    expect(plain.rows).toEqual([]);
    expect(plain.left).toEqual([
      `ACTION review-self-check pr:5 g5:${sha('a')} g5-caps`,
    ]);
  });

  test('a priority head already told about its Self-check is asked once due and green', () => {
    const labels = [PRODUCT.labels.trainPriority];
    seed({ number: 5, head: sha('a'), labels });
    pass([reviewTierCollector(() => deep)]);
    rmSync(join(paths.root, 'review-ready.json'), { force: true });
    let green = true;
    const pulls = {
      read: () => ({ body: incomplete(), head: sha('a'), branch: 'b' }),
      write: () => false,
      green: () => green,
      samePatch: () => true,
      baseMergesOnly: () => false,
    };
    const ask = (age: number) =>
      queueOverdueReviews(
        paths,
        current(paths),
        [ready(5, age)],
        new Date(clock),
        () => {},
        pulls,
      );
    expect(ask(12)).toEqual([
      `ACTION review-self-check pr:5 g5:${sha('a')} g5-caps`,
    ]);
    expect(readReviews(paths)).toEqual([]);
    green = false;
    ask(21);
    expect(readReviews(paths)).toEqual([]);
    green = true;
    clock += 6 * 60_000;
    ask(27);
    expect(readReviews(paths)).toMatchObject([
      { number: 5, reviewer: 'g5', head: sha('a') },
    ]);
  });

  test('a stale head line with other commits since it is not written', () => {
    // Fold-in 1 of issue 505: only base merges since the stated head (the
    // approval-carry rule) let the factory restate it.
    const moved = run(complete(sha('b')), true, { same: false });
    expect(moved.bodies).toEqual([]);
    expect(moved.rows).toEqual([]);
    expect(moved.left).toEqual([
      `ACTION review-self-check pr:5 g5:${sha('a')} head-line`,
    ]);
  });

  test('a stale head line with only base merges since is written, a conflict resolution included, then the review is asked', () => {
    // Rule 1 of the pull request mover (issue 3): an approved head that
    // conflicted with the base gets its scoped re-review asked by the
    // factory once its owner merged the base, whatever the merge resolved.
    const merged = run(complete(sha('b')), true, {
      same: false,
      merges: true,
    });
    expect(merged.bodies).toEqual([complete(sha('a'))]);
    expect(merged.rows).toMatchObject([
      { number: 5, reviewer: 'g5', head: sha('a') },
    ]);
    expect(merged.left).toEqual([]);
  });

  test('a head line naming no full head is not written', () => {
    const short = run(
      complete(sha('a')).replace(`Head: ${sha('a')}`, 'Head: abc1234'),
    );
    expect(short.bodies).toEqual([]);
    expect(short.left).toEqual([
      `ACTION review-self-check pr:5 g5:${sha('a')} head-line`,
    ]);
  });

  /** A pass over these lines with counting stubs, at the test clock. */
  function counted(
    lines: string[],
    body: (number: number) => string,
    { green = true }: { green?: boolean } = {},
  ) {
    const calls = { read: 0, write: 0, green: 0, same: 0 };
    const left = queueOverdueReviews(
      paths,
      current(paths),
      lines,
      new Date(clock),
      () => {},
      {
        read: (number) => {
          calls.read++;
          return { body: body(number), head: sha('a'), branch: 'b' };
        },
        write: () => {
          calls.write++;
          return true;
        },
        green: () => {
          calls.green++;
          return green;
        },
        samePatch: () => {
          calls.same++;
          return true;
        },
        baseMergesOnly: () => false,
      },
    );
    return { left, calls };
  }

  test('a pass reads at most READY_READS bodies, and the next pass reads the rest', () => {
    const numbers = Array.from({ length: READY_READS + 2 }, (_, i) => i + 5);
    seed(...numbers.map((number) => ({ number, head: sha('a') })));
    pass([reviewTierCollector(() => deep)]);
    const gap = complete(sha('a')).replace('- g5-caps: checked\n', '');
    const first = counted(numbers.map(ready), () => gap);
    expect(first.calls.read).toBe(READY_READS);
    expect(first.left).toHaveLength(READY_READS);
    // The told heads are not read again, so the two left over get the reads.
    const second = counted(numbers.map(ready), () => gap);
    expect(second.calls.read).toBe(2);
    expect(second.left).toHaveLength(READY_READS + 2);
    expect(second.left[0]).toBe(
      `ACTION review-self-check pr:5 g5:${sha('a')} g5-caps`,
    );
  });

  test('both gates of one pull request share one read, one compare and one write', () => {
    seed({ number: 5, head: sha('a') });
    pass([reviewTierCollector(() => deep)]);
    const body = [
      complete(sha('b')),
      ...['g6-boundaries', 'g6-authorization', 'g6-execution', 'g6-tests'].map(
        (id) => `- ${id}: checked`,
      ),
    ].join('\n');
    const { left, calls } = counted(
      [ready(5), `ACTION review-ready pr:5 g6:${sha('a')} 12`],
      () => body,
    );
    expect(left).toEqual([]);
    expect(calls).toEqual({ read: 1, write: 1, green: 1, same: 1 });
    expect(readReviews(paths).map(({ reviewer }) => reviewer)).toEqual([
      'g5',
      'g6',
    ]);
  });

  test('a head whose checks are not green is read again only after READY_RECHECK_MS', () => {
    seed({ number: 5, head: sha('a') });
    pass([reviewTierCollector(() => deep)]);
    const red = counted([ready(5)], () => complete(sha('a')), { green: false });
    expect(red).toEqual({
      left: [],
      calls: { read: 1, write: 0, green: 1, same: 0 },
    });
    clock += READY_RECHECK_MS - 60_000;
    expect(counted([ready(5)], () => complete(sha('a'))).calls.read).toBe(0);
    clock += 60_000;
    const later = counted([ready(5)], () => complete(sha('a')));
    expect(later.calls.read).toBe(1);
    expect(readReviews(paths)).toHaveLength(1);
  });

  test('a damaged record is read again from GitHub', () => {
    seed({ number: 5, head: sha('a') });
    pass([reviewTierCollector(() => deep)]);
    writeFileSync(join(paths.root, 'review-ready.json'), '{not json');
    const { left, calls } = counted([ready(5)], () => complete(sha('a')));
    expect(left).toEqual([]);
    expect(calls.read).toBe(1);
    expect(readReviews(paths)).toHaveLength(1);
  });

  test('the routed job keeps a review-ready line for the queue, which asks the review or tells the owner', () => {
    // The production tick is `watch --push --only routed --notify`.
    const routed = onlyKinds('routed');
    expect(routed.has('review-ready')).toBe(false);
    expect(routed.has('review-self-check')).toBe(true);
    const line = ready(5);
    expect(kindLines([line, 'ACTION other x y 1'], routed, true)).toEqual([
      line,
    ]);
    // A read with no queue behind it (a diagnostic, or reviews off) drops it.
    expect(kindLines([line], undefined, false)).toEqual([]);
    expect(kindLines([line], new Set(['pr-conflict']), true)).toEqual([]);

    seed({ number: 5, head: sha('a'), labels: [] });
    pass([reviewTierCollector(() => deep)]);
    const asks = (body: string) => {
      rmSync(join(paths.root, 'review-ready.json'), { force: true });
      const calls: string[] = [];
      const runner: Runner = (_command, args) => {
        calls.push(args.join(' '));
        const path = args[1] ?? '';
        const reply = path.endsWith('/pulls/5')
          ? { body, head: { sha: sha('a'), ref: 'feature' } }
          : path.includes('/actions/workflows/')
            ? {
                total_count: 1,
                workflow_runs: [
                  {
                    id: 7,
                    run_attempt: 1,
                    status: 'completed',
                    conclusion: 'success',
                    event: 'pull_request',
                    head_sha: sha('a'),
                    head_branch: 'feature',
                    head_repository: { full_name: PRODUCT.repo },
                    pull_requests: [{ number: 5 }],
                  },
                ],
              }
            : path.includes('/actions/runs/7/')
              ? {
                  total_count: 1,
                  jobs: [
                    {
                      name: 'Draft checks',
                      status: 'completed',
                      conclusion: 'success',
                    },
                  ],
                }
              : undefined;
        return reply === undefined
          ? { code: 1, stdout: '', stderr: 'unexpected' }
          : { code: 0, stdout: JSON.stringify(reply), stderr: '' };
      };
      const left = queueOverdueReviews(
        paths,
        current(paths),
        kindLines([line], routed, true),
        new Date(clock),
        () => {},
        readyPulls(runner, paths.root),
      );
      return { left, calls };
    };
    // No live owner, so no check notice record: the head's runs are read.
    const told = asks(complete(sha('a')).replace('- g5-caps: checked\n', ''));
    expect(told.left).toEqual([
      `ACTION review-self-check pr:5 g5:${sha('a')} g5-caps`,
    ]);
    expect(
      told.calls.some((call) => call.includes('/actions/workflows/')),
    ).toBe(true);
    expect(readReviews(paths)).toEqual([]);
    expect(asks(complete(sha('a'))).left).toEqual([]);
    expect(readReviews(paths)).toMatchObject([
      { number: 5, reviewer: 'g5', head: sha('a') },
    ]);
  });

  test('a head that moved since the line is not asked or written', () => {
    seed({ number: 5, head: sha('a') });
    pass([reviewTierCollector(() => deep)]);
    const left = queueOverdueReviews(
      paths,
      current(paths),
      [ready(5)],
      new Date(clock),
      () => {},
      {
        read: () => ({ body: complete(sha('b')), head: sha('b'), branch: 'b' }),
        write: () => {
          throw new Error('no write');
        },
        green: () => true,
        samePatch: () => true,
        baseMergesOnly: () => false,
      },
    );
    expect(left).toEqual([]);
    expect(readReviews(paths)).toEqual([]);
  });
});

test('one-review mode: the watch asks no G5 round after two CHANGES in a row, but still asks G6, and asks again once an approval ends the run', () => {
  seed({ number: 5, head: sha('c') });
  pass([reviewTierCollector(() => deep)]);
  const state = current(paths);
  // G5 asked for changes on a, and its one re-review on b asked again.
  for (const [head, id] of [
    [sha('a'), 100],
    [sha('b'), 101],
  ] as const) {
    const row = enqueueReview(
      paths,
      { repo: PRODUCT_REPO, number: 5, reviewer: 'g5', head, proofPlan: false },
      new Date(clock),
    )!;
    withReviews(paths, (rows, save) => {
      Object.assign(
        rows.find(({ id: one }) => one === row.id)!,
        {
          status: 'finished',
          verdict: { word: 'CHANGES', id },
        },
      );
      save();
    });
  }
  const line = (who: string) =>
    `ACTION review-waiting pr:5 ${who}:${sha('c')} 121`;
  const fail = (text: string) => {
    throw new Error(text);
  };
  expect(
    queueOverdueReviews(
      paths,
      state,
      [line('g5'), line('g6')],
      new Date(clock),
      fail,
    ),
  ).toEqual([]);
  expect(
    readReviews(paths)
      .filter(({ head }) => head === sha('c'))
      .map(({ reviewer }) => reviewer),
  ).toEqual(['g6']);
  // The lead allowed one more round on c, and G5 approved it: the run has
  // ended, so a later patch (a G6 fix on d) gets its G5 review from the watch.
  const allowed = enqueueReview(
    paths,
    {
      repo: PRODUCT_REPO,
      number: 5,
      reviewer: 'g5',
      head: sha('c'),
      proofPlan: false,
      extraRound: true,
    },
    new Date(clock),
  )!;
  queueOverdueReviews(paths, state, [line('g5')], new Date(clock), fail);
  expect(
    readReviews(paths).filter(
      ({ head, reviewer }) => head === sha('c') && reviewer === 'g5',
    ),
  ).toHaveLength(1);
  withReviews(paths, (rows, save) => {
    Object.assign(
      rows.find(({ id }) => id === allowed.id)!,
      {
        status: 'finished',
        verdict: { word: 'APPROVE', id: 102 },
      },
    );
    save();
  });
  seed({ number: 5, head: sha('d') });
  pass([reviewTierCollector(() => deep)]);
  queueOverdueReviews(
    paths,
    current(paths),
    [`ACTION review-waiting pr:5 g5:${sha('d')} 121`],
    new Date(clock),
    fail,
  );
  expect(
    readReviews(paths)
      .filter(({ head }) => head === sha('d'))
      .map(({ reviewer }) => reviewer),
  ).toEqual(['g5']);
});

test('a broken source stays on the desk through the retry wait, and clears when it reads again', () => {
  seed({ number: 5, head: sha('a') });
  let fails = true;
  const collector = reviewTierCollector(() => {
    if (fails) throw new Error('product script failed');
    return light;
  });
  expect(pass([collector])[0]?.ok).toBe(false);
  // Inside the 15 minutes nothing is read, and the pass still says it.
  const inside = pass([collector])[0];
  expect(inside?.ok).toBe(false);
  expect(inside?.error).toMatch(/1 of 1 open heads have no tier/);
  fails = false;
  clock += TIER_RETRY_MS;
  expect(pass([collector])[0]?.ok).toBe(true);
});

test('a head that keeps moving waits behind the heads never read', () => {
  const heads = Array.from({ length: TIER_READS_PER_PASS + 1 }, (_, i) => ({
    number: 10 + i,
    head: sha('a'),
  }));
  seed(...heads);
  const reads: number[] = [];
  const collector = reviewTierCollector((_run, _repo, number) => {
    reads.push(number);
    if (number === 10) throw new HeadMoved(PRODUCT_REPO, number);
    return light;
  });
  pass([collector]);
  // #10 moved and the last head was beyond the first pass's slots.
  expect(reads).toHaveLength(TIER_READS_PER_PASS);
  reads.length = 0;
  pass([collector]);
  // The unread head goes first; the moved one is read again behind it.
  expect(reads[0]).toBe(10 + TIER_READS_PER_PASS);
  expect(reads).toContain(10);
});

test('a damaged review queue costs only the overdue queueing, never the notices', () => {
  seed({ number: 5, head: sha('a') });
  pass([reviewTierCollector(() => deep)]);
  writeFileSync(join(paths.root, 'review-sessions.json'), '[{"id":"nope"}]');
  const errors: string[] = [];
  const left = queueOverdueReviews(
    paths,
    current(paths),
    [`ACTION review-waiting pr:5 g5:${sha('a')} 121`, 'ACTION red-main main 3'],
    new Date(clock),
    (text) => errors.push(text),
  );
  expect(left).toEqual(['ACTION red-main main 3']);
  expect(errors).toEqual([
    'crewmill watch: could not queue an overdue review\n',
  ]);
});

test('guardedPathOf and reviewTierCollector follow explicit review.policy and invalidate cache when policy changes', () => {
  const policyOf = (
    policy?: ReviewPolicy,
    scriptReadMarkdown: string[] = ['AGENTS.md', 'CLAUDE.md'],
  ) =>
    compiledReviewPolicy({
      g6Approval: G6_APPROVAL,
      roles: {
        g5: {
          label: 'reviewer',
          header: '### G5 review of #{number} at {head}',
        },
        g6: {
          label: 'security',
          header: 'g6-{verdict} {head}',
          verdicts: {
            APPROVE: 'approved',
            CHANGES: 'changes',
            WITHDRAWN: 'withdrawn',
          },
        },
      },
      exempt: [{ source: '^docs/', flags: '' }],
      scriptReadMarkdown,
      ...(policy ? { policy } : {}),
    } satisfies ProjectFile['review']);

  const freezeConfig: ReviewPolicy = {
    maxRounds: 2,
    default: ['g6'],
    classes: [
      {
        name: 'settings',
        paths: [{ source: '^\\.factory/[^/]+\\.ya?ml$', flags: '' }],
        gates: [],
      },
      { name: 'docs', paths: [{ source: '^docs/', flags: '' }], gates: [] },
      {
        name: 'code',
        paths: [{ source: '^scripts/', flags: '' }],
        gates: ['g6'],
      },
    ],
  };
  const freeze = policyOf(freezeConfig);
  const legacy = policyOf();
  const head = sha('a');
  const file = (filename: string) => ({
    filename,
    additions: 2,
    deletions: 1,
  });

  // Under explicit Crewmill policy on PRODUCT_REPO: .factory/project.yml is unguarded
  // while scripts/factory/test/ and .factory/crewmill-project.test.ts and AGENTS.md are guarded.
  expect(
    guardedPathOf(PRODUCT_REPO, [file('.factory/project.yml')], head, freeze),
  ).toBe(false);
  expect(
    guardedPathOf(
      PRODUCT_REPO,
      [file('scripts/factory/test/claims.test.ts')],
      head,
      freeze,
    ),
  ).toBe(true);
  expect(
    guardedPathOf(
      PRODUCT_REPO,
      [file('.factory/crewmill-project.test.ts')],
      head,
      freeze,
    ),
  ).toBe(true);
  expect(guardedPathOf(PRODUCT_REPO, [file('AGENTS.md')], head, freeze)).toBe(
    true,
  );
  // Under legacy default on PRODUCT_REPO: falls back to the product's guardedPaths command.
  expect(
    guardedPathOf(PRODUCT_REPO, [file('.factory/project.yml')], head, legacy),
  ).toBe(true);
  expect(
    guardedPathOf(PRODUCT_REPO, [file('docs/notes.md')], head, legacy),
  ).toBe(false);

  // reviewTierCollector uses the policy for readFilesTier and invalidates its cache when policy changes.
  seed({ number: 51, head }, { number: 52, head }, { number: 53, head });
  api = (path) => {
    if (path.startsWith(`repos/${PRODUCT_REPO}/pulls/51/files`))
      return [{ filename: '.factory/project.yml', additions: 2, deletions: 1 }];
    if (path.startsWith(`repos/${PRODUCT_REPO}/pulls/52/files`))
      return [
        {
          filename: 'scripts/factory/test/claims.test.ts',
          additions: 2,
          deletions: 1,
        },
      ];
    if (path.startsWith(`repos/${PRODUCT_REPO}/pulls/53/files`))
      return [{ filename: 'docs/rules.md', additions: 2, deletions: 1 }];
    if (
      path === `repos/${PRODUCT_REPO}/pulls/51` ||
      path === `repos/${PRODUCT_REPO}/pulls/52` ||
      path === `repos/${PRODUCT_REPO}/pulls/53`
    )
      return { head: { sha: head } };
    throw new Error(`unexpected ${path}`);
  };
  pass([reviewTierCollector(undefined, freeze)]);
  expect(tierOf(51)?.tier).toBe(1);
  expect(tierOf(52)?.tier).toBe(3);
  expect(tierOf(53)?.tier).toBe(1);

  // Adding a Markdown path to scriptReadMarkdown without changing review.policy
  // invalidates review-tier-cache.json and raises #53 to Tier 3.
  const floorAdded = policyOf(freezeConfig, [
    'AGENTS.md',
    'CLAUDE.md',
    'docs/rules.md',
  ]);
  pass([reviewTierCollector(undefined, floorAdded)]);
  expect(tierOf(53)?.tier).toBe(3);

  // Switching to a stricter policy invalidates review-tier-cache.json and raises #51's tier.
  const strict = policyOf({
    maxRounds: 2,
    default: ['g6'],
    classes: [
      { name: 'docs', paths: [{ source: '^docs/', flags: '' }], gates: [] },
    ],
  });
  pass([reviewTierCollector(undefined, strict)]);
  expect(tierOf(51)?.tier).toBe(3);

  // guardedPathsFloor keeps the product's guarded-paths hook as a G6 floor on
  // PRODUCT_REPO while leaving the factory repo unchanged, and invalidates cache.
  const freezeWithFloor = policyOf({
    ...freezeConfig,
    guardedPathsFloor: true,
  });
  expect(
    guardedPathOf(
      PRODUCT_REPO,
      [file('.factory/project.yml')],
      head,
      freezeWithFloor,
    ),
  ).toBe(true);
  expect(
    guardedPathOf(PRODUCT_REPO, [file('docs/notes.md')], head, freezeWithFloor),
  ).toBe(false);
  expect(
    guardedPathOf(
      PRODUCT_REPO,
      [file('docs/notes.md')],
      head,
      freezeWithFloor,
      () => {
        throw new Error('hook failed');
      },
    ),
  ).toBe(true);
  expect(
    guardedPathOf(
      'acme/crewmill',
      [file('.factory/project.yml')],
      head,
      freezeWithFloor,
      () => true,
    ),
  ).toBe(false);
  // Seed a fresh PR #54 changing .factory/project.yml: Tier 1 with floor off, Tier 3 with floor on.
  seed({ number: 54, head });
  const prevApi = api;
  api = (path) => {
    if (path.startsWith(`repos/${PRODUCT_REPO}/pulls/54/files`))
      return [{ filename: '.factory/project.yml', additions: 2, deletions: 1 }];
    if (path === `repos/${PRODUCT_REPO}/pulls/54`)
      return { head: { sha: head } };
    return prevApi(path);
  };
  pass([reviewTierCollector(undefined, freeze)]);
  expect(tierOf(54)?.tier).toBe(1);
  pass([reviewTierCollector(undefined, freezeWithFloor)]);
  expect(tierOf(54)?.tier).toBe(3);
});

test('size uses only the existing PR file list, even after merging the base', () => {
  const setting = { lines: 100, exclude: ['vendor', 'src/skip.ts'] };
  const collector = reviewTierCollector(undefined, undefined, setting);
  const calls: string[] = [];
  let head = sha('a');
  api = (path) => {
    calls.push(path);
    if (!path.includes('/files?'))
      return { head: { sha: head }, base: { ref: PRODUCT.base } };
    return [
      'src/app.ts',
      'test/a.ts',
      'vendor/a.ts',
      'src/skip.ts',
      'pnpm-lock.yaml',
      'package-lock.json',
      'yarn.lock',
      'src/a.generated.ts',
      'generated/a.ts',
      'src/b.ts',
      'unsafe\nmessage',
    ].map((filename, i) => ({
      filename,
      additions: i === 0 ? 90 : 10,
      deletions: 10,
      patch: '',
    }));
  };
  for (head of [sha('a'), sha('b')]) {
    seed({ number: 5, head });
    pass([collector]);
    pass([collector]);
    const cache = JSON.parse(
      readFileSync(join(paths.root, 'review-tier-cache.json'), 'utf8'),
    );
    expect(cache.prs[5].size).toEqual({
      lines: 140,
      tests: 20,
      largest: ['src/app.ts (100)', 'src/b.ts (20)', '[path omitted] (20)'],
    });
  }
  expect(calls).toHaveLength(4);
  expect(calls.filter((path) => path.includes('/files?'))).toHaveLength(2);
});

test('without size notices the cache keeps the tier policy key alone', () => {
  seed({ number: 5, head: sha('a') });
  api = (path) =>
    path.includes('/files?')
      ? [{ filename: 'src/main.ts', additions: 9999, deletions: 1, patch: '' }]
      : { head: { sha: sha('a') }, base: { ref: PRODUCT.base } };
  pass([reviewTierCollector()]);
  const cache = JSON.parse(
    readFileSync(join(paths.root, 'review-tier-cache.json'), 'utf8'),
  );
  expect(cache.policy).toBe(REVIEW_POLICY.fingerprint);
  expect(cache.prs[5].result).toBeDefined();
  expect(cache.prs[5]).not.toHaveProperty('size');
});

test('size notices omit traversal and long paths', () => {
  const files = ['../file', 'a'.repeat(121), 'a'.repeat(120)].map(
    (filename) => ({ filename, additions: 1, deletions: 0 }),
  );
  expect(measurePull(files).largest).toEqual([
    '[path omitted] (1)',
    '[path omitted] (1)',
    `${files[2]!.filename} (1)`,
  ]);
});
