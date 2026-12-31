import { DatabaseSync } from 'node:sqlite';
import {
  privateScratch,
  sessionFolder,
  sessionSpec as privateSpec,
} from '../session-scratch.ts';
import {
  installationScratch,
  markedSession,
  SESSION_MARKER,
} from '../scratch-root.ts';
import type { SessionSpec } from '../runtime/runtime.ts';
import sweepCommand, { scratchSettings } from '../commands/sweep.ts';
import { defaultProjectYaml, projectFixture } from './project-fixture.ts';
import { pressurePass, afterSweeps, diskStatus } from '../disk-sweep.ts';
import { sweepReport, sweepLines } from '../sweep-report.ts';
import {
  sweepReviews,
  finishedReview,
  ReviewChanges,
} from '../sweep-reviews.ts';
import { walk } from '../scratch-tree.ts';
import { metadataProblem } from '../checkout-state.ts';
import { retiredFolder } from '../review-cleanup.ts';
import { inspectFolders } from '../runner-folders.ts';
import * as reviewInspection from '../runner-review.ts';
import * as reviewArchives from '../review-archive.ts';
import { reviewPressure } from '../sweep-size.ts';
import { randomUUID } from 'node:crypto';
import { RuntimeError } from '../runtime/runtime.ts';
import { takeLock, processStart } from '../lock.ts';
import { PRODUCT_REPO } from '../project.ts';
import { CommitProof } from '../sweep-checkout.ts';
import { remoteCandidates } from '../remote-workspace-sweep.ts';
import { createSessionStore } from '../runtime/standalone/store.ts';
import { createWorkspaceStore } from '../runtime/standalone/workspaces.ts';
// Real folders in a temporary root; only paseo, lsof, ps, git and df answer
// from the test. A file's ctime cannot be set, so the clock runs ahead.
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { basename, join, relative, resolve } from 'node:path';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { factoryPaths } from '../log.ts';
import { realRunner, type Runner, type RunResult } from '../runner.ts';
import { MARKER, MARKER_TEXT } from '../scratch.ts';
import {
  gather,
  legacyList,
  legacyPass,
  sweep,
  type SweepDeps,
} from '../sweep.ts';
import { saveSeatState } from '../seat-state.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const fixture = vi.hoisted(() => ({ skipSizes: false }));
vi.mock('node:child_process', async (importOriginal) => {
  const commands = await importOriginal<typeof import('node:child_process')>();
  return {
    ...commands,
    spawnSync(...args: Parameters<typeof commands.spawnSync>) {
      if (
        fixture.skipSizes &&
        args[1]?.includes(join(import.meta.dirname, '../sweep-size.py'))
      )
        return { status: null, stdout: '' };
      return commands.spawnSync(...args);
    },
  };
});

test.each(['dry', 'on'])('sweep %s reports completed passes', async (mode) => {
  const t = setup();
  const root = join(t.base, 'installation');
  const checkout = join(root, 'product');
  projectFixture(checkout);
  writeFileSync(
    join(root, 'projects.json'),
    JSON.stringify({
      version: 1,
      projects: [{ id: 'shop', home: '.', repo: PRODUCT_REPO, enabled: true }],
    }),
  );
  t.folder('shop-export-young');
  const listed = t.folder('ordinary');
  t.world.open.push(realpathSync(process.cwd()));
  const history = join(t.home, 'scratch-passes.json');
  const product = await import('../product.ts');
  const runner = await import('../runner.ts');
  vi.stubEnv('FACTORY_HOME', t.home);
  vi.stubEnv('FACTORY_INSTALLATION_HOME', root);
  vi.stubEnv('FACTORY_PROGRAM_DIR', t.program);
  vi.stubEnv('FACTORY_SCRATCH', t.root);
  vi.stubEnv('PASEO_HOME', t.base);
  vi.stubEnv('FACTORY_SWEEP', mode);
  try {
    vi.spyOn(runner, 'realRunner').mockImplementation(t.run);
    vi.spyOn(product, 'readRoster').mockReturnValue({ g6: GATE } as never);
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const unlock = takeLock(join(t.home, 'scratch-pass.lock'));
    try {
      expect(await sweepCommand.run([])).toBe(0);
      expect(output.mock.calls.flat().join('')).toContain(
        'scratch sweep already running',
      );
      expect(existsSync(history)).toBe(false);
    } finally {
      unlock();
    }
    // Lock contention uses a real wall deadline. Only freeze time after it.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t.world.now);
    // Exercise the pressure wrapper and ordinary entry with the same rules.
    const host = await import('../host-readings.ts');
    vi.spyOn(host, 'freeDiskPercent').mockReturnValue(mode === 'dry' ? 3 : 50);
    expect(await sweepCommand.run([])).toBe(0);
    if (mode === 'dry')
      expect(output.mock.calls.flat().join('')).toContain(
        'early scratch sweep',
      );
    const reason = 'changed within project minimum age';
    expect(output.mock.calls.flat().join('')).toContain('kept 1: ' + reason);
    const recorded = readFileSync(history, 'utf8');
    expect(JSON.parse(recorded)).toMatchObject([{ kept: { [reason]: 1 } }]);
    if (mode === 'on') {
      expect(existsSync(listed)).toBe(true);
      vi.setSystemTime(t.world.now + 24 * HOUR);
      expect(await sweepCommand.run([])).toBe(0);
      expect(existsSync(listed)).toBe(false);
      expect(JSON.parse(readFileSync(history, 'utf8'))).toMatchObject([
        { folders: 0 },
        { folders: 1 },
      ]);
      return;
    }
    // A completed rotation that detects reuse still belongs in the report.
    t.world.open.push(join(listed, 'a'));
    vi.setSystemTime(t.world.now + 24 * HOUR);
    expect(await sweepCommand.run([])).toBe(0);
    const held = readFileSync(history, 'utf8');
    expect(JSON.parse(held)).toMatchObject([
      { kept: { [reason]: 1 } },
      { kept: { 'used again': 1 } },
    ]);
    // A settings hold occurs before the pass can start.
    renameSync(checkout, join(root, 'unavailable'));
    vi.setSystemTime(t.world.now + 48 * HOUR);
    expect(await sweepCommand.run([])).toBe(0);
    expect(output.mock.calls.flat().join('')).toContain(
      'held: cannot read previous scratch rules',
    );
    expect(readFileSync(history, 'utf8')).toBe(held);
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});

test('loads the single project scratch rule from the example', async () => {
  expect((await scratchSettings('', null)).scratchSweep).toEqual([
    { repo: PRODUCT_REPO, patterns: ['shop-export-*'], minAgeHours: 72 },
  ]);
});

test('an unreadable project holds a previously declared rule, but a registry without rules still sweeps', async () => {
  const t = setup();
  const root = join(t.base, 'installation');
  const shop = { id: 'shop', home: '.', repo: 'acme/shop', enabled: true };
  const blog = { id: 'blog', home: 'blog', repo: 'acme/blog', enabled: true };
  const registry = { version: 1 as const, projects: [shop, blog] };
  const plain = defaultProjectYaml().replace(
    /scratchSweep:[\s\S]*?minAgeHours: 72\n/,
    '',
  );
  projectFixture(join(root, 'product'), plain);
  const ordinary = t.folder('ordinary');
  const partial = await scratchSettings(root, registry);
  expect(partial.scratchSweep).toEqual([]);
  expect(partial.unavailable).toEqual(['acme/blog']);
  const pass = async () => t.pass('on', await scratchSettings(root, registry));
  expect(await pass()).toBe('dry');
  t.world.now += 24 * HOUR;
  expect(await pass()).toBe('swept');
  expect(existsSync(ordinary)).toBe(false);
  const checkout = join(root, 'blog', 'product');
  projectFixture(
    checkout,
    defaultProjectYaml()
      .replace('repo: acme/shop', 'repo: acme/blog')
      .replace('prefix: shop', 'prefix: blog')
      .replace('shop-export-*', 'blog-export-*'),
  );
  const folder = t.folder('blog-export-output');
  t.world.now += 24 * HOUR;
  expect(await pass()).toBe('swept');
  expect(
    JSON.parse(readFileSync(join(t.home, 'scratch-sweep.json'), 'utf8'))
      .ruleOwners,
  ).toEqual(['acme/blog']);
  renameSync(checkout, join(root, 'missing'));
  t.world.now += 24 * HOUR;
  expect(await pass()).toBe('held');
  expect(t.out.join('\n')).toContain('acme/blog');
  expect(existsSync(folder)).toBe(true);
  t.world.now += 72 * HOUR;
  expect(await pass()).toBe('held');
  expect(existsSync(folder)).toBe(true);
  renameSync(join(root, 'missing'), checkout);
  expect(await pass()).toBe('swept');
  expect(existsSync(folder)).toBe(true);
});

test('a rule change between passes waits for runtime evidence before saving owners', () => {
  const t = setup();
  t.folder('shop-export-one');
  expect(t.pass()).toBe('dry');
  const file = join(t.home, 'scratch-sweep.json');
  const before = readFileSync(file, 'utf8');
  const pass = () =>
    t.pass('on', {
      scratchSweep: [
        { repo: PRODUCT_REPO, patterns: ['shop-export-*'], minAgeHours: 72 },
      ],
    });
  t.world.fails = 'ps';
  expect(pass()).toBe('refused');
  expect(readFileSync(file, 'utf8')).toBe(before);
  t.world.fails = '';
  expect(pass()).toBe('waiting');
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
    ...JSON.parse(before),
    ruleOwners: [PRODUCT_REPO],
  });
});

test('loads enabled scratch rules and refuses unreadable or mismatched registered settings', async () => {
  const root = testTempDir('scratch-config-');
  const shop = { id: 'shop', home: '.', repo: 'acme/shop', enabled: true };
  const blog = { id: 'blog', home: 'blog', repo: 'acme/blog', enabled: true };
  const registry = { version: 1 as const, projects: [shop, blog] };
  projectFixture(join(root, 'product'));
  await expect(scratchSettings(root, registry)).rejects.toThrow();
  projectFixture(
    join(root, 'blog', 'product'),
    defaultProjectYaml()
      .replace('repo: acme/shop', 'repo: acme/blog')
      .replace('prefix: shop', 'prefix: blog')
      .replace('shop-export-*', 'blog-export-*'),
  );
  expect(
    (await scratchSettings(root, registry)).scratchSweep.map(
      (rule) => rule.repo,
    ),
  ).toEqual(['acme/shop', 'acme/blog']);
  blog.enabled = false;
  expect(
    (await scratchSettings(root, registry)).scratchSweep.map(
      (rule) => rule.repo,
    ),
  ).toEqual(['acme/shop']);
  blog.repo = 'acme/wrong';
  await expect(scratchSettings(root, registry)).rejects.toThrow(
    /repository mismatch/,
  );
});

test.each([true, false])(
  'refuses collisions with another registered task prefix (enabled %s)',
  async (enabled) => {
    const root = testTempDir('scratch-collision-');
    projectFixture(join(root, 'product'));
    projectFixture(
      join(root, 'blog', 'product'),
      defaultProjectYaml()
        .replace('repo: acme/shop', 'repo: acme/blog')
        .replace('prefix: shop', 'prefix: shop-export')
        .replace('shop-export-*', 'shop-export-build-*'),
    );
    await expect(
      scratchSettings(root, {
        version: 1,
        projects: [
          { id: 'shop', home: '.', repo: 'acme/shop', enabled: true },
          { id: 'blog', home: 'blog', repo: 'acme/blog', enabled },
        ],
      }),
    ).rejects.toThrow(/overlapping project prefixes/);
  },
);

const HOUR = 60 * 60_000;
const LIVE = 'aaaaaaaa-1111-2222-3333-444444444444';
const SESSION = 'bbbbbbbb-1111-2222-3333-444444444444';
const GATE = 'cccccccc-1111-2222-3333-444444444444';
const GONE = 'dddddddd-1111-2222-3333-444444444444';

/**
 * Runs `crewmill <args>` as a child with its own HOME and factory home, so the
 * run never reads or makes anything in the real ones (a CI runner may have no
 * HOME at all, and the verb would then fail before it reads its arguments).
 */
function runFactory(args: string[]) {
  const home = realpathSync(testTempDir('sweep-cli-'));
  return spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      fileURLToPath(new URL('../factory.ts', import.meta.url)),
      ...args,
    ],
    {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        // The child refuses the real factory home and the legacy pass itself.
        VITEST: 'true',
        HOME: home,
        FACTORY_HOME: join(home, 'factory'),
        FACTORY_PRODUCT_DIR: process.env.FACTORY_PRODUCT_DIR!,
      },
    },
  );
}

test('a deferred early workspace size is logged without adding a protected item to the weekly counts', () => {
  const t = setup();
  const lines: string[] = [];
  const report = sweepReport('workspace', (line) => lines.push(line));
  const now = new Date();
  const clock = vi.spyOn(Date, 'now');
  try {
    let elapsed = 0;
    clock.mockImplementation(() => elapsed);
    pressurePass(
      t.home,
      'workspace',
      { mode: 'dry', now: () => now, out: report.out },
      ({ out, kept }) => {
        const tree = t.folder('locked');
        kept!.set(tree, 'worktree locked');
        out!(
          'kept worktree ' + JSON.stringify(tree) + ': worktree locked',
          'worktree locked',
        );
        elapsed = 169999.9999999;
        return 'dry';
      },
      9,
    );
  } finally {
    clock.mockRestore();
  }
  expect(lines.join(' ')).toContain('kept sizes incomplete');
  report.workspaceResult('dry', t.home, t.root, now);
  const saved = JSON.parse(
    readFileSync(join(t.home, 'workspace-passes.json'), 'utf8'),
  );
  expect(saved.at(-1).kept).toEqual({ 'worktree locked': 1 });
});

test('an early workspace report forwards the keep reason and removal kind to the weekly log', () => {
  const t = setup();
  const out = vi.fn();
  pressurePass(
    t.home,
    'workspace',
    { mode: 'dry', now: () => new Date(), out },
    (options) => {
      options.out!('kept record', 'worktree locked');
      options.out!('removed record', undefined, 'worktree');
      return 'dry';
    },
    9,
  );
  expect(out).toHaveBeenCalledWith('kept record', 'worktree locked');
  expect(out).toHaveBeenCalledWith('removed record', undefined, 'worktree');
});

test('an early pass carries the listing through the dry day and waits four hours between attempts', () => {
  const t = setup();
  const folder = t.folder('old-folder');
  const attempts: number[] = [];
  const tick = (free: number) => {
    const options = {
      mode: 'on',
      now: () => new Date(t.world.now),
      out: (line: string) => t.out.push(line),
    };
    return pressurePass(
      t.home,
      'scratch',
      options,
      (overrides) => {
        if (overrides.early) attempts.push(t.world.now);
        return t.pass('on', overrides);
      },
      free,
    );
  };
  expect(tick(50)).toBe('dry');
  t.world.now += HOUR;
  expect(tick(12)).toBe('waiting');
  expect(tick(11.9)).toBe('dry');
  expect(existsSync(folder)).toBe(true);
  expect(diskStatus(t.home, 11.9)).toContain(
    new Date(t.world.now).toISOString(),
  );
  expect(tick(3)).toBe('waiting');
  expect(attempts).toHaveLength(1);
  t.world.now += 4 * HOUR;
  expect(tick(3)).toBe('dry');
  expect(attempts).toHaveLength(2);
  expect(existsSync(folder)).toBe(true);
});

test('the lead gets only persistent pressure after both passes with the largest kept folder and reason', () => {
  const t = setup();
  const now = new Date(t.world.now);
  const deps = { mode: 'on', now: () => now, out: () => {} };
  expect(afterSweeps(t.home, 4, now)).toEqual([]);
  pressurePass(t.home, 'scratch', deps, () => 'dry', 4);
  expect(afterSweeps(t.home, 4, now)).toEqual([]);
  pressurePass(
    t.home,
    'workspace',
    deps,
    ({ kept }) => {
      kept!.set(t.folder('locked-tree'), 'worktree locked');
      return 'dry';
    },
    4,
  );
  expect(afterSweeps(t.home, 11, now)).toEqual([]);
  const lines = afterSweeps(t.home, 4, now);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('change in free space');
  expect(lines[0]).toContain('locked-tree');
  expect(lines[0]).toContain('worktree locked');
  expect(afterSweeps(t.home, null, now)).toEqual([]);
});

test('an absent sweep cannot mask a shortage, and a new incident gets a fresh wait', () => {
  const t = setup();
  const at = (minutes: number) => new Date(t.world.now + minutes * 60000);
  expect(afterSweeps(t.home, 4, at(0))).toEqual([]);
  expect(afterSweeps(t.home, 4, at(74))).toEqual([]);
  expect(afterSweeps(t.home, 4, at(75))[0]).toContain('no recent pass');
  expect(afterSweeps(t.home, 11, at(76))).toEqual([]);
  expect(afterSweeps(t.home, 4, at(77))).toEqual([]);
});

test('a busy pressure lock still runs the normal job and a cooldown tick never takes that lock', () => {
  const t = setup();
  const deps = {
    mode: 'on',
    now: () => new Date(t.world.now),
    out: (line: string) => t.out.push(line),
  };
  const tick = (kind: 'workspace' | 'scratch') =>
    pressurePass(
      t.home,
      kind,
      deps,
      (options) => (options.early ? 'early' : 'ordinary'),
      7,
    );
  expect(tick('scratch')).toBe('early');
  const release = takeLock(join(t.home, 'early-sweep.lock'));
  try {
    t.out.length = 0;
    expect(tick('scratch')).toBe('ordinary');
    expect(t.out).toEqual([]);
    expect(tick('workspace')).toBe('ordinary');
    expect(t.out.join(' ')).toContain('early-sweep.lock busy');
  } finally {
    release();
  }
  expect(tick('workspace')).toBe('early');
});

test('an unwritable reservation leaves the normal tick available exactly once', () => {
  const t = setup();
  const out = (line: string) => t.out.push(line);
  mkdirSync(join(t.home, 'early-scratch.json.tmp'));
  const pass = vi.fn(() => 'dry');
  expect(
    pressurePass(
      t.home,
      'scratch',
      { mode: 'on', now: () => new Date(), out },
      pass,
      7,
    ),
  ).toBe('dry');
  expect(pass.mock.calls).toEqual([[{}]]);
  expect(t.out.join(' ')).toContain('could not reserve');
});

test.each(['success', 'exception'])(
  'an unwritable final report preserves the sweep outcome on %s',
  (scenario) => {
    const t = setup();
    const options = {
      mode: 'on',
      now: () => new Date(),
      out: (line: string) => t.out.push(line),
    };
    const original = new Error('sweep failed');
    const run = () =>
      pressurePass(
        t.home,
        'scratch',
        options,
        () => {
          mkdirSync(join(t.home, 'early-scratch.json.tmp'));
          if (scenario === 'exception') throw original;
          return 'swept';
        },
        4,
      );
    if (scenario === 'exception') expect(run).toThrow(original);
    else expect(run()).toBe('swept');
    expect(t.out.join(' ')).toContain(
      'could not save the early scratch report',
    );
    expect(diskStatus(t.home, 4)).toContain('started');
  },
);

test.each(['waiting', 'refused', 'daemon down'])(
  'retries %s next hour',
  (reason) => {
    const t = setup();
    const deps = {
      mode: 'on',
      now: () => new Date(t.world.now),
      out: () => {},
    };
    const tick = () =>
      pressurePass(
        t.home,
        'scratch',
        deps,
        ({ early }) => {
          if (!early) return 'normal';
          if (reason === 'daemon down')
            throw new RuntimeError('daemon down', {
              daemonDown: { runtime: 'paseo', code: 'DAEMON_NOT_RUNNING' },
            });
          return reason;
        },
        8,
      );
    if (reason === 'daemon down') expect(tick).toThrow('daemon down');
    else expect(tick()).toBe(reason);
    t.world.now += HOUR;
    expect(
      pressurePass(
        t.home,
        'scratch',
        deps,
        ({ early }) => (early ? 'dry' : 'normal'),
        8,
      ),
    ).toBe('dry');
  },
);

test('a healthy project cannot clear the wait on another filesystem', () => {
  const t = setup();
  const a = t.folder('project-a');
  const b = t.folder('project-b');
  const now = new Date(t.world.now);
  expect(afterSweeps(t.home, 4, now, a)).toEqual([]);
  expect(afterSweeps(t.home, 50, now, b)).toEqual([]);
  expect(
    afterSweeps(t.home, 4, new Date(t.world.now + 2 * HOUR), a),
  ).toHaveLength(1);
});

function setup() {
  const base = realpathSync(testTempDir('sweep-'));
  const [root, home, program, agentsDir] = [
    'tmp',
    'home',
    'program',
    'agents',
  ].map((name) => {
    const path = join(base, name);
    // Explicit: a runner's umask 002 would make the root group-writable, which is refused.
    mkdirSync(path, { mode: 0o700 });
    return path;
  }) as [string, string, string, string];
  writeFileSync(join(root, MARKER), MARKER_TEXT);
  mkdirSync(join(program, 'handover'));
  mkdirSync(join(agentsDir, 'w'));
  writeFileSync(
    join(agentsDir, 'w', `${LIVE}.json`),
    JSON.stringify({ persistence: { sessionId: SESSION } }),
  );
  const world = {
    now: Date.now() + 48 * HOUR,
    agents: [
      { id: LIVE, status: 'idle' },
      { id: GONE, status: 'closed' },
    ],
    open: [] as string[],
    commands: '',
    worktrees: [] as string[],
    fails: '' as string,
    /** A command that answers as usual but also says it went wrong. */
    spoiled: {} as Record<string, Partial<RunResult>>,
    /** Runs when df is asked, which is between the two looks at the evidence. */
    onDf: () => {},
    free: 1000,
  };
  const out: string[] = [];
  const run: Runner = (command) => {
    if (command === world.fails)
      return { code: 1, stdout: '', stderr: 'Error: cut short' };
    if (command === 'df') world.onDf();
    const stdout =
      command === 'paseo'
        ? JSON.stringify(world.agents)
        : command === 'lsof'
          ? ['p1', `n${base}`, ...world.open.map((path) => `n${path}`)].join(
              '\n',
            )
          : command === 'ps'
            ? world.commands
            : command === 'git'
              ? world.worktrees.map((path) => `worktree ${path}`).join('\n')
              : `Filesystem K Used Available\n/dev/x 9 9 ${(world.free += 100)} 1%\n`;
    return { code: 0, stdout, stderr: '', ...world.spoiled[command] };
  };
  const folder = (name: string, files: Record<string, string> = { a: 'x' }) => {
    const path = join(root, name);
    mkdirSync(path);
    for (const [file, text] of Object.entries(files))
      writeFileSync(join(path, file), text);
    return path;
  };
  const pass = (mode: SweepDeps['mode'] = 'on', change = {}) => {
    out.length = 0;
    return sweep({
      paths: factoryPaths({ FACTORY_HOME: home }),
      run,
      now: () => new Date(world.now),
      mode,
      checkoutLimit: 32,
      root,
      home: join(base, 'user-home'),
      repo: join(base, 'repo'),
      program,
      roster: () => ({ g6: GATE }) as never,
      agentsDir,
      cwd: base,
      uid: process.getuid!(),
      lstat: (path) => lstatSync(path),
      out: (line) => out.push(line),
      ...change,
    });
  };
  /** The dry day, then the pass that deletes. */
  const twice = () => {
    const first = pass();
    world.now += 24 * HOUR;
    return [first, pass()];
  };
  return { base, root, home, program, world, out, folder, pass, twice, run };
}

/** Every path under a folder with its type, size, mtime and bytes, to show nothing moved. */
const snapshot = (dir: string): string[] => {
  const all: string[] = [];
  const walk = (path: string) => {
    const found = lstatSync(path);
    all.push(
      `${path} ${found.isSymbolicLink() ? `-> ${readlinkSync(path)}` : `${found.size} ${found.mtimeMs}`}${found.isFile() ? ` ${readFileSync(path, 'utf8')}` : ''}`,
    );
    if (found.isDirectory())
      for (const name of readdirSync(path).sort()) walk(join(path, name));
  };
  walk(dir);
  return all;
};

describe('checkout evidence in the marked root', () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        cwd,
        '-c',
        'user.name=Sweep',
        '-c',
        'user.email=test@example.org',
        ...args,
      ],
      { encoding: 'utf8' },
    ).trim();
  function clones() {
    const t = setup();
    const source = join(t.base, 'repo');
    mkdirSync(source);
    git(source, 'init', '-q', '-b', 'main');
    writeFileSync(join(source, 'file'), 'saved');
    git(source, 'add', 'file');
    git(source, 'commit', '-qm', 'saved');
    const clone = (name: string) => {
      const dir = join(t.root, name);
      git(source, 'clone', '-q', '--no-local', source, dir);
      return dir;
    };
    const run: Runner = (command, args, options) =>
      command === 'git' && args[0] === '-C' && args[1] !== source
        ? realRunner(command, args, options)
        : t.run(command, args, options);
    const pass = (
      override: Runner = run,
      projects: SweepDeps['projects'] = [],
    ) => t.pass('on', { run: override, projects });
    return { ...t, source, clone, pass, run, installed: t.pass };
  }
  test('deletes only a clean clone and rechecks the proof on the armed pass', () => {
    const t = clones();
    const clean = t.clone('clean');
    const dirty = t.clone('dirty');
    writeFileSync(join(dirty, 'file'), 'edited');
    const untracked = t.clone('untracked');
    writeFileSync(join(untracked, 'notes'), 'keep');
    const stash = t.clone('stashed');
    writeFileSync(join(stash, 'file'), 'stashed');
    git(stash, 'stash', 'push', '-q');
    const local = t.clone('unpushed');
    git(local, 'commit', '--allow-empty', '-qm', 'local');
    const linked = t.clone('linked');
    git(
      linked,
      'worktree',
      'add',
      '--lock',
      '--detach',
      join(t.base, 'locked'),
    );
    const later = t.clone('changed');
    expect(t.pass()).toBe('dry');
    expect(t.out.join('\n')).toContain(JSON.stringify(clean));
    t.world.now += 24 * HOUR;
    t.world.onDf = () => {
      writeFileSync(join(later, 'late'), 'unsaved');
    };
    expect(t.pass()).toBe('swept');
    expect(existsSync(clean)).toBe(false);
    for (const path of [dirty, untracked, stash, local, linked, later])
      expect(existsSync(path)).toBe(true);
  });

  test('a quiet marked task with a published clone needs a valid marker and no loose files', () => {
    const t = clones();
    const folders = ['clean', 'loose', 'invalid'].map((task) => {
      const name = sessionFolder({ kind: 'issue', project: 'one', task });
      const folder = t.folder(name, {
        [SESSION_MARKER]: task === 'invalid' ? 'wrong' : name,
      });
      chmodSync(folder, 0o700);
      git(
        t.source,
        'clone',
        '-q',
        '--no-local',
        t.source,
        join(folder, 'code'),
      );
      if (task === 'loose') writeFileSync(join(folder, 'draft'), 'unsaved');
      return folder;
    });
    t.world.now += 8 * 24 * HOUR;
    t.pass();
    expect(folders.map(existsSync)).toEqual([true, true, true]);
    t.world.now += 25 * HOUR;
    t.pass();
    expect(folders.map(existsSync), t.out.join(' ')).toEqual([
      false,
      true,
      true,
    ]);
  });

  test('the daily checkout proof sees nested session clones and keeps a quiet live owner', () => {
    const t = clones();
    const folder = t.folder('session-work', {
      '.factory-session': 'session-work',
    });
    const nested = join(folder, 'source');
    git(t.source, 'clone', '-q', '--no-local', t.source, nested);
    const inspected: string[] = [];
    const run: Runner = (cmd, args, options) => {
      if (cmd === 'git' && args[1] === nested && args.includes('status'))
        inspected.push(nested);
      return t.run(cmd, args, options);
    };
    t.pass(run);
    expect(inspected).toEqual([nested]);
    expect(t.out.join('\n')).toContain('files outside a checkout');
    t.world.now += 24 * HOUR;
    t.pass(run);
    expect(inspected).toEqual([nested, nested]);
    expect(existsSync(nested)).toBe(true);

    // The name still protects the folder between turns if a tool moves the marker.
    rmSync(join(folder, '.factory-session'));
    t.world.now += 24 * HOUR;
    t.pass(run);
    expect(t.out.join('\n')).toContain('reserved for a session');
    t.world.now += 24 * HOUR;
    t.pass(run);
    expect(existsSync(nested)).toBe(true);
  });

  test.each(['file', 'notes'])(
    'keeps a write to %s during final rev-list',
    (file) => {
      const t = clones();
      const parent = t.folder('shop-export-race');
      const dir = join(parent, 'code');
      git(t.source, 'clone', '-q', '--no-local', t.source, dir);
      const notes = join(parent, 'a');
      const path = file === 'file' ? join(dir, 'file') : notes;
      let final = false;
      let edited = false;
      const run: Runner = (cmd, args, opts) => {
        if (
          final &&
          cmd === 'git' &&
          args[1] === dir &&
          args.includes('rev-list')
        ) {
          writeFileSync(path, 'unsaved edit');
          edited = true;
        }
        return t.run(cmd, args, opts);
      };
      const pass = () =>
        t.installed('on', {
          run,
          scratchSweep: [
            { repo: t.source, patterns: ['shop-export-*'], minAgeHours: 24 },
          ],
        });
      expect(pass()).toBe('dry');
      t.world.now += 24 * HOUR;
      t.world.onDf = () => {
        final = true;
      };
      expect(pass()).toBe('swept');
      expect(edited).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe('unsaved edit');
    },
  );

  test('increasing a declared age waits for a new listing without holding the sweep', () => {
    const t = setup();
    const path = t.folder('shop-export-archive');
    // A Linux file time can lag Date.now(). Start from the files themselves, so
    // the pass at 120 hours is always 1 ms short of the declared age.
    const newest = Math.max(
      ...[path, join(path, 'a')].flatMap((one) => {
        const { mtimeMs, ctimeMs } = lstatSync(one);
        return [mtimeMs, ctimeMs];
      }),
    );
    t.world.now = Math.floor(newest) + 48 * HOUR - 1;
    expect(t.pass()).toBe('dry');
    const pass = () =>
      t.pass('on', {
        scratchSweep: [
          { repo: PRODUCT_REPO, patterns: ['shop-export-*'], minAgeHours: 120 },
        ],
      });
    t.world.now += 24 * HOUR;
    expect(pass()).toBe('swept');
    expect(existsSync(path)).toBe(true);
    expect(t.out.join('\n')).not.toContain('used again');
    for (let day = 0; day < 3; day++) {
      t.world.now += 24 * HOUR;
      expect(pass()).toBe('swept');
      expect(existsSync(path)).toBe(true);
    }
    expect(t.out.join('\n')).toContain('would delete ' + JSON.stringify(path));
    t.world.now += 24 * HOUR;
    expect(pass()).toBe('swept');
    expect(existsSync(path)).toBe(false);
  });

  test('only declared temporary folders can discard loose files beside saved clones after their minimum age', () => {
    const t = clones();
    const make = (name: string) => {
      const path = t.folder(name);
      git(t.source, 'clone', '-q', '--no-local', t.source, join(path, 'code'));
      return path;
    };
    const old = make('shop-export-old');
    const busy = make('shop-export-busy');
    const local = make('shop-export-local');
    git(join(local, 'code'), 'commit', '--allow-empty', '-qm', 'local');
    const other = make('shop-other-old');
    const young = make('shop-export-young');
    const foreign = make('shop-export-foreign');
    const unrelated = join(t.base, 'other-repo');
    git(t.source, 'clone', '-q', '--no-local', t.source, unrelated);
    git(join(foreign, 'code'), 'remote', 'set-url', 'origin', unrelated);
    const inspected: string[] = [];
    const modified = t.world.now;
    t.world.open.push(join(busy, 'a'));
    const pass = () =>
      t.installed('on', {
        projects: [{ home: t.home, repo: unrelated }],
        run: (cmd: string, args: string[], options: Parameters<Runner>[2]) => {
          if (cmd === 'git' && args[0] === '-C') inspected.push(args[1]!);
          return t.run(cmd, args, options);
        },
        lstat: (path: string) => {
          const stat = lstatSync(path);
          if (path === young) stat.mtimeMs = modified + 12 * HOUR;
          return stat;
        },
        scratchSweep: [
          { repo: t.source, patterns: ['shop-export-*'], minAgeHours: 24 },
          { repo: t.source, patterns: ['shop-export-*'], minAgeHours: 72 },
        ],
      });
    t.world.now += 48 * HOUR;
    expect(pass()).toBe('dry');
    expect(t.out.join('\n')).toContain('would delete ' + JSON.stringify(old));
    expect(t.out.join('\n')).toContain('changed within project minimum age');
    expect(inspected).not.toContain(join(young, 'code'));
    expect(t.out.join('\n')).toContain('unknown checkout origin');
    expect(existsSync(old)).toBe(true);
    t.world.now += 24 * HOUR;
    expect(pass()).toBe('swept');
    expect(existsSync(old)).toBe(false);
    for (const path of [busy, local, other, young, foreign])
      expect(existsSync(path)).toBe(true);
  });

  test('keeps loose files beside a checkout outside a review', () => {
    const t = clones();
    const mixed = t.folder('task-work', { 'notes.md': 'only copy' });
    git(t.source, 'clone', '-q', t.source, join(mixed, 'code'));
    t.pass();
    t.world.now += 24 * HOUR;
    t.pass();
    expect(readFileSync(join(mixed, 'notes.md'), 'utf8')).toBe('only copy');
  });

  function rotation() {
    const t = clones();
    const clean = t.clone('example');
    const copied = new Map<string, string>();
    const run: Runner = (cmd, args, opts) => {
      if (cmd === 'git' && args[0] === '-C' && args[1] !== t.source) {
        const key = args.slice(2).join(' ');
        if (!copied.has(key)) {
          const result = t.run(cmd, ['-C', clean, ...args.slice(2)], opts);
          if (result.code !== 0 || result.stderr)
            throw new Error('could not record clean clone');
          copied.set(key, result.stdout);
        }
        return {
          code: 0,
          stdout: copied.get(key)!.replaceAll(clean, args[1]!),
          stderr: '',
        };
      }
      return t.run(cmd, args, opts);
    };
    const dirs = [clean];
    for (let i = 1; i < 70; i++) {
      const folder = t.folder('copy-' + i, {});
      mkdirSync(join(folder, '.git'));
      dirs.push(folder);
    }
    return { ...t, dirs, run };
  }

  test('the installed slice prioritizes listed work and finishes a thousand checkouts in eleven ticks', () => {
    const t = rotation();
    // Size reporting walks the same retained folders on every tick. Exercise
    // its unavailable result here and the real helper in the size tests.
    fixture.skipSizes = true;
    onTestFinished(() => {
      fixture.skipSizes = false;
    });
    const before = t.world.now;
    for (let i = 70; i < 1000; i++) {
      const folder = t.folder('copy-' + i, {});
      mkdirSync(join(folder, '.git'));
      t.dirs.push(folder);
    }
    const run = (tick: number) => {
      t.world.now = before + tick * HOUR;
      t.installed('on', { checkoutLimit: undefined, run: t.run });
    };
    // Use the installed default via the unmodified sweep entry point.
    for (let i = 0; i < 11; i++) {
      run(i);
      expect(t.out.join('\n')).toContain(
        'dry: ' + Math.min(96, 1000 - i * 96) + ' folders',
      );
    }
    for (let h = 24; h < 34; h++) {
      run(h);
      expect(t.dirs.every((path) => existsSync(path))).toBe(true);
    }
    run(34);
    expect(t.dirs.filter(existsSync)).toHaveLength(960);
    const first = t.folder('000-first-seen', {});
    mkdirSync(join(first, '.git'));
    run(48);
    expect(t.dirs.filter(existsSync)).toHaveLength(864);
    expect(existsSync(first)).toBe(true);
    expect(t.out.join('\n')).toContain('checkout deferred');
  });

  test('unchanged unsaved clones skip Git, but a file edit invalidates that hold', () => {
    const t = clones();
    const dir = t.clone('work');
    writeFileSync(join(dir, 'file'), 'only copy');
    const sibling = t.clone('zz-sibling');
    writeFileSync(join(sibling, 'file'), 'other copy');
    let siblingCalls = 0;
    let calls = 0;
    const run: Runner = (cmd, args, opts) => {
      if (cmd === 'git' && args[1] === dir) calls++;
      if (cmd === 'git' && args[1] === sibling) siblingCalls++;
      return t.run(cmd, args, opts);
    };
    const slice = () => t.installed('on', { run, checkoutLimit: 1 });
    slice();
    expect(calls).toBeGreaterThan(0);
    calls = 0;
    t.world.now += HOUR;
    slice();
    expect(t.out.join('\n')).not.toContain('checkout deferred');
    expect(siblingCalls).toBeGreaterThan(0);
    siblingCalls = 0;
    t.folder('unrelated');
    t.world.now += 24 * HOUR;
    slice();
    expect(t.out.join('\n')).toContain('checkout deferred');
    t.world.now += HOUR;
    slice();
    expect(siblingCalls).toBe(0);
    expect(readFileSync(join(sibling, 'file'), 'utf8')).toBe('other copy');
    expect(calls).toBe(0);
    expect(readFileSync(join(dir, 'file'), 'utf8')).toBe('only copy');
    writeFileSync(join(dir, 'file'), 'saved');
    t.world.now += 24 * HOUR;
    t.pass(run);
    expect(calls).toBeGreaterThan(0);
    expect(existsSync(dir)).toBe(true);
    t.world.now += 24 * HOUR;
    t.pass(run);
    expect(existsSync(dir)).toBe(false);
  });

  test('70 clean folders and one oversized folder drain in exactly eleven uneven invocations with no early deletion', () => {
    const t = rotation();
    const huge = t.folder('000-too-many', {});
    for (let i = 0; i < 33; i++)
      mkdirSync(join(huge, String(i), '.git'), { recursive: true });
    const plain = t.folder('plain');
    const other = t.folder('notes');
    t.world.open.push(join(other, 'a'));
    const start = t.world.now;
    // The first listing spends a tick on the oversized folder. Every
    // subsequent deletion requires a completed dry recheck of this rotation.
    const tick = (hour: number) => {
      t.world.now = start + hour * HOUR + (hour % 2 === 0 ? 900 : 0);
      t.pass(t.run);
      return t.dirs.filter((path) => existsSync(path)).length;
    };
    for (const hour of [0, 1, 2, 3, 24, 25, 26]) {
      expect(tick(hour)).toBe(70);
      if (hour === 0)
        expect(t.out.join('\n')).toContain('folder exceeds checkout budget');
      expect(existsSync(plain)).toBe(true);
    }
    const rest = tick(27);
    expect(
      rest,
      t.out
        .filter((line) => !line.includes('largest'))
        .slice(-5)
        .join('\n'),
    ).toBe(64);
    expect(existsSync(plain)).toBe(true);
    expect(tick(48)).toBe(64);
    expect(existsSync(plain)).toBe(false);
    expect(tick(49)).toBe(32);
    expect(tick(50)).toBe(0);
    expect(existsSync(huge)).toBe(true);
    expect(existsSync(other)).toBe(true);
    expect(
      readdirSync(t.root)
        .filter((name) => name !== MARKER)
        .sort(),
    ).toEqual(['000-too-many', 'notes']);
  });

  test('a slow candidate leaves the next hourly slice free and its reason is logged', () => {
    const t = rotation();
    const slow = t.folder('000-too-slow', {});
    mkdirSync(join(slow, '.git'));
    const original = Date.now;
    let time = original();
    const now = vi.spyOn(Date, 'now').mockImplementation(() => time);
    try {
      const run: Runner = (cmd, args, opts) => {
        if (cmd === 'git' && args[1] === slow) time += 61_000;
        return t.run(cmd, args, opts);
      };
      t.pass(run);
      expect(t.out.join('\n')).toContain(
        JSON.stringify(slow) + ': folder exceeds time limit',
      );
      t.world.now += HOUR;
      t.pass(run);
      expect(t.out.join('\n')).toContain('dry: 32 folders');
      expect(existsSync(slow)).toBe(true);
    } finally {
      now.mockRestore();
    }
  });

  test('hourly work survives a rotation beyond 48 hours and a short gap between ticks', () => {
    const t = rotation();
    const start = t.world.now;
    const left = (hour: number) => {
      t.world.now = start + hour * HOUR;
      t.pass(t.run);
      return t.dirs.filter(existsSync).length;
    };
    // Twenty-hour gaps keep the tail in progress. A pass covers three
    // slices, so the first listing is 60 hours old at its next turn.
    for (const hour of [0, 20, 40, 60, 80]) expect(left(hour)).toBe(70);
    expect(left(100)).toBe(64);
    expect(left(120)).toBe(32);
    expect(left(140)).toBe(0);
  });

  test('a late dry slice noticing reuse holds all the slices', () => {
    const t = rotation();
    for (let i = 0; i < 3; i++) {
      t.pass(t.run);
      t.world.now += HOUR;
    }
    const victim = [...t.dirs].sort().at(-1)!;
    writeFileSync(join(victim, 'new'), 'unsaved');
    t.world.now += 21 * HOUR;
    for (let i = 0; i < 3; i++) {
      t.pass(t.run);
      t.world.now += HOUR;
    }
    expect(t.out.join('\n')).toContain('held:');
    expect(t.dirs.every((path) => existsSync(path))).toBe(true);
  });

  test.each([true, false])(
    'partial GraphQL answers require a scoped error (path %s)',
    (scoped) => {
      const good = 'a'.repeat(40);
      const bad = 'b'.repeat(40);
      const meter = { limit: 5000, remaining: 4500 };
      const proof = new CommitProof((_cmd, args) => {
        if (args[1] !== 'graphql')
          return {
            code: 0,
            stderr: '',
            stdout: JSON.stringify({
              resources: { core: meter, graphql: meter },
            }),
          };
        const reply = {
          data: {
            r0: { object: { oid: good } },
            r1: { object: { oid: bad } },
            p0: { pullRequest: { number: 3, state: 'CLOSED' } },
          },
          errors: [
            {
              type: 'NOT_FOUND',
              path: scoped ? ['p0', 'pullRequest'] : undefined,
            },
            { path: ['r1', 'object'] },
          ],
        };
        return {
          code: 1,
          stderr: 'gh: unresolved',
          stdout: JSON.stringify(reply),
        };
      });
      proof.check(PRODUCT_REPO, good);
      proof.check(PRODUCT_REPO, bad);
      proof.pull(PRODUCT_REPO, 3, good);
      proof.resolve();
      expect(proof.check(PRODUCT_REPO, good)).toBe(scoped);
      expect(proof.check(PRODUCT_REPO, bad)).toBe(false);
      expect(proof.pull(PRODUCT_REPO, 3, good)).toBe(false);
    },
  );

  test('a warm commit receipt never replaces the final local or process checks', () => {
    const t = clones();
    const dirs = ['clean', 'edited', 'stashed', 'branch', 'busy'].map((name) =>
      t.clone(name),
    );
    const [clean, edited, stashed, branch, busy] = dirs as [
      string,
      string,
      string,
      string,
      string,
    ];
    for (const dir of dirs) {
      git(
        dir,
        'remote',
        'set-url',
        'origin',
        'https://github.com/' + PRODUCT_REPO + '.git',
      );
      git(dir, 'checkout', '--detach', '-q');
    }
    git(clean, 'commit', '--allow-empty', '-qm', 'confirmed');
    for (const dir of dirs.slice(1)) {
      git(dir, 'fetch', '-q', clean, 'HEAD');
      git(dir, 'checkout', '--detach', '-q', 'FETCH_HEAD');
    }
    const oid = git(clean, 'rev-parse', 'HEAD');
    let requests = 0;
    const run: Runner = (cmd, args, opts) => {
      if (cmd !== 'gh') return t.run(cmd, args, opts);
      requests++;
      const meter = { limit: 5000, remaining: 4500 };
      const reply =
        args[1] === 'graphql'
          ? {
              data: {
                r0: {
                  id: 'R_local',
                  nameWithOwner: PRODUCT_REPO,
                  object: { oid },
                },
              },
            }
          : { resources: { core: meter, graphql: meter } };
      return { code: 0, stdout: JSON.stringify(reply), stderr: '' };
    };
    t.pass(run);
    expect(requests).toBeGreaterThan(0);
    requests = 0;
    t.world.now += 24 * HOUR;
    t.world.onDf = () => {
      t.world.onDf = () => {};
      writeFileSync(join(edited, 'file'), 'changed');
      writeFileSync(join(stashed, 'file'), 'mine');
      git(stashed, 'stash', 'push', '-q');
      git(branch, 'checkout', '-qb', 'new-local');
      git(branch, 'commit', '--allow-empty', '-qm', 'private');
      git(branch, 'checkout', '--detach', '-q', oid);
      t.world.open.push(join(busy, 'file'));
    };
    t.pass(run);
    expect(requests).toBe(0);
    expect(dirs.map((path) => existsSync(path))).toEqual([
      false,
      true,
      true,
      true,
      true,
    ]);
  });

  test('positive receipts last a week, are scoped to the remote ID, and go cold on corruption', () => {
    const t = clones();
    const repo = PRODUCT_REPO.toLowerCase();
    const first = t.clone('cached');
    git(first, 'checkout', '--detach', '-q');
    git(first, 'commit', '--allow-empty', '-qm', 'cached');
    const oid = git(first, 'rev-parse', 'HEAD');
    const file = join(t.home, 'scratch-sweep-commits.json');
    let asks = 0;
    const run: Runner = (cmd, args, opts) => {
      if (cmd !== 'gh') return t.run(cmd, args, opts);
      const meter = { limit: 5000, remaining: 4500 };
      const response =
        args[1] === 'graphql'
          ? {
              data: {
                r0: { id: 'R_known', nameWithOwner: repo, object: { oid } },
              },
            }
          : { resources: { core: meter, graphql: meter } };
      if (args[1] === 'graphql') asks++;
      return { code: 0, stdout: JSON.stringify(response), stderr: '' };
    };
    const now = t.world.now;
    const proof = new CommitProof(run, file, now);
    expect(proof.check(repo, oid)).toBe(false);
    proof.resolve();
    proof.persist();
    const warm = new CommitProof(run, file, now + 6 * 24 * HOUR);
    expect(warm.check(repo, oid)).toBe(true);
    warm.resolve();
    expect(asks).toBe(1);
    expect(warm.check('example/another', oid)).toBe(false);
    expect(warm.check(repo, '0'.repeat(40))).toBe(false);
    expect(
      new CommitProof(run, file, now + 7 * 24 * HOUR).check(repo, oid),
    ).toBe(false);
    writeFileSync(
      file,
      readFileSync(file, 'utf8').replace('R_known', 'R_forged'),
    );
    expect(new CommitProof(run, file, now).check(repo, oid)).toBe(false);
    writeFileSync(file, '{');
    expect(new CommitProof(run, file, now).check(repo, oid)).toBe(false);
  });

  test('batches detached heads, saves API quota, and keeps uncertain answers and stashes', () => {
    const t = clones();
    const detached = (name: string) => {
      const dir = t.clone(name);
      git(
        dir,
        'remote',
        'set-url',
        'origin',
        'https://github.com/' + PRODUCT_REPO + '.git',
      );
      git(dir, 'checkout', '--detach', '-q');
      git(dir, 'commit', '-qm', name, '--allow-empty');
      return dir;
    };
    const first = detached('first');
    for (let i = 0; i < 41; i++)
      git(first, 'commit', '--allow-empty', '-qm', 'chain-' + i);
    const parent = git(first, 'rev-parse', 'HEAD^');
    const second = detached('second');
    const pair = t.folder('two-checkouts', {});
    const third = detached('no-answer');
    const shallow = t.clone('shallow');
    git(
      shallow,
      'remote',
      'set-url',
      'origin',
      'https://github.com/' + PRODUCT_REPO + '.git',
    );
    git(shallow, 'checkout', '-qb', 'side');
    git(shallow, 'commit', '-qm', 'side', '--allow-empty');
    git(shallow, 'checkout', '-qb', 'tip', 'HEAD^');
    git(shallow, 'commit', '-qm', 'tip', '--allow-empty');
    git(shallow, 'merge', '--no-ff', '-qm', 'shallow merge', 'side');
    const parents = git(shallow, 'show', '-s', '--format=%P', 'HEAD').split(
      ' ',
    );
    writeFileSync(join(shallow, '.git', 'shallow'), parents.join('\n') + '\n');
    const mergeTip = git(shallow, 'rev-parse', 'HEAD');
    // Simulate a shallow PR checkout with only the detached tip in the
    // local log. Both parent commits are the two shallow boundaries.
    git(shallow, 'reflog', 'expire', '--expire=now', '--all');
    const stash = detached('stash');
    writeFileSync(join(stash, 'file'), 'local');
    git(stash, 'stash', 'push', '-q');
    const ids = [first, second, third].map((dir) =>
      git(dir, 'rev-parse', 'HEAD'),
    );
    renameSync(first, join(pair, 'first'));
    renameSync(second, join(pair, 'second'));
    let calls = 0;
    let remaining = 100;
    const run: Runner = (cmd, args, opts) => {
      if (cmd !== 'gh') return t.run(cmd, args, opts);
      const meter = { limit: 5000, remaining };
      let reply: unknown = { resources: { core: meter, graphql: meter } };
      if (args[1] === 'graphql') {
        calls++;
        const ask = args.at(-1)!;
        expect(ask).not.toContain(git(stash, 'rev-parse', 'HEAD'));
        expect(ask).not.toContain(parent);
        const data: Record<string, unknown> = {};
        for (const match of ask.matchAll(
          /(r[0-9]+):repository.*?object\(oid:"([a-f0-9]+)"/g,
        )) {
          const oid = match[2]!;
          if (ids.slice(0, 2).includes(oid) || oid === mergeTip)
            data[match[1]!] = {
              id: 'R_local',
              nameWithOwner: PRODUCT_REPO,
              object: { oid },
            };
        }
        reply = { data };
      }
      return { code: 0, stdout: JSON.stringify(reply), stderr: '' };
    };
    t.pass(run);
    expect(calls).toBe(0);
    const plain = t.folder('other');
    remaining = 4500;
    t.world.now += 24 * HOUR;
    expect(t.pass(run)).toBe('swept');
    // Cold-cache outage: no receipt can stand in for a missing reply.
    unlinkSync(join(t.home, 'scratch-sweep-commits.json'));
    remaining = 0;
    t.world.now += 24 * HOUR;
    expect(t.pass(run)).toBe('swept');
    expect(existsSync(join(pair, 'first'))).toBe(true);
    expect(existsSync(plain)).toBe(false);
    remaining = 4500;
    for (let i = 0; i < 2; i++) {
      t.world.now += 24 * HOUR;
      t.pass(run);
    }
    expect(calls).toBe(3);
    expect(existsSync(shallow)).toBe(false);
    expect(existsSync(join(pair, 'first'))).toBe(false);
    expect(existsSync(join(pair, 'second'))).toBe(false);
    expect(existsSync(pair)).toBe(false);
    expect(existsSync(third)).toBe(true);
    expect(existsSync(stash)).toBe(true);
  });

  test('checks both sides of a same-file merge without touching checkout objects', () => {
    const t = clones();
    const lines = Array.from({ length: 25 }, (_, i) => String(i) + '\n');
    const file = join(t.source, 'file');
    writeFileSync(file, lines.join(''));
    git(t.source, 'commit', '-qam', 'start');
    git(t.source, 'checkout', '-qb', 'feature');
    writeFileSync(file, lines.join('').replace(/^0/, 'side'));
    git(t.source, 'commit', '-qam', 'side');
    git(t.source, 'checkout', '-q', 'main');
    writeFileSync(file, lines.join('').replace('24', 'tip'));
    git(t.source, 'commit', '-qam', 'tip');
    const merged = t.clone('same-file');
    git(
      merged,
      'remote',
      'set-url',
      'origin',
      'https://github.com/' + PRODUCT_REPO + '.git',
    );
    git(merged, 'merge', '--no-ff', '-qm', 'temporary', 'origin/feature');
    const before = snapshot(merged);
    t.pass();
    expect(snapshot(merged).every((line) => before.includes(line))).toBe(true);
    t.world.now += 24 * HOUR;
    t.pass();
    expect(existsSync(merged), t.out.join('\n')).toBe(false);
  });

  test('checks a clean merge against both saved parents and retains a merge with a local edit', () => {
    const t = clones();
    git(t.source, 'checkout', '-qb', 'feature');
    writeFileSync(join(t.source, 'second'), 'pushed');
    git(t.source, 'add', 'second');
    git(t.source, 'commit', '-qm', 'feature');
    git(t.source, 'checkout', '-q', 'main');
    writeFileSync(join(t.source, 'first'), 'base');
    git(t.source, 'add', 'first');
    git(t.source, 'commit', '-qm', 'base');
    const merged = t.clone('merged');
    const edited = t.clone('extra');
    for (const path of [merged, edited]) {
      git(
        path,
        'remote',
        'set-url',
        'origin',
        'https://github.com/' + PRODUCT_REPO + '.git',
      );
      git(path, 'merge', '--no-ff', '-qm', 'temporary', 'origin/feature');
    }
    writeFileSync(join(edited, 'second'), 'only here');
    git(edited, 'commit', '-qam', 'extra', '--amend');
    const before = snapshot(merged);
    t.pass();
    expect(
      snapshot(merged)
        .filter((line) => !before.includes(line))
        .map((line) => line.split(' ')[0]),
    ).toEqual([]);

    t.world.now += 24 * HOUR;
    t.pass();
    expect(existsSync(merged), t.out.join('\n')).toBe(false);
    expect(existsSync(edited)).toBe(true);
  });

  test('advances past the checkout budget even when the first group cannot be removed', () => {
    const t = clones();
    const seen = new Set<string>();
    // The first unreadable git answer holds each checkout. An old folder
    // without a checkout still follows the usual two passes.
    const run: Runner = (cmd, args, options) => {
      if (cmd === 'git' && args[0] === '-C' && args[1] !== t.source) {
        seen.add(args[1]!);
        return { code: 1, stdout: '', stderr: 'unavailable' };
      }
      return t.run(cmd, args, options);
    };
    const other = t.folder('ordinary');
    for (let i = 0; i < 40; i++) mkdirSync(join(t.folder('code-' + i), '.git'));
    t.pass(run);
    expect(seen.size, t.out.join('\n')).toBe(32);
    t.world.now += HOUR;
    t.pass(run);
    expect(seen.size).toBe(40);
    t.world.now += 23 * HOUR;
    t.pass(run);
    expect(existsSync(other)).toBe(true);
    t.world.now += HOUR;
    expect(t.pass(run)).toBe('swept');
    const late = t.folder('later');
    t.world.now += 23 * HOUR;
    t.pass(run);
    expect(existsSync(other)).toBe(false);
    expect(existsSync(late)).toBe(true);
    t.world.now += HOUR;
    t.pass(run);
    t.world.now += 23 * HOUR;
    t.pass(run);
    expect(t.out.join('\n')).toContain('checkout deferred to next pass');
    expect(existsSync(late)).toBe(false);
    expect(
      readdirSync(t.root).filter((name) => name.startsWith('code-')),
    ).toHaveLength(40);
  });

  test('a crashed local run leaves only its private log after two checks of its owner and open files', () => {
    const t = setup();
    const run = t.folder('contract-local-abC123', {});
    chmodSync(run, 0o700);
    const suite = (i: number, kind: string) => {
      const part = 'p' + i;
      const dir = join(run, part);
      mkdirSync(dir, { mode: 0o700 });
      mkdirSync(join(dir, 'factory', '.git'), { recursive: true });
      const marker =
        JSON.stringify({
          pid: process.pid,
          start:
            kind === 'live' ? processStart(process.pid) : 'different start',
          run: 'contract-local-abC123',
          part,
          token: randomUUID(),
        }) + '\n';
      const log = join(run, part + '.log');
      const owner = join(dir, 'owner');
      writeFileSync(log, kind === 'wrong' ? 'different' : marker, {
        mode: 0o600,
      });
      if (kind === 'symlink') symlinkSync(log, owner);
      else if (kind !== 'unmarked')
        writeFileSync(owner, marker, { mode: 0o600 });
      return dir;
    };
    const crash = suite(1, 'dead');
    const live = suite(2, 'live');
    const other = suite(3, 'unmarked');
    const wrong = suite(4, 'wrong');
    const link = suite(5, 'symlink');
    const open = suite(6, 'open');
    const noPid = suite(7, 'dead');
    const gone =
      JSON.stringify({
        pid: 2147483647,
        start: 'a previous start',
        run: 'contract-local-abC123',
        part: 'p7',
        token: randomUUID(),
      }) + '\n';
    writeFileSync(join(noPid, 'owner'), gone);
    writeFileSync(join(run, 'p7.log'), gone);
    const outside = join(t.base, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(run, 'p8'));
    t.world.open.push(join(open, 'factory', 'file'));
    t.world.now = Date.now() + 23 * HOUR;
    t.pass();
    expect(t.out.join('\n')).not.toContain(
      'would delete ' + JSON.stringify(crash),
    );
    t.world.now += 24 * HOUR;
    t.pass();
    expect(existsSync(crash)).toBe(true);
    t.world.now += 24 * HOUR;
    t.pass();
    expect(existsSync(crash)).toBe(false);
    expect(existsSync(noPid)).toBe(false);
    for (const dir of [
      live,
      other,
      wrong,
      link,
      open,
      outside,
      join(run, 'p8'),
    ])
      expect(existsSync(dir)).toBe(true);
    for (let n = 1; n <= 7; n++)
      expect(existsSync(join(run, 'p' + n + '.log'))).toBe(true);
  });

  test('kept reviews cannot spend a pull alias before an eligible folder', () => {
    const t = clones();
    const rows = [1, 2].map((number) => {
      const id = '12345678-1234-4234-8234-' + String(number).padStart(12, '0');
      const folder = t.folder('review-' + id, { 'notes.md': 'notes' });
      const clone = join(folder, 'code');
      git(t.source, 'clone', '-q', '--no-local', t.source, clone);
      writeFileSync(join(clone, 'file'), 'unsaved');
      return {
        id,
        repo: PRODUCT_REPO,
        number,
        reviewer: 'g5',
        proofPlan: false,
        head: git(t.source, 'rev-parse', 'HEAD'),
        status: 'failed',
        requestedAt: '2026-11-02T00:00:00.000Z',
        attempts: 1,
        agent: LIVE.replace(/^a/, '1'),
        archivedAt: '2026-11-03T00:00:00.000Z',
      };
    });
    writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
    const calls: string[] = [];
    const run: Runner = (cmd, args, opts) => {
      if (cmd !== 'gh') return t.run(cmd, args, opts);
      calls.push(args.at(-1)!);
      const meter = { limit: 5000, remaining: 4500 };
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          resources: { core: meter, graphql: meter },
          data: { p0: { pullRequest: { number: 2, state: 'CLOSED' } } },
        }),
      };
    };
    t.pass(run);
    expect(calls).toEqual([]);
    const later = join(t.root, 'review-' + rows[1]!.id);
    writeFileSync(join(later, 'code', 'file'), 'saved');
    t.world.now += 24 * HOUR;
    t.pass(run);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain('p0:repository');
    expect(calls[1]).toContain('pullRequest(number:2)');
    expect(calls[1]).not.toContain('pullRequest(number:1)');
    expect(t.out.join('\n')).toContain('would delete ' + JSON.stringify(later));
  });

  test('per-project history combines live and monthly records and isolates an unreadable row or source', () => {
    const t = clones();
    const other = join(t.base, 'second');
    mkdirSync(other);
    const live = join(other, 'review-sessions.json');
    const archive = join(other, 'review-sessions-archive-2026-11.jsonl');
    const make = (n: number) => {
      const id = '12345678-1234-4234-8234-' + String(n).padStart(12, '0');
      const dir = t.folder('review-' + id, { 'notes.md': 'test' });
      git(t.source, 'clone', '-q', '--no-local', t.source, join(dir, 'code'));
      return { id, dir };
    };
    const unknown = t.folder('review-76543210-0000-4000-8000-000000000042', {
      'notes.md': 'unconfirmed',
    });
    const ids = Array.from({ length: 11 }, (_, i) => make(i));
    const archived = (i: number) => ({
      id: ids[i]!.id,
      repo: 'example/other',
      number: i + 1,
      reviewer: 'g5',
      proofPlan: false,
      head: git(t.source, 'rev-parse', 'HEAD'),
      status: 'finished',
      requestedAt: '2026-11-02T00:00:00.000Z',
      attempts: 1,
      agent: LIVE.replace(/^a/, '1'),
      archivedAt: '2026-11-03T00:00:00.000Z',
      verdict: { word: 'APPROVE', id: 42 },
    });
    const undecided = (i: number) => ({
      ...archived(i),
      verdict: undefined,
      status: 'failed',
    });
    writeFileSync(join(t.home, 'review-sessions.json'), 'invalid');
    writeFileSync(
      join(t.home, 'review-sessions-archive.jsonl'),
      JSON.stringify({ ...archived(9), repo: PRODUCT_REPO }) + '\n',
    );
    writeFileSync(
      live,
      JSON.stringify([
        archived(0),
        { ...archived(1), head: 'damaged' },
        { ...archived(3), archivedAt: undefined, status: 'active' },
        {
          ...archived(7),
          head: 'f'.repeat(40),
          number: 7,
          requestedAt: '2026-11-04T00:00:00Z',
        },
      ]),
    );
    writeFileSync(
      archive,
      [
        archived(2),
        'damaged',
        archived(3),
        undecided(4),
        undecided(5),
        undecided(6),
        undecided(8),
        undecided(10),
      ]
        .map((item) => (item === 'damaged' ? '{' : JSON.stringify(item)))
        .join('\n') + '\n',
    );
    const warm = t.clone('receipt');
    git(
      warm,
      'remote',
      'set-url',
      'origin',
      'https://github.com/' + PRODUCT_REPO + '.git',
    );
    git(warm, 'checkout', '--detach', '-q');
    git(warm, 'commit', '--allow-empty', '-qm', 'receipt');
    const tip = git(warm, 'rev-parse', 'HEAD');
    let outage = false;
    let checks = 0;
    const run: Runner = (cmd, args, opts) => {
      if (cmd !== 'gh') return t.run(cmd, args, opts);
      const meter = { limit: 5000, remaining: outage ? 100 : 4500 };
      let reply: unknown = { resources: { core: meter, graphql: meter } };
      if (args[1] === 'graphql') {
        checks++;
        const data: Record<string, unknown> = {};
        if (args.at(-1)!.includes(tip))
          data.r0 = {
            id: 'R_warm',
            nameWithOwner: PRODUCT_REPO,
            object: { oid: tip },
          };
        for (const m of args
          .at(-1)!
          .matchAll(/(p[0-9]+):repository.*?pullRequest\(number:([0-9]+)\)/g)) {
          const n = Number(m[2]);
          if ([5, 6].includes(n))
            data[m[1]!] = {
              pullRequest: { number: n, state: n === 5 ? 'MERGED' : 'CLOSED' },
            };
        }
        reply = { data };
      }
      return { code: 0, stdout: JSON.stringify(reply), stderr: '' };
    };
    const pass = () => t.pass(run, [{ repo: 'example/other', home: other }]);
    rmSync(join(ids[8]!.dir, 'code'), { recursive: true });
    pass();
    expect(t.out.join('\n')).toContain('live table');
    expect(t.out.join('\n')).toContain(ids[1]!.id);
    expect(t.out.join('\n')).toContain('line 2');
    t.world.now += 24 * HOUR;
    outage = true;
    expect(pass()).toBe('swept');
    expect(existsSync(warm)).toBe(false);
    expect(existsSync(ids[4]!.dir)).toBe(true);
    expect(existsSync(ids[8]!.dir)).toBe(true);
    const before = checks;
    outage = false;
    for (let n = 0; n < 2; n++) {
      t.world.now += 24 * HOUR;
      pass();
      expect(checks).toBeGreaterThan(before);
      expect(existsSync(ids[4]!.dir)).toBe(n === 0);
    }
    expect(existsSync(unknown)).toBe(true);
    expect(existsSync(ids[9]!.dir)).toBe(true);
    for (const [i, one] of ids.entries())
      expect(
        existsSync(one.dir),
        'fixture ' +
          i +
          ' ' +
          t.out.filter((v) => v.includes(one.id)).join(' '),
      ).toBe([1, 3, 8, 9, 10].includes(i));
  });

  test('a new live request during the deletion pass protects notes even after archived proof', () => {
    const t = clones();
    const id = randomUUID();
    const dir = t.folder('review-' + id, { 'notes.md': 'keep' });
    const file = join(t.home, 'review-sessions.json');
    const row = {
      id,
      repo: PRODUCT_REPO,
      number: 5,
      reviewer: 'g5',
      proofPlan: false,
      head: git(t.source, 'rev-parse', 'HEAD'),
      status: 'finished',
      requestedAt: '2026-11-02T00:00:00Z',
      attempts: 1,
      agent: LIVE,
      archivedAt: '2026-11-03T00:00:00Z',
      verdict: { word: 'APPROVE', id: 42 },
    };
    writeFileSync(file, JSON.stringify([row]));
    t.pass();
    expect(t.out.join('\n')).toContain('would delete ' + JSON.stringify(dir));
    t.world.now += 24 * HOUR;
    t.world.onDf = () =>
      writeFileSync(
        file,
        JSON.stringify([
          {
            ...row,
            archivedAt: undefined,
            verdict: undefined,
            status: 'active',
          },
        ]),
      );
    t.pass();
    expect(existsSync(dir)).toBe(true);
  });

  test.each(['missing', 'corrupt', 'agent-lost', 'verified'])(
    'a clean review clone needs archive evidence (%s)',
    (kind) => {
      const t = clones();
      const id = randomUUID();
      const dir = t.folder('review-' + id);
      git(t.source, 'clone', '-q', '--no-local', t.source, join(dir, 'source'));
      const row = {
        id,
        repo: PRODUCT_REPO,
        number: 5,
        reviewer: 'g5',
        proofPlan: false,
        head: git(t.source, 'rev-parse', 'HEAD'),
        status: 'finished',
        requestedAt: '2026-11-02T00:00:00Z',
        attempts: 1,
        archivedAt: '2026-11-03T00:00:00Z',
        ...(kind === 'verified'
          ? { verdict: { word: 'APPROVE', id: 42 } }
          : { ended: 'agent-lost' }),
      };
      if (kind !== 'missing')
        writeFileSync(
          join(t.home, 'review-sessions.json'),
          kind === 'corrupt' ? '{' : JSON.stringify([row]),
        );
      t.world.now += 8 * 24 * HOUR;
      t.pass();
      expect(existsSync(dir)).toBe(true);
      t.world.now += 25 * HOUR;
      t.pass();
      expect(existsSync(dir), t.out.join(' ')).toBe(kind !== 'verified');
    },
  );

  test('only an archived review with a verdict can leave scratch notes beside a clean checkout', () => {
    const t = clones();
    const id = '12345678-1234-4234-8234-123456789012';
    const review = t.folder('review-' + id, { 'notes.md': 'experiment' });
    git(t.source, 'clone', '-q', '--no-local', t.source, join(review, 'code'));
    const row = {
      id,
      repo: PRODUCT_REPO,
      number: 1,
      reviewer: 'g5',
      proofPlan: false,
      head: git(t.source, 'rev-parse', 'HEAD'),
      status: 'finished',
      requestedAt: new Date().toISOString(),
      attempts: 1,
      verdict: { word: 'APPROVE', id: 123 },
    };
    const archivedAt = new Date().toISOString();
    const retired = ['stale', 'failed', 'withdrawn'].map((name, i) => {
      const key = id.slice(0, -1) + String(5 + i);
      const dir = t.folder('review-' + key);
      if (name === 'withdrawn')
        git(t.source, 'clone', '-q', '--no-local', t.source, join(dir, 'code'));
      return {
        dir,
        row: {
          ...row,
          id: key,
          archivedAt,
          status: name === 'withdrawn' ? 'finished' : name,
          verdict:
            name === 'withdrawn' ? { word: 'WITHDRAWN', id: 345 } : undefined,
        },
      };
    });
    const file = join(t.home, 'review-sessions.json');
    writeFileSync(
      file,
      JSON.stringify([row, ...retired.map((item) => item.row)]),
    );
    t.pass();
    expect(t.out.join('\n')).not.toContain(
      'would delete ' + JSON.stringify(review),
    );
    writeFileSync(
      file,
      JSON.stringify([
        { ...row, archivedAt: new Date().toISOString() },
        ...retired.map((item) => item.row),
      ]),
    );
    t.world.now += 24 * HOUR;
    t.pass();
    expect(existsSync(review)).toBe(true);
    t.world.now += 24 * HOUR;
    t.pass();
    expect(existsSync(review), t.out.join('\n')).toBe(false);
    for (const item of retired) expect(existsSync(item.dir)).toBe(false);
  });
});

describe('age of a session reservation in the daily sweep', () => {
  function session(kind: 'issue' | 'seat' = 'issue') {
    const t = setup();
    const name = sessionFolder({
      project: 'one',
      kind,
      task: kind === 'issue' ? '123' : 'lead',
    });
    const folder = t.folder(name, { [SESSION_MARKER]: name });
    chmodSync(folder, 0o700);
    const label = (kind === 'seat' ? 'seat:' : '') + name;
    const now = t.world.now;
    const record = (id: string, age?: number) => ({
      id,
      status: age === undefined ? 'idle' : 'closed',
      labels: { scratch: label },
      archivedAt:
        age === undefined ? null : new Date(now - age * HOUR).toISOString(),
    });
    let list = [record(GONE, 200)];
    const pass = (mode: SweepDeps['mode'] = 'on', options = {}) =>
      t.pass(mode, {
        runtime: { list: () => [{ id: LIVE, status: 'idle' }, ...list] },
        ...options,
      });
    const remains = () => existsSync(folder);
    return {
      ...t,
      name,
      path: folder,
      record,
      pass,
      remains,
      set: (...items: typeof list) => {
        list = items;
      },
    };
  }

  test.each(['issue', 'seat'] as const)(
    'holds every live owner and every recent archive for a %s',
    (kind) => {
      const t = session(kind);
      const duration = kind === 'seat' ? 168 : 24;
      t.world.now += 8 * 24 * HOUR;
      const at = (hours: number) => t.world.now - hours * HOUR;
      const old = t.record(GONE, 200);
      const agent = { ...t.record('second'), status: 'idle' };
      t.set(old, agent);
      t.pass();
      expect(t.out.join(' ')).toContain('reserved for a live session');
      t.world.now += 25 * HOUR;
      t.set(old, {
        ...agent,
        status: 'closed',
        archivedAt: new Date(at(duration - 1)).toISOString(),
      });
      t.pass();
      expect(t.out.join(' ')).toContain(
        kind === 'seat' ? 'standing session' : 'session archived',
      );
      expect(t.remains()).toBe(true);
      t.world.now += 25 * HOUR;
      t.pass();
      expect(t.remains()).toBe(true);
      t.world.now += 25 * HOUR;
      t.pass();
      expect(t.remains(), t.out.join(' ')).toBe(false);
    },
  );
  test.each(['issue', 'seat'] as const)(
    'a newer loose note restarts the %s clock',
    (kind) => {
      const t = session(kind);
      const dir = join(t.path, 'notes');
      mkdirSync(dir);
      const file = join(dir, 'draft');
      writeFileSync(file, 'newer than the marker');
      t.world.now = Date.now() + HOUR;
      t.pass();
      expect(t.out.join(' ')).toContain('changed in the last 24 h');
      t.world.now += 25 * HOUR;
      t.pass();
      if (kind === 'seat') {
        expect(t.out.join(' ')).toContain('standing session');
        t.world.now += 6 * 24 * HOUR;
        t.pass();
      }
      expect(readFileSync(file, 'utf8')).toBe('newer than the marker');
      t.world.now += 25 * HOUR;
      t.pass();
      expect(t.remains(), t.out.join(' ')).toBe(false);
    },
  );
  test('archive-only and malformed histories refuse the pass and a released owner keeps its folder', () => {
    const t = session();
    const old = t.record(GONE, 200);
    const live = { id: LIVE, status: 'idle' };
    t.world.now += 8 * 24 * HOUR;
    t.pass();
    t.world.now += 25 * HOUR;
    const pass = (...rows: unknown[]) =>
      t.pass('on', { runtime: { list: () => rows } });
    expect(pass(old)).toBe('refused');
    expect(pass(live, { ...old, labels: { scratch: 42 } })).toBe('refused');
    for (const owner of [
      { ...old, released: {} },
      { ...old, status: 'idle' },
    ]) {
      pass(live, owner);
      expect(t.remains()).toBe(true);
      expect(t.out.join(' ')).toContain('reserved for a live session');
      t.world.now += 25 * HOUR;
    }
  });

  test('missing history needs a week, and an unreadable listing never grants access', () => {
    const t = session();
    t.set();
    t.pass();
    expect(t.out.join(' ')).toContain('session history missing');
    t.world.now += 6 * 24 * HOUR;
    t.pass();
    expect(t.remains()).toBe(true);
    t.world.now += 25 * HOUR;
    expect(
      t.pass('on', {
        runtime: {
          list() {
            throw Error('offline');
          },
        },
      }),
    ).toBe('refused');
    expect(t.remains()).toBe(true);
    t.pass();
    expect(t.remains(), t.out.join(' ')).toBe(false);
  });
  test('a relaunch after the listing prevents deletion even if the workspace is elsewhere', () => {
    const t = session();
    t.pass();
    t.world.now += 25 * HOUR;
    t.world.onDf = () => t.set(t.record('successor'));
    t.pass();
    expect(t.remains()).toBe(true);
    expect(t.out.join(' ')).toContain('reserved for a live session');
  });
});
describe('the scratch sweep', () => {
  test.runIf(process.platform === 'darwin')(
    'APFS clones contribute shared blocks to neither folder',
    () => {
      const t = setup();
      const original = t.folder('original', { data: 'x'.repeat(1024 * 1024) });
      t.world.now = Date.now();
      t.pass('dry');
      expect(t.out.join('\n')).toContain(
        `largest kept "${original}" private 1048576 bytes`,
      );
      const copy = t.folder('copy', {});
      expect(
        spawnSync('cp', ['-c', join(original, 'data'), join(copy, 'data')])
          .status,
      ).toBe(0);
      t.world.now += 24 * HOUR;
      t.pass('dry');
      const rows = t.out.filter((line) => line.startsWith('largest kept'));
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(row).toContain('private 0 bytes');
    },
  );

  test('ranks ten kept folders by their own space without following links', () => {
    const t = setup();
    for (let i = 0; i < 10; i++) t.folder('small-' + i);
    const large = t.folder('z-large', { file: 'x'.repeat(1024 * 1024) });
    symlinkSync(large, join(t.root, 'small-0', 'outside'));
    t.world.now = Date.now();
    t.pass();
    const rows = t.out.filter((line) => line.startsWith('largest kept'));
    expect(rows).toHaveLength(10);
    expect(rows[0]).toContain(JSON.stringify(large));
    expect(rows[0]).toContain(
      process.platform === 'darwin' ? 'private ' : 'apparent only ',
    );
    const bytes = (line: string) => Number(/(\d+) bytes/.exec(line)?.[1]);
    expect(bytes(rows[0]!)).toBeGreaterThanOrEqual(1048576);
    expect(
      bytes(rows.find((line) => line.includes('/small-0"'))!),
    ).toBeLessThan(1048576);
    expect(rows[0]).toContain('changed in the last 24 h');
  });

  test('a deferred size is explicit and an exhausted tick skips measurement', () => {
    const t = setup();
    t.folder('busy');
    const report = execFileSync(
      'python3',
      ['-I', join(import.meta.dirname, '../sweep-size.py'), t.root, '0'],
      { input: JSON.stringify([t.root]), encoding: 'utf8' },
    );
    expect(report.trim()).toBe('deferred');
    const clock = vi.spyOn(Date, 'now');
    try {
      for (const elapsed of [169999.9999999, 170000]) {
        let tick = 0;
        clock.mockImplementation(() => tick);
        t.pass('dry', {
          out: (line: string) => {
            t.out.push(line);
            if (line.startsWith('dry:')) tick = elapsed;
          },
        });
        expect(t.out.join('\n')).toContain(
          elapsed === 170000
            ? 'kept sizes unavailable: tick time budget spent'
            : 'kept sizes incomplete',
        );
        t.world.now += 24 * HOUR;
      }
    } finally {
      clock.mockRestore();
    }
  });

  test('an unreadable directory leaves the size unavailable', () => {
    const t = setup();
    const folder = t.folder('busy');
    const child = join(folder, 'unreadable');
    mkdirSync(child, { mode: 0 });
    try {
      t.world.now = Date.now();
      t.pass();
      expect(t.out.join('\n')).toContain(
        `largest kept "${folder}" size unavailable`,
      );
    } finally {
      chmodSync(child, 0o700);
    }
  });

  test('the first pass only lists; a day later it deletes and logs what the disk gave back', () => {
    const t = setup();
    const old = [
      'shop-old',
      'backend-a-99999999',
      'frontend-x',
      'rm2-notes',
    ].map((name) => t.folder(name));
    expect(t.pass()).toBe('dry');
    expect(old.every((path) => existsSync(path))).toBe(true);
    expect(
      t.out.filter((line) => line.startsWith('would delete')),
    ).toHaveLength(4);
    // Not due again for a day.
    t.world.now += 23 * HOUR;
    expect(t.pass()).toBe('waiting');
    expect(t.out).toEqual([]);
    t.world.now += HOUR;
    expect(t.pass()).toBe('swept');
    expect(old.filter((path) => existsSync(path))).toEqual([]);
    expect(t.out.at(-1)).toMatch(/^swept: 4 folders; free .* freed$/);
    const report = sweepReport('scratch', () => {});
    t.out.forEach((line) => report.out(line));
    const at = new Date(t.world.now);
    report.finish(t.home, t.base, at);
    const week = new Date(at.getTime() + 7 * 86400000);
    expect(sweepLines(t.home, week)[0]).toMatch(
      /removed 4 folders .*free [0-9.]+ GiB to [0-9.]+ GiB/,
    );
  });

  test('a file and a link are never touched, nor what a link points to; a name decides nothing inside the root', () => {
    const t = setup();
    // The old name patterns are gone (owner, 2026-12-06): being in the root is
    // what makes a folder ours.
    const odd = t.folder('bb-12-proof');
    const outside = join(t.base, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'a'), 'x');
    writeFileSync(join(t.root, 'shop-file.md'), 'x');
    symlinkSync(outside, join(t.root, 'shop-link'));
    const holder = t.folder('shop-holder');
    symlinkSync(outside, join(holder, 'inside'));
    expect(t.twice()).toEqual(['dry', 'swept']);
    expect(existsSync(holder)).toBe(false);
    expect(existsSync(odd)).toBe(false);
    for (const path of [
      join(outside, 'a'),
      join(t.root, 'shop-file.md'),
      join(t.root, 'shop-link'),
      join(t.root, MARKER),
    ])
      expect(existsSync(path)).toBe(true);
  });

  test('another user’s folder in the root is never touched', () => {
    const t = setup();
    const theirs = t.folder('shop-theirs');
    const mine = t.folder('shop-mine');
    const lstat = (path: string) => {
      const found = lstatSync(path);
      return path === theirs
        ? Object.assign(Object.create(found), { uid: found.uid + 1 })
        : found;
    };
    expect(t.pass('on', { lstat })).toBe('dry');
    t.world.now += 24 * HOUR;
    expect(t.pass('on', { lstat })).toBe('swept');
    expect(t.out.join('\n')).not.toContain('shop-theirs');
    expect(existsSync(theirs)).toBe(true);
    expect(existsSync(mine)).toBe(false);
  });

  test.each([
    ['a live agent’s ID', 'shop-x-aaaaaaaa', 'a live session’s ID'],
    [
      'its provider session’s ID',
      'shop-x-bbbbbbbb.Ab12',
      'a live session’s ID',
    ],
    ['a roster role’s ID', 'shop-x-cccccccc', 'a live session’s ID'],
  ])('a name with %s is kept', (_, name, reason) => {
    const t = setup();
    const path = t.folder(name);
    t.twice();
    expect(existsSync(path)).toBe(true);
    expect(t.out.join('\n')).toContain(reason);
  });

  test('the ID of a closed session off the roster does not keep a folder', () => {
    const t = setup();
    const path = t.folder('shop-x-dddddddd');
    t.twice();
    expect(existsSync(path)).toBe(false);
  });

  test.each([
    [
      'a process has a file in it open',
      (t: ReturnType<typeof setup>, path: string) =>
        void t.world.open.push(join(path, 'a')),
    ],
    [
      'a running command names it',
      (t: ReturnType<typeof setup>, path: string) =>
        void (t.world.commands = `bash ${path}/run.sh`),
    ],
    [
      'a git worktree is registered inside',
      (t: ReturnType<typeof setup>, path: string) =>
        void t.world.worktrees.push(join(path, 'tree')),
    ],
    [
      'a current handover names it',
      (t: ReturnType<typeof setup>) =>
        writeFileSync(
          join(t.program, 'handover', 'platform.md'),
          'Scratch: /private/tmp/shop-busy/.',
        ),
    ],
    [
      'it holds a git checkout',
      (_: ReturnType<typeof setup>, path: string) =>
        mkdirSync(join(path, 'clone', '.git'), { recursive: true }),
    ],
    [
      'something deep inside changed within the day',
      (t: ReturnType<typeof setup>, path: string) => {
        mkdirSync(join(path, 'deep'));
        const file = join(path, 'deep', 'log');
        writeFileSync(file, 'x');
        const recent = new Date(t.world.now + 23 * HOUR);
        utimesSync(file, recent, recent);
      },
    ],
  ])('a folder is kept when %s', (_, use) => {
    const t = setup();
    const path = t.folder('shop-busy');
    const free = t.folder('shop-busy-not');
    use(t, path);
    t.twice();
    expect(existsSync(path)).toBe(true);
    // The control: a neighbour with a longer name goes.
    expect(existsSync(free)).toBe(false);
  });

  test('a scratch folder named only in a private standing handover is kept', () => {
    const t = setup();
    const kept = t.folder('shop-review-proof');
    const unused = t.folder('shop-unused-proof');
    const privateHandover = join(t.home, 'handover');
    mkdirSync(privateHandover);
    saveSeatState(t.home, []);
    const g6 = join(privateHandover, 'g6.md');
    writeFileSync(g6, `Current review uses ${kept}.\n`);
    writeFileSync(
      join(t.program, 'handover', 'g6.md'),
      `The handover moved to ${g6}.\n`,
    );
    expect(t.twice()).toEqual(['dry', 'swept']);
    expect(existsSync(kept)).toBe(true);
    expect(existsSync(unused)).toBe(false);
  });

  test.each(['missing', 'symlink'])(
    'initialized seat state with a %s private handover directory refuses the pass',
    (kind) => {
      const t = setup();
      const kept = t.folder('shop-review-proof');
      saveSeatState(t.home, []);
      if (kind === 'symlink')
        symlinkSync(join(t.program, 'handover'), join(t.home, 'handover'));
      expect(t.pass()).toBe('refused');
      expect(t.out.join('\n')).toContain('the handovers could not be read');
      if (kind === 'missing')
        expect(t.out.join(' ')).toContain('check the backup first');
      expect(existsSync(kept)).toBe(true);
    },
  );

  test('a name at the very end of one handover is found beside another', () => {
    const t = setup();
    const path = t.folder('shop-last');
    writeFileSync(join(t.program, 'handover', 'a.md'), 'Scratch: shop-last');
    writeFileSync(join(t.program, 'handover', 'b.md'), 'more');
    t.twice();
    expect(existsSync(path)).toBe(true);
  });

  test('an old handover in history or archive keeps nothing', () => {
    const t = setup();
    const path = t.folder('shop-done');
    for (const name of ['x-history-1.md', 'rm-archive-2.md'])
      writeFileSync(join(t.program, 'handover', name), 'Scratch: shop-done\n');
    t.twice();
    expect(existsSync(path)).toBe(false);
  });

  test.each([
    [
      'changed',
      (t: ReturnType<typeof setup>, path: string) => {
        const recent = new Date(t.world.now);
        utimesSync(join(path, 'a'), recent, recent);
      },
    ],
    [
      'open',
      (t: ReturnType<typeof setup>, path: string) =>
        void t.world.open.push(path),
    ],
  ])(
    'a listed folder found %s a day later holds the sweep dry, until the state is removed',
    (_, use) => {
      const t = setup();
      const used = t.folder('shop-used');
      const idle = t.folder('shop-idle');
      expect(t.pass()).toBe('dry');
      t.world.now += 24 * HOUR;
      use(t, used);
      expect(t.pass()).toBe('held');
      expect(t.out.join('\n')).toContain(
        `used again since it was listed: "${used}"`,
      );
      t.world.open.length = 0;
      t.world.now += 72 * HOUR;
      expect(t.pass()).toBe('held');
      expect(existsSync(idle)).toBe(true);
    },
  );

  test('a listed folder that is gone is not a use', () => {
    const t = setup();
    const path = t.folder('shop-here');
    const gone = t.folder('shop-gone');
    expect(t.pass()).toBe('dry');
    rmSync(gone, { recursive: true });
    t.world.now += 24 * HOUR;
    expect(t.pass()).toBe('swept');
    expect(existsSync(path)).toBe(false);
  });

  test('dry mode never deletes, and off does nothing', () => {
    const t = setup();
    const path = t.folder('shop-old');
    expect(t.pass('dry')).toBe('dry');
    t.world.now += 48 * HOUR;
    expect(t.pass('dry')).toBe('dry');
    expect(t.pass('off')).toBe('off');
    expect(existsSync(path)).toBe(true);
  });

  test('the off file stops a pass that would delete', () => {
    const t = setup();
    const path = t.folder('shop-old');
    expect(t.pass()).toBe('dry');
    writeFileSync(join(t.home, 'scratch-sweep.off'), '');
    t.world.now += 24 * HOUR;
    expect(t.pass()).toBe('off');
    expect(existsSync(path)).toBe(true);
  });

  test.each(['paseo', 'lsof', 'ps', 'git'])(
    'when %s cannot be read nothing is deleted, and the pass stays due',
    (command) => {
      const t = setup();
      const path = t.folder('shop-old');
      expect(t.pass()).toBe('dry');
      t.world.now += 24 * HOUR;
      t.world.fails = command;
      expect(t.pass()).toBe('refused');
      expect(existsSync(path)).toBe(true);
      t.world.fails = '';
      expect(t.pass()).toBe('swept');
    },
  );

  test('lsof that does not show this process is not trusted, nor a missing roster', () => {
    const t = setup();
    expect(t.pass('on', { cwd: '/nowhere' })).toBe('refused');
    expect(t.pass('on', { roster: () => null })).toBe('refused');
    expect(existsSync(join(t.home, 'scratch-sweep.json'))).toBe(false);
  });

  test('a file linked from outside is not counted as freed, one linked twice inside is counted once', () => {
    const t = setup();
    const big = 'x'.repeat(1024 * 1024);
    const path = t.folder('shop-links', { inside: big });
    linkSync(join(path, 'inside'), join(path, 'again'));
    const outside = join(t.base, 'store');
    writeFileSync(outside, 'y'.repeat(8 * 1024 * 1024));
    linkSync(outside, join(path, 'shared'));
    t.pass();
    // 1 MiB once, not 2, and none of the 8 MiB.
    expect(t.out.join('\n')).toContain('own 1.0 MiB');
    expect(readFileSync(outside, 'utf8')).toHaveLength(8 * 1024 * 1024);
  });

  test.each([
    ['an agent’s', 'shop-bb-aaaa.kQCSbC'],
    ['its provider session’s', 'shop-bb-bbbb.kQCSbC'],
    ['a roster role’s', 'frontend-cccc'],
    ['an agent’s, run into other hex,', 'shop-fbaaaa'],
  ])('four hex of %s ID in the name keep the folder', (_, name) => {
    const t = setup();
    const path = t.folder(name);
    const gone = t.folder('shop-bb-dddd.kQCSbC');
    t.twice();
    expect(existsSync(path)).toBe(true);
    expect(t.out.join('\n')).toContain('a live session’s ID');
    // The control: four hex of a closed session keep nothing.
    expect(existsSync(gone)).toBe(false);
  });

  test('a folder a live session works in is kept, not one a closed session did', () => {
    const t = setup();
    const live = t.folder('shop-work');
    const gone = t.folder('shop-left');
    Object.assign(t.world.agents[0]!, { cwd: join(live, 'checkout') });
    Object.assign(t.world.agents[1]!, { cwd: gone });
    t.twice();
    expect(existsSync(live)).toBe(true);
    expect(existsSync(gone)).toBe(false);
  });

  // As /tmp is a link to /private/tmp on macOS, where a session may name
  // either; on Linux /tmp is the folder itself.
  test.each([
    ['through a link to the root', 'alias', 'shop-work', 'checkout'],
    ['through a link inside it', 'tmp', 'shop-work', 'outside'],
    ['through both links', 'alias', 'shop-work', 'outside'],
    ['through both links, deeper', 'alias', 'shop-work', 'outside', 'sub'],
  ])('a session that names its folder %s keeps it', (_, ...parts) => {
    const t = setup();
    const live = t.folder('shop-work');
    symlinkSync(t.root, join(t.base, 'alias'));
    symlinkSync(t.home, join(live, 'outside'));
    const gone = t.folder('shop-left');
    Object.assign(t.world.agents[0]!, { cwd: join(t.base, ...parts) });
    t.twice();
    expect(existsSync(live)).toBe(true);
    expect(existsSync(gone)).toBe(false);
  });

  test('something that cannot be read keeps the folder', () => {
    const t = setup();
    const path = t.folder('shop-locked');
    const locked = join(path, 'locked');
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      t.twice();
      expect(existsSync(path)).toBe(true);
      expect(t.out.join('\n')).toContain('could not be read');
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  test.each([
    ['on the folder itself', 'shop-mounted'],
    ['inside it', join('shop-mounted', 'volume')],
  ])('a volume mounted %s keeps the folder', (_, mount) => {
    const t = setup();
    const path = t.folder('shop-mounted');
    mkdirSync(join(path, 'volume'));
    writeFileSync(join(path, 'volume', 'data'), 'x');
    const at = join(t.root, mount);
    const lstat = (entry: string) => {
      const found = lstatSync(entry);
      if (entry === at || entry.startsWith(`${at}/`)) found.dev += 1;
      return found;
    };
    t.pass('on', { lstat });
    t.world.now += 24 * HOUR;
    t.pass('on', { lstat });
    expect(existsSync(path)).toBe(true);
    expect(t.out.join('\n')).toContain('holds a mounted volume');
  });

  test('what comes into use while the pass sizes folders is seen before deleting', () => {
    const t = setup();
    const path = t.folder('shop-late-open');
    const idle = t.folder('shop-idle');
    expect(t.pass()).toBe('dry');
    t.world.now += 24 * HOUR;
    t.world.onDf = () => {
      if (!t.world.open.length) t.world.open.push(path);
    };
    expect(t.pass()).toBe('swept');
    expect(existsSync(path)).toBe(true);
    expect(existsSync(idle)).toBe(false);
  });

  test('the off switch wins when set between listing and deletion', () => {
    const t = setup();
    const folder = t.folder('stop-before-removal');
    expect(t.pass()).toBe('dry');
    t.world.now += 24 * HOUR;
    t.world.onDf = () => writeFileSync(join(t.home, 'scratch-sweep.off'), '');
    expect(t.pass()).toBe('off');
    expect(existsSync(folder)).toBe(true);
  });

  test('each folder is looked at again right before it is deleted', () => {
    const t = setup();
    const first = t.folder('shop-a');
    const second = t.folder('shop-b');
    expect(t.pass()).toBe('dry');
    t.world.now += 24 * HOUR;
    const out = (line: string) => {
      t.out.push(line);
      if (!line.startsWith(`deleted "${first}"`)) return;
      const recent = new Date(t.world.now);
      utimesSync(join(second, 'a'), recent, recent);
    };
    expect(t.pass('on', { out })).toBe('swept');
    expect(existsSync(second)).toBe(true);
    expect(t.out.join('\n')).toContain(
      `kept after all "${second}": changed in the last 24 h`,
    );
  });

  test('an armed pass deletes only what the pass before listed and has not changed', () => {
    const t = setup();
    t.folder('shop-first');
    expect(t.pass()).toBe('dry');
    // Eligible from the second pass on, never listed before it.
    const late = t.folder('shop-late');
    t.world.now += 24 * HOUR;
    expect(t.pass()).toBe('swept');
    expect(existsSync(late)).toBe(true);
    expect(t.out.join('\n')).toContain(`would delete "${late}"`);
    const retained = t.out.filter((line) => line.startsWith('largest kept'));
    expect(retained).toHaveLength(1);
    expect(retained[0]).toContain(JSON.stringify(late));
    expect(retained[0]).toContain('awaiting another listing');
    // Listed, then changed, then idle again for a day: listed once more first.
    const changed = new Date(t.world.now - HOUR);
    utimesSync(join(late, 'a'), changed, changed);
    t.world.now += 24 * HOUR;
    expect(t.pass()).toBe('swept');
    expect(existsSync(late)).toBe(true);
    t.world.now += 24 * HOUR;
    expect(t.pass()).toBe('swept');
    expect(existsSync(late)).toBe(false);
  });

  test('a listing older than 48 hours arms nothing and deletes nothing', () => {
    const t = setup();
    const path = t.folder('shop-old');
    expect(t.pass()).toBe('dry');
    t.world.now += 49 * HOUR;
    expect(t.pass()).toBe('dry');
    t.world.now += 24 * HOUR;
    expect(t.pass()).toBe('swept');
    expect(existsSync(path)).toBe(false);
    // Armed already: weeks off, and the next pass still only lists.
    const next = t.folder('shop-next');
    t.world.now += 24 * HOUR;
    expect(t.pass()).toBe('swept');
    t.world.now += 200 * HOUR;
    expect(t.pass()).toBe('swept');
    expect(existsSync(next)).toBe(true);
  });

  test('the off file does not keep an old listing good', () => {
    const t = setup();
    const path = t.folder('shop-old');
    expect(t.pass()).toBe('dry');
    const off = join(t.home, 'scratch-sweep.off');
    writeFileSync(off, '');
    for (let day = 0; day < 3; day++) {
      t.world.now += 24 * HOUR;
      expect(t.pass()).toBe('off');
    }
    rmSync(off);
    t.world.now += 24 * HOUR;
    expect(t.pass()).toBe('dry');
    expect(existsSync(path)).toBe(true);
  });

  test.each([
    ['paseo failed', 'paseo', { code: 1 }],
    ['lsof said Error', 'lsof', { code: 1, stderr: 'Error: cut short' }],
    ['lsof was ended by a signal', 'lsof', { code: 1, signal: 'SIGKILL' }],
  ])('a whole-looking answer is not trusted when %s', (_, command, wrong) => {
    const t = setup();
    const path = t.folder('shop-old');
    expect(t.pass()).toBe('dry');
    t.world.now += 24 * HOUR;
    t.world.spoiled[command] = wrong;
    expect(t.pass()).toBe('refused');
    expect(existsSync(path)).toBe(true);
  });

  test('evidence that stops being readable during the pass deletes nothing', () => {
    const t = setup();
    const path = t.folder('shop-old');
    expect(t.pass()).toBe('dry');
    t.world.now += 24 * HOUR;
    t.world.onDf = () => void (t.world.fails = 'ps');
    expect(t.pass()).toBe('refused');
    expect(existsSync(path)).toBe(true);
  });

  test('Paseo 0.23 protects live provider scratch even after the legacy folder moves', () => {
    const t = setup();
    const path = t.folder('shop-bb-bbbb.kQCSbC');
    const control = t.folder('shop-bb-dddd.kQCSbC');
    renameSync(join(t.base, 'agents'), join(t.base, 'agents.migrated'));
    const db = new DatabaseSync(join(t.base, 'paseo.db'));
    db.exec('CREATE TABLE agents(id TEXT PRIMARY KEY,record_json TEXT)');
    db.prepare('INSERT INTO agents VALUES(?,?)').run(
      LIVE,
      JSON.stringify({ id: LIVE, persistence: { sessionId: SESSION } }),
    );
    db.close();
    t.twice();
    expect(existsSync(path)).toBe(true);
    expect(existsSync(control)).toBe(false);
  });

  test('a corrupt database beside good legacy files blocks an armed sweep', () => {
    const t = setup();
    const path = t.folder('shop-old');
    expect(t.pass()).toBe('dry');
    t.world.now += 24 * HOUR;
    writeFileSync(join(t.base, 'paseo.db'), 'corrupt');
    expect(t.pass()).toBe('refused');
    expect(existsSync(path)).toBe(true);
  });

  test('a lost store stops the deletion pass', () => {
    const t = setup();
    const path = t.folder('shop-old');
    expect(t.pass()).toBe('dry');
    t.world.now += 24 * HOUR;
    renameSync(join(t.base, 'agents'), join(t.base, 'agents.migrated'));
    mkdirSync(join(t.base, 'agents'));
    expect(t.pass()).toBe('refused');
    expect(existsSync(path)).toBe(true);
  });

  test('an empty session list is not trusted', () => {
    const t = setup();
    const path = t.folder('shop-old');
    expect(t.pass()).toBe('dry');
    t.world.now += 24 * HOUR;
    const agents = t.world.agents.splice(0);
    expect(t.pass()).toBe('refused');
    expect(existsSync(path)).toBe(true);
    t.world.agents.push(...agents);
    expect(t.pass()).toBe('swept');
  });

  test('a state file that cannot be parsed stops the pass', () => {
    const t = setup();
    const path = t.folder('shop-old');
    writeFileSync(join(t.home, 'scratch-sweep.json'), '{ cut short');
    expect(t.pass()).toBe('refused');
    expect(existsSync(path)).toBe(true);
  });

  describe('only the scratch root is looked at', () => {
    test('a root without its marker is refused: nothing is looked at, listed or deleted', () => {
      const t = setup();
      const path = t.folder('shop-old');
      rmSync(join(t.root, MARKER));
      expect(t.pass()).toBe('refused');
      expect(t.out.join('\n')).toMatch(/REFUSED: .*no marker file/);
      expect(existsSync(path)).toBe(true);
      expect(existsSync(join(t.home, 'scratch-sweep.json'))).toBe(false);
    });

    test('a root that is a link is refused, and so is the home folder and a root of another user', () => {
      const t = setup();
      const path = t.folder('shop-old');
      const link = join(t.base, 'link');
      symlinkSync(t.root, link);
      expect(t.pass('on', { root: link })).toBe('refused');
      expect(t.out.join('\n')).toContain('the scratch root is a link');
      expect(t.pass('on', { home: t.root })).toBe('refused');
      expect(t.out.join('\n')).toContain('a shared or home folder');
      expect(t.pass('on', { uid: process.getuid!() + 1 })).toBe('refused');
      expect(existsSync(path)).toBe(true);
    });

    test('a root that is not there yet is no fault: it waits and saves nothing', () => {
      const t = setup();
      rmSync(t.root, { recursive: true });
      expect(t.pass()).toBe('waiting');
      expect(t.out.join('\n')).toContain('no scratch root yet');
      expect(existsSync(join(t.home, 'scratch-sweep.json'))).toBe(false);
    });

    test('folders with the old agent names outside the root are never listed or touched', () => {
      const t = setup();
      const elsewhere = join(t.base, 'elsewhere');
      mkdirSync(elsewhere);
      const old = [
        'shop-old',
        'backend-a-99999999',
        'frontend-x',
        'rm2-notes',
      ].map((name) => {
        const path = join(elsewhere, name);
        mkdirSync(path);
        writeFileSync(join(path, 'a'), 'x');
        return path;
      });
      const inside = t.folder('anything');
      expect(t.twice()).toEqual(['dry', 'swept']);
      expect(t.out.join('\n')).not.toContain('elsewhere');
      expect(old.every((path) => existsSync(path))).toBe(true);
      expect(existsSync(inside)).toBe(false);
    });

    test('a root that stops being trusted between the two looks at the evidence deletes nothing', () => {
      const t = setup();
      const path = t.folder('shop-old');
      expect(t.pass()).toBe('dry');
      t.world.now += 24 * HOUR;
      t.world.onDf = () => rmSync(join(t.root, MARKER));
      expect(t.pass()).toBe('refused');
      expect(t.out.join('\n')).toMatch(/REFUSED: .*no marker file/);
      expect(existsSync(path)).toBe(true);
    });
  });

  describe('links, names and idle time inside the root', () => {
    test('a link directly in the root and one deep inside a swept folder: the link may go, what it points to survives byte for byte', () => {
      const t = setup();
      const sentinel = join(t.base, 'sentinel');
      mkdirSync(join(sentinel, 'deep'), { recursive: true });
      writeFileSync(join(sentinel, 'deep', 'keep.txt'), 'precious');
      const before = snapshot(sentinel);
      symlinkSync(sentinel, join(t.root, 'shop-direct'));
      const holder = t.folder('shop-holder', {});
      mkdirSync(join(holder, 'a', 'b', 'c'), { recursive: true });
      symlinkSync(sentinel, join(holder, 'a', 'b', 'c', 'deep-link'));
      expect(t.twice()).toEqual(['dry', 'swept']);
      expect(existsSync(holder)).toBe(false);
      expect(snapshot(sentinel)).toEqual(before);
    });

    test('a root swapped for a link, or stripped of its marker, between listing and the delete of a folder stops the pass', () => {
      for (const how of ['link', 'marker'] as const) {
        const t = setup();
        const first = t.folder('shop-a');
        const second = t.folder('shop-b');
        expect(t.pass()).toBe('dry');
        t.world.now += 24 * HOUR;
        let done = false;
        const lstat = (path: string) => {
          // The look at shop-b right after shop-a went: the delete loop.
          if (!done && !existsSync(first) && path === second) {
            done = true;
            if (how === 'link') {
              renameSync(t.root, `${t.root}.moved`);
              symlinkSync(`${t.root}.moved`, t.root);
            } else rmSync(join(t.root, MARKER));
          }
          return lstatSync(path);
        };
        expect(t.pass('on', { lstat })).toBe('refused');
        expect(t.out.join('\n')).toContain('nothing more was deleted');
        expect(existsSync(first)).toBe(false);
        expect(
          existsSync(
            how === 'link' ? join(`${t.root}.moved`, 'shop-b') : second,
          ),
        ).toBe(true);
      }
    });

    test('a folder swapped for a link to an outside folder right before its delete is refused and the outside folder survives', () => {
      const t = setup();
      const first = t.folder('shop-a');
      const second = t.folder('shop-b');
      const outside = join(t.base, 'outside');
      mkdirSync(outside);
      writeFileSync(join(outside, 'keep'), 'precious');
      const before = snapshot(outside);
      expect(t.pass()).toBe('dry');
      t.world.now += 24 * HOUR;
      let done = false;
      const lstat = (path: string) => {
        if (!done && !existsSync(first) && path === second) {
          done = true;
          rmSync(second, { recursive: true });
          symlinkSync(outside, second);
        }
        return lstatSync(path);
      };
      expect(t.pass('on', { lstat })).toBe('refused');
      expect(t.out.join('\n')).toMatch(/REFUSED: .*no longer a real folder/);
      expect(snapshot(outside)).toEqual(before);
    });

    test('a root that holds this checkout, or lies inside it, is refused even with its marker', () => {
      const t = setup();
      const path = t.folder('shop-old');
      mkdirSync(join(t.root, 'work'));
      expect(t.pass('on', { repo: join(t.root, 'work') })).toBe('refused');
      expect(t.out.join('\n')).toContain('checkout');
      expect(t.pass('on', { repo: t.base })).toBe('refused');
      expect(existsSync(path)).toBe(true);
    });

    test('names with a space, a leading dash, a newline and dots are swept like any other, and nothing outside goes', () => {
      const t = setup();
      const outside = join(t.base, 'outside');
      mkdirSync(outside);
      writeFileSync(join(outside, 'a'), 'x');
      const before = snapshot(outside);
      const names = ['with space', '-dash', 'new\nline', 'a..b', '...', '.hid'];
      const made = names.map((name) => t.folder(name));
      const kept = t.folder('keep-by-open');
      t.world.open.push(join(kept, 'a'));
      expect(t.twice()).toEqual(['dry', 'swept']);
      expect(made.filter((path) => existsSync(path))).toEqual([]);
      expect(existsSync(kept)).toBe(true);
      expect(snapshot(outside)).toEqual(before);
      expect(existsSync(t.root)).toBe(true);
    });

    test('a folder is idle by the newest write anywhere in it, not by its own time', () => {
      const t = setup();
      const folder = t.folder('shop-busy', { a: 'x' });
      const hourAgo = (t.world.now - HOUR) / 1000;
      utimesSync(join(folder, 'a'), hourAgo, hourAgo);
      const old = (t.world.now - 72 * HOUR) / 1000;
      utimesSync(folder, old, old);
      const idle = t.folder('shop-idle');
      expect(t.twice()).toEqual(['dry', 'swept']);
      expect(existsSync(folder)).toBe(true);
      expect(existsSync(idle)).toBe(false);
    });
  });

  describe('the one-time pass over the legacy folders', () => {
    const base = (t: ReturnType<typeof setup>) => {
      const legacy = join(t.base, 'legacy');
      mkdirSync(legacy);
      return legacy;
    };
    const dir = (
      legacy: string,
      name: string,
      files: Record<string, string> = { a: 'x' },
    ) => {
      const path = join(legacy, name);
      mkdirSync(path);
      for (const [file, text] of Object.entries(files))
        writeFileSync(join(path, file), text);
      return path;
    };
    const dpass = (
      t: ReturnType<typeof setup>,
      legacy: string,
      change = {},
    ) => {
      t.out.length = 0;
      return legacyPass({ ...legacyDeps(t), ...change }, legacy);
    };

    test('it deletes only folders that pass every guard, logs each, leaves files, links and other names, and runs once', () => {
      const t = setup();
      const legacy = base(t);
      const gone = [
        'shop-old',
        'backend-a-99999999',
        'frontend-x',
        'rm2-notes',
      ].map((name) => dir(legacy, name));
      const outside = join(t.base, 'outside');
      mkdirSync(outside);
      writeFileSync(join(outside, 'keep'), 'precious');
      const before = snapshot(outside);
      symlinkSync(outside, join(gone[0]!, 'inner-link'));
      const stays = [
        dir(legacy, 'someone-elses'),
        dir(legacy, 'shop-x-aaaaaaaa'),
        dir(legacy, 'shop-open'),
        dir(legacy, 'shop-named', { a: 'x' }),
        dir(legacy, 'shop-clone', {}),
      ];
      mkdirSync(join(stays[4]!, '.git'));
      t.world.open.push(join(stays[2]!, 'a'));
      writeFileSync(
        join(t.program, 'handover', 'x.md'),
        'working in shop-named now\n',
      );
      const loose = join(legacy, 'shop-loose.txt');
      writeFileSync(loose, 'x');
      symlinkSync(stays[0]!, join(legacy, 'shop-link'));
      expect(dpass(t, legacy)).toBe('swept');
      expect(gone.filter((path) => existsSync(path))).toEqual([]);
      expect(stays.every((path) => existsSync(path))).toBe(true);
      expect(existsSync(loose)).toBe(true);
      expect(existsSync(join(legacy, 'shop-link'))).toBe(true);
      expect(snapshot(outside)).toEqual(before);
      const text = t.out.join('\n');
      for (const path of gone)
        expect(text).toContain(`deleted ${JSON.stringify(path)}`);
      expect(text).toContain('legacy pass: 4 of 4 folders deleted');
      expect(text).toContain('off for good');
      expect(existsSync(join(t.home, 'legacy-pass.done'))).toBe(true);
      // It runs once.
      const second = dir(legacy, 'shop-again');
      expect(dpass(t, legacy)).toBe('refused');
      expect(t.out.join('\n')).toContain('it runs once');
      expect(existsSync(second)).toBe(true);
    });

    test('a folder with a recent write anywhere in it is kept', () => {
      const t = setup();
      const legacy = base(t);
      const busy = dir(legacy, 'shop-busy');
      const hourAgo = (t.world.now - HOUR) / 1000;
      utimesSync(join(busy, 'a'), hourAgo, hourAgo);
      const idle = dir(legacy, 'shop-idle');
      expect(dpass(t, legacy)).toBe('swept');
      expect(existsSync(busy)).toBe(true);
      expect(existsSync(idle)).toBe(false);
    });

    test('evidence that cannot be read, or the off file, stops it and leaves no done file', () => {
      const t = setup();
      const legacy = base(t);
      const path = dir(legacy, 'shop-old');
      t.world.fails = 'paseo';
      expect(dpass(t, legacy)).toBe('refused');
      t.world.fails = '';
      writeFileSync(join(t.home, 'scratch-sweep.off'), '');
      expect(dpass(t, legacy)).toBe('refused');
      expect(existsSync(path)).toBe(true);
      expect(existsSync(join(t.home, 'legacy-pass.done'))).toBe(false);
    });

    test('a folder swapped for a link right before its delete is refused and what it points to survives', () => {
      const t = setup();
      const legacy = base(t);
      const first = dir(legacy, 'shop-a');
      const second = dir(legacy, 'shop-b');
      const outside = join(t.base, 'outside');
      mkdirSync(outside);
      writeFileSync(join(outside, 'keep'), 'precious');
      const before = snapshot(outside);
      let done = false;
      const lstat = (path: string) => {
        if (!done && !existsSync(first) && path === second) {
          done = true;
          rmSync(second, { recursive: true });
          symlinkSync(outside, second);
        }
        return lstatSync(path);
      };
      expect(dpass(t, legacy, { lstat })).toBe('refused');
      expect(t.out.join('\n')).toMatch(/REFUSED: .*no longer a real folder/);
      expect(snapshot(outside)).toEqual(before);
      expect(existsSync(join(t.home, 'legacy-pass.done'))).toBe(false);
    });

    test('what comes into use between the first look and the delete is seen and kept', () => {
      const t = setup();
      const legacy = base(t);
      const used = dir(legacy, 'shop-used');
      const other = dir(legacy, 'shop-zz');
      // df is asked between the two looks at the evidence.
      t.world.onDf = () => t.world.open.push(join(used, 'a'));
      expect(dpass(t, legacy)).toBe('swept');
      expect(existsSync(used)).toBe(true);
      expect(existsSync(other)).toBe(false);
      expect(t.out.join('\n')).toContain('kept after all');
    });

    test('a folder whose owner changes right before its delete is refused', () => {
      const t = setup();
      const legacy = base(t);
      const first = dir(legacy, 'shop-a');
      const second = dir(legacy, 'shop-b');
      const lstat = (path: string) => {
        const found = lstatSync(path);
        return path === second && !existsSync(first)
          ? Object.assign(Object.create(found), { uid: found.uid + 1 })
          : found;
      };
      expect(dpass(t, legacy, { lstat })).toBe('refused');
      expect(t.out.join('\n')).toMatch(/REFUSED: .*no longer this user/);
      expect(existsSync(second)).toBe(true);
    });

    test('a folder of another user is never deleted', () => {
      const t = setup();
      const legacy = base(t);
      const theirs = dir(legacy, 'shop-theirs');
      const lstat = (path: string) => {
        const found = lstatSync(path);
        return path === theirs
          ? Object.assign(Object.create(found), { uid: found.uid + 1 })
          : found;
      };
      expect(dpass(t, legacy, { lstat })).toBe('swept');
      expect(existsSync(theirs)).toBe(true);
    });

    test('the command needs the explicit flag', () => {
      for (const args of [
        ['sweep', 'legacy-pass'],
        ['sweep', 'legacy-pass', '--yes'],
      ]) {
        const run = runFactory(args);
        expect(run.status).toBe(2);
        expect(run.stderr).toContain('legacy-pass --delete');
      }
    });

    function legacyDeps(t: ReturnType<typeof setup>): SweepDeps {
      return {
        paths: factoryPaths({ FACTORY_HOME: t.home }),
        run: t.run,
        now: () => new Date(t.world.now),
        mode: 'off',
        root: t.root,
        home: join(t.base, 'user-home'),
        repo: join(t.base, 'repo'),
        program: t.program,
        roster: () => ({ g6: GATE }) as never,
        agentsDir: join(t.base, 'agents'),
        cwd: t.base,
        uid: process.getuid!(),
        lstat: (path) => lstatSync(path),
        out: (line) => t.out.push(line),
      };
    }
  });

  describe('the list of the legacy folders', () => {
    const legacyFolder = (dir: string, name: string, bytes = 100) => {
      const path = join(dir, name);
      mkdirSync(path);
      writeFileSync(join(path, 'a'), 'x'.repeat(bytes));
      return path;
    };

    test('counts, sizes and name groups; a name of another kind, a file and a link are not in it', () => {
      const t = setup();
      const legacy = join(t.base, 'legacy');
      mkdirSync(legacy);
      for (const name of [
        'shop-platform-aa',
        'shop-platform-bb',
        'shop-backend-cc',
      ])
        legacyFolder(legacy, name, 5000);
      legacyFolder(legacy, 'backend-a-1234');
      legacyFolder(legacy, 'frontend-x');
      legacyFolder(legacy, 'rm2-notes');
      legacyFolder(legacy, 'other-thing');
      legacyFolder(legacy, 'someone-elses-folder');
      writeFileSync(join(legacy, 'shop-file'), 'x');
      symlinkSync(join(legacy, 'frontend-x'), join(legacy, 'shop-link'));
      const before = snapshot(legacy);
      expect(legacyList(deps(t), legacy)).toBe('listed');
      const text = t.out.join('\n');
      expect(text).toContain(': 6 folders of this user with an agent name');
      expect(text).toContain('group shop-platform-*: 2 folders');
      expect(text).toContain('group shop-backend-*: 1 folders');
      expect(text).toContain('group backend-a-*: 1 folders');
      expect(text).toContain('group frontend-x-*: 1 folders');
      // The file and the link are counted apart, never as folders.
      expect(text).toContain(
        'loose files and links with an agent name (the sweep never deletes these): 2,',
      );
      expect(text).toContain('loose shop-file-*: 1 files');
      expect(text).not.toContain('other-thing');
      expect(text).not.toContain('someone-elses');
      // Two days old by the test clock: none is fresh, none a week old.
      expect(text).toContain(
        'last change: 0 within 24 h, 6 within 7 days, 0 older',
      );
      expect(text).toContain('6 folders pass every guard of the sweep today');
      expect(text).toContain('nothing was deleted, moved or changed');
      expect(snapshot(legacy)).toEqual(before);
    });

    test('a folder a guard keeps is counted with its reason, and nothing is deleted', () => {
      const t = setup();
      const legacy = join(t.base, 'legacy');
      mkdirSync(legacy);
      const live = legacyFolder(legacy, 'shop-x-aaaaaaaa');
      const free = legacyFolder(legacy, 'shop-y');
      t.world.open.push(join(legacy, 'shop-z'));
      const open = legacyFolder(legacy, 'shop-z');
      const before = snapshot(legacy);
      legacyList(deps(t), legacy);
      const text = t.out.join('\n');
      expect(text).toContain(
        'kept by a guard: 1: a live session’s ID is in its name',
      );
      expect(text).toContain('kept by a guard: 1: a process has it open');
      expect(text).toContain('1 folders pass every guard of the sweep today');
      expect([live, free, open].every((path) => existsSync(path))).toBe(true);
      expect(snapshot(legacy)).toEqual(before);
    });

    test('the list works on a tree nothing can be written in, so it writes nothing', () => {
      const t = setup();
      const legacy = join(t.base, 'legacy');
      mkdirSync(legacy);
      const one = legacyFolder(legacy, 'shop-ro');
      mkdirSync(join(one, 'inner'));
      writeFileSync(join(one, 'inner', 'f'), 'x');
      const all = [legacy, one, join(one, 'inner')];
      const files = [join(one, 'a'), join(one, 'inner', 'f')];
      for (const path of files) chmodSync(path, 0o444);
      for (const path of all.reverse()) chmodSync(path, 0o555);
      try {
        const before = snapshot(legacy);
        expect(legacyList(deps(t), legacy)).toBe('listed');
        expect(snapshot(legacy)).toEqual(before);
      } finally {
        for (const path of all.reverse()) chmodSync(path, 0o755);
      }
    });

    test('evidence that cannot be read stops the list', () => {
      const t = setup();
      const legacy = join(t.base, 'legacy');
      mkdirSync(legacy);
      legacyFolder(legacy, 'shop-y');
      t.world.fails = 'paseo';
      expect(legacyList(deps(t), legacy)).toBe('refused');
      expect(t.out.join('\n')).toContain('REFUSED');
    });

    function deps(t: ReturnType<typeof setup>): SweepDeps {
      return {
        paths: factoryPaths({ FACTORY_HOME: t.home }),
        run: t.run,
        now: () => new Date(t.world.now),
        mode: 'dry',
        root: t.root,
        home: join(t.base, 'user-home'),
        repo: join(t.base, 'repo'),
        program: t.program,
        roster: () => ({ g6: GATE }) as never,
        agentsDir: join(t.base, 'agents'),
        cwd: t.base,
        uid: process.getuid!(),
        lstat: (path) => lstatSync(path),
        out: (line) => t.out.push(line),
      };
    }
  });
});

describe('crewmill sweep arguments', () => {
  test('an argument other than legacy-list is refused before anything is read', () => {
    const run = runFactory(['sweep', 'dry']);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain(
      'usage: crewmill sweep [legacy-list | legacy-pass --delete]',
    );
  });
});

test('daily sweep reserves session children with broken links and handles ordinary scratch normally', () => {
  const t = setup();
  const path = privateScratch(
    t.root,
    { project: 'one', kind: 'issue', task: '2' },
    (line) => {
      throw Error(line);
    },
  );
  expect(path).not.toBe(t.root);
  const marker = join(path, '.factory-session');
  rmSync(marker);
  symlinkSync(join(t.home, 'gone'), marker);
  const old = t.folder('ordinary');
  t.twice();
  expect(existsSync(path)).toBe(true);
  expect(existsSync(old)).toBe(false);
});

test('a task can be reopened across seats and workspaces without a response or a record', () => {
  const t = setup();
  const parent = t.root;
  const warn: string[] = [];
  const spec: SessionSpec = {
    workspace: 'same',
    role: 'backend-a',
    labels: { team: 'one' },
    env: { FACTORY_SCRATCH: parent },
    entry: { provider: 'claude' },
    prompt: 'run',
  };
  const spawn = (issue: string, more: Partial<SessionSpec> = {}) =>
    privateSpec({ ...spec, ...more }, issue, (line) => warn.push(line)).env!;
  const first = spawn('1');
  const path = first.FACTORY_SCRATCH!;
  expect(path).toBe(
    join(parent, sessionFolder({ kind: 'issue', project: 'one', task: '1' })),
  );
  expect(first.TMPDIR).toBe(path);
  expect(installationScratch(path)).toBe(parent);
  expect(markedSession(path)).toBe(true);
  expect(lstatSync(path).mode & 0o777).toBe(0o700);
  const marker = join(path, SESSION_MARKER);
  expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({
    project: 'one',
    task: '1',
    kind: 'issue',
  });
  const past = new Date(100);
  utimesSync(marker, past, past);
  writeFileSync(join(path, 'keep'), 'private');
  expect(
    spawn('1', { role: 'frontend-b', workspace: 'different' }).FACTORY_SCRATCH,
  ).toBe(path);
  expect(lstatSync(marker).mtimeMs).toBeGreaterThan(100);
  expect(readFileSync(join(path, 'keep'), 'utf8')).toBe('private');
  expect(spawn('2').FACTORY_SCRATCH).not.toBe(path);
  expect(spawn('1', { labels: { team: 'two' } }).FACTORY_SCRATCH).not.toBe(
    path,
  );
  expect(warn).toEqual([]);
  rmSync(path, { recursive: true });
  mkdirSync(path, { mode: 0o700 });
  expect(spawn('1').FACTORY_SCRATCH).toBe(path);
  expect(markedSession(path)).toBe(true);
  rmSync(path, { recursive: true });
  expect(spawn('1').FACTORY_SCRATCH).toBe(path);
  expect(markedSession(path)).toBe(true);
});

test.each([
  'mode',
  'foreign marker',
  'broken marker',
  'outside link',
  'unwritable',
  'nonempty',
])(
  'a %s problem uses the shared root and leaves the problem untouched',
  (kind) => {
    const t = setup();
    const task = { kind: 'issue' as const, project: 'seat', task: '77' };
    const folder = join(t.root, sessionFolder(task));
    const meta = join(folder, SESSION_MARKER);
    const target = t.folder('other', { notes: 'keep' });
    if (kind === 'outside link') symlinkSync(target, folder);
    else {
      mkdirSync(folder, { mode: 0o700 });
      if (kind === 'mode') chmodSync(folder, 0o755);
      if (kind === 'unwritable') chmodSync(folder, 0o500);
      if (kind === 'foreign marker') writeFileSync(meta, 'other');
      if (kind === 'broken marker') symlinkSync(join(t.home, 'gone'), meta);
      if (kind === 'nonempty') writeFileSync(join(folder, 'notes'), 'leave');
    }
    const old = snapshot(t.root);
    const out: string[] = [];
    expect(privateScratch(t.root, task, (line) => out.push(line))).toBe(t.root);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain(folder);
    expect(snapshot(t.root)).toEqual(old);
  },
);

test('the longest short name, the test tree and the runner socket fit the macOS address', () => {
  for (const folder of [
    sessionFolder({ kind: 'seat', project: 'one', task: 'lead' }),
    sessionFolder({ kind: 'issue', project: 'one', task: '4100' }),
  ]) {
    expect(
      Buffer.byteLength(
        join(
          '/'.padEnd(31, 'x'),
          folder,
          'factory-run-ABCDEF',
          'pending-AB1234',
          'runner.sock',
        ),
      ),
    ).toBeLessThan(104);
  }
});

// Run after fixture creation. Otherwise the last write can share the
// listing's millisecond and look like a change during inspection.
function afterReviewSetup(now: number, pass: () => void) {
  vi.useFakeTimers({ toFake: ['Date'], now });
  try {
    pass();
  } finally {
    vi.useRealTimers();
  }
}

test.each([
  'stop',
  'live',
  'new owner',
  'new handover',
  'protected repo',
  'missing rate',
  'new archive conflict',
  'changed file',
])('hourly review revalidation refuses %s', (kind) => {
  const t = setup();
  t.twice();
  const row = {
    id: '12345678-1234-4234-8234-123456789012',
    repo: PRODUCT_REPO,
    number: 1,
    reviewer: 'g5',
    proofPlan: false,
    head: 'a'.repeat(40),
    status: 'finished',
    requestedAt: new Date().toISOString(),
    attempts: 1,
    archivedAt: new Date().toISOString(),
    verdict: { word: 'APPROVE', id: 13 },
    cost: {
      amount: 1,
      model: 'test',
      at: new Date().toISOString(),
      created: new Date().toISOString(),
    },
  };
  const path = t.folder('review-' + row.id, { 'notes.md': 'article' });
  const file = join(t.home, 'review-sessions.json');
  writeFileSync(file, JSON.stringify([row]));
  t.world.now += HOUR;
  let reads = 0;
  const run: Runner = (command, args, opts) => {
    if (command === 'ps' && ++reads === 2) {
      if (kind === 'changed file') {
        const note = join(path, 'notes.md');
        writeFileSync(note, 'new work');
        const later = new Date(Date.now() + HOUR);
        utimesSync(note, later, later);
      }
      if (kind === 'stop')
        writeFileSync(join(t.home, 'scratch-sweep.off'), 'off');
      if (kind === 'new owner')
        t.world.agents.push({
          id: '11111111-2222-4333-8444-555555555555',
          status: 'idle',
          cwd: path,
        } as never);
      if (kind === 'new handover')
        writeFileSync(join(t.program, 'handover', 'lead.md'), path);
      if (kind === 'live')
        writeFileSync(
          file,
          JSON.stringify([
            {
              ...row,
              status: 'active',
              archivedAt: undefined,
              verdict: undefined,
            },
          ]),
        );
      if (kind === 'new archive conflict')
        writeFileSync(
          join(t.home, 'review-sessions-archive.jsonl'),
          JSON.stringify({ ...row, ended: 'agent-lost' }) + '\n',
        );
      if (kind === 'missing rate')
        writeFileSync(file, JSON.stringify([{ ...row, cost: undefined }]));
    }
    return t.run(command, args, opts);
  };
  afterReviewSetup(t.world.now, () =>
    t.pass('on', {
      run,
      ...(kind === 'protected repo' ? { protectedRepos: [path] } : {}),
    }),
  );
  expect(existsSync(path), t.out.join(' ')).toBe(true);
  if (kind === 'new handover')
    expect(t.out.join(' ')).toContain('named in handover');
  if (kind === 'new owner')
    expect(t.out.join(' ')).toContain('active session directory');
  if (kind === 'new archive conflict')
    expect(t.out.join(' ')).toContain('review records changed or unreadable');
  if (kind !== 'protected repo') expect(reads).toBeGreaterThanOrEqual(2);
  // The fourth process snapshot belongs to the final authorization.
  if (['live', 'new owner', 'new handover', 'missing rate'].includes(kind))
    expect(reads).toBeGreaterThanOrEqual(4);
});

function reviewBacklog() {
  const t = setup();
  t.twice();
  const rows: unknown[] = [];
  const add = () => {
    const id =
      '12345678-1234-4234-8234-' + String(rows.length).padStart(12, '0');
    rows.push({
      id,
      repo: PRODUCT_REPO,
      number: 5,
      reviewer: 'g5',
      proofPlan: false,
      head: 'a'.repeat(40),
      status: 'finished',
      requestedAt: new Date().toISOString(),
      attempts: 1,
      cost: {
        amount: 0.12,
        model: 'test',
        at: new Date().toISOString(),
        created: new Date().toISOString(),
      },
      archivedAt: new Date().toISOString(),
      verdict: { word: 'APPROVE', id: 42 },
    });
    return t.folder('review-' + id, { 'notes.md': 'done' });
  };
  return { t, rows, add };
}

test.each(['notes.md', 'node_modules/pkg.js'])(
  'both hourly inspections report loose %s beside a checkout',
  (file) => {
    const t = setup();
    const folder = t.folder('review-' + randomUUID(), {});
    if (file.includes('/')) mkdirSync(join(folder, 'node_modules'));
    writeFileSync(join(folder, file), 'done');
    mkdirSync(join(folder, 'code', '.git'), { recursive: true });
    for (const listing of [
      'shortlist',
      { started: Date.now() + HOUR },
    ] as const) {
      expect(
        walk(
          { lstat: (path) => lstatSync(path) },
          t.root,
          folder,
          Infinity,
          () => undefined,
          true,
          Infinity,
          true,
          true,
          listing,
        ),
      ).toMatchObject({ loose: true });
    }
  },
);

test('the hourly sweep checks deferred packages before pruning tools from a refused checkout', () => {
  const { t, rows, add } = reviewBacklog();
  const folders = [add(), add()];
  for (const path of folders) {
    mkdirSync(join(path, 'code'));
    writeFileSync(join(path, 'code', '.git'), 'invalid');
    mkdirSync(join(path, 'node_modules'));
    mkdirSync(join(path, 'tools'));
    writeFileSync(join(path, 'tools', 'tool'), 'download');
  }
  const packages = join(folders[0]!, 'node_modules');
  mkdirSync(join(packages, 'objects'));
  writeFileSync(join(packages, 'HEAD'), 'draft');
  writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
  t.world.now += HOUR;
  t.pass();
  expect(readFileSync(join(folders[0]!, 'tools', 'tool'), 'utf8')).toBe(
    'download',
  );
  expect(existsSync(join(folders[1]!, 'tools')), t.out.join(' ')).toBe(false);
});

test.each(['retirement', 'hourly'])(
  'a nine-second full %s inspection finishes with fresh evidence',
  (kind) => {
    const { t, rows, add } = reviewBacklog();
    const path = add();
    writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
    t.world.now += HOUR;
    const time = t.world.now;
    using clock = vi.spyOn(Date, 'now').mockImplementation(() => time);
    let reads = 0;
    const run: Runner = (command, args, opts) => {
      if (command === 'ps' && ++reads === (kind === 'hourly' ? 3 : 1))
        clock
          .mockReturnValueOnce(time)
          .mockReturnValueOnce(time + 9000)
          .mockImplementation(() => time + 9000);
      return t.run(command, args, opts);
    };
    if (kind === 'hourly') t.pass('on', { run });
    else
      retiredFolder(
        {
          home: t.home,
          root: t.root,
          active: [],
          cwd: t.base,
          check: { uid: process.getuid!(), home: join(t.base, 'user-home') },
          authorize: () => true,
          run,
          out: (line) => t.out.push(line),
          repositories: new Set([PRODUCT_REPO.toLowerCase()]),
        },
        rows[0] as Parameters<typeof retiredFolder>[1],
      );
    expect(reads).toBeGreaterThanOrEqual(kind === 'hourly' ? 3 : 1);
    expect(existsSync(path), t.out.join(' ')).toBe(false);
  },
);

test('a due daily listing still measures kept sizes after the twelve-minute review slice', () => {
  const { t, rows, add } = reviewBacklog();
  const first = add();
  const next = add();
  t.folder('shop-new-data');
  writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
  t.world.now += 24 * HOUR;
  const now = t.world.now;
  using clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  let snapshots = 0;
  const run: Runner = (cmd, args, opts) => {
    if (cmd === 'ps' && ++snapshots === 2) {
      clock
        .mockReturnValue(now + 12 * 60_000)
        .mockReturnValueOnce(now)
        .mockReturnValueOnce(now)
        .mockReturnValueOnce(now);
    }
    return t.run(cmd, args, opts);
  };
  t.pass('on', { run });
  expect(readFileSync(join(t.home, 'scratch-review-cursor'), 'utf8')).toBe(
    basename(first),
  );
  expect(existsSync(next)).toBe(true);
  expect(t.out.join(' ')).toContain('largest kept');
  expect(t.out.join(' ')).not.toContain('tick time budget spent');
});

test('slow listings resume in the same pass until the deadline and rotate next hour', () => {
  const { t, rows, add } = reviewBacklog();
  const slow = add();
  const second = add();
  const next = add();
  writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
  const now = Date.now();
  {
    using clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    let processes = 0;
    const run: Runner = (command, args, opts) => {
      if (command === 'ps' && ++processes >= 2) {
        const start = processes === 2 ? now : now + 9000;
        clock
          .mockReturnValue(processes === 2 ? now + 9000 : now + 24 * 60_000)
          .mockReturnValueOnce(start)
          .mockReturnValueOnce(start)
          .mockReturnValueOnce(start);
      }
      return t.run(command, args, opts);
    };
    t.world.now += HOUR;
    t.pass('on', { run });
    expect(processes).toBe(3);
    expect(existsSync(slow)).toBe(true);
  }
  expect(readFileSync(join(t.home, 'scratch-review-cursor'), 'utf8')).toBe(
    basename(second),
  );
  expect(existsSync(next)).toBe(true);
  t.world.now += HOUR;
  afterReviewSetup(t.world.now, () => t.pass());
  expect(t.out.find((line) => line.startsWith('removed finished'))).toContain(
    basename(next),
  );
});

test('hourly reviews resume after short listings and check deferred packages before removal', () => {
  const { t, rows, add } = reviewBacklog();
  const old = Array.from({ length: 400 }, add);
  for (const folder of old.slice(0, 4)) {
    const packages = join(folder, 'node_modules', 'pkg', 'dist');
    mkdirSync(packages, { recursive: true });
    for (let i = 0; i < 400; i++)
      writeFileSync(join(packages, String(i)), 'package');
    const newer = new Date(Date.now() + HOUR);
    utimesSync(packages, newer, newer);
  }
  // A hidden checkout, a bare repository and an external hard link must
  // survive even when the hourly listing defers the packages.
  mkdirSync(join(old[0]!, 'node_modules', '.git'));
  mkdirSync(join(old[1]!, 'node_modules', 'objects'));
  writeFileSync(join(old[1]!, 'node_modules', 'HEAD'), 'draft');
  linkSync(
    join(old[2]!, 'node_modules', 'pkg', 'dist', '0'),
    join(t.home, 'outside'),
  );
  writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
  let clock = Date.now() + 2 * HOUR;
  let listing = false;
  using timer = vi
    .spyOn(Date, 'now')
    .mockImplementation(() => (clock += listing ? 60 : 0));
  let processes = 0;
  const run: Runner = (command, args, opts) => {
    if (command === 'ps') listing = ++processes === 2;
    return t.run(command, args, opts);
  };
  let deferred = 0;
  for (let hour = 0; hour < 24; hour++) {
    processes = 0;
    t.world.now += HOUR;
    t.pass('on', { run });
    const lines = t.out.filter((line) =>
      line.includes('scratch listing time exhausted'),
    );
    expect(lines.length).toBeLessThanOrEqual(1);
    deferred += lines.length;
  }
  expect(timer).toHaveBeenCalled();
  expect(deferred).toBeGreaterThan(0);
  expect(old.slice(0, 3).every((path) => existsSync(path))).toBe(true);
  expect(
    old.slice(3).filter((path) => existsSync(path)),
    t.out.join(' '),
  ).toHaveLength(0);
});

test.each(['ENOENT', 'EACCES'])(
  'a review stat failure reports only its operation and %s',
  (code) => {
    const t = setup();
    const path = t.folder('review-' + randomUUID(), { 'notes.md': 'done' });
    const tree = walk(
      {
        lstat(file) {
          if (file.endsWith('notes.md'))
            throw Object.assign(Error('private text'), { code });
          return lstatSync(file);
        },
      },
      t.root,
      path,
      Infinity,
      undefined,
      true,
      Infinity,
      true,
      true,
    );
    expect(tree).toEqual({ keep: 'entry stat failed: ' + code });
  },
);

test.each([1, 2])(
  'hourly inspection starts from scratch after %i vanished entries',
  (losses) => {
    const t = setup();
    const path = t.folder('review-' + randomUUID(), {});
    for (const name of ['first', 'second']) {
      const dir = join(path, name);
      mkdirSync(join(dir, '.git'), { recursive: true });
    }
    let checks = 0;
    using inspect = vi
      .spyOn(reviewInspection, 'inspectReview')
      .mockImplementation((_home, dir, reading) => {
        if (typeof reading === 'string')
          throw Error('unexpected dependency pass');
        reading.clones.push({
          identity: dir,
          repository: PRODUCT_REPO,
          head: 'a'.repeat(40),
          commits: ['a'.repeat(40)],
        });
        // Both scans have already collected clone evidence when the last
        // checkout loses a file between the directory read and its stat.
        checks++;
        if (checks === 2 || (losses === 2 && checks === 4))
          lstatSync(join(dir, 'vanished'));
        return undefined;
      });
    const entry = inspectFolders(
      t.home,
      [],
      t.run,
      [path],
      t.root,
      t.base,
      'shortlist',
    ).scratch[0]!;
    expect(inspect).toHaveBeenCalledTimes(4);
    if (losses === 1) {
      expect(entry.keep).toBeUndefined();
      expect(
        entry.clones?.map((clone) => basename(clone.identity)).sort(),
      ).toEqual(['first', 'second']);
    } else {
      expect(entry.keep).toBe('checkout failed: ENOENT');
      expect(entry.clones).toBeUndefined();
    }
  },
);

function reviewGit(dir: string) {
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        dir,
        '-c',
        'user.email=test@example.org',
        '-c',
        'user.name=Test',
        ...args,
      ],
      { encoding: 'utf8' },
    ).trim();
  return git;
}

test.each(['hourly', 'immediate'])(
  'an unconfirmed checkout still loses only its ignored dependencies on %s cleanup',
  (kind) => {
    const { t, rows, add } = reviewBacklog();
    const folder = add();
    const dir = join(folder, 'code');
    const packages = join(dir, 'node_modules');
    mkdirSync(packages, { recursive: true });
    const git = reviewGit(dir);
    git('init', '-q', '-b', 'main');
    git(
      'remote',
      'add',
      'origin',
      'https://github.com/' + PRODUCT_REPO + '.git',
    );
    writeFileSync(join(dir, '.gitignore'), 'node_modules/\n');
    git('add', '.gitignore');
    git('commit', '-qm', 'saved');
    writeFileSync(join(packages, 'large'), 'disposable');
    writeFileSync(join(dir, 'draft'), 'keep');
    writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
    t.world.now += HOUR;
    afterReviewSetup(t.world.now, () => {
      if (kind === 'hourly') t.pass();
      else
        retiredFolder(
          {
            home: t.home,
            root: t.root,
            active: [],
            cwd: t.base,
            check: { uid: process.getuid!(), home: join(t.base, 'user-home') },
            authorize: () => true,
            run: t.run,
            out: (line) => t.out.push(line),
            repositories: new Set([PRODUCT_REPO.toLowerCase()]),
          },
          rows[0] as Parameters<typeof retiredFolder>[1],
        );
    });
    expect(t.out.join(' ')).toContain('unconfirmed commit');
    expect(existsSync(packages)).toBe(false);
    expect(readFileSync(join(dir, 'draft'), 'utf8')).toBe('keep');
  },
);

test.each(['nested checkout', 'new tip'])(
  'a %s missing from the proposed proof prevents hourly removal',
  (change) => {
    const { t, rows, add } = reviewBacklog();
    const folder = add();
    const outer = join(folder, 'outer');
    const nested = join(outer, 'nested');
    mkdirSync(change === 'nested checkout' ? nested : outer, {
      recursive: true,
    });
    for (const dir of change === 'nested checkout'
      ? [outer, nested]
      : [outer]) {
      const git = reviewGit(dir);
      git('init', '-q', '-b', 'main');
      git(
        'remote',
        'add',
        'origin',
        'https://github.com/' + PRODUCT_REPO + '.git',
      );
      git('commit', '--allow-empty', '-qm', dir === outer ? 'outer' : 'nested');
    }
    const head = reviewGit(outer)('rev-parse', 'HEAD');
    using reads = vi.spyOn(reviewInspection, 'inspectReview');
    writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
    const run: Runner = (cmd, args, opts) => {
      if (cmd !== 'gh') return t.run(cmd, args, opts);
      if (args[1] === 'graphql' && change === 'new tip') {
        // Git has an additional commit after GitHub was asked about HEAD.
        // Restore HEAD so only the reflog can reveal the unpublished tip.
        const git = reviewGit(outer);
        git('commit', '--allow-empty', '-qm', 'private');
        git('reset', '-q', '--hard', head);
        expect(git('rev-parse', 'HEAD')).toBe(head);
      }
      const meter = { remaining: 4500, limit: 5000 };
      const reply =
        args[1] === 'graphql'
          ? { data: { r0: { object: { oid: head } } } }
          : { resources: { core: meter, graphql: meter } };
      return { code: 0, stdout: JSON.stringify(reply), stderr: '' };
    };
    t.world.now += HOUR;
    afterReviewSetup(t.world.now, () => t.pass('on', { run }));
    expect(existsSync(outer)).toBe(true);
    if (change === 'new tip') {
      expect(reviewGit(outer)('rev-parse', 'HEAD@{1}')).not.toBe(head);
      const tips = reads.mock.calls.map(([, , reading]) =>
        typeof reading === 'string' ? [] : reading.clones[0]?.commits,
      );
      expect(tips[0]).toEqual([head]);
      expect(tips[1]).toContain(reviewGit(outer)('rev-parse', 'HEAD@{1}'));
      expect(t.out.join(' ')).toContain('changed or in use');
      return;
    }
    expect(existsSync(nested)).toBe(true);
    expect(t.out.join(' ')).toContain(
      'additional checkout found during full inspection',
    );
  },
);

test('a detached shortlist reproduces packed and reflog-only tips, then refuses a dirty index', () => {
  const t = setup();
  const dir = t.folder('review-' + randomUUID(), { file: 'clean' });
  const git = reviewGit(dir);
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'https://github.com/' + PRODUCT_REPO + '.git');
  git('add', 'file');
  git('commit', '-qm', 'base');
  git('pack-refs', '--all');
  git('checkout', '-q', '--detach');
  git('commit', '--allow-empty', '-qm', 'private');
  const privateTip = git('rev-parse', 'HEAD');
  git('reset', '-q', '--hard', 'HEAD~1');
  const read = (shortlist: boolean) => {
    const reading: reviewInspection.ReviewReading = { clones: [] };
    const reason = reviewInspection.inspectReview(
      t.home,
      dir,
      reading,
      Date.now() + 8000,
      shortlist,
    );
    return { reading, reason };
  };
  const proposed = read(true);
  expect(proposed.reading.clones[0]?.commits).toContain(privateTip);
  expect(read(false)).toEqual(proposed);
  git('tag', '-a', '-m', 'tagged', 'annotated');
  const tagged = read(true);
  expect(tagged.reading.clones).toHaveLength(1);
  expect(tagged.reading.clones[0]?.commits).not.toContain(
    git('rev-parse', 'refs/tags/annotated'),
  );
  expect(read(false)).toEqual(tagged);
  git('tag', '-d', 'annotated');
  git('update-index', '--skip-worktree', 'file');
  expect(read(true)).toEqual(proposed);
  expect(read(false).reason).toContain('unsaved');
});

test('the shortlist keeps an oversized checkout without proposing a prefix', () => {
  const t = setup();
  const dir = t.folder('review-' + randomUUID(), {});
  const meta = join(dir, '.git');
  mkdirSync(meta);
  const refs = Array.from(
    { length: 4097 },
    (_, i) => (i + 1).toString(16).padStart(40, '0') + ' refs/heads/b' + i,
  );
  writeFileSync(join(meta, 'packed-refs'), refs.join('\n') + '\n');
  writeFileSync(join(meta, 'HEAD'), 'ref: refs/heads/b0\n');
  writeFileSync(join(meta, 'index'), 'shortlist only');
  writeFileSync(
    join(meta, 'config'),
    '[remote "origin"]\n url = https://github.com/' + PRODUCT_REPO + '.git\n',
  );
  const reading = { clones: [] };
  expect(
    reviewInspection.inspectReview(
      t.home,
      dir,
      reading,
      Date.now() + 8000,
      true,
    ),
  ).toBe('invalid or excessive checkout tips');
  expect(reading.clones).toEqual([]);
});

test('overlapping cleanup passes retain both sets of positive receipts', () => {
  const t = setup();
  const file = join(t.home, 'scratch-sweep-commits.json');
  const pass = (oid: string) => {
    const proof = new CommitProof((_cmd, args) => {
      const meter = { remaining: 4500, limit: 5000 };
      const reply =
        args[1] === 'rate_limit'
          ? { resources: { core: meter, graphql: meter } }
          : {
              data: {
                r0: {
                  id: 'repo1',
                  nameWithOwner: PRODUCT_REPO,
                  object: { oid },
                },
              },
            };
      return { code: 0, stdout: JSON.stringify(reply), stderr: '' };
    }, file);
    proof.check(PRODUCT_REPO, oid);
    proof.resolve();
    return proof;
  };
  const first = pass('a'.repeat(40));
  const second = pass('b'.repeat(40));
  first.persist();
  second.persist();
  const next = new CommitProof(t.run, file);
  expect(next.check(PRODUCT_REPO, 'a'.repeat(40))).toBe(true);
  expect(next.check(PRODUCT_REPO, 'b'.repeat(40))).toBe(true);
});

test('a full batch of private tips cannot starve a later published review', () => {
  const { t, rows, add } = reviewBacklog();
  const first = add();
  const meta = join(first, 'code', '.git');
  mkdirSync(join(meta, 'objects'), { recursive: true });
  const tips = Array.from({ length: 98 }, (_, i) =>
    (i + 1).toString(16).padStart(40, '0'),
  );
  writeFileSync(join(meta, 'HEAD'), tips[0] + '\n');
  writeFileSync(join(meta, 'index'), 'shortlist only');
  writeFileSync(
    join(meta, 'packed-refs'),
    tips.map((oid, i) => oid + ' refs/heads/b' + i).join('\n'),
  );
  const url = 'https://github.com/' + PRODUCT_REPO + '.git';
  writeFileSync(
    join(meta, 'config'),
    '[remote "origin"]\n url = ' + url + '\n',
  );
  const second = add();
  const dir = join(second, 'code');
  mkdirSync(dir);
  const git = reviewGit(dir);
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', url);
  git('commit', '--allow-empty', '-qm', 'published');
  const published = git('rev-parse', 'HEAD');
  writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
  const batches: string[][] = [];
  // The quota allows one request in each pass, so the next must resume.
  let spent = false;
  const run: Runner = (cmd, args, opts) => {
    if (cmd !== 'gh') return t.run(cmd, args, opts);
    const meter = { remaining: spent ? 0 : 4500, limit: 5000 };
    if (args[1] === 'rate_limit')
      return {
        code: 0,
        stdout: JSON.stringify({ resources: { core: meter, graphql: meter } }),
        stderr: '',
      };
    const batch = [
      ...args.at(-1)!.matchAll(/object\(oid:"([a-f0-9]{40})"\)/g),
    ].map((m) => m[1]!);
    batches.push(batch);
    spent = true;
    const data = Object.fromEntries(
      batch.map((oid, i) => [
        'r' + i,
        { object: oid === published ? { oid } : null },
      ]),
    );
    return { code: 0, stdout: JSON.stringify({ data }), stderr: '' };
  };
  for (let i = 0; i < 2; i++) {
    t.world.now += HOUR;
    spent = false;
    afterReviewSetup(t.world.now, () => t.pass('on', { run }));
    expect(existsSync(first)).toBe(true);
  }
  expect(batches).toHaveLength(2);
  expect(batches[0]).toEqual(tips.slice(0, 96));
  expect(batches[1]).toHaveLength(96);
  expect(batches[1]?.slice(0, 3)).toEqual([...tips.slice(96), published]);
  expect(existsSync(second)).toBe(false);
});

test('a large review needs every batch and a fresh matching Git inspection', () => {
  const { t, rows, add } = reviewBacklog();
  const folder = add();
  const dir = join(folder, 'code');
  mkdirSync(dir);
  const git = reviewGit(dir);
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'https://github.com/' + PRODUCT_REPO + '.git');
  const input = Array.from(
    { length: 98 },
    (_, i) =>
      `commit refs/heads/b${i}\ncommitter Test <test@example.org> 1234567890 +0000\ndata ${String(i).length}\n${i}\n\n`,
  ).join('');
  execFileSync('git', ['-C', dir, 'fast-import', '--quiet'], { input });
  git('checkout', '-q', '--detach', 'b0');
  git('tag', '-a', '-m', 'packed tag', 'tagged', 'b2');
  git('pack-refs', '--all');
  const tips = git('rev-list', '--no-walk', '--branches').split('\n').sort();
  expect(tips).toHaveLength(98);
  writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
  const batches: string[][] = [];
  let spent = false;
  const run: Runner = (cmd, args, opts) => {
    if (cmd !== 'gh') return t.run(cmd, args, opts);
    const meter = { remaining: spent ? 0 : 4500, limit: 5000 };
    if (args[1] === 'rate_limit')
      return {
        code: 0,
        stdout: JSON.stringify({ resources: { core: meter, graphql: meter } }),
        stderr: '',
      };
    const batch = [
      ...args.at(-1)!.matchAll(/object\(oid:"([a-f0-9]{40})"\)/g),
    ].map((m) => m[1]!);
    batches.push(batch);
    spent = true;
    const data = Object.fromEntries(
      batch.map((oid, i) => [
        'r' + i,
        {
          id: 'repo1',
          nameWithOwner: PRODUCT_REPO,
          object: batches.length === 2 && oid === tips[97] ? null : { oid },
        },
      ]),
    );
    if (batches.length === 3) git('checkout', '-q', '--detach', 'b1');
    return { code: 0, stdout: JSON.stringify({ data }), stderr: '' };
  };
  using reads = vi.spyOn(reviewInspection, 'inspectReview');
  const tick = () => {
    t.world.now += HOUR;
    spent = false;
    afterReviewSetup(t.world.now, () => t.pass('on', { run }));
  };
  tick();
  expect(batches).toEqual([tips.slice(0, 96)]);
  expect(existsSync(folder)).toBe(true);
  tick();
  expect(batches[1]).toEqual(tips.slice(96));
  expect(existsSync(folder)).toBe(true);
  expect(reads.mock.calls.map((call) => call[4])).toEqual([true, true]);
  tick();
  expect(batches[2]).toEqual([tips[97]]);
  expect(existsSync(folder)).toBe(true);
  expect(t.out.join(' ')).toContain('changed or in use');
  tick();
  expect(batches).toHaveLength(3);
  expect(existsSync(folder)).toBe(false);
});

test('the hourly shortlist batches 96 distinct tips and rechecks confirmed clones with Git', () => {
  const { t, rows, add } = reviewBacklog();
  const folders = Array.from({ length: 97 }, add);
  for (const [i, path] of folders.entries()) {
    const meta = join(path, 'code', '.git');
    mkdirSync(join(meta, 'objects'), { recursive: true });
    const tip = (i + 1).toString(16).padStart(40, '0');
    writeFileSync(join(meta, 'HEAD'), tip + '\n');
    writeFileSync(
      join(meta, 'config'),
      '[remote "origin"]\n url = https://github.com/' + PRODUCT_REPO + '.git\n',
    );
    // A regular index file suffices only to propose a tip.
    writeFileSync(join(meta, 'index'), 'damaged');
  }
  writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
  let calls = 0;
  const run: Runner = (cmd, args, opts) => {
    if (cmd !== 'gh') return t.run(cmd, args, opts);
    const meter = { remaining: calls ? 0 : 4500, limit: 5000 };
    if (args[1] === 'rate_limit')
      return {
        code: 0,
        stdout: JSON.stringify({ resources: { core: meter, graphql: meter } }),
        stderr: '',
      };
    calls++;
    const keys = [...args.at(-1)!.matchAll(/object\(oid:"([a-f0-9]{40})"\)/g)];
    expect(keys).toHaveLength(96);
    return {
      code: 0,
      stdout: JSON.stringify({
        data: { r0: { object: { oid: keys[0]![1] } } },
      }),
      stderr: '',
    };
  };
  t.world.now += HOUR;
  afterReviewSetup(t.world.now, () => t.pass('on', { run }));
  expect(calls).toBe(1);
  expect(t.out.join(' ')).toContain('recheck kept');
  expect(folders.every(existsSync)).toBe(true);
});

test('a local clone sharing Git objects outside the review stays', () => {
  const { t, add } = reviewBacklog();
  const path = add();
  const repo = join(t.base, 'source');
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', [
    '-C',
    repo,
    '-c',
    'user.email=test@example.org',
    '-c',
    'user.name=Test',
    'commit',
    '--allow-empty',
    '-qm',
    'initial',
  ]);
  execFileSync('git', ['clone', '-q', '--local', repo, join(path, 'code')]);
  const tree = walk(
    { lstat: lstatSync },
    t.root,
    path,
    Infinity,
    () => undefined,
    true,
    Infinity,
    true,
    true,
  );
  expect(tree).toEqual({
    keep: 'review file linked outside its folder',
    disposableDownloads: true,
  });
  expect(existsSync(path)).toBe(true);
});

test('without cost only a finished review with a posted verdict qualifies', () => {
  const { t, rows, add } = reviewBacklog();
  const finished = add();
  const unposted = add();
  writeFileSync(
    join(t.home, 'review-sessions.json'),
    JSON.stringify(
      rows.map((one, i) => ({
        ...(one as object),
        cost: undefined,
        ...(i === 1 ? { verdict: undefined } : {}),
      })),
    ),
  );
  t.world.now += HOUR;
  afterReviewSetup(t.world.now, () => t.pass());
  expect(existsSync(finished)).toBe(false);
  expect(existsSync(unposted)).toBe(true);
});

test.each(['confirmed', 'private'])(
  'the hourly sweep checks an indexless clone with a %s tip',
  (kind) => {
    const { t, rows, add } = reviewBacklog();
    const folder = add();
    const source = join(t.base, 'source');
    execFileSync('git', ['init', '-q', '-b', 'main', source]);
    const upstream = reviewGit(source);
    upstream('commit', '--allow-empty', '-qm', 'published');
    const head = upstream('rev-parse', 'HEAD');
    const dir = join(folder, 'checkout');
    execFileSync('git', [
      'clone',
      '--no-hardlinks',
      '--no-checkout',
      '-q',
      source,
      dir,
    ]);
    const local = reviewGit(dir);
    local(
      'remote',
      'set-url',
      'origin',
      'https://github.com/' + PRODUCT_REPO + '.git',
    );
    if (kind === 'private') {
      local('commit', '--allow-empty', '-qm', 'private');
      unlinkSync(join(dir, '.git', 'index'));
    }
    const tip = local('rev-parse', 'HEAD');
    expect(existsSync(join(dir, '.git', 'index'))).toBe(false);
    writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
    const meter = { remaining: 4500, limit: 5000 };
    const run: Runner = (cmd, args, opts) => {
      if (cmd !== 'gh') return t.run(cmd, args, opts);
      if (args[1] === 'rate_limit')
        return {
          code: 0,
          stdout: JSON.stringify({
            resources: { core: meter, graphql: meter },
          }),
          stderr: '',
        };
      expect(args.at(-1)).toContain(tip);
      return {
        code: 0,
        stdout: JSON.stringify({ data: { r0: { object: { oid: head } } } }),
        stderr: '',
      };
    };
    t.world.now += HOUR;
    afterReviewSetup(t.world.now, () => t.pass('on', { run }));
    if (kind === 'confirmed') {
      expect(existsSync(folder), t.out.join(' ')).toBe(false);
    } else {
      expect(t.out.join(' ')).toContain('unconfirmed commit');
      expect(local('rev-parse', 'HEAD')).toBe(tip);
    }
  },
);

test('an indexless review proves partial files and all tips without writing the checkout', () => {
  const t = setup();
  const origin = t.folder('source', { file: 'saved', other: 'second' });
  const git = reviewGit(origin);
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-qm', 'base');
  const dir = join(t.root, 'review-' + randomUUID());
  execFileSync('git', ['clone', '--no-checkout', '-q', origin, dir]);
  const local = reviewGit(dir);
  local(
    'remote',
    'set-url',
    'origin',
    'https://github.com/' + PRODUCT_REPO + '.git',
  );
  const meta = join(dir, '.git');
  const read = (shortlist = false) => {
    const reading: reviewInspection.ReviewReading = { clones: [] };
    const reason = reviewInspection.inspectReview(
      t.home,
      dir,
      reading,
      Date.now() + 8000,
      shortlist,
    );
    expect(existsSync(join(meta, 'index'))).toBe(false);
    return { reading, reason };
  };
  const empty = read(true);
  expect(empty.reading.clones[0]?.head).toBe(git('rev-parse', 'HEAD'));
  expect(empty.reading.needsCompletion).toBe(true);
  expect(read()).toEqual(empty);
  writeFileSync(join(dir, 'file'), 'saved');
  expect(read().reading.clones).toHaveLength(1);
  chmodSync(join(dir, 'file'), 0o755);
  expect(read().reason).toContain('changed file mode');
  chmodSync(join(dir, 'file'), 0o644);
  writeFileSync(join(dir, 'private'), 'notes');
  expect(read().reason).toContain('untracked');
  unlinkSync(join(dir, 'private'));
  writeFileSync(join(dir, 'file'), 'draft');
  expect(read().reason).toContain('changed file');
  local('reset', '--hard', 'HEAD');
  local('commit', '--allow-empty', '-qm', 'local');
  const tip = local('rev-parse', 'HEAD');
  unlinkSync(join(meta, 'index'));
  expect(read().reading.clones[0]?.commits).toContain(tip);
  local('reset', '--hard', 'HEAD~1');
  unlinkSync(join(meta, 'index'));
  expect(read().reading.clones[0]?.commits).toContain(tip);
  writeFileSync(join(meta, 'HEAD.lock'), '');
  expect(read().reason).toContain('lock');
  unlinkSync(join(meta, 'HEAD.lock'));
  local('reset', '--hard', 'HEAD');
  writeFileSync(join(dir, 'file'), 'work');
  local('stash', 'push', '-q');
  unlinkSync(join(meta, 'index'));
  expect(read().reason).toContain('stash');
  local('stash', 'clear');
  const blob = local('rev-parse', 'HEAD:file');
  unlinkSync(join(meta, 'objects', blob.slice(0, 2), blob.slice(2)));
  expect(read().reason).toContain('missing checkout blob');
});

test('an interrupted clone and a checkout without origin retain their work', () => {
  const { t, rows, add } = reviewBacklog();
  const missing = add();
  const unknown = add();
  for (const folder of [missing, unknown]) {
    execFileSync('git', ['init', '-q', folder]);
    writeFileSync(join(folder, 'draft'), 'private');
  }
  execFileSync('git', ['-C', unknown, 'add', 'draft']);
  writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
  t.world.now += HOUR;
  t.pass();
  expect(t.out.join(' ')).toContain('missing Git index');
  expect(t.out).toContain('review folders kept for missing Git index: 1');
  expect(t.out.join(' ')).toContain('unknown origin');
  for (const folder of [missing, unknown])
    expect(readFileSync(join(folder, 'draft'), 'utf8')).toBe('private');
});

test('an unreadable review directory keeps its contents and reports the failing operation', () => {
  const { t, rows, add } = reviewBacklog();
  const path = add();
  const dir = join(path, 'private');
  mkdirSync(dir, { mode: 0 });
  try {
    writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
    t.world.now += HOUR;
    t.pass();
    expect(t.out.join(' ')).toContain('directory listing failed: EACCES');
    expect(existsSync(path)).toBe(true);
  } finally {
    chmodSync(dir, 0o700);
  }
});

test('a linked review store cannot stop unrelated daily cleanup', () => {
  const t = setup();
  const unrelated = t.folder('shop-idle-work');
  const review = t.folder('review-' + randomUUID());
  const other = join(t.base, 'bad-store');
  mkdirSync(other);
  symlinkSync(join(t.home, 'foreign'), join(other, 'review-sessions.json'));
  const pass = () =>
    t.pass('on', { projects: [{ home: other, repo: PRODUCT_REPO }] });
  expect(pass()).toBe('dry');
  t.world.now += 24 * HOUR;
  expect(pass()).toBe('swept');
  expect(t.out.join(' ')).toContain('unreadable review store 2 live table');
  expect(existsSync(unrelated)).toBe(false);
  expect(existsSync(review)).toBe(true);
});

test('changed review tables get at most 128 refreshes each per pass', () => {
  const t = setup();
  const table = join(t.home, 'review-sessions.json');
  const stable = 'review-' + randomUUID();
  const updates = new ReviewChanges(new Set([t.home]));
  for (let revision = 1; revision <= 128; revision++) {
    // Guarantee a distinct size even when the volume has coarse timestamps.
    writeFileSync(table, '[]' + ' '.repeat(revision));
    expect(updates.current(stable), 'refresh ' + revision).toBe(true);
  }
  writeFileSync(table, '[]');
  expect(updates.current(stable)).toBeUndefined();
});

test.each(['linked', 'malformed'])(
  'a %s mid-batch queue stops work and resumes before the first deferred review',
  (kind) => {
    const { t, rows, add } = reviewBacklog();
    const folders = Array.from({ length: 80 }, add);
    const file = join(t.home, 'review-sessions.json');
    writeFileSync(file, JSON.stringify(rows));
    let reads = 0;
    const run: Runner = (cmd, args, opts) => {
      // Initial evidence and shortlist, then two completed removals and
      // a write during the third folder's full inspection.
      if (cmd === 'ps' && ++reads === 7) {
        if (kind === 'malformed') writeFileSync(file, '[');
        else {
          renameSync(file, file + '.saved');
          symlinkSync(file + '.saved', file);
        }
      }
      return t.run(cmd, args, opts);
    };
    t.world.now += HOUR;
    afterReviewSetup(t.world.now, () => t.pass('on', { run }));
    expect(folders.filter((path) => !existsSync(path))).toEqual(
      folders.slice(0, 2),
    );
    expect(reads).toBe(8);
    expect(t.out.join(' ')).toContain('cursor retained');
    if (kind === 'malformed') writeFileSync(file, JSON.stringify(rows));
    else {
      unlinkSync(file);
      renameSync(file + '.saved', file);
    }
    t.world.now += HOUR;
    afterReviewSetup(t.world.now, () => t.pass());
    expect(t.out.find((line) => line.startsWith('removed finished'))).toContain(
      basename(folders[2]!),
    );
    expect(folders.slice(2, 66).every((path) => !existsSync(path))).toBe(true);
  },
);

test('busy review queues still drain past refused downloads even when a write happens on every pass', () => {
  const { t, rows, add } = reviewBacklog();
  const refused = Array.from({ length: 10 }, add);
  const completed = Array.from({ length: 390 }, add);
  for (const path of refused) {
    mkdirSync(join(path, 'code'));
    writeFileSync(join(path, 'code', '.git'), 'invalid');
    mkdirSync(join(path, 'tools'));
    writeFileSync(join(path, 'tools', 'tool'), 'download');
  }
  const file = join(t.home, 'review-sessions.json');
  writeFileSync(file, JSON.stringify(rows));
  for (let pass = 0; pass < 2; pass++) {
    if (pass === 1) {
      completed.push(...Array.from({ length: 16 }, add));
      writeFileSync(file, JSON.stringify(rows));
    }
    let reads = 0;
    const run: Runner = (cmd, args, opts) => {
      if (cmd === 'ps' && ++reads === 3) {
        writeFileSync(
          file,
          JSON.stringify([
            ...rows,
            { id: randomUUID(), repo: 'other/registry' },
          ]),
        );
      }
      return t.run(cmd, args, opts);
    };
    t.world.now += HOUR;
    afterReviewSetup(t.world.now, () => t.pass('on', { run }));
    expect(completed.filter((path) => existsSync(path))).toHaveLength(0);
    expect(refused.every((path) => existsSync(path))).toBe(true);
    expect(reads).toBeGreaterThan(3);
  }
  expect(existsSync(join(refused[0]!, 'tools'))).toBe(false);
});

test.each(['conflict', 'unreadable queue'])(
  'a %s during pruning protects downloads and respects the cursor',
  (kind) => {
    const { t, rows, add } = reviewBacklog();
    const kept = add();
    const free = add();
    mkdirSync(join(kept, 'code'));
    writeFileSync(join(kept, 'code', '.git'), 'invalid');
    mkdirSync(join(kept, 'tools'));
    const note = join(kept, 'tools', 'tool');
    writeFileSync(note, 'download');
    const file = join(t.home, 'review-sessions.json');
    writeFileSync(file, JSON.stringify(rows));
    const other = join(t.base, 'other');
    mkdirSync(other);
    let reads = 0;
    const run: Runner = (cmd, args, opts) => {
      if (cmd === 'ps' && ++reads === 3) {
        if (kind === 'conflict') {
          writeFileSync(
            join(other, 'review-sessions.json'),
            JSON.stringify([rows[0]]),
          );
        } else {
          renameSync(file, file + '.saved');
          symlinkSync(file + '.saved', file);
        }
      }
      return t.run(cmd, args, opts);
    };
    t.world.now += HOUR;
    afterReviewSetup(t.world.now, () =>
      t.pass('on', { run, projects: [{ repo: PRODUCT_REPO, home: other }] }),
    );
    expect(t.out.join(' ')).toContain(
      kind === 'conflict'
        ? 'review records changed or unreadable'
        : 'cursor retained',
    );
    expect(readFileSync(note, 'utf8')).toBe('download');
    const cursor = join(t.home, 'scratch-review-cursor');
    if (kind === 'conflict') {
      expect(existsSync(free)).toBe(false);
      expect(readFileSync(cursor, 'utf8')).toBe(basename(free));
    } else {
      expect(existsSync(free)).toBe(true);
      expect(existsSync(cursor)).toBe(false);
    }
  },
);

test('queue writes before every folder preserve changed rows and drain the rest within the hourly budget', () => {
  const { t, rows, add } = reviewBacklog();
  const folders = Array.from({ length: 64 }, add);
  const file = join(t.home, 'review-sessions.json');
  const archive = join(t.home, 'review-sessions-archive.jsonl');
  writeFileSync(archive, JSON.stringify({ repo: 'other/registry' }) + '\n');
  writeFileSync(file, JSON.stringify(rows));
  using archiveReads = vi.spyOn(reviewArchives, 'readArchiveSlice');
  let writes = 0;
  let processReads = 0;
  const run: Runner = (cmd, args, opts) => {
    // The first two reads are the snapshot and shortlist. Every removal
    // then performs one full inspection and one fresh process check.
    if (
      cmd === 'ps' &&
      ++processReads > 2 &&
      processReads % 2 === 0 &&
      writes < folders.length
    ) {
      writes++;
      const changed = rows.map((row, i) =>
        i === 7 && writes >= 7
          ? { ...(row as object), status: 'active', archivedAt: undefined }
          : row,
      );
      writeFileSync(
        file,
        JSON.stringify([
          ...changed,
          { repo: 'other/registry', id: randomUUID() },
        ]),
      );
    }
    return t.run(cmd, args, opts);
  };
  t.world.now += HOUR;
  const start = performance.now();
  afterReviewSetup(t.world.now, () => t.pass('on', { run }));
  expect(performance.now() - start).toBeLessThan(8000);
  expect(writes).toBe(64);
  expect(folders.filter((path) => existsSync(path))).toEqual([folders[7]]);
  expect(
    t.out.filter((line) => line.startsWith('outside registry:')),
  ).toHaveLength(1);
  expect(
    archiveReads.mock.calls.filter(([path]) => path === archive),
  ).toHaveLength(1);
  // The owner finishes again before the next pass.
  writeFileSync(file, JSON.stringify(rows));
  t.world.now += HOUR;
  afterReviewSetup(t.world.now, () => t.pass());
  expect(existsSync(folders[7]!)).toBe(false);
});

test.each(['new open file', 'removed successor'])(
  'a final daily %s invalidates the original deletion proof',
  (kind) => {
    const t = setup();
    const failed = {
      id: randomUUID(),
      repo: PRODUCT_REPO,
      number: 5,
      reviewer: 'g5',
      proofPlan: false,
      head: 'a'.repeat(40),
      status: 'failed',
      requestedAt: '2026-11-02T00:00:00Z',
      attempts: 1,
      archivedAt: '2026-11-03T00:00:00Z',
      agent: LIVE.replace(/^a/, '1'),
    };
    const successor = {
      ...failed,
      id: randomUUID(),
      head: 'b'.repeat(40),
      requestedAt: '2026-11-04T00:00:00Z',
      archivedAt: '2026-11-05T00:00:00Z',
    };
    const folder = t.folder('review-' + failed.id, {
      'notes.md': 'keep my work',
    });
    const file = join(t.home, 'review-sessions.json');
    writeFileSync(file, JSON.stringify([failed, successor]));
    expect(t.pass()).toBe('dry');
    expect(t.out.join(' ')).toContain('would delete ' + JSON.stringify(folder));
    t.world.now += 24 * HOUR;
    let snapshots = 0;
    const run: Runner = (cmd, args, opts) => {
      // Change the evidence only after the shared deletion snapshot.
      if (cmd === 'lsof' && ++snapshots === 3) {
        if (kind === 'new open file')
          t.world.open.push(join(folder, 'notes.md'));
        else writeFileSync(file, JSON.stringify([failed]));
      }
      return t.run(cmd, args, opts);
    };
    expect(t.pass('on', { run })).toBe('swept');
    expect(snapshots).toBe(3);
    expect(readFileSync(join(folder, 'notes.md'), 'utf8')).toBe('keep my work');
  },
);

test('daily retirement refreshes changed records and retains a deferred listing for tomorrow', () => {
  const t = setup();
  const rows = Array.from({ length: 3 }, (_, number) => ({
    id: randomUUID(),
    repo: PRODUCT_REPO,
    number: number + 1,
    reviewer: 'g5',
    proofPlan: false,
    head: 'a'.repeat(40),
    status: 'failed',
    requestedAt: '2026-11-02T00:00:00Z',
    attempts: 1,
    archivedAt: '2026-11-03T00:00:00Z',
    verdict: { word: 'APPROVE', id: number + 1 },
  }));
  const folders = rows.map((row) =>
    t.folder('review-' + row.id, { 'notes.md': 'done' }),
  );
  const file = join(t.home, 'review-sessions.json');
  writeFileSync(file, JSON.stringify(rows));
  expect(t.pass()).toBe('dry');
  t.world.now += 24 * HOUR;
  t.world.onDf = () =>
    writeFileSync(
      file,
      JSON.stringify([
        { ...rows[0], status: 'active', archivedAt: undefined },
        ...rows.slice(1),
        { repo: 'other/registry', id: randomUUID() },
      ]),
    );
  expect(t.pass()).toBe('swept');
  expect(folders.map((path) => existsSync(path))).toEqual([true, false, false]);
  t.world.onDf = () => {};
  writeFileSync(file, JSON.stringify(rows));
  t.world.now += 24 * HOUR;
  expect(t.pass()).toBe('swept');
  expect(existsSync(folders[0]!)).toBe(false);
});

test('one history read serves a batch of completed reviews', () => {
  const { t, rows, add } = reviewBacklog();
  const folders = Array.from({ length: 12 }, add);
  writeFileSync(
    join(t.home, 'review-sessions.json'),
    JSON.stringify([...rows, { repo: 'outside/registry' }]),
  );
  t.world.now += HOUR;
  afterReviewSetup(t.world.now, () => t.pass());
  expect(t.out).toContain('review folders kept for missing Git index: 0');
  expect(folders.every((folder) => !existsSync(folder))).toBe(true);
  expect(
    t.out.filter((line) => line.startsWith('outside registry:')),
  ).toHaveLength(1);
});

test('hourly review capacity drains a thousand old folders alongside 300 arrivals per day', () => {
  const { t, rows, add } = reviewBacklog();
  const old = Array.from({ length: 1000 }, add);
  for (let hour = 0; hour < 24; hour++) {
    for (let i = 0; i < (hour % 2 ? 12 : 13); i++) add();
    writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
    t.world.now += HOUR;
    t.pass();
  }
  expect(
    old.filter((path) => existsSync(path)),
    t.out.join(' '),
  ).toHaveLength(0);
});

test('finished reviews discard loose artifacts and leave open or unverified folders intact', () => {
  const t = setup();
  t.twice();
  const rows = ['unknown', 'open', 'missing', 'linked'].map((kind) => {
    const id =
      '12345678-1234-4234-8234-' +
      String(['unknown', 'open', 'missing', 'linked'].indexOf(kind)).padStart(
        12,
        '0',
      );
    const dir = t.folder('review-' + id, { 'verdict.md': 'done' });
    const tools = join(dir, 'tools');
    mkdirSync(tools);
    writeFileSync(join(tools, 'download'), 'tool');
    if (kind === 'unknown') {
      writeFileSync(join(dir, 'draft.patch'), 'work');
      writeFileSync(join(dir, 'run.log'), 'log');
      writeFileSync(join(dir, 'test.ts'), 'script');
      mkdirSync(join(dir, 'screenshots'));
      symlinkSync(t.home, join(dir, 'screenshots', 'outside'));
    }
    if (kind === 'linked') symlinkSync(t.home, join(dir, 'outside'));
    if (kind === 'open') t.world.open.push(join(dir, 'verdict.md'));
    return {
      dir,
      tools,
      row: {
        id,
        repo: PRODUCT_REPO,
        number: 5,
        reviewer: 'g5',
        proofPlan: false,
        head: 'a'.repeat(40),
        status: 'finished',
        requestedAt: new Date().toISOString(),
        attempts: 1,
        cost: {
          amount: 0.12,
          model: 'test',
          at: new Date().toISOString(),
          created: new Date().toISOString(),
        },
        archivedAt: new Date().toISOString(),
        ...(kind === 'missing' ? {} : { verdict: { word: 'APPROVE', id: 42 } }),
      },
    };
  });
  const live = randomUUID();
  const running = t.folder('review-' + live, { 'draft.ts': 'busy' });
  writeFileSync(
    join(t.home, 'review-sessions.json'),
    JSON.stringify([
      ...rows.map((item) => item.row),
      {
        ...rows[2]!.row,
        id: live,
        status: 'active',
        archivedAt: undefined,
        cost: undefined,
      },
    ]),
  );
  t.world.now += HOUR;
  afterReviewSetup(t.world.now, () => t.pass());
  expect(existsSync(running)).toBe(true);
  for (const [i, { dir }] of rows.entries())
    expect(existsSync(dir), t.out.join(' ')).toBe(i === 1 || i === 2);
  expect(
    t.out.filter((line) =>
      line.includes('without a reliable completion record'),
    ),
  ).toEqual(['kept 1 review folders without a reliable completion record']);
  expect(existsSync(rows[0]!.tools)).toBe(false);
  expect(existsSync(rows[1]!.tools)).toBe(true);
  expect(existsSync(rows[2]!.tools)).toBe(true);
  expect(existsSync(rows[3]!.tools)).toBe(false);
  expect(existsSync(join(rows[0]!.dir, 'draft.patch'))).toBe(false);
  expect(existsSync(join(t.home, 'review-sessions.json'))).toBe(true);
});

test('review disk notice compares the total with available bytes', () => {
  const t = setup();
  t.folder('review-' + randomUUID(), { 'notes.md': 'x'.repeat(16384) });
  t.folder('review-' + randomUUID(), { 'notes.md': 'y'.repeat(16384) });
  expect(reviewPressure(t.root, 0)).toMatch(
    /2 review folders hold [1-9][0-9]* bytes/,
  );
  expect(reviewPressure(t.root, Number.MAX_SAFE_INTEGER)).toBe('');
  afterSweeps(t.home, 3, new Date(t.world.now), t.home, t.root);
  expect(
    afterSweeps(
      t.home,
      3,
      new Date(t.world.now + 2 * HOUR),
      t.home,
      t.root,
      0,
    ).join(' '),
  ).toContain('2 review folders');
});

test('a targeted proof needs a unique host and comment, posted verdict, archive even without cost', () => {
  const t = setup();
  const id = randomUUID();
  const now = new Date().toISOString();
  const row = {
    id,
    repo: PRODUCT_REPO,
    number: 12,
    reviewer: 'g5',
    proofPlan: false,
    head: 'a'.repeat(40),
    status: 'finished',
    requestedAt: now,
    attempts: 1,
    archivedAt: now,
    host: 'runner-1',
    verdict: { word: 'APPROVE', id: 44 },
    cost: { amount: 1, model: 'test', at: now, created: now },
  } as const;
  expect(finishedReview(row, 'runner-1')).toBe(true);
  expect(finishedReview(row)).toBe(false);
  expect(
    finishedReview(
      { ...row, agent: LIVE, ended: 'agent-lost' } as never,
      'runner-1',
    ),
  ).toBe(false);
  expect(
    finishedReview(
      { ...row, verdict: { word: 'APPROVE' } } as never,
      'runner-1',
    ),
  ).toBe(false);
  expect(finishedReview({ ...row, cost: undefined }, 'runner-1')).toBe(true);
  for (const bad of [
    { cost: undefined, verdict: undefined },
    { ended: 'agent-lost' },
    { archivedAt: undefined },
    { verdict: undefined },
    { verdict: { word: 'unrecognized', id: 44 } },
    ...[-1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1].map((id) => ({
      verdict: { ...row.verdict, id },
    })),
  ])
    expect(finishedReview({ ...row, ...bad } as never, 'runner-1')).toBe(false);
  for (const conflict of [
    { host: 'runner-2' },
    { verdict: { ...row.verdict, id: 45 } },
  ]) {
    writeFileSync(
      join(t.home, 'review-sessions.json'),
      JSON.stringify([row, { ...row, ...conflict }]),
    );
    const lookup = sweepReviews(
      new Set([t.home]),
      new Set([PRODUCT_REPO.toLowerCase()]),
      () => {},
    );
    expect(lookup('review-' + id, undefined, { host: 'runner-1' })).toBe(
      'unavailable',
    );
    writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify([row]));
    writeFileSync(
      join(t.home, 'review-sessions-archive.jsonl'),
      JSON.stringify({ ...row, ...conflict }) + '\n',
    );
    expect(
      sweepReviews(
        new Set([t.home]),
        new Set([PRODUCT_REPO.toLowerCase()]),
        () => {},
      )('review-' + id, undefined, { host: 'runner-1' }),
    ).toBe('unavailable');
  }
});

function confirmedRunner(
  fallback: Runner,
  confirmed: ReadonlySet<string>,
): Runner {
  const meter = { remaining: 4500, limit: 5000 };
  return (cmd, args, opts) => {
    if (cmd !== 'gh') return fallback(cmd, args, opts);
    if (args[1] === 'rate_limit')
      return {
        code: 0,
        stdout: JSON.stringify({ resources: { core: meter, graphql: meter } }),
        stderr: '',
      };
    const oids = [
      ...args.at(-1)!.matchAll(/object\(oid:"([a-f0-9]{40})"\)/g),
    ].map((m) => m[1]!);
    const data = Object.fromEntries(
      oids.map((oid, i) => [
        'r' + i,
        {
          id: 'repo1',
          nameWithOwner: PRODUCT_REPO,
          object: confirmed.has(oid) ? { oid } : null,
        },
      ]),
    );
    return { code: 0, stdout: JSON.stringify({ data }), stderr: '' };
  };
}

function initReviewRepo(dir: string, options?: { ignorePackages?: boolean }) {
  mkdirSync(dir, { recursive: true });
  const git = reviewGit(dir);
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'https://github.com/' + PRODUCT_REPO + '.git');
  writeFileSync(join(dir, 'README.md'), 'published\n');
  if (options?.ignorePackages)
    writeFileSync(join(dir, '.gitignore'), 'node_modules/\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  return { git, base };
}

test('hourly rotation removes confirmed folders before bounded download pruning and rotates prune cursor', () => {
  const { t, rows, add } = reviewBacklog();
  const kept = Array.from({ length: 6 }, add);
  const removable = Array.from({ length: 6 }, add);
  for (const folder of kept) {
    const code = join(folder, 'code');
    initReviewRepo(code, { ignorePackages: true });
    const packages = join(code, 'node_modules');
    mkdirSync(packages, { recursive: true });
    writeFileSync(join(packages, 'pkg.js'), 'disposable');
  }
  writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
  t.world.now += HOUR;
  let now = t.world.now;
  let removableAliveAtFirstPrune: number | undefined;
  using clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const originalInspect = reviewInspection.inspectReview;
  const prunedDirs = new Set<string>();
  using inspectSpy = vi
    .spyOn(reviewInspection, 'inspectReview')
    .mockImplementation((...args) => {
      if (
        args[2] === 'dependencies' &&
        removableAliveAtFirstPrune === undefined
      )
        removableAliveAtFirstPrune = removable.filter(existsSync).length;
      const result = originalInspect(...args);
      if (args[2] === 'dependencies' && !prunedDirs.has(args[1])) {
        prunedDirs.add(args[1]);
        // Simulate ~65 s spent per kept folder after the cheap probe returns
        // so the 4-minute prune share of a 24-minute pass caps pruning after
        // a subset without starving rotation.
        now += 65_000;
      }
      return result;
    });
  t.pass('on', { run: t.run });
  expect(clock).toHaveBeenCalled();
  expect(inspectSpy).toHaveBeenCalled();
  expect(
    removable.every((path) => !existsSync(path)),
    t.out.join(' '),
  ).toBe(true);
  expect(removableAliveAtFirstPrune).toBe(0);
  expect(t.out).toContain('hourly review rotation: 12 of 12 folders advanced');
  const remainingAfterPass1 = kept.filter((path) =>
    existsSync(join(path, 'code', 'node_modules')),
  );
  expect(remainingAfterPass1.length).toBeGreaterThan(0);
  expect(remainingAfterPass1.length).toBeLessThan(kept.length);
  const pruneCursor = join(t.home, 'scratch-review-prune-cursor');
  expect(existsSync(pruneCursor)).toBe(true);
  // The next hourly pass resumes pruning past the prune cursor and finishes.
  t.world.now += HOUR;
  now = t.world.now;
  prunedDirs.clear();
  t.pass('on', { run: t.run });
  expect(
    kept.filter((path) => existsSync(join(path, 'code', 'node_modules'))),
  ).toHaveLength(0);
});

test('kept checkouts that cannot be pruned skip full inspection and process checks', () => {
  const { t, rows, add } = reviewBacklog();
  const broken = add();
  mkdirSync(join(broken, 'code', 'node_modules'), { recursive: true });
  writeFileSync(join(broken, 'code', '.git'), 'invalid');
  writeFileSync(join(broken, 'code', 'node_modules', 'dep'), 'keep');

  const noIndex = add();
  initReviewRepo(join(noIndex, 'code'), { ignorePackages: true });
  unlinkSync(join(noIndex, 'code', '.git', 'index'));
  mkdirSync(join(noIndex, 'code', 'node_modules'), { recursive: true });
  writeFileSync(join(noIndex, 'code', 'node_modules', 'dep'), 'keep');

  const unignored = add();
  initReviewRepo(join(unignored, 'code'));
  mkdirSync(join(unignored, 'code', 'node_modules'), { recursive: true });
  writeFileSync(join(unignored, 'code', 'node_modules', 'dep'), 'keep');

  const tracked = add();
  const { git: trackedGit } = initReviewRepo(join(tracked, 'code'), {
    ignorePackages: true,
  });
  mkdirSync(join(tracked, 'code', 'node_modules'), { recursive: true });
  writeFileSync(join(tracked, 'code', 'node_modules', 'dep'), 'tracked');
  trackedGit('add', '-f', 'node_modules/dep');
  trackedGit('commit', '-qm', 'track dep');

  writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
  let psCalls = 0;
  let lsofCalls = 0;
  const run: Runner = (cmd, args, opts) => {
    if (cmd === 'ps') psCalls++;
    if (cmd === 'lsof') lsofCalls++;
    return t.run(cmd, args, opts);
  };
  t.world.now += HOUR;
  afterReviewSetup(t.world.now, () => t.pass('on', { run }));
  // Only the sweep snapshot and the hourly shortlist should inspect processes.
  expect(psCalls).toBe(2);
  expect(lsofCalls).toBe(2);
  for (const folder of [broken, noIndex, unignored, tracked])
    expect(existsSync(join(folder, 'code', 'node_modules', 'dep'))).toBe(true);
});

test('a kept folder consuming the entire prune slice still advances the prune cursor', () => {
  const { t, rows, add } = reviewBacklog();
  const first = add();
  const second = add();
  for (const folder of [first, second]) {
    const code = join(folder, 'code');
    initReviewRepo(code, { ignorePackages: true });
    mkdirSync(join(code, 'node_modules'), { recursive: true });
    writeFileSync(join(code, 'node_modules', 'dep'), 'disposable');
  }
  writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
  t.world.now += HOUR;
  let now = t.world.now;
  using clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  let psCalls = 0;
  const run: Runner = (cmd, args, opts) => {
    if (cmd === 'ps' && ++psCalls === 3) {
      // Exhaust the 4-minute prune share while inspecting the first kept folder.
      now += 5 * 60_000;
    }
    return t.run(cmd, args, opts);
  };
  t.pass('on', { run });
  expect(clock).toHaveBeenCalled();
  expect(
    readFileSync(join(t.home, 'scratch-review-prune-cursor'), 'utf8'),
  ).toBe(basename(first));
  expect(existsSync(join(first, 'code', 'node_modules'))).toBe(true);
  expect(existsSync(join(second, 'code', 'node_modules'))).toBe(true);
  // Next pass starts at the second folder rather than looping on the first.
  t.world.now += HOUR;
  now = t.world.now;
  psCalls = 0;
  t.pass('on', { run: t.run });
  expect(existsSync(join(second, 'code', 'node_modules'))).toBe(false);
  expect(existsSync(join(first, 'code', 'node_modules'))).toBe(false);
});

test('a slow rotation reserves its prune share so kept folders still lose downloads', () => {
  const { t, rows, add } = reviewBacklog();
  const kept = Array.from({ length: 12 }, add);
  for (const folder of kept) {
    const code = join(folder, 'code');
    initReviewRepo(code, { ignorePackages: true });
    mkdirSync(join(code, 'node_modules'), { recursive: true });
    writeFileSync(join(code, 'node_modules', 'dep.js'), 'disposable');
  }
  writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
  t.world.now += HOUR;
  let now = t.world.now;
  using clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const originalInspect = reviewInspection.inspectReview;
  using inspectSpy = vi
    .spyOn(reviewInspection, 'inspectReview')
    .mockImplementation((...args) => {
      const result = originalInspect(...args);
      // Simulate a slow shortlist where each kept folder takes 2.5 minutes so
      // 12 folders (30 minutes) would exceed the 24-minute pass budget if the
      // prune share were not reserved once prunable folders are collected.
      if (args[4] === true) now += 150_000;
      return result;
    });
  t.pass('on', { run: t.run });
  expect(clock).toHaveBeenCalled();
  expect(inspectSpy).toHaveBeenCalled();
  const pruned = kept.filter(
    (path) => !existsSync(join(path, 'code', 'node_modules')),
  );
  expect(pruned.length, t.out.join(' ')).toBeGreaterThan(0);
  expect(pruned.length, t.out.join(' ')).toBeLessThan(kept.length);
});

test.each(['hourly', 'immediate'])(
  'self-contained linked worktrees inside a finished review are removed on %s cleanup',
  (kind) => {
    const { t, rows, add } = reviewBacklog();
    const sibling = add();
    const nested = add();
    const nestedInLinked = add();
    const nestedInSecondClone = add();
    const emptied = add();
    const relativeWt = add();
    const confirmed = new Set<string>();

    // 1. Sibling detached + branch worktrees inside the same review folder.
    const { git: sibGit, base: sibBase } = initReviewRepo(
      join(sibling, 'source'),
    );
    writeFileSync(join(sibling, 'source', 'README.md'), 'head change\n');
    sibGit('commit', '-am', 'head');
    const sibHead = sibGit('rev-parse', 'HEAD');
    sibGit('worktree', 'add', '-q', '--detach', join(sibling, 'head'), sibBase);
    sibGit(
      'worktree',
      'add',
      '-q',
      '-b',
      'review-branch',
      join(sibling, 'branch-wt'),
      sibHead,
    );
    confirmed.add(sibBase);
    confirmed.add(sibHead);

    // 2. Linked worktree nested inside the main checkout.
    const { git: nestGit, base: nestBase } = initReviewRepo(
      join(nested, 'source'),
    );
    nestGit(
      'worktree',
      'add',
      '-q',
      '--detach',
      join(nested, 'source', 'wt-head'),
      nestBase,
    );
    confirmed.add(nestBase);

    // 3. Linked worktree nested inside another linked worktree.
    const { git: linkedNestGit, base: linkedNestBase } = initReviewRepo(
      join(nestedInLinked, 'source'),
    );
    linkedNestGit(
      'worktree',
      'add',
      '-q',
      '--detach',
      join(nestedInLinked, 'head'),
      linkedNestBase,
    );
    linkedNestGit(
      'worktree',
      'add',
      '-q',
      '--detach',
      join(nestedInLinked, 'head', 'inner'),
      linkedNestBase,
    );
    confirmed.add(linkedNestBase);

    // 4. Linked worktree nested inside a second independent clone.
    const { git: srcGit, base: srcBase } = initReviewRepo(
      join(nestedInSecondClone, 'source'),
    );
    const { base: otherBase } = initReviewRepo(
      join(nestedInSecondClone, 'other'),
    );
    srcGit(
      'worktree',
      'add',
      '-q',
      '--detach',
      join(nestedInSecondClone, 'other', 'wt-from-source'),
      srcBase,
    );
    confirmed.add(srcBase);
    confirmed.add(otherBase);

    // 5. Empty .git/worktrees directory left behind after pruning worktrees.
    const { base: empBase } = initReviewRepo(join(emptied, 'source'));
    mkdirSync(join(emptied, 'source', '.git', 'worktrees'), {
      recursive: true,
    });
    expect(existsSync(join(emptied, 'source', '.git', 'worktrees'))).toBe(true);
    confirmed.add(empBase);

    // 6. Relative gitdir paths on both sides.
    const { git: relGit, base: relBase } = initReviewRepo(
      join(relativeWt, 'source'),
    );
    relGit(
      'worktree',
      'add',
      '-q',
      '--detach',
      join(relativeWt, 'rel'),
      relBase,
    );
    writeFileSync(
      join(relativeWt, 'rel', '.git'),
      'gitdir: ../source/.git/worktrees/rel\n',
    );
    writeFileSync(
      join(relativeWt, 'source', '.git', 'worktrees', 'rel', 'gitdir'),
      '../../../../rel/.git\n',
    );
    confirmed.add(relBase);

    writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
    const run = confirmedRunner(t.run, confirmed);
    t.world.now += HOUR;
    afterReviewSetup(t.world.now, () => {
      if (kind === 'hourly') {
        t.pass('on', { run });
      } else {
        for (const row of rows) {
          retiredFolder(
            {
              home: t.home,
              root: t.root,
              active: [],
              cwd: t.base,
              check: {
                uid: process.getuid!(),
                home: join(t.base, 'user-home'),
              },
              authorize: () => true,
              run,
              out: (line) => t.out.push(line),
              repositories: new Set([PRODUCT_REPO.toLowerCase()]),
            },
            row as Parameters<typeof retiredFolder>[1],
          );
        }
      }
    });
    for (const folder of [
      sibling,
      nested,
      nestedInLinked,
      nestedInSecondClone,
      emptied,
      relativeWt,
    ])
      expect(existsSync(folder), t.out.join(' ')).toBe(false);
  },
);

test.each<[string, string]>([
  ['dirty tracked file', 'unsaved files, stash or uncertain state'],
  ['staged change', 'unsaved files, stash or uncertain state'],
  ['skip-worktree', 'unsaved files, stash or uncertain state'],
  ['unconfirmed head commit', 'unconfirmed commit'],
  ['unconfirmed reflog commit', 'unconfirmed commit'],
  ['external worktree', 'linked worktree or unfinished git operation'],
  ['external main repo', 'linked or unreadable checkout'],
  ['symlink gitfile', 'link or special file in review'],
  ['symlink escaping gitdir', 'linked worktree or unfinished git operation'],
  ['worktree MERGE_HEAD', 'linked worktree or unfinished git operation'],
  ['worktree REBASE_HEAD', 'linked worktree or unfinished git operation'],
  ['worktree rebase-merge', 'linked worktree or unfinished git operation'],
  ['worktree index.lock', 'linked worktree or unfinished git operation'],
  ['worktree HEAD.lock', 'linked worktree or unfinished git operation'],
  ['worktree locked', 'linked worktree or unfinished git operation'],
  ['worktree config.worktree', 'linked worktree or unfinished git operation'],
  ['main REBASE_HEAD', 'linked worktree or unfinished git operation'],
  ['alternates', 'linked worktree or unfinished git operation'],
  ['dangling alternates symlink', 'link or special file in review'],
  ['grafts', 'linked worktree or unfinished git operation'],
  ['deleted worktree target', 'linked worktree or unfinished git operation'],
  ['bad commondir', 'linked worktree or unfinished git operation'],
  ['mismatched gitdir', 'linked worktree or unfinished git operation'],
])('linked worktree safety refuses %s', (kind, expectedReason) => {
  const { t, rows, add } = reviewBacklog();
  const folder = add();
  const source = join(folder, 'source');
  const head = join(folder, 'head');
  const { git, base } = initReviewRepo(source);
  git('worktree', 'add', '-q', '--detach', head, base);
  const wtGit = reviewGit(head);
  const wtAdmin = join(source, '.git', 'worktrees', 'head');
  const confirmed = new Set<string>([base]);

  if (kind === 'dirty tracked file')
    writeFileSync(join(head, 'README.md'), 'unsaved edit\n');
  else if (kind === 'staged change') {
    writeFileSync(join(head, 'staged.txt'), 'staged\n');
    wtGit('add', 'staged.txt');
  } else if (kind === 'skip-worktree')
    wtGit('update-index', '--skip-worktree', 'README.md');
  else if (kind === 'unconfirmed head commit')
    wtGit('commit', '--allow-empty', '-qm', 'private worktree commit');
  else if (kind === 'unconfirmed reflog commit') {
    wtGit('commit', '--allow-empty', '-qm', 'reset worktree commit');
    wtGit('reset', '-q', '--hard', 'HEAD~1');
    expect(wtGit('rev-parse', 'HEAD')).toBe(base);
  } else if (kind === 'external worktree') {
    const outside = join(t.base, 'outside-wt');
    git('worktree', 'add', '-q', '--detach', outside, base);
  } else if (kind === 'external main repo') {
    const outsideRepo = join(t.base, 'outside-main');
    const { git: extGit, base: extBase } = initReviewRepo(outsideRepo);
    confirmed.add(extBase);
    extGit(
      'worktree',
      'add',
      '-q',
      '--detach',
      join(folder, 'ext-wt'),
      extBase,
    );
  } else if (kind === 'symlink gitfile') {
    const realGitFile = join(folder, 'saved-gitfile');
    renameSync(join(head, '.git'), realGitFile);
    symlinkSync(realGitFile, join(head, '.git'));
  } else if (kind === 'symlink escaping gitdir') {
    const outside = join(t.base, 'escaped-wt');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(folder, 'escape-link'));
    writeFileSync(join(outside, '.git'), 'gitdir: ' + wtAdmin + '\n');
    writeFileSync(
      join(wtAdmin, 'gitdir'),
      join(folder, 'escape-link', '.git') + '\n',
    );
  } else if (kind === 'worktree MERGE_HEAD')
    writeFileSync(join(wtAdmin, 'MERGE_HEAD'), base + '\n');
  else if (kind === 'worktree REBASE_HEAD')
    writeFileSync(join(wtAdmin, 'REBASE_HEAD'), base + '\n');
  else if (kind === 'worktree rebase-merge')
    mkdirSync(join(wtAdmin, 'rebase-merge'));
  else if (kind === 'worktree index.lock')
    writeFileSync(join(wtAdmin, 'index.lock'), '');
  else if (kind === 'worktree HEAD.lock')
    writeFileSync(join(wtAdmin, 'HEAD.lock'), '');
  else if (kind === 'worktree locked')
    writeFileSync(join(wtAdmin, 'locked'), 'held\n');
  else if (kind === 'worktree config.worktree')
    writeFileSync(join(wtAdmin, 'config.worktree'), '[core]\n');
  else if (kind === 'main REBASE_HEAD')
    writeFileSync(join(source, '.git', 'REBASE_HEAD'), base + '\n');
  else if (kind === 'alternates') {
    mkdirSync(join(source, '.git', 'objects', 'info'), { recursive: true });
    writeFileSync(
      join(source, '.git', 'objects', 'info', 'alternates'),
      join(t.base, 'objects') + '\n',
    );
  } else if (kind === 'dangling alternates symlink') {
    mkdirSync(join(source, '.git', 'objects', 'info'), { recursive: true });
    symlinkSync(
      join(t.base, 'nonexistent-objects'),
      join(source, '.git', 'objects', 'info', 'alternates'),
    );
    expect(
      metadataProblem(join(source, '.git'), { allowWorktrees: true }),
    ).toBe('linked worktree or unfinished git operation');
  } else if (kind === 'grafts') {
    mkdirSync(join(source, '.git', 'info'), { recursive: true });
    writeFileSync(join(source, '.git', 'info', 'grafts'), base + '\n');
  } else if (kind === 'deleted worktree target')
    rmSync(head, { recursive: true });
  else if (kind === 'bad commondir')
    writeFileSync(join(wtAdmin, 'commondir'), '../../..\n');
  else if (kind === 'mismatched gitdir') {
    mkdirSync(join(folder, 'other-wt'));
    writeFileSync(
      join(folder, 'other-wt', '.git'),
      'gitdir: ' + wtAdmin + '\n',
    );
    writeFileSync(join(head, '.git'), 'gitdir: ' + join(source, '.git') + '\n');
  }

  writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
  const run = confirmedRunner(t.run, confirmed);
  t.world.now += HOUR;
  afterReviewSetup(t.world.now, () => t.pass('on', { run }));
  expect(existsSync(folder), kind + ': ' + t.out.join(' ')).toBe(true);
  expect(t.out.join(' '), kind).toContain(expectedReason);
});

test('non-review daily sweep still refuses a self-contained linked worktree', () => {
  const t = setup();
  const folder = t.folder('shop-linked-wt', {});
  const { git, base } = initReviewRepo(join(folder, 'source'));
  git('worktree', 'add', '-q', '--detach', join(folder, 'head'), base);
  const run = confirmedRunner(t.run, new Set([base]));
  expect(t.pass('dry', { run })).toBe('dry');
  expect(t.out.join(' ')).toContain(
    'linked worktree or unfinished git operation',
  );
  expect(existsSync(folder)).toBe(true);
});

test('unconfirmed self-contained linked worktree prunes ignored dependencies but external worktree does not', () => {
  const { t, rows, add } = reviewBacklog();
  const selfContained = add();
  const external = add();

  const { git: scGit, base: scBase } = initReviewRepo(
    join(selfContained, 'source'),
    { ignorePackages: true },
  );
  scGit(
    'worktree',
    'add',
    '-q',
    '--detach',
    join(selfContained, 'head'),
    scBase,
  );
  mkdirSync(join(selfContained, 'head', 'node_modules'), { recursive: true });
  writeFileSync(
    join(selfContained, 'head', 'node_modules', 'dep.js'),
    'disposable',
  );

  const { git: extGit, base: extBase } = initReviewRepo(
    join(external, 'source'),
    { ignorePackages: true },
  );
  extGit(
    'worktree',
    'add',
    '-q',
    '--detach',
    join(t.base, 'outside-dep-wt'),
    extBase,
  );
  mkdirSync(join(external, 'source', 'node_modules'), { recursive: true });
  writeFileSync(
    join(external, 'source', 'node_modules', 'dep.js'),
    'protected',
  );

  writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
  t.world.now += HOUR;
  afterReviewSetup(t.world.now, () => t.pass('on'));
  expect(existsSync(selfContained)).toBe(true);
  expect(existsSync(join(selfContained, 'head', 'node_modules'))).toBe(false);
  expect(existsSync(external)).toBe(true);
  expect(
    readFileSync(join(external, 'source', 'node_modules', 'dep.js'), 'utf8'),
  ).toBe('protected');
});

test('one pass confirms and removes a full clone with thousands of tracking tips', () => {
  const { t, rows, add } = reviewBacklog();
  const folder = add();
  const { git } = initReviewRepo(join(folder, 'code'));
  const count = 2100;
  const input = Array.from(
    { length: count },
    (_, i) =>
      `commit refs/remotes/origin/b${i}\ncommitter Test <test@example.org> 1234567890 +0000\ndata ${String(i).length}\n${i}\n\n`,
  ).join('');
  execFileSync('git', ['-C', join(folder, 'code'), 'fast-import', '--quiet'], {
    input,
  });
  git('pack-refs', '--all');
  const published = new Set(git('rev-list', '--no-walk', '--all').split('\n'));
  expect(published.size).toBe(count + 1);
  writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
  const sizes: number[] = [];
  const confirm = confirmedRunner(t.run, published);
  const run: Runner = (cmd, args, opts) => {
    if (cmd === 'gh' && args[1] === 'graphql')
      sizes.push(args.at(-1)!.split('object(oid:').length - 1);
    return confirm(cmd, args, opts);
  };
  t.world.now += HOUR;
  afterReviewSetup(t.world.now, () => t.pass('on', { run }));
  expect(Math.max(...sizes)).toBe(96);
  expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(count + 1);
  expect(existsSync(folder), t.out.join(' ')).toBe(false);
});

test('an unusable GitHub reply ends the confirmation requests of a batch', () => {
  let requests = 0;
  const run: Runner = (_cmd, args) => {
    const meter = { remaining: 4500, limit: 5000 };
    if (args[1] === 'rate_limit')
      return {
        code: 0,
        stdout: JSON.stringify({ resources: { core: meter, graphql: meter } }),
        stderr: '',
      };
    requests++;
    return { code: 1, stdout: '', stderr: 'unavailable' };
  };
  const commits = Array.from({ length: 300 }, (_, i) =>
    (i + 1).toString(16).padStart(40, '0'),
  );
  const proof = new CommitProof(run);
  proof.resolveReviews([
    {
      clones: [
        {
          identity: 'one',
          repository: PRODUCT_REPO,
          head: commits[0]!,
          commits,
        },
      ],
    },
  ]);
  expect(requests).toBe(1);
  expect(proof.check(PRODUCT_REPO, commits[0]!)).toBe(false);
});

test('the archived session history is read a constant number of times per pass', () => {
  const reads = [1, 6].map((count) => {
    const { t, rows, add } = reviewBacklog();
    const folders = Array.from({ length: count }, add);
    writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
    let archived = 0;
    let current = 0;
    const run: Runner = (cmd, args, opts) => {
      if (args[0] === 'ls' && args.includes('--all')) archived++;
      else if (args[0] === 'ls') current++;
      return t.run(cmd, args, opts);
    };
    t.world.now += HOUR;
    afterReviewSetup(t.world.now, () => t.pass('on', { run }));
    expect(folders.some(existsSync), t.out.join(' ')).toBe(false);
    // Every removal still reads the current sessions again.
    expect(current).toBeGreaterThanOrEqual(count);
    return archived;
  });
  expect(reads[1]).toBe(reads[0]);
});

test('the daily deletion loop reads the archived session history a constant number of times for superseded reviews', () => {
  const reads = [1, 6].map((count) => {
    const t = setup();
    t.twice();
    const rows: Record<string, unknown>[] = [];
    const folders = Array.from({ length: count }, (_, i) => {
      const id = '22345678-1234-4234-8234-' + String(i).padStart(12, '0');
      rows.push({
        id,
        repo: PRODUCT_REPO,
        number: 10 + i,
        reviewer: 'g5',
        proofPlan: false,
        head: 'a'.repeat(40),
        status: 'stale',
        requestedAt: new Date(t.world.now - 48 * HOUR).toISOString(),
        attempts: 1,
        archivedAt: new Date(t.world.now - 48 * HOUR).toISOString(),
      });
      rows.push({
        id: '32345678-1234-4234-8234-' + String(i).padStart(12, '0'),
        repo: PRODUCT_REPO,
        number: 10 + i,
        reviewer: 'g5',
        proofPlan: false,
        head: 'b'.repeat(40),
        status: 'finished',
        requestedAt: new Date(t.world.now - 47 * HOUR).toISOString(),
        attempts: 1,
        archivedAt: new Date(t.world.now - 47 * HOUR).toISOString(),
        verdict: { word: 'APPROVE', id: 100 + i },
      });
      return t.folder('review-' + id);
    });
    writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
    t.world.now += 24 * HOUR;
    expect(t.pass('on')).toBe('swept');
    let archived = 0;
    let current = 0;
    const run: Runner = (cmd, args, opts) => {
      if (cmd === 'paseo' && args[0] === 'ls' && args.includes('--all'))
        archived++;
      else if (cmd === 'paseo' && args[0] === 'ls') current++;
      return t.run(cmd, args, opts);
    };
    t.world.now += 24 * HOUR;
    expect(t.pass('on', { run })).toBe('swept');
    expect(folders.some(existsSync), t.out.join(' ')).toBe(false);
    expect(current).toBeGreaterThanOrEqual(count);
    return archived;
  });
  expect(reads[1]).toBe(reads[0]);
});

test('runner retirement and remote workspace sweep pass a deadline to commit confirmation', () => {
  const { t, rows } = reviewBacklog();
  const id = '42345678-1234-4234-8234-000000000000';
  const row = {
    id,
    repo: PRODUCT_REPO,
    number: 5,
    reviewer: 'g5',
    proofPlan: false,
    head: 'a'.repeat(40),
    status: 'finished',
    host: 'runner-a',
    requestedAt: new Date().toISOString(),
    attempts: 1,
    archivedAt: new Date().toISOString(),
    verdict: { word: 'APPROVE', id: 42 },
  };
  rows.push(row);
  const commits = Array.from({ length: 300 }, (_, i) =>
    (i + 1).toString(16).padStart(40, '0'),
  );
  let clock = 1_000_000;
  let requests = 0;
  using nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
  const run: Runner = (_cmd, args) => {
    const meter = { remaining: 4500, limit: 5000 };
    if (args[1] === 'rate_limit')
      return {
        code: 0,
        stdout: JSON.stringify({ resources: { core: meter, graphql: meter } }),
        stderr: '',
      };
    requests++;
    clock += 1200;
    const batch = [
      ...args.at(-1)!.matchAll(/object\(oid:"([a-f0-9]{40})"\)/g),
    ].map((m) => m[1]!);
    const data = Object.fromEntries(
      batch.map((oid, i) => ['r' + i, { object: { oid } }]),
    );
    return { code: 0, stdout: JSON.stringify({ data }), stderr: '' };
  };
  let removed = 0;
  retiredFolder(
    {
      home: t.home,
      root: t.root,
      active: [],
      cwd: t.base,
      check: { uid: process.getuid!(), home: join(t.base, 'user-home') },
      authorize: () => true,
      run,
      out: (line) => t.out.push(line),
      repositories: new Set([PRODUCT_REPO.toLowerCase()]),
      reviewHost: () => ({
        scratch: '/remote/scratch',
        scratchEntries: () => ({
          scratch: [
            {
              path: '/remote/scratch/review-' + id,
              newest: 0,
              clones: [
                {
                  identity: 'one',
                  repository: PRODUCT_REPO,
                  head: commits[0]!,
                  commits,
                },
              ],
            },
          ],
          worktrees: [],
        }),
        remove: () => {
          removed++;
        },
      }),
    },
    row as Parameters<typeof retiredFolder>[1],
    clock + 1000,
  );
  expect(requests).toBe(1);
  expect(removed).toBe(0);
  expect(nowSpy).toHaveBeenCalled();

  const proof = new CommitProof(run);
  using resolveSpy = vi.spyOn(proof, 'resolveReviews');
  const sessions = createSessionStore({ home: t.home });
  const workspaces = createWorkspaceStore({ home: t.home, run: t.run });
  remoteCandidates(
    t.home,
    sessions,
    workspaces,
    new Date(clock),
    () => {},
    undefined,
    () => '',
    undefined,
    undefined,
    proof,
  );
  expect(resolveSpy).toHaveBeenCalledTimes(1);
  const passedDeadline = resolveSpy.mock.calls[0]?.[1];
  expect(Number.isFinite(passedDeadline)).toBe(true);
  expect(passedDeadline).toBeGreaterThan(clock);
});

test.each(['id', 'workdir'] as const)(
  'recheck keeps a review folder protected by an archived non-closed session (%s)',
  (kind) => {
    const { t, rows, add } = reviewBacklog();
    const folder = add();
    writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));
    const archivedOnly =
      kind === 'id'
        ? { id: '1234aaaa-0000-0000-0000-000000000000', status: 'idle' }
        : {
            id: '9999aaaa-0000-0000-0000-000000000000',
            status: 'idle',
            cwd: folder,
          };
    const run: Runner = (cmd, args, opts) => {
      if (cmd === 'paseo' && args[0] === 'ls' && args.includes('--all'))
        return {
          code: 0,
          stdout: JSON.stringify([...t.world.agents, archivedOnly]),
          stderr: '',
        };
      return t.run(cmd, args, opts);
    };
    const deps: SweepDeps = {
      paths: factoryPaths({ FACTORY_HOME: t.home }),
      run,
      now: () => new Date(t.world.now),
      mode: 'on',
      checkoutLimit: 32,
      root: t.root,
      home: join(t.base, 'user-home'),
      repo: join(t.base, 'repo'),
      program: t.program,
      roster: () => ({ g6: GATE }) as never,
      agentsDir: join(t.base, 'agents'),
      cwd: t.base,
      uid: process.getuid!(),
      lstat: (path) => lstatSync(path),
      out: (line) => t.out.push(line),
    };
    const first = gather(deps);
    expect(typeof first).toBe('object');
    if (typeof first === 'string') return;
    const recheck = gather(deps, first);
    expect(typeof recheck).toBe('object');
    if (typeof recheck === 'string') return;
    if (kind === 'id') expect(recheck.ids).toContain('1234');
    else expect(recheck.workdirs).toContain(realpathSync(folder));

    t.world.now += HOUR;
    afterReviewSetup(t.world.now, () => t.pass('on', { run }));
    expect(existsSync(folder), t.out.join(' ')).toBe(true);
  },
);

describe('finished review folder 7-day retention limit', () => {
  const DAY = 24 * HOUR;

  function finishedFolder(
    t: ReturnType<typeof setup>,
    rows: unknown[],
    archivedAt: number,
    overrides: Record<string, unknown> = {},
  ) {
    const id =
      '93500000-1234-4234-8234-' + String(rows.length).padStart(12, '0');
    rows.push({
      id,
      repo: PRODUCT_REPO,
      number: 5,
      reviewer: 'g5',
      proofPlan: false,
      head: 'a'.repeat(40),
      status: 'finished',
      requestedAt: new Date(archivedAt - HOUR).toISOString(),
      attempts: 1,
      cost: {
        amount: 0.12,
        model: 'test',
        at: new Date(archivedAt).toISOString(),
        created: new Date(archivedAt).toISOString(),
      },
      archivedAt: new Date(archivedAt).toISOString(),
      verdict: { word: 'APPROVE', id: 42 + rows.length },
      ...overrides,
    });
    return { id, path: t.folder('review-' + id, { 'notes.md': 'done' }) };
  }

  function makeLocalCommit(dir: string) {
    initReviewRepo(dir);
    const git = reviewGit(dir);
    git('commit', '--allow-empty', '-qm', 'reviewer local experiment');
  }

  function makeChangedFile(dir: string) {
    initReviewRepo(dir);
    writeFileSync(join(dir, 'file.txt'), 'local edit');
  }

  function makeUnknownOrigin(dir: string) {
    initReviewRepo(dir);
    reviewGit(dir)(
      'remote',
      'set-url',
      'origin',
      'https://github.com/other/repo.git',
    );
  }

  test('folders with unconfirmed content are kept at 6 days and removed after 7 before slower content checks', () => {
    const t = setup();
    t.twice();
    const rows: unknown[] = [];
    const createdAt = Date.now();

    const localCommit = finishedFolder(t, rows, createdAt);
    makeLocalCommit(join(localCommit.path, 'code'));

    const changedFile = finishedFolder(t, rows, createdAt);
    makeChangedFile(join(changedFile.path, 'code'));

    const unknownOrigin = finishedFolder(t, rows, createdAt);
    makeUnknownOrigin(join(unknownOrigin.path, 'code'));

    const stashed = finishedFolder(t, rows, createdAt);
    initReviewRepo(join(stashed.path, 'code'));
    writeFileSync(join(stashed.path, 'code', 'file.txt'), 'stashed');
    reviewGit(join(stashed.path, 'code'))('stash', 'push', '-q', '-m', 'wip');

    const bare = finishedFolder(t, rows, createdAt);
    execFileSync('git', ['init', '--bare', '-q', join(bare.path, 'bare.git')]);

    const locked = finishedFolder(t, rows, createdAt);
    initReviewRepo(join(locked.path, 'code'));
    writeFileSync(join(locked.path, 'code', '.git', 'index.lock'), '');

    const unreadable = finishedFolder(t, rows, createdAt);
    mkdirSync(join(unreadable.path, 'broken'));
    writeFileSync(join(unreadable.path, 'broken', '.git'), 'corrupt');

    const selfWorktree = finishedFolder(t, rows, createdAt);
    const mainClone = join(selfWorktree.path, 'code');
    initReviewRepo(mainClone);
    execFileSync('git', [
      '-C',
      mainClone,
      'worktree',
      'add',
      '-q',
      '-b',
      'scratch-wt',
      join(selfWorktree.path, 'wt'),
    ]);
    writeFileSync(join(selfWorktree.path, 'wt', 'file.txt'), 'dirty wt');

    // A linked worktree whose parent clone inside the same review was deleted.
    const orphanedInternalWt = finishedFolder(t, rows, createdAt);
    const deletedClone = join(orphanedInternalWt.path, 'code');
    initReviewRepo(deletedClone);
    execFileSync('git', [
      '-C',
      deletedClone,
      'worktree',
      'add',
      '-q',
      '-b',
      'orphan-wt',
      join(orphanedInternalWt.path, 'wt'),
    ]);
    rmSync(deletedClone, { recursive: true, force: true });

    // A clone whose external worktree was already deleted without git worktree prune.
    const staleOutboundWt = finishedFolder(t, rows, createdAt);
    const staleClone = join(staleOutboundWt.path, 'code');
    initReviewRepo(staleClone);
    const deletedOutside = join(t.base, 'deleted-outside-wt');
    execFileSync('git', [
      '-C',
      staleClone,
      'worktree',
      'add',
      '-q',
      '-b',
      'stale-out-wt',
      deletedOutside,
    ]);
    rmSync(deletedOutside, { recursive: true, force: true });

    const recentlyTouched = finishedFolder(t, rows, createdAt);
    makeChangedFile(join(recentlyTouched.path, 'code'));

    const allExpired = [
      localCommit,
      changedFile,
      unknownOrigin,
      stashed,
      bare,
      locked,
      unreadable,
      selfWorktree,
      orphanedInternalWt,
      staleOutboundWt,
    ];
    writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));

    let ghCalls = 0;
    const run: Runner = (cmd, args, opts) => {
      if (cmd === 'gh') {
        ghCalls++;
        return { code: 1, stdout: '', stderr: 'offline' };
      }
      return t.run(cmd, args, opts);
    };

    // At 6 days, every unconfirmed folder is still kept.
    t.world.now = createdAt + 6 * DAY;
    afterReviewSetup(t.world.now, () => t.pass('on', { run }));
    for (const item of [...allExpired, recentlyTouched])
      expect(existsSync(item.path), item.id + ': ' + t.out.join('\n')).toBe(
        true,
      );

    // At 7 days + 1 hour, simulate a touch at day 6 on recentlyTouched via lstat.
    const touchedTime = createdAt + 6 * DAY;
    const lstatWithTouch = (path: string) => {
      const stat = lstatSync(path);
      if (path === join(recentlyTouched.path, 'code', 'file.txt'))
        stat.mtimeMs = touchedTime;
      return stat;
    };
    ghCalls = 0;
    using inspectSpy = vi.spyOn(reviewInspection, 'inspectReview');
    t.world.now = createdAt + 7 * DAY + HOUR;
    afterReviewSetup(t.world.now, () =>
      t.pass('on', { run, lstat: lstatWithTouch }),
    );
    // All 8 expired folders were removed before slower content checks without
    // invoking checkout inspection on any of them.
    for (const item of allExpired) {
      expect(existsSync(item.path), item.id + ': ' + t.out.join('\n')).toBe(
        false,
      );
      expect(t.out).toContain(
        `removed finished review-${item.id}: past the 7-day limit`,
      );
      expect(
        inspectSpy.mock.calls.some((args) => args[1].startsWith(item.path)),
      ).toBe(false);
    }
    // The folder touched at day 6 is still within 7 days of its last change.
    expect(existsSync(recentlyTouched.path)).toBe(true);

    // Once 7+ days pass after the day-6 touch, recentlyTouched is removed on
    // the fast path with zero checkout inspections and zero GitHub calls.
    ghCalls = 0;
    inspectSpy.mockClear();
    t.world.now = touchedTime + 7 * DAY + HOUR;
    afterReviewSetup(t.world.now, () =>
      t.pass('on', { run, lstat: lstatWithTouch }),
    );
    expect(ghCalls).toBe(0);
    expect(inspectSpy).not.toHaveBeenCalled();
    expect(existsSync(recentlyTouched.path)).toBe(false);
    expect(t.out).toContain(
      `removed finished review-${recentlyTouched.id}: past the 7-day limit`,
    );
  });

  test('each remaining guard still keeps a finished review folder older than 7 days', () => {
    const t = setup();
    t.twice();
    const rows: unknown[] = [];
    const createdAt = Date.now();

    const makeDirty = (overrides: Record<string, unknown> = {}) => {
      const item = finishedFolder(t, rows, createdAt, overrides);
      makeLocalCommit(join(item.path, 'code'));
      return item;
    };

    const wrongOwner = makeDirty();
    const nestedOwner = makeDirty();
    const mounted = makeDirty();
    const reserved = makeDirty();
    writeFileSync(join(reserved.path, SESSION_MARKER), 'session-marker');

    const namedHandover = makeDirty();
    writeFileSync(
      join(t.program, 'handover', 'platform-b.md'),
      `Investigating review-${namedHandover.id}\n`,
    );

    const liveWorkdir = makeDirty();
    t.world.agents.push({
      id: '7777aaaa-1111-2222-3333-444444444444',
      status: 'idle',
      cwd: liveWorkdir.path,
    } as never);

    const liveIdMatch = finishedFolder(t, rows, createdAt, {
      id: 'aaaa1234-1234-4234-8234-000000000099',
    });
    makeLocalCommit(join(liveIdMatch.path, 'code'));

    const openFile = makeDirty();
    t.world.open.push(join(openFile.path, 'code', 'file.txt'));

    const runningCmd = makeDirty();
    t.world.commands = `node script.js review-${runningCmd.id}\n`;

    const workspaceHeld = makeDirty();

    const repoWorktree = makeDirty();
    t.world.worktrees.push(join(repoWorktree.path, 'wt'));

    const externalRepo = join(t.base, 'external-repo');
    initReviewRepo(externalRepo);
    const externalWorktree = makeDirty();
    execFileSync('git', [
      '-C',
      externalRepo,
      'worktree',
      'add',
      '-q',
      '-b',
      'ext-wt',
      join(externalWorktree.path, 'ext-wt'),
    ]);

    const outboundWorktree = makeDirty();
    const outsideTarget = join(t.base, 'outside-wt');
    execFileSync('git', [
      '-C',
      join(outboundWorktree.path, 'code'),
      'worktree',
      'add',
      '-q',
      '-b',
      'out-wt',
      outsideTarget,
    ]);

    const bareOutboundWorktree = finishedFolder(t, rows, createdAt);
    const bareSource = join(t.base, 'bare-seed');
    initReviewRepo(bareSource);
    const bareRepo = join(bareOutboundWorktree.path, 'bare.git');
    execFileSync('git', ['clone', '--bare', '-q', bareSource, bareRepo]);
    const bareOutsideTarget = join(t.base, 'bare-outside-wt');
    execFileSync('git', [
      '--git-dir',
      bareRepo,
      'worktree',
      'add',
      '-q',
      '-b',
      'bare-out-wt',
      bareOutsideTarget,
    ]);

    // A locked outside worktree whose directory is currently missing (e.g. detached volume).
    const lockedMissingOutbound = makeDirty();
    const lockedOutsideTarget = join(t.base, 'locked-missing-wt');
    execFileSync('git', [
      '-C',
      join(lockedMissingOutbound.path, 'code'),
      'worktree',
      'add',
      '-q',
      '-b',
      'locked-out-wt',
      lockedOutsideTarget,
    ]);
    execFileSync('git', [
      '-C',
      join(lockedMissingOutbound.path, 'code'),
      'worktree',
      'lock',
      lockedOutsideTarget,
    ]);
    rmSync(lockedOutsideTarget, { recursive: true, force: true });

    // Folders without a valid finished verdict record stay untouched.
    const noRecordId = '93500000-1234-4234-8234-999999999901';
    const noRecordPath = t.folder('review-' + noRecordId, { 'notes.md': 'x' });
    makeLocalCommit(join(noRecordPath, 'code'));

    const noVerdict = makeDirty({ verdict: undefined });
    const notFinished = makeDirty({ status: 'failed' });
    const agentLost = makeDirty({ ended: 'agent-lost' });

    // Conflicting duplicate record in a sibling home.
    const conflicting = makeDirty();
    const siblingHome = join(t.base, 'sibling-home');
    mkdirSync(siblingHome, { mode: 0o700 });
    writeFileSync(
      join(siblingHome, 'review-sessions.json'),
      JSON.stringify([
        {
          id: conflicting.id,
          repo: PRODUCT_REPO,
          number: 5,
          reviewer: 'g5',
          proofPlan: false,
          head: 'b'.repeat(40),
          status: 'finished',
          requestedAt: new Date(createdAt - HOUR).toISOString(),
          attempts: 1,
          archivedAt: new Date(createdAt).toISOString(),
          verdict: { word: 'APPROVE', id: 99 },
        },
      ]),
    );

    // A symlink direct child pointing at a real directory outside root.
    const symlinkTarget = join(t.base, 'symlink-target');
    mkdirSync(symlinkTarget);
    writeFileSync(join(symlinkTarget, 'keep.txt'), 'precious');
    const symlinkId = '93500000-1234-4234-8234-999999999902';
    rows.push({
      id: symlinkId,
      repo: PRODUCT_REPO,
      number: 5,
      reviewer: 'g5',
      proofPlan: false,
      head: 'a'.repeat(40),
      status: 'finished',
      requestedAt: new Date(createdAt - HOUR).toISOString(),
      attempts: 1,
      archivedAt: new Date(createdAt).toISOString(),
      verdict: { word: 'APPROVE', id: 999 },
    });
    const symlinkPath = join(t.root, 'review-' + symlinkId);
    symlinkSync(symlinkTarget, symlinkPath);

    writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));

    const run: Runner = (cmd, args, opts) => {
      if (cmd === 'paseo' && args[0] === 'workspace' && args[1] === 'ls')
        return {
          code: 0,
          stdout: JSON.stringify([
            { workspaceId: 'ws-1', cwd: workspaceHeld.path },
          ]),
          stderr: '',
        };
      return t.run(cmd, args, opts);
    };
    const lstat: SweepDeps['lstat'] = (path) => {
      const stat = lstatSync(path);
      if (path === wrongOwner.path) stat.uid = process.getuid!() + 1;
      if (path === join(nestedOwner.path, 'notes.md'))
        stat.uid = process.getuid!() + 1;
      if (path === join(mounted.path, 'code')) stat.dev = stat.dev + 1;
      return stat;
    };

    t.world.now = createdAt + 10 * DAY;
    afterReviewSetup(t.world.now, () =>
      t.pass('on', {
        run,
        lstat,
        projects: [{ home: siblingHome, repo: PRODUCT_REPO }],
      }),
    );

    for (const [label, path] of [
      ['wrongOwner', wrongOwner.path],
      ['nestedOwner', nestedOwner.path],
      ['mounted', mounted.path],
      ['reserved', reserved.path],
      ['namedHandover', namedHandover.path],
      ['liveWorkdir', liveWorkdir.path],
      ['liveIdMatch', liveIdMatch.path],
      ['openFile', openFile.path],
      ['runningCmd', runningCmd.path],
      ['workspaceHeld', workspaceHeld.path],
      ['repoWorktree', repoWorktree.path],
      ['externalWorktree', externalWorktree.path],
      ['outboundWorktree', outboundWorktree.path],
      ['bareOutboundWorktree', bareOutboundWorktree.path],
      ['lockedMissingOutbound', lockedMissingOutbound.path],
      ['noRecord', noRecordPath],
      ['noVerdict', noVerdict.path],
      ['notFinished', notFinished.path],
      ['agentLost', agentLost.path],
      ['conflicting', conflicting.path],
    ] as const) {
      expect(existsSync(path), `${label}: ${t.out.join('\n')}`).toBe(true);
    }
    expect(lstatSync(symlinkPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(symlinkTarget, 'keep.txt'), 'utf8')).toBe(
      'precious',
    );
    expect(t.out).toContain(
      `kept review-${workspaceHeld.id}: workspace in use`,
    );
    expect(t.out).toContain(
      `kept review-${bareOutboundWorktree.id}: worktree registered outside folder`,
    );
    expect(t.out).toContain(
      `kept review-${lockedMissingOutbound.id}: worktree registered outside folder`,
    );
  });

  test('a relative outside worktree registration stays guarded when an ancestor above scratch root is a symlink', () => {
    const t = setup();
    const realParent = join(t.base, 'real', 'holder');
    const realRoot = join(realParent, 'tmp');
    mkdirSync(realRoot, { recursive: true, mode: 0o700 });
    writeFileSync(join(realRoot, MARKER), MARKER_TEXT);
    const parentLink = join(t.base, 'link-holder');
    symlinkSync(realParent, parentLink);
    const linkedRoot = join(parentLink, 'tmp');

    expect(t.pass('on', { root: linkedRoot })).toBe('dry');
    t.world.now += 24 * HOUR;
    expect(t.pass('on', { root: linkedRoot })).toBe('swept');

    const rows: unknown[] = [];
    const createdAt = Date.now();
    const id = '93500000-1234-4234-8234-000000000999';
    rows.push({
      id,
      repo: PRODUCT_REPO,
      number: 5,
      reviewer: 'g5',
      proofPlan: false,
      head: 'a'.repeat(40),
      status: 'finished',
      requestedAt: new Date(createdAt - HOUR).toISOString(),
      attempts: 1,
      cost: {
        amount: 0.12,
        model: 'test',
        at: new Date(createdAt).toISOString(),
        created: new Date(createdAt).toISOString(),
      },
      archivedAt: new Date(createdAt).toISOString(),
      verdict: { word: 'APPROVE', id: 999 },
    });
    const folder = join(realRoot, 'review-' + id);
    mkdirSync(folder);
    writeFileSync(join(folder, 'notes.md'), 'done');
    const clone = join(folder, 'code');
    makeLocalCommit(clone);

    // Put the worktree beyond realParent so lexical resolution from linkedRoot
    // escapes parentLink and misses the real target while realpathSync finds it.
    const outsideTarget = join(t.base, 'real', 'relative-outside-wt');
    execFileSync('git', [
      '-C',
      clone,
      'worktree',
      'add',
      '-q',
      '-b',
      'rel-out-wt',
      outsideTarget,
    ]);
    const wtAdmin = join(clone, '.git', 'worktrees', 'relative-outside-wt');
    const relGitdir = relative(
      realpathSync(wtAdmin),
      join(outsideTarget, '.git'),
    );
    writeFileSync(join(wtAdmin, 'gitdir'), `${relGitdir}\n`);
    writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));

    const linkedWtAdmin = join(
      linkedRoot,
      'review-' + id,
      'code',
      '.git',
      'worktrees',
      'relative-outside-wt',
    );
    expect(existsSync(resolve(realpathSync(linkedWtAdmin), relGitdir))).toBe(
      true,
    );
    expect(existsSync(resolve(linkedWtAdmin, relGitdir))).toBe(false);

    t.world.now = createdAt + 10 * DAY;
    afterReviewSetup(t.world.now, () => t.pass('on', { root: linkedRoot }));

    expect(existsSync(folder), t.out.join('\n')).toBe(true);
    expect(t.out).toContain(
      `kept review-${id}: worktree registered outside folder`,
    );
  });

  test('an unreadable or vanishing expired folder does not block later folders in the same pass', () => {
    const t = setup();
    t.twice();
    const rows: unknown[] = [];
    const createdAt = Date.now();

    const unsearchable = finishedFolder(t, rows, createdAt);
    makeLocalCommit(join(unsearchable.path, 'code'));
    // Only notes.md inside vanished, so deleting it on the 2nd lstat hits the
    // realpathSync check right after the second walk completes.
    const vanished = finishedFolder(t, rows, createdAt);
    const removable = finishedFolder(t, rows, createdAt);
    makeLocalCommit(join(removable.path, 'code'));
    writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));

    chmodSync(unsearchable.path, 0o600);
    onTestFinished(() => {
      if (existsSync(unsearchable.path)) chmodSync(unsearchable.path, 0o700);
    });

    let vanishedReads = 0;
    const lstat: SweepDeps['lstat'] = (path) => {
      const stat = lstatSync(path);
      if (path === join(vanished.path, 'notes.md') && ++vanishedReads === 2)
        rmSync(vanished.path, { recursive: true, force: true });
      return stat;
    };

    t.world.now = createdAt + 10 * DAY;
    afterReviewSetup(t.world.now, () => t.pass('on', { lstat }));

    expect(existsSync(unsearchable.path)).toBe(true);
    expect(existsSync(vanished.path)).toBe(false);
    expect(existsSync(removable.path), t.out.join('\n')).toBe(false);
    expect(t.out).toContain(
      `kept review-${unsearchable.id}: folder stat failed: EACCES`,
    );
    expect(t.out).toContain(
      `kept review-${vanished.id}: changed scratch path (ENOENT)`,
    );
    expect(t.out).toContain(
      `removed finished review-${removable.id}: past the 7-day limit`,
    );
  });

  test.each([
    'marker-removed',
    'handover-added',
    'open-file-added',
    'review-changed',
    'off-file-added',
  ] as const)(
    're-reading guards right before expired removal catches %s',
    (kind) => {
      const t = setup();
      t.twice();
      const rows: unknown[] = [];
      const createdAt = Date.now();
      const item = finishedFolder(t, rows, createdAt);
      makeLocalCommit(join(item.path, 'code'));
      const store = join(t.home, 'review-sessions.json');
      writeFileSync(store, JSON.stringify(rows));

      let lsofCalls = 0;
      const run: Runner = (cmd, args, opts) => {
        if (cmd === 'lsof' && ++lsofCalls === 2) {
          if (kind === 'marker-removed') unlinkSync(join(t.root, MARKER));
          if (kind === 'handover-added')
            writeFileSync(
              join(t.program, 'handover', 'platform-b.md'),
              `reopened review-${item.id}\n`,
            );
          if (kind === 'open-file-added')
            t.world.open.push(join(item.path, 'notes.md'));
          if (kind === 'review-changed')
            writeFileSync(
              store,
              JSON.stringify([
                {
                  ...(rows[0] as object),
                  status: 'active',
                  archivedAt: undefined,
                },
              ]),
            );
          if (kind === 'off-file-added')
            writeFileSync(join(t.home, 'scratch-sweep.off'), '');
        }
        return t.run(cmd, args, opts);
      };

      t.world.now = createdAt + 10 * DAY;
      afterReviewSetup(t.world.now, () => t.pass('on', { run }));
      expect(existsSync(item.path), `${kind}: ${t.out.join('\n')}`).toBe(true);
    },
  );

  test('reviewFolderRetentionDays changes the limit and 0 switches it off', () => {
    const t = setup();
    t.twice();
    const rows: unknown[] = [];
    const createdAt = Date.now();
    const shortLimit = finishedFolder(t, rows, createdAt);
    makeLocalCommit(join(shortLimit.path, 'code'));
    const switchedOff = finishedFolder(t, rows, createdAt);
    makeChangedFile(join(switchedOff.path, 'code'));
    writeFileSync(join(t.home, 'review-sessions.json'), JSON.stringify(rows));

    // Switched off (0): kept even at 30 days.
    t.world.now = createdAt + 30 * DAY;
    afterReviewSetup(t.world.now, () =>
      t.pass('on', { reviewFolderRetentionDays: 0 }),
    );
    expect(existsSync(shortLimit.path)).toBe(true);
    expect(existsSync(switchedOff.path)).toBe(true);

    // Custom 3-day limit: kept at 2 days, removed after 3 days.
    t.world.now = createdAt + 2 * DAY;
    afterReviewSetup(t.world.now, () =>
      t.pass('on', { reviewFolderRetentionDays: 3 }),
    );
    expect(existsSync(shortLimit.path)).toBe(true);
    expect(existsSync(switchedOff.path)).toBe(true);

    t.world.now = createdAt + 3 * DAY + HOUR;
    afterReviewSetup(t.world.now, () =>
      t.pass('on', { reviewFolderRetentionDays: 3 }),
    );
    expect(existsSync(shortLimit.path)).toBe(false);
    expect(existsSync(switchedOff.path)).toBe(false);
    expect(t.out).toContain(
      `removed finished review-${shortLimit.id}: past the 3-day limit`,
    );
    expect(t.out).toContain(
      `removed finished review-${switchedOff.id}: past the 3-day limit`,
    );
  });

  test('scratchSettings loads per-project reviewFolderRetentionDays with operating overrides and fails closed when unreadable', async () => {
    const { commitOperations, operationsPath } =
      await import('../project-operations.ts');
    const root = realpathSync(testTempDir('scratch-retention-'));
    const shop = { id: 'shop', home: '.', repo: 'acme/shop', enabled: true };
    const blog = { id: 'blog', home: 'blog', repo: 'acme/blog', enabled: true };
    const broken = {
      id: 'broken',
      home: 'broken',
      repo: 'acme/broken',
      enabled: true,
    };
    const registry = { version: 1 as const, projects: [shop, blog, broken] };
    const plain = defaultProjectYaml().replace(
      /scratchSweep:[\s\S]*?minAgeHours: 72\n/,
      '',
    );
    projectFixture(
      join(root, 'product'),
      plain.replace(
        '  scriptReadMarkdown:\n    - docs/program/team.md\n',
        '  scriptReadMarkdown:\n    - docs/program/team.md\n  folderRetentionDays: 14\n',
      ),
    );
    projectFixture(
      join(root, 'blog', 'product'),
      plain
        .replace('repo: acme/shop', 'repo: acme/blog')
        .replace('prefix: shop', 'prefix: blog'),
    );
    commitOperations(operationsPath(root, 'acme/blog'), {
      reviewFolderRetentionDays: 0,
    });

    const loaded = await scratchSettings(root, registry);
    expect(loaded.reviewFolderRetentionByHome).toEqual({
      [root]: 14,
      [join(root, 'blog')]: 0,
      [join(root, 'broken')]: 0,
    });
  });
});
