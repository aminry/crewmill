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
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  saveOwner,
  adoptScratch,
  startWithScratch,
  owners,
} from '../session-scratch.ts';
import { checkoutHold } from '../scratch-checkout.ts';
import {
  rootFault,
  SESSION_MARKER,
  installationScratch,
} from '../scratch-root.ts';
import { RuntimeError } from '../runtime/runtime.ts';
import { emptyState, type SubjectState } from '../fold.ts';
import { withLock } from '../lock.ts';
import {
  verifyAndRemove,
  insideRunner,
  builderComplete,
  inspectHosts,
  removeScratch,
  collectFinished,
  retired,
  scratchStatus,
} from '../retire-scratch.ts';
import { realRunner } from '../runner.ts';
import type { SessionSpec, RuntimeSession } from '../runtime/runtime.ts';
import { factoryPaths } from '../log.ts';
import type { Runner, RunResult } from '../runner.ts';
import { MARKER, MARKER_TEXT } from '../scratch.ts';
import {
  retirementGuard,
  legacyList,
  legacyPass,
  sweep,
  type SweepDeps,
} from '../sweep.ts';
import { saveSeatState } from '../seat-state.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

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
  const inputs = (mode: SweepDeps['mode'] = 'on', change = {}): SweepDeps => {
    out.length = 0;
    return {
      paths: factoryPaths({ FACTORY_HOME: home }),
      run,
      now: () => new Date(world.now),
      mode,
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
    };
  };
  const pass = (mode: SweepDeps['mode'] = 'on', change = {}) =>
    sweep(inputs(mode, change));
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

test('two finished tasks recover after archive, preserve replacements and retry an open folder', () => {
  const t = setup();
  const deps = t.inputs();
  const archived: RuntimeSession[] = [];
  function launch(id: string, issue?: string, review?: string) {
    const spec: SessionSpec = {
      role: 'builder',
      entry: { provider: 'claude' },
      workspace: 'example',
      labels: { team: 'example' },
      env: { FACTORY_SCRATCH: t.root },
      prompt: 'work',
    };
    if (review) mkdirSync(join(t.root, 'review-' + review), { mode: 0o700 });
    let own = '';
    startWithScratch(t.home, spec, { issue, review }, (actual) => {
      own = actual.env!.FACTORY_SCRATCH!;
      expect(actual.env!.TMPDIR).toBe(own);
      return { id };
    });
    return own;
  }
  const first = launch('one', '1');
  const second = launch('two', '2');
  expect(launch('one', '1')).toBe(first);
  const review = launch('three', undefined, 'abc');
  const lead = launch('four');
  writeFileSync(join(lead, 'notes'), 'keep');
  expect(first).not.toEqual(second);
  expect(launch('replacement', '1')).toBe(first);
  for (const id of ['one', 'two', 'three', 'replacement'])
    archived.push({
      id,
      status: 'archived',
      archivedAt: new Date().toISOString(),
    });
  const owner = owners(t.home).find((one) => one.issue === '1')!;
  expect(retired(owner, archived.slice(0, 3))).toBe(false);
  expect(retired(owner, archived)).toBe(true);
  expect(
    retired(owner, [
      ...archived,
      { id: 'neighbor', status: 'idle', cwd: join(first, 'live') },
    ]),
  ).toBe(false);
  const link = join(t.base, 'linked-session');
  symlinkSync(first, link);
  expect(
    retired(owner, [...archived, { id: 'linked', status: 'idle', cwd: link }]),
  ).toBe(false);
  expect(
    retired(owner, [...archived, { id: 'other', cwd: first, status: 'idle' }]),
  ).toBe(false);
  expect(retired({ ...owner, pending: 'start' }, archived)).toBe(false);
  const busy = join(first, 'busy');
  writeFileSync(busy, 'scratch');
  t.world.open.push(busy);
  deps.runtime = {
    list: ({ includeArchived }: { includeArchived?: boolean }) =>
      includeArchived ? archived : [{ id: LIVE, status: 'idle' }],
  } as SweepDeps['runtime'];
  writeFileSync(join(t.home, 'scratch-sweep.off'), 'paused');
  collectFinished(deps, 'builder', () => true);
  expect(existsSync(second)).toBe(true);
  rmSync(join(t.home, 'scratch-sweep.off'));
  // A new pass reads only durable records after the archive process died.
  collectFinished(deps, 'builder', () => false);
  expect(existsSync(second)).toBe(true);
  collectFinished(deps, 'review', () => true);
  collectFinished(deps, 'builder', () => true);
  expect(existsSync(review)).toBe(false);
  expect(existsSync(second)).toBe(false);
  expect(owners(t.home).find((one) => one.issue === '1')?.waiting).toBe(
    'a process has it open',
  );
  const oldRoot = process.env.FACTORY_SCRATCH;
  try {
    process.env.FACTORY_SCRATCH = first;
    expect(scratchStatus(t.home).join('\n')).toContain('1 waiting');
    expect(scratchStatus(t.home).join('\n')).toContain('a process has it open');
  } finally {
    if (oldRoot === undefined) delete process.env.FACTORY_SCRATCH;
    else process.env.FACTORY_SCRATCH = oldRoot;
  }
  t.world.open.length = 0;
  collectFinished(deps, 'builder', () => true);
  expect(existsSync(first)).toBe(false);
  expect(readFileSync(join(lead, 'notes'), 'utf8')).toBe('keep');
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
    'bare repository',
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
    startWithScratch(t.home, { ...spec, ...more }, { issue: '1' }, (actual) => {
      expect(actual.env?.TMPDIR).toBe(actual.env?.FACTORY_SCRATCH);
      // A second record operation can run while the daemon starts the session.
      withLock(join(t.home, 'session-scratch.lock'), () => {}, {
        timeoutMs: 1,
      });
      return { id };
    });
  launch('first');
  const row = owners(t.home)[0]!;
  const path = join(t.root, row.name);
  return { ...t, launch, row, path, spec, marker: join(path, SESSION_MARKER) };
}

test('ownership is scoped to project and issue, and late starts transfer a private workspace only once', () => {
  const t = scratchCase();
  t.launch('second', { labels: { team: 'two' } });
  const bad = join(t.home, 'session-scratch', t.row.name + '.json');
  const text = readFileSync(bad, 'utf8');
  for (const [key, value] of Object.entries({
    root: 'relative',
    inode: '?',
    project: null,
    role: false,
    sessions: [null],
    hosts: [{}],
  })) {
    writeFileSync(bad, JSON.stringify({ ...t.row, [key]: value }));
    expect(() => owners(t.home)).toThrow('Invalid scratch ownership');
  }
  writeFileSync(bad, text);
  expect(owners(t.home).map((one) => one.name)).toHaveLength(2);
  expect(owners(t.home).find((one) => one.project === 'two')!.name).not.toBe(
    t.row.name,
  );
  expect(() =>
    startWithScratch(t.home, t.spec, { issue: '1' }, () => {
      throw new RuntimeError('refused', { reason: 'invalid-shape' });
    }),
  ).toThrow('refused');
  expect(
    owners(t.home).find((one) => one.project === 'one')!.pending,
  ).toBeUndefined();
  const folder = join(t.base, 'late');
  startWithScratch(
    t.home,
    { ...t.spec, workspace: { folder } },
    { issue: '1' },
    () => ({}),
  );
  adoptScratch(t.home, 'other', 'wrong');
  expect(owners(t.home).find((one) => one.project === 'one')!.pending).toBe(
    folder,
  );
  adoptScratch(t.home, folder, 'late');
  adoptScratch(t.home, folder, 'duplicate');
  const late = owners(t.home).find((one) => one.project === 'one')!;
  expect(late.sessions).toEqual(['first', 'late']);
  expect(late.pending).toBeUndefined();
  startWithScratch(t.home, t.spec, { issue: '1' }, () => ({}));
  adoptScratch(t.home, 'own');
  expect(
    owners(t.home).find((one) => one.project === 'one')!.pending,
  ).toBeUndefined();
});

test('only a private, marked task folder can pass ownership checks', () => {
  const t = scratchCase();
  expect(
    rootFault(t.path, { uid: process.getuid!(), home: homedir() }),
  ).toContain('session');
  expect(installationScratch(t.path)).toBe(t.root);
  expect(removeScratch({ ...t.row, inode: '0:0' }, () => null)).toBe(
    'ownership changed',
  );
  expect(() => t.launch('root', { env: { FACTORY_SCRATCH: t.base } })).toThrow(
    'Scratch root changed',
  );
  chmodSync(t.path, 0o755);
  expect(() => t.launch('mode')).toThrow('Unsafe');
  chmodSync(t.path, 0o700);
  rmSync(t.marker);
  expect(removeScratch(t.row, () => null)).toBe('ownership changed');
  symlinkSync(join(t.base, 'gone'), t.marker);
  expect(installationScratch(t.path)).toBe(t.path);
  expect(() => t.launch('marker')).toThrow('ownership changed');
  expect(removeScratch(t.row, () => null)).toBe('ownership changed');
  rmSync(t.marker);
  writeFileSync(t.marker, t.row.name);
  expect(
    removeScratch(t.row, () => {
      renameSync(t.path, t.path + '.saved');
      mkdirSync(t.path, { mode: 0o700 });
      return null;
    }),
  ).toBe('folder changed');
  expect(() => t.launch('inode')).toThrow('Session scratch changed');
  mkdirSync(join(t.root, 'review-old'), { mode: 0o700 });
  writeFileSync(join(t.root, 'review-old', 'notes'), 'keep');
  expect(() =>
    startWithScratch(t.home, t.spec, { review: 'old' }, () => ({
      id: 'review',
    })),
  ).toThrow('not empty');
});

test('daily sweep reserves session children with broken links and handles ordinary scratch normally', () => {
  const t = scratchCase();
  rmSync(t.marker);
  symlinkSync(join(t.home, 'gone'), t.marker);
  const old = t.folder('ordinary');
  t.twice();
  expect(existsSync(t.path)).toBe(true);
  expect(existsSync(old)).toBe(false);
  const prior = process.env.FACTORY_SCRATCH;
  try {
    process.env.FACTORY_SCRATCH = join(t.home, 'untrusted');
    mkdirSync(process.env.FACTORY_SCRATCH);
    expect(scratchStatus(t.home)[0]).toContain('size unavailable');
  } finally {
    if (prior === undefined) delete process.env.FACTORY_SCRATCH;
    else process.env.FACTORY_SCRATCH = prior;
  }
});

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

test('archive checks refresh per candidate and remain fenced during slow inspection', () => {
  const t = scratchCase();
  t.launch('second', { labels: { team: 'two' } });
  const rows = owners(t.home);
  const second = rows[1]!;
  const path = join(t.root, second.name);
  const archived = rows
    .flatMap((row) => row.sessions)
    .map((id) => ({
      id,
      status: 'closed',
      archivedAt: new Date().toISOString(),
    }));
  let reads = 0;
  const deps = t.inputs();
  deps.runtime = {
    list: ({ includeArchived }: { includeArchived?: boolean }) => {
      if (includeArchived) return archived;
      reads++;
      if (reads === 2) {
        withLock(join(t.home, 'session-scratch.lock'), () => {}, {
          timeoutMs: 1,
        });
        expect(() =>
          t.launch('racing', { labels: { team: rows[0]!.project } }),
        ).toThrow('busy');
        t.world.open.push(join(path, 'later'));
      }
      return [{ id: LIVE, status: 'idle' }];
    },
  } as SweepDeps['runtime'];
  collectFinished(deps, 'builder', () => true);
  expect(existsSync(join(t.root, rows[0]!.name))).toBe(false);
  expect(existsSync(path)).toBe(true);
  expect(owners(t.home)[0]!.waiting).toContain('open');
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
          scratch: present ? [{ path: remotePath, newest: 1 }] : [],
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
  expect(owners(t.home)).toEqual([]);
});

test('reopen recovers a dead removal fence, even when sweeping has been switched off', () => {
  const t = archivedCase();
  saveOwner(t.home, { ...t.row, deleting: 'claim' });
  writeFileSync(join(t.home, 'scratch-sweep.off'), 'pause');
  collectFinished(t.deps, 'builder', () => false);
  t.launch('resumed');
  expect(owners(t.home)[0]?.sessions).toEqual(['first', 'resumed']);
  expect(owners(t.home)[0]?.deleting).toBeUndefined();
  expect(owners(t.home)[0]?.name).toBe(t.row.name);
  saveOwner(t.home, { ...owners(t.home)[0]!, deleting: 'after-remove' });
  rmSync(t.path, { recursive: true });
  t.launch('recovered');
  expect(existsSync(t.path)).toBe(true);
  expect(owners(t.home)[0]?.sessions).toContain('recovered');
});

test('one busy retirement cannot block the next task', () => {
  const t = archivedCase();
  t.launch('second', { labels: { team: 'other' } });
  const [busy, ready] = owners(t.home);
  withLock(join(t.home, busy!.name + '.retire.lock'), () => {
    collectFinished(t.deps, 'builder', () => true);
    expect(existsSync(join(t.root, busy!.name))).toBe(true);
    expect(existsSync(join(t.root, ready!.name))).toBe(false);
  });
});

test('two starts sharing a local workspace settle only their own named launch', () => {
  const t = scratchCase();
  const all = { ...t.spec, workspace: { folder: t.base } };
  startWithScratch(t.home, all, {}, () => {
    startWithScratch(t.home, all, {}, () => ({ id: 'inside' }));
    return { id: 'outside' };
  });
  const rows = owners(t.home).filter((one) => !one.issue);
  expect(rows).toHaveLength(2);
  expect(rows.every((one) => !one.pending)).toBe(true);
  expect(rows.map((one) => one.sessions[0]).sort()).toEqual([
    'inside',
    'outside',
  ]);
});
