import { expect, test } from 'vitest';
import { FACTORY, G6_APPROVAL, PRODUCT, reviewGateFor } from '../project.ts';
import type { ProjectFile, ReviewPolicy } from '../project-types.ts';
import { revertPathsGuarded } from '../main-revert.ts';
import {
  carriedGates,
  g6Required,
  requiredGates,
  reviewFreeGate,
} from '../review-gates-owed.ts';
import { compiledReviewPolicy, productPolicyGates } from '../review-policy.ts';
import { guardedPathOf } from '../review-tier-read.ts';
import type { Runner } from '../runner.ts';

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

function filesRunner(repo: string, number: number, files: string[]): Runner {
  return (command, args) => {
    if (command !== 'gh' || args[0] !== 'api')
      return { code: 1, stdout: '', stderr: `unexpected ${command}` };
    const match = new RegExp(
      `^repos/${repo.replace('/', '\\/')}/pulls/${number}/files\\?per_page=100&page=(\\d+)$`,
    ).exec(args[1] ?? '');
    if (!match) return { code: 1, stdout: '', stderr: `unexpected ${args[1]}` };
    const page = Number(match[1]);
    const slice = files.slice((page - 1) * 100, page * 100);
    return {
      code: 0,
      stdout: JSON.stringify(slice.map((filename) => ({ filename }))),
      stderr: '',
    };
  };
}

const HEAD = 'a'.repeat(40);

const BASE_POLICY: ReviewPolicy = {
  maxRounds: 2,
  default: ['g6'],
  classes: [
    {
      name: 'docs',
      paths: [{ source: '^docs/', flags: '' }],
      gates: [],
    },
    {
      name: 'tests',
      paths: [{ source: '^e2e/', flags: '' }],
      gates: [],
    },
    {
      name: 'auth',
      paths: [{ source: '^src/auth/', flags: '' }],
      gates: ['g6'],
    },
  ],
};

test('review.policy.guardedPathsFloor adds G6 for hook-guarded paths, keeps policy G6 paths, fails closed on hook error or incomplete lists, and leaves the factory repo unchanged', () => {
  const floorOff = policyOf(BASE_POLICY);
  const floorOn = policyOf({ ...BASE_POLICY, guardedPathsFloor: true });
  const hook = (files: string[]) =>
    files.some((file) => file.startsWith('e2e/') || file === 'src/runtime.ts');
  const failingHook = () => {
    throw new Error('guarded-paths exited 1');
  };

  // Path guarded only by the hook owes G6 with floor on, and does not with floor off.
  const hookOnlyRun = filesRunner(PRODUCT.repo, 11, ['e2e/hosted.spec.ts']);
  expect(
    requiredGates(
      hookOnlyRun,
      PRODUCT.repo,
      { number: 11 },
      HEAD,
      floorOff,
      hook,
    ),
  ).toEqual([]);
  expect(
    g6Required(hookOnlyRun, PRODUCT.repo, { number: 11 }, HEAD, floorOff, hook),
  ).toBe(false);
  expect(
    requiredGates(
      hookOnlyRun,
      PRODUCT.repo,
      { number: 11 },
      HEAD,
      floorOn,
      hook,
    ),
  ).toEqual(['g6']);
  expect(
    g6Required(hookOnlyRun, PRODUCT.repo, { number: 11 }, HEAD, floorOn, hook),
  ).toBe(true);

  // Policy's own G6 path still owes G6 with floor on or off (without needing the hook).
  let hookCalls = 0;
  const countingHook = (files: string[]) => {
    hookCalls += 1;
    return hook(files);
  };
  const policyG6Run = filesRunner(PRODUCT.repo, 12, ['src/auth/session.ts']);
  expect(
    requiredGates(
      policyG6Run,
      PRODUCT.repo,
      { number: 12 },
      HEAD,
      floorOn,
      countingHook,
    ),
  ).toEqual(['g6']);
  expect(hookCalls).toBe(0);

  // Path guarded by neither policy nor hook owes nothing.
  const clearRun = filesRunner(PRODUCT.repo, 13, ['docs/readme.md']);
  expect(
    requiredGates(clearRun, PRODUCT.repo, { number: 13 }, HEAD, floorOn, hook),
  ).toEqual([]);
  expect(
    g6Required(clearRun, PRODUCT.repo, { number: 13 }, HEAD, floorOn, hook),
  ).toBe(false);

  // Hook error fails closed so G6 is owed.
  expect(
    requiredGates(
      clearRun,
      PRODUCT.repo,
      { number: 13 },
      HEAD,
      floorOn,
      failingHook,
    ),
  ).toEqual(['g6']);
  expect(
    g6Required(
      clearRun,
      PRODUCT.repo,
      { number: 13 },
      HEAD,
      floorOn,
      failingHook,
    ),
  ).toBe(true);

  // Empty or 300+-file lists fail closed so G6 is owed even when policy default omits g6.
  const g5OnlyWithFloor = policyOf({
    maxRounds: 2,
    default: ['g5'],
    guardedPathsFloor: true,
    classes: [
      { name: 'docs', paths: [{ source: '^docs/', flags: '' }], gates: [] },
    ],
  });
  const emptyRun = filesRunner(PRODUCT.repo, 14, []);
  expect(
    requiredGates(
      emptyRun,
      PRODUCT.repo,
      { number: 14 },
      HEAD,
      g5OnlyWithFloor,
      hook,
    ),
  ).toEqual(['g5', 'g6']);
  const manyDocs = Array.from({ length: 305 }, (_, i) => `docs/p-${i}.md`);
  const largeRun = filesRunner(PRODUCT.repo, 15, manyDocs);
  expect(
    requiredGates(
      largeRun,
      PRODUCT.repo,
      { number: 15 },
      HEAD,
      g5OnlyWithFloor,
      hook,
    ),
  ).toEqual(['g5', 'g6']);
  // Hook-guarded path under default: ['g5'] unions G6 with the policy's G5 gate.
  const runtimeRun = filesRunner(PRODUCT.repo, 16, ['src/runtime.ts']);
  expect(
    requiredGates(
      runtimeRun,
      PRODUCT.repo,
      { number: 16 },
      HEAD,
      g5OnlyWithFloor,
      hook,
    ),
  ).toEqual(['g5', 'g6']);
  // Unguarded default path under default: ['g5'] owes only G5.
  const plainCodeRun = filesRunner(PRODUCT.repo, 17, ['src/plain.ts']);
  expect(
    requiredGates(
      plainCodeRun,
      PRODUCT.repo,
      { number: 17 },
      HEAD,
      g5OnlyWithFloor,
      hook,
    ),
  ).toEqual(['g5']);

  // Factory's own repository is unchanged: it never calls the product hook.
  let factoryHookCalls = 0;
  const factoryRun = filesRunner(FACTORY.repo, 18, ['e2e/hosted.spec.ts']);
  expect(
    requiredGates(
      factoryRun,
      FACTORY.repo,
      { number: 18 },
      HEAD,
      floorOn,
      () => {
        factoryHookCalls += 1;
        return true;
      },
    ),
  ).toEqual([]);
  expect(factoryHookCalls).toBe(0);
});

test('revertPathsGuarded and guardedPathOf agree with requiredGates under guardedPathsFloor', () => {
  const floorOn = policyOf({ ...BASE_POLICY, guardedPathsFloor: true });
  const hook = (files: string[]) =>
    files.some((file) => file.startsWith('e2e/'));
  const failingHook = () => {
    throw new Error('hook failed');
  };
  const manyDocs = Array.from({ length: 305 }, (_, i) => `docs/p-${i}.md`);

  const cases: {
    name: string;
    paths: string[];
    check: (files: string[], head?: string) => boolean;
    expected: boolean;
  }[] = [
    {
      name: 'hook-only',
      paths: ['e2e/hosted.spec.ts'],
      check: hook,
      expected: true,
    },
    {
      name: 'policy-g6',
      paths: ['src/auth/login.ts'],
      check: hook,
      expected: true,
    },
    { name: 'clear', paths: ['docs/guide.md'], check: hook, expected: false },
    {
      name: 'hook-error',
      paths: ['docs/guide.md'],
      check: failingHook,
      expected: true,
    },
    { name: '300-plus', paths: manyDocs, check: hook, expected: true },
  ];

  for (const [index, item] of cases.entries()) {
    const run = filesRunner(PRODUCT.repo, 200 + index, item.paths);
    const owed = requiredGates(
      run,
      PRODUCT.repo,
      { number: 200 + index },
      HEAD,
      floorOn,
      item.check,
    ).includes('g6');
    const g6 = g6Required(
      run,
      PRODUCT.repo,
      { number: 200 + index },
      HEAD,
      floorOn,
      item.check,
    );
    const revert = revertPathsGuarded(item.paths, floorOn, item.check);
    const tier = guardedPathOf(
      PRODUCT.repo,
      item.paths.map((filename) => ({ filename, additions: 1, deletions: 0 })),
      HEAD,
      floorOn,
      item.check,
    );
    expect(owed, item.name).toBe(item.expected);
    expect(g6, item.name).toBe(owed);
    expect(revert, item.name).toBe(owed);
    expect(tier, item.name).toBe(owed);
  }
});

test('the factory check has its own publisher even when the product uses another App', () => {
  const gateCheck = {
    name: 'Factory gates',
    app: { id: 456, slug: 'factory-check' },
    workflow: 'gate.yml',
    environment: 'checks',
  };
  expect(
    reviewGateFor(PRODUCT.repo, { repo: PRODUCT.repo, gateCheck }),
  ).toEqual({ name: 'Factory gates', appId: 456 });
  expect(reviewGateFor(PRODUCT.repo)).toEqual(PRODUCT.reviewGates);
  expect(reviewGateFor('unrelated/repo')).toBeUndefined();
  const shared = { ...PRODUCT, repo: FACTORY.repo };
  expect(reviewGateFor(shared.repo, { repo: shared.repo }, shared)).toEqual(
    shared.reviewGates,
  );
  expect(
    reviewGateFor(shared.repo, { repo: shared.repo, gateCheck }, shared),
  ).toEqual({ name: gateCheck.name, appId: gateCheck.app.id });
});

test('only a complete latest check from this App on the same PR and head carries', () => {
  const from = 'b'.repeat(40);
  const good = {
    id: 5,
    name: PRODUCT.reviewGates.name,
    app: { id: PRODUCT.reviewGates.appId },
    head_sha: HEAD,
    external_id: '401',
    status: 'completed',
    conclusion: 'success',
    output: { summary: '- G5 carried from ' + from },
  };
  const read = (checks: MockCheckRun[], total = checks.length) =>
    carriedGates(
      filesAndChecksRunner(PRODUCT.repo, 401, [], {
        total_count: total,
        check_runs: checks,
      }),
      PRODUCT.repo,
      401,
      HEAD,
    );
  expect(read([good, { ...good, id: 7, external_id: '402' }]).get('g5')).toBe(
    from,
  );
  expect(read([good], 101).size).toBe(0);
  expect(
    read([
      {
        ...good,
        conclusion: 'failure',
        output: {
          summary:
            'Partial approvals for #402 at ' +
            HEAD +
            '\n' +
            good.output.summary,
        },
      },
    ]).size,
  ).toBe(0);
  const missing = filesAndChecksRunner(PRODUCT.repo, 401, [], {
    check_runs: [good],
  });
  expect(carriedGates(missing, PRODUCT.repo, 401, HEAD).size).toBe(0);
  for (const bad of [
    { id: 0 },
    { status: 'in_progress' },
    { head_sha: from },
    { external_id: '402' },
    { app: { id: 1 } },
    { name: 'other' },
    { conclusion: 'cancelled' },
    { conclusion: 'failure' },
  ])
    expect(read([{ ...good, ...bad }]).size).toBe(0);
  expect(read([good, { ...good, id: 6, status: 'queued' }]).size).toBe(0);
  expect(
    read([
      {
        ...good,
        conclusion: 'failure',
        output: {
          summary:
            'Partial approvals for #401 at ' +
            HEAD +
            '\n' +
            good.output.summary,
        },
      },
    ]).size,
  ).toBe(0);
  const marker = ['review-carry-v1', 401, HEAD, from, '-'].join(' ');
  expect(
    read([
      {
        ...good,
        conclusion: 'failure',
        output: {
          summary:
            'Partial approvals for #401 at ' +
            HEAD +
            '\n' +
            good.output.summary +
            '\nreason\n- G6 carried from ' +
            from,
        },
      },
    ]).size,
  ).toBe(0);
  const summary = marker + '\nProblem line\n- G6 carried from ' + from;
  expect([...read([{ ...good, output: { summary } }])]).toEqual([['g5', from]]);
  for (const invalid of [
    { conclusion: 'failure' },
    { status: 'in_progress' },
    { app: { id: 9 } },
    { head_sha: from },
    { output: { summary: marker.replace(HEAD, from) } },
    { output: { summary: marker.replace('401', '402') } },
    { output: { summary: 'Other line\n' + marker } },
  ])
    expect(read([{ ...good, output: { summary }, ...invalid }]).size).toBe(0);
});

test('only the pinned carry decision following the failure can spare a review', () => {
  const from = 'b'.repeat(40);
  const gate = {
    id: 5,
    name: PRODUCT.reviewGates.name,
    app: { id: PRODUCT.reviewGates.appId },
    head_sha: HEAD,
    external_id: '401',
    status: 'completed',
    conclusion: 'failure',
    completed_at: '2026-12-30T02:00:00Z',
    output: { summary: `- G6 carried from ${from}` },
  };
  const decision = {
    ...gate,
    id: 6,
    name: PRODUCT.reviewGates.carryName!,
    conclusion: 'neutral',
    output: {
      summary: `Whether approvals carry.\n- G5 carried from ${from}\n- G6 not carried from ${from} [patch]: changed`,
    },
  };
  const read = (checks: MockCheckRun[], count = checks.length) => {
    const run: Runner = (_, args) => {
      const main = args[1]?.includes(
        'check_name=' + encodeURIComponent(gate.name),
      );
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify(
          main
            ? { total_count: 1, check_runs: [gate] }
            : { total_count: count, check_runs: checks },
        ),
      };
    };
    return [...carriedGates(run, PRODUCT.repo, 401, HEAD)];
  };
  expect(read([decision])).toEqual([['g5', from]]);
  expect(read([decision, decision])).toEqual([]);
  expect(read([])).toEqual([]);
  expect(read([decision], 2)).toEqual([]);
  for (const invalid of [
    { id: 4 },
    { completed_at: undefined },
    { completed_at: 'invalid' },
    {
      output: {
        summary: `- G5 carried from ${from}\n- G6 carried from ${from}`,
      },
    },
    {
      output: {
        summary: `- G5 carried from ${from}\n- G6 carried from ${HEAD}`,
      },
    },
    {
      output: {
        summary: `- G5 carried from ${from}\n- G6 carried from invalid`,
      },
    },
    { external_id: '402' },
    { head_sha: from },
    { name: 'other' },
    { app: { id: 1 } },
    { status: 'in_progress' },
    { conclusion: 'failure' },
    { completed_at: '2026-12-30T01:59:00Z' },
    {
      output: {
        summary:
          decision.output.summary +
          '\n- G5 not carried from ' +
          from +
          ' [patch]: changed',
      },
    },
    {
      output: {
        summary: decision.output.summary + '\n- G6 carried from ' + from,
      },
    },
  ])
    expect(read([{ ...decision, ...invalid }])).toEqual([]);
  expect(
    read([decision, { ...decision, id: 7, status: 'in_progress' }]),
  ).toEqual([]);
});

test('the factory reads exactly one partial carry from the failure text', () => {
  const from = 'b'.repeat(40);
  const gateCheck = {
    name: 'Factory gates',
    app: { id: 456, slug: 'factory-check' },
    workflow: 'gate.yml',
    environment: 'checks',
  };
  const record = `review-carry-v1 401 ${HEAD} ${from} -`;
  const read = (text: string) => {
    const run: Runner = () => ({
      code: 0,
      stderr: '',
      stdout: JSON.stringify({
        total_count: 1,
        check_runs: [
          {
            id: 5,
            name: gateCheck.name,
            app: gateCheck.app,
            head_sha: HEAD,
            external_id: '401',
            status: 'completed',
            conclusion: 'failure',
            output: { text },
          },
        ],
      }),
    });
    return [...carriedGates(run, FACTORY.repo, 401, HEAD)];
  };
  const previous = FACTORY.gateCheck;
  try {
    Object.assign(FACTORY, { gateCheck });
    expect(read(record)).toEqual([['g5', from]]);
    for (const invalid of [
      record + '\nmore',
      `- G5 carried from ${from}`,
      record.replace('401', '402'),
      record.replace(HEAD, from),
      record.replace(from, HEAD),
      record.replace(/-$/, from),
    ])
      expect(read(invalid)).toEqual([]);
  } finally {
    if (previous) Object.assign(FACTORY, { gateCheck: previous });
    else Reflect.deleteProperty(FACTORY, 'gateCheck');
  }
});

interface MockCheckRun {
  completed_at?: string;
  id?: number;
  name?: string;
  head_sha?: string;
  external_id?: string | null;
  status?: string;
  conclusion?: string | null;
  app?: { id?: number } | null;
  output?: { summary?: string | null; text?: string | null };
}

interface MockComment {
  id: number;
  user: { login: string };
  body: string;
  created_at: string;
}

function filesAndChecksRunner(
  repo: string,
  number: number,
  files: { filename: string; previous_filename?: string }[],
  checkResponse: { total_count?: number; check_runs: MockCheckRun[] } = {
    check_runs: [],
  },
  comments: MockComment[] | 'error' = [],
): Runner {
  return (command, args) => {
    if (command !== 'gh' || args[0] !== 'api')
      return { code: 1, stdout: '', stderr: `unexpected ${command}` };
    const endpoint = args[1] ?? '';
    const filesMatch = new RegExp(
      `^repos/${repo.replace('/', '\\/')}/pulls/${number}/files\\?per_page=100&page=(\\d+)$`,
    ).exec(endpoint);
    if (filesMatch) {
      const page = Number(filesMatch[1]);
      return {
        code: 0,
        stdout: JSON.stringify(files.slice((page - 1) * 100, page * 100)),
        stderr: '',
      };
    }
    if (
      endpoint ===
      `repos/${repo}/commits/${HEAD}/check-runs?check_name=${encodeURIComponent(PRODUCT.reviewGates.name)}&app_id=${PRODUCT.reviewGates.appId}&filter=all&per_page=100`
    ) {
      return {
        code: 0,
        stdout: JSON.stringify(checkResponse),
        stderr: '',
      };
    }
    if (
      endpoint === `repos/${repo}/issues/${number}/comments?per_page=100&page=1`
    ) {
      if (comments === 'error')
        return { code: 1, stdout: '', stderr: 'comments failed' };
      return {
        code: 0,
        stdout: JSON.stringify(comments),
        stderr: '',
      };
    }
    return { code: 1, stdout: '', stderr: `unexpected ${endpoint}` };
  };
}

test('requiredGates, g6Required and guardedPathOf align with guarded-config for single-file .factory/project.yml edits', () => {
  const hostPolicy = policyOf({
    maxRounds: 2,
    guardedPathsFloor: true,
    default: ['g5', 'g6'],
    classes: [
      {
        name: 'host',
        paths: [
          { source: '^\\.factory/', flags: '' },
          { source: '^scripts/ops/', flags: '' },
        ],
        gates: ['g6'],
      },
      {
        name: 'product',
        paths: [{ source: '^src/', flags: '' }],
        gates: ['g5'],
      },
    ],
  });
  const neverHook = () => {
    throw new Error('guarded-paths should not run');
  };
  const safeConfig = () => false;
  const unsafeConfig = () => true;
  const failingConfig = () => {
    throw new Error('guarded-config exited 1');
  };

  // Routing-only .factory/project.yml on default base: G5 only (no G6).
  const cfgRun = filesAndChecksRunner(PRODUCT.repo, 301, [
    { filename: '.factory/project.yml' },
  ]);
  expect(
    requiredGates(
      cfgRun,
      PRODUCT.repo,
      { number: 301, base: { ref: PRODUCT.base } },
      HEAD,
      hostPolicy,
      neverHook,
      safeConfig,
    ),
  ).toEqual(['g5']);
  expect(
    g6Required(
      cfgRun,
      PRODUCT.repo,
      { number: 301, base: { ref: PRODUCT.base } },
      HEAD,
      hostPolicy,
      neverHook,
      safeConfig,
    ),
  ).toBe(false);
  expect(
    guardedPathOf(
      PRODUCT.repo,
      [{ filename: '.factory/project.yml', additions: 1, deletions: 1 }],
      HEAD,
      hostPolicy,
      neverHook,
      safeConfig,
      true,
    ),
  ).toBe(false);

  // Missing base / omitted defaultBase fails closed and never runs guarded-config.
  let omittedBaseCalls = 0;
  const countingOmittedBase = () => {
    omittedBaseCalls += 1;
    return false;
  };
  expect(
    requiredGates(
      cfgRun,
      PRODUCT.repo,
      { number: 301 },
      HEAD,
      hostPolicy,
      neverHook,
      countingOmittedBase,
    ),
  ).toEqual(['g6']);
  expect(
    guardedPathOf(
      PRODUCT.repo,
      [{ filename: '.factory/project.yml', additions: 1, deletions: 1 }],
      HEAD,
      hostPolicy,
      neverHook,
      countingOmittedBase,
    ),
  ).toBe(true);
  expect(
    productPolicyGates(
      hostPolicy,
      ['.factory/project.yml'],
      false,
      HEAD,
      neverHook,
      { checkGuardedConfig: countingOmittedBase },
    ),
  ).toEqual(['g6']);
  expect(omittedBaseCalls).toBe(0);

  // Routing-only .factory/project.yml with needs-g6 label: G5 + G6 (matching Review gates).
  expect(
    requiredGates(
      cfgRun,
      PRODUCT.repo,
      {
        number: 301,
        labels: [{ name: PRODUCT.labels.needsG6 }],
        base: { ref: PRODUCT.base },
      },
      HEAD,
      hostPolicy,
      neverHook,
      safeConfig,
    ),
  ).toEqual(['g5', 'g6']);

  // Security .factory/project.yml edit or guarded-config error fails closed to G6.
  expect(
    requiredGates(
      cfgRun,
      PRODUCT.repo,
      { number: 301, base: { ref: PRODUCT.base } },
      HEAD,
      hostPolicy,
      neverHook,
      unsafeConfig,
    ),
  ).toEqual(['g6']);
  expect(
    requiredGates(
      cfgRun,
      PRODUCT.repo,
      { number: 301, base: { ref: PRODUCT.base } },
      HEAD,
      hostPolicy,
      neverHook,
      failingConfig,
    ),
  ).toEqual(['g6']);

  // Non-default base branch never uses guarded-config against PRODUCT.base.
  let configCalls = 0;
  const countingSafe = () => {
    configCalls += 1;
    return false;
  };
  expect(
    requiredGates(
      cfgRun,
      PRODUCT.repo,
      { number: 301, base: { ref: 'release/2026-12' } },
      HEAD,
      hostPolicy,
      neverHook,
      countingSafe,
    ),
  ).toEqual(['g6']);
  expect(
    guardedPathOf(
      PRODUCT.repo,
      [{ filename: '.factory/project.yml', additions: 1, deletions: 1 }],
      HEAD,
      hostPolicy,
      neverHook,
      countingSafe,
      false,
    ),
  ).toBe(true);
  expect(configCalls).toBe(0);

  // Renamed .factory/project.yml or multi-file PR skips guarded-config and keeps host G6.
  const renamedRun = filesAndChecksRunner(PRODUCT.repo, 302, [
    { filename: '.factory/project.yml', previous_filename: '.factory/old.yml' },
  ]);
  expect(
    requiredGates(
      renamedRun,
      PRODUCT.repo,
      { number: 302, base: { ref: PRODUCT.base } },
      HEAD,
      hostPolicy,
      neverHook,
      countingSafe,
    ),
  ).toEqual(['g6']);
  const multiRun = filesAndChecksRunner(PRODUCT.repo, 303, [
    { filename: '.factory/project.yml' },
    { filename: 'src/app.ts' },
  ]);
  expect(
    requiredGates(
      multiRun,
      PRODUCT.repo,
      { number: 303, base: { ref: PRODUCT.base } },
      HEAD,
      hostPolicy,
      neverHook,
      countingSafe,
    ),
  ).toEqual(['g5', 'g6']);
  expect(configCalls).toBe(0);

  // Policy without g5 in default drops G6 to [] when guarded-config proves safe.
  const g6OnlyHost = policyOf({
    maxRounds: 2,
    guardedPathsFloor: true,
    default: ['g6'],
    classes: [
      {
        name: 'host',
        paths: [{ source: '^\\.factory/', flags: '' }],
        gates: ['g6'],
      },
    ],
  });
  expect(
    requiredGates(
      cfgRun,
      PRODUCT.repo,
      { number: 301, base: { ref: PRODUCT.base } },
      HEAD,
      g6OnlyHost,
      neverHook,
      safeConfig,
    ),
  ).toEqual([]);

  // Factory repository never invokes guarded-config.
  const factoryCfgRun = filesAndChecksRunner(FACTORY.repo, 304, [
    { filename: '.factory/project.yml' },
  ]);
  expect(
    requiredGates(
      factoryCfgRun,
      FACTORY.repo,
      { number: 304 },
      HEAD,
      hostPolicy,
      neverHook,
      countingSafe,
    ),
  ).toEqual(['g6']);
  expect(configCalls).toBe(0);
});

test('requiredGates and reviewFreeGate honour passing Review gates review-free proofs and fail closed on invalid or overridden runs', () => {
  const hostPolicy = policyOf({
    maxRounds: 2,
    guardedPathsFloor: true,
    default: ['g5', 'g6'],
    classes: [
      {
        name: 'host',
        paths: [
          { source: '^\\.factory/', flags: '' },
          { source: '^scripts/ops/', flags: '' },
        ],
        gates: ['g6'],
      },
    ],
  });
  const okRun = (overrides: Partial<MockCheckRun> = {}): MockCheckRun => ({
    id: 500,
    name: PRODUCT.reviewGates.name,
    head_sha: HEAD,
    external_id: '401',
    status: 'completed',
    conclusion: 'success',
    app: { id: PRODUCT.reviewGates.appId },
    output: { summary: 'review-free: operations' },
    ...overrides,
  });
  let configCalls = 0;
  const countingConfig = () => {
    configCalls += 1;
    return true;
  };

  // Operating-limits-only .factory/project.yml with review-free: operations -> [] without calling guarded-config.
  const opsCfgRun = filesAndChecksRunner(
    PRODUCT.repo,
    401,
    [{ filename: '.factory/project.yml' }],
    { total_count: 1, check_runs: [okRun()] },
  );
  expect(reviewFreeGate(opsCfgRun, PRODUCT.repo, 401, HEAD)).toBe(true);
  expect(
    requiredGates(
      opsCfgRun,
      PRODUCT.repo,
      { number: 401, base: { ref: PRODUCT.base } },
      HEAD,
      hostPolicy,
      () => true,
      countingConfig,
    ),
  ).toEqual([]);
  expect(
    g6Required(
      opsCfgRun,
      PRODUCT.repo,
      { number: 401, base: { ref: PRODUCT.base } },
      HEAD,
      hostPolicy,
      () => true,
      countingConfig,
    ),
  ).toBe(false);
  expect(configCalls).toBe(0);

  // Fast-lane scripts/ops/** with review-free: operations -> [].
  const opsScriptRun = filesAndChecksRunner(
    PRODUCT.repo,
    401,
    [{ filename: 'scripts/ops/fast-lane.mjs' }],
    { total_count: 1, check_runs: [okRun()] },
  );
  expect(
    requiredGates(
      opsScriptRun,
      PRODUCT.repo,
      { number: 401, base: { ref: PRODUCT.base } },
      HEAD,
      hostPolicy,
      () => true,
      countingConfig,
    ),
  ).toEqual([]);

  // G6 label overrides even a review-free check run (e.g. before Review gates revokes it).
  expect(
    requiredGates(
      opsScriptRun,
      PRODUCT.repo,
      {
        number: 401,
        labels: [{ name: PRODUCT.labels.needsG6 }],
        base: { ref: PRODUCT.base },
      },
      HEAD,
      hostPolicy,
      () => true,
      countingConfig,
    ),
  ).toEqual(['g6']);

  // Non-default base and missing base ignore review-free and fail closed.
  expect(
    requiredGates(
      opsScriptRun,
      PRODUCT.repo,
      { number: 401, base: { ref: 'release/2026-12' } },
      HEAD,
      hostPolicy,
      () => true,
      countingConfig,
    ),
  ).toEqual(['g6']);
  expect(
    requiredGates(
      opsScriptRun,
      PRODUCT.repo,
      { number: 401 },
      HEAD,
      hostPolicy,
      () => true,
      countingConfig,
    ),
  ).toEqual(['g6']);

  // Objecting CHANGES verdicts (or unreadable comments) fail closed even while
  // the Review gates check still shows review-free before revocation.
  const commentCases: [string, MockComment[] | 'error', string[]][] = [
    [
      'G5 CHANGES on head',
      [
        {
          id: 1,
          user: { login: PRODUCT.owner },
          body: `### G5 review of #401 at ${HEAD}\n\n**CHANGES**`,
          created_at: '2026-12-20T10:00:00Z',
        },
      ],
      ['g6'],
    ],
    [
      'G6 CHANGES on head',
      [
        {
          id: 2,
          user: { login: PRODUCT.owner },
          body: `g6-changes ${HEAD}`,
          created_at: '2026-12-20T10:00:00Z',
        },
      ],
      ['g6'],
    ],
    [
      'G5 CHANGES on earlier head',
      [
        {
          id: 3,
          user: { login: PRODUCT.owner },
          body: `### G5 review of #401 at ${'b'.repeat(40)}\n\n**CHANGES**`,
          created_at: '2026-12-20T10:00:00Z',
        },
      ],
      ['g6'],
    ],
    ['unreadable comments fail closed', 'error', ['g6']],
    [
      'G5 WITHDRAWN does not block review-free',
      [
        {
          id: 4,
          user: { login: PRODUCT.owner },
          body: `### G5 review of #401 at ${HEAD}\n\n**WITHDRAWN**`,
          created_at: '2026-12-20T10:00:00Z',
        },
      ],
      [],
    ],
    [
      'stranger CHANGES comment does not block review-free',
      [
        {
          id: 5,
          user: { login: 'stranger' },
          body: `### G5 review of #401 at ${HEAD}\n\n**CHANGES**`,
          created_at: '2026-12-20T10:00:00Z',
        },
      ],
      [],
    ],
  ];
  for (const [label, comments, expected] of commentCases) {
    const run = filesAndChecksRunner(
      PRODUCT.repo,
      401,
      [{ filename: 'scripts/ops/fast-lane.mjs' }],
      { total_count: 1, check_runs: [okRun()] },
      comments,
    );
    expect(
      requiredGates(
        run,
        PRODUCT.repo,
        { number: 401, base: { ref: PRODUCT.base } },
        HEAD,
        hostPolicy,
        () => true,
        countingConfig,
      ),
      label,
    ).toEqual(expected);
    expect(
      g6Required(
        run,
        PRODUCT.repo,
        { number: 401, base: { ref: PRODUCT.base } },
        HEAD,
        hostPolicy,
        () => true,
        countingConfig,
      ),
      label,
    ).toBe(expected.includes('g6'));
  }

  // Negative security cases: all must fail closed to ['g6'].
  const negatives: [
    string,
    { total_count?: number; check_runs: MockCheckRun[] },
  ][] = [
    [
      'wrong PR external_id',
      { total_count: 1, check_runs: [okRun({ external_id: '999' })] },
    ],
    [
      'wrong head_sha',
      { total_count: 1, check_runs: [okRun({ head_sha: 'b'.repeat(40) })] },
    ],
    [
      'wrong app id (GitHub Actions)',
      { total_count: 1, check_runs: [okRun({ app: { id: 15368 } })] },
    ],
    [
      'null app identity',
      { total_count: 1, check_runs: [okRun({ app: null })] },
    ],
    [
      'omitted app identity',
      { total_count: 1, check_runs: [okRun({ app: undefined })] },
    ],
    [
      'wrong check name',
      { total_count: 1, check_runs: [okRun({ name: 'Other check' })] },
    ],
    [
      'omitted check name',
      { total_count: 1, check_runs: [okRun({ name: undefined })] },
    ],
    [
      'non-positive check run id',
      { total_count: 1, check_runs: [okRun({ id: 0 })] },
    ],
    ['omitted total_count', { check_runs: [okRun()] }],
    [
      'normal approval summary (not review-free)',
      {
        total_count: 1,
        check_runs: [
          okRun({
            output: { summary: `The reviews #401 needs approve ${HEAD}.` },
          }),
        ],
      },
    ],
    [
      'revoked by newer failure check run',
      {
        total_count: 2,
        check_runs: [
          okRun({ id: 500 }),
          okRun({
            id: 501,
            conclusion: 'failure',
            output: { summary: '- G5 has not approved aaaaaaaa' },
          }),
        ],
      },
    ],
    [
      'superseded by newer in_progress check run',
      {
        total_count: 2,
        check_runs: [
          okRun({ id: 500 }),
          okRun({
            id: 501,
            status: 'in_progress',
            conclusion: null,
            output: { summary: '' },
          }),
        ],
      },
    ],
    [
      'truncated check-run list (total_count > length)',
      { total_count: 101, check_runs: [okRun()] },
    ],
  ];
  for (const [label, response] of negatives) {
    const run = filesAndChecksRunner(
      PRODUCT.repo,
      401,
      [{ filename: 'scripts/ops/fast-lane.mjs' }],
      response,
    );
    expect(reviewFreeGate(run, PRODUCT.repo, 401, HEAD), label).toBe(false);
    expect(
      requiredGates(
        run,
        PRODUCT.repo,
        { number: 401, base: { ref: PRODUCT.base } },
        HEAD,
        hostPolicy,
        () => true,
        countingConfig,
      ),
      label,
    ).toEqual(['g6']);
  }

  // Factory repository never honours product Review gates check runs.
  const factoryRun = filesAndChecksRunner(
    FACTORY.repo,
    401,
    [{ filename: 'scripts/ops/fast-lane.mjs' }],
    { total_count: 1, check_runs: [okRun()] },
  );
  expect(reviewFreeGate(factoryRun, FACTORY.repo, 401, HEAD)).toBe(false);
  expect(
    requiredGates(
      factoryRun,
      FACTORY.repo,
      { number: 401 },
      HEAD,
      hostPolicy,
      () => true,
      countingConfig,
    ),
  ).toEqual(['g6']);
});
