import { spawnSync } from 'node:child_process';
import { rmSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { testTempDir } from '../../testing/temp-dir.ts';
import { PRODUCT_DIR } from '../project-bootstrap.ts';
import { loadProjectFile } from '../project-file.ts';
import {
  FACTORY,
  G6_EXEMPT,
  OPS_HOOKS,
  PRODUCT,
  PROJECT,
  TASK_PROJECT,
  USAGE_POLICY,
  needsG6Review,
} from '../project.ts';
import type { ProjectFile } from '../project-types.ts';
import {
  defaultProjectYaml,
  fixtureGit,
  projectFixture,
  writeProjectYaml,
} from './project-fixture.ts';

const cliPath = resolve(import.meta.dirname, '../project-cli.ts');

function shellSettings(checkout: string) {
  return spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      cliPath,
      'shell',
    ],
    {
      env: { ...process.env, FACTORY_PRODUCT_DIR: checkout },
      encoding: 'utf8',
      timeout: 10_000,
    },
  );
}

test('takes settings from the remote default branch, with a different local branch or detached HEAD', () => {
  const yaml = defaultProjectYaml().replace('  base: main', '  base: release');
  const checkout = projectFixture(testTempDir('project-ref-'), yaml, 'release');
  const pristine = shellSettings(checkout);
  expect([pristine.status, pristine.stderr]).toEqual([0, '']);
  expect(pristine.stdout.split('\t')[10]).toBe('release');

  fixtureGit(checkout, 'switch', '-qc', 'feature');
  writeProjectYaml(checkout, 'invalid: from-feature-branch\n');
  fixtureGit(checkout, 'add', '.factory/project.yml');
  fixtureGit(
    checkout,
    'commit',
    '-qm',
    'Override settings in a feature commit',
  );
  writeProjectYaml(checkout, 'invalid: from-working-tree\n');
  expect(shellSettings(checkout).stdout).toBe(pristine.stdout);
  fixtureGit(checkout, 'switch', '--detach', '-q', 'HEAD');
  expect(shellSettings(checkout).stdout).toBe(pristine.stdout);
});

test('standard markers are used with or without a deprecated marker configuration', () => {
  const config = parse(defaultProjectYaml()) as ProjectFile;
  const unconfigured = projectFixture(
    testTempDir('standard-markers-'),
    stringify(config),
  );
  expect(loadProjectFile(unconfigured).ownerMarker).toBeUndefined();

  config.ownerMarker = {
    session: { source: '<!-- project-owner: ([A-Za-z0-9-]+) -->', flags: '' },
    role: {
      source: '<!-- project-owner-role: ([a-z][a-z0-9-]*) -->',
      flags: '',
    },
  };
  const configured = projectFixture(
    testTempDir('configured-markers-'),
    stringify(config),
  );
  expect(loadProjectFile(configured).ownerMarker).toEqual(config.ownerMarker);
  for (const checkout of [unconfigured, configured]) {
    const result = spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        '--input-type=module',
        '-e',
        `const { ownerOf } = await import(process.argv[1]);
console.log(JSON.stringify([
  ownerOf('<!-- project-owner: old-owner -->'),
  ownerOf('<!-- factory-owner: new-owner -->'),
]));`,
        pathToFileURL(resolve(import.meta.dirname, '../project.ts')).href,
      ],
      {
        env: { ...process.env, FACTORY_PRODUCT_DIR: checkout },
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([null, 'new-owner']);
  }
});

test('loads a declared queue gate into the operational hooks', () => {
  const config = parse(defaultProjectYaml()) as ProjectFile;
  config.ops.queueGate = {
    id: 'declared-gate',
    source: 'product',
    entrypoint: 'scripts/ops/queue-gate/gate.ts',
  };
  const checkout = projectFixture(
    testTempDir('project-queue-gate-'),
    stringify(config),
  );
  const result = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      '--input-type=module',
      '-e',
      `const { OPS_HOOKS } = await import(process.argv[1]);
console.log(JSON.stringify(OPS_HOOKS.queueGate));`,
      pathToFileURL(resolve(import.meta.dirname, '../project.ts')).href,
    ],
    {
      env: { ...process.env, FACTORY_PRODUCT_DIR: checkout },
      encoding: 'utf8',
      timeout: 30_000,
    },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(config.ops.queueGate);
});

test('loads task capabilities for configured builder slots', () => {
  const config = parse(defaultProjectYaml()) as ProjectFile;
  const slot = config.builderSeats[0]!.role;
  config.task.capabilities = [
    { name: 'special-access', label: 'needs:special', slots: [slot] },
  ];
  const checkout = projectFixture(
    testTempDir('project-capabilities-'),
    stringify(config),
  );
  expect(loadProjectFile(checkout).task.capabilities).toEqual(
    config.task.capabilities,
  );
});

test.each([
  ['unknown slot', 'contains an unknown builder slot'],
  ['empty slots', 'slots must NOT have fewer than 1 items'],
  ['duplicate name', 'names contains duplicate values'],
  ['duplicate label', 'labels contains duplicate values'],
])('rejects task capabilities with %s', (problem, message) => {
  const config = parse(defaultProjectYaml()) as ProjectFile;
  const slot = config.builderSeats[0]!.role;
  const capability = {
    name: 'special-access',
    label: 'needs:special',
    slots: [slot],
  };
  config.task.capabilities = [capability];
  if (problem === 'unknown slot') capability.slots = ['unknown-slot'];
  if (problem === 'empty slots') capability.slots = [];
  if (problem === 'duplicate name')
    config.task.capabilities.push({
      ...capability,
      label: 'needs:other',
      slots: [slot],
    });
  if (problem === 'duplicate label')
    config.task.capabilities.push({
      ...capability,
      name: 'other-access',
      slots: [slot],
    });
  const checkout = projectFixture(
    testTempDir('project-capabilities-'),
    stringify(config),
  );
  expect(() => loadProjectFile(checkout)).toThrow(message);
});

test.each([undefined, 'docs/team/role-notebooks'])(
  'loads an omitted or relative task.notebookDir (%s)',
  (directory) => {
    const config = parse(defaultProjectYaml()) as ProjectFile;
    config.task.notebookDir = directory;
    const checkout = projectFixture(
      testTempDir('notebook-dir-'),
      stringify(config),
    );
    expect(loadProjectFile(checkout).task.notebookDir).toBe(directory);
  },
);

test.each([
  '../outside',
  'docs/../outside',
  '/absolute/notebooks',
  'docs/notebooks/',
  'docs/notebooks\n',
])('rejects task.notebookDir %j', (directory) => {
  const config = parse(defaultProjectYaml()) as ProjectFile;
  config.task.notebookDir = directory;
  const checkout = projectFixture(
    testTempDir('invalid-notebook-dir-'),
    stringify(config),
  );
  expect(() => loadProjectFile(checkout)).toThrow(
    'project.task.notebookDir has an invalid format',
  );
});

test('loads runner settings on both sides of the persistent host retirement', () => {
  const settings = defaultProjectYaml().replace(/^ {2}awsHost:.*\n/m, '');
  const withRetiredField = settings.replace(
    /^runner:$/m,
    'runner:\n  awsHost: retired-ci-host',
  );
  const current = shellSettings(
    projectFixture(testTempDir('project-runner-current-'), settings),
  );
  const previous = shellSettings(
    projectFixture(testTempDir('project-runner-previous-'), withRetiredField),
  );
  expect([current.status, current.stderr]).toEqual([0, '']);
  expect([previous.status, previous.stderr]).toEqual([0, '']);
  expect(previous.stdout).toBe(current.stdout);
});

test('refuses a missing checkout or one without a default branch', () => {
  const checkout = projectFixture(testTempDir('project-no-ref-'));
  const missing = shellSettings(join(checkout, 'missing'));
  expect(missing.status).toBe(1);
  expect(missing.stdout).toBe('');
  expect(missing.stderr).toContain('Missing or invalid Git checkout');
  fixtureGit(checkout, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
  const noRef = shellSettings(checkout);
  expect(noRef.status).toBe(1);
  expect(noRef.stdout).toBe('');
  expect(noRef.stderr).toContain(
    'Cannot resolve the default-branch ref origin/HEAD',
  );
});

test('a candidate must use a full SHA even when the ref would resolve to a valid commit', () => {
  const checkout = projectFixture(testTempDir('project-candidate-'));
  const commit = fixtureGit(checkout, 'rev-parse', 'HEAD');
  expect(
    loadProjectFile(checkout, { branch: 'main', commit }).product.base,
  ).toBe('main');
  for (const ref of ['HEAD', commit.slice(0, 12)])
    expect(() =>
      loadProjectFile(checkout, { branch: 'main', commit: ref }),
    ).toThrow('Expected a full commit SHA');
});

test.each([
  ['factory.ts', ['status']],
  ['task.ts', ['list', '--kind', 'issue']],
] as const)('%s refuses to run without a product checkout', (file, args) => {
  const home = testTempDir('project-no-checkout-');
  const result = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      resolve(import.meta.dirname, '..', file),
      ...args,
    ],
    {
      env: {
        ...process.env,
        FACTORY_HOME: home,
        FACTORY_PRODUCT_DIR: join(home, 'missing'),
      },
      encoding: 'utf8',
      timeout: 10_000,
    },
  );
  expect([result.status, result.stdout]).toEqual([1, '']);
  expect(result.stderr).toContain('.factory/project.yml');
  expect(result.stderr).toContain('Missing or invalid Git checkout');
});

test('requires a committed regular config file on the default branch', () => {
  const checkout = projectFixture(testTempDir('project-missing-config-'));
  fixtureGit(checkout, 'rm', '-q', '.factory/project.yml');
  fixtureGit(checkout, 'commit', '-qm', 'Remove project settings');
  fixtureGit(checkout, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  writeProjectYaml(checkout);
  const absent = shellSettings(checkout);
  expect(absent.status).toBe(1);
  expect(absent.stdout).toBe('');
  expect(absent.stderr).toContain(
    'refs/remotes/origin/main:.factory/project.yml',
  );
  expect(absent.stderr).toContain('Required configuration is missing');

  const path = join(checkout, '.factory/project.yml');
  rmSync(path);
  symlinkSync('../other.yml', path);
  fixtureGit(checkout, 'add', '.factory/project.yml');
  fixtureGit(checkout, 'commit', '-qm', 'Add a link instead of a config');
  fixtureGit(checkout, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const link = shellSettings(checkout);
  expect(link.status).toBe(1);
  expect(link.stderr).toContain('Expected a regular YAML file');
});

test.each([
  [
    'duplicate mapping key',
    (yaml: string) => yaml + 'version: 1\n',
    'Invalid YAML: DUPLICATE_KEY',
  ],
  [
    'missing property',
    (yaml: string) => yaml.replace(/^ {2}maxBuilderSessions: .*$/m, ''),
    'project.task.maxBuilderSessions is required',
  ],
  [
    'wrong type',
    (yaml: string) =>
      yaml.replace(
        /^ {2}maxBuilderSessions: .*$/m,
        '  maxBuilderSessions: "six"',
      ),
    'project.task.maxBuilderSessions must be integer',
  ],
  [
    'nested unknown field',
    (yaml: string) => yaml.replace(/^task:$/m, 'task:\n  unknownField: test'),
    'project.task contains an unknown field',
  ],
  [
    'invalid pattern',
    (yaml: string) =>
      yaml.replace(
        /^factoryPaths:$/m,
        "ownerMarker:\n  session: { source: '(', flags: '' }\n  role: { source: 'valid', flags: '' }\nfactoryPaths:",
      ),
    'project.ownerMarker.session is not a valid regular expression',
  ],
  [
    'control character in a shell value',
    (yaml: string) =>
      yaml.replace(/^ {2}prefix: shop$/m, '  prefix: "shop\\n"'),
    'project.task.prefix has an invalid format',
  ],
  [
    'wrong default branch',
    (yaml: string) => yaml.replace('  base: main', '  base: feature'),
    'project.product.base must match the default branch main',
  ],
  [
    'a retired factory-side operations source',
    (yaml: string) =>
      yaml.replace(
        /( {4}- id: nightly-dispatch\n {6}source: )product/,
        '$1factory',
      ),
    'project.ops.scheduled',
  ],
  [
    'a factory-side watch source',
    (yaml: string) =>
      yaml.replace(/( {4}- id: hardware\n {6}source: )product/, '$1factory'),
    'project.ops.watchProbes',
  ],
  [
    'unsafe hook entrypoint',
    (yaml: string) => {
      const project = parse(yaml) as ProjectFile;
      project.ops.scheduled.unshift({
        id: 'unsafe-test-hook',
        source: 'product',
        entrypoint: '../../other.sh',
        trigger: 'collect-tick',
      });
      return stringify(project);
    },
    'project.ops.scheduled[0]',
  ],
  [
    'a queue gate that reuses another hook ID',
    (yaml: string) => {
      const project = parse(yaml) as ProjectFile;
      project.ops.queueGate = {
        id: 'hardware',
        source: 'product',
        entrypoint: 'scripts/ops/queue-gate/gate.ts',
      };
      return stringify(project);
    },
    'project.ops hook IDs',
  ],
])('refuses %s before emitting shell settings', (_name, revise, message) => {
  const checkout = projectFixture(
    testTempDir('project-invalid-'),
    revise(defaultProjectYaml()),
  );
  const result = shellSettings(checkout);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain(message);
});

test('the real product file supplies task policy, review gates, reset config and operational declarations', () => {
  const config = parse(defaultProjectYaml()) as ProjectFile;
  expect(loadProjectFile(PRODUCT_DIR)).toStrictEqual(config);
  expect(PRODUCT).toEqual(config.product);
  expect(TASK_PROJECT).toMatchObject(config.task);
  expect(TASK_PROJECT.costFactor).toBe(PROJECT.costNoteMultiple);
  expect(USAGE_POLICY).toEqual(config.usage);
  expect(FACTORY.requiredChecks).toEqual(config.factory.requiredChecks);
  expect(G6_EXEMPT.map(({ source, flags }) => ({ source, flags }))).toEqual(
    config.review.exempt,
  );
  for (const path of config.review.scriptReadMarkdown)
    expect(needsG6Review(path)).toBe(true);
  expect(OPS_HOOKS).toEqual(config.ops);
  expect(OPS_HOOKS.scheduled).toContainEqual({
    id: 'staging-resets',
    source: 'product',
    entrypoint: 'scripts/ops/resets/command.ts',
    trigger: 'interval',
    intervalSeconds: 120,
  });
});

test('every active operation resolves to a tracked product entrypoint', () => {
  const { scheduled, watchProbes, operatorCommands } = OPS_HOOKS;
  const declarations = [...scheduled, ...watchProbes];
  expect(declarations.map(({ source }) => source)).toEqual(
    declarations.map(() => 'product'),
  );
  expect(operatorCommands?.release).toBeDefined();
  const entries = new Set([
    ...declarations.map(({ entrypoint }) => entrypoint),
    ...Object.values(operatorCommands ?? {}),
  ]);
  for (const entry of entries) {
    expect(
      fixtureGit(PRODUCT_DIR, 'ls-tree', 'origin/HEAD', '--', entry),
    ).toMatch(/^100(?:644|755) blob [0-9a-f]+\t/);
  }
});

test('loads an optional planId.taskWave and allows omitting it', () => {
  const contents = parse(defaultProjectYaml()) as ProjectFile;
  contents.planId.taskWave = { source: '^(r\\d)\\.', flags: '' };
  const custom = projectFixture(
    testTempDir('project-task-wave-'),
    stringify(contents),
  );
  expect(loadProjectFile(custom).planId.taskWave).toEqual({
    source: '^(r\\d)\\.',
    flags: '',
  });

  delete contents.planId.taskWave;
  const omitted = projectFixture(
    testTempDir('project-no-task-wave-'),
    stringify(contents),
  );
  expect(loadProjectFile(omitted).planId.taskWave).toBeUndefined();
});

test.each([
  {
    taskWave: { source: '[', flags: '' },
    message: 'is not a valid regular expression',
  },
  {
    taskWave: { source: '^(r)', flags: 'g' },
    message: 'must be equal to constant',
  },
  { taskWave: '^(r)', message: 'must be object' },
])('rejects an invalid planId.taskWave ($message)', ({ taskWave, message }) => {
  const contents = parse(defaultProjectYaml());
  contents.planId.taskWave = taskWave;
  const checkout = projectFixture(
    testTempDir('project-invalid-task-wave-'),
    stringify(contents),
  );
  expect(() => loadProjectFile(checkout)).toThrow(
    new RegExp('planId[.]taskWave.*' + message),
  );
});

test('loads an optional task wave order with both named and numbered waves', () => {
  const contents = parse(defaultProjectYaml()) as ProjectFile;
  contents.task.waveOrder = ['factory', 'ci-v2', 'alpha', '2b', '2a'];
  const checkout = projectFixture(
    testTempDir('project-wave-order-'),
    stringify(contents),
  );
  expect(loadProjectFile(checkout).task.waveOrder).toEqual(
    contents.task.waveOrder,
  );
});

test.each([
  { waveOrder: 'factory', message: 'must be array' },
  { waveOrder: [], message: 'must NOT have fewer than 1 items' },
  {
    waveOrder: ['factory', 'factory'],
    message: 'must NOT have duplicate items',
  },
  { waveOrder: ['wave:factory'], message: 'has an invalid format' },
  { waveOrder: ['factory', 2], message: 'must be string' },
])(
  'rejects an invalid task wave order ($waveOrder)',
  ({ waveOrder, message }) => {
    const contents = parse(defaultProjectYaml());
    contents.task.waveOrder = waveOrder;
    const checkout = projectFixture(
      testTempDir('project-invalid-wave-order-'),
      stringify(contents),
    );
    expect(() => loadProjectFile(checkout)).toThrow(
      new RegExp('project[.]task[.]waveOrder.*' + message),
    );
  },
);

test.each([
  { startWaves: undefined },
  { startWaves: [] },
  { startWaves: ['factory', '2b'] },
])('loads the optional task start waves ($startWaves)', ({ startWaves }) => {
  const contents = parse(defaultProjectYaml()) as ProjectFile;
  if (startWaves !== undefined) contents.task.startWaves = startWaves;
  const checkout = projectFixture(
    testTempDir('project-start-waves-'),
    stringify(contents),
  );
  expect(loadProjectFile(checkout).task.startWaves).toEqual(startWaves);
});

test.each([
  { startWaves: 'factory', message: 'must be array' },
  {
    startWaves: ['factory', 'factory'],
    message: 'must NOT have duplicate items',
  },
  { startWaves: ['wave:factory'], message: 'has an invalid format' },
  { startWaves: [2], message: 'must be string' },
])(
  'rejects invalid task start waves ($startWaves)',
  ({ startWaves, message }) => {
    const contents = parse(defaultProjectYaml());
    contents.task.startWaves = startWaves;
    const checkout = projectFixture(
      testTempDir('project-invalid-start-waves-'),
      stringify(contents),
    );
    expect(() => loadProjectFile(checkout)).toThrow(
      new RegExp('project[.]task[.]startWaves.*' + message),
    );
  },
);

test('a configurator can edit the supported fields without a factory release', () => {
  const contents = parse(defaultProjectYaml()) as ProjectFile;
  contents.task.maxBuilderSessions += 1;
  const checkout = projectFixture(
    testTempDir('project-custom-'),
    stringify(contents),
  );
  expect(loadProjectFile(checkout).task.maxBuilderSessions).toBe(
    contents.task.maxBuilderSessions,
  );
});

test('loads the current project and its account-specific capacity settings', () => {
  const yaml = defaultProjectYaml();
  const current = projectFixture(
    testTempDir('project-capacity-current-'),
    yaml,
  );
  expect(loadProjectFile(current).usage).toEqual(parse(yaml).usage);

  const candidate = parse(yaml) as ProjectFile;
  candidate.task.maxBuilderSessions = 12;
  candidate.task.maxBuilderSessionsWithoutAccount = {
    account: 'codex',
    limit: 6,
  };
  candidate.usage.weeklyPaceMarginPct = 15;
  candidate.usage.accounts = { codex: { endsAt: '2026-12-12T08:00:00Z' } };
  candidate.usage.reserved = { 'antigravity-gemini': ['reviewer', 'security'] };
  const checkout = projectFixture(
    testTempDir('project-capacity-next-'),
    stringify(candidate),
  );
  const loaded = loadProjectFile(checkout);
  expect(loaded.usage).toEqual(candidate.usage);
  expect(loaded.task).toEqual(candidate.task);
});

test.each([
  {
    edit: (config: ProjectFile) => {
      config.usage.accounts = { codex: { endsAt: '2026-02-30T08:00:00Z' } };
    },
    message: 'project.usage.accounts contains an invalid endsAt',
  },
  {
    edit: (config: ProjectFile) => {
      config.usage.accounts = { codex: { endsAt: '2026-12-12' } };
    },
    message: 'project.usage.accounts.codex.endsAt has an invalid format',
  },
  {
    edit: (config: ProjectFile) => {
      config.usage.reserved = { 'antigravity-gemini': ['misspelled-role'] };
    },
    message: 'project.usage.reserved contains an unknown routing role',
  },
  {
    edit: (config: ProjectFile) => {
      config.task.maxBuilderSessionsWithoutAccount = {
        account: 'codex',
        limit: config.task.maxBuilderSessions + 1,
      };
    },
    message:
      'project.task.maxBuilderSessionsWithoutAccount.limit exceeds maxBuilderSessions',
  },
])('rejects bad capacity settings: $message', ({ edit, message }) => {
  const config = parse(defaultProjectYaml()) as ProjectFile;
  edit(config);
  const checkout = projectFixture(
    testTempDir('project-capacity-bad-'),
    stringify(config),
  );
  expect(() => loadProjectFile(checkout)).toThrow(message);
});

test('refuses GitHub Actions as the app of the review gates check', () => {
  // Any branch's workflow can publish an Actions check of any name, and the
  // factory reads carried approvals from this check.
  const config = parse(defaultProjectYaml()) as ProjectFile;
  config.product.reviewGates.appId = 15368;
  const checkout = projectFixture(
    testTempDir('project-review-gates-app-'),
    stringify(config),
  );
  expect(() => loadProjectFile(checkout)).toThrow(
    'project.product.reviewGates.appId must not be GitHub Actions',
  );
});
