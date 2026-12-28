// The defaults layer of the project file (project-defaults.ts): a short file
// that states only what is its own loads, a file that states every field loads
// exactly as written, and a field the schema does not know still fails with
// its path.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { testTempDir } from '../../testing/temp-dir.ts';
import { loadProjectFile } from '../project-file.ts';
import {
  PRESET_REVIEW_POLICY,
  expandSeat,
  repositorySlug,
  withProjectDefaults,
  type ProjectFileInput,
} from '../project-defaults.ts';
import schema from '../project.schema.json' with { type: 'json' };
import { compiledReviewPolicy } from '../review-policy.ts';
import { defaultProjectYaml, projectFixture } from './project-fixture.ts';

const root = resolve(import.meta.dirname, '../../..');
const cliPath = resolve(import.meta.dirname, '../project-cli.ts');

/** The starter file the setup wizard writes for a one-person repository. */
const SOLO = `version: 1
preset: solo
product:
  repo: acme/shop
  base: main
  # The checks a pull request needs to land.
  queueChecks: [CI result]
builderSeats:
  - role: platform
    slots: 2
review:
  policy:
    default: [g5]
`;

function load(yaml: string) {
  return loadProjectFile(
    projectFixture(testTempDir('project-defaults-'), yaml),
    undefined,
    { unknownFields: 'reject' },
  );
}

function cli(...args: string[]) {
  return (checkout: string) =>
    spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        cliPath,
        ...args,
        ...(args[0] === 'validate' ? [checkout] : []),
      ],
      {
        env: { ...process.env, FACTORY_PRODUCT_DIR: checkout },
        encoding: 'utf8',
        timeout: 20_000,
      },
    );
}

test('a solo starter file of a few lines loads and validates, with no placeholder sections', () => {
  const config = load(SOLO);
  expect(config.preset).toBe('solo');
  expect(config.product).toMatchObject({
    repo: 'acme/shop',
    owner: 'acme',
    name: 'shop',
    base: 'main',
    paseoProject: 'shop',
    checkout: 'repo/shop',
    programDir: '.superpowers/program',
    checkoutFromProgram: '../..',
    queueChecks: ['CI result'],
    workflows: { ci: 'ci.yml', reviewGates: 'review-gates.yml' },
  });
  // The product-only parts are off: none of them is in the settings.
  for (const part of [
    'health',
    'databases',
    'inputScript',
    'workerPackage',
    'trainLogIssue',
    'nightlyDeferredJobs',
  ])
    expect(config.product).not.toHaveProperty(part);
  for (const part of ['runner', 'resetRecipes', 'mainHealth', 'checks'])
    expect(config).not.toHaveProperty(part);
  expect(config.ops).toEqual({ scheduled: [], watchProbes: [] });
  expect(config.builderSeats).toEqual([
    {
      role: 'platform-a',
      row: 'Platform A',
      key: 'platformA',
      label: 'platform',
    },
    {
      role: 'platform-b',
      row: 'Platform B',
      key: 'platformB',
      label: 'platform',
    },
  ]);
  expect(config.task).toMatchObject({
    prefix: 'shop',
    rules: 'AGENTS.md',
    startsPerTick: 2,
    maxBuilderSessions: 2,
    desk: 'lead',
  });
  expect(config.project.team).toBe('shop');
  // Its pull requests land through the merge job, on its own checks and the
  // verdicts of the owner's login.
  expect(config.factory).toMatchObject({
    repo: 'acme/shop',
    base: 'main',
    reviewerLogin: 'acme',
    requiredChecks: [
      { name: 'CI result', app: { id: 15368, slug: 'github-actions' } },
    ],
    mergeMethod: 'squash',
  });
  expect(config.factory).not.toHaveProperty('mergeQueue');
  expect(config.product).not.toHaveProperty('mergeQueue');
  expect(config).not.toHaveProperty('landing');
  // The preset's documentation class fills the policy the file left short.
  expect(config.review.policy).toEqual({
    maxRounds: 2,
    default: ['g5'],
    classes: PRESET_REVIEW_POLICY.solo.classes,
  });
  const policy = compiledReviewPolicy(config.review);
  expect(policy.gatesForPaths(['docs/guide.md'])).toEqual([]);
  expect(policy.gatesForPaths(['src/app.ts', 'README.md'])).toEqual(['g5']);
  // The rules every session loads are a floor no class lowers, the area
  // notes the builder prompt names included.
  expect(config.review.scriptReadMarkdown).toEqual([
    'AGENTS.md',
    'CLAUDE.md',
    'docs/agents/README.md',
  ]);
  for (const path of ['AGENTS.md', 'CLAUDE.md', 'docs/agents/README.md'])
    expect(policy.gatesForPaths([path])).toEqual(['g5']);
  // Agent configuration is not documentation: sessions load it as
  // instructions, and a slash command's lines can run shell commands.
  for (const path of [
    '.claude/commands/ship.md',
    '.claude/skills/release/SKILL.md',
    '.github/copilot-instructions.md',
    '.cursor/rules/style.md',
    'packages/api/AGENTS.md',
    'docs/CLAUDE.md',
    'apps/web/GEMINI.md',
    'docs/.claude/notes.md',
  ])
    expect([path, policy.gatesForPaths([path])]).toEqual([path, ['g5']]);
  expect(
    policy.gatesForPaths(['docs/a/b.md', 'notes/AGENTS-guide.md']),
  ).toEqual([]);
  expect(
    load(SOLO + 'task:\n  areas: docs/notes/README.md\n').review
      .scriptReadMarkdown,
  ).toEqual(['AGENTS.md', 'CLAUDE.md', 'docs/notes/README.md']);
});

test('the commands load a solo starter file as they load any project', () => {
  const checkout = projectFixture(testTempDir('project-defaults-cli-'), SOLO);
  const validate = cli('validate')(checkout);
  expect(validate.status).toBe(0);
  expect(validate.stderr).toContain(
    'deprecation: omitting landing.queue keeps the legacy variable-gated Mergify default',
  );
  expect(validate.stdout).toBe(
    'acme/shop (main): valid factory configuration\n',
  );
  const explicitNone = projectFixture(
    testTempDir('project-defaults-cli-none-'),
    SOLO + 'landing:\n  queue:\n    engine: none\n',
  );
  const validateExplicit = cli('validate')(explicitNone);
  expect(validateExplicit.status).toBe(0);
  expect(validateExplicit.stderr).toBe('');
  expect(validateExplicit.stdout).toBe(
    'acme/shop (main): valid factory configuration\n',
  );
  // What every job's tick reads first (project-env.sh): it loads every
  // setting the factory derives, the plan IDs and the review policy included.
  const shell = cli('shell')(checkout);
  expect(shell.stderr).toBe('');
  expect(shell.status).toBe(0);
  const fields = shell.stdout.trimEnd().split('\t');
  expect(fields.slice(3, 8)).toEqual([
    'shop',
    'acme/shop',
    '.superpowers/program',
    'AGENTS.md',
    'docs/agents/README.md',
  ]);
  expect(fields.slice(10, 14)).toEqual([
    'main',
    'docs/program/team.md',
    'shop',
    '^p[1-9]-[A-Z][A-Z0-9]*-[0-9]{2}$',
  ]);
});

// Before the defaults layer the loader gave back the file as written, every
// field being required; it still does for a file that states every field.
// The factory's own file now leaves its defaults out, and
// .factory/crewmill-project.test.ts compares it with what it stated before.
test('the example project loads to the same settings as before', () => {
  const yaml = readFileSync(
    join(root, 'scripts/factory/example-project/.factory/project.yml'),
    'utf8',
  );
  expect(load(yaml)).toStrictEqual(parse(yaml));
});

test('the example project with its hooks declared loads to the same settings as before', () => {
  expect(load(defaultProjectYaml())).toStrictEqual(parse(defaultProjectYaml()));
});

test.each(['solo', 'team', 'custom'])(
  'the %s defaults are settings the loader keeps as they are',
  (preset) => {
    const config = load(
      SOLO.replace('preset: solo', `preset: ${preset}`).replace(
        /^review:\n(?: .*\n)+/m,
        '',
      ),
    );
    expect(withProjectDefaults(config as ProjectFileInput)).toStrictEqual(
      config,
    );
    // Operating settings check the effective settings with the same schema
    // (project-operations.ts): the defaults pass it.
    expect(load(stringify(config))).toStrictEqual(config);
  },
);

test('a team preset reviews workflows, settings, manifests and security paths with G6 too', () => {
  const config = load(
    SOLO.replace('preset: solo', 'preset: team').replace(
      /^review:\n(?: .*\n)+/m,
      '',
    ),
  );
  const policy = compiledReviewPolicy(config.review);
  for (const path of [
    '.github/workflows/ci.yml',
    '.factory/project.yml',
    '.mergify.yml',
    'package.json',
    'apps/web/pnpm-lock.yaml',
    'src/auth/session.ts',
    'lib/Security.ts',
    'CODEOWNERS',
    'src/authentication/login.ts',
    'src/authorization/policy.ts',
    'authz/rules.ts',
    'svc/authn/token.go',
    'lib/oauth/client.ts',
    'config/credentials.json',
    'src/auth',
  ])
    expect([path, policy.gatesForPaths([path])]).toEqual([path, ['g5', 'g6']]);
  for (const path of [
    'src/app.ts',
    'docs/guide.md',
    'README.md',
    'authors.md',
    'src/author.ts',
    'src/authoring/editor.ts',
  ])
    expect([path, policy.gatesForPaths([path])]).toEqual([path, ['g5']]);
  // An incomplete file list fails closed to every gate.
  expect(policy.gatesForPaths([], true)).toEqual(['g5', 'g6']);
});

test('a policy the file leaves short takes the classes of its preset, which its default must cover', () => {
  expect(() => load(SOLO.replace('preset: solo', 'preset: team'))).toThrow(
    'project.review.policy.default must include every gate used by class sensitive',
  );
  expect(
    load(
      SOLO.replace('preset: solo', 'preset: team').replace(
        'default: [g5]',
        'default: [g5, g6]\n    maxRounds: 4',
      ),
    ).review.policy,
  ).toEqual({ ...PRESET_REVIEW_POLICY.team, maxRounds: 4 });
});

test('a custom project, or one with no preset, takes no review policy of its own', () => {
  for (const yaml of [
    SOLO.replace('preset: solo', 'preset: custom'),
    SOLO.replace('preset: solo\n', ''),
  ]) {
    const config = load(yaml.replace(/^review:\n(?: .*\n)+/m, ''));
    expect(config).not.toHaveProperty('preset', 'solo');
    expect(config.review).not.toHaveProperty('policy');
    expect(compiledReviewPolicy(config.review).hasExplicitPolicy).toBe(false);
  }
  // A policy it states gets the neutral round limit and no classes.
  expect(
    load(SOLO.replace('preset: solo', 'preset: custom')).review.policy,
  ).toEqual({
    maxRounds: 2,
    default: ['g5'],
    classes: [],
  });
});

test('a section the file states keeps every value it states, and the rest of it takes the defaults', () => {
  const config = load(SOLO + 'task:\n  prefix: sh\n  maxBuilderSessions: 1\n');
  expect(config.task).toMatchObject({
    prefix: 'sh',
    maxBuilderSessions: 1,
    startsPerTick: 2,
    costSamples: 5,
  });
  const labels = load(
    SOLO.replace(
      '  base: main\n',
      '  base: main\n  labels:\n    blocked: on-hold\n',
    ),
  ).product.labels;
  expect(labels.blocked).toBe('on-hold');
  expect(labels.flaky).toBe('flaky');
});

test('a project may disable resumes or allow up to five', () => {
  const project = (limit: number) =>
    load(SOLO + `task:\n  maxResumes: ${limit}\n`);
  for (const limit of [0, 1, 5])
    expect(project(limit).task.maxResumes).toBe(limit);
  for (const limit of [-1, 1.5, 6])
    expect(() => project(limit)).toThrow('task.maxResumes');
});

test('a field the schema does not know still fails with its path', () => {
  for (const [yaml, path] of [
    [SOLO + 'presets: solo\n', 'project contains an unknown field'],
    [
      SOLO.replace(
        '  base: main\n',
        '  base: main\n  ci:\n    requiredChecks: [CI result]\n',
      ),
      'project.product.ci contains an unknown field',
    ],
    [
      SOLO.replace('    slots: 2', '    slot: 2'),
      'project.builderSeats[0] contains an unknown field',
    ],
    [
      SOLO.replace('    default: [g5]', '    default: [g5]\n    rounds: 2'),
      'project.review.policy contains an unknown field',
    ],
  ] as const)
    expect(() => load(yaml)).toThrow(path);
  expect(() => load(SOLO.replace('preset: solo', 'preset: duo'))).toThrow(
    'project.preset must be equal to one of the allowed values',
  );
  expect(() => load(SOLO.replace('    slots: 2', '    slots: 27'))).toThrow(
    'project.builderSeats[0].slots must be <= 26',
  );
});

test('what has no default is still required', () => {
  expect(() => load(SOLO.replace('  queueChecks: [CI result]\n', ''))).toThrow(
    'project.product.queueChecks is required',
  );
  expect(() => load(SOLO.replace(/^builderSeats:\n(?: .*\n)+/m, ''))).toThrow(
    'project.builderSeats is required',
  );
  expect(() =>
    load(SOLO.replace('    default: [g5]\n', '    maxRounds: 3\n')),
  ).toThrow('project.review.policy.default is required');
  // A landing through the merge job needs a check to wait for.
  expect(() =>
    load(SOLO.replace('queueChecks: [CI result]', 'queueChecks: []')),
  ).toThrow(
    'project.product.queueChecks must name a check when project.factory is left out',
  );
});

test('a seat entry stands for its slots, each with a row and a key of its own', () => {
  expect(expandSeat({ role: 'backend' })).toEqual([
    { role: 'backend', row: 'Backend', key: 'backend', label: 'backend' },
  ]);
  expect(expandSeat({ role: 'web-ui', slots: 1, label: 'frontend' })).toEqual([
    { role: 'web-ui', row: 'Web Ui', key: 'webUi', label: 'frontend' },
  ]);
  expect(
    expandSeat({ role: 'design', row: 'Designer', key: 'designer', slots: 3 }),
  ).toEqual(
    ['a', 'b', 'c'].map((letter) => ({
      role: `design-${letter}`,
      row: `Designer ${letter.toUpperCase()}`,
      key: `designer${letter.toUpperCase()}`,
      label: 'design',
    })),
  );
  // Two entries that stand for one role refuse the file, as two seats do.
  expect(() =>
    load(
      SOLO.replace('    slots: 2\n', '    slots: 2\n  - role: platform-a\n'),
    ),
  ).toThrow('project builder and gate roles contains duplicate values');
});

test.each([
  ['shop', 'shop'],
  ['Web.App_2', 'web-app-2'],
  ['2fa', 'p-2fa'],
  ['___', 'project'],
])('the repository name %s gives the team %s', (name, slug) => {
  expect(repositorySlug(name)).toBe(slug);
});

// Every section, and every field of a section whose fields take their own
// defaults, has its default in the reference.
test('the reference lists the default of every section and field', () => {
  const reference = readFileSync(
    join(root, 'docs/reference/project-file-defaults.md'),
    'utf8',
  );
  type Node = { properties?: Record<string, Node> };
  const top = (schema as Node).properties!;
  const fields = Object.keys(top).flatMap((section) => [
    section,
    ...([
      'landing',
      'product',
      'project',
      'factoryPaths',
      'review',
      'standing',
      'factory',
      'task',
      'usage',
      'ops',
    ].includes(section)
      ? Object.keys(top[section]!.properties!).map(
          (field) => `${section}.${field}`,
        )
      : []),
  ]);
  const missing = fields.filter(
    (field) => !reference.includes('`' + field + '`'),
  );
  expect(missing).toEqual([]);
});

test('a project with no input command reads no plans and no staging budget, and counts every path as guarded', () => {
  const checkout = projectFixture(testTempDir('project-defaults-input-'), SOLO);
  const inputs = new URL('../project-input.ts', import.meta.url).href;
  const result = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      '--input-type=module',
      '-e',
      `const { readPlans, guardedPaths, guardedConfig, stagingBudget } = await import(${JSON.stringify(inputs)});
process.stdout.write(JSON.stringify([readPlans('docs/plans'), guardedPaths(['src/app.ts']), guardedConfig('${'0'.repeat(40)}'), stagingBudget()]));`,
    ],
    {
      cwd: checkout,
      env: { ...process.env, FACTORY_PRODUCT_DIR: checkout },
      encoding: 'utf8',
      timeout: 20_000,
    },
  );
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toEqual([[], true, true, null]);
});

// What a contract suite imports keeps the types of a file that states these
// parts: none is an empty value, which every reader takes as none. A file that
// omits `landing.queue` keeps the legacy variable-gated Mergify product default
// for one release; declaring `landing.queue: { engine: none }` switches both
// product and factory engines to `none` with empty product mergeQueue fields.
test('a short file exports empty optional values, keeps legacy product queue default when landing is omitted, and uses none when declared', () => {
  const checkout = projectFixture(
    testTempDir('project-defaults-export-'),
    SOLO,
  );
  const explicitNone = projectFixture(
    testTempDir('project-defaults-export-none-'),
    SOLO + 'landing:\n  queue:\n    engine: none\n',
  );
  const project = new URL('../project.ts', import.meta.url).href;
  const landed = new URL('../mergify-landed.ts', import.meta.url).href;
  const queueIndex = new URL('../merge-queue/index.ts', import.meta.url).href;
  const probe = (dir: string) =>
    spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        '--input-type=module',
        '-e',
        `const { FACTORY, FACTORY_LANDING_QUEUE, PRODUCT, PRODUCT_LANDING_QUEUE, PROJECT_DEPRECATIONS, RUNNER_CONFIG } = await import(${JSON.stringify(project)});
const { TRAIN_LOG_ISSUE } = await import(${JSON.stringify(landed)});
const { configuredQueueEngineForProject, productQueueEngine, factoryQueueEngine } = await import(${JSON.stringify(queueIndex)});
process.stdout.write(JSON.stringify({ runner: RUNNER_CONFIG, inputScript: PRODUCT.inputScript, workerPackage: PRODUCT.workerPackage, trainLogIssue: PRODUCT.trainLogIssue, TRAIN_LOG_ISSUE, productLandingQueue: PRODUCT_LANDING_QUEUE, factoryLandingQueue: FACTORY_LANDING_QUEUE, productMergeQueue: PRODUCT.mergeQueue, factoryMergeQueue: FACTORY.mergeQueue ?? null, factoryProjectLandingQueue: FACTORY.landingQueue ?? null, productEngine: productQueueEngine().kind, configuredFactoryEngine: configuredQueueEngineForProject(FACTORY)?.kind ?? null, factoryEngine: factoryQueueEngine().kind, deprecations: PROJECT_DEPRECATIONS }));`,
      ],
      {
        cwd: dir,
        env: { ...process.env, FACTORY_PRODUCT_DIR: dir },
        encoding: 'utf8',
        timeout: 20_000,
      },
    );

  const omittedResult = probe(checkout);
  expect(omittedResult.stderr).toBe('');
  expect(JSON.parse(omittedResult.stdout)).toEqual({
    runner: {
      project: '',
      bakeProject: '',
      userdataContext: '',
      hosts: [],
      rootCollectorHosts: [],
      nightlyPool: '',
      fleetLabels: { train: '', light: '' },
    },
    inputScript: '',
    workerPackage: '',
    trainLogIssue: 0,
    TRAIN_LOG_ISSUE: 0,
    productLandingQueue: {
      engine: 'mergify',
      bot: 'mergify[bot]',
      branchPrefix: 'mergify/merge-queue/',
      variable: 'MERGE_QUEUE',
      value: 'mergify',
    },
    factoryLandingQueue: { engine: 'none' },
    productMergeQueue: {
      bot: 'mergify[bot]',
      branchPrefix: 'mergify/merge-queue/',
      variable: 'MERGE_QUEUE',
      value: 'mergify',
    },
    factoryMergeQueue: null,
    factoryProjectLandingQueue: null,
    productEngine: 'mergify',
    configuredFactoryEngine: null,
    factoryEngine: 'none',
    deprecations: [
      'omitting landing.queue keeps the legacy variable-gated Mergify default for the product repository for one release; declare landing.queue explicitly',
    ],
  });

  const noneResult = probe(explicitNone);
  expect(noneResult.stderr).toBe('');
  expect(JSON.parse(noneResult.stdout)).toEqual({
    runner: {
      project: '',
      bakeProject: '',
      userdataContext: '',
      hosts: [],
      rootCollectorHosts: [],
      nightlyPool: '',
      fleetLabels: { train: '', light: '' },
    },
    inputScript: '',
    workerPackage: '',
    trainLogIssue: 0,
    TRAIN_LOG_ISSUE: 0,
    productLandingQueue: { engine: 'none' },
    factoryLandingQueue: { engine: 'none' },
    productMergeQueue: { bot: '', branchPrefix: '', variable: '', value: '' },
    factoryMergeQueue: null,
    factoryProjectLandingQueue: null,
    productEngine: 'none',
    configuredFactoryEngine: null,
    factoryEngine: 'none',
    deprecations: [],
  });
});

test('runtime wiring preserves legacy dual-block shared-repo and legacy separate-repo project files', () => {
  const project = new URL('../project.ts', import.meta.url).href;
  const queueIndex = new URL('../merge-queue/index.ts', import.meta.url).href;
  const landed = new URL('../mergify-landed.ts', import.meta.url).href;
  const runProbe = (dir: string) =>
    spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        '--input-type=module',
        '-e',
        `const { FACTORY, PRODUCT, PROJECT_DEPRECATIONS } = await import(${JSON.stringify(project)});
const { configuredQueueEngineForProject, factoryQueueEngine, productQueueEngine } = await import(${JSON.stringify(queueIndex)});
const { queueSince } = await import(${JSON.stringify(landed)});
let calls = 0;
const since = queueSince(() => {
  calls += 1;
  return {
    code: 0,
    stdout: JSON.stringify({
      variables: [
        { name: 'MERGE_QUEUE', value: 'mergify', updated_at: '2026-12-24T00:00:00Z' },
      ],
    }),
    stderr: '',
  };
});
process.stdout.write(JSON.stringify({
  productMergeQueue: PRODUCT.mergeQueue,
  factoryMergeQueue: FACTORY.mergeQueue ?? null,
  factoryLandingQueue: FACTORY.landingQueue ?? null,
  productEngine: productQueueEngine().kind,
  configuredFactoryEngine: configuredQueueEngineForProject(FACTORY)?.kind ?? null,
  factoryEngine: factoryQueueEngine().kind,
  since,
  calls,
  deprecations: PROJECT_DEPRECATIONS,
}));`,
      ],
      {
        cwd: dir,
        env: { ...process.env, FACTORY_PRODUCT_DIR: dir },
        encoding: 'utf8',
        timeout: 20_000,
      },
    );

  // 1. Legacy dual-block shared repository (like Crewmill's own .factory/project.yml).
  const crewmillYaml = readFileSync(join(root, '.factory/project.yml'), 'utf8');
  const sharedCheckout = projectFixture(
    testTempDir('project-legacy-runtime-shared-'),
    crewmillYaml,
  );
  const shared = runProbe(sharedCheckout);
  expect(shared.stderr).toBe('');
  expect(JSON.parse(shared.stdout)).toEqual({
    productMergeQueue: {
      bot: 'mergify[bot]',
      branchPrefix: 'mergify/merge-queue/',
      variable: 'MERGE_QUEUE',
      value: 'mergify',
    },
    factoryMergeQueue: {
      bot: 'mergify[bot]',
      branchPrefix: 'mergify/merge-queue/',
      variable: 'FACTORY_MERGE_QUEUE',
      value: 'mergify',
      freezeVariable: 'FACTORY_MERGE_QUEUE_FREEZE',
    },
    factoryLandingQueue: {
      engine: 'mergify',
      bot: 'mergify[bot]',
      branchPrefix: 'mergify/merge-queue/',
      variable: 'FACTORY_MERGE_QUEUE',
      value: 'mergify',
      freezeVariable: 'FACTORY_MERGE_QUEUE_FREEZE',
    },
    productEngine: 'mergify',
    configuredFactoryEngine: 'mergify',
    factoryEngine: 'mergify',
    since: null,
    calls: 0,
    deprecations: [
      'product.mergeQueue and factory.mergeQueue are deprecated and will be removed in a future release; use landing.queue instead',
    ],
  });

  // 2. Legacy separate-repository file with product.mergeQueue only (pre-B2 example shape).
  const separateLegacy = parse(defaultProjectYaml()) as Record<string, unknown>;
  delete separateLegacy.landing;
  (separateLegacy.product as Record<string, unknown>).mergeQueue = {
    bot: 'mergify[bot]',
    branchPrefix: 'mergify/merge-queue/',
    variable: 'MERGE_QUEUE',
    value: 'mergify',
  };
  const separateCheckout = projectFixture(
    testTempDir('project-legacy-runtime-separate-'),
    stringify(separateLegacy),
  );
  const separate = runProbe(separateCheckout);
  expect(separate.stderr).toBe('');
  expect(JSON.parse(separate.stdout)).toEqual({
    productMergeQueue: {
      bot: 'mergify[bot]',
      branchPrefix: 'mergify/merge-queue/',
      variable: 'MERGE_QUEUE',
      value: 'mergify',
    },
    factoryMergeQueue: null,
    factoryLandingQueue: null,
    productEngine: 'mergify',
    configuredFactoryEngine: null,
    factoryEngine: 'none',
    since: Date.parse('2026-12-24T00:00:00Z'),
    calls: 1,
    deprecations: [
      'product.mergeQueue is deprecated and will be removed in a future release; use landing.queue instead',
    ],
  });
});

test('a same-repository project with landing.queue configures both product and factory engines without running product Mergify passes', () => {
  const withQueue =
    SOLO +
    `landing:
  queue:
    engine: mergify
    variable: FACTORY_MERGE_QUEUE
    freezeVariable: FACTORY_MERGE_QUEUE_FREEZE
`;
  const checkout = projectFixture(
    testTempDir('project-defaults-landing-queue-'),
    withQueue,
  );
  const project = new URL('../project.ts', import.meta.url).href;
  const queueIndex = new URL('../merge-queue/index.ts', import.meta.url).href;
  const landed = new URL('../mergify-landed.ts', import.meta.url).href;
  const result = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      '--input-type=module',
      '-e',
      `const { FACTORY, FACTORY_LANDING_QUEUE, PRODUCT_LANDING_QUEUE } = await import(${JSON.stringify(project)});
const { configuredQueueEngineForProject, productQueueEngine } = await import(${JSON.stringify(queueIndex)});
const { queueSince } = await import(${JSON.stringify(landed)});
const since = queueSince(() => { throw new Error('unexpected gh call'); });
process.stdout.write(JSON.stringify({ productLandingQueue: PRODUCT_LANDING_QUEUE, factoryLandingQueue: FACTORY_LANDING_QUEUE, factoryMergeQueue: FACTORY.mergeQueue, factoryEngine: configuredQueueEngineForProject(FACTORY)?.kind, productEngine: productQueueEngine().kind, since }));`,
    ],
    {
      cwd: checkout,
      env: { ...process.env, FACTORY_PRODUCT_DIR: checkout },
      encoding: 'utf8',
      timeout: 20_000,
    },
  );
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toEqual({
    productLandingQueue: {
      engine: 'mergify',
      bot: 'mergify[bot]',
      branchPrefix: 'mergify/merge-queue/',
      variable: 'FACTORY_MERGE_QUEUE',
      value: 'mergify',
      freezeVariable: 'FACTORY_MERGE_QUEUE_FREEZE',
    },
    factoryLandingQueue: {
      engine: 'mergify',
      bot: 'mergify[bot]',
      branchPrefix: 'mergify/merge-queue/',
      variable: 'FACTORY_MERGE_QUEUE',
      value: 'mergify',
      freezeVariable: 'FACTORY_MERGE_QUEUE_FREEZE',
    },
    factoryMergeQueue: {
      bot: 'mergify[bot]',
      branchPrefix: 'mergify/merge-queue/',
      variable: 'FACTORY_MERGE_QUEUE',
      value: 'mergify',
      freezeVariable: 'FACTORY_MERGE_QUEUE_FREEZE',
    },
    factoryEngine: 'mergify',
    productEngine: 'mergify',
    since: null,
  });
});

test('a value derived from another holds to the pattern of its own field', () => {
  expect(() => load(SOLO.replace('repo: acme/shop', 'repo: acme/..'))).toThrow(
    'project.product.checkout has an invalid format',
  );
});

test('large pull request notices require an explicit positive line count', () => {
  expect(load(SOLO).review.largePullRequest).toBeUndefined();
  const configured = SOLO.replace(
    'review:',
    'review:\n  largePullRequest: { lines: 400, exclude: [vendor, src/schema.ts] }',
  );
  expect(load(configured).review.largePullRequest).toEqual({
    lines: 400,
    exclude: ['vendor', 'src/schema.ts'],
  });
  expect(() => load(configured.replace('lines: 400', 'lines: 0'))).toThrow();
  expect(() => load(configured.replace('vendor', '../vendor'))).toThrow();
});
