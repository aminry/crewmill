import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  defaultProjectYaml,
  fixtureGit,
  projectFixture,
} from './project-fixture.ts';
import {
  BUDGET_KINDS,
  EVIDENCE_KINDS,
  watchOperations,
  watchSettings,
  type WatchEvidence,
} from '../watch-operations.ts';

// A watch pass with `--only` runs a probe only when it keeps one of the
// probe's kinds (issue 142): the push-and-nightly hook costs a process, its
// checkout check and the project's GitHub reads, all thrown away otherwise.

const cli = join(import.meta.dirname, '..', 'factory.ts');

/** A project whose push, hardware and own probes, `gh` and `launchctl` note each call. */
function factory(
  freeTenths?: number,
  production = false,
  runtimeSchedules?: Record<string, number>,
) {
  const home = testTempDir('watch-only-probes-');
  const preload: string[] = [];
  if (freeTenths !== undefined) {
    const probe = join(home, 'disk.mjs');
    writeFileSync(
      probe,
      `import fs from 'node:fs';
fs.statfsSync = () => ({ bavail: ${freeTenths}, blocks: 1000 });
`,
    );
    preload.push('--import', probe);
  }
  const product = join(home, 'product');
  const config = parse(defaultProjectYaml()) as {
    factoryJobPrefix: string;
    product: { health?: Record<string, string> };
    ops: {
      runtimeSchedules?: Record<string, number>;
      scheduled: unknown[];
      watchProbes: unknown[];
    };
  };
  const logs = {
    push: join(home, 'push-calls'),
    hardware: join(home, 'hardware-calls'),
    stock: join(home, 'stock-calls'),
    gh: join(home, 'gh-calls'),
    launchctl: join(home, 'launchctl-calls'),
  };
  const ghMode = join(home, 'gh-mode');
  config.ops = {
    ...(runtimeSchedules ? { runtimeSchedules } : {}),
    scheduled: [],
    watchProbes: [
      {
        id: 'push-and-nightly',
        source: 'product',
        entrypoint: 'scripts/ops/push.ts',
      },
      {
        id: 'hardware',
        source: 'product',
        entrypoint: 'scripts/ops/hardware.ts',
      },
      {
        id: 'stock-alerts',
        source: 'product',
        entrypoint: 'scripts/ops/stock.ts',
        alerts: [{ kind: 'stock-low', to: 'lead', everyMin: 1440 }],
      },
    ],
  };
  const note = (file: string) =>
    `require('node:fs').appendFileSync(${JSON.stringify(file)}, JSON.stringify(process.argv.slice(2)) + '\\n');`;
  mkdirSync(join(product, 'scripts', 'ops'), { recursive: true });
  writeFileSync(
    join(product, 'scripts', 'ops', 'push.ts'),
    `${note(logs.push)}
console.log(JSON.stringify({ reachability: [], externalAnswered: true, staging: [], main: { lines: [], failures: [] }, reviewGates: [], nightly: [] }));
`,
  );
  writeFileSync(
    join(product, 'scripts', 'ops', 'hardware.ts'),
    note(logs.hardware),
  );
  writeFileSync(join(product, 'scripts', 'ops', 'stock.ts'), note(logs.stock));
  projectFixture(product, stringify(config));
  fixtureGit(product, 'add', 'scripts');
  fixtureGit(product, 'commit', '--quiet', '-m', 'Recording probes');
  fixtureGit(product, 'update-ref', 'refs/remotes/origin/main', 'HEAD');

  // One factory job, so a pass that reads the jobs asks launchctl.
  const agents = join(home, 'Library', 'LaunchAgents');
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, `${config.factoryJobPrefix}collect.plist`), '');
  const bin = join(home, 'bin');
  mkdirSync(bin);
  standIn(
    join(bin, 'paseo'),
    `#!${process.execPath}
if (process.argv.slice(2).join(' ') !== 'schedule ls --all --json') process.exit(1);
if (require('node:fs').existsSync(${JSON.stringify(join(home, 'missing-runtime'))})) process.exit(2);
console.log(JSON.stringify([{name:'checks', status:'completed',lastRunAt:'2025-01-01T00:00:00Z'}]));
`,
  );
  // The REST limit is under the alert share; any other read is refused.
  const reset = Math.floor(Date.parse('2026-12-25T14:05:00Z') / 1000);
  standIn(
    join(bin, 'gh'),
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logs.gh)}, args.join(' ') + '\\n');
const down = fs.existsSync(${JSON.stringify(ghMode)});
if (!down && args.join(' ') === 'api rate_limit') {
  console.log(JSON.stringify({ resources: {
    core: { limit: 5000, remaining: 500, reset: ${reset} },
    graphql: { limit: 5000, remaining: 5000, reset: ${reset} },
  } }));
} else process.exit(1);
`,
  );
  standIn(
    join(bin, 'launchctl'),
    `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(logs.launchctl)}, process.argv.slice(2).join(' ') + '\\n');
process.exit(1);
`,
  );
  const read = (file: string) =>
    existsSync(file)
      ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
      : [];
  const calls = () =>
    Object.fromEntries(
      Object.entries(logs).map(([name, file]) => [name, read(file)]),
    ) as Record<keyof typeof logs, string[]>;
  return {
    home,
    healthUrls: Object.values(config.product.health ?? {}).map(
      (url) => `https://${new URL(url).hostname}/api/health`,
    ),
    githubDown: () => writeFileSync(ghMode, 'down'),
    watch: (...args: string[]) => {
      for (const file of Object.values(logs))
        writeFileSync(file, '', { flag: 'w' });
      const result = spawnSync(
        process.execPath,
        ['--experimental-strip-types', ...preload, cli, 'watch', ...args],
        {
          encoding: 'utf8',
          env: {
            PATH: bin + delimiter + process.env.PATH,
            HOME: home,
            TMPDIR: process.env.TMPDIR,
            ...(production ? { CREWMILL_TEST_WATCH: '0' } : {}),
            FACTORY_HOME: home,
            FACTORY_DATA: home,
            FACTORY_PRODUCT_DIR: product,
            FACTORY_SCRATCH: join(home, 'scratch'),
            // The jobs are launchd agents here on any system.
            FACTORY_SCHEDULER: 'launchd',
          },
          timeout: 25_000,
        },
      );
      return { ...result, calls: calls() };
    },
  };
}

test('the notifying watch retains the disk receipt while waiting and clears it only on recovery', () => {
  const f = factory(90, true);
  const sent = join(f.home, 'watch-notified.json');
  const key = 'disk-low factory:disk floor-5%';
  const before = { [key]: new Date().toISOString() };
  writeFileSync(sent, JSON.stringify(before));
  const watch = () => f.watch('--all', '--only', 'disk-low', '--notify');
  const pending = watch();
  expect(pending.status, pending.stderr).toBe(0);
  expect(existsSync(join(f.home, 'disk-low-since'))).toBe(true);
  expect(JSON.parse(readFileSync(sent, 'utf8'))).toEqual(before);
  writeFileSync(
    join(f.home, 'disk.mjs'),
    "import fs from 'node:fs';fs.statfsSync=()=>({bavail:110,blocks:1000});",
  );
  const healthy = watch();
  expect(healthy.status, healthy.stderr).toBe(0);
  expect(existsSync(join(f.home, 'disk-low-since'))).toBe(false);
  expect(JSON.parse(readFileSync(sent, 'utf8'))).not.toHaveProperty(key);
});

test('a reviewed schedule reaches the runtime through the watch command', () => {
  const f = factory(undefined, false, { checks: 120 });
  const result = f.watch('--push', '--only', 'schedule-missing');
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('schedule:checks stale');
  expect(result.stdout).toContain('2025-01-01T00:00:00.000Z');
  expect(result.calls.launchctl).toEqual([]);
});

test('a failed schedule list and a corrupt sweep leave other probes and prior send marks intact', () => {
  const f = factory(undefined, false, { checks: 120 });
  const receipts = join(f.home, 'watch-notified.json');
  const state = join(f.home, 'watch-schedules.json');
  const sent = {
    'schedule-missing schedule:checks stale': new Date().toISOString(),
    'disk-falling factory:disk falling': new Date().toISOString(),
    'sweep-week factory:sweeps 1': new Date().toISOString(),
  };
  writeFileSync(receipts, JSON.stringify(sent));
  writeFileSync(state, '[]');
  writeFileSync(join(f.home, 'missing-runtime'), '');
  writeFileSync(join(f.home, 'scratch-passes.json'), '[null]');
  const result = f.watch(
    '--push',
    '--only',
    'schedule-missing,disk-falling,sweep-week,job-failing',
    '--notify',
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain('could not check runtime schedules');
  expect(result.stderr).toContain('could not read sweep reports');
  const history = f.watch('--push', '--only', 'watch-history-unreadable');
  expect(history.stdout).toContain('watch-history-unreadable factory:sweeps');
  expect(history.stdout).not.toContain('factory:schedules');
  writeFileSync(state, '{');
  expect(
    f.watch('--push', '--only', 'watch-history-unreadable').stdout,
  ).toContain('watch-history-unreadable factory:schedules');
  expect(result.calls.launchctl.length).toBeGreaterThan(0);
  expect(readFileSync(state, 'utf8')).toEqual('{');
  expect(JSON.parse(readFileSync(receipts, 'utf8'))).toMatchObject(sent);
});

const QUOTA_LINE = 'ACTION quota-low quota:github-rest resets-1405Z 10';

test('a pass that keeps any one push-and-nightly kind asks the hook and keeps its line', () => {
  const failure = {
    conclusion: 'failure',
    databaseId: 6,
    headSha: 'a'.repeat(40),
    updatedAt: '2026-12-25T13:00:00Z',
    latest: true,
  };
  const evidence = {
    reachability: ['INCIDENT health-not-ok env:production not-ok 0'],
    externalAnswered: true,
    staging: ['ACTION staging-push-red run:5 failed 0'],
    main: {
      lines: [
        'ACTION main-push-red run:6 failed 0 landings since the last green run: unknown',
      ],
      failures: [failure],
    },
    reviewGates: ['ACTION review-gates-red run:7 failed 0'],
    nightly: [
      'ACTION nightly-red run:8 failed 0',
      'ACTION nightly-missing run:8 stale 30',
      'ACTION nightly-unreadable workflow:ci stale 5',
      'ACTION nightly-new-failure job:browser-suite red 0',
    ],
  } satisfies WatchEvidence;
  const fromHook = [
    ...evidence.reachability,
    'INCIDENT ci-host-unreachable host:ci down 0',
    ...evidence.staging,
    ...evidence.main.lines,
    ...evidence.reviewGates,
    ...evidence.nightly,
    // The revert of the failed push, the budget incident and the rate-limit burst.
    'ACTION main-revert run:6 reverted 0',
    'INCIDENT actions-budget factory:actions blocked 0',
    'ACTION review-gates-rate-limit github:installation-403 open 2 review-gates-red alerts held since 2026-12-25T13:00:00.000Z, cause installation-http-403-rate-limit',
  ];
  const kindOf = (line: string) => line.split(' ')[1]!;
  expect([...new Set(fromHook.map(kindOf))].sort()).toEqual(
    [...EVIDENCE_KINDS].sort(),
  );
  for (const line of fromHook) {
    const kind = kindOf(line);
    const asked: boolean[] = [];
    const commands: string[] = [];
    const { lines } = watchOperations(
      (command, args) => {
        commands.push([command, ...args].join(' '));
        return { code: 1, stdout: '', stderr: '' };
      },
      { now: new Date('2026-12-25T13:05:00Z'), stateFile: '/none/watch' },
      {
        kinds: new Set([kind]),
        fallback: () => ['ACTION main-revert run:6 reverted 0'],
        budget: {
          hold: () => false,
          lines: () => ['INCIDENT actions-budget factory:actions blocked 0'],
        },
        rateLimit: {
          hold: () => false,
          lines: () => [
            'ACTION review-gates-rate-limit github:installation-403 open 2 review-gates-red alerts held since 2026-12-25T13:00:00.000Z, cause installation-http-403-rate-limit',
          ],
        },
      },
      (_state, reachability) => {
        asked.push(reachability);
        return kind === 'ci-host-unreachable'
          ? { ...evidence, reachability: [line] }
          : evidence;
      },
      () => [],
    );
    expect(asked, kind).toEqual([
      kind === 'health-not-ok' || kind === 'ci-host-unreachable',
    ]);
    expect(lines, kind).toContain(line);
    // The quota is read only for its own kind.
    expect(commands, kind).toEqual([]);
  }
});

test('a --push pass without --only asks the hook for its push runs, not reachability', () => {
  const asked: boolean[] = [];
  watchOperations(
    () => ({ code: 1, stdout: '', stderr: '' }),
    { now: new Date('2026-12-25T13:05:00Z'), stateFile: '/none/watch' },
    {},
    (_state, reachability) => {
      asked.push(reachability);
      return undefined;
    },
    () => [],
  );
  expect(asked).toEqual([false]);
});

/** One pass of `watchOperations` with every probe a spy. */
function spiedPass(
  options: { all?: boolean; kinds?: ReadonlySet<string> },
  evidence: WatchEvidence | null | undefined = undefined,
  rateLimit = { code: 1, stdout: '', stderr: '' },
) {
  const called: string[] = [];
  const result = watchOperations(
    (command, args) => {
      called.push([command, ...args].join(' '));
      return rateLimit;
    },
    { now: new Date('2026-12-25T13:05:00Z'), stateFile: '/none/watch' },
    {
      ...options,
      hardware: (online, urls = []) => {
        called.push(`hardware ${online} ${urls.length}`);
        return [];
      },
      budget: {
        hold: () => {
          called.push('budget hold');
          return false;
        },
        lines: () => {
          called.push('budget lines');
          return [];
        },
      },
    },
    () => {
      called.push('hook');
      return evidence;
    },
    () => {
      called.push('bypass');
      return [];
    },
  );
  return { called, result };
}

test('a child inheriting the Vitest environment uses the worker host readings', () => {
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `import fs from 'node:fs';
import { hostReadings, freeDiskPercent } from './scripts/factory/host-readings.ts';
fs.statfsSync = () => ({ bavail: 49, blocks: 1000 });
console.log(JSON.stringify([hostReadings('.'), freeDiskPercent('.')]));
`,
    ],
    { encoding: 'utf8' },
  );
  expect(child.status, child.stderr).toBe(0);
  expect(JSON.parse(child.stdout)).toEqual([
    { cpu: 0, memory: 50, free: 50 },
    50,
  ]);
});

test.each([9.9, 4.9])(
  'only the production watch reports %d percent free',
  (free) => {
    const args = ['--all', '--only', 'disk-low'];
    const fixture = factory(free * 10).watch(...args);
    expect(fixture.status, fixture.stderr).toBe(0);
    expect(fixture.stdout.trim()).toBe('OK');

    const production = factory(free * 10, true).watch(...args);
    expect(production.status, production.stderr).toBe(0);
    expect(production.stdout).toContain('ACTION disk-low factory:disk');
    expect(production.stdout).toContain(`${free.toFixed(2)}% free`);
  },
);

test('--all --only reads the merge bypass and the budget only for their kinds', () => {
  const quiet = {
    reachability: [],
    externalAnswered: true,
    staging: [],
    main: {
      lines: [
        'ACTION main-push-red run:6 failed 0 landings since the last green run: unknown',
      ],
      failures: [],
    },
    reviewGates: [],
    nightly: [],
  } satisfies WatchEvidence;
  expect(
    spiedPass({ all: true, kinds: new Set(['quota-low']) }, quiet).called,
  ).toEqual(['gh api rate_limit']);
  for (const kind of ['merge-bypass', 'merge-bypass-unreadable'])
    expect(
      spiedPass({ all: true, kinds: new Set([kind]) }, quiet).called,
    ).toEqual(['bypass']);
  for (const kind of BUDGET_KINDS) {
    const { called } = spiedPass({ all: true, kinds: new Set([kind]) }, quiet);
    expect(called, kind).toContain('budget lines');
    expect(called, kind).toContain('budget hold');
  }
  // Without --only, --all reads every one of them.
  expect(spiedPass({ all: true }, quiet).called).toEqual([
    'hook',
    'budget hold',
    'gh api rate_limit',
    'budget lines',
    'bypass',
    'hardware true 0',
  ]);
});

test("a --push hardware pass whose hook failed takes GitHub's answer for whether this Mac is online", () => {
  const kinds = new Set(['main-push-red', 'hw-psu-ac']);
  // The probe checks the product's health itself: the hook did not.
  const urls = Object.keys(watchSettings.health ?? {}).length;
  const up = spiedPass({ kinds }, null, { code: 0, stdout: '{}', stderr: '' });
  expect(up.result.error).toBe('Push and nightly hook failed');
  expect(up.called).toContain('gh api rate_limit');
  expect(up.called.filter((call) => call.startsWith('hardware'))).toEqual([
    `hardware true ${urls}`,
  ]);
  const down = spiedPass({ kinds }, null);
  expect(down.called.filter((call) => call.startsWith('hardware'))).toEqual([
    `hardware false ${urls}`,
  ]);
});

test('--push --only quota-low reads the quota and nothing else', () => {
  const f = factory();
  const pass = f.watch('--push', '--only', 'quota-low');
  expect(pass.status, pass.stderr).toBe(0);
  expect(pass.stdout.trim().split('\n')).toEqual([QUOTA_LINE]);
  expect(pass.calls).toEqual({
    push: [],
    hardware: [],
    stock: [],
    gh: ['api rate_limit'],
    launchctl: [],
  });
}, 60_000);

test('--push --only for hardware kinds skips the push hook and asks GitHub whether this Mac is online', () => {
  const f = factory();
  const pass = f.watch('--push', '--only', 'hw-psu-ac,hw-psu-state');
  expect(pass.status, pass.stderr).toBe(0);
  expect(pass.stdout).toBe('');
  expect(pass.calls.push).toEqual([]);
  expect(pass.calls.stock).toEqual([]);
  expect(pass.calls.gh).toEqual(['api rate_limit']);
  expect(pass.calls.hardware).toHaveLength(1);
  // The rate limit read answered, so something else answered in this run,
  // and the probe checks the product's health itself.
  const args = JSON.parse(pass.calls.hardware[0]!) as string[];
  expect(args.slice(3)).toEqual(['watch', 'false', 'true', ...f.healthUrls]);

  // GitHub does not answer: the probe is told so, and still runs.
  f.githubDown();
  const offline = f.watch('--push', '--only', 'hw-psu-ac');
  expect(offline.status, offline.stderr).toBe(0);
  expect(offline.calls.push).toEqual([]);
  const down = JSON.parse(offline.calls.hardware[0]!) as string[];
  expect(down.slice(3)).toEqual(['watch', 'false', 'false', ...f.healthUrls]);
}, 60_000);

test('--push --only for a declared kind runs only its probe', () => {
  const f = factory();
  const pass = f.watch('--push', '--only', 'stock-low');
  expect(pass.status, pass.stderr).toBe(0);
  expect(pass.stdout).toBe('');
  expect(pass.calls.push).toEqual([]);
  expect(pass.calls.hardware).toEqual([]);
  expect(pass.calls.stock).toHaveLength(1);
  expect(pass.calls.gh).toEqual([]);
  expect(pass.calls.launchctl).toEqual([]);
}, 60_000);

test('--push --only for a push kind still runs the hook, once', () => {
  const f = factory();
  const pass = f.watch('--push', '--only', 'main-push-red');
  expect(pass.status, pass.stderr).toBe(0);
  expect(pass.calls.push.map((call) => JSON.parse(call).at(-1))).toEqual([
    'push',
  ]);
  expect(pass.calls.gh).toEqual([]);
  const reachable = f.watch('--push', '--only', 'health-not-ok');
  expect(reachable.status, reachable.stderr).toBe(0);
  expect(reachable.calls.push.map((call) => JSON.parse(call).at(-1))).toEqual([
    'reachability',
  ]);
}, 60_000);

test('--all --only runs only the probes of those kinds', () => {
  const f = factory();
  const quota = f.watch('--all', '--only', 'quota-low');
  expect(quota.status, quota.stderr).toBe(0);
  expect(quota.stdout.trim().split('\n')).toEqual([QUOTA_LINE]);
  expect(quota.calls).toEqual({
    push: [],
    hardware: [],
    stock: [],
    gh: ['api rate_limit'],
    launchctl: [],
  });

  // --all runs the hardware probe once the hook's reachability check found
  // something answering, so a hardware kind still asks the hook.
  const hardware = f.watch('--all', '--only', 'hw-psu-ac');
  expect(hardware.status, hardware.stderr).toBe(0);
  expect(hardware.calls.push.map((call) => JSON.parse(call).at(-1))).toEqual([
    'reachability',
  ]);
  expect(hardware.calls.gh).toEqual([]);
  expect(hardware.calls.launchctl).toEqual([]);
  const args = JSON.parse(hardware.calls.hardware[0]!) as string[];
  expect(args.slice(3)).toEqual(['watch', 'false', 'true']);

  // The launchd jobs are read for their own kind.
  const jobs = f.watch('--all', '--only', 'job-failing');
  expect(jobs.calls.push).toEqual([]);
  expect(jobs.calls.gh).toEqual([]);
  expect(jobs.calls.launchctl.length).toBeGreaterThan(0);
}, 60_000);
