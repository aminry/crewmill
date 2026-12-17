import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, expect, test } from 'vitest';
import { collect, type Collector, type Observation } from '../collect.ts';
import {
  REVIEW_TIER_RULE,
  reviewTierCollector,
  TIER_READS_PER_PASS,
  TIER_RETRY_MS,
  type ReadFilesTier,
} from '../collectors/review-tier.ts';
import { factoryPaths, type Paths } from '../log.ts';
import { PRODUCT, PRODUCT_REPO } from '../project.ts';
import {
  queueOverdueReviews,
  readReviews,
  requestTier,
} from '../review-request.ts';
import { HeadMoved, readFilesTier } from '../review-tier-read.ts';
import { readStoredTier, type TierResult } from '../review-tier.ts';
import type { RunResult, Runner } from '../runner.ts';
import { current } from '../state.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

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
          fields: { labels: labels ?? [], foreign_head: foreign ?? false },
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
  const collector = reviewTierCollector(readFilesTier);
  // The state names the older head; the files endpoint already answers for the newer one.
  const [moved] = pass([collector]);
  expect(tierOf(5)).toBeUndefined();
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
