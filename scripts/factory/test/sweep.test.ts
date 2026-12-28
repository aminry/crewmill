import { TASK_LABEL } from '../task-runner.ts';
import { checkoutHold, historyProof } from '../sweep-checkout.ts';
import {
  collectFinished,
  verifyAndRemove,
  builderComplete,
  inspectHosts,
  insideRunner,
  retired,
  removeScratch,
} from '../retire-scratch.ts';
import { recoverOwners, owners, startRecorded } from '../scratch-owners.ts';
import { withLock } from '../lock.ts';
import { emptyState, type SubjectState } from '../fold.ts';
import { retirementGuard } from '../sweep.ts';
import { scratchStatus, measureScratch } from '../scratch-report.ts';
import {
  privateScratch,
  sessionFolder,
  sessionSpec as privateSpec,
} from '../session-scratch.ts';
import {
  installationScratch,
  markedSession,
  reviewName,
  SESSION_MARKER,
} from '../scratch-root.ts';
import type { SessionSpec } from '../runtime/runtime.ts';
import { sweepReport, sweepLines } from '../sweep-report.ts';
import { randomUUID } from 'node:crypto';
import { processStart } from '../lock.ts';
import { PRODUCT_REPO } from '../project.ts';
import { CommitProof } from '../sweep-checkout.ts';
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
import { basename, join } from 'node:path';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { factoryPaths } from '../log.ts';
import { realRunner, type Runner, type RunResult } from '../runner.ts';
import { MARKER, MARKER_TEXT } from '../scratch.ts';
import { legacyList, legacyPass, sweep, type SweepDeps } from '../sweep.ts';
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
    return sweep(inputs(mode, change));
  };
  const inputs = (
    mode: SweepDeps['mode'] = 'on',
    change: Partial<SweepDeps> = {},
  ): SweepDeps => ({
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
  /** The dry day, then the pass that deletes. */
  const twice = () => {
    const first = pass();
    world.now += 24 * HOUR;
    return [first, pass()];
  };
  return {
    base,
    root,
    home,
    program,
    world,
    out,
    folder,
    pass,
    twice,
    run,
    inputs,
  };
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

  test.each(['existing', 'compact'])(
    'only an archived review with a verdict can leave scratch notes beside a clean checkout (%s)',
    (layout) => {
      const t = clones();
      const id = '12345678-1234-4234-8234-123456789012';
      const name = layout === 'compact' ? reviewName(id) : 'review-' + id;
      const review = t.folder(name, { 'notes.md': 'experiment' });
      chmodSync(review, 0o700);
      writeFileSync(
        join(review, SESSION_MARKER),
        layout === 'existing'
          ? name
          : JSON.stringify({ name, project: 'one', kind: 'review', task: id }),
      );
      expect(markedSession(review)).toBe(true);
      git(
        t.source,
        'clone',
        '-q',
        '--no-local',
        t.source,
        join(review, 'code'),
      );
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
          git(t.source, 'clone', '-q', t.source, join(dir, 'code'));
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
    },
  );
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
  const name = reviewName('a0000000-0000-4000-8000-000000000000');
  for (const folder of [
    name,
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
test('a real clean checkout with a local commit, stash or untracked file stays', () => {
  const t = setup();
  const path = t.folder('repo');
  const git = (...args: string[]) => {
    const result = realRunner('git', ['-C', path, ...args]);
    expect(result.code).toBe(0);
    return result.stdout.trim();
  };
  git('init', '-q');
  git('config', 'user.name', 'Tester');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('remote', 'add', 'origin', 'https://github.com/example/example.git');
  git('add', 'a');
  git('commit', '-qm', 'published');
  const linked = join(t.root, 'linked');
  git('worktree', 'add', '--detach', linked, 'HEAD');
  expect(checkoutHold(linked, realRunner)).toBe('linked worktree');
  git('worktree', 'remove', linked);
  const bare = t.folder('session-bare', { HEAD: 'ref: refs/heads/main' });
  mkdirSync(join(bare, 'objects'));
  mkdirSync(join(bare, 'refs'));
  expect(retirementGuard(t.inputs(), () => null)('session-bare')).toBe(
    'possible bare repository',
  );
  const published = git('rev-parse', 'HEAD');
  const run: Runner = (command, args, opts) =>
    args.includes('ls-remote')
      ? { code: 0, stdout: published + '\trefs/heads/main\n', stderr: '' }
      : realRunner(command, args, opts);
  expect(checkoutHold(path, run)).toBeNull();
  git('sparse-checkout', 'init', '--cone');
  expect(checkoutHold(path, run)).toBeNull();
  const subtree = join(path, '.git', 'config.worktree');
  const initial = readFileSync(subtree, 'utf8');
  writeFileSync(subtree, initial + '\n[core]\nworktree = /\n');
  expect(checkoutHold(path, run)).toContain('untrusted worktree');
  writeFileSync(subtree, initial);
  const trusted = readFileSync(join(path, '.git', 'config'), 'utf8');
  rmSync(join(path, '.git', 'config'));
  symlinkSync(join(t.home, 'absent'), join(path, '.git', 'config'));
  expect(checkoutHold(path, run)).toContain('untrusted');
  rmSync(join(path, '.git', 'config'));
  writeFileSync(join(path, '.git', 'config'), trusted);
  git('remote', 'set-url', 'origin', 'https://example.invalid/archive.git');
  expect(checkoutHold(path, run)).toContain('origin');
  git('remote', 'set-url', 'origin', 'https://github.com/example/example.git');
  for (const key of [
    'core.worktree',
    'core.sshCommand',
    'credential.helper',
    'filter.local.clean',
    'remote.origin.uploadpack',
    'include.path',
  ]) {
    const config = join(path, '.git', 'config');
    const clean = readFileSync(config, 'utf8');
    git('config', key, 'unsafe');
    const attempted: string[] = [];
    expect(
      checkoutHold(path, (command, args, opts) => {
        attempted.push(args[0]!);
        return run(command, args, opts);
      }),
    ).toContain('untrusted');
    expect(attempted).toEqual(['config', 'config']);
    writeFileSync(config, clean);
  }
  git('commit', '--allow-empty', '-qm', 'local');
  expect(checkoutHold(path, run)).toBe('unpushed commit');
  writeFileSync(join(path, 'extra'), 'save');
  expect(checkoutHold(path, run)).toContain('untracked');
  git('stash', 'push', '-u');
  expect(checkoutHold(path, run)).toContain('stash');
});

function scratchCase() {
  const t = setup();
  const spec: SessionSpec = {
    workspace: 'own',
    entry: { provider: 'claude' },
    env: { FACTORY_SCRATCH: t.root },
    prompt: 'work',
    role: 'builder',
    labels: { team: 'one' },
  };
  const launch = (id: string, more: Partial<SessionSpec> = {}) =>
    startRecorded(
      t.home,
      privateSpec({ ...spec, ...more }, '1', (line) => t.out.push(line)),
      () => ({ id }),
      (line) => t.out.push(line),
    );
  launch('first');
  const row = owners(t.home)[0]!;
  const path = join(t.root, row.name);
  return { ...t, launch, row, path, spec, marker: join(path, SESSION_MARKER) };
}
test('an earlier slot can still have an open pull request after takeover', () => {
  const t = scratchCase();
  t.launch('second', { role: 'replacement' });
  const row = owners(t.home)[0]!;
  expect(row.roles).toEqual(['builder', 'replacement']);
  const state = emptyState();
  const task = {
    kind: 'issue',
    id: '1',
    state: 'open',
    fields: {},
  } as SubjectState;
  state.subjects['issue:1'] = task;
  expect(builderComplete(row, state)).toBe(false);
  task.state = 'closed';
  const pr = {
    kind: 'pr',
    id: '2',
    role: 'builder',
    fields: { owner: 'first' },
    state: 'open',
  } as unknown as SubjectState;
  state.subjects['pr:2'] = pr;
  expect(builderComplete(row, state)).toBe(false);
  pr.state = 'landed';
  expect(builderComplete(row, state)).toBe(true);
  pr.state = 'closed';
  expect(builderComplete(row, state)).toBe(true);
});

test('every runner and the installation must agree before any removal', () => {
  const t = scratchCase();
  const row = { ...t.row, hosts: ['alpha', 'beta'] };
  const removed: string[] = [];
  let busy = true;
  let workdir = '';
  const evidence = {
    owned: (path: string) =>
      insideRunner(workdir, path) ? 'live workspace' : null,
    connect: (name: string) => ({
      scratch: '/runner/scratch',
      scratchEntries: () => ({
        scratch: [
          {
            path: join('/runner/scratch', row.name),
            newest: 1,
            signature: 'a'.repeat(64),
            ...(name === 'beta' && busy ? { keep: 'busy' } : {}),
          },
        ],
        worktrees: [],
      }),
      remove: () => {
        removed.push(name);
      },
    }),
  } as unknown as Parameters<typeof inspectHosts>[1];
  function check() {
    const actions = inspectHosts(row, evidence);
    if (typeof actions === 'string') return actions;
    for (const act of actions) act();
    return null;
  }
  expect(removeScratch(row, () => null, check)).toBe('busy');
  expect(removed).toEqual([]);
  busy = false;
  workdir = join('/runner/scratch', row.name, 'sub');
  expect(removeScratch(row, () => null, check)).toBe('live workspace');
  workdir = '';
  expect(removeScratch(row, () => 'local evidence missing', check)).toBe(
    'local evidence missing',
  );
  expect(removed).toEqual([]);
  expect(removeScratch(row, () => null, check)).toBeNull();
  expect(removed).toEqual(['alpha', 'beta']);
  expect(existsSync(t.path)).toBe(false);
});

test('a working session or an incomplete list holds cleanup on archive retry', () => {
  const t = scratchCase();
  const deps = t.inputs();
  deps.runtime = {
    list: () => [{ id: 'first', status: 'closed' }],
    inspect: () => {
      throw Error('daemon unavailable');
    },
  } as unknown as SweepDeps['runtime'];
  collectFinished(deps, 'builder', () => true);
  expect(owners(t.home)[0]!.waiting).toContain('inspection');
  expect(existsSync(t.path)).toBe(true);
  deps.runtime = {
    list: ({ includeArchived }: { includeArchived?: boolean }) =>
      includeArchived
        ? [{ id: 'first', status: 'closed', archivedAt: 'now' }]
        : [{ id: LIVE, status: 'idle' }],
  } as SweepDeps['runtime'];
  t.world.spoiled.ps = { code: 1 };
  collectFinished(deps, 'builder', () => true);
  expect(owners(t.home)[0]!.waiting).toContain('process');
  expect(existsSync(t.path)).toBe(true);
});

test('a gitlink cannot run a nested filter through status on the installation', () => {
  const t = setup();
  const path = t.folder('parent');
  const git = (...args: string[]) => {
    const result = realRunner('git', ['-C', path, ...args]);
    expect(result.code).toBe(0);
    return result.stdout.trim();
  };
  git('init', '-q');
  git('config', 'user.name', 'Tester');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('remote', 'add', 'origin', 'https://github.com/example/example.git');
  git('add', 'a');
  git('commit', '-qm', 'public');
  const nested = join(path, 'child');
  mkdirSync(nested);
  const gitIn = (...args: string[]) => git('-C', nested, ...args);
  gitIn('init', '-q');
  gitIn('config', 'user.name', 'Tester');
  gitIn('config', 'user.email', 'test@example.invalid');
  gitIn('config', 'commit.gpgsign', 'false');
  writeFileSync(join(nested, 'data'), 'clean');
  gitIn('add', 'data');
  gitIn('commit', '-qm', 'child');
  git(
    'update-index',
    '--add',
    '--cacheinfo',
    '160000,' + gitIn('rev-parse', 'HEAD') + ',child',
  );
  writeFileSync(join(nested, '.gitattributes'), 'data filter=private\n');
  gitIn('config', 'filter.private.clean', 'touch ran-filter && cat');
  writeFileSync(join(nested, 'data'), 'changed input for the child filter');
  expect(existsSync(join(path, '.gitmodules'))).toBe(false);
  expect(existsSync(join(path, '.git', 'modules'))).toBe(false);
  expect(checkoutHold(path, realRunner)).toBe('contains a gitlink');
  expect(existsSync(join(nested, 'ran-filter'))).toBe(false);
  // HEAD alone also retains a gitlink after its staged removal.
  git('commit', '-qm', 'embedded checkout');
  git('update-index', '--force-remove', 'child');
  expect(checkoutHold(path, realRunner)).toBe('contains a gitlink');
  expect(existsSync(join(nested, 'ran-filter'))).toBe(false);
});

function archivedCase() {
  const t = scratchCase();
  const deps = t.inputs();
  deps.runtime = {
    list: ({ includeArchived }: { includeArchived?: boolean }) => [
      { id: LIVE, status: 'idle', cwd: t.program },
      ...(includeArchived
        ? owners(t.home).flatMap((row) =>
            row.sessions.map((id) => ({
              id,
              status: 'closed',
              archivedAt: 'now',
            })),
          )
        : []),
    ],
  } as SweepDeps['runtime'];
  return { ...t, deps };
}

test('crash after local removal with an unrelated live session resumes both kinds of cleanup', () => {
  const t = archivedCase();
  rmSync(t.path, { recursive: true });
  expect(verifyAndRemove(t.deps, t.row, () => true)).toBeNull();
  const owned = { ...t.row, hosts: ['distant'] };
  const remotePath = join('/runner/scratch', owned.name);
  let live = true;
  let present = true;
  const hosts = () =>
    ({
      owned: () => (live ? 'workspace in use' : null),
      connect: () => ({
        scratch: '/runner/scratch',
        scratchEntries: () => ({
          scratch: present
            ? [{ path: remotePath, newest: 1, signature: 'a'.repeat(64) }]
            : [],
          worktrees: [],
        }),
        remove: () => {
          present = false;
        },
      }),
    }) as unknown as ReturnType<
      typeof import('../retire-scratch.ts').hostEvidence
    >;
  expect(verifyAndRemove(t.deps, owned, () => true, hosts)).toBe(
    'workspace in use',
  );
  expect(present).toBe(true);
  live = false;
  expect(verifyAndRemove(t.deps, owned, () => true, hosts)).toBeNull();
  expect(present).toBe(false);
  expect(verifyAndRemove(t.deps, owned, () => true, hosts)).toBeNull();
  collectFinished(t.deps, 'builder', () => true);
  expect(owners(t.home)[0]?.waiting).toBe('listed for recheck');
  collectFinished(t.deps, 'builder', () => true);
  expect(owners(t.home)).toEqual([]);
});

test('one busy retirement cannot block the next task', () => {
  const t = archivedCase();
  t.launch('second', { labels: { team: 'other' } });
  const [busy, ready] = owners(t.home);
  collectFinished(t.deps, 'builder', () => true);
  withLock(join(t.home, busy!.name + '.retire.lock'), () => {
    collectFinished(t.deps, 'builder', () => true);
    expect(existsSync(join(t.root, busy!.name))).toBe(true);
    expect(existsSync(join(t.root, ready!.name))).toBe(false);
  });
});

test('rechecks a stable listing after a replacement and retries open files without waiting on another task', () => {
  const t = archivedCase();
  const other = privateSpec(t.spec, '2', () => {});
  startRecorded(
    t.home,
    other,
    () => ({ id: 'peer' }),
    () => {},
  );
  const first = t.path,
    second = other.env!.FACTORY_SCRATCH!;
  const pass = () => collectFinished(t.deps, 'builder', () => true);
  pass();
  expect(existsSync(first)).toBe(true);
  expect(existsSync(second)).toBe(true);
  t.launch('replacement', { role: 'new-builder' });
  expect(owners(t.home).find((row) => row.issue === '1')?.sessions).toEqual([
    'first',
    'replacement',
  ]);
  pass();
  expect(existsSync(first)).toBe(true);
  expect(existsSync(second)).toBe(false);
  const note = join(first, 'notes');
  writeFileSync(note, 'keep');
  t.world.open.push(note);
  pass();
  expect(owners(t.home)[0]!.waiting).toContain('process');
  expect(readFileSync(note, 'utf8')).toBe('keep');
  t.world.open.length = 0;
  pass();
  expect(existsSync(first)).toBe(true);
  pass();
  expect(existsSync(first)).toBe(false);
});

test('a replacement, an invalid marker and a busy launch path keep the original work', () => {
  const t = scratchCase();
  chmodSync(t.path, 0o755);
  expect(removeScratch(t.row, () => null)).toBe('ownership changed');
  chmodSync(t.path, 0o700);
  rmSync(t.marker);
  symlinkSync(join(t.base, 'missing'), t.marker);
  expect(installationScratch(t.path)).toBe(t.path);
  expect(removeScratch(t.row, () => null)).toBe('ownership changed');
  rmSync(t.marker);
  rmSync(t.path, { recursive: true });
  t.launch('new');
  const existing = owners(t.home)[0]!;
  withLock(join(t.root, '.' + existing.name + '.retire.lock'), () => {
    const fallback = privateSpec(t.spec, '1', () => {});
    expect(fallback.env!.FACTORY_SCRATCH).toBe(t.root);
  });
  expect(
    removeScratch(existing, () => {
      renameSync(t.path, t.path + '-old');
      mkdirSync(t.path, { mode: 0o700 });
      return null;
    }),
  ).toBe('folder changed');
  expect(existsSync(t.path)).toBe(true);
});

test('status reads a dated measurement from the sweep while inside a private session', () => {
  const t = scratchCase();
  const previous = process.env.FACTORY_SCRATCH;
  const now = new Date(t.world.now);
  try {
    process.env.FACTORY_SCRATCH = t.path;
    expect(scratchStatus(t.home).join(' ')).toContain(
      'awaiting first measurement',
    );
    writeFileSync(join(t.path, 'notes'), Buffer.alloc(1024 * 1024, 42));
    for (let i = 0; i < 3; i++) measureScratch(t.home, t.root, now, 1);
    const status = scratchStatus(t.home, new Date(t.world.now + 120000)).join(
      ' ',
    );
    expect(status).toContain('2 min ago');
    expect(status).toContain(t.row.name);
    expect(status).toContain('1.0 MiB');
    rmSync(join(t.root, MARKER));
    measureScratch(t.home, t.root);
    expect(scratchStatus(t.home, now).join(' ')).toContain('1.0 MiB');
  } finally {
    if (previous === undefined) delete process.env.FACTORY_SCRATCH;
    else process.env.FACTORY_SCRATCH = previous;
  }
});

test.each(['full', 'review'])(
  'checks the history of a %s clone after main and a pull move',
  (kind) => {
    const t = setup();
    const source = t.folder('published');
    const path = join(t.root, 'source');
    const git = (cwd: string, ...args: string[]) => {
      const result = realRunner('git', ['-C', cwd, ...args]);
      expect(result.code, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    git(source, 'init', '-qb', 'main');
    git(source, 'config', 'user.name', 'Example');
    git(source, 'config', 'user.email', 'author@example.invalid');
    git(source, 'config', 'commit.gpgsign', 'false');
    git(source, 'config', 'uploadpack.allowFilter', 'true');
    mkdirSync(join(source, 'src'));
    writeFileSync(join(source, 'src', 'tracked'), 'initial');
    git(source, 'add', '.');
    git(source, 'commit', '-qm', 'published');
    const before = git(source, 'rev-parse', 'HEAD');
    const url = 'https://github.com/example/example.git';
    const args =
      kind === 'review'
        ? [
            '--filter=blob:none',
            '--sparse',
            '--depth=1',
            '--single-branch',
            '--no-tags',
          ]
        : [];
    git(t.root, 'clone', ...args, 'file://' + source, path);
    if (kind === 'review') {
      expect(git(path, 'rev-parse', '--is-shallow-repository')).toBe('true');
      expect(existsSync(join(path, 'src', 'tracked'))).toBe(false);
    }
    git(path, 'remote', 'set-url', 'origin', url);
    git(source, 'commit', '--allow-empty', '-qm', 'next');
    const tip = git(source, 'rev-parse', 'HEAD');
    const run: Runner = (cmd, args, options) => {
      if (args.includes('ls-remote'))
        return realRunner('git', [
          'ls-remote',
          '--refs',
          'file://' + source,
          'refs/heads/*',
          'refs/pull/*/head',
        ]);
      if (cmd === 'gh') {
        expect(args[1]).toContain('/compare/' + before + '...' + tip);
        const common = git(source, 'merge-base', before, tip);
        return {
          code: 0,
          stdout: JSON.stringify({
            base_commit: { sha: before },
            merge_base_commit: { sha: common },
            status: 'ahead',
            behind_by: 0,
          }),
          stderr: '',
        };
      }
      return realRunner(cmd, args, options);
    };
    const inspect = () =>
      checkoutHold(
        path,
        run,
        new Set(['example/example']),
        historyProof(run, Date.now() + 10000),
      );
    expect(inspect()).toBeNull();
    git(source, 'branch', '-m', 'published-pr');
    git(source, 'push', '.', tip + ':refs/pull/23/head');
    git(source, 'switch', '--orphan', 'main');
    git(source, 'commit', '--allow-empty', '-qm', 'other');
    git(source, 'branch', '-D', 'published-pr');
    const pulls: Runner = (cmd, argv, opts) =>
      cmd === 'gh' && !argv[1]?.includes('...' + tip)
        ? { code: 1, stdout: '', stderr: 'incomparable' }
        : run(cmd, argv, opts);
    expect(
      checkoutHold(
        path,
        pulls,
        undefined,
        historyProof(pulls, Date.now() + 10000),
      ),
    ).toBeNull();
    expect(checkoutHold(path, run, undefined, () => false)).toBe(
      'unpushed commit',
    );
  },
);

test('an old issue without history ages out only with two quiet readings and no live owner', () => {
  const t = archivedCase();
  const state = emptyState();
  const pass = () =>
    collectFinished(t.deps, 'builder', (row) => builderComplete(row, state));
  pass();
  expect(existsSync(t.path)).toBe(true);
  t.world.now += 23 * HOUR;
  pass();
  expect(owners(t.home)[0]!.waiting).toContain('quiet');
  t.world.now += HOUR;
  t.deps.runtime = {
    list: () => [
      { id: 'resumed', status: 'running', labels: { [TASK_LABEL]: '1' } },
    ],
  } as unknown as SweepDeps['runtime'];
  pass();
  expect(existsSync(t.path)).toBe(true);
  t.deps.runtime = { list: () => [] } as unknown as SweepDeps['runtime'];
  pass();
  expect(existsSync(t.path)).toBe(true);
  t.world.now += 24 * HOUR;
  pass();
  expect(existsSync(t.path)).toBe(false);
});

test('a live standing role holds its work beyond a week and a quiet retired role releases it', () => {
  const t = archivedCase();
  const seat = privateSpec({ ...t.spec, role: 'lead' }, undefined, () => {});
  startRecorded(
    t.home,
    seat,
    () => ({ id: 'operator' }),
    () => {},
  );
  const path = seat.env!.FACTORY_SCRATCH!;
  const pass = () => collectFinished(t.deps, 'standing', () => true);
  pass();
  expect(owners(t.home).find((one) => one.role === 'lead')!.waiting).toContain(
    'seven days',
  );
  t.world.now += 8 * 24 * HOUR;
  const original = t.deps.runtime;
  t.deps.runtime = {
    list: () => [{ id: 'operator', status: 'idle', labels: { role: 'lead' } }],
  } as unknown as SweepDeps['runtime'];
  pass();
  expect(existsSync(path)).toBe(true);
  t.deps.runtime = original;
  pass();
  expect(existsSync(path)).toBe(true);
  pass();
  expect(existsSync(path)).toBe(false);
  expect(existsSync(t.path)).toBe(true);
});

test('a process using an alias, an active handover, a revived task or an edit during the final check prevents removal', () => {
  const t = archivedCase();
  const alias = join(t.base, 'alias');
  symlinkSync(t.path, alias);
  expect(
    retired(t.row, [
      { id: 'first', status: 'closed', archivedAt: 'now' },
      { id: 'neighbor', status: 'idle', cwd: alias },
    ]),
  ).toBe(false);
  const note = join(t.program, 'handover', 'builder.md');
  writeFileSync(note, 'Still need ' + t.row.name);
  expect(verifyAndRemove(t.deps, t.row, () => true)).toContain('handover');
  rmSync(note);
  let count = 0;
  expect(verifyAndRemove(t.deps, t.row, () => ++count < 2)).toContain(
    'reopened',
  );
  const keep = join(t.path, 'late');
  const changed = verifyAndRemove(
    t.deps,
    t.row,
    () => true,
    undefined,
    () => {
      writeFileSync(keep, 'keep');
      return null;
    },
  );
  expect(changed).toContain('changed');
  expect(readFileSync(keep, 'utf8')).toBe('keep');
});

test('archival evidence must cover every replacement, and the first pass only lists', () => {
  const t = archivedCase();
  t.launch('replacement');
  const row = owners(t.home)[0]!;
  const earlier = { id: 'first', status: 'closed', archivedAt: 'now' };
  const replacement = {
    id: 'replacement',
    status: 'closed',
    archivedAt: 'now',
  };
  expect(retired(row, [earlier])).toBe(false);
  expect(retired(row, [earlier, replacement])).toBe(true);
  expect(
    retired(row, [
      earlier,
      replacement,
      { id: 'another', status: 'idle', cwd: join(t.path, 'session') },
    ]),
  ).toBe(false);
  collectFinished(t.deps, 'builder', () => true);
  expect(existsSync(t.path)).toBe(true);
  collectFinished(t.deps, 'builder', () => true);
  expect(existsSync(t.path)).toBe(false);
});

test('a stopped deletion never resumes at a new launch path', () => {
  const t = archivedCase();
  const quarantine = join(
    t.root,
    '.retired-' + t.row.name + '-' + t.row.inode.replace(':', '-'),
  );
  renameSync(t.path, quarantine);
  rmSync(join(quarantine, SESSION_MARKER));
  expect(verifyAndRemove(t.deps, t.row, () => true)).toBeNull();
  expect(existsSync(quarantine)).toBe(false);
  t.launch('resumed');
  expect(installationScratch(t.path)).toBe(t.root);
  const replacement = owners(t.home)[0]!;
  expect(replacement.generation).toBeTruthy();
  expect(replacement.generation).not.toBe(t.row.generation);
  // Force immediate inode reuse even on filesystems that allocate a new one.
  expect(
    verifyAndRemove(t.deps, { ...t.row, inode: replacement.inode }, () => true),
  ).toBe('ownership changed');
  expect(verifyAndRemove(t.deps, t.row, () => true)).toBe('ownership changed');
  expect(replacement.sessions).toEqual(['resumed']);
  expect(existsSync(t.path)).toBe(true);
});

test('a lost reply leaves no launch gate and a missing history file is rebuilt from project markers', () => {
  const t = scratchCase();
  const seat = privateSpec(
    { ...t.spec, labels: { team: 'one' } },
    '7',
    () => {},
  );
  const path = seat.env!.FACTORY_SCRATCH!;
  let starts = 0;
  expect(() =>
    startRecorded(
      t.home,
      seat,
      () => {
        starts++;
        throw Error('lost reply');
      },
      () => {},
    ),
  ).toThrow('lost reply');
  expect(starts).toBe(1);
  expect(owners(t.home).find((row) => row.issue === '7')?.fallback).toBe(true);
  const newcomer = privateSpec(t.spec, '7', () => {});
  expect(newcomer.env!.FACTORY_SCRATCH).toBe(path);
  startRecorded(
    t.home,
    newcomer,
    () => ({ id: 'recognized' }),
    () => {},
  );
  expect(owners(t.home).find((row) => row.issue === '7')?.sessions).toEqual([
    'recognized',
  ]);
  const file = join(t.home, 'session-scratch', basename(path) + '.json');
  rmSync(file);
  const foreign = privateSpec(
    { ...t.spec, labels: { team: 'other' } },
    '7',
    () => {},
  );
  recoverOwners(t.home, t.root, 'one', () => {});
  const rows = owners(t.home);
  expect(rows.map((row) => row.name)).toContain(basename(path));
  expect(rows.map((row) => row.name)).not.toContain(
    basename(foreign.env!.FACTORY_SCRATCH!),
  );
  expect(rows.find((row) => row.issue === '7')!.fallback).toBe(true);
  expect(existsSync(foreign.env!.FACTORY_SCRATCH!)).toBe(true);
});
test('a runner replacement after the listing and a second unavailable runner keep both halves', () => {
  const t = scratchCase();
  const row = { ...t.row, hosts: ['first-host', 'second-host'] };
  const removed: string[] = [];
  const host = {
    owned: () => null,
    connect: (name: string) => ({
      scratch: '/runner/scratch',
      scratchEntries: () => ({
        scratch: [
          {
            path: join('/runner/scratch', row.name),
            newest: 1,
            ...(name === 'second-host' ? {} : { signature: 'a'.repeat(64) }),
          },
        ],
        worktrees: [],
      }),
      remove: () => removed.push(name),
    }),
  } as unknown as Parameters<typeof inspectHosts>[1];
  expect(inspectHosts(row, host)).toContain('identity');
  expect(removed).toEqual([]);
  expect(existsSync(t.path)).toBe(true);
});

test('concurrent archive passes share one listing and never act twice on the same candidate', () => {
  const t = archivedCase();
  const pass = () => collectFinished(t.deps, 'builder', () => true);
  let started = false;
  const before = t.deps.run;
  t.deps.run = (command, args, opts) => {
    if (command === 'ps' && !started) {
      started = true;
      pass();
    }
    return before(command, args, opts);
  };
  pass();
  expect(started).toBe(true);
  expect(existsSync(t.path)).toBe(true);
  pass();
  pass();
  expect(existsSync(t.path)).toBe(false);
  expect(
    t.out.filter((line) => line.includes('removed after recheck')),
  ).toHaveLength(1);
});

test('a broken record holds only its own session while the other archive advances', () => {
  const t = archivedCase();
  const second = privateSpec(t.spec, '2', () => {});
  startRecorded(
    t.home,
    second,
    () => ({ id: 'second' }),
    () => {},
  );
  // Archive evidence comes from the runtime, independently of the broken index.
  t.deps.runtime = {
    list: ({ includeArchived }: { includeArchived?: boolean }) =>
      includeArchived
        ? ['first', 'second'].map((id) => ({
            id,
            status: 'closed',
            archivedAt: 'now',
          }))
        : [{ id: LIVE, status: 'idle', cwd: t.program }],
  } as SweepDeps['runtime'];
  writeFileSync(join(t.home, 'session-scratch', t.row.name + '.json'), '{');
  collectFinished(t.deps, 'builder', () => true);
  collectFinished(t.deps, 'builder', () => true);
  expect(t.out.join(' ')).toContain('unreadable history');
  expect(existsSync(t.path)).toBe(true);
  expect(existsSync(second.env!.FACTORY_SCRATCH!)).toBe(false);
});

test('a new start during the last archive check never sees a removed folder', () => {
  const t = archivedCase();
  const pass = () => collectFinished(t.deps, 'builder', () => true);
  pass();
  let starts = 0;
  const before = t.deps.run;
  let runCount = 0;
  t.deps.run = (cmd, args, opts) => {
    if (cmd === 'ps' && ++runCount === 2) {
      withLock(join(t.home, 'session-scratch.lock'), () => {}, {
        timeoutMs: 1,
      });
      t.launch('late-start');
      starts++;
    }
    return before(cmd, args, opts);
  };
  pass();
  expect(starts).toBe(1);
  expect(owners(t.home)[0]?.sessions).toContain('late-start');
  expect(existsSync(t.path)).toBe(true);
});
test('an abandoned archive lock survives a pause without excluding the next launch', () => {
  const t = archivedCase();
  const lock = join(t.home, t.row.name + '.retire.lock');
  mkdirSync(lock, { mode: 0o700 });
  writeFileSync(
    join(lock, 'owner'),
    JSON.stringify({ pid: 2147483646, start: 'gone' }),
  );
  writeFileSync(join(t.home, 'scratch-sweep.off'), 'hold');
  collectFinished(t.deps, 'builder', () => true);
  expect(existsSync(t.path)).toBe(true);
  t.launch('resumed');
  expect(owners(t.home)[0]?.sessions).toEqual(['first', 'resumed']);
  expect(owners(t.home)[0]?.name).toBe(t.row.name);
  rmSync(join(t.home, 'scratch-sweep.off'));
  collectFinished(t.deps, 'builder', () => true);
  expect(existsSync(t.path)).toBe(true);
  collectFinished(t.deps, 'builder', () => true);
  expect(existsSync(t.path)).toBe(false);
});

test('an interrupted launch cannot delete a task while its nested checkout still has private work', () => {
  const t = archivedCase();
  const dir = join(t.path, 'review');
  mkdirSync(dir);
  const git = (...args: string[]) => {
    const reply = realRunner('git', ['-C', dir, ...args]);
    expect(reply.code, reply.stderr).toBe(0);
    return reply.stdout.trim();
  };
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'author@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('remote', 'add', 'origin', 'https://github.com/' + PRODUCT_REPO + '.git');
  writeFileSync(join(dir, 'file'), 'saved');
  git('add', '.');
  git('commit', '-qm', 'published');
  const published = git('rev-parse', 'HEAD');
  git('commit', '--allow-empty', '-qm', 'personal');
  const original = t.deps.run;
  const calls: string[] = [];
  t.deps.run = (command, args, options) => {
    if (command === 'git' && args.includes('ls-remote')) {
      calls.push('refs');
      return { code: 0, stdout: published + '\trefs/heads/main\n', stderr: '' };
    }
    if (command === 'git' && args[1] !== t.deps.repo)
      return realRunner(command, args, options);
    if (command === 'gh') return { code: 1, stdout: '', stderr: 'uncertain' };
    return original(command, args, options);
  };
  const pass = () => collectFinished(t.deps, 'builder', () => true);
  pass();
  pass();
  expect(calls.length).toBeGreaterThan(0);
  expect(existsSync(dir)).toBe(true);
  expect(owners(t.home)[0]?.waiting).toContain('unpushed');
  const saved = process.env.FACTORY_SCRATCH;
  try {
    process.env.FACTORY_SCRATCH = t.path;
    expect(scratchStatus(t.home).join(' ')).toContain(
      t.row.name + ' builder #1: unpushed commit',
    );
  } finally {
    if (saved === undefined) delete process.env.FACTORY_SCRATCH;
    else process.env.FACTORY_SCRATCH = saved;
  }
  const live = git('rev-parse', 'HEAD');
  const inspect = t.deps.run;
  t.deps.run = (cmd, args, opts) =>
    args.includes('ls-remote')
      ? { code: 0, stdout: live + '\trefs/heads/main\n', stderr: '' }
      : inspect(cmd, args, opts);
  pass();
  expect(existsSync(dir)).toBe(true);
  pass();
  expect(existsSync(dir)).toBe(false);
});
