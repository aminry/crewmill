// `crewmill jobs list --json` (platform/jobs.ts): the stable list of the
// factory's jobs a project's contract tests read. It follows its schema, it
// names every installer the factory ships, and each installer, run with the
// listed arguments, installs and removes exactly the listed jobs.
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { jobsCommand } from '../jobs-command.ts';
import { readPlistEnv } from '../platform/launchd.ts';
import {
  CORE_JOBS,
  FACTORY_JOBS,
  jobsList,
  OPTIONAL_JOBS,
  PREFIX_PLACEHOLDER,
  setupJobs,
  type JobsList,
} from '../platform/jobs.ts';
import { FACTORY_JOB_PREFIX } from '../project.ts';
import { RUNTIME_KINDS } from '../runtime/runtime.ts';
import { install, scripts } from './product-pin-fixture.ts';

vi.setConfig({ testTimeout: 180_000 });

const require = createRequire(import.meta.url);
const repo = join(scripts, '..');

function validator() {
  const { default: Ajv2020 } =
    require('ajv/dist/2020.js') as typeof import('ajv/dist/2020.js');
  const schema = JSON.parse(
    readFileSync(
      join(scripts, 'factory/contract/jobs-list.schema.json'),
      'utf8',
    ),
  ) as object;
  return new Ajv2020({ strict: true, allErrors: true }).compile(schema);
}

test('crewmill jobs list --json prints version 1 of its schema', () => {
  const printed = execFileSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      join(scripts, 'factory/factory.ts'),
      'jobs',
      'list',
      '--json',
    ],
    { encoding: 'utf8' },
  );
  const list = JSON.parse(printed) as JobsList;
  const validate = validator();
  expect(validate(list), JSON.stringify(validate.errors)).toBe(true);
  expect(list).toEqual(jobsList());
  // Each job is listed once, by a name and a label of its own.
  const names = list.jobs.map((job) => job.name);
  expect(new Set(names).size).toBe(names.length);
  for (const job of list.jobs)
    expect(job.label).toBe(`${PREFIX_PLACEHOLDER}${job.name}`);
});

test('the schema refuses an entry it does not describe', () => {
  const validate = validator();
  const list = jobsList();
  const [first] = list.jobs;
  for (const broken of [
    { ...list, version: 2 },
    { ...list, jobs: [{ ...first, category: 'extra' }] },
    { ...list, jobs: [{ ...first, label: 'collect' }] },
    { ...list, jobs: [{ ...first, installer: 'scripts/other/install.sh' }] },
    { ...list, jobs: [{ ...first, unknown: true }] },
    { version: 1, jobs: list.jobs },
  ])
    expect(validate(broken)).toBe(false);
});

test('without --json it prints a line per job; anything else is a usage error', () => {
  const out: string[] = [];
  const err: string[] = [];
  expect(
    jobsCommand(
      ['list'],
      (text) => out.push(text),
      (text) => err.push(text),
    ),
  ).toBe(0);
  const lines = out.join('').trimEnd().split('\n');
  const list = jobsList();
  expect(lines).toHaveLength(list.jobs.length + list.hooks.length + 1);
  expect(lines[0]).toBe(
    '{prefix}collect  core  scripts/factory/install.sh  names the product checkout',
  );
  expect(lines).toContain(
    "scripts/factory/fleet/install.sh on  the project's runner-fleet hook installs its job",
  );
  for (const args of [
    [],
    ['show'],
    ['list', '--yaml'],
    ['list', '--json', '--json'],
  ])
    expect(
      jobsCommand(
        args,
        () => {},
        (text) => err.push(text),
      ),
    ).toBe(2);
  expect(err.join('')).toContain('usage: crewmill jobs list [--json]');
});

test('the list names every installer the factory ships, and only those', () => {
  const shipped = execFileSync(
    'git',
    [
      'ls-files',
      '--',
      'scripts/factory/install.sh',
      'scripts/factory/**/install.sh',
    ],
    { cwd: repo, encoding: 'utf8' },
  )
    .split('\n')
    .filter(Boolean)
    // The example project's own scripts are a project's, not the factory's.
    .filter((path) => !path.startsWith('scripts/factory/example-project/'));
  const list = jobsList();
  const listed = new Set([
    ...list.jobs.map((job) => job.installer),
    ...list.hooks.map((hook) => hook.installer),
  ]);
  expect(shipped.length).toBeGreaterThan(10);
  expect([...listed].sort()).toEqual([...shipped].sort());
});

test('the setup step handles exactly the core and setup-offered optional jobs', () => {
  for (const runtime of RUNTIME_KINDS) {
    const handled = setupJobs(runtime);
    for (const job of handled)
      expect(job.category).toBe(
        (CORE_JOBS as readonly string[]).includes(job.id) ? 'core' : 'optional',
      );
    expect(handled.map((job) => job.id).sort()).toEqual(
      [...CORE_JOBS, ...OPTIONAL_JOBS]
        .filter((id) => {
          const only = FACTORY_JOBS.find((job) => job.id === id)!.runtime;
          return !only || only === runtime;
        })
        .sort(),
    );
  }
});

test('uninstall removes every systemd service for a named installation', () => {
  const { env, bin, run, execute } = install();
  Object.assign(env, {
    FACTORY_INSTALLATION: 'demo',
    FACTORY_HOME: join(env.HOME, '.local/share/crewmill-demo'),
    FACTORY_SCHEDULER: 'systemd',
    XDG_CONFIG_HOME: join(env.HOME, '.config'),
  });
  writeFileSync(
    join(bin, 'systemctl'),
    `#!/bin/sh
echo "$*" >> "$HOME/actions"
if [ "$2" = show ] && [ -f "$HOME/fail" ]; then exit 1; fi
echo LoadState=not-found
`,
    { mode: 0o755 },
  );
  writeFileSync(join(bin, 'loginctl'), '#!/bin/sh\necho yes\n', {
    mode: 0o755,
  });
  const dir = join(env.HOME, '.config/systemd/user');
  for (const job of FACTORY_JOBS) {
    run('scripts/factory/' + job.installer, ...job.install);
  }
  const services = () =>
    readdirSync(dir).filter((name) => name.endsWith('.service'));
  const units = jobsList()
    .jobs.map((job) => `io.github.crewmill-demo.${job.name}.service`)
    .sort();
  expect(services().sort()).toEqual(units);
  const wrappers = ['crewmill-demo', 'crewmill-task-demo'].map((name) =>
    join(env.HOME, '.local/bin', name),
  );
  const other = join(dir, 'io.github.crewmill.watch.service');
  const otherWrapper = join(env.HOME, '.local/bin/crewmill');
  writeFileSync(other, 'default');
  writeFileSync(otherWrapper, 'default');
  const failure = join(env.HOME, 'fail');
  writeFileSync(failure, '');
  expect(execute('scripts/factory/install.sh', '--uninstall').status).toBe(1);
  for (const wrapper of wrappers) expect(existsSync(wrapper)).toBe(true);
  rmSync(failure);
  writeFileSync(join(env.HOME, 'actions'), '');
  run('scripts/factory/install.sh', '--uninstall');
  expect(services()).toEqual(['io.github.crewmill.watch.service']);
  expect(readFileSync(otherWrapper, 'utf8')).toBe('default');
  for (const wrapper of wrappers) expect(existsSync(wrapper)).toBe(false);
  const actions = readFileSync(join(env.HOME, 'actions'), 'utf8').split('\n');
  for (const verb of ['stop', 'disable']) {
    expect(
      actions.filter((line) => line.startsWith(`--user ${verb} `)).sort(),
    ).toEqual(units.map((unit) => `--user ${verb} ${unit}`));
  }
});

test('each listed installer installs and removes exactly its listed jobs, naming the product checkout as listed', () => {
  const { env, factory, run } = install();
  const home = env.FACTORY_HOME;
  const agents = join(env.HOME, 'Library/LaunchAgents');
  const plists = () =>
    existsSync(agents)
      ? readdirSync(agents)
          .filter((name) => name.endsWith('.plist'))
          .map((name) => name.slice(0, -'.plist'.length))
          .sort()
      : [];
  const label = (name: string) => `${FACTORY_JOB_PREFIX}${name}`;
  // The top-level installer puts in the app every other installer needs.
  const list = jobsList();
  const collect = list.jobs.filter(
    (job) => job.installer === 'scripts/factory/install.sh',
  );
  run('scripts/factory/install.sh', ...collect[0]!.install);
  expect(plists()).toEqual(collect.map((job) => label(job.name)).sort());
  // The standalone supervisor runs from the installed app.
  const supervisor = join(
    home,
    'app/scripts/factory/runtime/standalone/supervisor-main.ts',
  );
  if (!existsSync(supervisor)) {
    mkdirSync(join(supervisor, '..'), { recursive: true });
    writeFileSync(supervisor, '');
  }
  const before = plists();

  const byInstaller = new Map<string, JobsList['jobs']>();
  for (const job of list.jobs)
    if (job.installer !== 'scripts/factory/install.sh')
      byInstaller.set(job.installer, [
        ...(byInstaller.get(job.installer) ?? []),
        job,
      ]);
  for (const [installer, jobs] of byInstaller) {
    // One installer's jobs share their arguments.
    expect(
      new Set(jobs.map((job) => JSON.stringify([job.install, job.remove])))
        .size,
    ).toBe(1);
    const [{ install: on, remove: off }] = jobs as [JobsList['jobs'][number]];
    const relative = installer.slice('scripts/'.length);
    expect(existsSync(join(factory, installer)), installer).toBe(true);
    run(installer, ...on);
    const added = plists().filter((name) => !before.includes(name));
    expect([relative, added]).toEqual([
      relative,
      jobs.map((job) => label(job.name)).sort(),
    ]);
    for (const job of jobs) {
      const text = readFileSync(
        join(agents, `${label(job.name)}.plist`),
        'utf8',
      );
      expect([job.name, readPlistEnv(text, 'FACTORY_PRODUCT_DIR')]).toEqual([
        job.name,
        job.product ? join(home, 'product') : null,
      ]);
    }
    run(installer, ...off);
    expect([relative, plists()]).toEqual([relative, before]);
  }
  for (const [installer, jobs] of byInstaller)
    run(installer, ...jobs[0]!.install);
  expect(plists()).toEqual(list.jobs.map((job) => label(job.name)).sort());
  // Last, the top-level installer's own remove arguments take out its jobs
  // and the command wrappers, leaving no job behind.
  const wrapper = join(env.HOME, '.local/bin/crewmill');
  expect(existsSync(wrapper)).toBe(true);
  run('scripts/factory/install.sh', ...collect[0]!.remove);
  expect(plists()).toEqual([]);
  expect(existsSync(wrapper)).toBe(false);
});
