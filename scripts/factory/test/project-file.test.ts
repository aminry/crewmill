import { spawnSync } from 'node:child_process';
import { rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test, vi } from 'vitest';
import { parse, stringify } from 'yaml';
import { testTempDir } from '../../testing/temp-dir.ts';
import { MAIN_RED_LABEL } from '../main-health.ts';
import { PRODUCT_DIR } from '../project-bootstrap.ts';
import {
  DEPRECATED_WARNED_ENV,
  FIELDS_WARNED_ENV,
  loadProjectFile,
  checkProjectData,
  loadProjectSnapshot,
} from '../project-file.ts';
import { effectiveProjectConfig } from '../project-operations.ts';
import {
  FACTORY,
  G6_EXEMPT,
  OPS_HOOKS,
  PRODUCT,
  PRODUCT_LANDING_QUEUE,
  PROJECT,
  TASK_PROJECT,
  USAGE_POLICY,
  CHECK_REQUEST,
  needsG6Review,
} from '../project.ts';
import type { ProjectFile } from '../project-types.ts';
import {
  defaultProjectYaml,
  fixtureGit,
  projectFixture,
  writeProjectYaml,
} from './project-fixture.ts';

test.each([
  '*',
  'shop-*',
  'shop-*/nested',
  'review-test-*',
  'contract-local-*',
  'other-build-*',
])('refuses unsafe scratch pattern %s', (pattern) => {
  const config = parse(defaultProjectYaml()) as ProjectFile;
  if (pattern.startsWith('review-')) config.task.prefix = 'review';
  if (pattern.startsWith('contract-')) config.task.prefix = 'contract';
  config.scratchSweep = { patterns: [pattern], minAgeHours: 48 };
  expect(() => checkProjectData(config, 'main', 'reject')).toThrow(
    /scratchSweep/,
  );
});

test.each([23, 24.5])('rejects invalid scratch age %s', (minAgeHours) => {
  const config = parse(defaultProjectYaml()) as ProjectFile;
  config.scratchSweep = { patterns: ['shop-export-*'], minAgeHours };
  expect(() => checkProjectData(config, 'main', 'reject')).toThrow(
    /minAgeHours/,
  );
});

test('rejects a wildcard over a whole multi-part task prefix', () => {
  const config = parse(defaultProjectYaml()) as ProjectFile;
  config.task.prefix = 'shop-build';
  config.scratchSweep = { patterns: ['shop-build-*'], minAgeHours: 48 };
  expect(() => checkProjectData(config, 'main', 'reject')).toThrow(
    /scratchSweep.patterns/,
  );
});

test('a runtime schedule expectation must have a positive interval in minutes', () => {
  const config = parse(defaultProjectYaml()) as ProjectFile;
  config.ops.runtimeSchedules = { check: 120 };
  expect(() => checkProjectData(config, 'main', 'reject')).not.toThrow();
  for (const key of ['white space', 'first\nnext', 'name\n', 'line|two']) {
    config.ops.runtimeSchedules = { [key]: 60 };
    expect(() => checkProjectData(config, 'main', 'reject')).toThrow();
  }
  for (const minutes of [0.5, 525601]) {
    config.ops.runtimeSchedules = { check: minutes };
    expect(() => checkProjectData(config, 'main', 'reject')).toThrow(
      /runtimeSchedules/,
    );
  }
  config.ops.runtimeSchedules = { check: 0 };
  expect(() => checkProjectData(config, 'main', 'reject')).toThrow(
    /runtimeSchedules/,
  );
});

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

test('fleet spend publication is optional and the example declares the fixed home-relative file', () => {
  const config = parse(defaultProjectYaml()) as ProjectFile;
  expect(config.ops.fleetSpendReport).toBe('fleet/spend.json');
  expect(loadProjectFile(PRODUCT_DIR).ops.fleetSpendReport).toBe(
    'fleet/spend.json',
  );
  delete config.ops.fleetSpendReport;
  const older = projectFixture(
    testTempDir('project-before-fleet-spend-'),
    stringify(config),
  );
  expect(loadProjectFile(older).ops.fleetSpendReport).toBeUndefined();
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

test.each([
  [
    'trainPriority',
    (config: ProjectFile) => config.product.labels.trainPriority,
  ],
  [
    'releaseCritical',
    (config: ProjectFile) => config.product.labels.releaseCritical,
  ],
  ['main-red', () => MAIN_RED_LABEL],
])('rejects a queue priority label equal to %s', (_, same) => {
  const config = parse(defaultProjectYaml()) as ProjectFile;
  config.product.labels.queuePriority = same(config);
  const checkout = projectFixture(
    testTempDir('project-queue-priority-'),
    stringify(config),
  );
  expect(() => loadProjectFile(checkout)).toThrow(
    'project.product.labels.queuePriority must differ from trainPriority, releaseCritical and main-red',
  );
});

test('loads a project with or without a queue priority label', () => {
  const config = parse(defaultProjectYaml()) as ProjectFile;
  const declared = projectFixture(
    testTempDir('project-queue-priority-'),
    stringify(config),
  );
  expect(loadProjectFile(declared).product.labels.queuePriority).toBe(
    'priority',
  );
  delete config.product.labels.queuePriority;
  const undeclared = projectFixture(
    testTempDir('project-queue-priority-'),
    stringify(config),
  );
  expect(loadProjectFile(undeclared).product.labels.queuePriority).toBe(
    undefined,
  );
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
    // The checks a landing needs have no default (project-defaults.ts).
    (yaml: string) => yaml.replace(/^ {2}queueChecks:\n(?: {4}- .*\n)+/m, ''),
    'project.product.queueChecks is required',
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
    'a known field that is invalid beside an unknown one',
    (yaml: string) =>
      yaml
        .replace(/^task:$/m, 'task:\n  unknownField: test')
        .replace(
          /^ {2}maxBuilderSessions: .*$/m,
          '  maxBuilderSessions: "six"',
        ),
    'project.task.maxBuilderSessions must be integer',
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
  ...(
    [
      ['a declared alert routed to the owner', { to: 'owner' }],
      ['a declared alert kind with a space', { kind: 'stock low' }],
      ['a declared alert with no interval', { everyMin: undefined }],
      ['a declared alert of the hardware kinds', { kind: 'hw-psu-ac' }],
    ] as const
  ).map(
    ([name, change]) =>
      [
        name,
        (yaml: string) => {
          const project = parse(yaml) as ProjectFile;
          project.ops.watchProbes.unshift({
            id: 'stock-alerts',
            source: 'product',
            entrypoint: 'scripts/ops/stock.ts',
            alerts: [
              JSON.parse(
                JSON.stringify({
                  kind: 'stock-low',
                  to: 'lead',
                  everyMin: 60,
                  ...change,
                }),
              ),
            ],
          });
          return stringify(project);
        },
        'project.ops.watchProbes[0]',
      ] as [string, (yaml: string) => string, string],
  ),
  [
    'one alert kind declared by two probes',
    (yaml: string) => {
      const project = parse(yaml) as ProjectFile;
      for (const id of ['stock-a', 'stock-b'])
        project.ops.watchProbes.unshift({
          id,
          source: 'product',
          entrypoint: `scripts/ops/${id}.ts`,
          alerts: [{ kind: 'disk-low', to: 'platform', everyMin: 60 }],
        });
      return stringify(project);
    },
    'project.ops.watchProbes alert kinds contains duplicate values',
  ],
  [
    'declared alerts on a probe the factory runs by name',
    (yaml: string) => {
      const project = parse(yaml) as ProjectFile;
      const hardware = project.ops.watchProbes.find(
        ({ id }) => id === 'hardware',
      )!;
      hardware.alerts = [{ kind: 'disk-low', to: 'lead', everyMin: 60 }];
      return stringify(project);
    },
    'project.ops.watchProbes hardware is run by the factory by name and cannot declare alerts',
  ],
  [
    'an arbitrary fleet spend report path',
    (yaml: string) =>
      yaml.replace(
        'fleetSpendReport: fleet/spend.json',
        'fleetSpendReport: ../../private.json',
      ),
    'project.ops.fleetSpendReport',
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
  [
    'a full-run report reader that reuses another hook ID',
    (yaml: string) => {
      const project = parse(yaml) as ProjectFile;
      project.ops.fullRunReport = {
        ...project.ops.fullRunReport!,
        id: 'test-areas',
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

// Fields the schema does not have where they stand: a check of the file
// refuses them, and a job leaves them out and warns (issue 393).
test.each([
  [
    'a declared alert with free text',
    (project: ProjectFile) => {
      project.ops.watchProbes.unshift({
        id: 'stock-notes',
        source: 'product',
        entrypoint: 'scripts/ops/stock-notes.ts',
        alerts: [
          JSON.parse(
            JSON.stringify({
              kind: 'stock-noted',
              to: 'lead',
              everyMin: 60,
              note: 'restock',
            }),
          ),
        ],
      });
    },
    'project.ops.watchProbes[0].alerts[0]',
  ],
  [
    'declared alerts on the queue gate',
    (project: ProjectFile) => {
      project.ops.queueGate = {
        id: 'queue-gate',
        source: 'product',
        entrypoint: 'scripts/ops/gate.ts',
        alerts: [{ kind: 'stock-low', to: 'lead', everyMin: 60 }],
      } as unknown as ProjectFile['ops']['queueGate'];
    },
    'project.ops.queueGate',
  ],
])(
  'a check of the file refuses %s, which a job leaves out',
  (_name, revise, path) => {
    const project = parse(defaultProjectYaml()) as ProjectFile;
    revise(project);
    const checkout = projectFixture(
      testTempDir('project-check-refuses-'),
      stringify(project),
    );
    const check = spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        cliPath,
        'validate',
        checkout,
      ],
      { encoding: 'utf8', timeout: 10_000 },
    );
    expect(check.status).toBe(1);
    expect(check.stderr).toContain(path + ' contains an unknown field');
    const job = shellSettings(checkout);
    expect(job.status).toBe(0);
    expect(job.stderr).toContain(
      `warning: this factory version does not know a field in ${path} and ignores it`,
    );
  },
);

// A project file as a later factory version may write it before this
// installation runs that version (issue 393): with `future`, it has a new
// section, a new field of a known section and a new field of an interval hook,
// the second kind of scheduled hook (a oneOf branch of the schema).
function futureProjectYaml(future: boolean) {
  const project = parse(defaultProjectYaml()) as Record<string, unknown> &
    ProjectFile;
  project.ops.scheduled.unshift({
    id: 'future-interval',
    source: 'product',
    entrypoint: 'scripts/ops/future.sh',
    trigger: 'interval',
    intervalSeconds: 600,
    ...(future ? { futureHookField: 'hook' } : {}),
  });
  if (!future) return stringify(project);
  return stringify({
    ...project,
    futureSection: { futureNested: 'section' },
    task: { ...project.task, futureTaskField: true },
  });
}

/** What a job's tick does first: load the settings, then run a command. */
function tickSettings(checkout: string) {
  return spawnSync(
    'sh',
    [
      '-ec',
      [
        '. "$1/project-env.sh"',
        'load_factory_project "$1"',
        'printf "%s\\n" "$project_repo" "$project_report_id" "$project_retired_jobs"',
        'node --disable-warning=ExperimentalWarning --experimental-strip-types "$1/project-cli.ts" interval future-interval',
      ].join('\n'),
      'tick',
      resolve(import.meta.dirname, '..'),
    ],
    {
      env: { ...process.env, FACTORY_PRODUCT_DIR: checkout },
      encoding: 'utf8',
      timeout: 20_000,
    },
  );
}

test('a job goes on with fields this factory version does not know and reports them once per tick', () => {
  const known = tickSettings(
    projectFixture(testTempDir('project-known-'), futureProjectYaml(false)),
  );
  expect([known.status, known.stderr]).toEqual([0, '']);

  const future = tickSettings(
    projectFixture(testTempDir('project-future-'), futureProjectYaml(true)),
  );
  expect(future.status).toBe(0);
  expect(future.stdout).toBe(known.stdout);
  // The interval hook keeps intervalSeconds, which the other kind lacks.
  expect(future.stdout.trimEnd().split('\n').at(-1)).toBe('600');
  const lines = future.stderr.trimEnd().split('\n');
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('refs/remotes/origin/main:.factory/project.yml (');
  expect(lines[0]).toContain(
    ': warning: this factory version does not know a field in project, project.ops.scheduled[0], project.task and ignores it',
  );
  // A field's name is project text, which a log line leaves out.
  expect(lines[0]).not.toMatch(/future(Section|Nested|TaskField|HookField)/);
});

test('the warned commit an environment carries adds no shell settings field', () => {
  const checkout = projectFixture(testTempDir('project-warned-env-'));
  const fields = (value?: string) => {
    const result = spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        cliPath,
        'shell',
      ],
      {
        env: {
          ...process.env,
          FACTORY_PRODUCT_DIR: checkout,
          FACTORY_PROJECT_FIELDS_WARNED: value,
        },
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
    expect([result.status, result.stderr]).toEqual([0, '']);
    expect(result.stdout.split('\n')).toHaveLength(2);
    return result.stdout.trimEnd().split('\t');
  };
  const plain = fields();
  expect(plain[14]).toBe('-');
  expect(fields('a\tb\nc')).toEqual(plain);
  const commits = ['a'.repeat(40), 'b'.repeat(64)].join(',');
  const warned = [...plain];
  warned[14] = commits;
  expect(fields(commits)).toEqual(warned);
  // Only full SHAs pass, 40 or 64 hex digits.
  expect(fields(`${'c'.repeat(41)},${commits},x\ty`)).toEqual(warned);
});

test('a reader leaves out the fields it does not know, and a check of the file rejects them', () => {
  const checkout = projectFixture(
    testTempDir('project-future-read-'),
    futureProjectYaml(true),
  );
  const other = projectFixture(
    testTempDir('project-future-other-'),
    futureProjectYaml(true).replace(
      'futureNested: section',
      'futureNested: other',
    ),
  );
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const inherited = process.env[FIELDS_WARNED_ENV];
  try {
    const known = parse(futureProjectYaml(false));
    expect(loadProjectFile(checkout)).toStrictEqual(known);
    expect(loadProjectFile(checkout)).toStrictEqual(known);
    // Once in a process, as in a job's tick.
    expect(stderr.mock.calls).toHaveLength(1);
    expect(String(stderr.mock.calls[0]![0])).toContain(
      'does not know a field in project, project.ops.scheduled[0], project.task',
    );
    // Each project file once, when a process reads several of them.
    expect(loadProjectFile(other)).toStrictEqual(known);
    loadProjectFile(checkout);
    loadProjectFile(other);
    expect(stderr.mock.calls).toHaveLength(2);
    expect(String(stderr.mock.calls[1]![0])).toContain(other);
  } finally {
    stderr.mockRestore();
    if (inherited === undefined) delete process.env[FIELDS_WARNED_ENV];
    else process.env[FIELDS_WARNED_ENV] = inherited;
  }
  expect(() =>
    loadProjectFile(checkout, undefined, { unknownFields: 'reject' }),
  ).toThrow('project contains an unknown field');

  const validate = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      cliPath,
      'validate',
      checkout,
    ],
    { encoding: 'utf8', timeout: 10_000 },
  );
  expect(validate.status).toBe(1);
  expect(validate.stderr).toContain('project contains an unknown field');

  const nested = projectFixture(
    testTempDir('project-future-nested-'),
    defaultProjectYaml().replace(/^task:$/m, 'task:\n  unknownField: test'),
  );
  expect(() =>
    loadProjectFile(nested, undefined, { unknownFields: 'reject' }),
  ).toThrow('project.task contains an unknown field');
});

test('the real product file supplies task policy, review gates, reset config and operational declarations', () => {
  const config = parse(defaultProjectYaml()) as ProjectFile;
  expect(loadProjectFile(PRODUCT_DIR)).toStrictEqual(config);
  expect(PRODUCT).toMatchObject(config.product);
  expect(PRODUCT_LANDING_QUEUE).toEqual(config.landing!.queue);
  expect(PRODUCT.mergeQueue).toEqual({
    bot: 'mergify[bot]',
    branchPrefix: 'mergify/merge-queue/',
    variable: 'MERGE_QUEUE',
    value: 'mergify',
  });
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
  const { scheduled, watchProbes, operatorCommands, testAreas, fullRunReport } =
    OPS_HOOKS;
  expect(testAreas?.id).toBe('test-areas');
  expect(fullRunReport?.id).toBe('full-run-report');
  const declarations = [
    ...scheduled,
    ...watchProbes,
    testAreas!,
    fullRunReport!,
  ];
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
    limit: 18,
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
        limit: 0,
      };
    },
    message: 'project.task.maxBuilderSessionsWithoutAccount.limit must be >=',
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

test('accepts an optional factory.gateCheck with a Mergify queue, and refuses GitHub Actions as its app, another queue or a missing field', () => {
  const plain = loadProjectFile(
    projectFixture(testTempDir('project-gate-none-'), defaultProjectYaml()),
  );
  expect(plain.factory.gateCheck).toBeUndefined();
  const gateCheck = {
    name: 'Review gates',
    app: { id: 4242, slug: 'example-review-gates' },
    workflow: 'review-gates.yml',
    environment: 'review-gates',
  };
  const mergify = {
    bot: 'mergify[bot]',
    branchPrefix: 'mergify/merge-queue/',
    variable: 'FACTORY_MERGE_QUEUE',
    value: 'mergify',
  };
  const withGate = (gate: unknown, queue: object | null = mergify) => {
    const config = parse(defaultProjectYaml()) as ProjectFile;
    // The example's landing.queue is the product's: its factory repository is
    // a separate one, whose queue is factory.mergeQueue.
    delete config.landing;
    if (queue) (config.factory as Record<string, unknown>).mergeQueue = queue;
    (config.factory as Record<string, unknown>).gateCheck = gate;
    return projectFixture(testTempDir('project-gate-'), stringify(config));
  };
  expect(loadProjectFile(withGate(gateCheck)).factory.gateCheck).toEqual(
    gateCheck,
  );
  for (const app of [
    { id: 15368, slug: 'example-review-gates' },
    { id: 4242, slug: 'github-actions' },
  ])
    expect(() => loadProjectFile(withGate({ ...gateCheck, app }))).toThrow(
      'project.factory.gateCheck.app must not be GitHub Actions',
    );
  expect(() =>
    loadProjectFile(withGate({ ...gateCheck, environment: undefined })),
  ).toThrow();
  expect(() => loadProjectFile(withGate(gateCheck, null))).toThrow(
    "project.factory.gateCheck needs Mergify as the factory repository's merge queue",
  );
  const shared = parse(defaultProjectYaml()) as ProjectFile;
  (shared.factory as Record<string, unknown>).gateCheck = gateCheck;
  expect(() =>
    loadProjectFile(
      projectFixture(testTempDir('project-gate-landing-'), stringify(shared)),
    ),
  ).toThrow(
    "project.factory.gateCheck needs Mergify as the factory repository's merge queue",
  );
});

test('accepts deprecated factory.mergeQueue with optional freezeVariable and refuses invalid fields', () => {
  const plain = loadProjectFile(
    projectFixture(
      testTempDir('project-factory-queue-none-'),
      defaultProjectYaml(),
    ),
  );
  expect(plain.factory.mergeQueue).toBeUndefined();
  const valid = parse(defaultProjectYaml()) as ProjectFile;
  delete valid.landing;
  const queue = {
    bot: 'mergify[bot]',
    branchPrefix: 'mergify/merge-queue/',
    variable: 'FACTORY_MERGE_QUEUE',
    value: 'mergify',
    freezeVariable: 'FACTORY_MERGE_QUEUE_FREEZE',
  };
  valid.factory.mergeQueue = queue;
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const inherited = process.env[DEPRECATED_WARNED_ENV];
  try {
    delete process.env[DEPRECATED_WARNED_ENV];
    const loaded = loadProjectSnapshot(
      projectFixture(testTempDir('project-factory-queue-'), stringify(valid)),
      undefined,
      { warnDeprecations: true },
    );
    expect(loaded.config.factory.mergeQueue).toEqual(queue);
    expect(loaded.deprecations).toEqual([
      'factory.mergeQueue is deprecated; landing.queue in this file applies only to product.repo, so configure the separate factory repository in its own project file',
    ]);
    expect(stderr.mock.calls.map(([line]) => String(line)).join('')).toContain(
      'deprecation: factory.mergeQueue is deprecated; landing.queue in this file applies only to product.repo',
    );

    const withoutFreeze = { ...queue };
    delete (withoutFreeze as Partial<typeof queue>).freezeVariable;
    valid.factory.mergeQueue = withoutFreeze;
    expect(
      loadProjectFile(
        projectFixture(
          testTempDir('project-factory-queue-nofreeze-'),
          stringify(valid),
        ),
      ).factory.mergeQueue,
    ).toEqual(withoutFreeze);
  } finally {
    stderr.mockRestore();
    if (inherited === undefined) delete process.env[DEPRECATED_WARNED_ENV];
    else process.env[DEPRECATED_WARNED_ENV] = inherited;
  }

  for (const [label, invalid] of [
    ['missing-variable', { ...queue, variable: undefined }],
    ['empty-freeze', { ...queue, freezeVariable: '' }],
  ] as const) {
    const bad = parse(defaultProjectYaml()) as unknown as {
      landing?: unknown;
      factory: Record<string, unknown>;
    };
    delete bad.landing;
    bad.factory.mergeQueue = invalid;
    expect(() =>
      loadProjectFile(
        projectFixture(
          testTempDir(`project-factory-queue-bad-${label}-`),
          stringify(bad),
        ),
      ),
    ).toThrow('project.factory.mergeQueue');
  }
});

test('loads landing.queue for none, github and mergify with defaults and rejects invalid fields', () => {
  const base = parse(defaultProjectYaml()) as ProjectFile;

  const noneCfg = { ...base, landing: { queue: { engine: 'none' as const } } };
  expect(
    loadProjectFile(
      projectFixture(testTempDir('project-landing-none-'), stringify(noneCfg)),
      undefined,
      { unknownFields: 'reject' },
    ).landing,
  ).toEqual({ queue: { engine: 'none' } });

  const githubMin = {
    ...base,
    landing: { queue: { engine: 'github' as const } },
  };
  const githubCheckout = projectFixture(
    testTempDir('project-landing-github-min-'),
    stringify(githubMin),
  );
  const githubLoaded = loadProjectSnapshot(githubCheckout, undefined, {
    unknownFields: 'reject',
  });
  expect(githubLoaded.config.landing).toEqual({
    queue: { engine: 'github', branchPrefix: 'gh-readonly-queue/' },
  });
  expect(githubLoaded.warnings).toEqual([]);
  const validateGithub = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      cliPath,
      'validate',
      githubCheckout,
    ],
    { encoding: 'utf8', timeout: 10_000 },
  );
  expect(validateGithub.status).toBe(0);
  expect(validateGithub.stdout).toContain('valid factory configuration');
  expect(validateGithub.stderr).not.toContain('warning:');

  const githubFull = {
    ...base,
    landing: {
      queue: {
        engine: 'github' as const,
        branchPrefix: 'custom-gh-queue/',
        freezeVariable: 'GH_QUEUE_FREEZE',
      },
    },
  };
  expect(
    loadProjectFile(
      projectFixture(
        testTempDir('project-landing-github-full-'),
        stringify(githubFull),
      ),
      undefined,
      { unknownFields: 'reject' },
    ).landing,
  ).toEqual(githubFull.landing);

  const mergifyMin = {
    ...base,
    landing: { queue: { engine: 'mergify' as const } },
  };
  expect(
    loadProjectFile(
      projectFixture(
        testTempDir('project-landing-mergify-min-'),
        stringify(mergifyMin),
      ),
      undefined,
      { unknownFields: 'reject' },
    ).landing,
  ).toEqual({
    queue: {
      engine: 'mergify',
      bot: 'mergify[bot]',
      branchPrefix: 'mergify/merge-queue/',
      variable: 'MERGE_QUEUE',
      value: 'mergify',
    },
  });

  const mergifyCustom = {
    ...base,
    landing: {
      queue: {
        engine: 'mergify' as const,
        variable: 'FACTORY_MERGE_QUEUE',
        freezeVariable: 'FACTORY_MERGE_QUEUE_FREEZE',
      },
    },
  };
  expect(
    loadProjectFile(
      projectFixture(
        testTempDir('project-landing-mergify-custom-'),
        stringify(mergifyCustom),
      ),
      undefined,
      { unknownFields: 'reject' },
    ).landing,
  ).toEqual({
    queue: {
      engine: 'mergify',
      bot: 'mergify[bot]',
      branchPrefix: 'mergify/merge-queue/',
      variable: 'FACTORY_MERGE_QUEUE',
      value: 'mergify',
      freezeVariable: 'FACTORY_MERGE_QUEUE_FREEZE',
    },
  });

  for (const [label, landing] of [
    ['empty-landing', {}],
    ['unknown-engine', { queue: { engine: 'custom' } }],
    ['none-extra-field', { queue: { engine: 'none', bot: 'mergify[bot]' } }],
    [
      'github-mergify-field',
      { queue: { engine: 'github', variable: 'MERGE_QUEUE' } },
    ],
    [
      'mergify-empty-freeze',
      { queue: { engine: 'mergify', freezeVariable: '' } },
    ],
  ] as const) {
    const bad = { ...base, landing };
    expect(() =>
      loadProjectFile(
        projectFixture(
          testTempDir(`project-landing-bad-${label}-`),
          stringify(bad),
        ),
        undefined,
        { unknownFields: 'reject' },
      ),
    ).toThrow('project.landing');
  }
});

test('rejects a project file that combines landing.queue with deprecated product.mergeQueue or factory.mergeQueue', () => {
  const legacyProduct = {
    bot: 'mergify[bot]',
    branchPrefix: 'mergify/merge-queue/',
    variable: 'MERGE_QUEUE',
    value: 'mergify',
  };
  const legacyFactory = {
    ...legacyProduct,
    variable: 'FACTORY_MERGE_QUEUE',
    freezeVariable: 'FACTORY_MERGE_QUEUE_FREEZE',
  };

  for (const [label, mutate, expected] of [
    [
      'product-mergeQueue',
      (cfg: ProjectFile) => {
        cfg.product.mergeQueue = legacyProduct;
      },
      'project.landing.queue cannot be combined with deprecated product.mergeQueue; remove the old block',
    ],
    [
      'factory-mergeQueue',
      (cfg: ProjectFile) => {
        cfg.factory.mergeQueue = legacyFactory;
      },
      'project.landing.queue cannot be combined with deprecated factory.mergeQueue; remove the old block',
    ],
    [
      'both-mergeQueues',
      (cfg: ProjectFile) => {
        cfg.product.mergeQueue = legacyProduct;
        cfg.factory.mergeQueue = legacyFactory;
      },
      'project.landing.queue cannot be combined with deprecated product.mergeQueue and factory.mergeQueue; remove the old blocks',
    ],
  ] as const) {
    const combined = parse(defaultProjectYaml()) as ProjectFile;
    mutate(combined);
    const checkout = projectFixture(
      testTempDir(`project-landing-conflict-${label}-`),
      stringify(combined),
    );
    expect(() => loadProjectFile(checkout)).toThrow(expected);
    expect(() =>
      loadProjectFile(checkout, undefined, { unknownFields: 'reject' }),
    ).toThrow(expected);
  }
});

test('emits one deprecation warning per commit when loading deprecated mergeQueue blocks', () => {
  const legacy = parse(defaultProjectYaml()) as ProjectFile;
  delete legacy.landing;
  legacy.product.mergeQueue = {
    bot: 'mergify[bot]',
    branchPrefix: 'mergify/merge-queue/',
    variable: 'MERGE_QUEUE',
    value: 'mergify',
  };
  legacy.factory.mergeQueue = {
    bot: 'mergify[bot]',
    branchPrefix: 'mergify/merge-queue/',
    variable: 'FACTORY_MERGE_QUEUE',
    value: 'mergify',
    freezeVariable: 'FACTORY_MERGE_QUEUE_FREEZE',
  };
  const checkout = projectFixture(
    testTempDir('project-legacy-queue-warn-'),
    stringify(legacy),
  );
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const inherited = process.env[DEPRECATED_WARNED_ENV];
  try {
    delete process.env[DEPRECATED_WARNED_ENV];
    const silent = loadProjectSnapshot(checkout);
    expect(silent.config).toStrictEqual(legacy);
    expect(silent.deprecations).toEqual([
      'product.mergeQueue is deprecated and will be removed in a future release; use landing.queue instead',
      'factory.mergeQueue is deprecated; landing.queue in this file applies only to product.repo, so configure the separate factory repository in its own project file',
    ]);
    // Silent module loads keep stderr clean while returning deprecation lines.
    expect(stderr.mock.calls).toHaveLength(0);

    const first = loadProjectFile(checkout, undefined, {
      warnDeprecations: true,
    });
    const second = loadProjectFile(checkout, undefined, {
      warnDeprecations: true,
    });
    expect(first).toStrictEqual(legacy);
    expect(second).toStrictEqual(legacy);
    expect(stderr.mock.calls).toHaveLength(2);
    expect(stderr.mock.calls.map(([line]) => String(line)).join('')).toBe(
      'deprecation: product.mergeQueue is deprecated and will be removed in a future release; use landing.queue instead\n' +
        'deprecation: factory.mergeQueue is deprecated; landing.queue in this file applies only to product.repo, so configure the separate factory repository in its own project file\n',
    );
  } finally {
    stderr.mockRestore();
    if (inherited === undefined) delete process.env[DEPRECATED_WARNED_ENV];
    else process.env[DEPRECATED_WARNED_ENV] = inherited;
  }

  const validateLegacy = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      cliPath,
      'validate',
      checkout,
    ],
    { encoding: 'utf8', timeout: 10_000 },
  );
  expect(validateLegacy.status).toBe(0);
  expect(validateLegacy.stdout).toContain('valid factory configuration');
  expect(validateLegacy.stderr).toContain(
    'deprecation: product.mergeQueue is deprecated',
  );
  expect(validateLegacy.stderr).toContain(
    'deprecation: factory.mergeQueue is deprecated; landing.queue in this file applies only to product.repo',
  );

  // `crewmill config show` surfaces legacy mergeQueue deprecations in warnings.
  const configShow = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      resolve(import.meta.dirname, '../factory.ts'),
      'config',
      'show',
    ],
    {
      env: {
        ...process.env,
        FACTORY_PRODUCT_DIR: checkout,
        FACTORY_HOME: testTempDir('project-legacy-config-show-'),
      },
      encoding: 'utf8',
      timeout: 15_000,
    },
  );
  expect(configShow.status, configShow.stderr).toBe(0);
  expect(configShow.stderr).toBe('');
  expect(JSON.parse(configShow.stdout).warnings).toEqual([
    'product.mergeQueue is deprecated and will be removed in a future release; use landing.queue instead',
    'factory.mergeQueue is deprecated; landing.queue in this file applies only to product.repo, so configure the separate factory repository in its own project file',
  ]);

  // Unknown future fields inside landing.queue are ignored by job readers
  // (oneOf branch matching) and rejected by validate.
  const futureQueue = parse(defaultProjectYaml()) as unknown as {
    landing: { queue: Record<string, unknown> };
  };
  futureQueue.landing.queue = {
    engine: 'github',
    futureSetting: true,
  };
  const futureCheckout = projectFixture(
    testTempDir('project-landing-future-'),
    stringify(futureQueue),
  );
  const stderrFuture = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const inheritedIgnored = process.env[FIELDS_WARNED_ENV];
  try {
    delete process.env[FIELDS_WARNED_ENV];
    expect(loadProjectFile(futureCheckout).landing).toEqual({
      queue: { engine: 'github', branchPrefix: 'gh-readonly-queue/' },
    });
    expect(
      stderrFuture.mock.calls.map(([line]) => String(line)).join(''),
    ).toContain('does not know a field in project.landing.queue');
  } finally {
    stderrFuture.mockRestore();
    if (inheritedIgnored === undefined) delete process.env[FIELDS_WARNED_ENV];
    else process.env[FIELDS_WARNED_ENV] = inheritedIgnored;
  }
  expect(() =>
    loadProjectFile(futureCheckout, undefined, { unknownFields: 'reject' }),
  ).toThrow('project.landing.queue');

  // Operating overrides re-validate both landing.queue and legacy configs cleanly.
  const modern = loadProjectFile(PRODUCT_DIR);
  expect(
    effectiveProjectConfig(modern, { maxBuilderSessions: 4 }).landing,
  ).toEqual(modern.landing);
  const legacyLoaded = loadProjectFile(checkout);
  expect(
    effectiveProjectConfig(legacyLoaded, { maxBuilderSessions: 4 }).factory
      .mergeQueue,
  ).toEqual(legacy.factory.mergeQueue);
});

test('accepts positive integer factory.branchUpdatesInFlight and factory.ciSlots and rejects invalid values', () => {
  const valid = parse(defaultProjectYaml()) as ProjectFile;
  valid.factory.branchUpdatesInFlight = 3;
  valid.factory.turnMinutes = 120;
  valid.factory.ciSlots = 2;
  const loaded = loadProjectFile(
    projectFixture(testTempDir('project-factory-parallel-'), stringify(valid)),
  );
  expect(loaded.factory.branchUpdatesInFlight).toBe(3);
  expect(loaded.factory.ciSlots).toBe(2);
  expect(loaded.factory.turnMinutes).toBe(120);

  for (const [field, bad] of [
    ['branchUpdatesInFlight', 0],
    ['branchUpdatesInFlight', -1],
    ['branchUpdatesInFlight', 1.5],
    ['ciSlots', 0],
    ['ciSlots', '2'],
    ['turnMinutes', 0],
    ['turnMinutes', -1],
    ['turnMinutes', 1.5],
    ['turnMinutes', '120'],
  ] as const) {
    const config = parse(defaultProjectYaml()) as unknown as {
      factory: Record<string, unknown>;
    };
    config.factory[field] = bad;
    const checkout = projectFixture(
      testTempDir('project-factory-parallel-bad-'),
      stringify(config),
    );
    expect(() => loadProjectFile(checkout)).toThrow(`project.factory.${field}`);
  }
});

test('accepts optional review.sessions limits and rejects invalid bounds or unknown fields', () => {
  const valid = parse(defaultProjectYaml()) as ProjectFile;
  valid.review.sessions = { maxPerRole: 8, g5: 10, g6: 8 };
  const loaded = loadProjectFile(
    projectFixture(testTempDir('project-review-sessions-'), stringify(valid)),
  );
  expect(loaded.review.sessions).toEqual({ maxPerRole: 8, g5: 10, g6: 8 });

  for (const [sessions, message, mode] of [
    [{ maxPerRole: 0 }, 'project.review.sessions.maxPerRole', 'ignore'],
    [{ g5: 100 }, 'project.review.sessions.g5', 'ignore'],
    [{ g6: 1.5 }, 'project.review.sessions.g6', 'ignore'],
    [{ g7: 8 }, 'project.review.sessions contains an unknown field', 'reject'],
  ] as const) {
    const config = parse(defaultProjectYaml()) as unknown as {
      review: Record<string, unknown>;
    };
    config.review.sessions = sessions;
    const checkout = projectFixture(
      testTempDir('project-review-sessions-bad-'),
      stringify(config),
    );
    // A job leaves out an unknown field; a check of the file refuses it.
    expect(() =>
      loadProjectFile(checkout, undefined, { unknownFields: mode }),
    ).toThrow(message);
  }
});

test('accepts optional workKinds and validates its rules and path regexes', () => {
  const withKinds = parse(defaultProjectYaml()) as ProjectFile;
  expect(withKinds.workKinds?.default).toBe('feature');
  const loaded = loadProjectFile(
    projectFixture(testTempDir('project-work-kinds-'), stringify(withKinds)),
  );
  expect(loaded.workKinds?.rules.map((r) => r.kind)).toContain('CI/tooling');

  const withoutKinds = parse(defaultProjectYaml()) as ProjectFile;
  delete withoutKinds.workKinds;
  expect(
    loadProjectFile(
      projectFixture(
        testTempDir('project-work-kinds-omitted-'),
        stringify(withoutKinds),
      ),
    ).workKinds,
  ).toBeUndefined();

  const badRegex = parse(defaultProjectYaml()) as ProjectFile;
  badRegex.workKinds = {
    default: 'feature',
    rules: [{ kind: 'docs', paths: [{ source: '[unclosed', flags: '' }] }],
  };
  expect(() =>
    loadProjectFile(
      projectFixture(
        testTempDir('project-work-kinds-bad-rx-'),
        stringify(badRegex),
      ),
    ),
  ).toThrow('is not a valid regular expression');

  const emptyRule = parse(defaultProjectYaml()) as unknown as {
    workKinds: unknown;
  };
  emptyRule.workKinds = { default: 'feature', rules: [{ kind: 'docs' }] };
  expect(() =>
    loadProjectFile(
      projectFixture(
        testTempDir('project-work-kinds-empty-rule-'),
        stringify(emptyRule),
      ),
    ),
  ).toThrow('project.workKinds.rules[0]');
});

test('accepts queueGate.waitLimitMinutes and queueGate.maxCapacityWaitMinutes independently and rejects invalid values', () => {
  for (const queueGate of [
    { waitLimitMinutes: 30 },
    { maxCapacityWaitMinutes: 90 },
    { maxCapacityWaitMinutes: 0 },
    { waitLimitMinutes: 20, maxCapacityWaitMinutes: 180 },
  ]) {
    const config = parse(defaultProjectYaml()) as ProjectFile;
    config.queueGate = queueGate;
    const loaded = loadProjectFile(
      projectFixture(testTempDir('project-queue-gate-cfg-'), stringify(config)),
    );
    expect(loaded.queueGate).toEqual(queueGate);
  }

  for (const bad of [
    { waitLimitMinutes: 0 },
    { maxCapacityWaitMinutes: -1 },
    { maxCapacityWaitMinutes: 1.5 },
    { maxCapacityWaitMinutes: 10081 },
  ]) {
    const config = parse(defaultProjectYaml()) as Record<string, unknown>;
    config.queueGate = bad;
    const checkout = projectFixture(
      testTempDir('project-queue-gate-cfg-bad-'),
      stringify(config),
    );
    expect(() => loadProjectFile(checkout)).toThrow('project.queueGate');
  }

  // An unknown queueGate field: a check of the file refuses it, and a job's
  // reader leaves it out beside the known fields (issue 393).
  const config = parse(defaultProjectYaml()) as Record<string, unknown>;
  config.queueGate = { waitLimitMinutes: 30, unknown: 1 };
  const checkout = projectFixture(
    testTempDir('project-queue-gate-cfg-unknown-'),
    stringify(config),
  );
  expect(() =>
    loadProjectFile(checkout, undefined, { unknownFields: 'reject' }),
  ).toThrow('project.queueGate contains an unknown field');
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const inherited = process.env[FIELDS_WARNED_ENV];
  try {
    expect(loadProjectFile(checkout).queueGate).toStrictEqual({
      waitLimitMinutes: 30,
    });
    expect(String(stderr.mock.calls[0]![0])).toContain('project.queueGate');
  } finally {
    stderr.mockRestore();
    if (inherited === undefined) delete process.env[FIELDS_WARNED_ENV];
    else process.env[FIELDS_WARNED_ENV] = inherited;
  }
});

test('validates review.policy, watch.routes and task.urgentFastStart in project.yml', () => {
  const valid = parse(defaultProjectYaml()) as Record<string, unknown>;
  (valid.task as Record<string, unknown>).urgentFastStart = false;
  (valid.review as Record<string, unknown>).policy = {
    maxRounds: 2,
    default: ['g6'],
    guardedPathsFloor: true,
    needsG6Delta: true,
    classes: [
      {
        name: 'settings',
        paths: [{ source: '^\\.factory/', flags: '' }],
        gates: [],
      },
      {
        name: 'docs',
        paths: [
          { source: '^docs/', flags: '' },
          { source: '\\.md$', flags: '' },
        ],
        gates: [],
      },
      {
        name: 'code',
        paths: [{ source: '^scripts/', flags: '' }],
        gates: ['g6'],
      },
    ],
  };
  valid.watch = {
    routes: {
      'hw-cpu-pressure': { to: 'platform', everyMin: 120 },
      'main-push-red': { everyMin: null, once: true },
    },
  };
  const loaded = loadProjectFile(
    projectFixture(testTempDir('project-policy-valid-'), stringify(valid)),
    undefined,
    { unknownFields: 'reject' },
  );
  expect(loaded.task.urgentFastStart).toBe(false);
  expect(loaded.review.policy?.maxRounds).toBe(2);
  expect(loaded.review.policy?.needsG6Delta).toBe(true);
  expect(loaded.review.policy?.guardedPathsFloor).toBe(true);
  expect(loaded.watch?.routes?.['hw-cpu-pressure']).toEqual({
    to: 'platform',
    everyMin: 120,
  });

  const badCases: [string, (cfg: Record<string, unknown>) => void][] = [
    [
      'unknown gate',
      (cfg) => {
        (cfg.review as Record<string, unknown>).policy = {
          maxRounds: 2,
          default: ['g7'],
          classes: [],
        };
      },
    ],
    [
      'unknown gate',
      (cfg) => {
        (cfg.review as Record<string, unknown>).policy = {
          maxRounds: 2,
          default: ['g6'],
          classes: [
            {
              name: 'code',
              paths: [{ source: '^scripts/', flags: '' }],
              gates: ['g7'],
            },
          ],
        };
      },
    ],
    [
      'must include every gate used by class code',
      (cfg) => {
        (cfg.review as Record<string, unknown>).policy = {
          maxRounds: 2,
          default: ['g5'],
          classes: [
            {
              name: 'code',
              paths: [{ source: '^scripts/', flags: '' }],
              gates: ['g5', 'g6'],
            },
          ],
        };
      },
    ],
    [
      'duplicate values',
      (cfg) => {
        (cfg.review as Record<string, unknown>).policy = {
          maxRounds: null,
          default: ['g5', 'g6'],
          classes: [
            {
              name: 'docs',
              paths: [{ source: '^docs/', flags: '' }],
              gates: [],
            },
            {
              name: 'docs',
              paths: [{ source: '\\.md$', flags: '' }],
              gates: [],
            },
          ],
        };
      },
    ],
    [
      'unknown factory watch kind',
      (cfg) => {
        cfg.watch = { routes: { 'not-a-factory-kind': { to: 'log' } } };
      },
    ],
    [
      'project.task.urgentFastStart',
      (cfg) => {
        (cfg.task as Record<string, unknown>).urgentFastStart = 'yes';
      },
    ],
    [
      'project.review.policy.needsG6Delta',
      (cfg) => {
        (cfg.review as Record<string, unknown>).policy = {
          maxRounds: 2,
          default: ['g6'],
          needsG6Delta: 'yes',
          classes: [],
        };
      },
    ],
    [
      'project.review.policy.guardedPathsFloor',
      (cfg) => {
        (cfg.review as Record<string, unknown>).policy = {
          maxRounds: 2,
          default: ['g6'],
          guardedPathsFloor: 'yes',
          classes: [],
        };
      },
    ],
  ];
  for (const [message, mutate] of badCases) {
    const bad = parse(defaultProjectYaml()) as Record<string, unknown>;
    mutate(bad);
    const checkout = projectFixture(
      testTempDir('project-policy-bad-'),
      stringify(bad),
    );
    expect(() =>
      loadProjectFile(checkout, undefined, { unknownFields: 'reject' }),
    ).toThrow(message);
  }
});

test('mainSafety.suiteRoots accepts folder roots and refuses bad suite names and roots', async () => {
  const { validateProjectConfig } = await import('../project-file.ts');
  const withRoots = (suiteRoots: unknown) => {
    const config = parse(defaultProjectYaml()) as Record<string, unknown>;
    config.mainSafety = { suiteRoots };
    return () => validateProjectConfig(config, 'main');
  };

  expect(
    withRoots({ web: ['apps/web/', 'packages/ui/'] })().mainSafety?.suiteRoots,
  ).toEqual({ web: ['apps/web/', 'packages/ui/'] });
  for (const bad of [
    { web: ['packages/ui'] },
    { web: ['../ui/'] },
    { web: ['packages/./ui/'] },
    { web: ['/abs/'] },
    { web: [] },
    { web: ['a/', 'a/'] },
    { 'Bad name': ['apps/x/'] },
    { '-x': ['apps/x/'] },
    { ['a'.repeat(41)]: ['apps/x/'] },
    { extra: ['apps/x'] },
    { extra: ['../x/'] },
    { extra: [] },
    { extra: 'apps/x/' },
    Object.fromEntries(
      Array.from({ length: 31 }, (_, i) => [`s${i}`, ['apps/x/']]),
    ),
    { web: 'apps/web/' },
  ])
    expect(withRoots(bad), JSON.stringify(bad)).toThrow();
});

test('validate reports evidence only for the checkout selected by the project home', () => {
  const config = parse(defaultProjectYaml()) as ProjectFile;
  config.mainHealth = {
    evidenceJob: 'Coverage',
    checkSteps: [],
    sources: { push: { evidenceJob: 'Push evidence' } },
  };
  const checkout = projectFixture(
    testTempDir('health-cli-'),
    stringify(config),
  );
  const home = testTempDir('health-state-');
  const run = {
    source: 'push',
    id: 123,
    created: new Date().toISOString(),
    conclusion: 'failure',
    evidence: { job: 'Push evidence', result: 'skipped' },
  };
  writeFileSync(
    join(home, 'main-health.json'),
    JSON.stringify({ records: [], reasons: [], signals: [run] }),
  );
  const validate = (product: string) =>
    spawnSync(process.execPath, [cliPath, 'validate', checkout], {
      encoding: 'utf8',
      env: { ...process.env, FACTORY_HOME: home, FACTORY_PRODUCT_DIR: product },
    });
  const result = validate(checkout);
  expect(result.status).toBe(0);
  expect(result.stderr).toContain(
    'mainHealth.sources.push.evidenceJob "Push evidence" was skipped in run 123',
  );
  const other = validate(testTempDir('another-checkout-'));
  expect(other.status).toBe(0);
  expect(other.stderr).not.toContain('run 123');
});

test('main health accepts an alternate quarantine branch and positive thresholds', () => {
  const config = parse(defaultProjectYaml()) as ProjectFile;
  config.mainHealth = {
    evidenceJob: 'Coverage',
    checkSteps: [],
    quarantineFile: 'ledger.json',
    quarantineBranch: 'ci/ledger',
    quarantineWarnAt: 4,
    quarantineCap: 5,
    quarantineFailureStreak: 3,
  };
  const check = () => checkProjectData(config, 'main', 'reject');
  expect(check).not.toThrow();
  config.mainHealth.quarantineFailureStreak = 0;
  expect(check).toThrow(/quarantineFailureStreak/);
  config.mainHealth.quarantineFailureStreak = 3;
  config.mainHealth.quarantineBranch = '../bad';
  expect(check).toThrow(/quarantineBranch/);
});

test('main health warns about missing push and configured queue sources without rejecting the file', () => {
  const config = parse(defaultProjectYaml()) as ProjectFile;
  config.landing = {
    queue: { engine: 'github', branchPrefix: 'gh-readonly-queue/' },
  };
  config.mainHealth = { evidenceJob: 'Coverage', checkSteps: [] };
  const warnings = () => checkProjectData(config, 'main', 'reject').warnings;
  expect(warnings().join(' ')).toContain('mainHealth.sources.push.evidenceJob');
  expect(warnings().join(' ')).toContain(
    'mainHealth.sources.queue.evidenceJob',
  );
  config.mainHealth.sources = { push: { evidenceJob: 'Push failure list' } };
  expect(warnings()).toHaveLength(1);
  config.mainHealth.sources.queue = { evidenceJob: 'Queue failure list' };
  expect(warnings()).toEqual([]);
  config.landing = { queue: { engine: 'none' } };
  delete config.mainHealth.sources.queue;
  expect(warnings()).toEqual([]);
  delete config.landing;
  expect(warnings().join(' ')).toContain(
    'mainHealth.sources.queue.evidenceJob',
  );
});

test('mainHealth.sources names a failure list job for main push runs and queue drafts only', async () => {
  const { validateProjectConfig } = await import('../project-file.ts');
  const withSources = (sources: unknown) => {
    const config = parse(defaultProjectYaml()) as Record<string, unknown>;
    config.mainHealth = {
      evidenceJob: 'Full-run criterion coverage',
      checkSteps: [],
      sources,
    };
    return () => validateProjectConfig(config, 'main');
  };
  const sources = {
    push: { evidenceJob: 'Push failure list' },
    queue: { evidenceJob: 'Queue failure list' },
  };
  expect(withSources(sources)().mainHealth?.sources).toEqual(sources);
  expect(withSources({})().mainHealth?.sources).toEqual({});
  for (const bad of [
    { nightly: { evidenceJob: 'x' } },
    { push: {} },
    { push: { evidenceJob: '' } },
    { push: { evidenceJob: 'a\nb' } },
    { push: { evidenceJob: 'x', steps: [] } },
    { push: 'Push failure list' },
  ])
    expect(withSources(bad), JSON.stringify(bad)).toThrow();
});

test('mainSafety.suiteRoots adds a suite a project names itself, checked like a built-in one', async () => {
  const { validateProjectConfig } = await import('../project-file.ts');
  const config = parse(defaultProjectYaml()) as Record<string, unknown>;
  config.mainSafety = {
    suiteRoots: { 'web-isolated': ['apps/web/src/'], web: ['apps/web/'] },
  };
  expect(validateProjectConfig(config, 'main').mainSafety?.suiteRoots).toEqual({
    'web-isolated': ['apps/web/src/'],
    web: ['apps/web/'],
  });
});

test('the example project requests no checks, so every check runs as today', () => {
  expect(CHECK_REQUEST).toBeNull();
});

test('loads a label check request with its required checks', () => {
  const config = parse(defaultProjectYaml()) as ProjectFile;
  config.checks = {
    request: {
      kind: 'label',
      label: 'run-heavy',
      checks: ['Heavy suite'],
      alsoRequired: ['Draft checks'],
      graceSeconds: 60,
      sourcePaths: [{ source: '^(?:apps|packages)/.+\\.tsx?$', flags: '' }],
    },
  };
  const checkout = projectFixture(
    testTempDir('project-check-request-'),
    stringify(config),
  );
  expect(loadProjectFile(checkout).checks?.request).toEqual(
    config.checks.request,
  );
});

test.each([
  [
    'a label kind without a label',
    { kind: 'label', checks: ['Heavy suite'] },
    'project.checks.request needs a label for kind label',
  ],
  [
    'a dispatch kind without a workflow',
    { kind: 'dispatch', checks: ['Heavy suite'] },
    'project.checks.request needs a workflow for kind dispatch',
  ],
  [
    'an unknown kind',
    { kind: 'comment', label: 'x', checks: ['Heavy suite'] },
    'kind',
  ],
  ['no checks', { kind: 'label', label: 'x', checks: [] }, 'checks'],
  [
    'source paths that are not a regular expression',
    {
      kind: 'label',
      label: 'x',
      checks: ['Heavy suite'],
      sourcePaths: [{ source: '(', flags: '' }],
    },
    'sourcePaths',
  ],
  [
    'source paths on a dispatch request',
    {
      kind: 'dispatch',
      workflow: 'heavy.yml',
      checks: ['Heavy suite'],
      sourcePaths: [{ source: '^src/', flags: '' }],
    },
    'project.checks.request.sourcePaths needs kind label',
  ],
  [
    'an empty list of source paths',
    { kind: 'label', label: 'x', checks: ['Heavy suite'], sourcePaths: [] },
    'sourcePaths',
  ],
])('rejects a check request with %s', (_, request, message) => {
  const config = parse(defaultProjectYaml()) as ProjectFile;
  (config as { checks?: unknown }).checks = { request };
  const checkout = projectFixture(
    testTempDir('project-check-request-'),
    stringify(config),
  );
  expect(() => loadProjectFile(checkout)).toThrow(message);
});
