import { expect, test } from 'vitest';
import { differingPaths, type ChangedFile } from '../patch-comparison.ts';
import { G6_APPROVAL, PRODUCT_REPO } from '../project.ts';
import { diffForPaths } from '../review-prompt.ts';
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
import type { Runner } from '../runner.ts';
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

const file = (
  filename: string,
  patch = `@@ -1,1 +1,1 @@\n-old\n+${filename}`,
  status = 'modified',
): ChangedFile => ({
  filename,
  status,
  additions: (patch.match(/^\+/gm) ?? []).length,
  deletions: (patch.match(/^-/gm) ?? []).length,
  patch,
});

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

/** A runner that answers GitHub's compare API from a table, and counts reads. */
function compares(
  table: Record<string, { status?: string; files?: ChangedFile[] } | 'missing'>,
): Runner & { reads: string[] } {
  const reads: string[] = [];
  const run = ((command: string, args: string[]) => {
    const path = args[1] ?? '';
    reads.push(path);
    const key = /\/compare\/([0-9a-f]{40}\.\.\.[0-9a-f]{40})$/.exec(path)?.[1];
    const answer = command === 'gh' && key ? table[key] : undefined;
    if (!answer || answer === 'missing')
      return { code: 1, stdout: '', stderr: 'HTTP 404: Not Found' };
    return { code: 0, stdout: JSON.stringify(answer), stderr: '' };
  }) as Runner & { reads: string[] };
  run.reads = reads;
  return run;
}

const target = (reviewer: 'g5' | 'g6' = 'g6') => ({
  repo: REPO,
  number: 7,
  reviewer,
  head: HEAD,
});
const pull = { base: { sha: BASE } };

/** The pull request changed `scripts/a.ts` at the approved head, and changes it again. */
function pushAfterApproval(
  extra: { delta?: ChangedFile[]; atHead?: ChangedFile[] } = {},
) {
  return compares({
    [`${APPROVED}...${HEAD}`]: {
      status: 'ahead',
      files: [
        file('scripts/a.ts', '@@ -2,1 +2,1 @@\n-x\n+y'),
        ...(extra.delta ?? []),
      ],
    },
    [`${BASE}...${APPROVED}`]: {
      status: 'ahead',
      files: [file('scripts/a.ts', '@@ -1,1 +1,1 @@\n-old\n+x')],
    },
    [`${BASE}...${HEAD}`]: {
      status: 'ahead',
      files: [
        file('scripts/a.ts', '@@ -1,1 +1,1 @@\n-old\n+y'),
        ...(extra.atHead ?? []),
      ],
    },
  });
}

test('the review policy turns delta reviews off per gate and names risk tiers per class and for unmatched paths', () => {
  const legacy = policyOf();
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

test('differingPaths lists the files whose own change differs between two heads, line numbers left out', () => {
  const same = file('scripts/same.ts', '@@ -1,1 +1,1 @@\n-a\n+b');
  const moved = file('scripts/same.ts', '@@ -9,1 +9,1 @@\n-a\n+b');
  expect(
    differingPaths(
      [
        same,
        file('scripts/changed.ts', '@@ -1 +1 @@\n-a\n+b'),
        file('scripts/dropped.ts'),
      ],
      [
        moved,
        file('scripts/changed.ts', '@@ -1 +1 @@\n-a\n+c'),
        file('scripts/added.ts'),
      ],
    ),
  ).toEqual(['scripts/added.ts', 'scripts/changed.ts', 'scripts/dropped.ts']);
  // A file without a patch at either side cannot be ruled out.
  expect(
    differingPaths(
      [{ ...same, patch: undefined }],
      [{ ...same, patch: undefined }],
    ),
  ).toEqual(['scripts/same.ts']);
  // A rename gives both names.
  expect(
    differingPaths(
      [],
      [
        {
          ...file('scripts/new.ts'),
          previous_filename: 'scripts/old.ts',
          status: 'renamed',
        },
      ],
    ),
  ).toEqual(['scripts/new.ts', 'scripts/old.ts']);
  // A list GitHub may have cut short rules nothing out.
  expect(
    differingPaths(
      Array.from({ length: 300 }, (_, i) => file(`f${i}`)),
      [],
    ),
  ).toBeUndefined();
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

test('a push after an approval that touches no risk path gets a delta review of the pull request paths changed since', () => {
  const run = pushAfterApproval({
    // A merge of the base brought this in; the pull request does not change it.
    delta: [file('.github/workflows/ci.yml')],
  });
  const scope = decideScope(
    run,
    target(),
    pull,
    [g6('approved', APPROVED, 1)],
    LOGIN,
    {
      policy: policyOf(RISKY),
    },
  );
  expect(scope).toEqual({
    kind: 'delta',
    from: APPROVED,
    paths: ['scripts/a.ts'],
  });
  expect(run.reads).toEqual([
    `repos/${REPO}/compare/${APPROVED}...${HEAD}`,
    `repos/${REPO}/compare/${BASE}...${APPROVED}`,
    `repos/${REPO}/compare/${BASE}...${HEAD}`,
  ]);
  expect(scopeText(scope)).toBe(
    'delta review of the change since aaaaaaaa: scripts/a.ts',
  );
  expect(scopeBrief(scope)).toBe('delta from aaaaaaaa');
});

test('a file whose own change differs only because the base moved under it is in the delta, though the compare between the heads skips it', () => {
  // `scripts/kept.ts` is the same file at both heads, but the base changed it,
  // so the pull request now undoes that change: the reviewer must see it.
  const run = compares({
    [`${APPROVED}...${HEAD}`]: {
      status: 'ahead',
      files: [file('scripts/a.ts')],
    },
    [`${BASE}...${APPROVED}`]: {
      status: 'ahead',
      files: [
        file('scripts/a.ts', '@@ -1 +1 @@\n-x\n+y'),
        file('scripts/kept.ts', '@@ -1 +1 @@\n-old\n+mine'),
      ],
    },
    [`${BASE}...${HEAD}`]: {
      status: 'ahead',
      files: [
        file('scripts/a.ts', '@@ -1 +1 @@\n-x\n+z'),
        file('scripts/kept.ts', '@@ -1 +1 @@\n-new\n+mine'),
      ],
    },
  });
  expect(
    decideScope(run, target(), pull, [g6('approved', APPROVED, 1)], LOGIN, {
      policy: policyOf(RISKY),
    }),
  ).toEqual({
    kind: 'delta',
    from: APPROVED,
    paths: ['scripts/a.ts', 'scripts/kept.ts'],
  });
});

test.each([
  [
    'a class the policy puts in a risk tier for the gate',
    {
      delta: [file('.github/workflows/ci.yml')],
      atHead: [file('.github/workflows/ci.yml')],
    },
    'the change since aaaaaaaa touches a risk path: .github/workflows/ci.yml is in the ci class, a risk tier for G6',
  ],
  [
    'a path no class matches, with unmatched paths a risk tier',
    { delta: [file('package.json')], atHead: [file('package.json')] },
    'the change since aaaaaaaa touches a risk path: package.json matches no class, and unmatched paths are a risk tier for G6',
  ],
  [
    'script-read Markdown',
    { delta: [file('AGENTS.md')], atHead: [file('AGENTS.md')] },
    'the change since aaaaaaaa touches a risk path: AGENTS.md is script-read Markdown',
  ],
])('a delta that touches %s gets a full review', (_, extra, reason) => {
  expect(
    decideScope(
      pushAfterApproval(extra),
      target(),
      pull,
      [g6('approved', APPROVED, 1)],
      LOGIN,
      {
        policy: policyOf(RISKY),
      },
    ),
  ).toEqual({ kind: 'full', from: APPROVED, reason });
});

test('the same delta is a delta review for a gate it is no risk for', () => {
  const extra = {
    delta: [file('.github/workflows/ci.yml')],
    atHead: [file('.github/workflows/ci.yml')],
  };
  expect(
    decideScope(
      pushAfterApproval(extra),
      target('g5'),
      pull,
      [g5('APPROVE', APPROVED, 1)],
      LOGIN,
      {
        policy: policyOf(RISKY),
      },
    ),
  ).toEqual({
    kind: 'delta',
    from: APPROVED,
    paths: ['.github/workflows/ci.yml', 'scripts/a.ts'],
  });
});

test.each([
  [
    'rewritten by a force push (no longer an ancestor)',
    { status: 'diverged', files: [file('scripts/a.ts')] },
    'aaaaaaaa is not an ancestor of cccccccc: the branch was rewritten since the approval',
  ],
  [
    'gone from GitHub',
    'missing' as const,
    'GitHub would not compare aaaaaaaa with cccccccc, so the approved head may have been rewritten',
  ],
  [
    'too far behind to list every file',
    {
      status: 'ahead',
      files: Array.from({ length: 300 }, (_, i) => file(`scripts/f${i}.ts`)),
    },
    'GitHub may have cut the files changed since aaaaaaaa short',
  ],
])('an approved head %s falls back to a full review', (_, delta, reason) => {
  const run = compares({ [`${APPROVED}...${HEAD}`]: delta });
  expect(
    decideScope(run, target(), pull, [g6('approved', APPROVED, 1)], LOGIN, {
      policy: policyOf(RISKY),
    }),
  ).toEqual({ kind: 'full', from: APPROVED, reason });
});

test('an unreadable own change, a fork, delta reviews turned off or no earlier approval each give a full review', () => {
  const comments = [g6('approved', APPROVED, 1)];
  const unreadable = compares({
    [`${APPROVED}...${HEAD}`]: { status: 'ahead', files: [] },
  });
  expect(decideScope(unreadable, target(), pull, comments, LOGIN)).toEqual({
    kind: 'full',
    from: APPROVED,
    reason:
      "could not read the pull request's own change at both heads to compare them",
  });
  const none = compares({});
  expect(
    decideScope(none, target(), pull, comments, LOGIN, { fork: true }),
  ).toEqual({
    kind: 'full',
    from: APPROVED,
    reason: "a fork's head is reviewed whole",
  });
  expect(
    decideScope(none, target(), pull, comments, LOGIN, {
      policy: policyOf({ ...RISKY, delta: { g6: false } }),
    }),
  ).toEqual({
    kind: 'full',
    from: APPROVED,
    reason: 'delta reviews are off for G6 in the review policy',
  });
  expect(decideScope(none, target(), pull, [], LOGIN)).toEqual({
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
  expect(scopeText({ kind: 'delta', from: APPROVED, paths: [] })).toBe(
    'delta review of the change since aaaaaaaa, which only merges the base',
  );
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

test('two gates deciding their scope in one request read each comparison once', () => {
  const run = pushAfterApproval();
  const reads = new Map();
  const comments = [g6('approved', APPROVED, 1), g5('APPROVE', APPROVED, 2)];
  for (const gate of ['g5', 'g6'] as const)
    expect(
      decideScope(run, target(gate), pull, comments, LOGIN, { reads }),
    ).toEqual({ kind: 'delta', from: APPROVED, paths: ['scripts/a.ts'] });
  expect(run.reads).toHaveLength(3);
});

test('a delta with more paths than a review row keeps is a full review', () => {
  // 299 files dropped and 299 renamed since the approval: 897 paths.
  const run = compares({
    [`${APPROVED}...${HEAD}`]: { status: 'ahead', files: [] },
    [`${BASE}...${APPROVED}`]: {
      status: 'ahead',
      files: Array.from({ length: 299 }, (_, i) => file(`scripts/a${i}.ts`)),
    },
    [`${BASE}...${HEAD}`]: {
      status: 'ahead',
      files: Array.from({ length: 299 }, (_, i) => ({
        ...file(`scripts/b${i}.ts`),
        previous_filename: `scripts/c${i}.ts`,
        status: 'renamed',
      })),
    },
  });
  expect(
    decideScope(run, target(), pull, [g6('approved', APPROVED, 1)], LOGIN),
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
      decideScope(pushAfterApproval(), productTarget(), pull, comments, LOGIN, {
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
      decideScope(pushAfterApproval(), productTarget(), pull, comments, LOGIN, {
        policy,
        checkGuarded: () => false,
      }),
    ).toEqual({ kind: 'delta', from: APPROVED, paths: ['scripts/a.ts'] });
    // The hook makes G6 owed, not G5: a G5 delta is not widened by it.
    expect(
      decideScope(
        pushAfterApproval(),
        productTarget('g5'),
        pull,
        [g5('APPROVE', APPROVED, 1)],
        LOGIN,
        { policy, checkGuarded: guarded },
      ),
    ).toMatchObject({ kind: 'delta' });
  },
);

test('a guarded-paths hook error gives a product a full G6 review, and an explicit policy without the floor does not ask the hook', () => {
  const comments = [g6('approved', APPROVED, 1)];
  expect(
    decideScope(pushAfterApproval(), productTarget(), pull, comments, LOGIN, {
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
    decideScope(pushAfterApproval(), productTarget(), pull, comments, LOGIN, {
      policy: policyOf({ ...FLOOR, guardedPathsFloor: false }),
      checkGuarded: () => {
        throw new Error('not asked');
      },
    }),
  ).toMatchObject({ kind: 'delta' });
  // The factory's own pull requests are governed by its policy alone.
  expect(
    decideScope(pushAfterApproval(), target(), pull, comments, LOGIN, {
      policy: policyOf(),
      checkGuarded: () => true,
    }),
  ).toMatchObject({ kind: 'delta' });
});

test('a product pull request labelled for G6 gets a full G6 review, with nothing read', () => {
  for (const name of ['needs-g6', 'risk:auth']) {
    const none = compares({});
    expect(
      decideScope(
        none,
        productTarget(),
        { ...pull, labels: [{ name }] },
        [g6('approved', APPROVED, 1)],
        LOGIN,
        { policy: policyOf(), checkGuarded: () => false },
      ),
    ).toEqual({
      kind: 'full',
      from: APPROVED,
      reason: 'the pull request is labelled for G6',
    });
    expect(none.reads).toEqual([]);
  }
});

test('diffForPaths keeps the sections of the wanted paths, and every section whose paths it cannot read', () => {
  const section = (...lines: string[]) => [...lines, ''].join('\n');
  const quoted = section(
    'diff --git "a/\\303\\244.ts" "b/\\303\\244.ts"',
    '--- "a/\\303\\244.ts"',
    '+++ "b/\\303\\244.ts"',
    '@@ -1 +1 @@',
    '-x',
    '+y',
  );
  const renamed = section(
    'diff --git a/scripts/old.ts b/scripts/new.ts',
    'similarity index 100%',
    'rename from scripts/old.ts',
    'rename to scripts/new.ts',
  );
  const binary = section(
    'diff --git a/icon.png b/icon.png',
    'index 1111111..2222222 100644',
    'Binary files a/icon.png and b/icon.png differ',
  );
  const mode = section(
    'diff --git a/run.sh b/run.sh',
    'old mode 100644',
    'new mode 100755',
  );
  const spaced = (name: string) =>
    section(
      `diff --git a/${name} b/${name}`,
      `--- a/${name}\t`,
      `+++ b/${name}\t`,
      '@@ -1 +1 @@',
      '-x',
      '+y',
    );
  const diff = [
    quoted,
    renamed,
    binary,
    mode,
    spaced('my file.ts'),
    spaced('other file.ts'),
  ].join('');
  expect(diffForPaths(diff, ['scripts/old.ts'])).toBe(quoted + renamed);
  expect(diffForPaths(diff, ['scripts/new.ts'])).toBe(quoted + renamed);
  expect(diffForPaths(diff, ['icon.png', 'run.sh'])).toBe(
    quoted + binary + mode,
  );
  expect(diffForPaths(diff, ['my file.ts'])).toBe(
    quoted + spaced('my file.ts'),
  );
  expect(diffForPaths(diff, [])).toBe(quoted);
});
