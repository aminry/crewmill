// The reset job against an updater of the product checkout (product issue 4831).
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  advanceProductHook,
  OpsHookRefusal,
  UpdateLockFailure,
  withUpdateLock,
} from '../ops-hook.ts';
import { runResetHook, type CommandDeps } from '../reset-command.ts';
import { fixtureGit, projectFixture } from './project-fixture.ts';

const hook = {
  id: 'staging-resets',
  source: 'product',
  entrypoint: 'scripts/ops/resets/command.ts',
  trigger: 'interval',
  intervalSeconds: 120,
} as const;
const now = new Date('2026-12-01T20:00:00Z');
const command = `import { version } from './reset.ts';
export function runResetCommand(verb, args, deps) {
  deps.out(\`\${verb} ran \${version}\`);
  return 0;
}
`;
const engine = (version: string) => `export const version = '${version}';\n`;
const failure = (cause: string) =>
  `Staging reset product hook could not be loaded from its reviewed checkout (${cause})`;
const skipped = (found: string) => `${now.toISOString()} skipped: ${found}`;
const lockHeld = 'the product update lock is held';
const superseded = 'a newer product landing was fetched';
const nothingRan = (found: string) =>
  `factory: nothing ran because ${found}; run the command again`;

const updaters: Array<ReturnType<typeof spawn>> = [];
afterEach(() => {
  for (const child of updaters.splice(0)) child.kill('SIGKILL');
});

/** The factory home with the product checkout update.sh owns, as installed. */
function setup(files: Record<string, string> = {}) {
  const home = testTempDir('reset-command-');
  const product = projectFixture(join(home, 'product'));
  const dir = join(product, 'scripts/ops/resets');
  mkdirSync(dir, { recursive: true });
  const commit = (changes: Record<string, string>) => {
    for (const [name, source] of Object.entries(changes))
      writeFileSync(join(dir, name), source);
    fixtureGit(product, 'add', 'scripts');
    fixtureGit(product, 'commit', '--quiet', '-m', 'Reset hook');
    const head = fixtureGit(product, 'rev-parse', 'HEAD');
    fixtureGit(product, 'update-ref', 'refs/remotes/origin/main', head);
    return head;
  };
  const deployed = commit({
    'command.ts': command,
    'reset.ts': engine('old'),
    ...files,
  });
  fixtureGit(product, 'checkout', '--quiet', '--detach');
  const checkout = { product, productCommit: deployed };
  /** A landing a fetch brought in, which the checkout does not hold yet. */
  const land = (changes: Record<string, string>) => {
    checkout.productCommit = commit(changes);
    fixtureGit(product, 'checkout', '--quiet', '--detach', deployed);
  };
  const out: string[] = [];
  const err: string[] = [];
  const deps = {
    store: { root: home },
    env: {},
    now: () => now,
    out: (line: string) => out.push(line),
    err: (line: string) => err.push(line),
  } as unknown as Omit<CommandDeps, 'root'>;
  const run = (
    verb: Parameters<typeof runResetHook>[2] = 'staging-reset',
    options?: Parameters<typeof runResetHook>[5],
  ) => runResetHook(hook, checkout, verb, [], deps, options);
  const head = () => fixtureGit(product, 'rev-parse', 'HEAD');
  return { home, product, dir, checkout, deployed, land, run, head, out, err };
}

/**
 * Another process holding the updaters' lock, as update.sh does, until it is
 * finished. `restore` is the file its checkout completes before it lets go.
 */
async function updating(
  installation: string,
  restore?: { path: string; source: string },
) {
  const child = spawn(
    'python3',
    [
      '-I',
      '-c',
      [
        'import fcntl, sys',
        'with open(sys.argv[1], "a") as lock:',
        '    fcntl.flock(lock, fcntl.LOCK_EX)',
        '    print("locked", flush=True)',
        '    sys.stdin.read()',
        '    if len(sys.argv) > 2:',
        '        with open(sys.argv[2], "w") as file:',
        '            file.write(sys.argv[3])',
      ].join('\n'),
      join(installation, 'app-update.lock'),
      ...(restore ? [restore.path, restore.source] : []),
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  updaters.push(child);
  const closed = new Promise((done) => child.once('close', done));
  await new Promise((done) => child.stdout.once('data', done));
  return {
    finish: async () => {
      child.stdin.end();
      await closed;
    },
  };
}

/** Whether a pass is inside its hold on, or its wait for, the update lock. */
function holderRunning(installation: string) {
  return (
    spawnSync('pgrep', ['-f', `app-release.py hold ${installation} `])
      .status === 0
  );
}

function lockIsFree(installation: string) {
  return (
    spawnSync('python3', [
      '-I',
      '-c',
      'import fcntl, sys; fcntl.flock(open(sys.argv[1], "a"), fcntl.LOCK_EX | fcntl.LOCK_NB)',
      join(installation, 'app-update.lock'),
    ]).status === 0
  );
}

/** A scheduled pass in its own process, as launchd runs one. */
function job(t: ReturnType<typeof setup>, loadLimitMs?: number) {
  const source = [
    `import { runResetHook } from ${JSON.stringify(new URL('../reset-command.ts', import.meta.url).href)};`,
    'const [hook, checkout, root, limit] = JSON.parse(process.argv[1]);',
    'const line = (text) => process.stdout.write(`${text}\\n`);',
    "process.exitCode = await runResetHook(hook, checkout, 'staging-reset', [], {",
    '  store: { root }, env: {}, now: () => new Date(), out: line,',
    '  err: (text) => process.stderr.write(`${text}\\n`),',
    '}, { loadLimitMs: limit ?? undefined });',
  ].join('\n');
  const child = spawn(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      '--input-type=module',
      '-e',
      source,
      JSON.stringify([hook, t.checkout, t.home, loadLimitMs]),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  updaters.push(child);
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  return new Promise<{
    code: number | null;
    signal: string | null;
    stderr: string;
  }>((done) =>
    child.once('close', (code, signal) => done({ code, signal, stderr })),
  );
}

/** Module source which kills the holder of its own load's update lock. */
const loseLock = (home: string) =>
  `import { execFileSync } from 'node:child_process';
execFileSync('pkill', ['-KILL', '-f', ${JSON.stringify(`app-release.py hold ${home} `)}]);
`;

test.each([
  ['reset engine', { 'reset.ts': engine('new') }],
  [
    'entrypoint',
    { 'command.ts': command + '// changed\n', 'reset.ts': engine('new') },
  ],
])(
  'a fetched landing which changed the %s is checked out, then run',
  async (_, changes) => {
    const t = setup();
    t.land(changes);
    expect(await t.run()).toBe(0);
    expect(t.out).toEqual(['staging-reset ran new']);
    expect(t.err).toEqual([]);
    expect(t.head()).toBe(t.checkout.productCommit);
  },
);

test('a scheduled pass which overlaps an update is skipped', async () => {
  const t = setup();
  await updating(t.home);
  // Half-written files are what a pass sees during the updater's checkout.
  writeFileSync(join(t.dir, 'reset.ts'), 'export const');
  expect(await t.run()).toBe(0);
  expect(t.out).toEqual([skipped(lockHeld)]);
  expect(t.err).toEqual([]);
});

test('the updater lock is the installation one, which projects share', async () => {
  const t = setup();
  const installation = testTempDir('reset-installation-');
  await updating(installation);
  expect(await t.run('staging-reset', { installation })).toBe(0);
  expect(t.out).toEqual([skipped(lockHeld)]);
});

test('an operator command waits for the update, then runs', async () => {
  const t = setup();
  const path = join(t.dir, 'reset.ts');
  writeFileSync(path, 'export const');
  const updater = await updating(t.home, { path, source: engine('old') });
  const waiting = t.run('lock');
  // The call is waiting once its holder runs; time enough from there for one
  // which did not wait to read the half-written file.
  while (!holderRunning(t.home)) await delay(20);
  await delay(500);
  expect(holderRunning(t.home)).toBe(true);
  expect([...t.out, ...t.err]).toEqual([]);
  await updater.finish();
  expect(await waiting).toBe(0);
  expect(t.out).toEqual(['lock ran old']);
  expect(t.err).toEqual([]);
});

test.each(['lock', 'reset-end'] as const)(
  'a %s command which cannot wait out an update fails without running',
  async (verb) => {
    const t = setup();
    await updating(t.home);
    expect(await t.run(verb, { lockWaitMs: 200 })).toBe(1);
    expect(t.out).toEqual([]);
    expect(t.err).toEqual([nothingRan(lockHeld)]);
  },
);

test('a pass whose settings a newer fetch superseded is skipped', async () => {
  const t = setup();
  t.land({ 'reset.ts': engine('new') });
  const read = t.checkout.productCommit;
  t.land({ 'reset.ts': engine('newer') });
  t.checkout.productCommit = read;
  expect(await t.run()).toBe(0);
  expect(t.out).toEqual([skipped(superseded)]);
  expect(await t.run('lock')).toBe(1);
  expect(t.err).toEqual([nothingRan(superseded)]);
  expect(t.head()).toBe(t.deployed);
});

test('the lock is released once the module is loaded', async () => {
  const t = setup();
  expect(await t.run()).toBe(0);
  expect(await t.run('lock', { lockWaitMs: 0 })).toBe(0);
  expect(t.out).toEqual(['staging-reset ran old', 'lock ran old']);
});

type Fixture = ReturnType<typeof setup>;
const causes: Array<
  [string, string, Record<string, string>, (t: Fixture) => void]
> = [
  [
    'unreviewed commit',
    'a local commit',
    {},
    (t) => {
      fixtureGit(t.product, 'commit', '--quiet', '--allow-empty', '-m', 'x');
    },
  ],
  [
    'dirty tree',
    'an edited import',
    {},
    (t) => writeFileSync(join(t.dir, 'reset.ts'), engine('local')),
  ],
  [
    'dirty tree',
    'an untracked file in the way of the landing',
    {},
    (t) => {
      t.land({ 'reset.ts': engine('new') });
      writeFileSync(join(t.product, 'notes.txt'), 'keep');
    },
  ],
  [
    'checkout on a branch',
    'a landing while on a branch, which nothing may move',
    {},
    (t) => {
      t.land({ 'reset.ts': engine('new') });
      fixtureGit(t.product, 'switch', '--quiet', '-c', 'local');
    },
  ],
  [
    'checkout not owned by the factory',
    'a landing in a checkout which nothing here may move',
    {},
    (t) => {
      t.land({ 'reset.ts': engine('new') });
      renameSync(t.product, join(t.home, 'elsewhere'));
      symlinkSync(join(t.home, 'elsewhere'), t.product);
    },
  ],
  [
    'landing could not be checked out',
    'an ignored file in the way of the landing',
    {},
    (t) => {
      t.land({ 'extra.ts': engine('new'), 'reset.ts': engine('new') });
      writeFileSync(join(t.product, '.git/info/exclude'), 'extra.ts\n');
      writeFileSync(join(t.dir, 'extra.ts'), 'keep');
    },
  ],
  [
    'import error: ERR_MODULE_NOT_FOUND',
    'a missing import',
    { 'command.ts': "import './gone.ts';\n" },
    () => {},
  ],
  [
    'missing export',
    'a module without the command',
    { 'command.ts': 'export const other = 1;\n' },
    () => {},
  ],
];

test.each(causes)('names %s for %s', async (cause, _, files, arrange) => {
  const t = setup(files);
  arrange(t);
  const before = t.head();
  expect(await t.run()).toBe(1);
  expect(t.err).toEqual([failure(cause)]);
  expect(t.out).toEqual([]);
  expect(t.head()).toBe(before);
});

test('an update lock which cannot be taken is not reported as an update', async () => {
  const t = setup();
  const installation = join(t.home, 'absent');
  expect(await t.run('staging-reset', { installation })).toBe(1);
  expect(t.err).toEqual([failure('update lock unavailable')]);
  expect(existsSync(installation)).toBe(false);
});

test('an update lock which cannot be opened leaves no path in the log', async () => {
  const t = setup();
  mkdirSync(join(t.home, 'app-update.lock'));
  expect(await job(t)).toEqual({
    code: 1,
    signal: null,
    stderr: `${failure('update lock unavailable')}\n`,
  });
});

test('a checkout which outlasts its share of the hold is ended', async () => {
  const t = setup();
  t.land({ 'reset.ts': engine('new') });
  // A smudge filter makes the checkout of the landed file slow.
  const git = join(t.product, '.git');
  writeFileSync(join(git, 'info/attributes'), 'reset.ts filter=slow\n');
  fixtureGit(t.product, 'config', 'filter.slow.smudge', 'sleep 12; cat');
  // The hold lasts twice the checkout's share, with room for the Git reads.
  // Its own process, because without the limit the holder kills its caller.
  expect(await job(t, 10_000)).toEqual({
    code: 1,
    signal: null,
    stderr: `${failure('landing could not be checked out')}\n`,
  });
  expect(t.head()).toBe(t.deployed);
});

test.each([
  ['past', -1],
  // A timeout of 0 means no limit, so the guard must refuse exactly this.
  ['exactly now', 0],
])('a checkout is not started once its deadline is %s', (_, offset) => {
  const t = setup();
  t.land({ 'reset.ts': engine('new') });
  const clock = vi.spyOn(performance, 'now').mockReturnValue(5000);
  let refusal: unknown;
  try {
    advanceProductHook(
      t.home,
      hook.entrypoint,
      t.checkout.productCommit,
      'scripts/ops/resets',
      5000 + offset,
    );
  } catch (error) {
    refusal = error;
  } finally {
    clock.mockRestore();
  }
  expect(refusal).toBeInstanceOf(OpsHookRefusal);
  expect((refusal as OpsHookRefusal).found).toBe(
    'landing could not be checked out',
  );
  expect(t.head()).toBe(t.deployed);
});

test('the hook source stays out of the failure line', async () => {
  const t = setup({ 'command.ts': "throw new Error('secret value');\n" });
  expect(await t.run()).toBe(1);
  expect(t.err).toEqual([failure('import error: Error')]);
  expect(readFileSync(join(t.dir, 'command.ts'), 'utf8')).toContain('secret');
});

test.each([
  [
    'an import which never settles',
    'setInterval(() => {}, 1000);\nawait new Promise(() => {});\n',
  ],
  ['an import stuck in a synchronous loop', 'for (;;) {}\n'],
])('%s is stopped at the time limit', async (_, source) => {
  const t = setup({ 'command.ts': source });
  expect(await job(t, 2000)).toEqual({
    code: null,
    signal: 'SIGKILL',
    stderr: `${failure('load did not finish in 2 s')}\n`,
  });
  expect(lockIsFree(t.home)).toBe(true);
});

test('a load whose lock is lost fails, though the module loaded', async () => {
  const t = setup();
  t.land({
    'command.ts': `import './lose.ts';\n${command}`,
    'lose.ts': loseLock(t.home),
  });
  expect(await t.run()).toBe(1);
  expect(t.out).toEqual([]);
  expect(t.err).toEqual([failure('update lock lost')]);
});

// The work can end before the event loop has seen the holder leave.
test('work which finished after its lock was lost still fails', async () => {
  const t = setup();
  const held = withUpdateLock(
    t.home,
    { waitMs: 0, holdMs: 60_000, expired: 'expired' },
    async () => {
      execFileSync('pkill', ['-KILL', '-f', `app-release.py hold ${t.home} `]);
    },
  );
  await expect(held).rejects.toEqual(new UpdateLockFailure('update lock lost'));
});

test('a lost lock ends a job whose import never settles', async () => {
  const t = setup();
  t.land({
    'command.ts': `import './lose.ts';\nsetInterval(() => {}, 1000);\nawait new Promise(() => {});\n`,
    'lose.ts': loseLock(t.home),
  });
  expect(await job(t)).toEqual({
    code: 1,
    signal: null,
    stderr: `${failure('update lock lost')}\n`,
  });
});
