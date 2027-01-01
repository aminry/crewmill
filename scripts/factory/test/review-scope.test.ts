import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { tierOfDelta } from '../review-tier-read.ts';
import { G6_APPROVAL, PRODUCT_REPO } from '../project.ts';
import type { DeltaHeads, OwnDelta, OwnDeltaReader } from '../review-delta.ts';
import { parse } from 'yaml';
import { validateProjectConfig } from '../project-file.ts';
import type { ProjectFile, ReviewPolicy } from '../project-types.ts';
import { compiledReviewPolicy } from '../review-policy.ts';
import {
  approvedHead,
  decideScope,
  readStoredScope,
  scopeBrief,
  scopeText,
} from '../review-scope.ts';
import type { ReviewComment } from '../review-facts.ts';
import { defaultProjectYaml } from './project-fixture.ts';

const REPO = 'acme/crewmill';
const LOGIN = 'acme-owner';
const BASE = 'b'.repeat(40);
const APPROVED = 'a'.repeat(40);
const HEAD = 'c'.repeat(40);
const OTHER = 'e'.repeat(40);

function policyOf(policy?: ReviewPolicy) {
  return compiledReviewPolicy({
    g6Approval: G6_APPROVAL,
    roles: {
      g5: { label: 'reviewer', header: '### G5 review of #{number} at {head}' },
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
    scriptReadMarkdown: ['AGENTS.md', 'CLAUDE.md'],
    ...(policy ? { policy } : {}),
  } satisfies ProjectFile['review']);
}

const RISKY: ReviewPolicy = {
  maxRounds: 2,
  default: ['g5', 'g6'],
  defaultRisk: ['g6'],
  classes: [
    { name: 'docs', paths: [{ source: '^docs/', flags: '' }], gates: [] },
    {
      name: 'ci',
      paths: [{ source: '^\\.github/', flags: '' }],
      gates: ['g6'],
      risk: ['g6'],
    },
    {
      name: 'code',
      paths: [{ source: '^scripts/', flags: '' }],
      gates: ['g5', 'g6'],
    },
  ],
};

const g6 = (
  word: 'approved' | 'changes' | 'withdrawn',
  head: string,
  id: number,
): ReviewComment => ({
  body: `g6-${word} ${head}\n\nChecked.`,
  author: LOGIN,
  id,
  createdAt: '2026-12-23T00:00:00Z',
});

const g5 = (
  word: 'APPROVE' | 'CHANGES' | 'WITHDRAWN',
  head: string,
  id: number,
): ReviewComment => ({
  body: `### G5 review of #7 at ${head}\n\n**${word}**`,
  author: LOGIN,
  id,
  createdAt: '2026-12-23T00:00:00Z',
});

/** A reader that gives one change since the approved head, and records what it was asked. */
function changes(
  answer: OwnDelta,
): OwnDeltaReader & { reads: [string, DeltaHeads][] } {
  const reads: [string, DeltaHeads][] = [];
  const read = ((repo: string, heads: DeltaHeads) => {
    reads.push([repo, heads]);
    return answer;
  }) as OwnDeltaReader & { reads: [string, DeltaHeads][] };
  read.reads = reads;
  return read;
}

const own = (paths: string[], conflicts: string[] = []): OwnDelta => ({
  onto: BASE,
  paths,
  conflicts,
  diff: '',
});

const target = (reviewer: 'g5' | 'g6' = 'g6') => ({
  repo: REPO,
  number: 7,
  reviewer,
  head: HEAD,
});
const pull = { base: { sha: BASE } };

/** The pull request changed `scripts/a.ts` again since the approved head. */
const pushAfterApproval = (extra: string[] = []) =>
  changes(own(['scripts/a.ts', ...extra].sort()));

test('the review policy turns delta reviews off per gate and names risk tiers per class and for unmatched paths', () => {
  const legacy = policyOf();
  expect(legacy.needsG6Delta).toBe(false);
  expect(() =>
    policyOf({ ...RISKY, needsG6Delta: 'true' as unknown as boolean }),
  ).toThrow('needsG6Delta');
  expect(legacy.deltaReviews('g5')).toBe(true);
  expect(legacy.deltaReviews('g6')).toBe(true);
  // The floor is always a risk tier, for every gate.
  expect(legacy.riskFor('g5', 'AGENTS.md')).toBe(
    'AGENTS.md is script-read Markdown',
  );
  expect(legacy.riskFor('g6', 'scripts/../x.ts')).toBe(
    'scripts/../x.ts has a .. segment',
  );
  expect(legacy.riskFor('g6', 'scripts/a.ts')).toBeUndefined();

  const risky = policyOf({ ...RISKY, delta: { g5: false } });
  expect(risky.deltaReviews('g5')).toBe(false);
  expect(risky.deltaReviews('g6')).toBe(true);
  expect(risky.riskFor('g6', '.github/workflows/ci.yml')).toBe(
    '.github/workflows/ci.yml is in the ci class, a risk tier for G6',
  );
  expect(risky.riskFor('g5', '.github/workflows/ci.yml')).toBeUndefined();
  expect(risky.riskFor('g6', 'package.json')).toBe(
    'package.json matches no class, and unmatched paths are a risk tier for G6',
  );
  expect(risky.riskFor('g5', 'package.json')).toBeUndefined();
  // First match wins, as for gates: a docs path is never a risk.
  expect(risky.riskFor('g6', 'docs/a.md')).toBeUndefined();
  expect(risky.riskFor('g6', 'scripts/a.ts')).toBeUndefined();
});

test.each([
  [
    { ...RISKY, delta: { g7: true } },
    'project.review.policy.delta names an unknown gate',
  ],
  [
    { ...RISKY, defaultRisk: ['g7'] },
    'project.review.policy.defaultRisk contains an unknown gate',
  ],
  [
    {
      ...RISKY,
      classes: [
        {
          name: 'ci',
          paths: [{ source: '^x', flags: '' }],
          gates: [],
          risk: ['g7'],
        },
      ],
    },
    'project.review.policy.classes[0].risk contains an unknown gate',
  ],
] as [ReviewPolicy, string][])(
  'a policy naming an unknown gate for delta reviews is refused: %#',
  (policy, message) => {
    expect(() => policyOf(policy)).toThrow(message);
  },
);

test('the example project file accepts the delta switch and risk tiers, and refuses a wrong type', () => {
  const config = parse(defaultProjectYaml()) as ProjectFile;
  config.review.policy = { ...RISKY, delta: { g5: false, g6: true } };
  expect(validateProjectConfig(config, 'main').review.policy).toMatchObject({
    delta: { g5: false, g6: true },
    defaultRisk: ['g6'],
    classes: expect.arrayContaining([
      expect.objectContaining({ name: 'ci', risk: ['g6'] }),
    ]),
  });
  for (const bad of [
    { ...RISKY, delta: { g6: 'no' } },
    { ...RISKY, delta: { G6: true } },
    { ...RISKY, defaultRisk: 'g6' },
    { ...RISKY, classes: [{ ...RISKY.classes[1]!, risk: ['g6', 'g6'] }] },
    { ...RISKY, delta: { g7: false } },
  ]) {
    config.review.policy = bad as ReviewPolicy;
    expect(
      () => validateProjectConfig(config, 'main'),
      JSON.stringify(bad),
    ).toThrow();
  }
});

test('the approved head is the latest approval, kept by a later CHANGES and dropped by a withdrawal', () => {
  expect(approvedHead([], target(), LOGIN)).toBeUndefined();
  expect(approvedHead([g6('approved', APPROVED, 1)], target(), LOGIN)).toBe(
    APPROVED,
  );
  expect(
    approvedHead(
      [g6('approved', APPROVED, 1), g6('changes', OTHER, 2)],
      target(),
      LOGIN,
    ),
  ).toBe(APPROVED);
  expect(
    approvedHead(
      [g6('approved', APPROVED, 1), g6('withdrawn', APPROVED, 2)],
      target(),
      LOGIN,
    ),
  ).toBeUndefined();
  // An approval of this very head is no earlier head.
  expect(
    approvedHead([g6('approved', HEAD, 1)], target(), LOGIN),
  ).toBeUndefined();
  // Another login, or the other gate, does not count.
  expect(
    approvedHead(
      [{ ...g6('approved', APPROVED, 1), author: 'stranger' }],
      target(),
      LOGIN,
    ),
  ).toBeUndefined();
  expect(
    approvedHead([g6('approved', APPROVED, 1)], target('g5'), LOGIN),
  ).toBeUndefined();
  expect(approvedHead([g5('APPROVE', APPROVED, 1)], target('g5'), LOGIN)).toBe(
    APPROVED,
  );
  expect(
    approvedHead(
      [g5('APPROVE', APPROVED, 1), g5('WITHDRAWN', APPROVED, 2)],
      target('g5'),
      LOGIN,
    ),
  ).toBeUndefined();
});

test('a push after an approval that touches no risk path gets a delta review of the paths of its own change since', () => {
  const read = pushAfterApproval();
  const scope = decideScope(
    target(),
    pull,
    [g6('approved', APPROVED, 1)],
    LOGIN,
    { policy: policyOf(RISKY), delta: read },
  );
  expect(scope).toEqual({
    kind: 'delta',
    from: APPROVED,
    paths: ['scripts/a.ts'],
  });
  expect(read.reads).toEqual([
    [REPO, { from: APPROVED, head: HEAD, base: BASE }],
  ]);
  expect(scopeText(scope)).toBe(
    'delta review of the change since aaaaaaaa: scripts/a.ts',
  );
  expect(scopeBrief(scope)).toBe('delta from aaaaaaaa');
});

test('a base merge with no change of the pull request own is an empty delta review, whatever the base brought in', () => {
  const scope = decideScope(
    target(),
    pull,
    [g6('approved', APPROVED, 1)],
    LOGIN,
    { policy: policyOf(RISKY), delta: changes(own([])) },
  );
  expect(scope).toEqual({ kind: 'delta', from: APPROVED, paths: [] });
  expect(scopeText(scope)).toBe(
    'delta review of the change since aaaaaaaa, which only merges the base',
  );
});

test.each([
  [
    'a class the policy puts in a risk tier for the gate',
    '.github/workflows/ci.yml',
    'the change since aaaaaaaa touches a risk path: .github/workflows/ci.yml is in the ci class, a risk tier for G6',
  ],
  [
    'a path no class matches, with unmatched paths a risk tier',
    'package.json',
    'the change since aaaaaaaa touches a risk path: package.json matches no class, and unmatched paths are a risk tier for G6',
  ],
  [
    'script-read Markdown',
    'AGENTS.md',
    'the change since aaaaaaaa touches a risk path: AGENTS.md is script-read Markdown',
  ],
])('a delta that touches %s gets a full review', (_, path, reason) => {
  expect(
    decideScope(target(), pull, [g6('approved', APPROVED, 1)], LOGIN, {
      policy: policyOf(RISKY),
      delta: pushAfterApproval([path]),
    }),
  ).toEqual({ kind: 'full', from: APPROVED, reason });
});

test('a publisher edit after approval requires a full G6 scope under the committed policy', () => {
  const config = validateProjectConfig(
    parse(
      readFileSync(
        new URL('../../../.factory/project.yml', import.meta.url),
        'utf8',
      ),
    ),
    'main',
  );
  expect(
    decideScope(target(), pull, [g6('approved', APPROVED, 1)], LOGIN, {
      policy: compiledReviewPolicy(config.review),
      delta: pushAfterApproval(['scripts/ci/review-gates-publish.ts']),
    }),
  ).toMatchObject({ kind: 'full', from: APPROVED });
});

test('a path that only conflicted is a risk like any other in the delta', () => {
  expect(
    decideScope(target(), pull, [g6('approved', APPROVED, 1)], LOGIN, {
      policy: policyOf(RISKY),
      delta: changes(own(['package.json'], ['package.json'])),
    }),
  ).toMatchObject({
    kind: 'full',
    reason: expect.stringContaining('package.json matches no class'),
  });
});

test('the same delta is a delta review for a gate it is no risk for', () => {
  expect(
    decideScope(target('g5'), pull, [g5('APPROVE', APPROVED, 1)], LOGIN, {
      policy: policyOf(RISKY),
      delta: pushAfterApproval(['.github/workflows/ci.yml']),
    }),
  ).toEqual({
    kind: 'delta',
    from: APPROVED,
    paths: ['.github/workflows/ci.yml', 'scripts/a.ts'],
  });
});

test('a change since the approved head that cannot be read falls back to a full review with the reason', () => {
  const reason =
    'the approved head aaaaaaaa could not be fetched, so the branch may have been rewritten';
  expect(
    decideScope(target(), pull, [g6('approved', APPROVED, 1)], LOGIN, {
      policy: policyOf(RISKY),
      delta: changes({ problem: reason }),
    }),
  ).toEqual({ kind: 'full', from: APPROVED, reason });
  // A reason is kept on one line and bounded, as a review row keeps it.
  const long = decideScope(
    target(),
    pull,
    [g6('approved', APPROVED, 1)],
    LOGIN,
    { delta: changes({ problem: `first\nsecond ${'x'.repeat(600)}` }) },
  );
  expect(long).toMatchObject({ kind: 'full', from: APPROVED });
  expect(readStoredScope(long)).toEqual(long);
  expect((long as { reason: string }).reason.startsWith('first second')).toBe(
    true,
  );
});

test('an unknown base, a fork, delta reviews turned off or no earlier approval each give a full review without reading the change', () => {
  const comments = [g6('approved', APPROVED, 1)];
  const none = changes(own(['scripts/a.ts']));
  expect(decideScope(target(), {}, comments, LOGIN, { delta: none })).toEqual({
    kind: 'full',
    from: APPROVED,
    reason: 'the pull request base is unknown',
  });
  expect(
    decideScope(target(), pull, comments, LOGIN, { fork: true, delta: none }),
  ).toEqual({
    kind: 'full',
    from: APPROVED,
    reason: "a fork's head is reviewed whole",
  });
  expect(
    decideScope(target(), pull, comments, LOGIN, {
      policy: policyOf({ ...RISKY, delta: { g6: false } }),
      delta: none,
    }),
  ).toEqual({
    kind: 'full',
    from: APPROVED,
    reason: 'delta reviews are off for G6 in the review policy',
  });
  expect(decideScope(target(), pull, [], LOGIN, { delta: none })).toEqual({
    kind: 'full',
  });
  expect(none.reads).toEqual([]);
  expect(scopeText({ kind: 'full' })).toBe('full review');
  expect(
    scopeText({
      kind: 'delta',
      from: APPROVED,
      paths: ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
    }),
  ).toBe('delta review of the change since aaaaaaaa: a, b, c, d, e and 2 more');
  expect(scopeBrief({ kind: 'full', from: APPROVED, reason: 'x' })).toBe(
    'full',
  );
  expect(scopeBrief(undefined)).toBe('scope at start');
});

test('a stored scope reads back only when it is well formed', () => {
  const delta = { kind: 'delta', from: APPROVED, paths: ['scripts/a.ts'] };
  expect(readStoredScope(delta)).toEqual(delta);
  expect(readStoredScope({ kind: 'full' })).toEqual({ kind: 'full' });
  expect(
    readStoredScope({ kind: 'full', from: APPROVED, reason: 'why' }),
  ).toEqual({
    kind: 'full',
    from: APPROVED,
    reason: 'why',
  });
  for (const bad of [
    null,
    [],
    { kind: 'partial' },
    { kind: 'delta', from: 'abc', paths: [] },
    { kind: 'delta', from: APPROVED, paths: ['a\nb'] },
    { kind: 'delta', from: APPROVED, paths: [7] },
    {
      kind: 'delta',
      from: APPROVED,
      paths: Array.from({ length: 601 }, (_, i) => `f${i}`),
    },
    { kind: 'full', reason: '' },
    { kind: 'full', reason: 'x'.repeat(501) },
    { kind: 'full', paths: [] },
  ])
    expect(readStoredScope(bad)).toBeUndefined();
});

test('a delta with more paths than a review row keeps, or a path it cannot keep, is a full review', () => {
  for (const paths of [
    Array.from({ length: 601 }, (_, i) => `scripts/a${i}.ts`),
    ['scripts/a\nb.ts'],
    [`scripts/${'a'.repeat(1_100)}.ts`],
  ])
    expect(
      decideScope(target(), pull, [g6('approved', APPROVED, 1)], LOGIN, {
        delta: changes(own(paths)),
      }),
    ).toEqual({
      kind: 'full',
      from: APPROVED,
      reason: 'the changed paths are too many or too long to keep',
    });
});

/** The same push after an approval, on a product pull request. */
const productTarget = (reviewer: 'g5' | 'g6' = 'g6') => ({
  ...target(reviewer),
  repo: PRODUCT_REPO,
});
const FLOOR: ReviewPolicy = {
  maxRounds: null,
  default: ['g5', 'g6'],
  guardedPathsFloor: true,
  classes: [
    {
      name: 'code',
      paths: [{ source: '^scripts/', flags: '' }],
      gates: ['g5'],
    },
  ],
};

test.each([
  ['the legacy rule', undefined],
  ['the guarded-paths floor', FLOOR],
] as const)(
  'a product delta on a path its guarded-paths hook guards gets a full G6 review under %s, and an unguarded one a delta',
  (_, explicit) => {
    const policy = policyOf(explicit);
    const asked: string[][] = [];
    const guarded = (files: string[], head?: string) => {
      asked.push(files);
      expect(head).toBeUndefined();
      return files.includes('scripts/a.ts');
    };
    const comments = [g6('approved', APPROVED, 1)];
    expect(
      decideScope(productTarget(), pull, comments, LOGIN, {
        delta: pushAfterApproval(),
        policy,
        checkGuarded: guarded,
      }),
    ).toEqual({
      kind: 'full',
      from: APPROVED,
      reason:
        "the change since aaaaaaaa touches a path the project's guarded-paths rule guards, a risk tier for G6",
    });
    expect(asked).toEqual([['scripts/a.ts']]);
    expect(
      decideScope(productTarget(), pull, comments, LOGIN, {
        delta: pushAfterApproval(),
        policy,
        checkGuarded: () => false,
      }),
    ).toEqual({ kind: 'delta', from: APPROVED, paths: ['scripts/a.ts'] });
    // The hook makes G6 owed, not G5: a G5 delta is not widened by it.
    expect(
      decideScope(
        productTarget('g5'),
        pull,
        [g5('APPROVE', APPROVED, 1)],
        LOGIN,
        { policy, checkGuarded: guarded, delta: pushAfterApproval() },
      ),
    ).toMatchObject({ kind: 'delta' });
  },
);

test.each([
  'AGENTS.md',
  '.factory/project.yml',
  '.github/workflows/build.yml',
  '../weights',
  '.GITHUB/workflows/job.yml',
  '.github/workflows',
  '.Factory/project.yml',
  'agents.md',
  'file\x7f',
  '*',
])('carryPaths rejects %s', (path) => {
  expect(() => policyOf({ ...FLOOR, carryPaths: [path] })).toThrow(
    'carryPaths',
  );
});

test('guarded deltas keep the delta paths while script inputs and traversal still widen the review', () => {
  const policy = policyOf({ ...FLOOR, guardedDelta: { g6: true } });
  const scope = (path: string) =>
    decideScope(productTarget(), pull, [g6('approved', APPROVED, 1)], LOGIN, {
      policy,
      delta: changes(own([path])),
      checkGuarded: () => true,
    });
  expect(scope('scripts/a.ts')).toEqual({
    kind: 'delta',
    from: APPROVED,
    paths: ['scripts/a.ts'],
  });
  expect(scope('AGENTS.md').kind).toBe('full');
  expect(scope('scripts/../a.ts').kind).toBe('full');
  expect(() => policyOf({ ...FLOOR, guardedDelta: { g7: true } })).toThrow(
    'guardedDelta',
  );
  expect(policy.guardedDelta('g5')).toBe(false);
  for (const risk of [
    { ...FLOOR, classes: [{ ...FLOOR.classes[0]!, risk: ['g6'] }] },
    { ...FLOOR, classes: [], defaultRisk: ['g6'] },
  ]) {
    expect(
      decideScope(productTarget(), pull, [g6('approved', APPROVED, 1)], LOGIN, {
        policy: policyOf({ ...risk, guardedDelta: { g6: true } }),
        delta: pushAfterApproval(),
        checkGuarded: () => true,
      }),
    ).toMatchObject({ kind: 'full', reason: expect.stringContaining('risk') });
  }
  const delta = {
    onto: BASE,
    paths: ['scripts/a.ts'],
    conflicts: [],
    diff: 'diff --git a/scripts/a.ts b/scripts/a.ts\n--- a/scripts/a.ts\n+++ b/scripts/a.ts\n@@ -1 +1 @@\n-old\n+new\n',
  };
  const seen: string[][] = [];
  expect(
    tierOfDelta(PRODUCT_REPO, delta, APPROVED, HEAD, [], policy, (files) => {
      seen.push(files);
      return true;
    }),
  ).toMatchObject({ from: APPROVED, head: HEAD, tier: 3 });
  expect(seen).toEqual([['scripts/a.ts']]);
  const comments = [g6('approved', APPROVED, 1)];
  const target = productTarget();
  expect(
    decideScope(target, pull, comments, LOGIN, {
      policy,
      fork: true,
      delta: pushAfterApproval(),
    }).kind,
  ).toBe('full');
  expect(
    decideScope(target, pull, comments, LOGIN, {
      policy,
      delta: changes({ problem: 'unreadable' }),
    }).kind,
  ).toBe('full');
  const disabled = policyOf({
    ...FLOOR,
    guardedDelta: { g6: true },
    delta: { g6: false },
  });
  expect(
    decideScope(target, pull, comments, LOGIN, {
      policy: disabled,
      delta: pushAfterApproval(),
    }).kind,
  ).toBe('full');
});

test('a guarded-paths hook error gives a product a full G6 review, and an explicit policy without the floor does not ask the hook', () => {
  const comments = [g6('approved', APPROVED, 1)];
  expect(
    decideScope(productTarget(), pull, comments, LOGIN, {
      delta: pushAfterApproval(),
      policy: policyOf(),
      checkGuarded: () => {
        throw new Error('Invalid project review-path verdict');
      },
    }),
  ).toMatchObject({
    kind: 'full',
    reason: expect.stringContaining('guarded-paths'),
  });
  expect(
    decideScope(productTarget(), pull, comments, LOGIN, {
      delta: pushAfterApproval(),
      policy: policyOf({ ...FLOOR, guardedPathsFloor: false }),
      checkGuarded: () => {
        throw new Error('not asked');
      },
    }),
  ).toMatchObject({ kind: 'delta' });
  // The factory's own pull requests are governed by its policy alone.
  expect(
    decideScope(target(), pull, comments, LOGIN, {
      delta: pushAfterApproval(),
      policy: policyOf(),
      checkGuarded: () => true,
    }),
  ).toMatchObject({ kind: 'delta' });
});

test('needs-g6 delta scope requires opt-in, standing approval and a safe change', () => {
  const labelled = { ...pull, labels: [{ name: 'needs-g6' }] };
  const approved = [g6('approved', APPROVED, 1)];
  const enabled = { ...FLOOR, guardedPathsFloor: false, needsG6Delta: true };
  const options = {
    policy: policyOf(enabled),
    delta: pushAfterApproval(),
    checkGuarded: () => false,
  };
  expect(
    decideScope(productTarget(), labelled, approved, LOGIN, options),
  ).toEqual({
    kind: 'delta',
    from: APPROVED,
    paths: ['scripts/a.ts'],
  });
  expect(decideScope(productTarget(), labelled, [], LOGIN, options).kind).toBe(
    'full',
  );
  for (const overrides of [
    { policy: policyOf({ ...enabled, needsG6Delta: false }) },
    { policy: policyOf({ ...enabled, delta: { g6: false } }) },
    { policy: policyOf({ ...enabled, classes: [], defaultRisk: ['g6'] }) },
    {
      policy: policyOf({
        ...enabled,
        classes: [{ ...FLOOR.classes[0]!, risk: ['g6'] }],
      }),
    },
    { delta: pushAfterApproval(['AGENTS.md']) },
    { checkGuarded: () => true },
    {
      checkGuarded: () => {
        throw new Error('hook failed');
      },
    },
    { fork: true },
  ]) {
    expect(
      decideScope(productTarget(), labelled, approved, LOGIN, {
        ...options,
        ...overrides,
      }).kind,
    ).toBe('full');
  }
  expect(
    decideScope(
      productTarget(),
      { ...labelled, labels: [...labelled.labels, { name: 'risk:auth' }] },
      approved,
      LOGIN,
      options,
    ).kind,
  ).toBe('full');
  expect(
    decideScope(productTarget(), labelled, approved, LOGIN, {
      ...options,
      policy: policyOf({ ...enabled, guardedDelta: { g6: true } }),
      checkGuarded: () => true,
    }).kind,
  ).toBe('delta');
});

test('a product pull request labelled for G6 gets a full G6 review, with nothing read', () => {
  for (const name of ['needs-g6', 'risk:auth']) {
    const none = pushAfterApproval();
    expect(
      decideScope(
        productTarget(),
        { ...pull, labels: [{ name }] },
        [g6('approved', APPROVED, 1)],
        LOGIN,
        {
          policy: policyOf({ ...FLOOR, guardedDelta: { g6: true } }),
          checkGuarded: () => false,
          delta: none,
        },
      ),
    ).toEqual({
      kind: 'full',
      from: APPROVED,
      reason: 'the pull request is labelled for G6',
    });
    expect(none.reads).toEqual([]);
  }
});
