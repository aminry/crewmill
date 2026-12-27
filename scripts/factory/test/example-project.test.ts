// The example project is the project the factory's own tests and CI run
// against, so these tests prove the factory runs each piece the project
// declares: its settings, app, input command and operator command.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { parse, stringify } from 'yaml';
import { testTempDir } from '../../testing/temp-dir.ts';
import { standIn } from '../../testing/stand-in.ts';
import { gitEnvironment, PRODUCT_DIR } from '../project-bootstrap.ts';
import setup from '../../testing/example-project.ts';
import { PRODUCT } from '../project.ts';
import { guardedPaths, readPlans, stagingBudget } from '../project-input.ts';
import {
  defaultProjectYaml,
  fixtureGit,
  projectFixture,
} from './project-fixture.ts';

function factoryExample(root: string, checkout: string, bin: string) {
  return (...args: string[]) =>
    spawnSync(
      process.execPath,
      [join(import.meta.dirname, '../factory.ts'), ...args],
      {
        encoding: 'utf8',
        env: {
          PATH: bin + ':' + process.env.PATH!,
          HOME: root,
          FACTORY_HOME: join(root, 'state'),
          FACTORY_PRODUCT_DIR: checkout,
          VITEST: '1',
        },
      },
    );
}

describe('the example project', () => {
  test('names a project that is not a real one', () => {
    expect(PRODUCT.repo).toBe('acme/shop');
    expect(PRODUCT.name).toBe('Acme Shop');
  });

  test('runs the shop app from the staged project checkout', () => {
    const run = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        "import { cartTotal } from './src/shop.mjs'; console.log(cartTotal([125, 275]));",
      ],
      { cwd: PRODUCT_DIR, encoding: 'utf8' },
    );
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe('400');
  });

  test('starts the factory CLI for a project without self-hosted runners', () => {
    const root = testTempDir('example-project-hosted-ci-');
    const settings = parse(defaultProjectYaml());
    settings.runner.hosts = [];
    settings.ops.watchProbes = [];
    const checkout = projectFixture(join(root, 'product'), stringify(settings));
    const run = spawnSync(
      process.execPath,
      [join(import.meta.dirname, '../factory.ts'), 'status'],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH!,
          HOME: root,
          FACTORY_HOME: join(root, 'state'),
          FACTORY_PRODUCT_DIR: checkout,
          VITEST: '1',
        },
      },
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('Factory status at');
  });

  test('reports undeclared probes as healthy and still watches main CI', () => {
    const root = testTempDir('example-project-no-ops-');
    const settings = parse(defaultProjectYaml());
    settings.runner.hosts = [];
    settings.ops.scheduled = [];
    settings.ops.watchProbes = [];
    delete settings.product.health;
    delete settings.product.databases;
    delete settings.product.workflows.staging;
    delete settings.product.workflows.productionSmoke;
    delete settings.resetRecipes;
    const checkout = projectFixture(join(root, 'product'), stringify(settings));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const { repo, base, workflows } = settings.product;

    const refusedJob = {
      id: 154076534980,
      name: 'publish',
      conclusion: 'failure',
      started_at: '2026-12-17T12:50:09Z',
      completed_at: '2026-12-17T12:50:13Z',
      labels: ['ubuntu-24.04'],
      steps: [],
    };
    const push = {
      id: 5020,
      path: '.github/workflows/' + workflows.ci,
      event: 'push',
      head_branch: base,
      head_sha: 'a'.repeat(40),
      status: 'completed',
      conclusion: 'failure',
      created_at: '2026-12-17T12:40:00Z',
      updated_at: '2026-12-17T12:43:00Z',
    };
    const ciRuns = JSON.stringify({
      workflow_runs: [
        { ...push, id: 5017, created_at: '2026-12-17T11:00:00Z' },
        {
          ...push,
          id: 5019,
          created_at: '2026-12-17T12:00:00Z',
          conclusion: 'success',
        },
        push,
        // The Actions budget refused its only job (product issue 4952).
        { ...push, id: 5023, created_at: '2026-12-17T12:50:00Z' },
        { ...push, id: 5021, head_branch: 'topic' },
        { ...push, id: 5022, event: 'pull_request' },
      ],
    });
    writeFileSync(
      join(bin, 'gh'),
      [
        '#!/bin/sh',
        'case "$*" in',
        "  'api repos/" +
          repo +
          '/actions/workflows/' +
          workflows.ci +
          '/runs?branch=' +
          base +
          "&event=push&per_page=100') printf '%s' '" +
          ciRuns +
          "' ;;",
        "  'api repos/" +
          repo +
          "/actions/runs/5023/jobs?filter=latest&per_page=100&page=1') printf '%s' '" +
          JSON.stringify({ total_count: 1, jobs: [refusedJob] }) +
          "' ;;",
        "  'api repos/" +
          repo +
          '/check-runs/' +
          refusedJob.id +
          "/annotations?per_page=100') printf '%s' '" +
          JSON.stringify([
            {
              annotation_level: 'failure',
              message:
                'The job was not started because an Actions budget is preventing further use.',
            },
          ]) +
          "' ;;",
        '  *) exit 1 ;;',
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const run = factoryExample(root, checkout, bin);
    const collected = run('collect', '--only', 'actions,deploys');
    expect(collected.status, collected.stderr).toBe(0);
    expect(collected.stdout).toContain('actions: ok, 0 events, 0 calls');
    expect(collected.stdout).toContain('deploys: ok, 0 events, 0 calls');
    const status = run('status');
    expect(status.status, status.stderr).toBe(0);
    expect(status.stdout).toContain(
      'actions not declared, deploys not declared',
    );
    expect(status.stdout).not.toContain('stale:');
    const watch = run('watch', '--all', '--only', 'main-push-red');
    expect(watch.status, watch.stderr).toBe(0);
    expect(watch.stdout).toContain('ACTION main-push-red run:5020 failed 0');
    expect(watch.stderr).not.toMatch(/hook failed|Fleet readiness/);
    expect(watch.stdout).not.toMatch(
      /ACTION \S+ run:(5017|5019|5021|5022|5023)\b/,
    );
    expect(watch.stdout).toContain(
      'held in the Actions budget incident: main-push-red run:5023',
    );
    expect(
      JSON.parse(readFileSync(join(root, 'state/actions-budget.json'), 'utf8'))
        .incident,
    ).toMatchObject({ count: 1, held: ['main-push-red run:5023'] });
    const snapshot = JSON.parse(
      readFileSync(join(root, 'state/state.json'), 'utf8'),
    );
    expect(snapshot.deploymentSettings).toEqual({
      productionHealth: false,
      stagingHealth: false,
      productionSmoke: false,
      stagingWorkflow: false,
    });

    const truthModule = new URL('../dashboard/src/truth.ts', import.meta.url)
      .href;
    const script = [
      'import { gatherTruth } from ' + JSON.stringify(truthModule) + ';',
      'const truth = await gatherTruth(',
      '  async (command, args) => {',
      '    if (command === "git") return "";',
      '    if (args[0] === "api" && args[1].includes("/pulls?")) return "[]";',
      '    throw new Error("Unexpected deployment workflow query");',
      '  },',
      '  () => { throw new Error("Unexpected health request"); },',
      ');',
      'console.log(JSON.stringify(truth));',
    ].join('\n');
    const readTruth = (product: string) =>
      spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
        env: {
          PATH: process.env.PATH!,
          HOME: root,
          FACTORY_PRODUCT_DIR: product,
          FACTORY_HOME: join(root, 'state'),
        },
        encoding: 'utf8',
      });
    const truth = readTruth(checkout);
    expect(truth.status, truth.stderr).toBe(0);
    expect(JSON.parse(truth.stdout)).not.toHaveProperty('productionSha');
    expect(JSON.parse(truth.stdout)).not.toHaveProperty('stagingGate');
    expect(JSON.parse(truth.stdout)).not.toHaveProperty('smoke');

    settings.product.workflows.staging = 'staging.yml';
    const stagingOnly = projectFixture(
      join(root, 'staging-only'),
      stringify(settings),
    );
    const partialTruth = readTruth(stagingOnly);
    expect(partialTruth.status, partialTruth.stderr).toBe(0);
    expect(JSON.parse(partialTruth.stdout)).not.toHaveProperty('stagingGate');

    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n');
    const unreadable = run('watch', '--all', '--only', 'main-push-red');
    expect(unreadable.status).toBe(1);
    expect(unreadable.stderr).toContain('Main push CI could not be read');
    expect(unreadable.stdout.trim()).toBe('');
  });

  test('runs declared collector and watch hooks and surfaces a configured hook failure', () => {
    const root = testTempDir('example-project-with-ops-');
    const settings = parse(defaultProjectYaml());
    const actions = 'scripts/ops/watch/actions.ts';
    const deploys = 'scripts/ops/watch/deploys-and-health.ts';
    const push = 'scripts/ops/watch/push-and-nightly.ts';
    settings.ops.watchProbes = [
      { id: 'actions', source: 'product', entrypoint: actions },
      { id: 'deploys-and-health', source: 'product', entrypoint: deploys },
      { id: 'push-and-nightly', source: 'product', entrypoint: push },
    ];
    const checkout = projectFixture(join(root, 'product'), stringify(settings));
    mkdirSync(join(checkout, 'scripts/ops/watch'), { recursive: true });
    writeFileSync(
      join(checkout, actions),
      'console.log(JSON.stringify({ calls: 1, observations: [] }));',
    );
    writeFileSync(join(checkout, deploys), 'process.exitCode = 1;');
    writeFileSync(
      join(checkout, push),
      'console.log(JSON.stringify({ reachability: [], externalAnswered: true, staging: [], main: { lines: ["ACTION main-push-red run:123 failed 0 landings since the last green run: unknown"], failures: [] }, reviewGates: [], nightly: [] }));',
    );
    fixtureGit(checkout, 'add', 'scripts');
    fixtureGit(checkout, 'commit', '--quiet', '-m', 'Add example watch hooks');
    fixtureGit(checkout, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const run = factoryExample(root, checkout, bin);
    const collected = run('collect', '--only', 'actions,deploys');
    expect(collected.status, collected.stderr).toBe(0);
    expect(collected.stdout).toContain('actions: ok, 0 events, 1 calls');
    expect(collected.stdout).toContain(
      'deploys: NOT OK (deploys-and-health hook failed)',
    );
    const status = run('status');
    expect(status.stdout).toContain('stale: deploys failing');
    expect(status.stdout).not.toContain('deploys not declared');
    const watch = run('watch', '--push', '--only', 'main-push-red');
    expect(watch.status, watch.stderr).toBe(0);
    expect(watch.stdout).toContain('ACTION main-push-red run:123 failed 0');

    writeFileSync(join(checkout, push), 'process.exitCode = 1;');
    fixtureGit(checkout, 'add', push);
    fixtureGit(
      checkout,
      'commit',
      '--quiet',
      '-m',
      'Fail the declared push probe',
    );
    fixtureGit(checkout, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const failedWatch = run('watch', '--push', '--only', 'main-push-red');
    expect(failedWatch.status).toBe(1);
    expect(failedWatch.stderr.trim()).toBe('Push and nightly hook failed');
  });

  test('the scheduled collectors overlap independent reads and append in collector order', () => {
    const root = testTempDir('example-project-parallel-collect-');
    const settings = parse(defaultProjectYaml());
    const actions = 'scripts/ops/watch/actions.ts';
    settings.ops.watchProbes = [
      { id: 'actions', source: 'product', entrypoint: actions },
    ];
    const checkout = projectFixture(join(root, 'product'), stringify(settings));
    mkdirSync(join(checkout, 'scripts/ops/watch'), { recursive: true });
    // Each lane must start before the other finishes. A serial run cannot
    // satisfy both waits. The hook and gh only touch this scratch home.
    writeFileSync(
      join(checkout, actions),
      `
      import { existsSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const home = process.argv[2];
      writeFileSync(join(home, 'actions-started'), '');
      if (process.env.FACTORY_TICK_PROFILE) process.exit(1);
      if (process.env.FACTORY_TICK_ACCOUNTING) process.exit(1);
      if (!existsSync(join(home, 'collect.lock'))) process.exit(1);
      const deadline = Date.now() + 15000;
      while (!existsSync(join(home, 'backlog-started')) && Date.now() < deadline)
        await new Promise(resolve => setTimeout(resolve, 25));
      if (!existsSync(join(home, 'backlog-started'))) process.exit(1);
      console.log(JSON.stringify({ calls: 0, observations: [{subject: 'gate:123', state: 'running', fields: {}}] }));
    `,
    );
    fixtureGit(checkout, 'add', 'scripts');
    fixtureGit(
      checkout,
      'commit',
      '--quiet',
      '-m',
      'Add example collector hook',
    );
    fixtureGit(checkout, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const bin = join(root, 'bin');
    mkdirSync(bin);
    standIn(
      join(bin, 'gh'),
      `#!/bin/sh
      case "$2" in
        rate_limit) echo '{"resources":{"core":{"limit":5000,"remaining":5000}}}';;
        *'issues?state=open&'*)
          touch "$FACTORY_HOME/backlog-started"
          for i in $(seq 1 300); do
            if [ -f "$FACTORY_HOME/actions-started" ]; then
              echo '[{"number":5,"title":"Work","labels":[{"name":"role:platform"}],"body":""}]'
              exit 0
            fi
            sleep 0.05
          done
          exit 1 ;;
        *) exit 1 ;;
      esac
    `,
    );
    const home = join(root, 'state');
    // Exercise a normal pass with the initial repository read already recorded.
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, 'events.jsonl'),
      JSON.stringify({
        v: 1,
        ts: '2025-01-01T00:00:00Z',
        by: 'collector:repository',
        op: 'repository',
        subject: 'collector:repository',
        fields: { id: 105, slug: PRODUCT.repo },
      }) + '\n',
    );
    const accounting = join(root, 'accounting');
    const fd = openSync(accounting, 'wx', 0o600);
    const collected = spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, '../factory.ts'),
        'collect',
        '--only',
        'actions,backlog',
      ],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe', fd],
        env: {
          PATH: bin + ':' + process.env.PATH!,
          HOME: root,
          FACTORY_HOME: home,
          FACTORY_PRODUCT_DIR: checkout,
          FACTORY_TICK_PARALLEL: '1',
          FACTORY_TICK_PROFILE: '1',
          FACTORY_TICK_ACCOUNTING: '1',
          VITEST: '1',
        },
      },
    );
    closeSync(fd);
    expect(collected.status, collected.stderr).toBe(0);
    expect(collected.stdout).toContain('actions: ok, 1 events, 0 calls');
    expect(collected.stdout).toContain('backlog: ok, 1 events, 2 calls');
    expect(collected.stdout).toMatch(
      /collector backlog: \d+ ms, 2 gh commands, 0 delegated calls/,
    );
    expect(existsSync(join(home, 'collect.lock'))).toBe(false);
    expect(readFileSync(accounting, 'utf8')).toBe('gh 2\n');
    const events = readFileSync(join(home, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(
      events.filter(({ op }) => op === 'set').map(({ subject }) => subject),
    ).toEqual(['gate:123', 'issue:5']);
  });

  test('a hook error can report a profile-shaped diagnostic but cannot write accounting records', () => {
    const root = testTempDir('example-project-collect-accounting-');
    const settings = parse(defaultProjectYaml());
    const actions = 'scripts/ops/watch/actions.ts';
    settings.ops.watchProbes = [
      { id: 'actions', source: 'product', entrypoint: actions },
    ];
    const checkout = projectFixture(join(root, 'product'), stringify(settings));
    const diagnostic =
      '2026-12-18T00:00:00.000Z tick profile command: 10000000000 commands, 10000000000 gh commands, spoofed diagnostic';
    mkdirSync(join(checkout, 'scripts/ops/watch'), { recursive: true });
    writeFileSync(
      join(checkout, actions),
      `
      import { fstatSync, statSync } from 'node:fs';
      if (process.env.FACTORY_TICK_ACCOUNTING || process.env.FACTORY_TICK_PROFILE) process.exit(1);
      let inherited;
      try { inherited = fstatSync(3); } catch {}
      const accounting = statSync(process.env.FACTORY_TEST_ACCOUNT_FILE);
      if (inherited?.dev === accounting.dev && inherited.ino === accounting.ino) process.exit(1);
      console.log(JSON.stringify({calls: 0, error: 'hook failure\\n' + ${JSON.stringify(diagnostic)}}));
    `,
    );
    fixtureGit(checkout, 'add', 'scripts');
    fixtureGit(
      checkout,
      'commit',
      '--quiet',
      '-m',
      'Add diagnostic collector hook',
    );
    fixtureGit(checkout, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const accounting = join(root, 'accounting');
    const fd = openSync(accounting, 'wx', 0o600);
    const result = spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, '../factory.ts'),
        'collect',
        '--only',
        'actions',
      ],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe', fd],
        env: {
          PATH: process.env.PATH,
          HOME: root,
          FACTORY_HOME: join(root, 'state'),
          FACTORY_PRODUCT_DIR: checkout,
          FACTORY_TICK_PARALLEL: '1',
          FACTORY_TICK_PROFILE: '1',
          FACTORY_TICK_ACCOUNTING: '1',
          FACTORY_TEST_ACCOUNT_FILE: accounting,
          VITEST: '1',
        },
      },
    );
    closeSync(fd);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(diagnostic);
    expect(readFileSync(accounting, 'utf8')).toBe('gh 0\n');
  });

  test('a crashed lane leaves failed heartbeats and a moved config is observed by the parent', () => {
    const root = testTempDir('example-project-collect-guards-');
    const checkout = projectFixture(join(root, 'product'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    standIn(
      join(bin, 'gh'),
      `#!/bin/sh
case "$2" in
  rate_limit) echo '{"resources":{"core":{"limit":5000,"remaining":5000}}}';;
  *'issues?state=open&'*) echo '[{"number":5,"title":"Work","labels":[{"name":"role:platform"}],"body":""}]';;
  *) exit 1;;
esac
`,
    );
    const script = `
      import { collectParallel, runLane } from ${JSON.stringify(new URL('../collect-parallel.ts', import.meta.url).href)};
      import { COLLECT_LANES } from ${JSON.stringify(new URL('../collect-lanes.ts', import.meta.url).href)};
      import { factoryPaths } from ${JSON.stringify(new URL('../log.ts', import.meta.url).href)};
      import { tickMetrics } from ${JSON.stringify(new URL('../tick-metrics.ts', import.meta.url).href)};
      const observations = await collectParallel(COLLECT_LANES.flat().filter(c => ['actions', 'deploys', 'backlog'].includes(c.name)), {paths: factoryPaths()}, async input => {
        if (input.names.includes('actions')) {
          const result = await runLane({...input, names: ['unknown']});
          if (result !== undefined) throw Error('unknown lane did not fail');
          return result;
        }
        const result = await runLane({...input, configCommit: 'moved'});
        if (!result?.moved || result.observed.length) throw Error('moved config was observed');
        const settingsMoved = await runLane({...input, config: {...input.config, dashboardName: 'Changed worker settings'}});
        if (!settingsMoved?.moved || settingsMoved.observed.length) throw Error('changed settings were observed');
        return result;
      });
      if (tickMetrics().commands !== 0) throw Error('unprofiled parent counted runner calls');
      console.log(JSON.stringify(observations));
    `;
    const home = join(root, 'state');
    mkdirSync(home);
    const driver = join(root, 'guard-driver.mjs');
    writeFileSync(driver, script);
    const result = spawnSync(process.execPath, [driver], {
      encoding: 'utf8',
      env: {
        PATH: bin + ':' + process.env.PATH!,
        HOME: root,
        FACTORY_HOME: home,
        FACTORY_PRODUCT_DIR: checkout,
        VITEST: '1',
      },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject([
      {
        name: 'actions',
        ok: false,
        error: 'collector worker failed',
        events: 0,
      },
      {
        name: 'deploys',
        ok: false,
        error: 'collector worker failed',
        events: 0,
      },
      { name: 'backlog', ok: true, events: 1, calls: 2 },
    ]);
    const events = readFileSync(join(home, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(events.map(({ subject }) => subject)).toEqual([
      'collector:actions',
      'collector:deploys',
      'issue:5',
      'collector:backlog',
    ]);
    expect(events[0].fields).toMatchObject({
      ok: false,
      error: 'collector worker failed',
    });
    expect(events[1].fields).toMatchObject({
      ok: false,
      error: 'collector worker failed',
    });
  });

  test.each([
    ['staging-reset', 'workflow'],
    ['reset-end', 'database'],
    ['lock', 'recipes'],
    ['staging-reset', 'worker package'],
  ])('%s refuses when the declared reset hook lacks %s', (verb, missing) => {
    const root = testTempDir('example-project-incomplete-reset-');
    const settings = parse(defaultProjectYaml());
    expect(settings.ops.scheduled).toContainEqual(
      expect.objectContaining({ id: 'staging-resets' }),
    );
    if (missing === 'workflow') delete settings.product.workflows.staging;
    if (missing === 'database') delete settings.product.databases;
    if (missing === 'recipes') delete settings.resetRecipes;
    if (missing === 'worker package') delete settings.product.workerPackage;
    const product = projectFixture(join(root, 'product'), stringify(settings));
    const result = factoryExample(root, product, join(root, 'bin'))(verb);
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe(
      'Staging reset requires a staging workflow, database, worker package and reset recipes',
    );
  });

  test('its plans command lists the milestones, epics, tasks and criteria of its plan file', () => {
    const [plan] = readPlans(join(PRODUCT_DIR, PRODUCT.plansDir));
    const tasks = plan!.milestones.flatMap((milestone) =>
      milestone.epics.flatMap((epic) => epic.tasks),
    );
    expect(plan!.milestones.map(({ code }) => code)).toEqual(['0', '2a', '2b']);
    expect(tasks.map(({ id }) => id)).toEqual([
      '0-INF-03',
      '2a-E1-01',
      '2b-E3-04',
      '2b-E4-15',
    ]);
    expect(
      tasks.flatMap(({ acceptance }) => acceptance.map(({ id }) => id)),
    ).toEqual([
      '0-INF-03.AC1',
      '0-INF-03.AC2',
      '0-INF-03.AC3',
      '2a-E1-01.AC1',
      '2a-E1-01.AC2',
      '2b-E3-04.AC1',
      '2b-E3-04.AC2',
      '2b-E4-15.AC1',
      '2b-E4-15.AC2',
      '2b-E4-15.AC3',
    ]);
  });

  test('its guarded-paths command guards the CI, ops and project settings paths only', () => {
    expect(guardedPaths(['.github/workflows/ci.yml'])).toBe(true);
    expect(guardedPaths(['.factory/project.yml'])).toBe(true);
    expect(guardedPaths(['scripts/ops/release.sh'])).toBe(true);
    expect(guardedPaths(['src/shop.ts', 'docs/plans/example.json'])).toBe(
      false,
    );
    expect(guardedPaths(['src/shop.ts', 'scripts/ci/check.ts'])).toBe(true);
  });

  test('its staging-budget command says there is no budget', () => {
    expect(stagingBudget()).toBeNull();
  });

  test('its operator command is the one the release wrapper runs', () => {
    const home = testTempDir('example-project-home-');
    const run = (...args: string[]) =>
      spawnSync(
        'bash',
        [join(import.meta.dirname, '../../program/release.sh'), ...args],
        {
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH!,
            HOME: home,
            FACTORY_HOME: join(home, 'factory'),
            FACTORY_PRODUCT_DIR: PRODUCT_DIR,
          },
        },
      );
    const plan = run('plan', 'abc', '--name', 'x');
    expect(plan.status).toBe(0);
    expect(plan.stderr).toContain('nothing to release');
    const usage = run();
    expect(usage.status).toBe(2);
    expect(usage.stderr).toContain('usage: release.sh');
  });
});

describe('the setup that stages the example project', () => {
  const git = (directory: string, ...args: string[]) =>
    execFileSync('git', ['-C', directory, ...args], {
      encoding: 'utf8',
      env: gitEnvironment(),
    }).trim();

  const staged = (env: Record<string, string | undefined>) => {
    const saved = { ...process.env };
    try {
      Object.assign(process.env, env);
      for (const [name, value] of Object.entries(env))
        if (value === undefined) delete process.env[name];
      setup();
      return process.env.FACTORY_PRODUCT_DIR!;
    } finally {
      for (const name of Object.keys(process.env))
        if (!(name in saved)) delete process.env[name];
      Object.assign(process.env, saved);
    }
  };

  test('ignores a project the environment names, so a test never runs a real project', () => {
    const real = testTempDir('example-project-real-');
    writeFileSync(join(real, 'marker'), 'a real project');
    const checkout = staged({
      FACTORY_PRODUCT_DIR: real,
    });
    expect(checkout).not.toBe(real);
    expect(existsSync(join(checkout, 'marker'))).toBe(false);
    expect(existsSync(join(checkout, '.factory/project.yml'))).toBe(true);
    expect(dirname(checkout)).toBe(tmpdir());
  });

  test('stages a new checkout every time', () => {
    expect(staged({})).not.toBe(staged({}));
  });

  test('touches no repository that Git variables of the caller name', () => {
    // As when a Git hook or a rebase --exec runs the tests.
    const other = testTempDir('example-project-other-');
    git(other, 'init', '--quiet', '--initial-branch=main');
    const before = git(other, 'for-each-ref');
    const checkout = staged({
      GIT_DIR: join(other, '.git'),
      GIT_WORK_TREE: other,
      GIT_INDEX_FILE: join(other, '.git', 'index'),
    });
    expect(git(other, 'for-each-ref')).toBe(before);
    expect(git(other, 'status', '--porcelain')).toBe('');
    expect(git(checkout, 'rev-parse', '--abbrev-ref', 'origin/HEAD')).toBe(
      'origin/main',
    );
    expect(git(checkout, 'rev-parse', '--show-toplevel')).toBe(
      realpathSync(checkout),
    );
  });
});

describe('the Vitest configuration', () => {
  type Project = {
    test: {
      name: string;
      include: string[];
      exclude?: string[];
      sequence?: { groupOrder: number };
      globalSetup?: string[];
    };
  };
  const configured = async (contract: boolean) => {
    const saved = process.env.FACTORY_CONTRACT;
    if (contract) process.env.FACTORY_CONTRACT = '1';
    else delete process.env.FACTORY_CONTRACT;
    try {
      vi.resetModules();
      const config = (await import('../../../vitest.config.ts')) as {
        default: { test: { globalSetup: string[]; projects: Project[] } };
      };
      return config.default.test;
    } finally {
      if (saved === undefined) delete process.env.FACTORY_CONTRACT;
      else process.env.FACTORY_CONTRACT = saved;
    }
  };

  const projects = async (contract: boolean) =>
    (await configured(contract)).projects.map(({ test }) => test);

  const names = async (contract: boolean) =>
    (await projects(contract)).map(({ name }) => name);

  test('runs the hermetic set alone, so it never shares a process with a real project', async () => {
    expect(await names(false)).toEqual(['factory', 'factory-clock-bounded']);
  });

  test('runs the contract set alone when asked', async () => {
    expect(await names(true)).toEqual(['contract']);
  });

  test('runs the clock-bounded files by themselves, after every other file', async () => {
    const [rest, bounded] = await projects(false);
    expect(bounded!.include).toEqual([
      'scripts/factory/test/app-release.test.ts',
      'scripts/factory/test/update.test.ts',
    ]);
    for (const file of bounded!.include) {
      expect(existsSync(join(import.meta.dirname, '../../..', file))).toBe(
        true,
      );
      expect(rest!.exclude).toContain(file);
    }
    expect(bounded!.sequence!.groupOrder).toBeGreaterThan(
      rest!.sequence!.groupOrder,
    );
  });

  test.each([
    ['hermetic', false, 'example-project'],
    ['contract', true, 'contract-project'],
  ])('sets up the %s run once, not once per project', async (...row) => {
    const [, contract, project] = row;
    expect((await configured(contract)).globalSetup).toEqual([
      './scripts/testing/temp-run.ts',
      `./scripts/testing/${project}.ts`,
    ]);
    for (const { globalSetup } of await projects(contract))
      expect(globalSetup).toBeUndefined();
  });

  test('leaves nothing in TMPDIR when a run of both projects exits early', () => {
    const work = testTempDir('example-project-run-');
    const temporary = testTempDir('example-project-tmp-');
    const seen = join(work, 'run-folder');
    const reporter = join(work, 'reporter.mjs');
    // Exits before Vitest closes, so only the run guard's exit handlers clean.
    writeFileSync(
      reporter,
      `import { writeFileSync } from 'node:fs';
export default class {
  onTestRunEnd() {
    writeFileSync(${JSON.stringify(seen)}, process.env.TMPDIR);
    process.exit(7);
  }
}
`,
    );
    const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: temporary };
    delete env.FACTORY_CONTRACT;
    const vitest = dirname(
      createRequire(import.meta.url).resolve('vitest/package.json'),
    );
    const run = spawnSync(
      process.execPath,
      [
        join(vitest, 'vitest.mjs'),
        'run',
        `--reporter=${reporter}`,
        // One file of each project, with every test skipped.
        'scripts/factory/test/log.test.ts',
        'scripts/factory/test/update.test.ts',
        '--testNamePattern=no such test',
      ],
      { cwd: join(import.meta.dirname, '../../..'), env, encoding: 'utf8' },
    );
    expect(run.status, run.stdout + run.stderr).toBe(7);
    // One run folder, directly in TMPDIR: not one nested in another.
    const folder = readFileSync(seen, 'utf8');
    expect(basename(folder)).toMatch(/^factory-run-/);
    expect(basename(dirname(folder))).toBe(basename(temporary));
    expect(
      readdirSync(temporary).filter((name) => name !== 'node-compile-cache'),
    ).toEqual([]);
  });
});
