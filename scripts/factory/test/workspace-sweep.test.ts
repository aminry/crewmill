import { pressurePass } from '../disk-sweep.ts';
import {
  changeWorktreeLock,
  DAY,
  lockEnd,
  installationCheckouts,
  outsideBatch,
} from '../worktree-policy.ts';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { sweepReport, sweepLines } from '../sweep-report.ts';
import { describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import type { Roster } from '../product.ts';
import { realRunner, type Runner } from '../runner.ts';
import type { AgentRuntime } from '../runtime/runtime.ts';
import { MARKER, MARKER_TEXT } from '../scratch.ts';
import {
  AGENT_IDLE_MS,
  expandHome,
  LISTING_GOOD_MS,
  parseLsof,
  parseWorktrees,
  PASS_EVERY_MS,
  QUICK_EVERY_MS,
  QUICK_LISTING_GOOD_MS,
  readWorkspaceSweepWaiting,
  waitingReason,
  workspaceChecks,
  workspaceSweep,
  WORKTREE_UNCHANGED_MS,
  type WorkspaceSweepDeps,
} from '../workspace-sweep.ts';
import { PRODUCT, PROJECT, PRODUCT_REPO } from '../project.ts';

// 72 h ahead of wall clock so real `ctimeMs` of freshly created test files is
// older than the 48 h cutoff while `utimesSync` still controls `mtimeMs`.
const BASE_TIME = Date.now() + 72 * 3_600_000;
const OLD_TIME = BASE_TIME - WORKTREE_UNCHANGED_MS - 3_600_000;
const RECENT_TIME = BASE_TIME - 3_600_000;
const LEAD_ID = '9cf01db2-b5de-49f5-8044-3d6fb5e0b665';
const PLATFORM_ID = '401efc3d-445b-462e-a295-0b767cde198b';
const BACKEND_B_ID = '9d026cf4-639b-4b0d-ac47-998d6d418472';
const ROSTER: Roster = {
  lead: LEAD_ID,
  platform: PLATFORM_ID,
  backendB: BACKEND_B_ID,
};

function gitRun(cwd: string, args: string[]): string {
  const res = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  if (res.status !== 0)
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

/** Recursively backdate a directory and its contents (including gitdir) so it ages past 48 h. */
function setTreeTimes(root: string, ms: number) {
  const sec = ms / 1000;
  const walk = (dir: string) => {
    const stat = lstatSync(dir);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      const entries = spawnSync('ls', ['-A', dir], { encoding: 'utf8' })
        .stdout.split('\n')
        .filter(Boolean);
      for (const name of entries) walk(join(dir, name));
    }
    utimesSync(dir, sec, sec);
  };
  walk(root);
}

interface MockWorkspace {
  workspaceId: string;
  project?: string;
  name?: string;
  isolation?: string;
  cwd: string;
  background?: boolean;
}

/** A process as the fake lsof and ps show it. */
interface MockProcess {
  pid: number;
  ppid: number;
  uid: number;
  command: string;
  cwd: string;
  start: string;
  files?: string[];
  ignoresTerm?: boolean;
}

interface MockAgent {
  id: string;
  status: string;
  cwd?: string;
  createdAt?: string | null;
  updatedAt?: string | null;
  lastUserMessageAt?: string | null;
  archivedAt?: string | null;
  labels?: Record<string, string>;
  workspaceId?: string | null;
}

function makeFixture() {
  const base = realpathSync(testTempDir('workspace-sweep-'));
  const home = join(base, 'home');
  const factoryHome = join(home, '.local', 'share', 'old-factory');
  const scratchRoot = join(home, '.cache', 'shop-scratch');
  const paseoWorktrees = join(home, PRODUCT.paseoWorktrees);
  const productCheckout = join(home, PRODUCT.checkout);
  const bareOrigin = join(base, 'origin.git');
  const cwd = join(base, 'runner-cwd');

  for (const dir of [
    factoryHome,
    scratchRoot,
    paseoWorktrees,
    productCheckout,
    bareOrigin,
    cwd,
  ])
    mkdirSync(dir, { recursive: true });
  chmodSync(scratchRoot, 0o700);
  chmodSync(paseoWorktrees, 0o700);
  writeFileSync(join(scratchRoot, MARKER), MARKER_TEXT);

  // Real git repo with a local bare `origin` remote.
  gitRun(bareOrigin, ['init', '--bare', '-q']);
  gitRun(productCheckout, ['init', '-q', '-b', 'main']);
  gitRun(productCheckout, ['config', 'user.email', 'test@example.com']);
  gitRun(productCheckout, ['config', 'user.name', 'Test']);
  gitRun(productCheckout, ['remote', 'add', 'origin', bareOrigin]);
  writeFileSync(join(productCheckout, '.gitignore'), 'node_modules/\n');
  writeFileSync(join(productCheckout, 'README.md'), 'hello\n');
  gitRun(productCheckout, ['add', '.gitignore', 'README.md']);
  gitRun(productCheckout, ['commit', '-qm', 'init']);
  gitRun(productCheckout, ['push', '-q', '-u', 'origin', 'main']);

  let nowMs = BASE_TIME;
  const workspaces: MockWorkspace[] = [
    {
      workspaceId: 'wks_lead',
      project: PRODUCT.paseoProject,
      name: 'Acme Shop',
      isolation: 'local',
      cwd: productCheckout,
      background: false,
    },
    {
      workspaceId: 'wks_other_project',
      project: 'blog',
      name: 'Blog',
      isolation: 'worktree',
      cwd: join(home, '.paseo', 'worktrees', 'other123', 'post'),
      background: false,
    },
  ];
  const agents: MockAgent[] = [
    {
      id: LEAD_ID,
      status: 'idle',
      cwd: `~/${PRODUCT.checkout}`,
      createdAt: new Date(OLD_TIME).toISOString(),
      updatedAt: new Date(RECENT_TIME).toISOString(),
      archivedAt: null,
      labels: { team: PROJECT.team, role: 'lead' },
      workspaceId: 'wks_lead',
    },
  ];
  let openPaths: string[] = [cwd];
  const processes: MockProcess[] = [];
  const killCalls: string[][] = [];
  /** When the fake Paseo removes a clean worktree on archive, as Paseo 0.19.2 does with the last record on it. */
  let archiveRemoves: 'never' | 'last' | 'first' = 'never';
  const prBySha = new Map<string, unknown[]>();
  let ghFails = false;
  const archivedCalls: string[][] = [];
  const removeCalls: string[][] = [];
  const logs: string[] = [];
  const told: string[] = [];
  let onBeforeSecondGather: (() => void) | null = null;
  let gatherCount = 0;

  const addWorktree = (
    path: string,
    branch: string,
    options: {
      push?: boolean;
      extraCommit?: boolean;
      lock?: boolean;
      ageMs?: number;
      dirtyTracked?: boolean;
      untracked?: boolean;
      ignoredNodeModules?: boolean;
    } = {},
  ) => {
    mkdirSync(join(path, '..'), { recursive: true });
    gitRun(productCheckout, ['worktree', 'add', '-q', '-b', branch, path]);
    if (options.extraCommit) {
      writeFileSync(join(path, 'change.txt'), `${branch}\n`);
      gitRun(path, ['add', 'change.txt']);
      gitRun(path, ['commit', '-qm', `commit ${branch}`]);
    }
    if (options.push) {
      gitRun(path, ['push', '-q', 'origin', branch]);
    }
    const head = gitRun(path, ['rev-parse', 'HEAD']);
    if (options.dirtyTracked) {
      writeFileSync(join(path, 'README.md'), 'modified\n');
    }
    if (options.untracked) {
      writeFileSync(join(path, 'notes.txt'), 'untracked\n');
    }
    if (options.ignoredNodeModules) {
      mkdirSync(join(path, 'node_modules', 'pkg'), { recursive: true });
      writeFileSync(join(path, 'node_modules', 'pkg', 'index.js'), 'x\n');
      writeFileSync(join(path, 'node_modules', '.modules.yaml'), 'v: 1\n');
    }
    if (options.lock) {
      gitRun(productCheckout, ['worktree', 'lock', path]);
    }
    const gitDir = gitRun(path, ['rev-parse', '--git-dir']);
    const age = options.ageMs ?? OLD_TIME;
    setTreeTimes(path, age);
    setTreeTimes(gitDir, age);
    return { path, head, gitDir };
  };

  const run: Runner = (command, args) => {
    if (command === 'paseo') {
      if (args[0] === 'workspace' && args[1] === 'ls') {
        gatherCount += 1;
        if (gatherCount === 2 && onBeforeSecondGather) onBeforeSecondGather();
        return {
          code: 0,
          stdout: JSON.stringify(workspaces),
          stderr: '',
        };
      }
      if (args[0] === 'ls') {
        return {
          code: 0,
          stdout: JSON.stringify(agents),
          stderr: '',
        };
      }
      if (args[0] === 'workspace' && args[1] === 'archive') {
        archivedCalls.push(args);
        const id = args[2];
        const idx = workspaces.findIndex((w) => w.workspaceId === id);
        if (idx < 0) return { code: 1, stdout: '', stderr: 'not found' };
        const [gone] = workspaces.splice(idx, 1);
        // Paseo resolves a record's folder to the worktree it is in.
        const top = existsSync(gone!.cwd)
          ? spawnSync(
              'git',
              ['-C', gone!.cwd, 'rev-parse', '--show-toplevel'],
              {
                encoding: 'utf8',
              },
            ).stdout.trim()
          : '';
        const folder = top || gone!.cwd;
        const referenced = workspaces.some(
          (w) =>
            w.cwd === folder ||
            w.cwd.startsWith(`${folder}/`) ||
            folder.startsWith(`${w.cwd}/`),
        );
        if (
          existsSync(folder) &&
          (archiveRemoves === 'first' ||
            (archiveRemoves === 'last' && !referenced))
        )
          realRunner('git', [
            '-C',
            productCheckout,
            'worktree',
            'remove',
            '--',
            folder,
          ]);
        return { code: 0, stdout: '', stderr: '' };
      }
    }
    if (command === 'lsof') {
      const lines = openPaths.map((p) => `n${p}`);
      for (const one of processes) {
        lines.push(
          `p${one.pid}`,
          `R${one.ppid}`,
          `c${one.command}`,
          `u${one.uid}`,
          'fcwd',
          `n${one.cwd}`,
        );
        (one.files ?? []).forEach((file, index) =>
          lines.push(`f${index + 3}r`, `n${file}`),
        );
      }
      return { code: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
    }
    if (command === 'ps') {
      const wanted = (args.at(-1) ?? '').split(',').map(Number);
      return {
        code: 0,
        stdout: processes
          .filter((one) => wanted.includes(one.pid))
          .map((one) => `${one.pid} ${one.start}\n`)
          .join(''),
        stderr: '',
      };
    }
    if (command === 'kill') {
      killCalls.push(args);
      const pid = Number(args.at(-1));
      const idx = processes.findIndex((one) => one.pid === pid);
      if (idx < 0) return { code: 1, stdout: '', stderr: 'no such process' };
      if (!processes[idx]!.ignoresTerm) processes.splice(idx, 1);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (command === 'gh') {
      if (ghFails) return { code: 1, stdout: '', stderr: 'rate limit' };
      const endpoint = args[1] ?? '';
      const match = /\/commits\/([0-9a-f]{40})\/pulls\?per_page=100$/.exec(
        endpoint,
      );
      if (!match) return { code: 1, stdout: '', stderr: 'bad endpoint' };
      const sha = match[1]!;
      return {
        code: 0,
        stdout: JSON.stringify(prBySha.get(sha) ?? []),
        stderr: '',
      };
    }
    if (command === 'git') {
      if (args.includes('worktree') && args.includes('remove')) {
        removeCalls.push(args);
      }
      return realRunner(command, args);
    }
    return { code: 1, stdout: '', stderr: `unexpected ${command}` };
  };

  const deps = (
    overrides: Partial<WorkspaceSweepDeps> = {},
  ): WorkspaceSweepDeps => ({
    paths: {
      root: factoryHome,
      log: join(factoryHome, 'events.jsonl'),
      lock: join(factoryHome, 'lock'),
      state: join(factoryHome, 'state.json'),
    },
    run,
    now: () => new Date(nowMs),
    mode: 'on',
    scratchRoot,
    paseoWorktrees,
    productCheckout,
    home,
    repo: productCheckout,
    repoSlug: PRODUCT_REPO,
    roster: () => ROSTER,
    cwd,
    uid: process.getuid!(),
    lstat: (path) => lstatSync(path),
    out: (line) => logs.push(line),
    tell: (message) => {
      told.push(message);
      return true;
    },
    ...overrides,
  });

  return {
    base,
    home,
    factoryHome,
    scratchRoot,
    paseoWorktrees,
    productCheckout,
    cwd,
    workspaces,
    agents,
    prBySha,
    processes,
    killCalls,
    archivedCalls,
    removeCalls,
    logs,
    told,
    addWorktree,
    deps,
    advance: (ms: number) => {
      nowMs += ms;
    },
    setOpenPaths: (paths: string[]) => {
      openPaths = paths;
    },
    setArchiveRemoves: (value: 'never' | 'last' | 'first') => {
      archiveRemoves = value;
    },
    setGhFails: (value: boolean) => {
      ghFails = value;
    },
    setBeforeSecondGather: (fn: (() => void) | null) => {
      onBeforeSecondGather = fn;
      gatherCount = 0;
    },
  };
}

describe('helpers', () => {
  test('expandHome expands leading tilde without touching other paths', () => {
    expect(expandHome('~', '/fixture/alex')).toBe('/fixture/alex');
    expect(expandHome('~/repo/shop', '/fixture/alex')).toBe(
      '/fixture/alex/repo/shop',
    );
    expect(expandHome('/abs/path', '/fixture/alex')).toBe('/abs/path');
  });

  test('parseWorktrees marks main, locked, bare and prunable entries', () => {
    const parsed = parseWorktrees(
      [
        'worktree /repo/main',
        'HEAD 1111111111111111111111111111111111111111',
        'branch refs/heads/main',
        '',
        'worktree /scratch/wt-locked',
        'HEAD 2222222222222222222222222222222222222222',
        'detached',
        'locked in use by alpha designer',
        '',
        'worktree /scratch/wt-prunable',
        'HEAD 3333333333333333333333333333333333333333',
        'prunable gitdir file points to non-existent location',
        '',
      ].join('\n'),
    );
    expect(parsed).toEqual([
      {
        path: '/repo/main',
        head: '1111111111111111111111111111111111111111',
        branch: 'refs/heads/main',
        locked: false,
        bare: false,
        prunable: false,
        main: true,
      },
      {
        path: '/scratch/wt-locked',
        head: '2222222222222222222222222222222222222222',
        locked: true,
        lockReason: 'in use by alpha designer',
        bare: false,
        prunable: false,
        main: false,
      },
      {
        path: '/scratch/wt-prunable',
        head: '3333333333333333333333333333333333333333',
        locked: false,
        bare: false,
        prunable: true,
        main: false,
      },
    ]);
  });
});

test('an early daily inspection keeps the original dry day and does not stop or archive anything', () => {
  const f = makeFixture();
  const worktree = addPaseoWorktree(f, 'dry-day');
  addFinished(f, 'wks_first', worktree.path);
  const second = addPaseoWorktree(f, 'dry-server');
  addFinished(f, 'wks_server', second.path);
  strayServer(f, second.path);
  expect(workspaceSweep(f.deps())).toBe('dry');
  const first = readState(f);
  expect(first.listedWorkspaces).toHaveProperty('wks_first');
  expect(Object.keys(first.listedStops as object)).toHaveLength(2);
  f.advance(3600000);
  expect(workspaceSweep(f.deps({ early: true }))).toBe('dry');
  expect(readState(f).armed).not.toBe(true);
  expect(readState(f).listedAt).toBe(first.listedAt);
  expect(readState(f).listedWorkspaces).toEqual(first.listedWorkspaces);
  expect(readState(f).listedStops).toEqual(first.listedStops);
  expect(f.archivedCalls).toEqual([]);
  expect(f.killCalls).toEqual([]);
  expect(f.removeCalls).toEqual([]);
  expect(existsSync(worktree.path)).toBe(true);
  f.advance(PASS_EVERY_MS - 3600000);
  expect(workspaceSweep(f.deps())).toBe('swept');
  expect(readState(f).armed).toBe(true);
  expect(f.archivedCalls).toEqual([['workspace', 'archive', 'wks_first']]);
  expect(f.killCalls).toEqual([
    ['-TERM', '7001'],
    ['-TERM', '7002'],
  ]);
});

test('disk pressure advances the full workspace pass once within the hourly and daily waits', () => {
  const f = makeFixture();
  const tick = (free: number) => {
    const deps = f.deps();
    return pressurePass(
      f.factoryHome,
      'workspace',
      deps,
      (options) => workspaceSweep({ ...deps, ...options }),
      free,
    );
  };
  expect(tick(50)).toBe('dry');
  f.advance(PASS_EVERY_MS);
  expect(tick(50)).toBe('swept');
  f.advance(10 * 60000);
  expect(tick(12)).toBe('waiting');
  expect(tick(11)).toBe('swept');
  expect(tick(9)).toBe('waiting');
  f.advance(4 * 3600000);
  expect(tick(9)).toBe('swept');
});

describe('pass lifecycle, stop file and fail-closed evidence', () => {
  test('mode off and workspace-sweep.off do nothing, and interval gates repeat ticks', () => {
    const f = makeFixture();
    expect(workspaceSweep(f.deps({ mode: 'off' }))).toBe('off');
    expect(f.logs).toEqual([]);

    writeFileSync(join(f.factoryHome, 'workspace-sweep.off'), '');
    expect(workspaceSweep(f.deps())).toBe('off');
    expect(f.logs.join('\n')).toContain('workspace-sweep.off is there');
    // Second tick within 24 h waits.
    expect(workspaceSweep(f.deps())).toBe('waiting');
    expect(f.told).toEqual([]);
  });

  test("on the standalone runtime runs that runtime's own pass, never Paseo's", () => {
    const f = makeFixture();
    const calls: string[] = [];
    const standalone = {
      kind: 'standalone',
      workspace: {
        list: () => {
          calls.push('workspace list');
          return [];
        },
        archive: (id: string) => calls.push(`archive ${id}`),
      },
      list: () => {
        calls.push('list');
        return [];
      },
    } as unknown as AgentRuntime;
    // Its pass reads the runtime's records in the installation home, which
    // has none here, not the runtime's listing: it refuses, fail-closed.
    expect(workspaceSweep(f.deps({ runtime: standalone }))).toBe('refused');
    expect(f.logs.join('\n')).toContain(
      'the lead session was not found among the standalone sessions',
    );
    expect(calls).toEqual([]);
    expect(f.archivedCalls).toEqual([]);
    expect(f.told).toEqual([]);
    expect(existsSync(join(f.factoryHome, 'workspace-sweep.json'))).toBe(false);
  });

  test('refuses corrupt state file, invalid repo slug, and bad roots', () => {
    const f = makeFixture();
    writeFileSync(join(f.factoryHome, 'workspace-sweep.json'), '{not-json');
    expect(workspaceSweep(f.deps())).toBe('refused');
    expect(f.logs.join('\n')).toContain(
      'workspace-sweep.json could not be read',
    );
    // Valid JSON that is not an object (W4).
    writeFileSync(join(f.factoryHome, 'workspace-sweep.json'), '[]');
    expect(workspaceSweep(f.deps())).toBe('refused');

    rmSync(join(f.factoryHome, 'workspace-sweep.json'));
    for (const badSlug of [
      'bad slug/../../x',
      './Shop',
      '../Shop',
      'acme/.',
      'acme/..',
      'acme/a/b',
    ]) {
      expect(workspaceSweep(f.deps({ repoSlug: badSlug }))).toBe('refused');
    }

    // Bad paseoWorktrees paths: trailing slash, SHARED, ancestor of productCheckout, ~/.paseo/worktrees.
    expect(
      workspaceSweep(f.deps({ paseoWorktrees: `${f.paseoWorktrees}/` })),
    ).toBe('refused');
    expect(workspaceSweep(f.deps({ paseoWorktrees: '/tmp' }))).toBe('refused');
    expect(
      workspaceSweep(f.deps({ paseoWorktrees: join(f.home, 'repo') })),
    ).toBe('refused');
    expect(
      workspaceSweep(
        f.deps({ paseoWorktrees: join(f.home, '.paseo', 'worktrees') }),
      ),
    ).toBe('refused');

    // scratchRoot overlapping productCheckout or paths.root is refused even with a valid marker.
    const markedInFactory = join(f.factoryHome, 'marked-scratch');
    mkdirSync(markedInFactory, { mode: 0o700 });
    chmodSync(markedInFactory, 0o700);
    writeFileSync(join(markedInFactory, MARKER), MARKER_TEXT);
    expect(workspaceSweep(f.deps({ scratchRoot: markedInFactory }))).toBe(
      'refused',
    );
    expect(f.logs.at(-1)).toContain('overlaps a protected folder');
    expect(workspaceSweep(f.deps({ scratchRoot: join(f.home, 'repo') }))).toBe(
      'refused',
    );

    // Group-writable paseoWorktrees is refused.
    chmodSync(f.paseoWorktrees, 0o775);
    expect(workspaceSweep(f.deps())).toBe('refused');
    chmodSync(f.paseoWorktrees, 0o700);

    // Unmarked scratch root is refused.
    rmSync(join(f.scratchRoot, MARKER));
    expect(workspaceSweep(f.deps())).toBe('refused');

    // Symlinked Paseo worktrees root (including a dangling symlink) is refused.
    writeFileSync(join(f.scratchRoot, MARKER), MARKER_TEXT);
    const target = join(f.base, 'real-wt');
    mkdirSync(target);
    rmSync(f.paseoWorktrees, { recursive: true, force: true });
    symlinkSync(target, f.paseoWorktrees);
    expect(workspaceSweep(f.deps())).toBe('refused');

    rmSync(f.paseoWorktrees, { force: true });
    symlinkSync(join(f.base, 'does-not-exist'), f.paseoWorktrees);
    expect(workspaceSweep(f.deps())).toBe('refused');
  });

  test.each([
    [
      'workspace list non-zero',
      (cmd: string, args: string[]) =>
        cmd === 'paseo' && args[0] === 'workspace',
      () => ({ code: 1, stdout: '', stderr: 'down' }),
      'workspace list could not be read',
    ],
    [
      'workspace list empty',
      (cmd: string, args: string[]) =>
        cmd === 'paseo' && args[0] === 'workspace',
      () => ({ code: 0, stdout: '[]', stderr: '' }),
      'workspace list could not be read',
    ],
    [
      'session list non-zero',
      (cmd: string, args: string[]) => cmd === 'paseo' && args[0] === 'ls',
      () => ({ code: 1, stdout: '', stderr: 'down' }),
      'session list could not be read',
    ],
    [
      'session list with only archived sessions',
      (cmd: string, args: string[]) => cmd === 'paseo' && args[0] === 'ls',
      () => ({
        code: 0,
        stdout: JSON.stringify([
          { id: LEAD_ID, status: 'closed', archivedAt: '2026-12-01T00:00:00Z' },
        ]),
        stderr: '',
      }),
      'no live sessions',
    ],
    [
      'lsof missing cwd',
      (cmd: string) => cmd === 'lsof',
      () => ({ code: 0, stdout: 'n/somewhere/else\n', stderr: '' }),
      'open files could not be read',
    ],
    [
      'lsof Error stderr',
      (cmd: string) => cmd === 'lsof',
      () => ({ code: 1, stdout: '', stderr: 'Error: failed' }),
      'open files could not be read',
    ],
    [
      'git worktree list non-zero',
      (cmd: string, args: string[]) => cmd === 'git' && args.includes('list'),
      () => ({ code: 128, stdout: '', stderr: 'fatal' }),
      'git worktrees could not be read',
    ],
  ])(
    'refuses whole pass on unreadable evidence (%s)',
    (_, match, fake, expected) => {
      const f = makeFixture();
      const baseDeps = f.deps();
      const result = workspaceSweep(
        f.deps({
          run: (cmd, args) =>
            match(cmd, args) ? fake() : baseDeps.run(cmd, args),
        }),
      );
      expect(result).toBe('refused');
      expect(f.logs.join('\n')).toContain(expected);
      expect(f.archivedCalls).toEqual([]);
      expect(f.removeCalls).toEqual([]);
      expect(f.told).toEqual([]);
    },
  );

  test('refuses when roster is unreadable, lacks lead, or lead session is missing from Paseo', () => {
    const f = makeFixture();
    expect(workspaceSweep(f.deps({ roster: () => null }))).toBe('refused');
    expect(workspaceSweep(f.deps({ roster: () => ({ lead: '' }) }))).toBe(
      'refused',
    );
    expect(
      workspaceSweep(
        f.deps({
          roster: () => ({ lead: '00000000-0000-0000-0000-000000000000' }),
        }),
      ),
    ).toBe('refused');
    expect(f.logs.join('\n')).toContain('lead session was not found in Paseo');
  });
});

describe('Paseo workspace sweep rules', () => {
  test('archives eligible Shop workspaces on pass 2 (never --force) and keeps protected ones', () => {
    const f = makeFixture();
    // 1. Eligible: no non-archived agents (only archived).
    f.workspaces.push({
      workspaceId: 'wks_empty_done',
      project: PRODUCT.paseoProject,
      name: 'Retired task',
      isolation: 'worktree',
      cwd: join(f.paseoWorktrees, 'retired-task'),
    });
    f.agents.push({
      id: 'aaaa1111-1111-1111-1111-111111111111',
      status: 'closed',
      cwd: `~/${PRODUCT.paseoWorktrees}/retired-task`,
      archivedAt: new Date(OLD_TIME).toISOString(),
      updatedAt: new Date(OLD_TIME).toISOString(),
      labels: { role: 'platform' },
      workspaceId: 'wks_empty_done',
    });

    // 2. Eligible: non-roster closed 24 h+ agent (alpha-pages).
    f.workspaces.push({
      workspaceId: 'wks_closed_old',
      project: PRODUCT.paseoProject,
      name: 'Old alpha seat',
      isolation: 'worktree',
      cwd: join(f.paseoWorktrees, 'old-alpha'),
    });
    f.agents.push({
      id: 'bbbb2222-2222-2222-2222-222222222222',
      status: 'closed',
      cwd: `~/${PRODUCT.paseoWorktrees}/old-alpha`,
      archivedAt: null,
      updatedAt: new Date(BASE_TIME - AGENT_IDLE_MS - 60_000).toISOString(),
      labels: { role: 'alpha-pages' },
      workspaceId: 'wks_closed_old',
    });

    // 3. Protected: closed 24 h+ BUT roster role label (`backend-b`).
    f.workspaces.push({
      workspaceId: 'wks_roster_closed',
      project: PRODUCT.paseoProject,
      name: 'SHOP backend-b',
      isolation: 'worktree',
      cwd: join(f.paseoWorktrees, 'shop-backend-b'),
    });
    f.agents.push({
      id: 'cccc3333-3333-3333-3333-333333333333',
      status: 'closed',
      cwd: `~/${PRODUCT.paseoWorktrees}/shop-backend-b`,
      archivedAt: null,
      updatedAt: new Date(OLD_TIME).toISOString(),
      labels: { role: 'backend-b' },
      workspaceId: 'wks_roster_closed',
    });

    // 4. Protected: purpose=owner-brainstorm even when archived.
    f.workspaces.push({
      workspaceId: 'wks_brainstorm',
      project: PRODUCT.paseoProject,
      name: 'Owner brainstorm',
      isolation: 'worktree',
      cwd: join(f.paseoWorktrees, 'owner-brainstorm'),
    });
    f.agents.push({
      id: 'dddd4444-4444-4444-4444-444444444444',
      status: 'closed',
      cwd: `~/${PRODUCT.paseoWorktrees}/owner-brainstorm`,
      archivedAt: new Date(OLD_TIME).toISOString(),
      updatedAt: new Date(OLD_TIME).toISOString(),
      labels: { purpose: 'owner-brainstorm' },
      workspaceId: 'wks_brainstorm',
    });

    // 5. Protected: non-roster closed < 24 h ago.
    f.workspaces.push({
      workspaceId: 'wks_closed_recent',
      project: PRODUCT.paseoProject,
      name: 'Recent devin',
      isolation: 'worktree',
      cwd: join(f.paseoWorktrees, 'recent-devin'),
    });
    f.agents.push({
      id: 'eeee5555-5555-5555-5555-555555555555',
      status: 'closed',
      cwd: `~/${PRODUCT.paseoWorktrees}/recent-devin`,
      archivedAt: null,
      updatedAt: new Date(BASE_TIME - AGENT_IDLE_MS + 60_000).toISOString(),
      labels: { role: 'devin' },
      workspaceId: 'wks_closed_recent',
    });

    // 6. Protected: running non-roster agent.
    f.workspaces.push({
      workspaceId: 'wks_running',
      project: PRODUCT.paseoProject,
      name: 'Active alpha',
      isolation: 'worktree',
      cwd: join(f.paseoWorktrees, 'active-alpha'),
    });
    f.agents.push({
      id: 'ffff6666-6666-6666-6666-666666666666',
      status: 'running',
      cwd: `~/${PRODUCT.paseoWorktrees}/active-alpha`,
      archivedAt: null,
      updatedAt: new Date(OLD_TIME).toISOString(),
      labels: { role: 'alpha-site' },
      workspaceId: 'wks_running',
    });

    // 7. Protected: invalid workspace ID (option injection).
    f.workspaces.push({
      workspaceId: '--force',
      project: PRODUCT.paseoProject,
      name: 'Bad id',
      isolation: 'worktree',
      cwd: join(f.paseoWorktrees, 'bad-id'),
    });

    // 8. Ignored: cwd under paseoWorktrees but wrong project (R4).
    f.workspaces.push({
      workspaceId: 'wks_wrong_project',
      project: 'other-project',
      name: 'Other project',
      isolation: 'worktree',
      cwd: join(f.paseoWorktrees, 'wrong-project'),
    });

    // Pass 1: dry even in mode 'on'.
    expect(workspaceSweep(f.deps({ mode: 'on' }))).toBe('dry');
    expect(f.archivedCalls).toEqual([]);
    expect(f.told).toEqual([]);
    expect(f.logs.join('\n')).toContain(
      'would archive workspace wks_empty_done',
    );
    expect(f.logs.join('\n')).toContain(
      'would archive workspace wks_closed_old',
    );
    expect(f.logs.join('\n')).toContain(
      'kept workspace wks_lead ("Acme Shop"): the lead\'s workspace',
    );
    expect(f.logs.join('\n')).toContain(
      'kept workspace wks_brainstorm ("Owner brainstorm"): label purpose=owner-brainstorm',
    );
    expect(f.logs.join('\n')).toContain(
      'kept workspace wks_roster_closed ("SHOP backend-b"): closed agent has a roster role label',
    );
    expect(f.logs.join('\n')).not.toContain('wks_other_project');
    expect(f.logs.join('\n')).not.toContain('wks_wrong_project');

    // Pass 2 after 24 h: archives ONLY the 2 listed unchanged workspaces.
    f.advance(PASS_EVERY_MS + 1000);
    expect(workspaceSweep(f.deps({ mode: 'on' }))).toBe('swept');
    expect(f.archivedCalls).toEqual([
      ['workspace', 'archive', 'wks_empty_done'],
      ['workspace', 'archive', 'wks_closed_old'],
    ]);
    for (const call of f.archivedCalls) expect(call).not.toContain('--force');
    expect(f.told).toEqual([
      'workspace-sweep: archived 2 workspaces, removed 0 worktrees (see workspace-sweep.log)',
    ]);
    // wks_closed_recent aged past 24 h on pass 2 so it was listed for pass 3, NOT archived on pass 2!
    expect(f.logs.join('\n')).toContain(
      'would archive workspace wks_closed_recent',
    );
  });

  test('never archives a workspace with a closed role=lead agent or a current roster agent ID', () => {
    const f = makeFixture();
    f.workspaces.push(
      {
        workspaceId: 'wks_platform',
        project: PRODUCT.paseoProject,
        name: 'SHOP platform',
        isolation: 'worktree',
        cwd: join(f.paseoWorktrees, 'shop-platform'),
      },
      {
        workspaceId: 'wks_lead_role',
        project: PRODUCT.paseoProject,
        name: 'Other lead',
        isolation: 'worktree',
        cwd: join(f.paseoWorktrees, 'other-lead'),
      },
    );
    f.agents.push(
      {
        id: PLATFORM_ID,
        status: 'closed',
        cwd: `~/${PRODUCT.paseoWorktrees}/shop-platform`,
        archivedAt: null,
        updatedAt: new Date(OLD_TIME).toISOString(),
        labels: {},
        workspaceId: 'wks_platform',
      },
      {
        id: '77777777-7777-7777-7777-777777777777',
        status: 'closed',
        cwd: `~/${PRODUCT.paseoWorktrees}/other-lead`,
        archivedAt: null,
        updatedAt: new Date(OLD_TIME).toISOString(),
        labels: { role: 'lead' },
        workspaceId: 'wks_lead_role',
      },
    );
    expect(workspaceSweep(f.deps({ mode: 'dry' }))).toBe('dry');
    expect(f.logs.join('\n')).toContain(
      'kept workspace wks_platform ("SHOP platform"): holds a roster agent',
    );
    expect(f.logs.join('\n')).toContain(
      'kept workspace wks_lead_role ("Other lead"): the lead\'s workspace',
    );
  });

  test('R1: non-local workspaces with a worktree on disk must pass every worktree safety guard and pin worktree fingerprint', () => {
    const f = makeFixture();

    // 1. Clean unpushed commit in a worktree workspace -> KEPT (never lose unpushed work via paseo archive!).
    const unpushedWt = f.addWorktree(
      join(f.paseoWorktrees, 'ws-unpushed'),
      'alpha/ws-unpushed',
      { push: false, extraCommit: true },
    );
    f.workspaces.push({
      workspaceId: 'wks_unpushed_wt',
      project: PRODUCT.paseoProject,
      name: 'Unpushed worktree',
      isolation: 'worktree',
      cwd: unpushedWt.path,
    });

    // 2. Omitted isolation (fail closed) with clean unpushed commit -> KEPT.
    const omittedIsoWt = f.addWorktree(
      join(f.paseoWorktrees, 'ws-omitted-iso'),
      'alpha/ws-omitted-iso',
      { push: false, extraCommit: true },
    );
    f.workspaces.push({
      workspaceId: 'wks_omitted_iso',
      project: PRODUCT.paseoProject,
      name: 'Omitted isolation',
      cwd: omittedIsoWt.path,
    });

    // 3. Closed 24 h+ non-roster workspace whose worktree has an open file in lsof -> KEPT.
    const openWt = f.addWorktree(
      join(f.paseoWorktrees, 'ws-closed-open'),
      'alpha/ws-closed-open',
      { push: true, extraCommit: true },
    );
    f.workspaces.push({
      workspaceId: 'wks_closed_open',
      project: PRODUCT.paseoProject,
      name: 'Closed with open file',
      isolation: 'worktree',
      cwd: openWt.path,
    });
    f.agents.push({
      id: '88881111-1111-1111-1111-111111111111',
      status: 'closed',
      cwd: `~/${PRODUCT.paseoWorktrees}/ws-closed-open`,
      archivedAt: null,
      updatedAt: new Date(OLD_TIME).toISOString(),
      labels: { role: 'alpha-pages' },
      workspaceId: 'wks_closed_open',
    });
    // 3b. No non-archived agent workspace whose worktree has an open file in lsof (W12) -> KEPT.
    const emptyOpenWt = f.addWorktree(
      join(f.paseoWorktrees, 'ws-empty-open'),
      'alpha/ws-empty-open',
      { push: true, extraCommit: true },
    );
    f.workspaces.push({
      workspaceId: 'wks_empty_open',
      project: PRODUCT.paseoProject,
      name: 'Empty with open file',
      isolation: 'worktree',
      cwd: emptyOpenWt.path,
    });
    // Also a non-existent worktree cwd with an open path (covers the else-if lsof branch).
    f.workspaces.push({
      workspaceId: 'wks_orphan_open',
      project: PRODUCT.paseoProject,
      name: 'Orphan open path',
      isolation: 'worktree',
      cwd: join(f.paseoWorktrees, 'ws-orphan-open'),
    });
    f.setOpenPaths([
      f.cwd,
      join(openWt.path, 'README.md'),
      join(emptyOpenWt.path, 'README.md'),
      join(f.paseoWorktrees, 'ws-orphan-open', 'file.txt'),
    ]);

    // 4. Clean, 48 h+, unlocked, pushed worktree workspace -> ELIGIBLE on pass 1.
    const goodWt = f.addWorktree(
      join(f.paseoWorktrees, 'ws-good-wt'),
      'alpha/ws-good-wt',
      { push: true, extraCommit: true },
    );
    f.workspaces.push({
      workspaceId: 'wks_good_wt',
      project: PRODUCT.paseoProject,
      name: 'Good worktree',
      isolation: 'worktree',
      cwd: goodWt.path,
    });
    f.agents.push({
      id: '88882222-2222-2222-2222-222222222222',
      status: 'closed',
      cwd: `~/${PRODUCT.paseoWorktrees}/ws-good-wt`,
      archivedAt: null,
      updatedAt: new Date(OLD_TIME).toISOString(),
      labels: { role: 'alpha-pages' },
      workspaceId: 'wks_good_wt',
    });

    // Pass 1 (dry): only wks_good_wt is eligible.
    expect(workspaceSweep(f.deps({ mode: 'on' }))).toBe('dry');
    const log1 = f.logs.join('\n');
    expect(log1).toContain(
      'kept workspace wks_unpushed_wt ("Unpushed worktree"): HEAD is not on origin or a merged/closed PR',
    );
    expect(log1).toContain(
      'kept workspace wks_omitted_iso ("Omitted isolation"): HEAD is not on origin or a merged/closed PR',
    );
    expect(log1).toContain(
      'kept workspace wks_closed_open ("Closed with open file"): a process has it open',
    );
    expect(log1).toContain(
      'kept workspace wks_empty_open ("Empty with open file"): a process has it open',
    );
    expect(log1).toContain(
      'kept workspace wks_orphan_open ("Orphan open path"): a process has its worktree open',
    );
    expect(log1).toContain(
      'would archive workspace wks_good_wt ("Good worktree"): every agent archived or closed for 24 h+',
    );

    // Now make a new commit inside goodWt between Pass 1 and Pass 2 (and push & backdate so it stays eligible).
    // Its worktree fingerprint changed (new HEAD) -> must trigger `held` and NOT archive!
    writeFileSync(join(goodWt.path, 'extra.txt'), 'new commit\n');
    gitRun(goodWt.path, ['add', 'extra.txt']);
    gitRun(goodWt.path, ['commit', '-qm', 'new commit']);
    gitRun(goodWt.path, ['push', '-q', 'origin', 'alpha/ws-good-wt']);
    setTreeTimes(goodWt.path, OLD_TIME);
    setTreeTimes(goodWt.gitDir, OLD_TIME);

    f.advance(PASS_EVERY_MS + 1000);
    expect(workspaceSweep(f.deps({ mode: 'on' }))).toBe('held');
    expect(f.archivedCalls).toEqual([]);
    expect(f.logs.join('\n')).toContain(
      'used again since it was listed: workspace:wks_good_wt',
    );
  });

  test('R5: rejects future listedAt, enforces 0600 on state file, and JSON-escapes workspace names in logs', () => {
    const f = makeFixture();
    f.workspaces.push({
      workspaceId: 'wks_nl_name',
      project: PRODUCT.paseoProject,
      name: 'Line1\narchived workspace wks_forged',
      isolation: 'local',
      cwd: f.productCheckout,
    });

    // Pre-create a world-readable .tmp file to verify chmodSync(0o600) fixes it.
    const tmpPath = join(f.factoryHome, 'workspace-sweep.json.tmp');
    writeFileSync(tmpPath, 'stale', { mode: 0o644 });
    chmodSync(tmpPath, 0o644);

    // Write a future listedAt (clock skew / tampered state) -> must NOT count as fresh (stays dry).
    writeFileSync(
      join(f.factoryHome, 'workspace-sweep.json'),
      JSON.stringify({
        lastPass: new Date(BASE_TIME - PASS_EVERY_MS - 1000).toISOString(),
        listedAt: new Date(BASE_TIME + 3_600_000).toISOString(),
        listedWorkspaces: { wks_nl_name: 'anything' },
        listedWorktrees: {},
      }),
    );

    expect(workspaceSweep(f.deps({ mode: 'on' }))).toBe('dry');
    expect(f.archivedCalls).toEqual([]);
    expect(
      lstatSync(join(f.factoryHome, 'workspace-sweep.json')).mode & 0o777,
    ).toBe(0o600);
    // Log line escapes the newline so it cannot forge a second line.
    const line = f.logs.find((l) => l.includes('wks_nl_name'));
    expect(line).toBeDefined();
    expect(line).not.toContain('\n');
    expect(line).toContain('"Line1\\narchived workspace wks_forged"');
  });
});

describe('git worktree sweep rules (real git worktrees)', () => {
  test('removes clean, aged 48 h+, unlocked, unused worktrees on origin or merged/closed PR, and keeps every guarded case', () => {
    const f = makeFixture();

    // 1. Eligible (scratch): HEAD on origin, gitignored node_modules present and old.
    const onOrigin = f.addWorktree(
      join(f.scratchRoot, 'platform', 'wt-on-origin'),
      'platform/on-origin',
      { push: true, extraCommit: true, ignoredNodeModules: true },
    );

    // 2. Eligible (paseoWorktrees): HEAD not on origin, merged PR #3001.
    const mergedPr = f.addWorktree(
      join(f.paseoWorktrees, 'wt-merged-pr'),
      'platform/merged-pr',
      { push: false, extraCommit: true },
    );
    f.prBySha.set(mergedPr.head, [
      {
        number: 3001,
        state: 'closed',
        merged_at: '2026-12-07T00:00:00Z',
        head: { sha: mergedPr.head },
      },
    ]);

    // 3. Eligible (scratch): HEAD not on origin, closed (unmerged) PR #3002.
    const closedPr = f.addWorktree(
      join(f.scratchRoot, 'platform', 'wt-closed-pr'),
      'platform/closed-pr',
      { push: false, extraCommit: true },
    );
    f.prBySha.set(closedPr.head, [
      {
        number: 3002,
        state: 'closed',
        merged_at: null,
        head: { sha: closedPr.head },
      },
    ]);

    // 4. Kept: locked.
    const locked = f.addWorktree(
      join(f.scratchRoot, 'alpha', 'wt-locked'),
      'alpha/locked',
      { push: true, extraCommit: true, lock: true },
    );

    // 5. Kept: dirty tracked.
    const dirtyTracked = f.addWorktree(
      join(f.scratchRoot, 'alpha', 'wt-dirty'),
      'alpha/dirty',
      { push: true, extraCommit: true, dirtyTracked: true },
    );

    // 6. Kept: untracked non-ignored file.
    const untracked = f.addWorktree(
      join(f.scratchRoot, 'alpha', 'wt-untracked'),
      'alpha/untracked',
      { push: true, extraCommit: true, untracked: true },
    );

    // 7. Kept: changed within 48 h.
    const recent = f.addWorktree(
      join(f.scratchRoot, 'alpha', 'wt-recent'),
      'alpha/recent',
      { push: true, extraCommit: true, ageMs: RECENT_TIME },
    );

    // 8. Kept: open process has a file inside it.
    const openWt = f.addWorktree(
      join(f.scratchRoot, 'alpha', 'wt-open'),
      'alpha/open',
      { push: true, extraCommit: true },
    );
    // 3b. No non-archived agent workspace whose worktree has an open file in lsof (W12) -> KEPT.
    const emptyOpenWt = f.addWorktree(
      join(f.paseoWorktrees, 'ws-empty-open'),
      'alpha/ws-empty-open',
      { push: true, extraCommit: true },
    );
    f.workspaces.push({
      workspaceId: 'wks_empty_open',
      project: PRODUCT.paseoProject,
      name: 'Empty with open file',
      isolation: 'worktree',
      cwd: emptyOpenWt.path,
    });
    // Also a non-existent worktree cwd with an open path (covers the else-if lsof branch).
    f.workspaces.push({
      workspaceId: 'wks_orphan_open',
      project: PRODUCT.paseoProject,
      name: 'Orphan open path',
      isolation: 'worktree',
      cwd: join(f.paseoWorktrees, 'ws-orphan-open'),
    });
    f.setOpenPaths([
      f.cwd,
      join(openWt.path, 'README.md'),
      join(emptyOpenWt.path, 'README.md'),
      join(f.paseoWorktrees, 'ws-orphan-open', 'file.txt'),
    ]);

    // 9. Kept: used by a live workspace.
    const usedByWs = f.addWorktree(
      join(f.paseoWorktrees, 'wt-live-ws'),
      'alpha/live-ws',
      { push: true, extraCommit: true },
    );
    f.workspaces.push({
      workspaceId: 'wks_live_wt',
      project: PRODUCT.paseoProject,
      name: 'Live ws',
      isolation: 'worktree',
      cwd: usedByWs.path,
    });
    f.agents.push({
      id: '1111aaaa-1111-1111-1111-111111111111',
      status: 'running',
      cwd: `~/${PRODUCT.paseoWorktrees}/wt-live-ws`,
      archivedAt: null,
      updatedAt: new Date(RECENT_TIME).toISOString(),
      labels: { role: 'alpha-shell' },
      workspaceId: 'wks_live_wt',
    });

    // 10. Kept: used by a live (closed, non-archived) session whose cwd uses `~/`.
    const usedBySession = f.addWorktree(
      join(f.paseoWorktrees, 'wt-live-session'),
      'alpha/live-session',
      { push: true, extraCommit: true },
    );
    f.agents.push({
      id: '2222bbbb-2222-2222-2222-222222222222',
      status: 'closed',
      cwd: `~/${PRODUCT.paseoWorktrees}/wt-live-session`,
      archivedAt: null,
      updatedAt: new Date(OLD_TIME).toISOString(),
      labels: { role: 'backend-b' },
      workspaceId: null,
    });

    // 11. Kept: unpushed HEAD with no PR.
    const unpushed = f.addWorktree(
      join(f.scratchRoot, 'alpha', 'wt-unpushed'),
      'alpha/unpushed',
      { push: false, extraCommit: true },
    );

    // 12. Kept: HEAD belongs to an open PR.
    const openPr = f.addWorktree(
      join(f.scratchRoot, 'alpha', 'wt-open-pr'),
      'alpha/open-pr',
      { push: false, extraCommit: true },
    );
    f.prBySha.set(openPr.head, [
      {
        number: 3099,
        state: 'open',
        merged_at: null,
        head: { sha: openPr.head },
      },
    ]);

    // 12b. Kept (W22): gh returns a closed PR whose head.sha differs from the worktree HEAD.
    const wrongHeadPr = f.addWorktree(
      join(f.scratchRoot, 'alpha', 'wt-wrong-pr-head'),
      'alpha/wrong-pr-head',
      { push: false, extraCommit: true },
    );
    f.prBySha.set(wrongHeadPr.head, [
      {
        number: 3098,
        state: 'closed',
        merged_at: '2026-12-07T00:00:00Z',
        head: { sha: '0'.repeat(40) },
      },
    ]);

    // 13. Registered outside the usual roots, aged only 49 hours.
    const outOfScope = f.addWorktree(
      join(f.home, '.cache', 'shop-load'),
      'load-ab',
      { push: true, extraCommit: true },
    );

    // Pass 1: dry.
    expect(workspaceSweep(f.deps({ mode: 'on' }))).toBe('dry');
    expect(f.removeCalls).toEqual([]);
    expect(f.told).toHaveLength(1);
    expect(f.told[0]).toContain(locked.path);
    expect(f.told[0]).toContain('no reason');
    const dryLog = f.logs.join('\n');
    expect(dryLog).toContain(
      `would remove worktree ${JSON.stringify(onOrigin.path)}`,
    );
    expect(dryLog).toContain('HEAD on origin');
    expect(dryLog).toContain('HEAD of merged PR #3001');
    expect(dryLog).toContain('HEAD of closed PR #3002');
    expect(dryLog).toContain('worktree is locked');
    expect(dryLog).toContain('has uncommitted or untracked changes');
    expect(dryLog).toContain('changed in the last 48 h');
    expect(dryLog).toContain('a process has it open');
    expect(dryLog).toContain('used by a live workspace');
    expect(dryLog).toContain('used by a live session');
    expect(dryLog).toContain('HEAD is not on origin or a merged/closed PR');
    expect(dryLog).toContain('HEAD belongs to open PR #3099');
    expect(dryLog).toContain(outOfScope.path);
    expect(dryLog).toContain('changed in the last 7 days');

    // Pass 2 after 24 h: removes ONLY the 3 listed unchanged worktrees (no --force).
    f.advance(PASS_EVERY_MS + 1000);
    expect(workspaceSweep(f.deps({ mode: 'on' }))).toBe('swept');
    expect(f.removeCalls).toHaveLength(3);
    expect(f.told.filter((line) => line.includes(locked.path))).toHaveLength(1);
    expect(
      gitRun(f.productCheckout, ['worktree', 'list', '--porcelain'])
        .split('\n\n')
        .find((block) => block.startsWith(`worktree ${locked.path}\n`)),
    ).toMatch(/\nlocked$/);
    for (const call of f.removeCalls) {
      expect(call).not.toContain('--force');
      expect(call).not.toContain('-f');
    }
    expect(existsSync(onOrigin.path)).toBe(false);
    expect(existsSync(mergedPr.path)).toBe(false);
    expect(existsSync(closedPr.path)).toBe(false);

    // Every guarded or out-of-scope worktree still exists.
    for (const kept of [
      locked,
      dirtyTracked,
      untracked,
      recent,
      openWt,
      usedByWs,
      usedBySession,
      unpushed,
      openPr,
      wrongHeadPr,
      outOfScope,
    ]) {
      expect(existsSync(kept.path)).toBe(true);
    }

    expect(f.told).toHaveLength(2);
    // One summary line to the lead.
    expect(f.told.slice(1)).toEqual([
      'workspace-sweep: archived 0 workspaces, removed 3 worktrees (see workspace-sweep.log)',
    ]);
  }, 20_000);

  test('fails closed when gh PR lookup fails for an unpushed worktree', () => {
    const f = makeFixture();
    const unpushed = f.addWorktree(
      join(f.scratchRoot, 'platform', 'wt-gh-fail'),
      'platform/gh-fail',
      { push: false, extraCommit: true },
    );
    f.setGhFails(true);
    expect(workspaceSweep(f.deps({ mode: 'dry' }))).toBe('dry');
    expect(f.logs.join('\n')).toContain(
      `kept worktree ${JSON.stringify(unpushed.path)}`,
    );
    expect(f.logs.join('\n')).toContain('PR status could not be checked');
  });

  test('keeps a worktree when node_modules/.modules.yaml, a working file, or gitdir index changed within 48 h', () => {
    const f = makeFixture();
    const nmWt = f.addWorktree(
      join(f.scratchRoot, 'platform', 'wt-nm-recent'),
      'platform/nm-recent',
      { push: true, extraCommit: true, ignoredNodeModules: true },
    );
    const fileWt = f.addWorktree(
      join(f.scratchRoot, 'platform', 'wt-file-recent'),
      'platform/file-recent',
      { push: true, extraCommit: true },
    );
    const gitWt = f.addWorktree(
      join(f.scratchRoot, 'platform', 'wt-git-recent'),
      'platform/git-recent',
      { push: true, extraCommit: true },
    );
    const sec = RECENT_TIME / 1000;
    utimesSync(join(nmWt.path, 'node_modules', '.modules.yaml'), sec, sec);
    utimesSync(join(fileWt.path, 'README.md'), sec, sec);
    utimesSync(join(gitWt.gitDir, 'index'), sec, sec);
    expect(workspaceSweep(f.deps({ mode: 'dry' }))).toBe('dry');
    const text = f.logs.join('\n');
    expect(text).toContain(
      `kept worktree ${JSON.stringify(nmWt.path)} (${nmWt.head.slice(0, 9)}): changed in the last 48 h`,
    );
    expect(text).toContain(
      `kept worktree ${JSON.stringify(fileWt.path)} (${fileWt.head.slice(0, 9)}): changed in the last 48 h`,
    );
    expect(text).toContain(
      `kept worktree ${JSON.stringify(gitWt.path)} (${gitWt.head.slice(0, 9)}): changed in the last 48 h`,
    );
  });
});

describe('two-pass held guard, expiry, re-check and lead summary silence', () => {
  test('holds (stays dry) if a listed worktree is modified before arming', () => {
    const f = makeFixture();
    const wt = f.addWorktree(
      join(f.scratchRoot, 'platform', 'wt-used-again'),
      'platform/used-again',
      { push: true, extraCommit: true },
    );
    expect(workspaceSweep(f.deps({ mode: 'on' }))).toBe('dry');

    // Someone touches the listed worktree before pass 2.
    f.advance(PASS_EVERY_MS + 1000);
    const sec = (BASE_TIME + PASS_EVERY_MS) / 1000;
    utimesSync(join(wt.path, 'README.md'), sec, sec);

    expect(workspaceSweep(f.deps({ mode: 'on' }))).toBe('held');
    expect(f.removeCalls).toEqual([]);
    expect(existsSync(wt.path)).toBe(true);
    expect(f.told).toEqual([]);
    expect(f.logs.join('\n')).toContain('held: 1 listed items were used again');

    // Stays held on a later pass until workspace-sweep.json is removed.
    f.advance(PASS_EVERY_MS + 1000);
    expect(workspaceSweep(f.deps({ mode: 'on' }))).toBe('held');
    expect(f.removeCalls).toEqual([]);
  });

  test('expires a listing older than 48 h and sends no lead message when 0 items are removed', () => {
    const f = makeFixture();
    const wt = f.addWorktree(
      join(f.scratchRoot, 'platform', 'wt-expire'),
      'platform/expire',
      { push: true, extraCommit: true },
    );
    expect(workspaceSweep(f.deps({ mode: 'on' }))).toBe('dry');

    // Jump past LISTING_GOOD_MS (48 h): previous listing expires -> dry again!
    f.advance(LISTING_GOOD_MS + 60_000);
    expect(workspaceSweep(f.deps({ mode: 'on' }))).toBe('dry');
    expect(f.removeCalls).toEqual([]);
    expect(existsSync(wt.path)).toBe(true);

    // Manually remove the worktree before pass 3 -> armed sweep removes 0 and tells lead nothing!
    gitRun(f.productCheckout, ['worktree', 'remove', '--', wt.path]);
    f.advance(PASS_EVERY_MS + 1000);
    expect(workspaceSweep(f.deps({ mode: 'on' }))).toBe('swept');
    expect(f.told).toEqual([]);
  });

  test('an archive stopped by a signal names the signal, not an exit code', () => {
    const f = makeFixture();
    f.workspaces.push({
      workspaceId: 'wks_stopped',
      project: PRODUCT.paseoProject,
      name: 'Stopped ws',
      isolation: 'worktree',
      cwd: join(f.paseoWorktrees, 'stopped-ws'),
    });
    expect(workspaceSweep(f.deps({ mode: 'on' }))).toBe('dry');
    f.advance(PASS_EVERY_MS + 1000);
    const base = f.deps({ mode: 'on' });
    workspaceSweep({
      ...base,
      run: (command, args, options) =>
        command === 'paseo' && args[0] === 'workspace' && args[1] === 'archive'
          ? { code: 1, stdout: '', stderr: '', signal: 'SIGTERM' }
          : base.run(command, args, options),
    });
    expect(f.logs).toContain(
      'could not archive workspace wks_stopped: stopped by SIGTERM',
    );
  });

  test('re-checks evidence right before archiving and keeps a workspace that gained an agent mid-pass', () => {
    const f = makeFixture();
    f.workspaces.push({
      workspaceId: 'wks_race',
      project: PRODUCT.paseoProject,
      name: 'Race ws',
      isolation: 'worktree',
      cwd: join(f.paseoWorktrees, 'race-ws'),
    });
    expect(workspaceSweep(f.deps({ mode: 'on' }))).toBe('dry');

    f.advance(PASS_EVERY_MS + 1000);
    // Between the first gather and the pre-archive gather, a new agent starts in wks_race.
    f.setBeforeSecondGather(() => {
      f.agents.push({
        id: '99999999-9999-9999-9999-999999999999',
        status: 'running',
        cwd: `~/${PRODUCT.paseoWorktrees}/race-ws`,
        archivedAt: null,
        updatedAt: new Date(BASE_TIME + PASS_EVERY_MS).toISOString(),
        labels: { role: 'alpha-site' },
        workspaceId: 'wks_race',
      });
    });
    expect(workspaceSweep(f.deps({ mode: 'on' }))).toBe('swept');
    expect(f.archivedCalls).toEqual([]);
    expect(f.told).toEqual([]);
    expect(f.logs.join('\n')).toContain(
      'kept workspace after all wks_race: has a running agent',
    );
  });

  test('W27: refuses before git worktree remove if the worktree is swapped for a symlink mid-pass', () => {
    const f = makeFixture();
    const wt = f.addWorktree(
      join(f.scratchRoot, 'platform', 'wt-symlink-swap'),
      'platform/symlink-swap',
      { push: true, extraCommit: true },
    );
    expect(workspaceSweep(f.deps({ mode: 'on' }))).toBe('dry');

    f.advance(PASS_EVERY_MS + 1000);
    f.setBeforeSecondGather(() => {
      rmSync(wt.path, { recursive: true, force: true });
      symlinkSync(f.productCheckout, wt.path);
    });
    expect(workspaceSweep(f.deps({ mode: 'on' }))).toBe('swept');
    expect(f.removeCalls).toEqual([]);
    expect(f.told).toEqual([]);
    // Also directly test a symlink swap AFTER the second gather (right before removal) via lstat.
    const f2 = makeFixture();
    const wt2 = f2.addWorktree(
      join(f2.scratchRoot, 'platform', 'wt-symlink-late'),
      'platform/symlink-late',
      { push: true, extraCommit: true },
    );
    expect(workspaceSweep(f2.deps({ mode: 'on' }))).toBe('dry');
    f2.advance(PASS_EVERY_MS + 1000);
    let wt2Checks = 0;
    const result = workspaceSweep(
      f2.deps({
        mode: 'on',
        lstat: (path) => {
          const stat = lstatSync(path);
          if (path === wt2.path) {
            wt2Checks += 1;
            // After initial scan (isInScopeWorktree + walkWorktree root + pop = 3) +
            // second gather's isInScopeWorktree (4), simulate symlink swap at beforeRemoveWorktree (5).
            if (wt2Checks >= 5) {
              return Object.assign(
                Object.create(Object.getPrototypeOf(stat)),
                stat,
                { isSymbolicLink: () => true },
              );
            }
          }
          return stat;
        },
      }),
    );
    expect(result).toBe('refused');
    expect(f2.removeCalls).toEqual([]);
    expect(f2.logs.join('\n')).toContain('is no longer a real folder');
  });
});

type Fixture = ReturnType<typeof makeFixture>;
const UID = process.getuid!();
const iso = (ms: number) => new Date(ms).toISOString();

/** A workspace record on `cwd` whose one agent is archived. */
function addFinished(
  f: Fixture,
  id: string,
  cwd: string,
  agent = `${id}-agent`,
) {
  f.workspaces.push({
    workspaceId: id,
    project: PRODUCT.paseoProject,
    name: `Shop ${id}`,
    isolation: 'worktree',
    cwd,
  });
  f.agents.push({
    id: agent,
    status: 'closed',
    cwd,
    archivedAt: iso(OLD_TIME),
    updatedAt: iso(OLD_TIME),
    labels: { role: 'alpha-pages' },
    workspaceId: id,
  });
}

/** A pushed worktree under Paseo's root with one extra commit, aged 48 h+ unless said. */
function addPaseoWorktree(f: Fixture, name: string, ageMs?: number) {
  return f.addWorktree(join(f.paseoWorktrees, name), `alpha/${name}`, {
    push: true,
    extraCommit: true,
    ...(ageMs !== undefined ? { ageMs } : {}),
  });
}

/** Mark the sweep armed with a daily pass just done, so only quick passes run for a day. */
function armed(f: Fixture, extra: Record<string, unknown> = {}) {
  writeFileSync(
    join(f.factoryHome, 'workspace-sweep.json'),
    JSON.stringify({ armed: true, lastPass: iso(BASE_TIME), ...extra }),
  );
}

const readState = (f: Fixture) =>
  JSON.parse(
    readFileSync(join(f.factoryHome, 'workspace-sweep.json'), 'utf8'),
  ) as Record<string, unknown>;

/** A dev server left running: `pnpm` orphaned to launchd, and its `node` child. */
function strayServer(f: Fixture, cwd: string, root = 7001) {
  f.processes.push(
    {
      pid: root,
      ppid: 1,
      uid: UID,
      command: 'pnpm',
      cwd,
      start: 'Tue Dec 15 10:00:00 2026',
    },
    {
      pid: root + 1,
      ppid: root,
      uid: UID,
      command: 'node',
      cwd,
      start: 'Tue Dec 15 10:00:01 2026',
      files: [join(cwd, 'package.json')],
    },
  );
}

describe('waiting reasons', () => {
  test('drop PR numbers so crewmill status can count them together', () => {
    expect(waitingReason('HEAD belongs to open PR #4321')).toBe(
      'HEAD belongs to an open PR',
    );
    expect(waitingReason('clean, unchanged 48 h+, HEAD of merged PR #12')).toBe(
      'clean, unchanged 48 h+, HEAD of a merged PR',
    );
    expect(
      waitingReason('clean, unchanged 1 h+, HEAD inside closed PR #12'),
    ).toBe('clean, unchanged 1 h+, HEAD inside a closed PR');
    expect(waitingReason('the head of merged PR #3204 could not be read')).toBe(
      'the head of a merged PR could not be read',
    );
    expect(waitingReason('worktree is locked')).toBe('worktree is locked');
  });
});

describe('helpers for processes', () => {
  test('parseLsof reads process, parent, user, command, working directory and files', () => {
    const parsed = parseLsof(
      [
        'n/orphan/name',
        'p10',
        'R1',
        'cpnpm',
        'u501',
        'fcwd',
        'n/wt/a',
        'ftxt',
        'n/usr/bin/node',
        'f3',
        'nTCP 127.0.0.1:5199',
        'pnot-a-number',
        'n/ignored/owner',
      ].join('\n'),
    );
    expect([...parsed.processes.values()]).toEqual([
      { pid: 10, ppid: 1, uid: 501, command: 'pnpm', cwd: '/wt/a' },
    ]);
    expect(parsed.open).toEqual([
      { pid: 0, path: '/orphan/name' },
      { pid: 10, path: '/wt/a' },
      { pid: 10, path: '/usr/bin/node' },
      { pid: 0, path: '/ignored/owner' },
    ]);
  });
});

describe('workspaces sharing one worktree (issue 4904)', () => {
  test.each(['never', 'last', 'first'] as const)(
    'a pair, a third record in a subfolder and a single record are archived as one group each (Paseo removes the worktree: %s)',
    (removes) => {
      const f = makeFixture();
      f.setArchiveRemoves(removes);
      const pair = addPaseoWorktree(f, 'shop-backend-a-4173');
      addFinished(f, 'wks_pair_named', pair.path);
      addFinished(f, 'wks_pair_seat', pair.path);
      mkdirSync(join(pair.path, 'apps'));
      setTreeTimes(pair.path, OLD_TIME);
      addFinished(f, 'wks_pair_sub', join(pair.path, 'apps'));
      const alone = addPaseoWorktree(f, 'shop-realtime-4246');
      addFinished(f, 'wks_alone', alone.path);

      expect(workspaceSweep(f.deps())).toBe('dry');
      const first = f.logs.join('\n');
      expect(first).not.toMatch(
        /kept workspace [^\n]*used by a live workspace/,
      );
      for (const id of [
        'wks_pair_named',
        'wks_pair_seat',
        'wks_pair_sub',
        'wks_alone',
      ])
        expect(first).toContain(`would archive workspace ${id}`);

      f.advance(PASS_EVERY_MS + 1000);
      expect(workspaceSweep(f.deps())).toBe('swept');
      expect(f.archivedCalls).toEqual([
        ['workspace', 'archive', 'wks_pair_named'],
        ['workspace', 'archive', 'wks_pair_seat'],
        ['workspace', 'archive', 'wks_pair_sub'],
        ['workspace', 'archive', 'wks_alone'],
      ]);
      expect(f.logs.join('\n')).not.toContain('REFUSED');
      expect(f.told).toEqual([
        'workspace-sweep: archived 4 workspaces, removed 0 worktrees (see workspace-sweep.log)',
      ]);
      if (removes !== 'never') expect(existsSync(pair.path)).toBe(false);
    },
  );

  test('a record on a parent folder joins no group and still keeps the worktrees under it', () => {
    const f = makeFixture();
    const wt = addPaseoWorktree(f, 'shop-under-parent');
    addFinished(f, 'wks_child', wt.path);
    addFinished(f, 'wks_parent', f.paseoWorktrees);
    expect(workspaceSweep(f.deps())).toBe('dry');
    const log = f.logs.join('\n');
    expect(log).toContain(
      'kept workspace wks_child ("Shop wks_child"): used by a live workspace',
    );
    expect(log).toContain(
      'kept workspace wks_parent ("Shop wks_parent"): workspace worktree is not registered in git',
    );
  });

  test('one live agent in any record keeps every record on the worktree', () => {
    const f = makeFixture();
    const pair = addPaseoWorktree(f, 'shop-backend-b-4873');
    addFinished(f, 'wks_done', pair.path);
    addFinished(f, 'wks_live', pair.path);
    f.agents.push({
      id: 'live-agent',
      status: 'running',
      cwd: pair.path,
      archivedAt: null,
      updatedAt: iso(RECENT_TIME),
      labels: { role: 'alpha-site' },
      workspaceId: 'wks_live',
    });
    expect(workspaceSweep(f.deps())).toBe('dry');
    const log = f.logs.join('\n');
    expect(log).toContain(
      'kept workspace wks_live ("Shop wks_live"): has a running agent',
    );
    expect(log).toContain(
      'kept workspace wks_done ("Shop wks_done"): shares its worktree with wks_live: has a running agent',
    );
    f.advance(PASS_EVERY_MS + 1000);
    expect(workspaceSweep(f.deps())).toBe('swept');
    expect(f.archivedCalls).toEqual([]);
  });

  test('a group whose membership changed between its passes is not archived', () => {
    const f = makeFixture();
    armed(f, { lastPass: iso(BASE_TIME - PASS_EVERY_MS - 1000) });
    const pair = addPaseoWorktree(f, 'shop-pair-grows');
    addFinished(f, 'wks_one', pair.path);
    expect(workspaceSweep(f.deps())).toBe('swept');
    addFinished(f, 'wks_two', pair.path);
    f.advance(PASS_EVERY_MS + 1000);
    expect(workspaceSweep(f.deps())).toBe('swept');
    expect(f.archivedCalls).toEqual([]);
    expect(f.logs.join('\n')).toContain('would archive workspace wks_two');
  });
});

describe('processes left running in a finished worktree (issue 4904)', () => {
  test('lists an orphaned dev server, stops it on the next armed pass, then archives the workspace', () => {
    const f = makeFixture();
    const wt = addPaseoWorktree(f, 'shop-frontend-c-4427');
    addFinished(f, 'wks_vite', wt.path);
    strayServer(f, wt.path);

    expect(workspaceSweep(f.deps())).toBe('dry');
    let log = f.logs.join('\n');
    expect(log).toContain(
      'kept workspace wks_vite ("Shop wks_vite"): a process left running in it has it open',
    );
    expect(log).toContain(
      `would stop process 7001 ("pnpm") in ${JSON.stringify(wt.path)}: left running in a finished worktree`,
    );
    expect(f.killCalls).toEqual([]);

    f.advance(PASS_EVERY_MS + 1000);
    expect(workspaceSweep(f.deps())).toBe('swept');
    expect(f.killCalls).toEqual([
      ['-TERM', '7001'],
      ['-TERM', '7002'],
    ]);
    log = f.logs.join('\n');
    expect(log).toContain(
      `stopped process 7001 ("pnpm") in ${JSON.stringify(wt.path)}: left running in a finished worktree`,
    );
    expect(log).toContain(`stopped process 7002 ("node")`);
    expect(f.told).toEqual([
      'workspace-sweep: archived 0 workspaces, removed 0 worktrees, stopped 2 processes (see workspace-sweep.log)',
    ]);

    // Next pass lists the workspace, the one after archives it.
    f.advance(PASS_EVERY_MS + 1000);
    expect(workspaceSweep(f.deps())).toBe('swept');
    expect(f.logs.at(-2)).toContain('would archive workspace wks_vite');
    f.advance(PASS_EVERY_MS + 1000);
    expect(workspaceSweep(f.deps())).toBe('swept');
    expect(f.archivedCalls).toEqual([['workspace', 'archive', 'wks_vite']]);
  });

  test.each([
    [
      'a chain that reaches a terminal',
      (f: Fixture, cwd: string) => {
        f.processes.push(
          {
            pid: 500,
            ppid: 1,
            uid: UID,
            command: 'Terminal',
            cwd: '/',
            start: 'a',
          },
          { pid: 501, ppid: 500, uid: UID, command: 'zsh', cwd, start: 'b' },
        );
      },
    ],
    [
      "another user's process",
      (f: Fixture, cwd: string) => {
        f.processes.push({
          pid: 600,
          ppid: 1,
          uid: UID + 1,
          command: 'node',
          cwd,
          start: 'a',
        });
      },
    ],
    [
      'an unrelated open file besides the orphan',
      (f: Fixture, cwd: string) => {
        strayServer(f, cwd);
        f.setOpenPaths([f.cwd, join(cwd, 'README.md')]);
      },
    ],
    [
      'a child of the orphan that works elsewhere and holds a file here',
      (f: Fixture, cwd: string) => {
        strayServer(f, cwd);
        f.processes.push({
          pid: 800,
          ppid: 7001,
          uid: UID,
          command: 'watcher',
          cwd: '/',
          start: 'a',
          files: [join(cwd, 'src')],
        });
      },
    ],
    [
      'a daemon born here whose child works elsewhere and holds nothing here (a tmux server)',
      (f: Fixture, cwd: string) => {
        f.processes.push(
          { pid: 9001, ppid: 1, uid: UID, command: 'bash', cwd, start: 'a' },
          {
            pid: 9002,
            ppid: 9001,
            uid: UID,
            command: 'node',
            cwd: '/elsewhere',
            start: 'b',
          },
        );
      },
    ],
    [
      'an orphan that holds a file in another worktree',
      (f: Fixture, cwd: string) => {
        const other = addPaseoWorktree(f, 'shop-other-live');
        f.processes.push({
          pid: 9101,
          ppid: 1,
          uid: UID,
          command: 'helper',
          cwd,
          start: 'a',
          files: [join(other.path, 'README.md')],
        });
      },
    ],
  ])('never stops %s and keeps the workspace', (_name, setup) => {
    const f = makeFixture();
    const wt = addPaseoWorktree(f, 'shop-stray-guard');
    addFinished(f, 'wks_guard', wt.path);
    setup(f, wt.path);
    expect(workspaceSweep(f.deps())).toBe('dry');
    f.advance(PASS_EVERY_MS + 1000);
    expect(workspaceSweep(f.deps())).toBe('swept');
    expect(f.killCalls).toEqual([]);
    expect(f.archivedCalls).toEqual([]);
    expect(f.logs.join('\n')).toContain(
      'kept workspace wks_guard ("Shop wks_guard"): a process has it open',
    );
  });

  test('never stops a process in an unfinished group', () => {
    const f = makeFixture();
    const wt = addPaseoWorktree(f, 'shop-unfinished');
    addFinished(f, 'wks_unfinished', wt.path);
    f.agents.push({
      id: 'idle-agent',
      status: 'idle',
      cwd: wt.path,
      archivedAt: null,
      updatedAt: iso(RECENT_TIME),
      workspaceId: 'wks_unfinished',
    });
    strayServer(f, wt.path);
    expect(workspaceSweep(f.deps())).toBe('dry');
    f.advance(PASS_EVERY_MS + 1000);
    expect(workspaceSweep(f.deps())).toBe('swept');
    expect(f.killCalls).toEqual([]);
    expect(f.logs.join('\n')).not.toContain('would stop process');
  });

  test('a dry pass, a held pass and a pass before arming send no signal to a listed process', () => {
    const f = makeFixture();
    const wt = addPaseoWorktree(f, 'shop-dry-stop');
    addFinished(f, 'wks_dry', wt.path);
    strayServer(f, wt.path);
    expect(workspaceSweep(f.deps({ mode: 'dry' }))).toBe('dry');
    f.advance(PASS_EVERY_MS + 1000);
    expect(workspaceSweep(f.deps({ mode: 'dry' }))).toBe('dry');
    expect(f.killCalls).toEqual([]);

    // Held: the stop is listed, but a listed worktree was used again before arming.
    const state = readState(f);
    writeFileSync(
      join(f.factoryHome, 'workspace-sweep.json'),
      JSON.stringify({ ...state, held: ['worktree:/somewhere'] }),
    );
    f.advance(PASS_EVERY_MS + 1000);
    expect(workspaceSweep(f.deps())).toBe('held');
    expect(f.killCalls).toEqual([]);
    expect(f.logs.join('\n')).toContain('would stop process 7001');
  });

  test('does not stop a listed pid that is now another process, nor one that changed during the pass', () => {
    const f = makeFixture();
    const wt = addPaseoWorktree(f, 'shop-pid-reuse');
    addFinished(f, 'wks_reuse', wt.path);
    strayServer(f, wt.path);
    expect(workspaceSweep(f.deps())).toBe('dry');

    // The server exited and the same pids now belong to a newer process tree.
    for (const one of f.processes) one.start = 'Thu Dec 17 09:00:00 2026';
    f.advance(PASS_EVERY_MS + 1000);
    expect(workspaceSweep(f.deps())).toBe('swept');
    expect(f.killCalls).toEqual([]);
    expect(f.logs.at(-3)).toContain('would stop process 7001');

    // Listed again; between the first look and the one before the kill it changes again.
    f.advance(PASS_EVERY_MS + 1000);
    f.setBeforeSecondGather(() => {
      for (const one of f.processes) one.command = 'other';
    });
    expect(workspaceSweep(f.deps())).toBe('swept');
    expect(f.killCalls).toEqual([]);
    expect(f.logs.join('\n')).toContain('did not stop process 7001 ("pnpm")');
  });

  test('a process that ignores TERM is sent TERM again on the next confirming pass, never KILL', () => {
    const f = makeFixture();
    const wt = addPaseoWorktree(f, 'shop-stubborn');
    addFinished(f, 'wks_stubborn', wt.path);
    f.processes.push({
      pid: 900,
      ppid: 1,
      uid: UID,
      command: 'node',
      cwd: wt.path,
      start: 'a',
      ignoresTerm: true,
    });
    expect(workspaceSweep(f.deps())).toBe('dry');
    for (let pass = 0; pass < 3; pass += 1) {
      f.advance(PASS_EVERY_MS + 1000);
      expect(workspaceSweep(f.deps())).toBe('swept');
    }
    expect(f.killCalls).toEqual([
      ['-TERM', '900'],
      ['-TERM', '900'],
    ]);
    expect(f.archivedCalls).toEqual([]);
    expect(readWorkspaceSweepWaiting(f.factoryHome)?.reasons).toEqual([
      ['a process left running in it has it open', 1],
    ]);
  });
});

describe('locked worktree of a finished group (issue 4904)', () => {
  test('tells the lead once about a locked worktree of a finished group', () => {
    const f = makeFixture();
    const wt = f.addWorktree(
      join(f.paseoWorktrees, 'held for review'),
      'ops/held',
      { push: true, extraCommit: true },
    );
    addFinished(f, 'wks_locked_named', wt.path);
    addFinished(f, 'wks_locked_seat', wt.path);
    gitRun(f.productCheckout, [
      'worktree',
      'lock',
      '--reason',
      'backend-b 4177',
      wt.path,
    ]);

    // Told on a dry pass, since it removes nothing.
    expect(workspaceSweep(f.deps({ mode: 'dry' }))).toBe('dry');
    expect(f.told).toEqual([
      `workspace-sweep: ${JSON.stringify(wt.path)} is locked ("backend-b 4177"); every agent of "Shop wks_locked_named", "Shop wks_locked_seat" is finished; no end. If nothing needs it, run crewmill workspace-sweep unlock '${wt.path}'. To set an end, unlock it first and then use crewmill workspace-sweep lock.`,
    ]);
    expect(f.logs.join('\n')).toContain(
      'kept workspace wks_locked_seat ("Shop wks_locked_seat"): worktree is locked',
    );

    // Not again on armed passes.
    f.advance(PASS_EVERY_MS + 1000);
    expect(workspaceSweep(f.deps())).toBe('swept');
    f.advance(PASS_EVERY_MS + 1000);
    expect(workspaceSweep(f.deps())).toBe('swept');
    expect(f.told).toHaveLength(1);

    // A changed reason is told again.
    gitRun(f.productCheckout, ['worktree', 'unlock', wt.path]);
    gitRun(f.productCheckout, [
      'worktree',
      'lock',
      '--reason',
      'kept for 4180',
      wt.path,
    ]);
    f.advance(PASS_EVERY_MS + 1000);
    workspaceSweep(f.deps());
    expect(f.told).toHaveLength(2);
    expect(f.told[1]).toContain('("kept for 4180")');

    // Unlocked for a pass, then locked with the same reason: told again.
    gitRun(f.productCheckout, ['worktree', 'unlock', wt.path]);
    setTreeTimes(wt.gitDir, OLD_TIME);
    f.advance(PASS_EVERY_MS + 1000);
    workspaceSweep(f.deps());
    gitRun(f.productCheckout, [
      'worktree',
      'lock',
      '--reason',
      'kept for 4180',
      wt.path,
    ]);
    f.advance(PASS_EVERY_MS + 1000);
    workspaceSweep(f.deps());
    expect(f.told.filter((one) => one.includes('kept for 4180'))).toHaveLength(
      2,
    );
    expect(f.archivedCalls).toEqual([]);
  });

  test('a locked worktree is told only when the lock is all that keeps it', () => {
    const f = makeFixture();
    const wt = addPaseoWorktree(f, 'shop-locked-dirty');
    addFinished(f, 'wks_locked_dirty', wt.path);
    writeFileSync(join(wt.path, 'notes.txt'), 'work\n');
    setTreeTimes(wt.path, OLD_TIME);
    gitRun(f.productCheckout, [
      'worktree',
      'lock',
      '--reason',
      'keep',
      wt.path,
    ]);
    expect(workspaceSweep(f.deps())).toBe('dry');
    expect(f.told).toEqual([]);
    expect(f.logs.join('\n')).toContain(
      'kept workspace wks_locked_dirty ("Shop wks_locked_dirty"): worktree is locked',
    );
  });

  test('a lock told on a pass refused further on is not told again on the next tick', () => {
    const f = makeFixture();
    armed(f, { lastPass: iso(BASE_TIME - PASS_EVERY_MS - 1000) });
    const wt = addPaseoWorktree(f, 'shop-locked-refused');
    addFinished(f, 'wks_locked_refused', wt.path);
    gitRun(f.productCheckout, ['worktree', 'lock', '--reason', 'r', wt.path]);
    f.setBeforeSecondGather(() => chmodSync(f.paseoWorktrees, 0o775));
    expect(workspaceSweep(f.deps())).toBe('refused');
    expect(f.told).toHaveLength(1);
    chmodSync(f.paseoWorktrees, 0o700);
    f.advance(QUICK_EVERY_MS + 60_000);
    workspaceSweep(f.deps());
    expect(f.told).toHaveLength(1);
  });

  test('a locked worktree of an unfinished group is not told', () => {
    const f = makeFixture();
    const wt = addPaseoWorktree(f, 'shop-locked-live');
    addFinished(f, 'wks_locked_live', wt.path);
    f.agents.push({
      id: 'locked-live-agent',
      status: 'running',
      cwd: wt.path,
      archivedAt: null,
      updatedAt: iso(RECENT_TIME),
      workspaceId: 'wks_locked_live',
    });
    gitRun(f.productCheckout, [
      'worktree',
      'lock',
      '--reason',
      'busy',
      wt.path,
    ]);
    expect(workspaceSweep(f.deps())).toBe('dry');
    expect(f.told).toEqual([]);
  });
});

describe('the quick lane for merged or closed pull requests (issue 4904)', () => {
  /** A finished workspace whose worktree changed 2 h ago and whose HEAD is a merged PR's head. */
  function mergedGroup(f: Fixture, name: string, id: string, state = 'merged') {
    const wt = addPaseoWorktree(f, name, BASE_TIME - 2 * 3_600_000);
    addFinished(f, id, wt.path);
    f.prBySha.set(wt.head, [
      {
        number: 4321,
        state: 'closed',
        merged_at: state === 'merged' ? iso(BASE_TIME - 3 * 3_600_000) : null,
        head: { sha: wt.head },
      },
    ]);
    return wt;
  }

  test('doctor reads the exact starts of orphan holders and reports other worktrees without stopping them', async () => {
    const { readOnlyRunner } = await import('../setup/changes.ts');
    const f = makeFixture();
    const held = mergedGroup(f, 'doctor-process', 'wks_busy');
    strayServer(f, held.path);
    const idle = mergedGroup(f, 'doctor-next', 'wks_next');
    writeFileSync(join(idle.path, 'notes'), 'untracked');
    setTreeTimes(idle.path, OLD_TIME);
    const deps = f.deps();
    const inspected: string[][] = [];
    const checks = workspaceChecks({
      ...deps,
      run: readOnlyRunner((cmd, args, opts) => {
        if (cmd === 'ps') inspected.push([...args]);
        return deps.run(cmd, args, opts);
      }, 'doctor workspace'),
    });
    expect(inspected).toContainEqual(['-o', 'pid=,lstart=', '-p', '7001,7002']);
    expect(
      checks.find((one) => one.name.includes('wks_busy'))?.repair,
    ).toBeUndefined();
    expect(
      checks.find((one) => one.name.includes('wks_next'))?.repair,
    ).toBeDefined();
    expect(f.killCalls).toHaveLength(0);
    expect(f.archivedCalls).toHaveLength(0);
  });

  test('doctor reports tracked edits and ignored files without a repair', () => {
    const f = makeFixture();
    const wt = mergedGroup(f, 'doctor-dirty', 'wks_dirty');
    writeFileSync(join(wt.path, 'untracked.txt'), 'keep');
    const tracked = gitRun(wt.path, ['ls-files']).split('\n')[0]!;
    writeFileSync(join(wt.path, tracked), 'tracked edit');
    setTreeTimes(wt.path, OLD_TIME);
    const preview = () =>
      workspaceChecks(f.deps()).find((check) =>
        check.name.includes('wks_dirty'),
      );
    expect(preview()).toMatchObject({ ok: false });
    expect(preview()?.repair).toBeUndefined();
    gitRun(wt.path, ['restore', '--', tracked]);
    const ignored = join(wt.path, 'private-output');
    writeFileSync(ignored, 'keep too');
    const exclude = gitRun(wt.path, [
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'info/exclude',
    ]);
    writeFileSync(exclude, 'private-output\n');
    setTreeTimes(wt.path, OLD_TIME);
    expect(preview()?.repair).toBeUndefined();
    expect(readFileSync(ignored, 'utf8')).toBe('keep too');
    expect(f.archivedCalls).toEqual([]);
  });

  test('doctor isolates a nested checkout and rejects an unsafe or failed backup', async () => {
    const f = makeFixture();
    const nested = mergedGroup(f, 'nested', 'wks_nested');
    const child = join(nested.path, 'embedded');
    mkdirSync(child);
    gitRun(child, ['init', '-q']);
    writeFileSync(join(child, 'unpublished'), 'inside');
    const tree = mergedGroup(f, 'backup', 'wks_backup');
    writeFileSync(join(tree.path, 'notes.txt'), 'untouched');
    setTreeTimes(nested.path, OLD_TIME);
    setTreeTimes(tree.path, OLD_TIME);
    const deps = f.deps();
    const previews = workspaceChecks(deps);
    expect(
      previews.find((one) => one.name.includes('wks_nested'))?.repair,
    ).toBeUndefined();
    const plan = previews.find((one) =>
      one.name.includes('wks_backup'),
    )!.repair!;
    const root = join(f.factoryHome, 'kept-changes');
    const target = join(f.home, 'other');
    mkdirSync(target);
    symlinkSync(target, root);
    await expect(plan.apply()).rejects.toThrow(/unsafe/);
    expect(readdirSync(target)).toEqual([]);
    rmSync(root);
    mkdirSync(root, { mode: 0o700 });
    chmodSync(root, 0o777);
    await expect(plan.apply()).rejects.toThrow(/unsafe/);
    chmodSync(root, 0o700);
    const wrong = workspaceChecks({
      ...deps,
      lstat: (one) => {
        const stat = deps.lstat(one);
        if (one === root) stat.uid = deps.uid + 1;
        return stat;
      },
    }).find((check) => check.name.includes('wks_backup'))!.repair!;
    await expect(wrong.apply()).rejects.toThrow(/unsafe/);
    const failAfterCopy = workspaceChecks({
      ...deps,
      run: (command, args, options) => {
        if (
          command === 'git' &&
          args.includes('worktree') &&
          args.includes('list') &&
          readdirSync(root).length
        )
          throw new Error('late listing failed');
        return deps.run(command, args, options);
      },
    }).find((check) => check.name.includes('wks_backup'))!.repair!;
    await expect(failAfterCopy.apply()).rejects.toThrow(/late listing failed/);
    expect(readdirSync(root)).toEqual([]);
    expect(readFileSync(join(tree.path, 'notes.txt'), 'utf8')).toBe(
      'untouched',
    );
    expect(readFileSync(join(child, 'unpublished'), 'utf8')).toBe('inside');
    expect(f.archivedCalls).toEqual([]);
  });

  test('doctor archives only after saving the exact untracked leftovers of a merged worktree', async () => {
    const f = makeFixture();
    const wt = mergedGroup(f, 'doctor-leftovers', 'wks_doctor');
    const file = join(wt.path, 'leftover.txt');
    writeFileSync(file, 'untracked notes');
    setTreeTimes(wt.path, OLD_TIME);
    const checks = () => workspaceChecks(f.deps());
    const repair = checks().find((one) =>
      one.name.includes('wks_doctor'),
    )!.repair!;
    expect(f.archivedCalls).toEqual([]);
    writeFileSync(file, 'new notes');
    setTreeTimes(wt.path, OLD_TIME);
    await expect(repair.apply()).rejects.toThrow(/changed/);
    expect(f.archivedCalls).toEqual([]);
    await checks()
      .find((one) => one.name.includes('wks_doctor'))!
      .repair!.apply();
    expect(f.archivedCalls).toHaveLength(1);
    const saved = join(f.factoryHome, 'kept-changes');
    expect(
      readFileSync(
        join(saved, readdirSync(saved)[0]!, 'untracked', 'leftover.txt'),
        'utf8',
      ),
    ).toBe('new notes');
  });

  test.each(['merged', 'closed'])(
    'archives a finished group of a %s PR on the next hourly pass',
    (state) => {
      const f = makeFixture();
      armed(f);
      const wt = mergedGroup(f, 'shop-quick', 'wks_quick', state);
      f.advance(QUICK_EVERY_MS);
      expect(workspaceSweep(f.deps())).toBe('dry');
      expect(f.logs.join('\n')).toContain(
        `would archive workspace wks_quick ("Shop wks_quick") in the quick lane: no non-archived agent; clean, unchanged 1 h+, HEAD of ${state} PR #4321`,
      );
      expect(f.archivedCalls).toEqual([]);
      // Too soon for the next quick pass.
      f.advance(QUICK_EVERY_MS - 60_000);
      expect(workspaceSweep(f.deps())).toBe('waiting');
      f.advance(60_000);
      expect(workspaceSweep(f.deps())).toBe('swept');
      expect(f.archivedCalls).toEqual([['workspace', 'archive', 'wks_quick']]);
      // The quick lane tells the lead nothing: the daily summary counts it.
      expect(f.told).toEqual([]);
      const state2 = readState(f);
      expect(state2.lastPass).toBe(iso(BASE_TIME));
      expect((state2.quick as { tally: unknown }).tally).toEqual({
        archived: 1,
        stopped: 0,
      });
      expect(existsSync(wt.path)).toBe(true);
    },
  );

  test('keeps every guard: open PR, changed between passes, not armed, an agent not archived', () => {
    const f = makeFixture();
    armed(f);
    const changed = mergedGroup(f, 'shop-quick-changed', 'wks_changed');
    const open = addPaseoWorktree(
      f,
      'shop-quick-open',
      BASE_TIME - 2 * 3_600_000,
    );
    addFinished(f, 'wks_open', open.path);
    f.prBySha.set(open.head, [
      { number: 77, state: 'open', merged_at: null, head: { sha: open.head } },
    ]);
    const closedAgent = mergedGroup(
      f,
      'shop-quick-closed-agent',
      'wks_closed_agent',
    );
    f.agents.push({
      id: 'closed-not-archived',
      status: 'closed',
      cwd: closedAgent.path,
      archivedAt: null,
      updatedAt: iso(OLD_TIME),
      labels: { role: 'alpha-pages' },
      workspaceId: 'wks_closed_agent',
    });

    f.advance(QUICK_EVERY_MS);
    expect(workspaceSweep(f.deps())).toBe('dry');
    const log = f.logs.join('\n');
    expect(log).toContain('would archive workspace wks_changed');
    expect(log).not.toContain('wks_open');
    expect(log).not.toContain('wks_closed_agent');

    // A file in the listed worktree changes before the next pass.
    const sec = (BASE_TIME + QUICK_EVERY_MS + 60_000) / 1000;
    utimesSync(join(changed.path, 'README.md'), sec, sec);
    f.advance(QUICK_EVERY_MS + 60_000);
    expect(workspaceSweep(f.deps())).toBe('dry');
    expect(f.archivedCalls).toEqual([]);
    expect(f.logs.join('\n')).toContain(
      'kept workspace wks_changed ("Shop wks_changed") in the quick lane: changed in the last 1 h',
    );

    // Not armed: lists but never archives.
    const g = makeFixture();
    mergedGroup(g, 'shop-quick-unarmed', 'wks_unarmed');
    for (let pass = 0; pass < 3; pass += 1) {
      workspaceSweep(g.deps());
      g.advance(QUICK_EVERY_MS + 60_000);
    }
    expect(g.archivedCalls).toEqual([]);
    expect(g.logs.join('\n')).toContain('would archive workspace wks_unarmed');
  });

  test('stops a stray dev server in a merged group, then archives it, over four hourly passes', () => {
    const f = makeFixture();
    armed(f);
    const wt = mergedGroup(f, 'shop-realtime-4428', 'wks_4428');
    strayServer(f, wt.path);
    const passes: string[] = [];
    for (let pass = 0; pass < 4; pass += 1) {
      f.advance(QUICK_EVERY_MS + 60_000);
      passes.push(workspaceSweep(f.deps()));
    }
    expect(passes).toEqual(['dry', 'swept', 'dry', 'swept']);
    expect(f.killCalls).toEqual([
      ['-TERM', '7001'],
      ['-TERM', '7002'],
    ]);
    expect(f.archivedCalls).toEqual([['workspace', 'archive', 'wks_4428']]);
  });

  test('the lanes keep their own state: a daily listing survives hourly passes that archive a merged group', () => {
    const f = makeFixture();
    const daily = addPaseoWorktree(f, 'shop-daily-a');
    addFinished(f, 'wks_daily_a', daily.path);
    // An armed daily pass lists A.
    armed(f, { lastPass: iso(BASE_TIME - PASS_EVERY_MS - 1000) });
    expect(workspaceSweep(f.deps())).toBe('swept');
    expect(f.archivedCalls).toEqual([]);
    const listed = readState(f);
    expect(Object.keys(listed.listedWorkspaces as object)).toEqual([
      'wks_daily_a',
    ]);

    mergedGroup(f, 'shop-quick-b', 'wks_quick_b');
    for (let hour = 0; hour < 3; hour += 1) {
      f.advance(QUICK_EVERY_MS + 60_000);
      workspaceSweep(f.deps());
    }
    expect(f.archivedCalls).toEqual([['workspace', 'archive', 'wks_quick_b']]);
    const after = readState(f);
    for (const key of ['lastPass', 'listedAt', 'listedWorkspaces', 'armed'])
      expect(after[key]).toEqual(listed[key]);

    f.advance(PASS_EVERY_MS - 3 * (QUICK_EVERY_MS + 60_000) + 1000);
    expect(workspaceSweep(f.deps())).toBe('swept');
    expect(f.archivedCalls).toEqual([
      ['workspace', 'archive', 'wks_quick_b'],
      ['workspace', 'archive', 'wks_daily_a'],
    ]);
    expect(f.told).toEqual([
      'workspace-sweep: archived 2 workspaces, removed 0 worktrees (see workspace-sweep.log)',
    ]);
  });

  test('the next ordinary daily summary counts quick and pressure work exactly once', () => {
    const f = makeFixture();
    f.setArchiveRemoves('last');
    const tree = addPaseoWorktree(f, 'summary-pressure');
    addFinished(f, 'wks_early', tree.path);
    armed(f, {
      lastPass: iso(BASE_TIME - PASS_EVERY_MS),
      quick: {
        at: iso(BASE_TIME),
        workspaces: {},
        stops: {},
        tally: { archived: 3, stopped: 2 },
      },
    });
    expect(workspaceSweep(f.deps({ early: true }))).toBe('swept');
    f.advance(4 * 3600000);
    expect(workspaceSweep(f.deps({ early: true }))).toBe('swept');
    expect(f.archivedCalls).toEqual([['workspace', 'archive', 'wks_early']]);
    expect(f.told).toEqual([]);
    f.advance(PASS_EVERY_MS);
    expect(workspaceSweep(f.deps())).toBe('swept');
    expect(f.told).toEqual([
      expect.stringContaining(
        'archived 4 workspaces, removed 0 worktrees, stopped 2 processes',
      ),
    ]);
    f.advance(PASS_EVERY_MS);
    expect(workspaceSweep(f.deps())).toBe('swept');
    expect(f.told).toHaveLength(1);
  });

  test('quick-lane counts told in a refused daily summary are not told again', () => {
    const f = makeFixture();
    armed(f, { lastPass: iso(BASE_TIME - PASS_EVERY_MS - 1000) });
    const wt = f.addWorktree(
      join(f.scratchRoot, 'platform', 'wt-refused-summary'),
      'platform/refused-summary',
      { push: true, extraCommit: true },
    );
    expect(workspaceSweep(f.deps())).toBe('swept');
    expect(f.told).toEqual([]);
    // Quick passes since then archived 2 workspaces and stopped 1 process.
    f.advance(PASS_EVERY_MS + 1000);
    writeFileSync(
      join(f.factoryHome, 'workspace-sweep.json'),
      JSON.stringify({
        ...readState(f),
        quick: {
          at: iso(BASE_TIME + PASS_EVERY_MS),
          workspaces: {},
          stops: {},
          tally: { archived: 2, stopped: 1 },
        },
      }),
    );
    // The worktree turns into a link right before its removal.
    let late = false;
    let checks = 0;
    f.setBeforeSecondGather(() => {
      late = true;
    });
    const result = workspaceSweep(
      f.deps({
        lstat: (path) => {
          const stat = lstatSync(path);
          if (late && path === wt.path && (checks += 1) >= 2)
            return Object.assign(
              Object.create(Object.getPrototypeOf(stat)),
              stat,
              { isSymbolicLink: () => true },
            );
          return stat;
        },
      }),
    );
    expect(result).toBe('refused');
    expect(f.told).toEqual([
      'workspace-sweep: archived 2 workspaces, removed 0 worktrees, stopped 1 processes (stopped early; see workspace-sweep.log)',
    ]);
    // The daily lane reruns on the next tick and removes it, counting only its own work.
    f.advance(QUICK_EVERY_MS + 60_000);
    expect(workspaceSweep(f.deps())).toBe('swept');
    expect(f.told).toEqual([
      'workspace-sweep: archived 2 workspaces, removed 0 worktrees, stopped 1 processes (stopped early; see workspace-sweep.log)',
      'workspace-sweep: archived 0 workspaces, removed 1 worktrees (see workspace-sweep.log)',
    ]);
  });

  test('a daily inventory includes unchanged quick holds, and only hourly passes set quickOnly', () => {
    const f = makeFixture();
    armed(f);
    const dirty = mergedGroup(f, 'quick-report', 'wks_dirty_quick');
    writeFileSync(join(dirty.path, 'local-notes.txt'), 'unsaved');
    const reason = 'has uncommitted or untracked changes';
    const hourly = vi.fn();
    const report = sweepReport('workspace', (line) => f.logs.push(line));
    const deps = f.deps({
      quickOnly: hourly,
      quickKept: report.quickKept,
      out: report.out,
    });
    f.advance(QUICK_EVERY_MS + 60_000);
    workspaceSweep(f.deps({ quickOnly: hourly }));
    expect(hourly).toHaveBeenCalledTimes(1);
    expect(f.logs.join('\n')).toContain('in the quick lane: ' + reason);
    f.logs.length = 0;
    f.advance(PASS_EVERY_MS);
    const result = workspaceSweep(deps);
    expect(result).toBe('swept');
    expect(hourly).toHaveBeenCalledTimes(1);
    expect(f.logs.join('\n')).not.toContain('in the quick lane: ' + reason);
    const monday = Date.parse('2026-12-07T00:00:00Z');
    report.workspaceResult(
      result,
      f.factoryHome,
      f.scratchRoot,
      new Date(monday),
    );
    expect(
      sweepLines(f.factoryHome, new Date(monday + 7 * 86400000))[0],
    ).toContain('1 ' + reason);
  });

  test('waiting lists every finished workspace once, with the lane reasons', () => {
    const f = makeFixture();
    armed(f, { lastPass: iso(BASE_TIME - PASS_EVERY_MS - 1000) });
    const quick = mergedGroup(f, 'shop-wait-quick', 'wks_wait_quick');
    const young = addPaseoWorktree(f, 'shop-wait-young', RECENT_TIME);
    addFinished(f, 'wks_wait_young', young.path);
    void quick;
    expect(workspaceSweep(f.deps())).toBe('swept');
    expect(readWorkspaceSweepWaiting(f.factoryHome)).toEqual({
      at: iso(BASE_TIME),
      count: 2,
      reasons: [
        ['changed in the last 48 h', 1],
        ['listed for the next quick pass', 1],
      ],
      review: [],
    });
    // An hourly pass carries the daily reason and keeps one entry each.
    f.advance(QUICK_EVERY_MS + 60_000);
    expect(workspaceSweep(f.deps())).toBe('swept');
    expect(readWorkspaceSweepWaiting(f.factoryHome)?.reasons).toEqual([
      ['changed in the last 48 h', 1],
    ]);
  });

  test('a daily pass 20 min after a quick listing does not act on it: quick items wait 45 min', () => {
    const f = makeFixture();
    armed(f, {
      lastPass: iso(BASE_TIME + QUICK_EVERY_MS + 20 * 60_000 - PASS_EVERY_MS),
    });
    mergedGroup(f, 'shop-quick-young', 'wks_young_listing');
    f.advance(QUICK_EVERY_MS);
    expect(workspaceSweep(f.deps())).toBe('dry');
    expect(f.logs.join('\n')).toContain(
      'would archive workspace wks_young_listing',
    );
    // The daily pass is due 20 min later and runs a quick pass with it.
    f.advance(20 * 60_000);
    expect(workspaceSweep(f.deps())).toBe('swept');
    expect(f.archivedCalls).toEqual([]);
    f.advance(QUICK_EVERY_MS);
    expect(workspaceSweep(f.deps())).toBe('swept');
    expect(f.archivedCalls).toEqual([
      ['workspace', 'archive', 'wks_young_listing'],
    ]);
  });

  test('QUICK_LISTING_GOOD_MS: a stale quick listing only lists again', () => {
    const f = makeFixture();
    armed(f);
    mergedGroup(f, 'shop-quick-stale', 'wks_stale');
    f.advance(QUICK_EVERY_MS);
    expect(workspaceSweep(f.deps())).toBe('dry');
    f.advance(QUICK_LISTING_GOOD_MS + 60_000);
    expect(workspaceSweep(f.deps())).not.toBe('refused');
    expect(f.archivedCalls).toEqual([]);
  });
});

/**
 * What a squash merge leaves: another session pushes one more commit on top
 * of `wt` from a clone of its own, as pull request `number`'s final head
 * (GitHub's `refs/pull/<n>/head`), and the branch is deleted on origin. GitHub
 * lists the pull request for both commits. The product checkout never had the
 * final head, so the sweep has to fetch it. Returns the final head.
 */
function finishElsewhere(
  f: Fixture,
  wt: { path: string; head: string; gitDir: string },
  branch: string,
  number: number,
  state = 'merged',
  ageMs = OLD_TIME,
): string {
  const clone = join(f.base, `clone-${String(number)}`);
  gitRun(f.base, ['clone', '-q', join(f.base, 'origin.git'), clone]);
  gitRun(clone, ['config', 'user.email', 'test@example.com']);
  gitRun(clone, ['config', 'user.name', 'Test']);
  gitRun(clone, ['checkout', '-q', wt.head]);
  writeFileSync(join(clone, 'later.txt'), 'pushed by a later session\n');
  gitRun(clone, ['add', 'later.txt']);
  gitRun(clone, ['commit', '-qm', 'later commit']);
  const finalHead = gitRun(clone, ['rev-parse', 'HEAD']);
  gitRun(clone, [
    'push',
    '-q',
    'origin',
    `HEAD:refs/pull/${String(number)}/head`,
  ]);
  gitRun(f.productCheckout, ['push', '-q', 'origin', '--delete', branch]);
  const pr = {
    number,
    state: 'closed',
    merged_at: state === 'merged' ? '2026-12-07T00:00:00Z' : null,
    head: { sha: finalHead },
  };
  f.prBySha.set(wt.head, [pr]);
  f.prBySha.set(finalHead, [pr]);
  setTreeTimes(wt.path, ageMs);
  setTreeTimes(wt.gitDir, ageMs);
  return finalHead;
}

/** One more local commit in `wt` that no pull request holds; GitHub is made to list `number` for it anyway. */
function commitAhead(
  f: Fixture,
  wt: { path: string; head: string; gitDir: string },
  ageMs = OLD_TIME,
): string {
  writeFileSync(join(wt.path, 'more.txt'), 'only here\n');
  gitRun(wt.path, ['add', 'more.txt']);
  gitRun(wt.path, ['commit', '-qm', 'only here']);
  const head = gitRun(wt.path, ['rev-parse', 'HEAD']);
  f.prBySha.set(head, f.prBySha.get(wt.head) ?? []);
  setTreeTimes(wt.path, ageMs);
  setTreeTimes(wt.gitDir, ageMs);
  return head;
}

const hasCommit = (repo: string, sha: string) =>
  spawnSync('git', ['-C', repo, 'cat-file', '-e', `${sha}^{commit}`]).status ===
  0;

describe('a HEAD inside a merged or closed pull request (issue 226)', () => {
  test.each(['merged', 'closed'])(
    'the daily lane removes a worktree whose HEAD is inside a %s PR whose branch is gone, fetching its final head without writing a ref',
    (state) => {
      const f = makeFixture();
      const branch = 'platform/inside';
      const wt = f.addWorktree(
        join(f.scratchRoot, 'platform', 'wt-inside'),
        branch,
        { push: true, extraCommit: true },
      );
      const finalHead = finishElsewhere(f, wt, branch, 3101, state);
      expect(hasCommit(f.productCheckout, finalHead)).toBe(false);
      // A checkout that mirrors pull requests: a fetch of refs/pull/<n>/head
      // would update refs/remotes/origin/pr/<n> through this refspec.
      gitRun(f.productCheckout, [
        'config',
        '--add',
        'remote.origin.fetch',
        '+refs/pull/*/head:refs/remotes/origin/pr/*',
      ]);
      const refsBefore = gitRun(f.productCheckout, ['for-each-ref']);

      expect(workspaceSweep(f.deps())).toBe('dry');
      expect(f.logs.join('\n')).toContain(
        `would remove worktree ${JSON.stringify(wt.path)} (${wt.head.slice(0, 9)}): clean, unchanged 48 h+, HEAD inside ${state} PR #3101`,
      );
      expect(hasCommit(f.productCheckout, finalHead)).toBe(true);
      expect(gitRun(f.productCheckout, ['for-each-ref'])).toBe(refsBefore);
      expect(existsSync(join(f.productCheckout, '.git', 'FETCH_HEAD'))).toBe(
        false,
      );

      f.advance(PASS_EVERY_MS + 1000);
      expect(workspaceSweep(f.deps())).toBe('swept');
      expect(f.removeCalls).toHaveLength(1);
      expect(existsSync(wt.path)).toBe(false);
    },
    20_000,
  );

  test('a final head already here is not fetched, and a merged PR is preferred over a closed one', () => {
    const f = makeFixture();
    const branch = 'platform/both';
    const wt = f.addWorktree(
      join(f.scratchRoot, 'platform', 'wt-both'),
      branch,
      {
        push: true,
        extraCommit: true,
      },
    );
    const finalHead = finishElsewhere(f, wt, branch, 3302, 'closed');
    f.prBySha.set(wt.head, [
      ...(f.prBySha.get(wt.head) ?? []),
      {
        number: 3301,
        state: 'closed',
        merged_at: '2026-12-07T00:00:00Z',
        head: { sha: finalHead },
      },
    ]);
    gitRun(f.productCheckout, [
      'fetch',
      '-q',
      '--no-write-fetch-head',
      'origin',
      'refs/pull/3302/head',
    ]);
    expect(hasCommit(f.productCheckout, finalHead)).toBe(true);
    const base = f.deps();
    const fetches: string[][] = [];
    const deps = f.deps({
      run: (command, args, options) => {
        if (command === 'git' && args.includes('fetch')) fetches.push(args);
        return base.run(command, args, options);
      },
    });
    expect(workspaceSweep(deps)).toBe('dry');
    expect(f.logs.join('\n')).toContain(
      `would remove worktree ${JSON.stringify(wt.path)} (${wt.head.slice(0, 9)}): clean, unchanged 48 h+, HEAD inside merged PR #3301`,
    );
    expect(fetches).toEqual([]);
  }, 20_000);

  test('the daily lane keeps a HEAD ahead of the final head, a dirty tree, a live session, an unreadable final head and a detached HEAD', () => {
    const f = makeFixture();
    const add = (name: string, push = true) =>
      f.addWorktree(join(f.scratchRoot, 'platform', name), `platform/${name}`, {
        push,
        extraCommit: true,
      });
    const ahead = add('wt-ahead');
    finishElsewhere(f, ahead, 'platform/wt-ahead', 3201);
    const aheadHead = commitAhead(f, ahead);

    const dirty = add('wt-dirty');
    finishElsewhere(f, dirty, 'platform/wt-dirty', 3202);
    writeFileSync(join(dirty.path, 'README.md'), 'modified\n');

    const live = add('wt-live');
    finishElsewhere(f, live, 'platform/wt-live', 3203);
    f.agents.push({
      id: '3333cccc-3333-3333-3333-333333333333',
      status: 'closed',
      cwd: live.path,
      archivedAt: null,
      updatedAt: iso(OLD_TIME),
      labels: { role: 'backend-b' },
      workspaceId: null,
    });

    // GitHub lists a pull request whose final head origin does not have.
    const lost = add('wt-lost', false);
    f.prBySha.set(lost.head, [
      {
        number: 3204,
        state: 'closed',
        merged_at: '2026-12-07T00:00:00Z',
        head: { sha: '1'.repeat(40) },
      },
    ]);

    const detached = add('wt-detached', false);
    gitRun(detached.path, ['checkout', '-q', '--detach']);
    setTreeTimes(detached.path, OLD_TIME);
    setTreeTimes(detached.gitDir, OLD_TIME);

    expect(workspaceSweep(f.deps())).toBe('dry');
    const log = f.logs.join('\n');
    const kept = (wt: { path: string }, head: string, why: string) =>
      expect(log).toContain(
        `kept worktree ${JSON.stringify(wt.path)} (${head.slice(0, 9)}): ${why}`,
      );
    kept(ahead, aheadHead, 'HEAD is not on origin or a merged/closed PR');
    kept(dirty, dirty.head, 'has uncommitted or untracked changes');
    kept(live, live.head, 'used by a live session');
    kept(lost, lost.head, 'the head of merged PR #3204 could not be read');
    kept(
      detached,
      detached.head,
      'detached HEAD is not on origin or a merged/closed PR',
    );
    expect(log).not.toContain('would remove worktree');

    f.advance(PASS_EVERY_MS + 1000);
    workspaceSweep(f.deps());
    expect(f.removeCalls).toEqual([]);
    for (const wt of [ahead, dirty, live, lost, detached])
      expect(existsSync(wt.path)).toBe(true);
  }, 20_000);

  test.each(['merged', 'closed'])(
    'the quick lane archives a finished group whose HEAD is inside a %s PR',
    (state) => {
      const f = makeFixture();
      armed(f);
      const age = BASE_TIME - 2 * 3_600_000;
      const wt = addPaseoWorktree(f, 'shop-inside', age);
      finishElsewhere(f, wt, 'alpha/shop-inside', 4401, state, age);
      addFinished(f, 'wks_inside', wt.path);

      f.advance(QUICK_EVERY_MS);
      expect(workspaceSweep(f.deps())).toBe('dry');
      expect(f.logs.join('\n')).toContain(
        `would archive workspace wks_inside ("Shop wks_inside") in the quick lane: no non-archived agent; clean, unchanged 1 h+, HEAD inside ${state} PR #4401`,
      );
      f.advance(QUICK_EVERY_MS);
      expect(workspaceSweep(f.deps())).toBe('swept');
      expect(f.archivedCalls).toEqual([['workspace', 'archive', 'wks_inside']]);
    },
    20_000,
  );

  test('the quick lane does not archive a HEAD ahead of the final head, an unreadable final head, a dirty tree or a live session', () => {
    const f = makeFixture();
    armed(f);
    const age = BASE_TIME - 2 * 3_600_000;

    const ahead = addPaseoWorktree(f, 'shop-ahead', age);
    finishElsewhere(f, ahead, 'alpha/shop-ahead', 4501, 'merged', age);
    commitAhead(f, ahead, age);
    addFinished(f, 'wks_ahead', ahead.path);

    const lost = addPaseoWorktree(f, 'shop-lost', age);
    f.prBySha.set(lost.head, [
      {
        number: 4502,
        state: 'closed',
        merged_at: iso(age),
        head: { sha: '1'.repeat(40) },
      },
    ]);
    addFinished(f, 'wks_lost', lost.path);

    const dirty = addPaseoWorktree(f, 'shop-dirty', age);
    finishElsewhere(f, dirty, 'alpha/shop-dirty', 4503, 'merged', age);
    writeFileSync(join(dirty.path, 'notes.txt'), 'untracked\n');
    addFinished(f, 'wks_dirty', dirty.path);

    const live = addPaseoWorktree(f, 'shop-live', age);
    finishElsewhere(f, live, 'alpha/shop-live', 4504, 'merged', age);
    addFinished(f, 'wks_live', live.path);
    f.agents.push({
      id: 'live-not-archived',
      status: 'closed',
      cwd: live.path,
      archivedAt: null,
      updatedAt: iso(OLD_TIME),
      labels: { role: 'alpha-pages' },
      workspaceId: 'wks_live',
    });

    f.advance(QUICK_EVERY_MS);
    expect(workspaceSweep(f.deps())).toBe('dry');
    const log = f.logs.join('\n');
    expect(log).not.toContain('would archive workspace');
    expect(log).toContain(
      'kept workspace wks_dirty ("Shop wks_dirty") in the quick lane: has uncommitted or untracked changes',
    );
    f.advance(QUICK_EVERY_MS);
    workspaceSweep(f.deps());
    expect(f.archivedCalls).toEqual([]);
  }, 20_000);

  test('crewmill status names the workspaces kept with a detached HEAD or no pull request', () => {
    const f = makeFixture();
    armed(f, { lastPass: iso(BASE_TIME - PASS_EVERY_MS - 1000) });
    const noPr = f.addWorktree(
      join(f.paseoWorktrees, 'shop-no-pr'),
      'alpha/no-pr',
      {
        push: false,
        extraCommit: true,
      },
    );
    addFinished(f, 'wks_no_pr', noPr.path);
    const detached = f.addWorktree(
      join(f.paseoWorktrees, 'shop-detached'),
      'alpha/detached',
      { push: false, extraCommit: true },
    );
    gitRun(detached.path, ['checkout', '-q', '--detach']);
    setTreeTimes(detached.path, OLD_TIME);
    setTreeTimes(detached.gitDir, OLD_TIME);
    addFinished(f, 'wks_detached', detached.path);

    workspaceSweep(f.deps());
    expect(readWorkspaceSweepWaiting(f.factoryHome)?.review).toEqual([
      ['detached HEAD', ['wks_detached']],
      ['no pull request', ['wks_no_pr']],
    ]);
  }, 20_000);
});

test('outside both roots only an old, unchanged, saved worktree can go after a delivered notice', () => {
  const f = makeFixture();
  const outside = join(f.home, 'manual');
  const tree = (
    name: string,
    options: Parameters<typeof f.addWorktree>[2] = {},
  ) =>
    f.addWorktree(join(outside, name), name, {
      push: true,
      extraCommit: true,
      ...options,
    });
  const done = tree('finished');
  const dirty = tree('dirty', { dirtyTracked: true });
  const ignored = tree('ignored', { ignoredNodeModules: true });
  const moved = tree('moved');
  const unknown = tree('unknown');
  const unpublished = tree('unpublished', { push: false });
  const busy = tree('busy');
  const kept = tree('keep/one');
  const checkout = tree('installation/product');
  const parent = tree('parent');
  const recent = tree('recent');
  const open = tree('open');
  f.setOpenPaths([f.cwd, join(open.path, 'README.md')]);
  f.advance(6 * DAY);
  setTreeTimes(recent.path, BASE_TIME + 6 * DAY);
  const real = f.deps().run;
  const run: Runner = (command, args, options) => {
    if (command === 'git' && args.includes('--git-dir')) {
      if (args.includes(moved.path))
        return { code: 0, stdout: unknown.gitDir, stderr: '' };
      if (args.includes(unknown.path))
        return { code: 0, stdout: join(f.home, 'missing'), stderr: '' };
    }
    return real(command, args, options);
  };
  const deps = f.deps({
    run,
    keepFolders: [
      join(outside, 'keep'),
      checkout.path,
      join(parent.path, 'installation'),
    ],
  });
  f.agents.push({
    ...f.agents[0]!,
    id: PLATFORM_ID,
    cwd: join(busy.path, 'src'),
    workspaceId: 'another-project',
    labels: { team: 'another' },
  });
  expect(workspaceSweep({ ...deps, tell: () => false })).toBe('dry');
  expect(f.removeCalls).toHaveLength(0);
  f.advance(PASS_EVERY_MS + 1000);
  expect(workspaceSweep(deps)).toBe('swept');
  expect(f.told).toHaveLength(1);
  const why = (path: string) =>
    f.logs.find((line) =>
      line.startsWith('kept worktree ' + JSON.stringify(path)),
    ) ?? '';
  for (const changed of [dirty, ignored])
    expect(why(changed.path)).toContain('uncommitted or untracked');
  expect(why(moved.path)).toContain('registration changed');
  expect(why(unknown.path)).toContain('registration could not be proven');
  expect(why(unpublished.path)).toContain('HEAD is not on origin');
  expect(why(busy.path)).toContain('live session');
  expect(why(open.path)).toContain('process has it open');
  expect(why(kept.path)).toContain(join(outside, 'keep'));
  expect(why(checkout.path)).toContain('protected');
  expect(why(parent.path)).toContain('protected');
  expect(why(recent.path)).toContain('last 7 days');
  expect(
    f.logs.some((line) =>
      line.startsWith(
        'would remove worktree ' + JSON.stringify(f.productCheckout),
      ),
    ),
  ).toBe(false);
  expect(f.told[0]).toContain(done.path);
  expect(f.told[0]).toContain('finished');
  expect(f.removeCalls).toHaveLength(0);
  f.advance(QUICK_EVERY_MS + 1000);
  workspaceSweep(deps);
  expect(f.removeCalls).toHaveLength(0);
  f.advance(PASS_EVERY_MS + 1000);
  expect(workspaceSweep(deps)).toBe('swept');
  expect(f.removeCalls).toHaveLength(1);
  expect(f.removeCalls[0]).toEqual([
    '-C',
    f.productCheckout,
    '--no-optional-locks',
    '-c',
    'core.fsmonitor=false',
    'worktree',
    'remove',
    '--',
    done.path,
  ]);
  expect(existsSync(done.path)).toBe(false);
  for (const item of [
    dirty,
    ignored,
    moved,
    unknown,
    unpublished,
    busy,
    kept,
    checkout,
    parent,
    recent,
    open,
  ])
    expect(existsSync(item.path)).toBe(true);
  expect(f.told.filter((line) => line.includes(done.path))).toHaveLength(1);
});

test('a passed date reports once and only an explicit unlock starts normal listing', () => {
  const f = makeFixture();
  const tree = f.addWorktree(
    join(f.scratchRoot, "team's dated tree"),
    'dated',
    {
      push: true,
      extraCommit: true,
    },
  );
  const deps = f.deps();
  const change = (...args: string[]) =>
    changeWorktreeLock(deps.run, deps.repo, args, deps.out);
  expect(change('lock', tree.path, 'until', '2025-02-29')).toBe(2);
  expect(change('lock', tree.path, 'until', '2025-02-01')).toBe(0);
  expect(change('lock', tree.path, 'issue', '42')).toBe(1);
  expect(f.logs.join('\n')).toContain('already locked');
  f.advance(3 * DAY);
  workspaceSweep(deps);
  f.advance(PASS_EVERY_MS + 1000);
  workspaceSweep(deps);
  expect(f.told).toHaveLength(1);
  expect(f.told[0]).toContain(JSON.stringify(tree.path));
  expect(f.told[0]).toContain('date passed');
  expect(gitRun(deps.repo, ['worktree', 'list', '--porcelain'])).toContain(
    'locked until 2025-02-01',
  );
  // The operator can paste the whole notice command into a shell. Capture
  // the arguments the shell passed to the CLI and run them against real Git.
  const printed = f.told[0]!.split('run ')[1]!.slice(0, -1);
  const argv = execFileSync(
    '/bin/sh',
    ['-c', `crewmill() { printf '%s\\0' "$@"; }\n${printed}`],
    { encoding: 'utf8' },
  )
    .split('\0')
    .slice(0, -1);
  expect(argv).toEqual(['workspace-sweep', 'unlock', tree.path]);
  expect(change(...argv.slice(1))).toBe(0);

  f.advance(3 * DAY);
  workspaceSweep(deps);
  expect(existsSync(tree.path)).toBe(true);
  f.advance(PASS_EVERY_MS + 1000);
  workspaceSweep(deps);
  expect(existsSync(tree.path)).toBe(false);
});

test('an issue lock needs a confirmed closure and a date includes the last UTC day', () => {
  const now = new Date('2026-06-01T23:59:59Z');
  const state = (state: string, extra: Record<string, unknown> = {}) =>
    lockEnd('issue #42', now, PRODUCT_REPO, (cmd, args) => {
      expect(cmd).toBe('gh');
      expect(args[1]).toBe(`repos/${PRODUCT_REPO}/issues/42`);
      return {
        code: 0,
        stdout: JSON.stringify({ number: 42, state, ...extra }),
        stderr: '',
      };
    });
  expect(state('open')).toBeNull();
  expect(state('closed')).toBeTruthy();
  expect(state('unknown')).toBeNull();
  expect(state('closed', { pull_request: {} })).toBeNull();
  expect(state('closed', { number: 43 })).toBeNull();
  expect(
    lockEnd('until 2026-06-01', now, PRODUCT_REPO, () => {
      throw Error();
    }),
  ).toBeNull();
});

test('installation homes and enabled project checkouts are protected', () => {
  const f = makeFixture();
  writeFileSync(
    join(f.factoryHome, 'projects.json'),
    JSON.stringify({
      version: 1,
      projects: [
        { id: 'other', repo: 'other/repo', home: 'other', enabled: true },
      ],
    }),
  );
  const checkout = join(f.factoryHome, 'other', 'product');
  mkdirSync(checkout, { recursive: true });
  const program = join(f.home, 'linked-program');
  expect(
    installationCheckouts(f.home, f.factoryHome, (path) =>
      path === checkout ? program : path,
    ),
  ).toEqual(
    expect.arrayContaining([
      f.factoryHome,
      join(f.factoryHome, 'app'),
      join(f.factoryHome, 'product'),
      join(f.factoryHome, 'other', 'product'),
      program,
    ]),
  );
});

test('the next bounded daily batch continues after the last name and rechecks listed paths', () => {
  const paths = Array.from(
    { length: 67 },
    (_, index) => '/work/' + String(index).padStart(2, '0'),
  );
  const first = outsideBatch(paths);
  expect(first.deferred.size).toBe(35);
  const second = outsideBatch(paths, first.scanAfter, [paths[0]!]);
  expect(second.deferred.size).toBe(34);
  expect(second.deferred.has(paths[0]!)).toBe(false);
  expect(second.deferred.has(paths[32]!)).toBe(false);
  const third = outsideBatch(paths, second.scanAfter);
  expect(third.deferred.has(paths[66]!)).toBe(false);
  expect(third.scanAfter).toBe('');
});

function manualTree(f: Fixture, name: string) {
  return f.addWorktree(join(f.home, 'manual', name), name, {
    push: true,
    extraCommit: true,
  });
}

test('a listing made during the pass cannot authorize removal at 23 hours, and changing branches restarts the notice', () => {
  const f = makeFixture();
  const wt = manualTree(f, 'notice');
  f.advance(6 * DAY);
  const deps = f.deps();
  let delay = 2 * 3600000;

  // Delivery itself may take time after the job sampled its clock.
  deps.tell = (message) => {
    f.told.push(message);
    f.advance(delay);
    delay = 0;
    return true;
  };
  workspaceSweep(deps);
  expect(f.told).toHaveLength(1);
  f.advance(22 * 3600000 + 1000);
  workspaceSweep(deps);
  expect(f.told).toHaveLength(1);
  expect(f.removeCalls).toHaveLength(0);
  expect(existsSync(wt.path)).toBe(true);
  gitRun(wt.path, ['branch', '-m', 'second-branch']);
  f.advance(8 * DAY);
  workspaceSweep(deps);
  expect(f.told).toHaveLength(2);
  expect(f.told[1]).toContain('second-branch');
  gitRun(wt.path, ['reset', '--hard', 'HEAD^']);
  f.advance(8 * DAY);
  workspaceSweep(deps);
  expect(f.told).toHaveLength(3);
  expect(f.removeCalls).toHaveLength(0);
});

test('unknown session locations, nested registrations and linked ancestors keep otherwise eligible outside worktrees', () => {
  const f = makeFixture();
  const parent = manualTree(f, 'nested');
  const child = f.addWorktree(join(parent.path, 'child'), 'child', {
    push: true,
  });
  const linked = manualTree(f, 'linked');
  const orphan = manualTree(f, 'orphan');
  f.advance(7 * DAY);
  const alias = join(f.home, 'alias');
  symlinkSync(join(f.home, 'manual'), alias);
  const deps = f.deps();
  const run: Runner = (cmd, args, options) => {
    const result = deps.run(cmd, args, options);
    if (cmd === 'git' && args.includes('worktree') && args.includes('list'))
      return {
        ...result,
        stdout: result.stdout.replace(linked.path, join(alias, 'linked')),
      };
    return result;
  };
  const unplaced = {
    ...f.agents[0]!,
    id: BACKEND_B_ID,
    workspaceId: 'missing',
    cwd: '',
  };
  f.agents.push(unplaced);
  workspaceSweep({ ...deps, run });
  expect(f.logs.join('\n')).toContain('live session could not be placed');
  f.agents.pop();
  f.advance(PASS_EVERY_MS + 1000);
  workspaceSweep({ ...deps, run });
  for (const wt of [parent, child])
    expect(
      f.logs.find(
        (line) =>
          line.includes(JSON.stringify(wt.path)) &&
          line.includes('another worktree'),
      ),
    ).toBeTruthy();
  expect(f.logs.join('\n')).toContain('linked ancestor');
  expect(f.told).toHaveLength(1);
  expect(f.told[0]).toContain(orphan.path);
  expect(f.removeCalls).toHaveLength(0);
});

test('the keep setting protects doctor, a listed tree and a finished group without holding another listing', () => {
  const f = makeFixture();
  const orphan = manualTree(f, 'keeper');
  const wt = addPaseoWorktree(f, 'keep-group');
  const other = addPaseoWorktree(f, 'go');
  addFinished(f, 'wks_keep_group', wt.path);
  f.advance(6 * DAY);
  expect(workspaceSweep(f.deps())).toBe('dry');
  const old = PRODUCT.worktreeKeep;
  try {
    PRODUCT.worktreeKeep = [orphan.path, wt.path];
    const checks = workspaceChecks(f.deps());
    expect(
      checks.find((check) => check.name === 'workspace wks_keep_group'),
    ).toMatchObject({ lines: [expect.stringContaining(wt.path)] });
    f.advance(PASS_EVERY_MS + 1000);
    expect(workspaceSweep(f.deps())).toBe('swept');
    expect(f.archivedCalls).toEqual([]);
    expect(existsSync(wt.path)).toBe(true);
    expect(existsSync(orphan.path)).toBe(true);
    expect(existsSync(other.path)).toBe(false);
  } finally {
    if (old === undefined) delete PRODUCT.worktreeKeep;
    else PRODUCT.worktreeKeep = old;
  }
});

test('an invalid keep setting refuses the whole Paseo pass', () => {
  const f = makeFixture();
  const deps = f.deps({ keepFolders: ['relative'] });
  expect(workspaceSweep(deps)).toBe('refused');
  expect(f.logs.join('\n')).toContain('invalid local.worktreeKeep');
  expect(() => workspaceChecks(deps)).toThrow('invalid local.worktreeKeep');
});

test('an outside workspace stays out of the hourly and doctor lanes, including a merged HEAD', () => {
  const f = makeFixture();
  const wt = manualTree(f, 'outside-quick');
  addFinished(f, 'wks_outside', wt.path);
  f.prBySha.set(wt.head, [
    {
      number: 124,
      state: 'closed',
      merged_at: iso(OLD_TIME),
      head: { sha: wt.head },
    },
  ]);
  f.advance(6 * DAY);
  const deps = f.deps();
  workspaceSweep(deps);
  f.advance(QUICK_EVERY_MS + 1000);
  workspaceSweep(deps);
  expect(f.archivedCalls).toEqual([]);
  expect(readWorkspaceSweepWaiting(f.factoryHome)?.count).toBe(1);
  expect(JSON.stringify(readWorkspaceSweepWaiting(f.factoryHome))).toContain(
    'daily pass',
  );

  expect(f.told).toHaveLength(1);
  expect(f.told[0]).toContain(wt.path);
  expect(f.logs.join('\n')).not.toContain(
    'would archive workspace wks_outside ("Shop wks_outside") in the quick',
  );
  expect(
    workspaceChecks(deps).some(
      (one) => one.name === 'workspace wks_outside' && one.repair,
    ),
  ).toBe(false);
  expect(existsSync(wt.path)).toBe(true);
});

test('the daily pass keeps a live member and leaves outside orphan processes alone', () => {
  const f = makeFixture();
  const busy = manualTree(f, 'holder');
  const live = manualTree(f, 'own');
  addFinished(f, 'wks_leftover', busy.path);
  addFinished(f, 'wks_person', live.path);
  const owner = f.agents.find((agent) => agent.workspaceId === 'wks_person')!;
  owner.archivedAt = null;
  owner.updatedAt = iso(OLD_TIME);
  strayServer(f, busy.path);
  f.advance(7 * DAY);
  for (let pass = 0; pass < 2; pass++) {
    workspaceSweep(f.deps());
    f.advance(PASS_EVERY_MS + 1000);
  }
  expect(f.killCalls).toEqual([]);
  expect(f.archivedCalls).toEqual([]);
  expect(f.logs.join('\n')).toContain('a process has it open');
  expect(f.logs.join('\n')).toContain('used by a live session');
  expect(f.logs.join('\n')).not.toContain('would stop process');
});

test('a new protected scope at the final recheck cancels removal', () => {
  const f = makeFixture();
  const tree = manualTree(f, 'changed-scope');
  f.advance(7 * DAY);
  const deps = f.deps();
  workspaceSweep(deps);
  f.advance(PASS_EVERY_MS + 1000);
  let checked = 0;
  const keep: string[] = [];
  const result = workspaceSweep({
    ...deps,
    keepFolders: keep,
    lstat: (path) => {
      const stat = deps.lstat(path);
      if (path === tree.path && ++checked === 5) keep.push(tree.path);
      return stat;
    },
  });
  expect(result).toBe('refused');
  expect(f.removeCalls).toEqual([]);
  expect(existsSync(tree.path)).toBe(true);
});

test('fresh global evidence before each outside removal protects a session that claimed the second tree', () => {
  const f = makeFixture();
  const first = manualTree(f, 'batch-1');
  const second = manualTree(f, 'batch-2');
  f.advance(7 * DAY);
  const deps = f.deps();
  workspaceSweep(deps);
  f.advance(PASS_EVERY_MS + 1000);
  const run: Runner = (command, args, options) => {
    const result = deps.run(command, args, options);
    if (
      command === 'git' &&
      args.includes('remove') &&
      args.includes(first.path)
    )
      f.setOpenPaths([f.cwd, second.path]);
    return result;
  };
  workspaceSweep({ ...deps, run });
  expect(existsSync(first.path)).toBe(false);
  expect(existsSync(second.path)).toBe(true);
  expect(f.logs.join('\n')).toContain('a process has it open');
  expect(f.removeCalls).toHaveLength(1);
});

test('deferred trees and groups can miss a dry listing without holding the next batch', () => {
  const f = makeFixture();
  const bare = manualTree(f, 'manual-bare');
  const group = manualTree(f, 'manual-group');
  addFinished(f, 'wks_defer', group.path);
  f.advance(7 * DAY);
  expect(workspaceSweep(f.deps({ mode: 'dry' }))).toBe('dry');
  const file = join(f.factoryHome, 'workspace-sweep.json');
  const listed = JSON.parse(readFileSync(file, 'utf8'));
  expect(listed.listedWorktrees[bare.path]).toBeDefined();
  expect(listed.listedWorkspaces.wks_defer).toBeDefined();
  // The stored cursor can be ahead of both paths after a full batch.
  writeFileSync(
    file,
    JSON.stringify({ ...listed, scanAfter: group.path, outsideListed: [] }),
  );
  f.advance(PASS_EVERY_MS + 1000);
  expect(workspaceSweep(f.deps({ mode: 'dry' }))).toBe('dry');
  expect(f.logs.join('\n')).toContain(
    'deferred to a later daily batch ' + JSON.stringify(bare.path),
  );
  f.advance(PASS_EVERY_MS + 1000);
  expect(workspaceSweep(f.deps())).toBe('swept');
  expect(f.archivedCalls).toEqual([]);
  expect(f.removeCalls).toEqual([]);
});

test('an issue lock stays through an unreadable response and an open issue, then tells once without unlocking', () => {
  const f = makeFixture();
  const wt = addPaseoWorktree(f, 'waiting-on-issue');
  const deps = f.deps();
  expect(
    changeWorktreeLock(
      deps.run,
      deps.repo,
      ['lock', wt.path, 'issue', '42'],
      deps.out,
    ),
  ).toBe(0);
  f.advance(3 * DAY);
  let state = 'open';
  const run: Runner = (command, args, options) => {
    if (command === 'gh' && args[1] === `repos/${PRODUCT_REPO}/issues/42`)
      return {
        code: 0,
        stdout: state === '?' ? '' : JSON.stringify({ number: 42, state }),
        stderr: '',
      };
    return deps.run(command, args, options);
  };
  for (const value of ['?', 'open', 'closed', 'closed']) {
    state = value;
    workspaceSweep({ ...deps, run });
    expect(f.told).toHaveLength(value === 'closed' ? 1 : 0);
    f.advance(PASS_EVERY_MS + 1000);
  }
  expect(f.told[0]).toContain('issue closed');
  expect(gitRun(deps.repo, ['worktree', 'list', '--porcelain'])).toContain(
    'locked issue #42',
  );
  expect(f.removeCalls).toHaveLength(0);
});

test('batch rotation never clears a real hold on a workspace or orphan that was used again', () => {
  const f = makeFixture();
  const orphan = manualTree(f, 'held-alpha');
  const grouped = manualTree(f, 'held-beta');
  // Fill the rest of the first 32 slots and leave a second batch.
  for (let index = 0; index < 31; index++) {
    const path = join(f.home, 'manual', 'zz-' + String(index).padStart(2, '0'));
    gitRun(f.productCheckout, [
      'worktree',
      'add',
      '-q',
      '--detach',
      '--no-checkout',
      path,
    ]);
  }
  const other = addPaseoWorktree(f, 'unrelated');
  addFinished(f, 'wks_batch_hold', grouped.path);
  f.advance(7 * DAY);
  const deps = f.deps();
  expect(workspaceSweep(deps)).toBe('dry');
  writeFileSync(join(orphan.path, 'new.txt'), 'working');
  writeFileSync(join(grouped.path, 'new.txt'), 'working');
  f.advance(PASS_EVERY_MS + 1000);
  expect(workspaceSweep(deps)).toBe('held');
  const held = readState(f);
  expect(held.held).toEqual(
    expect.arrayContaining([
      'workspace:wks_batch_hold',
      'worktree:' + orphan.path,
    ]),
  );
  // One full rotation lists the names from the start and then defers
  // the two real holds. Recreate all dependencies as after a restart.
  expect(held.scanAfter).toBe('');
  f.advance(PASS_EVERY_MS + 1000);
  expect(workspaceSweep(f.deps())).toBe('held');
  expect(readState(f).scanAfter).toBeTruthy();
  f.advance(PASS_EVERY_MS + 1000);
  expect(workspaceSweep(f.deps())).toBe('held');
  expect(readState(f).scanAfter).toBe('');
  expect(readState(f).held).toEqual(held.held);
  f.advance(PASS_EVERY_MS + 1000);
  expect(workspaceSweep(f.deps())).toBe('held');
  expect(readState(f).held).toEqual(held.held);
  expect(existsSync(other.path)).toBe(true);
  expect(f.removeCalls).toHaveLength(0);
  expect(f.archivedCalls).toHaveLength(0);
}, 30000);

test.each([
  'product',
  'source',
  'app',
  'enabled product',
  'enabled program',
] as const)(
  'resuming a local workspace on the protected %s checkout holds every deletion',
  (kind) => {
    const f = makeFixture();
    const wt = addPaseoWorktree(f, 'other');
    const id = 'wks_checkout';
    const install = join(f.home, 'installation');
    const other = join(install, 'enabled');
    const checkout = join(other, 'product');
    const program = join(f.home, 'enabled-program');
    const source = join(f.home, 'program-repo');
    mkdirSync(checkout, { recursive: true });
    writeFileSync(
      join(install, 'projects.json'),
      JSON.stringify({
        version: 1,
        projects: [
          { id: 'enabled', repo: 'other/repo', home: 'enabled', enabled: true },
        ],
      }),
    );
    const keepFolders = installationCheckouts(f.home, install, (path) =>
      path === checkout ? program : path,
    );
    const paths = {
      product: join(install, 'product'),
      source,
      app: join(install, 'app'),
      'enabled product': checkout,
      'enabled program': program,
    };
    const cwd = paths[kind];
    mkdirSync(cwd, { recursive: true });
    if (kind !== 'source') expect(keepFolders).toContain(cwd);
    addFinished(f, id, cwd);
    f.workspaces.find((one) => one.workspaceId === id)!.isolation = 'local';
    const deps = f.deps({
      productCheckout: cwd,
      protectedRepos: [source],
      keepFolders,
    });
    expect(workspaceSweep(deps)).toBe('dry');
    expect(readState(f).listedWorkspaces).toHaveProperty(id);
    const agent = f.agents.find((one) => one.workspaceId === id)!;
    agent.archivedAt = null;
    agent.status = 'running';
    f.advance(PASS_EVERY_MS + 1000);
    expect(workspaceSweep(deps)).toBe('held');
    expect(readState(f).held).toEqual(['workspace:' + id]);
    expect(f.removeCalls).toHaveLength(0);
    expect(f.archivedCalls).toHaveLength(0);
    expect(existsSync(wt.path)).toBe(true);
  },
);

test('the Paseo command passes the installation and enabled checkouts to the registered worktree guards', async () => {
  const f = makeFixture();
  const cli = (await import('../commands/workspace-sweep.ts')).default;
  const sweep = await import('../workspace-sweep.ts');
  const install = join(f.home, 'installation');
  const checkout = join(install, 'enabled', 'product');
  const program = join(f.home, 'linked-program');
  mkdirSync(checkout, { recursive: true });
  gitRun(checkout, ['init', '-q']);
  gitRun(checkout, ['config', '--local', 'crewmill.programRoot', program]);
  writeFileSync(
    join(install, 'projects.json'),
    JSON.stringify({
      version: 1,
      projects: [
        { id: 'enabled', repo: 'other/repo', home: 'enabled', enabled: true },
      ],
    }),
  );
  const privateSeat = join(f.scratchRoot, 'session-sweeper');
  mkdirSync(privateSeat, { mode: 0o700 });
  writeFileSync(join(privateSeat, '.factory-session'), 'session-sweeper');
  const env = {
    FACTORY_HOME: f.factoryHome,
    FACTORY_INSTALLATION_HOME: install,
    FACTORY_DATA: f.factoryHome,
    FACTORY_PRODUCT_CHECKOUT: f.productCheckout,
    FACTORY_PASEO_WORKTREES: f.paseoWorktrees,
    FACTORY_WORKSPACE_SWEEP_REPO: f.productCheckout,
    FACTORY_WORKSPACE_SWEEP: 'dry',
    FACTORY_SCRATCH: privateSeat,
    FACTORY_PROGRAM_DIR: join(f.home, 'program'),
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  try {
    const run = vi.spyOn(sweep, 'workspaceSweep').mockReturnValue('dry');
    expect(await cli.run([])).toBe(0);
    expect(run).toHaveBeenCalledTimes(1);
    const deps = run.mock.calls[0]![0];
    expect(deps.scratchRoot).toBe(f.scratchRoot);
    const rows = JSON.parse(
      readFileSync(join(f.factoryHome, 'workspace-passes.json'), 'utf8'),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      at: expect.any(Number),
      worktrees: 0,
      archived: 0,
    });
    expect(deps.repo).toBe(f.productCheckout);
    expect(deps.keepFolders).toEqual(
      expect.arrayContaining([
        install,
        join(install, 'app'),
        join(install, 'product'),
        checkout,
        program,
      ]),
    );
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});
