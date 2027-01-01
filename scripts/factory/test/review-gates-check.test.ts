import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  settingsObjects,
  ordinary,
  policy,
  project,
  source,
  path,
  type BlobOptions,
} from './review-settings-fixture.ts';
import { describe, expect, test } from 'vitest';
import { factorySettingsOnly } from '../review-settings.ts';
import { input } from '../../ci/factory-input.ts';
import { requiredGates } from '../review-gates-owed.ts';
import type { ClosingIssue, Comparison, Pull } from '../factory-merge.ts';
import { RELEASE_TEXT, releaseComment } from '../fold-in-hold.ts';
import { carrySummary } from '../review-facts.ts';
import { FACTORY, type Project } from '../project.ts';
import {
  answerLine,
  type Api,
  checkArgs,
  type CheckDeps,
  type GateCheck,
  ghApi,
  queueSwitches,
  reviewGatesCheck,
  summaryLine,
  type Skipped,
  Unreadable,
} from '../review-gates-check.ts';
import { parseJudged } from '../../ci/review-gates-publish.ts';
import type { Runner } from '../runner.ts';

// The review-gates check judges with the merge job's own judgeGates, so these
// cover what the check adds: reading a pull request afresh, its answer for
// each kind of head, and refusing to answer from a partial reading.

const REVIEWER = FACTORY.reviewerLogin;
const [G5, G6] = FACTORY.reviewers as [
  (typeof FACTORY.reviewers)[number],
  (typeof FACTORY.reviewers)[number],
];
const sha = (digit: string) => digit.repeat(40);
const HEAD = sha('a');
const OLD = sha('b');
const MAIN = sha('c');
const NUMBER = 7;

const g5 = (number: number, head: string, verdict = 'APPROVE') =>
  `### G5 review of #${number} at ${head}\n\n**${verdict}.**\n`;
const g6 = (head: string, word = 'approved') => `g6-${word} ${head}`;

// A path each gate needs, and one only G5 needs, from the project's policy.
const BOTH = 'scripts/factory/claims.ts';
const G5_ONLY = 'README.md';

const file = (filename: string, patch = '@@ -1,1 +1,1 @@\n-old\n+new') => ({
  filename,
  status: 'modified',
  additions: 1,
  deletions: 1,
  patch,
});
const ahead = (files: Comparison['files']): Comparison => ({
  status: 'ahead',
  behind_by: 0,
  base_commit: { sha: MAIN },
  merge_base_commit: { sha: MAIN },
  files,
});

const pull = (over: Partial<Pull> = {}): Pull => ({
  number: NUMBER,
  state: 'open',
  head: { sha: HEAD, ref: 'branch', repo: { full_name: FACTORY.repo } },
  base: { ref: FACTORY.base },
  ...over,
});

interface World {
  pull?: Pull;
  comments?: { login?: string; body: string }[];
  compares?: Record<string, Comparison | 404>;
  cleanMerge?: string | null;
  closing?: ClosingIssue[] | null;
  frozen?: boolean;
  queueOff?: boolean;
}

function deps(world: World) {
  const reads: string[] = [];
  const cleanMerges: string[][] = [];
  const api: Api = <T>(path: string): T => {
    reads.push(path);
    if (path === `pulls/${NUMBER}`) return (world.pull ?? pull()) as T;
    if (path.startsWith(`issues/${NUMBER}/comments`))
      return [
        (world.comments ?? []).map(({ login, body }) => ({
          user: { login },
          body,
        })),
      ] as T;
    const compared = /^compare\/[^.]+\.\.\.([0-9a-f]{40})$/.exec(path)?.[1];
    if (compared) {
      const found = world.compares?.[compared];
      if (found === undefined || found === 404)
        throw new Unreadable('compare: Not Found (HTTP 404)', 404);
      return found as T;
    }
    throw new Error(`unexpected read ${path}`);
  };
  const cleanMerge: CheckDeps['cleanMerge'] = (...args) => {
    cleanMerges.push(args.map(String));
    return world.cleanMerge ?? null;
  };
  const closingIssues: CheckDeps['closingIssues'] = () =>
    world.closing === undefined ? [] : world.closing;
  return {
    deps: {
      api,
      cleanMerge,
      closingIssues,
      queue: { on: world.queueOff !== true, frozen: world.frozen ?? false },
    },
    reads,
    cleanMerges,
  };
}

// The queue settings of this repository's project file (factory.mergeQueue,
// Mergify's landing queue).
const QUEUE = {
  engine: 'mergify',
  bot: 'mergify[bot]',
  branchPrefix: 'mergify/merge-queue/',
  variable: 'FACTORY_MERGE_QUEUE',
  value: 'mergify',
  freezeVariable: 'FACTORY_MERGE_QUEUE_FREEZE',
} as const;
const QUEUED: Project = { ...FACTORY, landingQueue: QUEUE };
const judged = (result: GateCheck | Skipped): GateCheck => {
  if ('skip' in result) throw new Error(result.skip);
  return result;
};
const check = (world: World, project: Project = FACTORY) =>
  judged(reviewGatesCheck(project, NUMBER, deps(world).deps));
const by = (...bodies: string[]) =>
  bodies.map((body) => ({ login: REVIEWER, body }));

describe('the policy the check reads', () => {
  test('the fixture paths need the gates the tests assume', () => {
    expect([G5.needed?.(BOTH) ?? true, G6.needed?.(BOTH)]).toEqual([
      true,
      true,
    ]);
    expect([G5.needed?.(G5_ONLY) ?? true, G6.needed?.(G5_ONLY)]).toEqual([
      true,
      false,
    ]);
  });
});

describe('reviewGatesCheck', () => {
  test('passes a head every needed gate approved', () => {
    expect(
      check({
        comments: by(g5(NUMBER, HEAD), g6(HEAD)),
        compares: { [HEAD]: ahead([file(BOTH)]) },
      }),
    ).toEqual({
      head: HEAD,
      conclusion: 'success',
      title: 'G5 and G6 approve aaaaaaaa',
      summary: 'G5 approved aaaaaaaa.\nG6 approved aaaaaaaa.',
    });
  });

  test("judges only while the event's head is still the pull request's head", () => {
    const world = {
      comments: by(g5(NUMBER, HEAD), g6(HEAD)),
      compares: { [HEAD]: ahead([file(BOTH)]) },
    };
    expect(reviewGatesCheck(FACTORY, NUMBER, deps(world).deps, OLD)).toEqual({
      skip: `#${NUMBER} is at aaaaaaaa, not the run's bbbbbbbb`,
    });
    expect(
      judged(reviewGatesCheck(FACTORY, NUMBER, deps(world).deps, HEAD)),
    ).toMatchObject({ head: HEAD, conclusion: 'success' });
  });

  test('fails a head a needed gate has not approved, naming it', () => {
    const result = check({
      comments: by(g5(NUMBER, HEAD)),
      compares: { [HEAD]: ahead([file(BOTH)]) },
    });
    expect(result.conclusion).toBe('failure');
    expect(result.title).toBe('Waiting for G6');
    expect(result.summary).toMatch(/^G6 has not approved aaaaaaaa/);
  });

  test('a path G6 does not need passes on G5 alone', () => {
    expect(
      check({
        comments: by(g5(NUMBER, HEAD)),
        compares: { [HEAD]: ahead([file(G5_ONLY)]) },
      }),
    ).toMatchObject({ conclusion: 'success', title: 'G5 approves aaaaaaaa' });
  });

  test('the latest verdict counts: a later CHANGES or withdrawal fails the head', () => {
    for (const comments of [
      by(g5(NUMBER, HEAD), g6(HEAD), g5(NUMBER, HEAD, 'CHANGES')),
      by(g5(NUMBER, HEAD), g6(HEAD), g6(HEAD, 'withdrawn')),
    ])
      expect(
        check({ comments, compares: { [HEAD]: ahead([file(BOTH)]) } })
          .conclusion,
      ).toBe('failure');
  });

  test("only the reviewers' login posts a verdict", () => {
    const result = check({
      comments: [
        { login: 'someone-else', body: g5(NUMBER, HEAD) },
        { login: 'someone-else', body: g6(HEAD) },
      ],
      compares: { [HEAD]: ahead([file(BOTH)]) },
    });
    expect(result.conclusion).toBe('failure');
    expect(result.title).toBe('Waiting for G5 and G6');
  });

  test('a verdict of another pull request does not count', () => {
    expect(
      check({
        comments: by(g5(NUMBER + 1, HEAD), g6(HEAD)),
        compares: { [HEAD]: ahead([file(BOTH)]) },
      }).title,
    ).toBe('Waiting for G5');
  });

  test('the reviewed area index requires G6 on this head even after a clean merge or rename', () => {
    const index = 'docs/notes/README.md';
    expect(policy.gatesForPath(index)).toContain('g6');
    expect(project.reviewers[1]?.exactHeadPath).toBe(index);
    const guarded = {
      ...project,
      reviewers: project.reviewers.slice(1),
    };
    for (const changed of [
      file(index),
      { ...file('README.md'), previous_filename: index },
    ]) {
      const change = ahead([changed]);
      const world = { compares: { [HEAD]: change, [OLD]: change } };
      expect(check(world, guarded).title).toContain('G6');
      const stale = check({ ...world, comments: by(g6(OLD)) }, guarded);
      expect(stale.summary).toContain('exact head');
      expect(stale.conclusion).toBe('failure');
      expect(
        check({ ...world, comments: by(g6(HEAD)) }, guarded).conclusion,
      ).toBe('success');
    }
  });

  test.each([0, 300])(
    'an incomplete comparison of %i files cannot carry G6 for a protected index',
    (count) => {
      const change = ahead(
        Array.from({ length: count }, (_, i) => file('src/file-' + i + '.ts')),
      );
      const stale = check(
        {
          comments: by(g5(NUMBER, HEAD), g6(OLD)),
          compares: { [HEAD]: change, [OLD]: change },
        },
        project,
      );
      expect(stale.conclusion).toBe('failure');
      expect(stale.summary).toContain('exact head');
    },
  );

  test('an approval of an earlier head carries when the change is the same, with the clean-merge proof for G6', () => {
    const { deps: d, cleanMerges } = deps({
      comments: by(g5(NUMBER, OLD), g6(OLD)),
      compares: {
        [HEAD]: ahead([file(BOTH)]),
        [OLD]: ahead([file(BOTH)]),
      },
    });
    const result = judged(reviewGatesCheck(FACTORY, NUMBER, d));
    expect(result).toMatchObject({
      conclusion: 'success',
      summary:
        'G5 approved bbbbbbbb, which carries to aaaaaaaa.\nG6 approved bbbbbbbb, which carries to aaaaaaaa.',
    });
    expect(cleanMerges).toEqual([[OLD, HEAD, MAIN, MAIN]]);
  });

  test('both gates require proof of a listed change before publishing its carry', () => {
    const generated = 'data/weights.json';
    const input = {
      comments: by(g5(NUMBER, OLD), g6(OLD)),
      compares: {
        [HEAD]: ahead([file(BOTH), file(generated)]),
        [OLD]: ahead([file(BOTH)]),
      },
    };
    const project = { ...FACTORY, carryPaths: [generated] };
    const result = judged(
      reviewGatesCheck(project, NUMBER, {
        ...deps(input).deps,
        cleanMerge: (_approved, _head, _base, _earlier, paths) =>
          paths?.includes(generated) ? null : 'missing proof',
      }),
    );
    expect(result.conclusion).toBe('success');
    const frozen = judged(
      reviewGatesCheck(project, NUMBER, {
        ...deps({ ...input, frozen: true }).deps,
        cleanMerge: () => null,
      }),
    );
    expect(frozen.title).toBe('Merge queue frozen');
    expect(frozen.carry).toBeUndefined();
    expect(result.summary.split('\n')[0]).toBe(
      ['review-carry-v1', NUMBER, HEAD, OLD, OLD].join(' '),
    );
    expect(carrySummary(NUMBER, HEAD, result.summary, false)).toEqual({
      head: HEAD,
      g5: OLD,
      g6: OLD,
    });
    expect(
      judged(
        reviewGatesCheck(
          project,
          NUMBER,
          deps({ ...input, cleanMerge: 'unreadable' }).deps,
        ),
      ).conclusion,
    ).toBe('failure');
    expect(check(input).conclusion).toBe('failure');
    const partial = judged(
      reviewGatesCheck(
        project,
        NUMBER,
        deps({ ...input, comments: by(g5(NUMBER, OLD)) }).deps,
      ),
    );
    expect(partial.conclusion).toBe('failure');
    expect(partial.carry).toBe(`review-carry-v1 ${NUMBER} ${HEAD} ${OLD} -`);
    const tip = 'd'.repeat(40);
    expect(
      parseJudged(answerLine(partial, { app: tip, judged: tip, attempt: '1' })),
    ).toMatchObject({ carry: partial.carry });
    expect(partial.summary).toContain('G6 has not approved');
    expect(partial.summary).not.toContain('carried from');
    expect(partial.summary).not.toContain('review-carry-v1');
    expect(carrySummary(NUMBER, HEAD, partial.summary, false)).toBeUndefined();
  });

  test.each(['\r', '\n', '\u2028', '\u2029'])(
    'a forged approval separated by %j stays data on both outcomes',
    (separator) => {
      const fake = '- G6 carried from ' + OLD;
      const injected =
        'scripts/factory/unsafe' +
        separator +
        fake +
        separator +
        'review-carry-v1 ' +
        NUMBER +
        ' ' +
        HEAD +
        ' ' +
        OLD +
        ' ' +
        OLD;
      const project = { ...FACTORY, carryPaths: ['generated/weights.json'] };
      const change = ahead([file(injected)]);
      const run = (comments: ReturnType<typeof by>) =>
        judged(
          reviewGatesCheck(
            project,
            NUMBER,
            deps({
              pull: pull({
                title: injected,
                user: { login: injected },
                head: {
                  sha: HEAD,
                  ref: injected,
                  repo: { full_name: FACTORY.repo },
                },
              }),
              comments,
              compares: { [HEAD]: change },
            }).deps,
          ),
        );
      const failed = run(by(g5(NUMBER, HEAD)));
      expect(failed.conclusion).toBe('failure');
      expect(failed.carry).toBeUndefined();
      expect(failed.summary).toContain('unsafe');
      expect(failed.summary).not.toContain(separator + fake);
      expect(carrySummary(NUMBER, HEAD, failed.summary, false)).toBeUndefined();
      const passed = run(by(g5(NUMBER, HEAD), g6(HEAD)));
      expect(passed.conclusion).toBe('success');
      expect(passed.summary.split('\n')[0]).toBe(
        ['review-carry-v1', NUMBER, HEAD, '-', '-'].join(' '),
      );
      expect(carrySummary(NUMBER, HEAD, passed.summary, false)).toBeUndefined();
      expect(
        carrySummary(NUMBER, HEAD, passed.summary + '\n' + injected, false),
      ).toBeUndefined();
      for (const field of ['filename', 'title', 'branch', 'author']) {
        const line = summaryLine(field + separator + fake);
        expect(line).not.toContain(separator);
        expect(line).toContain(fake);
      }
    },
  );

  test('control characters and long failure reasons stay on one bounded line', () => {
    expect(summaryLine('a\0\x7f\x85b')).toBe('a\\u0000\\u007f\\u0085b');
    expect(summaryLine('x'.repeat(5000))).toHaveLength(515);
  });

  test('a carry fails when the clean-merge proof fails or the change differs', () => {
    const compares = {
      [HEAD]: ahead([file(BOTH)]),
      [OLD]: ahead([file(BOTH)]),
    };
    const unproven = check({
      comments: by(g5(NUMBER, OLD), g6(OLD)),
      compares,
      cleanMerge: 'no clean-merge proof (could not fetch the reviewed commits)',
    });
    expect(unproven).toMatchObject({
      conclusion: 'failure',
      title: 'Waiting for G6',
    });
    expect(unproven.summary).toContain('no clean-merge proof');
    expect(
      check({
        comments: by(g5(NUMBER, OLD), g6(OLD)),
        compares: {
          ...compares,
          [OLD]: ahead([file(BOTH, '@@ -1 +1 @@\n-a\n+b')]),
        },
      }).title,
    ).toBe('Waiting for G5 and G6');
  });

  test('an approved head GitHub will not compare does not carry', () => {
    expect(
      check({
        comments: by(g5(NUMBER, OLD), g6(OLD)),
        compares: { [HEAD]: ahead([file(BOTH)]), [OLD]: 404 },
      }).conclusion,
    ).toBe('failure');
  });

  test("a fork's approval counts on its exact head alone, and needs every default gate", () => {
    const fork = pull({
      head: { sha: HEAD, ref: 'branch', repo: { full_name: 'someone/fork' } },
    });
    const { deps: d, cleanMerges } = deps({
      pull: fork,
      comments: by(g5(NUMBER, OLD), g6(OLD)),
      compares: {
        [HEAD]: ahead([file(G5_ONLY)]),
        [OLD]: ahead([file(G5_ONLY)]),
      },
    });
    const result = judged(reviewGatesCheck(FACTORY, NUMBER, d));
    expect(result.conclusion).toBe('failure');
    expect(result.summary).toContain(
      "a fork's approval counts only on its exact head",
    );
    expect(cleanMerges).toEqual([]);
    // On its head, a README change of a fork still needs G6.
    expect(
      check({
        pull: fork,
        comments: by(g5(NUMBER, HEAD)),
        compares: { [HEAD]: ahead([file(G5_ONLY)]) },
      }).title,
    ).toBe('Waiting for G6');
  });

  test('a pull request into another base has no review gates', () => {
    expect(
      check({
        pull: pull({ base: { ref: 'release' } }),
        comments: by(g5(NUMBER, HEAD), g6(HEAD)),
      }),
    ).toMatchObject({ conclusion: 'failure', title: 'Not into main' });
  });

  test('a head GitHub will not compare with the base fails', () => {
    expect(
      check({ comments: by(g5(NUMBER, HEAD), g6(HEAD)), compares: {} }).title,
    ).toBe('No comparison with main');
  });

  test('a pull request with no readable head, or unreadable comments, gives no answer', () => {
    expect(() => check({ pull: pull({ head: { sha: 'nope' } }) })).toThrow(
      Unreadable,
    );
    const { deps: d } = deps({});
    const api: Api = <T>(path: string): T => {
      if (path.startsWith('issues/'))
        throw new Unreadable('comments: HTTP 502', 502);
      return d.api<T>(path);
    };
    expect(() => reviewGatesCheck(FACTORY, NUMBER, { ...d, api })).toThrow(
      Unreadable,
    );
  });

  test('a transient comparison failure gives no answer instead of a refusal', () => {
    const { deps: d } = deps({ comments: by(g5(NUMBER, HEAD), g6(HEAD)) });
    const api: Api = <T>(path: string): T => {
      if (path.startsWith('compare/'))
        throw new Unreadable('compare: HTTP 502', 502);
      return d.api<T>(path);
    };
    expect(() => reviewGatesCheck(FACTORY, NUMBER, { ...d, api })).toThrow(
      Unreadable,
    );
  });

  test('the summary is bounded', () => {
    const result = check({
      comments: [],
      compares: { [HEAD]: ahead([file(BOTH)]) },
    });
    expect(result.summary.split('\n').length).toBeLessThanOrEqual(10);
  });
});

describe("the merge job's other admission rules", () => {
  const approved = {
    comments: by(g5(NUMBER, HEAD), g6(HEAD)),
    compares: { [HEAD]: ahead([file(BOTH)]) },
  };
  const foldIn = (body: string) =>
    `${body}\n## Findings\n\n1. [new] [fold-in] a small fix.\n`;

  test('an approval listing fold-ins holds its exact head', () => {
    const held = check({
      ...approved,
      comments: by(g5(NUMBER, HEAD), foldIn(g6(HEAD))),
    });
    expect(held).toMatchObject({
      conclusion: 'failure',
      title: 'Fold-ins pending',
    });
    expect(held.summary).toBe('approved, fold-ins pending: 1 from G6');
  });

  test("the lead's release of the head lets it pass", () => {
    expect(
      check({
        ...approved,
        comments: by(
          g5(NUMBER, HEAD),
          foldIn(g6(HEAD)),
          releaseComment(HEAD, 'deferred'),
        ),
      }).conclusion,
    ).toBe('success');
    // Text alone, without the factory's marker, releases nothing.
    expect(
      check({
        ...approved,
        comments: by(g5(NUMBER, HEAD), foldIn(g6(HEAD)), RELEASE_TEXT(HEAD)),
      }).title,
    ).toBe('Fold-ins pending');
  });

  test('the queue switched off fails every head, as the merge job then posts no queue command', () => {
    expect(check({ ...approved, queueOff: true })).toMatchObject({
      conclusion: 'failure',
      title: 'Merge queue off',
    });
  });

  test("the queue's switches are the project's variables", () => {
    const queue = QUEUE;
    expect(queueSwitches(QUEUED, {})).toEqual({ on: false, frozen: false });
    // GitHub's queue has no switch variable, and no gate check is set for it.
    expect(
      queueSwitches(
        {
          landingQueue: {
            engine: 'github',
            branchPrefix: 'gh-readonly-queue/',
            freezeVariable: queue.freezeVariable,
          },
        },
        { [queue.variable]: queue.value },
      ),
    ).toEqual({ on: false, frozen: false });
    expect(queueSwitches({}, { FACTORY_MERGE_QUEUE: 'mergify' }).on).toBe(
      false,
    );
    expect(queueSwitches(QUEUED, { [queue.variable]: queue.value })).toEqual({
      on: true,
      frozen: false,
    });
    expect(queueSwitches(QUEUED, { [queue.variable]: 'other' }).on).toBe(false);
    expect(
      queueSwitches(QUEUED, {
        [queue.variable]: queue.value,
        [queue.freezeVariable]: 'on',
      }),
    ).toEqual({ on: true, frozen: true });
    expect(
      queueSwitches(QUEUED, {
        [queue.variable]: queue.value,
        [queue.freezeVariable]: '',
      }).frozen,
    ).toBe(false);
  });

  test("the queue's own drafts are not judged", () => {
    const { deps: d } = deps({
      pull: pull({
        head: {
          sha: HEAD,
          ref: `${QUEUE.branchPrefix}main/abc`,
          repo: { full_name: FACTORY.repo },
        },
      }),
    });
    expect(reviewGatesCheck(QUEUED, NUMBER, d)).toEqual({
      skip: `#${NUMBER} is a merge queue draft`,
    });
  });

  test('a freeze fails every head', () => {
    expect(check({ ...approved, frozen: true })).toMatchObject({
      conclusion: 'failure',
      title: 'Merge queue frozen',
    });
  });

  describe('a fork', () => {
    const FORKS = { ...FACTORY, forks: true };
    const forkPull = (over: Partial<Pull> = {}) =>
      pull({
        title: 'Fix a typo',
        body: 'A small fix.',
        head: { sha: HEAD, ref: 'branch', repo: { full_name: 'someone/fork' } },
        base: { ref: FACTORY.base, repo: { private: false } },
        ...over,
      });
    const forkApproved = { ...approved, pull: forkPull() };

    test('passes with every default gate on its exact head and nothing unlinked', () => {
      expect(check(forkApproved, FORKS).conclusion).toBe('success');
    });

    test('fails while forks are off, or the repository is private', () => {
      expect(check(forkApproved).summary).toContain('forks are off');
      expect(
        check(
          {
            ...forkApproved,
            pull: forkPull({
              base: { ref: FACTORY.base, repo: { private: true } },
            }),
          },
          FORKS,
        ).summary,
      ).toContain('only in a public repository');
    });

    test('fails on an owner-marker line in its body, or a title naming an issue', () => {
      expect(
        check(
          {
            ...forkApproved,
            pull: forkPull({
              body: 'Hi\n<!-- factory-owner: 3c7d9fd3-3ec5-42c7-9efb-a6b10827ca31 -->',
            }),
          },
          FORKS,
        ).summary,
      ).toContain('owner-marker lines');
      expect(
        check({ ...forkApproved, pull: forkPull({ title: 'Fix #12' }) }, FORKS)
          .summary,
      ).toContain('its title names an issue');
    });

    test('fails while it closes an issue the lead did not link, and passes once linked', () => {
      const closing = [
        { repo: FACTORY.landing?.issueRepo ?? FACTORY.repo, number: 12 },
      ];
      expect(check({ ...forkApproved, closing }, FORKS).summary).toContain(
        'which the lead has not linked it to',
      );
      expect(
        check({ ...forkApproved, closing: null }, FORKS).summary,
      ).toContain('GitHub would not say which issues it closes');
      expect(
        check(
          {
            ...forkApproved,
            closing,
            comments: [
              ...forkApproved.comments,
              ...by('fork-fixes 12\n\nlinked'),
            ],
          },
          FORKS,
        ).conclusion,
      ).toBe('success');
      // A link by another login does not count.
      expect(
        check(
          {
            ...forkApproved,
            closing,
            comments: [
              ...forkApproved.comments,
              { login: 'someone-else', body: 'fork-fixes 12' },
            ],
          },
          FORKS,
        ).conclusion,
      ).toBe('failure');
    });
  });
});

describe('ghApi', () => {
  test('reads the repository path and carries the HTTP status of a refusal', () => {
    const calls: string[][] = [];
    const run: Runner = (command, args) => {
      calls.push([command, ...args]);
      return args.at(-1)!.endsWith('/missing')
        ? { code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)\n' }
        : { code: 0, stdout: '{"ok":true}', stderr: '' };
    };
    const api = ghApi(run, 'owner/repo');
    expect(api('pulls/1')).toEqual({ ok: true });
    expect(calls[0]).toEqual(['gh', 'api', 'repos/owner/repo/pulls/1']);
    api('issues/1/comments', true);
    expect(calls[1]).toEqual([
      'gh',
      'api',
      '--paginate',
      '--slurp',
      'repos/owner/repo/issues/1/comments',
    ]);
    let refused: unknown;
    try {
      api('missing');
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(Unreadable);
    expect((refused as Unreadable).status).toBe(404);
  });

  test('an answer that is not JSON is unreadable', () => {
    const run: Runner = () => ({ code: 0, stdout: '<html>', stderr: '' });
    expect(() => ghApi(run, 'owner/repo')('pulls/1')).toThrow('not JSON');
  });
});

// The real #71's comparisons (factory-merge.test.ts): G5 and G6 approved
// 576a7d3, and its head df84c95 only merged main cleanly.
test('the real #71 carries both approvals to its merge of main', () => {
  const real = JSON.parse(
    readFileSync(
      join(import.meta.dirname, 'fixtures', 'factory-merge', 'pr-71.json'),
      'utf8',
    ),
  ) as {
    pr: number;
    approved: string;
    head: string;
    approvedCompare: Comparison;
    headCompare: Comparison;
  };
  const MAIN71 = 'e3ef340aa5fab7d1c88e7fc852eb0e80ba4416b5';
  for (const side of [real.headCompare, real.approvedCompare])
    side.base_commit = { sha: MAIN71 };
  const api: Api = <T>(path: string): T => {
    if (path === `pulls/${real.pr}`)
      return pull({
        number: real.pr,
        head: { sha: real.head, repo: { full_name: FACTORY.repo } },
      }) as T;
    if (path.startsWith(`issues/${real.pr}/comments`))
      return [
        by(g5(real.pr, real.approved), g6(real.approved)).map(
          ({ login, body }) => ({ user: { login }, body }),
        ),
      ] as T;
    if (path.endsWith(real.head)) return real.headCompare as T;
    if (path.endsWith(real.approved)) return real.approvedCompare as T;
    throw new Error(`unexpected read ${path}`);
  };
  expect(
    reviewGatesCheck(FACTORY, real.pr, {
      api,
      cleanMerge: () => null,
      closingIssues: () => [],
      queue: { on: true, frozen: false },
    }),
  ).toMatchObject({ head: real.head, conclusion: 'success' });
});

describe('the answer line', () => {
  const answer: GateCheck = {
    head: 'a'.repeat(40),
    conclusion: 'success',
    title: 'G6 approves aaaaaaaa',
    summary: 'G6 approved aaaaaaaa.',
  };
  const tip = 'c'.repeat(40);

  test("refuses to answer when the code that judged is not the project file's commit", () => {
    expect(() =>
      answerLine(answer, { app: 'd'.repeat(40), judged: tip, attempt: '1' }),
    ).toThrow("the code at dddddddd is not the project file's commit cccccccc");
  });

  test('is the answer the publishing job takes, with the commit and the run attempt', () => {
    const line = answerLine(answer, { app: tip, judged: tip, attempt: '3' });
    expect(parseJudged(line)).toEqual({ ...answer, judged: tip, attempt: '3' });
    // Run outside a workflow there is no attempt, which the publisher refuses.
    expect(
      parseJudged(answerLine(answer, { app: tip, judged: tip, attempt: '' })),
    ).toBe('the run attempt is not a number');
  });
});

describe('the arguments', () => {
  const head = 'a'.repeat(40);

  test('are a pull request number and, from a workflow_run, its head', () => {
    expect(checkArgs(['7'])).toEqual({ number: 7, head: undefined });
    expect(checkArgs(['7', head])).toEqual({ number: 7, head });
  });

  test.each([
    ['nothing', []],
    ['a number that is no number', ['7x']],
    ['a head that is no commit id', ['7', 'abc']],
    ['an upper-case head', ['7', 'A'.repeat(40)]],
    ['a third argument', ['7', head, head]],
  ])('refuse %s', (_name, args) => {
    expect(() => checkArgs(args)).toThrow(
      'usage: review-gates-check.ts <pull request number> [<head commit>]',
    );
  });
});

describe('the committed factory review controls', () => {
  test.each([
    path,
    '.mergify.yml',
    '.github/workflows/review-gates.yml',
    'scripts/ci/review-gates-publish.ts',
    'scripts/factory/review-gates-check.ts',
    'scripts/factory/review-settings.ts',
    'scripts/factory/entry-point.ts',
    'scripts/factory/review-policy.ts',
    'scripts/factory/github-entry.ts',
    'scripts/factory/review-scope.ts',
    'scripts/factory/factory-merge.ts',
    'scripts/factory/review-facts.ts',
    'scripts/factory/fold-in-hold.ts',
    '.github/CODEOWNERS',
    'CODEOWNERS',
    'docs/CODEOWNERS',
  ])('%s needs G6 even after an earlier approval', (name) => {
    expect(policy.gatesForPaths([name])).toEqual(['g6']);
    expect(policy.riskFor('g6', name)).toBeDefined();
  });

  function decisions(
    before: string,
    after: string,
    changed: Comparison['files'][number] = file(path),
    options: BlobOptions & {
      fork?: boolean;
      extraFile?: boolean;
      base?: string;
      mandatory?: boolean;
    } = {},
  ) {
    const change = ahead(
      options.extraFile ? [changed, file('README.md')] : [changed],
    );
    const original = deps({
      compares: { [HEAD]: change },
      pull: options.fork
        ? pull({
            head: {
              sha: HEAD,
              ref: 'branch',
              repo: { full_name: 'somebody/fork' },
            },
          })
        : pull(),
    }).deps;
    const objects = settingsObjects(before, after, options);
    const api: Api = <T>(route: string): T => {
      if (Object.hasOwn(objects, route)) return objects[route] as T;
      if (route.startsWith('pulls/' + NUMBER + '/files'))
        return change.files as T;
      return original.api<T>(route);
    };
    const run: Runner = (_, args) => ({
      code: 0,
      stdout: JSON.stringify(
        api(args[1]!.slice(('repos/' + project.repo + '/').length)),
      ),
      stderr: '',
    });
    const gates = requiredGates(
      run,
      project.repo,
      { number: NUMBER, base: { ref: options.base ?? project.base } },
      HEAD,
      policy,
      (files) => input('guarded-paths', files) === true,
    );
    const result = judged(
      reviewGatesCheck(
        options.mandatory
          ? {
              ...project,
              reviewers: project.reviewers.map((r) =>
                r.name === G6.name ? { ...r, needed: undefined } : r,
              ),
            }
          : project,
        NUMBER,
        { ...original, api },
      ),
    );
    return [gates, result.conclusion];
  }
  test('an existing numeric session limit alone passes the request and publisher without review', () => {
    expect(input('guarded-paths', [path])).toBe(true);
    expect(ordinary).not.toBe(source);
    expect(decisions(source, ordinary)).toEqual([[], 'success']);
  });
  test('a malformed comparison cannot waive G6 even at the direct proof API', () => {
    expect(
      factorySettingsOnly(
        project.repo,
        FACTORY,
        () => {
          throw new Error('unexpected read');
        },
        HEAD,
        { ...ahead([]), files: null } as unknown as Comparison,
      ),
    ).toBe(false);
  });
  test('a fork still needs G6 even when only a limit differs', () => {
    expect(decisions(source, ordinary, file(path), { fork: true })[1]).toBe(
      'failure',
    );
  });
  test('a second file prevents the exemption even if it is documentation', () => {
    expect(
      decisions(source, ordinary, file(path), { extraFile: true }),
    ).toEqual([['g6'], 'failure']);
  });
  test('the request keeps G6 on a different target branch', () => {
    expect(
      decisions(source, ordinary, file(path), { base: 'other' })[0],
    ).toEqual(['g6']);
  });
  test('a reviewer required on every path has no settings exemption', () => {
    expect(
      decisions(source, ordinary, file(path), { mandatory: true })[1],
    ).toBe('failure');
  });
  test('the previous name of a rename into ordinary settings still owes G6', () => {
    expect(
      decisions(source, ordinary, {
        ...file('.factory/routes.yml'),
        status: 'renamed',
        previous_filename: path,
      }),
    ).toEqual([['g6'], 'failure']);
  });
  test.each<[string, BlobOptions]>([
    ['symbolic link', { mode: '120000' }],
    ['executable', { mode: '100755' }],
    ['truncated tree', { truncated: true }],
    ['malformed blob', { blob: { content: [] } }],
    ['invalid size', { blob: { size: -1 } }],
    ['non-integral size', { blob: { size: 0.5 } }],
    ['oversize blob', { blob: { size: 262145 } }],
    ['excess encoded bytes', { blob: { size: 1 } }],
  ])('%s fails closed', (_, options) => {
    expect(decisions(source, ordinary, file(path), options)).toEqual([
      ['g6'],
      'failure',
    ]);
  });
  test.each([
    [
      'policy',
      ordinary.replace(
        /maxRounds: (\d+)/,
        (_, n) => 'maxRounds: ' + (n === '3' ? '2' : '3'),
      ),
    ],
    ['removing the gate', ordinary.replace('gates: [g6]', 'gates: []')],
    [
      'publisher',
      ordinary.replace('workflow: review-gates.yml', 'workflow: other.yml'),
    ],
    [
      'product queue',
      ordinary.replace(
        'branchPrefix: mergify/merge-queue/',
        'branchPrefix: other/queue/',
      ),
    ],
    [
      'publisher identity',
      ordinary.replace(/slug: [^\n]+-review-gates/, 'slug: other-app'),
    ],
    [
      'factory queue',
      ordinary.replace(
        'variable: FACTORY_MERGE_QUEUE',
        'variable: OTHER_QUEUE',
      ),
    ],
    [
      'known new limit',
      ordinary.replace(
        /secondSessionMarginPct: \d+/,
        '$&\n  weeklyPaceMarginPct: 5',
      ),
    ],
    ['new key', ordinary + '\nunknown: 1\n'],
    ['removed key', ordinary.replace(/secondSessionMarginPct: \d+/, '')],
    ['duplicate', ordinary + '\nusage: {}\n'],
    ['anchor', ordinary.replace('usage:', 'usage: &limits')],
    [
      'alias',
      ordinary.replace('usage:', 'usage: &limits') + '\nextra: *limits\n',
    ],
    ['invalid YAML', '['],
  ])('%s keeps G6', (_, after) => {
    expect(after).not.toBe(ordinary);
    expect(decisions(source, after)).toEqual([['g6'], 'failure']);
  });
  test('a missing or unreadable file cannot waive G6', () => {
    expect(
      decisions(source, ordinary, file(path), { unreadable: true }),
    ).toEqual([['g6'], 'failure']);
    expect(decisions('', '')).toEqual([['g6'], 'failure']);
    expect(decisions('[', ordinary)).toEqual([['g6'], 'failure']);
  });
  test('a rename, even with identical content, cannot prove a settings edit', () => {
    expect(
      decisions(source, source, { ...file(path), status: 'renamed' }),
    ).toEqual([['g6'], 'failure']);
  });
});
