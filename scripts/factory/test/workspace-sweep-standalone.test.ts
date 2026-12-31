import { trackRequest } from '../relay/in-flight.ts';
import { linkSync } from 'node:fs';
import { basename } from 'node:path';
import { SESSION_MARKER } from '../scratch-root.ts';
import { PRODUCT_REPO } from '../project.ts';
// The workspace sweep on an installation set to `standalone` (issue 199): the
// runtime's kept worktrees (uncommitted changes, a hard-stopped task's) and
// records whose folders are gone, under the Paseo sweep's two-pass,
// fingerprinted, dry-first rules. Real git worktrees, real session and
// workspace records in a scratch installation home; only lsof is a stand-in.
import { PRODUCT } from '../project.ts';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  readFileSync,
  realpathSync,
  rmSync,
  chmodSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { sshHost } from '../runtime/standalone/ssh.ts';
import * as execution from '../runner.ts';
import type { Call } from '../runtime/standalone/ssh.ts';
import { handler } from '../runner-daemon.ts';
import { inspectFolders, removeFolder } from '../runner-folders.ts';
import { exampleProjectCheckout } from '../../testing/example-project.ts';
import { HANDOVER_DIR } from '../seat-state.ts';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { realRunner, type Runner } from '../runner.ts';
import { writeInstallationSettings } from '../runtime/settings.ts';
import { settleLeftWorkspace } from '../runtime/standalone/archive.ts';
import { createStandaloneRuntime } from '../runtime/standalone/runtime.ts';
import {
  createSessionStore,
  type SessionRecord,
} from '../runtime/standalone/store.ts';
import { createWorkspaceStore } from '../runtime/standalone/workspaces.ts';
import {
  PASS_EVERY_MS,
  readWorkspaceSweepWaiting,
  workspaceSweep,
  WORKTREE_UNCHANGED_MS,
  type WorkspaceSweepDeps,
} from '../workspace-sweep.ts';
import {
  KEPT_CHANGES,
  RECENT_MS,
  releaseStandaloneWorktree,
  STANDALONE_SWEEP_STATE,
} from '../workspace-sweep-standalone.ts';

// 72 h ahead of the wall clock, so the real change times of files made now
// are older than the 48 h window, as in workspace-sweep.test.ts.
const BASE_TIME = Date.now() + 72 * 3_600_000;
const OLD_TIME = BASE_TIME - WORKTREE_UNCHANGED_MS - 3_600_000;
const DAY = PASS_EVERY_MS;

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  if (res.status !== 0)
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

/** Backdate a folder and everything in it. */
function age(root: string, ms: number) {
  const sec = ms / 1000;
  const walk = (path: string) => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory())
      for (const name of readdirSync(path)) walk(join(path, name));
    utimesSync(path, sec, sec);
  };
  walk(root);
}

function fixture() {
  const base = realpathSync(testTempDir('standalone-sweep-'));
  const home = join(base, 'home');
  const install = join(base, 'installation');
  const repo = join(base, 'product');
  const origin = join(base, 'origin.git');
  const cwd = join(base, 'runner-cwd');
  for (const dir of [home, install, repo, origin, cwd])
    mkdirSync(dir, { recursive: true });
  writeInstallationSettings(install, { runtime: 'standalone' });
  git(origin, 'init', '--bare', '-q');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'remote', 'add', 'origin', origin);
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'push', '-q', '-u', 'origin', 'main');

  let nowMs = BASE_TIME;
  const now = () => new Date(nowMs);
  const sessions = createSessionStore({ home: install, now });
  const runtime = createStandaloneRuntime({
    home: install,
    run: realRunner,
    now,
  });
  const logs: string[] = [];
  const told: string[] = [];
  const removes: string[][] = [];
  let open: string[] = [];

  let after: ((command: string, args: string[]) => void) | null = null;
  let broken: 'lsof' | 'worktree list' | null = null;
  let failing: ((command: string, args: string[]) => boolean) | null = null;
  const run: Runner = (command, args, options) => {
    if (command === 'lsof')
      return broken === 'lsof'
        ? { code: 1, stdout: '', stderr: 'Error: lsof stopped' }
        : {
            code: 0,
            stdout: [cwd, ...open]
              .map((path) => `p1\nfcwd\nn${path}`)
              .join('\n'),
            stderr: '',
          };
    if (command === 'git' && args.includes('worktree')) {
      if (args.includes('remove')) removes.push(args);
      if (broken === 'worktree list' && args.includes('list'))
        return { code: 128, stdout: '', stderr: 'fatal: not a repository' };
    }
    if (failing?.(command, args))
      return { code: 1, stdout: '', stderr: 'error: failed by the test' };
    const result = realRunner(command, args, options);
    after?.(command, args);
    return result;
  };

  /** A session record as the runtime writes it. */
  const session = (
    fields: Partial<SessionRecord> & { cwd: string },
  ): SessionRecord => {
    const at = new Date(OLD_TIME).toISOString();
    return sessions.create({
      version: 1,
      id: randomUUID(),
      role: 'builder',
      labels: { role: 'backend-a' },
      entry: { provider: 'claude' },
      env: {},
      provider: { sessionId: randomUUID(), started: true },
      status: 'idle',
      costUsd: 0,
      turns: 1,
      createdAt: at,
      updatedAt: at,
      lastActivityAt: at,
      ...fields,
    });
  };

  // The lead works in a local workspace on the product checkout.
  const leadWorkspace = createWorkspaceStore({
    home: install,
    run: realRunner,
    now: () => new Date(OLD_TIME),
  }).create({ isolation: 'local', path: repo });
  const lead = session({
    cwd: leadWorkspace.cwd,
    workspaceId: leadWorkspace.id,
    role: 'lead',
    labels: { role: 'lead' },
  });

  /** A builder's worktree workspace, made 50 h ago, aged past the window. */
  const worktree = (slug: string, made = OLD_TIME) => {
    const record = createWorkspaceStore({
      home: install,
      run: realRunner,
      now: () => new Date(made),
    }).create({
      isolation: 'worktree',
      path: repo,
      branch: `task/${slug}`,
      base: 'main',
      slug,
    });
    return record;
  };
  const backdate = (path: string) => {
    age(path, OLD_TIME);
    age(git(path, 'rev-parse', '--absolute-git-dir'), OLD_TIME);
  };
  /** A session archived 50 h ago, as the task runner archives a builder. */
  const archived = (
    workspace: { id: string; cwd: string },
    options: { keepWorkspace?: boolean } = {},
  ) => {
    const one = session({ cwd: workspace.cwd, workspaceId: workspace.id });
    const was = nowMs;
    nowMs = OLD_TIME;
    runtime.archive(one.id, options);
    nowMs = was;
    return one.id;
  };

  const deps = (
    overrides: Partial<WorkspaceSweepDeps> = {},
  ): WorkspaceSweepDeps => ({
    paths: {
      root: install,
      log: join(install, 'events.jsonl'),
      lock: join(install, 'lock'),
      state: join(install, 'state.json'),
    },
    run,
    now,
    mode: 'on',
    scratchRoot: join(base, 'scratch'),
    paseoWorktrees: join(home, '.paseo', 'worktrees', 'none'),
    productCheckout: repo,
    home,
    repo,
    repoSlug: 'example/product',
    roster: () => ({ lead: lead.id }),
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
  const pass = (overrides?: Partial<WorkspaceSweepDeps>) => {
    const result = workspaceSweep(deps(overrides));
    nowMs += DAY;
    return result;
  };
  const record = (id: string) =>
    JSON.parse(
      readFileSync(join(install, 'workspaces', `${id}.json`), 'utf8'),
    ) as { archivedAt?: string; kept?: unknown };

  return {
    base,
    install,
    repo,
    sessions,
    runtime,
    logs,
    told,
    removes,
    lead,
    session,
    worktree,
    backdate,
    archived,
    deps,
    pass,
    record,
    setOpen: (paths: string[]) => {
      open = paths;
    },
    /** Run `fn` after each command the sweep runs. */
    after: (fn: ((command: string, args: string[]) => void) | null) => {
      after = fn;
    },
    breakEvidence: (what: 'lsof' | 'worktree list' | null) => {
      broken = what;
    },
    /** Fail every command `when` picks, as if it had exited 1. */
    fail: (when: ((command: string, args: string[]) => boolean) | null) => {
      failing = when;
    },
    at: (ms: number) => {
      nowMs = ms;
    },
  };
}

import { workspaceChecks } from '../workspace-sweep.ts';
import { sweepReport, sweepLines } from '../sweep-report.ts';

test.each([true, false])(
  'refusal after one removal preserves the dirty notice and summary (early=%s)',
  (early) => {
    const f = fixture();
    const root = join(f.install, 'worktrees');
    const candidates = ['first', 'second'].map((name) => {
      const tree = f.worktree(name);
      f.archived(tree, { keepWorkspace: true });
      f.backdate(tree.cwd);
      return tree;
    });
    expect(f.pass()).toBe('dry');
    const dirty = f.worktree('dirty');
    writeFileSync(join(dirty.cwd, 'unsaved.txt'), 'pending');
    f.archived(dirty);
    f.backdate(dirty.cwd);
    f.after((cmd, args) => {
      if (cmd === 'git' && args.includes('worktree') && args.includes('remove'))
        chmodSync(root, 0o777);
    });
    try {
      expect(f.pass({ early })).toBe('refused');
      expect(f.removes).toHaveLength(1);
      expect(candidates.filter((tree) => existsSync(tree.cwd))).toHaveLength(1);
      expect(
        f.told.filter((message) => message.includes('uncommitted change')),
      ).toHaveLength(1);
      expect(
        f.told.filter((message) =>
          message.includes('removed 1 standalone worktrees'),
        ),
      ).toHaveLength(early ? 0 : 1);
    } finally {
      f.after(null);
      chmodSync(root, 0o700);
    }
    expect(existsSync(join(dirty.cwd, 'unsaved.txt'))).toBe(true);
    const state = JSON.parse(
      readFileSync(join(f.install, STANDALONE_SWEEP_STATE), 'utf8'),
    );
    expect(state.reportedDirty).toHaveProperty(dirty.id);
    if (early) expect(state.deferredSummary.removed).toBe(1);
    expect(f.pass()).toBe('swept');
    expect(
      f.told.filter((message) => message.includes('uncommitted change')),
    ).toHaveLength(1);
    expect(f.told.at(-1)).toContain(
      early
        ? 'removed 2 standalone worktrees'
        : 'removed 1 standalone worktrees',
    );
  },
);

test('a stopped session keeps a clean worktree with a local commit past the resume window', () => {
  const f = fixture();
  const ws = f.worktree('unpublished');
  git(ws.cwd, 'commit', '--allow-empty', '-qm', 'progress');
  // A replacement makes the origin tip look like a descendant of local work.
  const tip = git(ws.cwd, 'rev-parse', 'origin/main');
  const fake = git(
    ws.cwd,
    'commit-tree',
    'HEAD^{tree}',
    '-p',
    'HEAD',
    '-m',
    'replacement',
  );
  git(ws.cwd, 'replace', tip, fake);
  expect(
    git(ws.cwd, 'for-each-ref', '--contains', 'HEAD', 'refs/remotes/origin'),
  ).toContain('origin/main');
  f.archived(ws, { keepWorkspace: true });
  f.backdate(ws.cwd);
  f.pass();
  f.at(BASE_TIME + DAY);
  f.pass();
  expect(f.logs.join('\n')).toContain('HEAD could not be confirmed on origin');
  expect(existsSync(ws.cwd)).toBe(true);
  expect(f.removes).toEqual([]);
});

test('a local kept worktree stays if the origin read fails even on a published HEAD', () => {
  const f = fixture();
  const ws = f.worktree('unverified');
  f.archived(ws, { keepWorkspace: true });
  f.backdate(ws.cwd);
  f.fail((cmd, args) => cmd === 'git' && args.includes('for-each-ref'));
  f.pass();
  f.pass();
  expect(f.logs.join('\n')).toContain('HEAD could not be confirmed on origin');
  expect(existsSync(ws.cwd)).toBe(true);
  expect(f.removes).toEqual([]);
});

test('standalone under pressure keeps the first listing through the dry day and reports removals once the ordinary pass resumes', () => {
  const f = fixture();
  const ws = f.worktree('pressure');
  f.archived(ws, { keepWorkspace: true });
  f.backdate(ws.cwd);
  const state = () =>
    JSON.parse(readFileSync(join(f.install, STANDALONE_SWEEP_STATE), 'utf8'));
  expect(f.pass()).toBe('dry');
  const first = state();
  expect(first.listed).toHaveProperty(ws.id);
  f.at(BASE_TIME + 3600000);
  expect(f.pass({ early: true })).toBe('dry');
  expect(state().listedAt).toBe(first.listedAt);
  expect(state().armed).not.toBe(true);
  expect(existsSync(ws.cwd)).toBe(true);
  expect(f.removes).toEqual([]);
  f.at(BASE_TIME + DAY);
  expect(f.pass({ early: true })).toBe('swept');
  expect(existsSync(ws.cwd)).toBe(false);
  expect(f.told).toEqual([]);
  expect(f.pass()).toBe('swept');
  expect(f.told).toEqual([
    expect.stringContaining('removed 1 standalone worktrees'),
  ]);
  expect(f.pass()).toBe('swept');
  expect(f.told).toHaveLength(1);
});

test('doctor saves only untracked leftovers at an exact merged head and rechecks the preview', async () => {
  const f = fixture();
  const ws = f.worktree('doctor');
  const file = join(ws.cwd, 'notes.txt');
  writeFileSync(file, 'keep these bytes');
  f.archived(ws);
  f.backdate(ws.cwd);
  const deps = f.deps({ runtime: f.runtime });
  const head = git(ws.cwd, 'rev-parse', 'HEAD').trim();
  let merged = false;
  let inside = false;
  const { readOnlyRunner } = await import('../setup/changes.ts');
  const { readsOnly } = await import('../setup/changes.ts');
  const previewed: string[] = [];
  const runReadOnly = readOnlyRunner((command, args, options) => {
    previewed.push(command + ' ' + args.join(' '));
    return deps.run(command, args, options);
  }, 'doctor');
  const checks = () =>
    workspaceChecks({
      ...deps,
      approved: () => deps,
      run: (cmd, args, options) =>
        cmd === 'gh'
          ? {
              code: 0,
              stdout: JSON.stringify([
                {
                  number: 42,
                  state: 'closed',
                  head: { sha: inside ? 'b'.repeat(40) : head },
                  merged_at: merged ? new Date().toISOString() : null,
                },
              ]),
              stderr: '',
            }
          : runReadOnly(cmd, args, options),
    });
  const homeBefore = readdirSync(f.install).sort();
  expect(checks()[0]?.repair).toBeUndefined();
  expect(previewed.some((cmd) => cmd.includes('--output'))).toBe(false);
  expect(readdirSync(f.install).sort()).toEqual(homeBefore);
  expect(readsOnly('git', ['-C', ws.cwd, 'worktree', 'remove', ws.cwd])).toBe(
    false,
  );
  merged = true;
  inside = true;
  expect(checks()[0]?.repair).toBeUndefined();
  inside = false;
  const ignored = join(ws.cwd, 'node_modules');
  mkdirSync(ignored);
  writeFileSync(join(ignored, 'ignored.txt'), 'keep me too');
  f.backdate(ws.cwd);
  expect(checks()[0]?.repair).toBeUndefined();
  expect(checks()[0]?.lines.join(' ')).toMatch(/ignored/);
  rmSync(ignored, { recursive: true });
  f.backdate(ws.cwd);
  // Exercise a path replacement at the approval boundary. Every git -C
  // status or diff must still be behind the ownership and root guards.
  const changed = checks()[0]!.repair!;
  writeFileSync(file, 'other bytes');
  f.backdate(ws.cwd);
  await expect(changed.apply()).rejects.toThrow();
  expect(readFileSync(file, 'utf8')).toBe('other bytes');
  writeFileSync(file, 'keep these bytes');
  f.backdate(ws.cwd);
  const preview = checks()[0]!.repair!;
  const escape = join(f.install, 'unsafe-preview');
  renameSync(ws.cwd, escape);
  symlinkSync(escape, ws.cwd);
  const gitBefore = f.removes.length;
  const reads = previewed.length;
  await expect(preview.apply()).rejects.toThrow();
  expect(f.removes).toHaveLength(gitBefore);
  expect(previewed.slice(reads).filter((cmd) => cmd.includes(ws.cwd))).toEqual(
    [],
  );
  rmSync(ws.cwd);
  renameSync(escape, ws.cwd);
  f.backdate(ws.cwd);
  const repair = checks()[0]!.repair!;
  expect(repair.access).toBe('owner-only');
  expect(readFileSync(file, 'utf8')).toBe('keep these bytes');
  writeFileSync(join(ws.cwd, 'README.md'), 'tracked change');
  f.backdate(ws.cwd);
  await expect(repair.apply()).rejects.toThrow();
  expect(checks()[0]?.repair).toBeUndefined();
  git(ws.cwd, 'restore', 'README.md');
  f.backdate(ws.cwd);
  const backup = join(f.install, KEPT_CHANGES);
  const elsewhere = join(f.base, 'outside-backup');
  mkdirSync(elsewhere, { mode: 0o755 });
  const originalMode = lstatSync(elsewhere).mode;
  symlinkSync(elsewhere, backup);
  await expect(checks()[0]!.repair!.apply()).rejects.toThrow();
  expect(readdirSync(elsewhere)).toEqual([]);
  expect(lstatSync(elsewhere).mode).toBe(originalMode);
  rmSync(backup);
  mkdirSync(backup, { mode: 0o700 });
  chmodSync(backup, 0o777);
  await expect(checks()[0]!.repair!.apply()).rejects.toThrow();
  expect(readdirSync(backup)).toEqual([]);
  chmodSync(backup, 0o700);
  const wrongUser = workspaceChecks({
    ...deps,
    lstat: (name) => {
      const info = deps.lstat(name);
      if (name === backup) info.uid = deps.uid + 1;
      return info;
    },
    run: (cmd, args, options) =>
      cmd === 'gh'
        ? {
            code: 0,
            stdout: JSON.stringify([
              {
                number: 42,
                state: 'closed',
                head: { sha: head },
                merged_at: '2026-12-01T18:00:00Z',
              },
            ]),
            stderr: '',
          }
        : deps.run(cmd, args, options),
  })[0]!.repair!;
  await expect(wrongUser.apply()).rejects.toThrow();
  expect(readdirSync(backup)).toEqual([]);
  expect(f.removes).toHaveLength(0);
  const late = checks()[0]!.repair!;
  // After the sweep reads the patch for its verified copy, introduce an
  // ignored change. The final check must keep it along with the untracked file.
  let added = false;
  f.after((command, args) => {
    if (
      !added &&
      command === 'git' &&
      args.some(
        (arg) => arg.startsWith('--output=') && arg.includes(KEPT_CHANGES),
      )
    ) {
      added = true;
      mkdirSync(ignored);
      writeFileSync(join(ignored, 'late.txt'), 'do not remove');
    }
  });
  await expect(late.apply()).rejects.toThrow();
  f.after(null);
  expect(added).toBe(true);
  expect(readdirSync(backup)).toEqual([]);
  expect(f.removes).toHaveLength(0);
  expect(readFileSync(join(ignored, 'late.txt'), 'utf8')).toBe('do not remove');
  expect(readFileSync(file, 'utf8')).toBe('keep these bytes');
  rmSync(ignored, { recursive: true });
  f.backdate(ws.cwd);
  await checks()[0]!.repair!.apply();
  expect(f.record(ws.id).archivedAt).toBeTruthy();
  expect(existsSync(ws.cwd)).toBe(false);
  const saved = join(f.install, KEPT_CHANGES);
  expect(
    readFileSync(
      join(saved, readdirSync(saved)[0]!, 'untracked', 'notes.txt'),
      'utf8',
    ),
  ).toBe('keep these bytes');
});

test('shared runner scratch keeps disabled project handovers and fails closed on unreadable notes', () => {
  const f = fixture();
  const program = join(f.base, 'current');
  const checkout = join(f.install, 'other', 'product');
  const runner = join(f.base, 'runner');
  const programDir = 'private/notes';
  exampleProjectCheckout(checkout, (settings) => {
    (settings.product as Record<string, unknown>).programDir = programDir;
  });
  const notes = join(checkout, programDir, HANDOVER_DIR);
  const handover = join(notes, 'seat.md');
  for (const dir of [join(program, HANDOVER_DIR), notes])
    mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(f.install, 'projects.json'),
    JSON.stringify({
      version: 1,
      projects: [
        { id: 'other', repo: 'example/other', home: 'other', enabled: false },
        { id: 'first', repo: 'example/first', home: '.', enabled: true },
      ],
    }),
  );
  writeInstallationSettings(f.install, {
    runtime: 'standalone',
    hosts: [
      {
        name: 'build-1',
        ssh: 'runner@build-1.example',
        maxTurns: 2,
        roles: ['review'],
        providers: ['claude'],
      },
    ],
  });
  const paused = join(runner, 'scratch', 'paused');
  const unused = join(runner, 'scratch', 'unused');
  for (const path of [paused, unused]) mkdirSync(path, { recursive: true });
  const dispatch = handler(runner);
  const evidence = () => ({
    code: 0,
    stdout: 'n' + process.cwd() + '\n',
    stderr: '',
  });
  const pass = () =>
    f.pass({
      program,
      runtime: f.runtime,
      remoteCall: () => (req) => {
        if (req.op === 'scratch') return inspectFolders(runner, [], evidence);
        if (req.op === 'remove')
          return removeFolder(runner, req.item, [], evidence);
        return dispatch(req);
      },
    });
  writeFileSync(handover, 'Resume from ' + paused);
  expect(pass()).toBe('dry');
  expect(
    f.logs.some(
      (line) => line.includes(paused) && line.includes('current handover'),
    ),
  ).toBe(true);
  expect(
    f.logs.some((line) => line.includes(unused) && line.includes('listed')),
  ).toBe(true);
  expect(pass()).toBe('swept');
  expect(existsSync(paused)).toBe(true);
  expect(existsSync(unused)).toBe(false);
  writeFileSync(handover, 'done');
  expect(pass()).toBe('swept');
  rmSync(handover);
  mkdirSync(handover);
  expect(pass()).toBe('swept');
  expect(existsSync(paused)).toBe(true);
  expect(f.logs.join('\n')).toContain('unavailable');
});

function runnerFixture(upstream?: Runner) {
  const f = fixture();
  const runner = join(f.base, 'build');
  const host = 'build-1';
  writeInstallationSettings(f.install, {
    runtime: 'standalone',
    hosts: [
      {
        name: host,
        ssh: 'runner@build-1.example',
        maxTurns: 2,
        roles: ['review'],
        providers: ['claude'],
      },
    ],
  });
  const dispatch = handler(runner);
  let offline = false;
  let loseReply = false;
  let busy = '';
  const hidden = new Set<string>();
  const openFiles = () => ({
    code: 0,
    stdout: 'n' + process.cwd() + '\n' + (busy ? 'n' + busy + '\n' : ''),
    stderr: '',
  });
  const call: Call = (request) => {
    if (offline) throw Error('offline');
    if (upstream && request.op === 'hello')
      return { ...(dispatch(request) as object), containers: true };
    if (request.op === 'scratch') {
      const folders = inspectFolders(runner, [], openFiles);
      return {
        ...folders,
        worktrees: folders.worktrees.filter((path) => !hidden.has(path)),
      };
    }
    if (request.op === 'git' && request.args[0] === 'fetch')
      return dispatch({
        ...request,
        args: ['fetch', f.repo, request.args[3]!],
      });
    if (request.op === 'remove') {
      const result = removeFolder(runner, request.item, [], openFiles);
      if (loseReply) throw Error('reply lost');
      return result;
    }
    return dispatch(request);
  };
  const runtime = createStandaloneRuntime({
    home: f.install,
    run: upstream ?? realRunner,
    now: () => new Date(OLD_TIME),
    remoteCall: () => call,
  });
  const make = (slug: string) => {
    const ws = runtime.workspace.create({
      host,
      isolation: 'worktree',
      path: f.repo,
      project: 'factory',
      branch: slug,
      slug,
      base: 'main',
    });
    const cwd = ws.cwd!;
    const session = f.session({ host, cwd, workspaceId: ws.id! });
    return { cwd, id: ws.id!, session: session.id };
  };
  const pass = (overrides: Partial<WorkspaceSweepDeps> = {}) =>
    f.pass({ remoteCall: () => call, ...overrides });
  const retain = (slug: string) => {
    const ws = make(slug);
    runtime.archive(ws.session, { keepWorkspace: true });
    return ws;
  };
  return {
    ...f,
    runner,
    host,
    call,
    oldRuntime: runtime,
    make,
    pass,
    retain,
    disconnect(value: boolean) {
      offline = value;
    },
    dropReply(value: boolean) {
      loseReply = value;
    },
    setBusy(path: string) {
      busy = path;
    },
    hide(path: string) {
      hidden.add(path);
    },
  };
}

test('runner review receipts carry a large clone and its neighbor across daily passes', () => {
  const f = runnerFixture();
  const program = join(f.base, 'program');
  mkdirSync(join(program, HANDOVER_DIR), { recursive: true });
  const ids = [randomUUID(), randomUUID()];
  const folders = ids.map((id) => join(f.runner, 'scratch', 'review-' + id));
  const at = new Date(OLD_TIME).toISOString();
  const rows = folders.map((folder, i) => {
    const code = join(folder, 'code');
    mkdirSync(code, { recursive: true });
    git(code, 'init', '-q', '-b', 'main');
    git(
      code,
      'remote',
      'add',
      'origin',
      'https://github.com/' + PRODUCT_REPO + '.git',
    );
    const input = Array.from(
      { length: i ? 1 : 98 },
      (_, n) =>
        `commit refs/heads/b${n}\ncommitter Test <test@example.org> 1234567890 +0000\ndata 3\n${i}${String(n).padStart(2, '0')}\n\n`,
    ).join('');
    expect(
      spawnSync('git', ['-C', code, 'fast-import', '--quiet'], { input })
        .status,
    ).toBe(0);
    git(code, 'checkout', '-q', '--detach', 'b0');
    return {
      id: ids[i],
      repo: PRODUCT_REPO,
      number: i + 1,
      reviewer: 'g5',
      proofPlan: false,
      head: git(code, 'rev-parse', 'HEAD'),
      host: f.host,
      status: 'finished',
      requestedAt: at,
      archivedAt: at,
      attempts: 1,
      verdict: { word: 'APPROVE', id: i + 1 },
      cost: { amount: 1, model: 'test', at, created: at },
    };
  });
  writeFileSync(join(f.install, 'review-sessions.json'), JSON.stringify(rows));
  const requests: string[][] = [];
  const run: Runner = (cmd, args, options) => {
    if (cmd !== 'gh') return f.deps().run(cmd, args, options);
    const meter = { remaining: 4500, limit: 5000 };
    if (args[1] === 'rate_limit')
      return {
        code: 0,
        stdout: JSON.stringify({ resources: { core: meter, graphql: meter } }),
        stderr: '',
      };
    const tips = [
      ...args.at(-1)!.matchAll(/object\(oid:"([a-f0-9]{40})"\)/g),
    ].map((match) => match[1]!);
    requests.push(tips);
    const data = Object.fromEntries(
      tips.map((oid, i) => [
        'r' + i,
        { id: 'runnerRepo', nameWithOwner: PRODUCT_REPO, object: { oid } },
      ]),
    );
    return { code: 0, stdout: JSON.stringify({ data }), stderr: '' };
  };
  const pass = () => f.pass({ program, runtime: f.runtime, mode: 'on', run });
  pass();
  expect(requests[0]).toHaveLength(96);
  expect(existsSync(folders[0]!)).toBe(true);
  pass();
  expect(requests.map((batch) => batch.length)).toEqual([96, 3]);
  expect(new Set(requests.flat()).size).toBe(99);
  expect(folders.filter(existsSync), f.logs.join(' ')).toEqual([]);
});

test('a private runner workspace survives a push that outlived its grant', () => {
  const f = runnerFixture();
  const workspace = f.retain('draining');
  const release = trackRequest(f.install, workspace.session, process.pid);
  try {
    f.pass();
    f.pass();
    expect(existsSync(workspace.cwd)).toBe(true);
    expect(f.logs.join('\n')).toContain('relay request still draining');
  } finally {
    release();
  }
  f.pass();
  f.pass();
  expect(existsSync(workspace.cwd)).toBe(false);
});

test('the returning runner keeps a release in a local heir, an orphan and its scratch folder', () => {
  const f = runnerFixture();
  const parent = f.retain('parent');
  const heir = f.oldRuntime.workspace.create({
    isolation: 'local',
    host: f.host,
    path: parent.cwd,
  });
  const release = {
    at: new Date(OLD_TIME).toISOString(),
    reason: 'lost runner',
    acceptedLoss: true,
  };
  const old = f.session({
    host: f.host,
    cwd: parent.cwd,
    workspaceId: heir.id!,
    status: 'archived',
    archivedAt: release.at,
    released: release,
  });
  const orphan = f.retain('stranded');
  f.sessions.update(orphan.session, (one) => ({ ...one, released: release }));
  rmSync(join(f.install, 'workspaces', orphan.id + '.json'));
  const scratch = join(f.runner, 'scratch', 'builder-' + old.id.slice(0, 4));
  mkdirSync(scratch, { recursive: true });
  utimesSync(scratch, new Date(OLD_TIME), new Date(OLD_TIME));
  expect(() => f.oldRuntime.workspace.archive(parent.id)).toThrow(old.id);
  expect(
    settleLeftWorkspace(
      f.sessions,
      createWorkspaceStore({ home: f.install, run: realRunner }),
      parent.id,
    ),
  ).toMatchObject({ archived: false, reason: expect.stringContaining(old.id) });
  const control = f.retain('sweep-control');
  const program = join(f.base, 'program');
  mkdirSync(join(program, HANDOVER_DIR), { recursive: true });
  for (let n = 0; n < 4; n++) f.pass({ program });
  expect(existsSync(control.cwd)).toBe(false);
  for (const path of [scratch, orphan.cwd, parent.cwd])
    expect(existsSync(path)).toBe(true);
  expect(f.logs.join('\n')).toContain('kept for released session');
});

test('local archive and runner orphan inspection and removal leave configured monitors idle', () => {
  const f = runnerFixture();
  const marker = join(f.base, 'marker');
  const hook = join(f.base, 'monitor');
  writeFileSync(hook, '#!/bin/sh\ntouch "' + marker + '"\n', { mode: 0o755 });
  const orphan = f.make('unowned');
  const dirty = f.make('modified');
  for (const ws of [orphan, dirty]) {
    f.oldRuntime.archive(ws.session, { keepWorkspace: true });
    rmSync(join(f.install, 'workspaces', ws.id + '.json'));
  }
  writeFileSync(join(dirty.cwd, 'new'), 'dirty');
  const clean = f.worktree('clean-local');
  const changed = f.worktree('changed-local');
  writeFileSync(join(changed.cwd, 'new'), 'dirty');
  git(f.repo, 'config', 'core.fsmonitor', hook);
  git(orphan.cwd, 'config', 'core.fsmonitor', hook);
  f.archived(changed);
  f.archived(clean);
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(clean.cwd)).toBe(false);
  expect(existsSync(changed.cwd)).toBe(true);
  expect(f.pass()).toBe('dry');
  expect(existsSync(marker)).toBe(false);
  expect(f.pass()).toBe('swept');
  expect(existsSync(orphan.cwd)).toBe(false);
  expect(existsSync(dirty.cwd)).toBe(true);
  expect(existsSync(marker)).toBe(false);
});

test.each(['local-only', 'unreadable'])(
  'a runner keeps %s work past the resume window',
  (mode) => {
    const f = runnerFixture();
    const ws = f.retain('evidence');
    if (mode === 'local-only')
      git(
        ws.cwd,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.org',
        'commit',
        '--allow-empty',
        '-qm',
        'progress',
      );
    const reads: string[][] = [];
    const pass = () =>
      f.pass({
        remoteCall: () => (request) => {
          if (request.op === 'git' && request.args.includes('for-each-ref')) {
            reads.push([...request.args]);
            if (mode === 'unreadable')
              return { code: 128, stdout: '', stderr: 'unreadable' };
          }
          return f.call(request);
        },
      });
    pass();
    pass();
    expect(reads.length).toBeGreaterThanOrEqual(2);
    expect(reads[0]).toEqual(
      expect.arrayContaining([
        '--no-optional-locks',
        'core.fsmonitor=false',
        '--no-replace-objects',
        '--contains',
        '--',
        'refs/remotes/origin',
      ]),
    );
    expect(f.logs.join('\n')).toContain(
      'HEAD could not be confirmed on origin',
    );
    expect(existsSync(ws.cwd)).toBe(true);
    expect(f.record(ws.id).archivedAt).toBeUndefined();
  },
);

test('a version 1 runner refuses checked removal and still handles ordinary calls', () => {
  const f = runnerFixture();
  const ws = f.retain('legacy');
  const calls: string[] = [];
  let refused = false;
  const pass = () =>
    f.pass({
      remoteCall: () => (request) => {
        if (request.version !== 1) {
          expect(request.op).toBe('remove');
          refused = true;
          throw Error('runner requires version 1');
        }
        calls.push(request.op);
        return f.call(request);
      },
    });
  expect(pass()).toBe('dry');
  pass();
  expect(calls).toEqual(expect.arrayContaining(['hello', 'git', 'scratch']));
  expect(refused).toBe(true);
  expect(existsSync(ws.cwd)).toBe(true);
  expect(f.record(ws.id).archivedAt).toBeUndefined();
});

test('the removal request carries the last inspected identity even when the runner path is reused', () => {
  const f = runnerFixture();
  const missing = f.retain('missing');
  const switched = f.retain('switched');
  const repository = join(f.runner, 'checkouts', 'factory');
  git(repository, 'worktree', 'remove', '--', missing.cwd);
  const seen: string[] = [];
  const pass = () =>
    f.pass({
      remoteCall: () => (request) => {
        if (request.op === 'remove' && 'repository' in request.item) {
          expect(request.version).toBe(2);
          const { path } = request.item;
          seen.push(path);
          if (path === missing.cwd)
            git(repository, 'worktree', 'add', path, 'missing');
          else git(path, 'switch', '-c', 'replacement');
        }
        return f.call(request);
      },
    });
  expect(pass()).toBe('dry');
  pass();
  expect(seen.sort()).toEqual([missing.cwd, switched.cwd].sort());
  for (const ws of [missing, switched]) {
    expect(existsSync(ws.cwd)).toBe(true);
    expect(f.record(ws.id).archivedAt).toBeUndefined();
  }
});

test('archived path successors restart the runner window and change the listing even on the same commit', () => {
  const f = runnerFixture();
  const fresh = f.retain('fresh');
  const changed = f.retain('changed');
  const alias = f.retain('alias');
  const protectedTree = f.retain('protected');
  const seat = f.retain('seat');
  const archived = (cwd: string, host = f.host, labels = {}) =>
    f.session({
      cwd: join(cwd, 'sub'),
      host,
      labels,
      status: 'archived',
      archivedAt: new Date(OLD_TIME).toISOString(),
    });
  archived(alias.cwd, 'renamed');
  archived(protectedTree.cwd, f.host, { purpose: 'owner-brainstorm' });
  const seated = archived(seat.cwd);
  const pass = () =>
    f.pass({ roster: () => ({ lead: f.lead.id, backendA: seated.id }) });
  pass();
  const next = f.session({ cwd: join(fresh.cwd, 'sub'), host: f.host });
  f.runtime.archive(next.id, { keepWorkspace: true });
  archived(changed.cwd);
  pass();
  for (const one of [fresh, changed, alias, protectedTree, seat])
    expect(existsSync(one.cwd)).toBe(true);
  const log = f.logs.join('\n');
  expect(log).toContain('session and workspace hosts disagree');
  expect(log).toContain('label purpose=owner-brainstorm');
  expect(log).toContain('holds a roster session');
  expect(log).toContain('archived with its workspace kept within 48 h');
  pass();
  expect(existsSync(changed.cwd)).toBe(false);
  expect(existsSync(fresh.cwd)).toBe(true);
  pass(); // Exactly 48 hours since the successor archived. First fresh listing.
  expect(existsSync(fresh.cwd)).toBe(true);
  pass();
  expect(existsSync(fresh.cwd)).toBe(false);
});

test('a runner open-file refusal breaks the pair and a new seat at recheck keeps the worktree', () => {
  const f = runnerFixture();
  // A failed archive leaves keepWorkspace unset, so the open-file
  // refusal alone must invalidate the previous listing.
  const busy = f.make('busy');
  f.setBusy(busy.cwd);
  f.oldRuntime.archive(busy.session);
  expect(f.sessions.read(busy.session).workspaceKept).toBeDefined();
  expect(f.sessions.read(busy.session).keepWorkspace).toBeUndefined();
  const adopted = f.retain('adopted');
  const held = f.retain('held');
  const holds = join(f.install, 'recycle-held-workspaces');
  mkdirSync(holds);
  f.pass();
  let promoted = false;
  f.pass({
    roster: () =>
      promoted
        ? { lead: f.lead.id, backendA: adopted.session }
        : { lead: f.lead.id },
    out(line) {
      f.logs.push(line);
      if (line.startsWith('listed ') && line.includes(adopted.id))
        promoted = true;
      if (line.startsWith('listed ') && line.includes(held.id))
        writeFileSync(join(holds, held.id), held.cwd);
    },
  });
  expect(existsSync(held.cwd)).toBe(true);
  expect(existsSync(adopted.cwd)).toBe(true);
  expect(existsSync(busy.cwd)).toBe(true);
  expect(f.sessions.read(busy.session).workspaceKept).toBeDefined();
  f.setBusy('');
  f.pass();
  expect(existsSync(busy.cwd)).toBe(true);
  f.pass();
  expect(existsSync(busy.cwd)).toBe(false);
});

test('a failed handover read discards the whole runner listing including retained records', () => {
  const f = runnerFixture();
  const ws = f.retain('handover');
  f.pass();
  mkdirSync(join(f.runner, 'scratch', 'needs-notes'), { recursive: true });
  f.pass({ program: undefined });
  expect(f.logs.join('\n')).toContain('runner or records unavailable');
  expect(existsSync(ws.cwd)).toBe(true);
  expect(f.sessions.read(ws.session).keepWorkspace).toBe(true);
});

test('runner archive refuses ambiguous owners, unsafe roots and changed registrations before settlement', () => {
  const f = runnerFixture();
  const alter = (id: string, changes: object) => {
    const path = join(f.install, 'workspaces', id + '.json');
    writeFileSync(path, JSON.stringify({ ...f.record(id), ...changes, id }));
  };
  const conflict = f.retain('conflict');
  const sibling = 'ws-0123456789ab';
  writeFileSync(
    join(f.install, 'workspaces', sibling + '.json'),
    JSON.stringify({ ...f.record(conflict.id), id: sibling, host: 'alias' }),
  );
  const outside = f.retain('outside');
  alter(outside.id, { repository: f.repo });
  const slash = f.retain('slash');
  alter(slash.id, { cwd: slash.cwd + '/' });
  const empty = f.retain('empty');
  alter(empty.id, { branch: '' });
  const locked = f.retain('locked');
  git(join(f.runner, 'checkouts', 'factory'), 'worktree', 'lock', locked.cwd);
  const switched = f.retain('switched');
  git(switched.cwd, 'switch', '-c', 'other');
  const missing = f.retain('missing');
  f.hide(missing.cwd);
  f.hide(locked.cwd);
  f.pass();
  f.pass();
  for (const [ws, why] of [
    [conflict, 'another workspace owns this path'],
    [outside, 'outside runner workspace roots'],
    [slash, 'outside runner workspace roots'],
    [empty, 'missing runner branch'],
    [locked, 'runner worktree locked'],
    [switched, 'runner worktree registration changed or locked'],
    [missing, 'git still lists its worktree'],
  ] as const) {
    expect(
      f.logs.some((line) => line.includes(ws.id) && line.includes(why)),
      why,
    ).toBe(true);
    expect(f.sessions.read(ws.session).keepWorkspace).toBe(true);
    expect(f.record(ws.id).archivedAt).toBeUndefined();
    expect(existsSync(ws.cwd)).toBe(true);
  }
});

test('a runner worktree kept after archive still obeys local.worktreeKeep on retry', () => {
  const f = runnerFixture();
  const one = f.retain('kept-on-runner');
  const saved = PRODUCT.worktreeKeep;
  try {
    PRODUCT.worktreeKeep = [one.cwd];
    f.pass();
    f.pass();
    expect(f.logs.join('\n')).toContain(
      'protected by local.worktreeKeep ' + JSON.stringify(one.cwd),
    );
    expect(f.record(one.id).archivedAt).toBeUndefined();
    expect(f.sessions.read(one.session).keepWorkspace).toBe(true);
    expect(existsSync(one.cwd)).toBe(true);
  } finally {
    if (saved === undefined) delete PRODUCT.worktreeKeep;
    else PRODUCT.worktreeKeep = saved;
  }
});

test('recorded and orphan runner holds pass their specific reason exactly once', () => {
  const f = runnerFixture();
  const recorded = f.make('recorded-dirty');
  const orphan = f.make('orphan-dirty');
  for (const one of [recorded, orphan]) {
    writeFileSync(join(one.cwd, 'local-change'), 'keep this');
    f.oldRuntime.archive(one.session, { keepWorkspace: true });
  }
  rmSync(join(f.install, 'workspaces', orphan.id + '.json'));
  const root = testTempDir('holds-report-');
  const report = sweepReport('workspace', () => {});
  expect(f.pass({ out: report.out })).toBe('dry');
  const monday = Date.parse('2026-12-07T00:00:00Z');
  report.finish(root, root, new Date(monday), 2 ** 30);
  const weekly = sweepLines(root, new Date(monday + 7 * 86400000))[0];
  expect(weekly).toContain('2 uncommitted changes');
  expect(weekly).not.toMatch(
    /named by a workspace or session|protected|dirty-worktree/,
  );
});

test('the daily pass retries failed and retained runner archives after the last user, including a lost reply', () => {
  const f = runnerFixture();
  const { make, host, runner, oldRuntime: runtime } = f;
  const failed = make('failed');
  const retained = make('retained');
  const dirty = make('dirty');
  const inherited = make('inherited');
  const lost = make('lost');
  const held = make('held');
  const race = make('race');
  const recent = make('recent');
  const holds = join(f.install, 'recycle-held-workspaces');
  mkdirSync(holds);
  writeFileSync(join(holds, held.id), held.cwd);
  f.disconnect(true);
  runtime.archive(failed.session);
  expect(f.sessions.read(failed.session).workspaceKept).toBeDefined();
  runtime.archive(retained.session, { keepWorkspace: true });
  runtime.archive(held.session, { keepWorkspace: true });
  runtime.archive(race.session, { keepWorkspace: true });
  runtime.archive(inherited.session, { keepWorkspace: true });
  f.disconnect(false);
  const successor = f.session({ host, cwd: join(inherited.cwd, 'sub') });
  writeFileSync(join(dirty.cwd, 'notes'), 'work');
  runtime.archive(dirty.session);
  f.dropReply(true);
  runtime.archive(lost.session);
  f.dropReply(false);
  expect(existsSync(lost.cwd)).toBe(false);
  expect(f.record(lost.id).archivedAt).toBeUndefined();
  f.runtime.archive(recent.session, { keepWorkspace: true });
  let listings = 0;
  const pass = () =>
    f.pass({
      out(line) {
        f.logs.push(line);
        if (
          line.startsWith('listed ') &&
          line.includes(race.id) &&
          ++listings === 2
        )
          f.session({ host, cwd: race.cwd, workspaceId: race.id });
      },
    });
  pass();
  expect(listings).toBe(1);
  expect(
    f.logs.filter(
      (line) => line.startsWith('listed ') && line.includes(race.id),
    ),
  ).toEqual([expect.stringContaining('for archive')]);
  expect(existsSync(failed.cwd)).toBe(true);
  expect(f.record(lost.id).archivedAt).toBeUndefined();
  pass();
  expect(listings).toBe(2);
  expect(f.logs.join('\n')).toContain('held by recycle');
  expect(f.logs.join('\n')).toContain('within 48 h');
  for (const one of [held, race, recent])
    expect(existsSync(one.cwd)).toBe(true);
  for (const one of [failed, retained, lost]) {
    expect(existsSync(one.cwd)).toBe(false);
    expect(f.record(one.id).archivedAt).toBeTruthy();
    expect(f.sessions.read(one.session).workspaceKept).toBeUndefined();
    expect(f.sessions.read(one.session).keepWorkspace).toBeUndefined();
  }
  expect(f.logs.join('\n')).toContain('uncommitted changes');
  expect(f.logs.join('\n')).toContain(successor.id);
  expect(readFileSync(join(dirty.cwd, 'notes'), 'utf8')).toBe('work');
  expect(existsSync(inherited.cwd)).toBe(true);
  git(dirty.cwd, 'add', 'notes');
  git(
    dirty.cwd,
    '-c',
    'user.email=test@example.com',
    '-c',
    'user.name=Test',
    'commit',
    '-qm',
    'saved',
  );
  pass();
  expect(existsSync(dirty.cwd)).toBe(true);
  pass();
  expect(existsSync(dirty.cwd)).toBe(false);
  expect(f.sessions.read(dirty.session).workspaceKept).toBeUndefined();
  expect(git(join(runner, 'checkouts', 'factory'), 'show', 'dirty:notes')).toBe(
    'work',
  );
  expect(existsSync(inherited.cwd)).toBe(true);
});

test.each([
  'issue',
  'standing',
  'missing',
  'relaunch',
  'unreadable',
  'loose',
] as const)(
  'a runner keeps a %s child during its reservation and refreshes history at removal',
  (kind) => {
    const f = fixture();
    const runner = join(f.base, 'runner');
    const scratch = join(runner, 'scratch');
    const program = join(f.base, 'program');
    mkdirSync(join(program, HANDOVER_DIR), { recursive: true });
    const config = {
      name: 'build-1',
      ssh: 'runner@build-1.example',
      maxTurns: 2,
      roles: ['review' as const],
      providers: ['claude'],
    };
    writeInstallationSettings(f.install, {
      runtime: 'standalone',
      hosts: [config],
    });
    const folder = 's-0123456789abcd';
    const path = join(scratch, folder);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    writeFileSync(join(path, SESSION_MARKER), folder);
    const evidence = () => ({
      code: 0,
      stdout: 'n' + process.cwd() + '\n',
      stderr: '',
    });
    const dispatch = handler(runner);
    const label = (kind === 'standing' ? 'seat:' : '') + folder;
    const place = () =>
      f.session({ host: config.name, cwd: f.repo, labels: { scratch: label } });
    const tick = () =>
      f.pass({
        program,
        runtime: f.runtime,
        remoteCall: () => (request) => {
          if (request.op === 'scratch')
            return inspectFolders(runner, [], evidence);
          if (request.op === 'remove')
            return removeFolder(runner, request.item, [], evidence);
          return dispatch(request);
        },
      });
    const day = 24 * 3600000;
    const at = (hours: number) =>
      new Date(BASE_TIME - hours * 3600000).toISOString();
    if (kind !== 'missing') {
      f.at(BASE_TIME - day);
      place();
      tick();
      expect(f.logs.join(' ')).toContain('reserved for a live session');
      expect(existsSync(path)).toBe(true);
      f.sessions
        .ids()
        .map((id) => f.sessions.read(id))
        .filter((one) => one.labels.scratch === label)
        .forEach((one) =>
          f.sessions.update(one.id, (actual) => ({
            ...actual,
            status: 'archived',
            archivedAt: at(kind === 'loose' ? 120 : 1),
          })),
        );
      f.at(BASE_TIME);
      if (kind === 'loose') {
        const note = join(path, 'work');
        writeFileSync(note, 'late');
        const written = new Date(BASE_TIME - 3600000);
        utimesSync(note, written, written);
      }
      tick();
      expect(f.logs.join(' ')).toContain(
        kind === 'loose'
          ? 'last 24 h'
          : kind === 'standing'
            ? 'standing session'
            : 'session archived',
      );
    } else {
      tick();
      expect(f.logs.join(' ')).toContain('session history missing');
    }
    const note = join(path, 'work');
    writeFileSync(note, 'recent');
    expect(existsSync(note)).toBe(true);
    f.at(BASE_TIME + day);
    tick();
    if (kind === 'missing' || kind === 'standing') {
      f.at(BASE_TIME + (kind === 'standing' ? 7 : 6) * day);
      tick();
    }
    expect(existsSync(path)).toBe(true);
    if (kind === 'relaunch') place();
    if (kind === 'unreadable') {
      const id = f.sessions
        .ids()
        .find((id) => f.sessions.read(id).labels.scratch === label)!;
      writeFileSync(join(f.install, 'sessions', id + '.json'), '{');
    }
    f.at(
      BASE_TIME + (kind === 'standing' ? 8 : kind === 'missing' ? 7 : 2) * day,
    );
    tick();
    expect(existsSync(path), f.logs.slice(-9).join(' ')).toBe(
      kind === 'relaunch' || kind === 'unreadable',
    );
  },
);
test.each([false, true])(
  'the daily pass lists first, rechecks records and handovers, then removes only unchanged runner folders (archived verdict: %s)',
  checkRunnerSweep,
);

function checkRunnerSweep(withVerdict: boolean) {
  const f = fixture();
  const runner = join(f.base, 'build');
  const dispatch = handler(runner);
  const scratch = join(runner, 'scratch');
  const program = join(f.base, 'program');
  const notes = join(program, HANDOVER_DIR);
  mkdirSync(notes, { recursive: true });
  const handover = join(notes, 'current.md');
  const config = {
    ssh: 'runner@build-1.example',
    maxTurns: 2,
    roles: ['review' as const],
    providers: ['claude'],
  };
  writeInstallationSettings(f.install, {
    runtime: 'standalone',
    hosts: [
      { ...config, name: 'unreachable', ssh: 'runner@offline.example' },
      { ...config, name: 'build-1' },
    ],
  });
  const make = (name: string) => {
    const path = join(scratch, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const id = '12345678-1234-4234-8234-123456789012';
  const archived = make('review-' + id);
  const unknown = make('review-' + id.slice(0, -1) + '3');
  const cloned = make('review-' + id.slice(0, -1) + '4');
  git(f.repo, 'clone', '-q', '--no-local', f.repo, join(cloned, 'code'));
  const lost = make('review-' + id.slice(0, -1) + '5');
  const corrupt = make('review-' + id.slice(0, -1) + '6');
  const foreign = make('review-' + id.slice(0, -1) + '7');
  const lostWithVerdict = make('review-' + randomUUID());
  const conflicting = make('review-' + randomUUID());
  const lostArchive = make('review-' + randomUUID());
  const review = {
    id,
    repo: PRODUCT_REPO,
    number: 1,
    reviewer: 'g5',
    proofPlan: false,
    head: 'a'.repeat(40),
    status: 'finished',
    requestedAt: new Date().toISOString(),
    attempts: 1,
    archivedAt: new Date().toISOString(),
    verdict: { word: 'APPROVE', id: 123 },
  };
  writeFileSync(
    join(f.install, 'review-sessions.json'),
    JSON.stringify([
      ...(withVerdict ? [review] : []),
      { ...review, id: basename(cloned).slice(7) },
      {
        ...review,
        id: basename(lost).slice(7),
        ended: 'agent-lost',
        verdict: undefined,
      },
      {
        ...review,
        id: basename(lostWithVerdict).slice(7),
        ended: 'agent-lost',
      },
      { ...review, id: basename(conflicting).slice(7), ended: 'agent-lost' },
      { ...review, id: basename(conflicting).slice(7) },
      { ...review, id: basename(lostArchive).slice(7) },
      { id: basename(corrupt).slice(7) },
      { ...review, id: basename(foreign).slice(7), repo: 'external/unknown' },
    ]),
  );
  writeFileSync(
    join(f.install, 'review-sessions-archive.jsonl'),
    JSON.stringify({
      ...review,
      id: basename(lostArchive).slice(7),
      ended: 'agent-lost',
    }) + '\n',
  );
  const stale = make('orphaned');
  const named = make('handed-over');
  const changed = make('resumed');
  const late = make('reclaimed');
  const reserved = make('reserved');
  const working = make('alias');
  const odd = make('invalid\nname');
  const linked = join(runner, 'worktrees', 'linked');
  mkdirSync(join(runner, 'worktrees'));
  symlinkSync(f.repo, linked);
  const escaping = join(runner, 'private', 'outside');
  const live = make('busy');
  const local = make('local');
  const stopped = make('stopped');
  const evidence = () => ({
    code: 0,
    stdout: 'n' + process.cwd() + '\n',
    stderr: '',
  });
  const store = createWorkspaceStore({ home: f.install, run: realRunner });
  const ws = store.create({ isolation: 'local', path: reserved });
  writeFileSync(
    join(f.install, 'workspaces', ws.id + '.json'),
    JSON.stringify({ ...ws, host: 'renamed' }),
  );
  f.session({ host: 'renamed', cwd: join(working, 'sub') });
  f.session({ host: 'build-1', cwd: live });
  f.session({ cwd: local });
  f.session({ host: 'build-1', cwd: stopped, status: 'archived' });
  writeFileSync(handover, 'Keep ' + named);
  const removed: string[] = [];
  const report = sweepReport('workspace', () => {});
  const pass = () =>
    f.pass({
      program,
      runtime: f.runtime,
      remoteCall: (name) => (req) => {
        if (name === 'unreachable') throw Error('offline');
        if (req.op === 'scratch') {
          const result = inspectFolders(runner, [], evidence);
          return {
            ...result,
            worktrees: [
              ...result.worktrees,
              escaping,
              join(runner, 'worktrees', 'bad\nentry'),
            ],
          };
        }
        if (req.op === 'git')
          throw Error('an unsafe worktree path reached git');
        if (req.op === 'remove') {
          expect(req.version).toBe(1);
          removed.push(req.item.path);
          return removeFolder(runner, req.item, [], evidence);
        }
        return dispatch(req);
      },
      out: (line, why, kind) => {
        f.logs.push(line);
        report.out(line, why, kind);
        // A task resumes after listing and before the first removal.
        if (
          line.includes('listed ') &&
          line.includes('resumed') &&
          f.logs.filter(
            (row) => row.includes('listed ') && row.includes('resumed'),
          ).length === 2
        ) {
          writeFileSync(handover, 'Keep ' + named + ' and ' + changed);
          f.session({ host: 'build-1', cwd: late });
        }
      },
    });
  expect(pass()).toBe('dry');
  expect(removed).toEqual([]);
  for (const why of [
    'current handover',
    'unsafe scratch entry',
    'unsafe worktree entry',
    'runner or records unavailable',
  ])
    expect(f.logs.join('\n')).toContain(why);
  for (const path of [reserved, live, working])
    expect(
      f.logs.some(
        (line) =>
          line.includes(path) &&
          line.includes('named by a workspace or session'),
      ),
    ).toBe(true);
  const later = make('later');
  expect(pass()).toBe('swept');
  if (withVerdict) {
    expect(removed.sort()).toEqual([local, stale, stopped, archived].sort());
  } else {
    expect(removed.sort()).toEqual([local, stale, stopped].sort());
    expect(existsSync(archived)).toBe(true);
  }
  expect(existsSync(unknown)).toBe(true);
  expect(
    f.logs.some(
      (line) => line.includes(cloned) && line.includes('holds a git checkout'),
    ),
  ).toBe(true);
  expect(existsSync(lostWithVerdict)).toBe(true);
  expect(existsSync(conflicting)).toBe(true);
  expect(existsSync(lostArchive)).toBe(true);
  for (const folder of [cloned, lost, corrupt, foreign])
    expect(existsSync(folder)).toBe(true);
  const root = testTempDir('runner-report-');
  const monday = Date.parse('2026-12-07T00:00:00Z');
  report.finish(root, root, new Date(monday), 2 ** 30);
  const row = JSON.parse(
    readFileSync(join(root, 'workspace-passes.json'), 'utf8'),
  )[0];
  expect(row.folders).toBe(withVerdict ? 4 : 3);
  expect(row.worktrees).toBe(0);
  expect(row.kept['runner or records unavailable']).toBe(2);
  expect(row.kept['unsafe worktree entry']).toBeGreaterThan(0);
  for (const path of [
    later,
    named,
    changed,
    late,
    reserved,
    working,
    odd,
    live,
  ])
    expect(existsSync(path)).toBe(true);
  expect(existsSync(stale)).toBe(false);
  expect(pass()).toBe('swept');
  expect(existsSync(later)).toBe(false);
  if (!withVerdict) {
    const file = join(f.install, 'review-sessions.json');
    for (const rows of [
      '{',
      JSON.stringify([{ ...review, ended: 'agent-lost', verdict: undefined }]),
      JSON.stringify([{ ...review, repo: 'external/unknown' }]),
    ]) {
      writeFileSync(file, rows);
      pass();
      pass();
      expect(existsSync(archived)).toBe(true);
    }
    writeFileSync(
      file,
      JSON.stringify([{ ...review, status: 'stale', verdict: undefined }]),
    );
    pass();
    expect(existsSync(archived)).toBe(true);
    pass();
    expect(existsSync(archived), f.logs.slice(-8).join(' ')).toBe(false);
  }
}

describe('the workspace sweep on the standalone runtime', () => {
  test('a dirty kept worktree stays, is told to the lead once, and goes once its changes are committed', () => {
    const f = fixture();
    const ws = f.worktree('dirty');
    writeFileSync(join(ws.cwd, 'work.txt'), 'not committed\n');
    const id = f.archived(ws);
    expect(f.sessions.read(id).workspaceKept?.reason).toMatch(
      /1 uncommitted change/,
    );
    f.backdate(ws.cwd);

    expect(f.pass()).toBe('dry');
    expect(f.logs.join('\n')).toContain(
      `kept workspace ${ws.id} ("${ws.cwd}"): has 1 uncommitted change`,
    );
    expect(f.told).toHaveLength(1);
    expect(f.told[0]).toContain(
      `${ws.id}, branch task/dirty) has 1 uncommitted change`,
    );
    expect(f.told[0]).toContain('crewmill workspace-sweep release');
    expect(readWorkspaceSweepWaiting(f.install)).toMatchObject({
      count: 1,
      reasons: [['has 1 uncommitted change', 1]],
    });

    // Armed passes keep it, and tell the lead nothing more.
    expect(f.pass()).toBe('swept');
    expect(f.pass()).toBe('swept');
    expect(existsSync(ws.cwd)).toBe(true);
    expect(f.told).toHaveLength(1);
    expect(f.removes).toEqual([]);

    // Another guard keeps it for a pass (a file touched, as an index refresh
    // does), then only its changes again: the same changes are not told again.
    const recent = (BASE_TIME + 3 * DAY - 3_600_000) / 1000;
    utimesSync(join(ws.cwd, 'README.md'), recent, recent);
    f.logs.length = 0;
    expect(f.pass()).toBe('swept');
    f.backdate(ws.cwd);
    expect(f.pass()).toBe('swept');
    expect(f.told).toHaveLength(1);

    // Committed: listed on one pass, removed on the next, by the runtime's
    // own archive, never with --force; the branch keeps the commit.
    git(ws.cwd, 'add', '-A');
    git(
      ws.cwd,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      'commit',
      '-qm',
      'work',
    );
    f.backdate(ws.cwd);
    f.logs.length = 0;
    expect(f.pass()).toBe('swept');
    expect(f.logs.join('\n')).toContain(
      `would remove worktree "${ws.cwd}" (${ws.id}): clean, unchanged 48 h+; branch task/dirty keeps its commits`,
    );
    expect(existsSync(ws.cwd)).toBe(true);
    expect(f.pass()).toBe('swept');
    expect(existsSync(ws.cwd)).toBe(false);
    expect(f.removes).toEqual([
      [
        '-C',
        f.repo,
        '--no-optional-locks',
        '-c',
        'core.fsmonitor=false',
        'worktree',
        'remove',
        '--',
        ws.cwd,
      ],
    ]);
    expect(git(f.repo, 'log', '-1', '--format=%s', 'task/dirty')).toBe('work');
    expect(f.record(ws.id).archivedAt).toBeDefined();
    expect(f.sessions.read(id).workspaceKept).toBeUndefined();
    expect(f.told.at(-1)).toMatch(/removed 1 standalone worktrees/);
    expect(readWorkspaceSweepWaiting(f.install)?.count).toBe(0);
  });

  test('a released dirty worktree has its changes saved byte for byte, then goes; a change after the release makes it lapse', () => {
    const f = fixture();
    const ws = f.worktree('released');
    // Text that is not UTF-8 (Latin-1), tracked and untracked.
    writeFileSync(join(ws.cwd, 'menu.txt'), Buffer.from('caf\xe9\n', 'latin1'));
    git(ws.cwd, 'add', 'menu.txt');
    git(
      ws.cwd,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      'commit',
      '-qm',
      'menu',
    );
    const head = git(ws.cwd, 'rev-parse', 'HEAD');
    const edited = Buffer.from('caf\xe9 au lait \xe0\n', 'latin1');
    writeFileSync(join(ws.cwd, 'menu.txt'), edited);
    writeFileSync(join(ws.cwd, 'README.md'), 'edited\n');
    mkdirSync(join(ws.cwd, 'notes'));
    writeFileSync(
      join(ws.cwd, 'notes', 'draft.txt'),
      Buffer.from('br\xfbl\xe9\n', 'latin1'),
    );
    const id = f.archived(ws);
    f.backdate(ws.cwd);
    // A diff command the repository configures is never run: the saved
    // patch is git's own.
    const marker = join(f.base, 'external-diff-ran');
    const external = join(f.base, 'external-diff');
    standIn(external, `#!/bin/sh\ntouch '${marker}'\necho not-a-patch\n`);
    git(f.repo, 'config', 'diff.external', external);

    expect(releaseStandaloneWorktree(f.deps(), ws.id)).toBe(0);
    expect(f.logs.at(-1)).toMatch(/released ws-.*3 uncommitted changes/);
    // An edit after the release, to one byte that is not UTF-8 for another:
    // it lapses, and nothing is removed.
    writeFileSync(
      join(ws.cwd, 'menu.txt'),
      Buffer.from('caf\xe8 au lait \xe0\n', 'latin1'),
    );
    f.backdate(ws.cwd);
    expect(f.pass()).toBe('dry');
    expect(f.logs.join('\n')).toContain(
      'has 3 uncommitted changes, changed since the owner released it',
    );
    expect(f.pass()).toBe('swept');
    expect(existsSync(ws.cwd)).toBe(true);
    writeFileSync(join(ws.cwd, 'menu.txt'), edited);
    f.backdate(ws.cwd);
    const expected = spawnSync(
      'git',
      ['-C', ws.cwd, 'diff', '--no-ext-diff', '--binary', 'HEAD'],
      { env: { ...process.env, GIT_EXTERNAL_DIFF: '' } },
    ).stdout;

    expect(releaseStandaloneWorktree(f.deps(), ws.id)).toBe(0);
    f.logs.length = 0;
    expect(f.pass()).toBe('swept');
    expect(f.logs.join('\n')).toContain(
      `would remove worktree "${ws.cwd}" (${ws.id}): released by the owner with 3 uncommitted changes`,
    );
    expect(existsSync(ws.cwd)).toBe(true);
    expect(f.pass()).toBe('swept');
    expect(existsSync(ws.cwd)).toBe(false);
    expect(f.removes).toEqual([
      [
        '-C',
        f.repo,
        '--no-optional-locks',
        '-c',
        'core.fsmonitor=false',
        'worktree',
        'remove',
        '--force',
        '--',
        ws.cwd,
      ],
    ]);
    const [saved] = readdirSync(join(f.install, KEPT_CHANGES));
    const folder = join(f.install, KEPT_CHANGES, saved!);
    expect(saved).toMatch(new RegExp(`^${ws.id}-`));
    expect(existsSync(marker)).toBe(false);
    const patch = join(folder, 'changes.patch');
    expect(readFileSync(patch).equals(expected)).toBe(true);
    expect(
      readFileSync(join(folder, 'untracked', 'notes', 'draft.txt')).equals(
        Buffer.from('br\xfbl\xe9\n', 'latin1'),
      ),
    ).toBe(true);
    expect(
      JSON.parse(readFileSync(join(folder, 'kept.json'), 'utf8')),
    ).toMatchObject({
      workspace: ws.id,
      branch: 'task/released',
      head,
      untracked: ['notes/draft.txt'],
    });
    expect(lstatSync(folder).mode & 0o777).toBe(0o700);
    expect(lstatSync(patch).mode & 0o777).toBe(0o600);
    // The patch puts the changes back on the branch, byte for byte.
    const back = join(f.base, 'back');
    git(f.repo, 'worktree', 'add', '-q', back, 'task/released');
    git(back, 'apply', '--binary', patch);
    expect(readFileSync(join(back, 'menu.txt')).equals(edited)).toBe(true);
    expect(readFileSync(join(back, 'README.md'), 'utf8')).toBe('edited\n');
    expect(f.record(ws.id).archivedAt).toBeDefined();
    expect(f.sessions.read(id).workspaceKept).toBeUndefined();
    const state = JSON.parse(
      readFileSync(join(f.install, STANDALONE_SWEEP_STATE), 'utf8'),
    ) as { released: Record<string, unknown> };
    expect(state.released).toEqual({});
  });

  test('a released worktree edited while its changes are saved stays', () => {
    const f = fixture();
    const ws = f.worktree('racing');
    writeFileSync(join(ws.cwd, 'draft.txt'), 'first\n');
    f.archived(ws);
    f.backdate(ws.cwd);
    expect(releaseStandaloneWorktree(f.deps(), ws.id)).toBe(0);
    expect(f.pass()).toBe('dry');
    // Right after git writes the saved patch, the untracked file changes.
    f.after((command, args) => {
      if (
        command === 'git' &&
        args.some((arg) =>
          arg.startsWith(`--output=${join(f.install, KEPT_CHANGES)}`),
        )
      )
        writeFileSync(join(ws.cwd, 'draft.txt'), 'second\n');
    });
    f.logs.length = 0;
    expect(f.pass()).toBe('swept');
    expect(f.logs.join('\n')).toContain(
      `kept worktree "${ws.cwd}" (${ws.id}): its changes could not be saved (the changes changed while they were saved)`,
    );
    expect(f.removes).toEqual([]);
    expect(readFileSync(join(ws.cwd, 'draft.txt'), 'utf8')).toBe('second\n');
    expect(f.record(ws.id).archivedAt).toBeUndefined();
  });

  test('a worktree with a finished local record inside goes with it, and no session says it is kept', () => {
    const f = fixture();
    const ws = f.worktree('resumed');
    writeFileSync(join(ws.cwd, 'work.txt'), 'x\n');
    const first = f.archived(ws);
    expect(f.sessions.read(first).workspaceKept).toBeDefined();
    git(ws.cwd, 'add', '-A');
    git(
      ws.cwd,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      'commit',
      '-qm',
      'work',
    );
    // A resumed task in a local record of its own, hard-stopped in turn.
    const own = createWorkspaceStore({
      home: f.install,
      run: realRunner,
      now: () => new Date(OLD_TIME),
    }).create({ isolation: 'local', path: ws.cwd });
    const second = f.archived(
      { id: own.id, cwd: own.cwd },
      { keepWorkspace: true },
    );
    // The resumed builder published the commit before stopping.
    git(ws.cwd, 'push', '-q', 'origin', 'HEAD:refs/heads/resumed');
    f.backdate(ws.cwd);
    expect(f.pass()).toBe('dry');
    expect(f.logs.join('\n')).toContain(`would remove worktree "${ws.cwd}"`);
    expect(f.pass()).toBe('swept');
    expect(existsSync(ws.cwd)).toBe(false);
    expect(f.record(ws.id).archivedAt).toBeDefined();
    expect(f.record(own.id).archivedAt).toBeDefined();
    for (const one of [first, second]) {
      expect(f.sessions.read(one).keepWorkspace).toBeUndefined();
      expect(f.sessions.read(one).workspaceKept).toBeUndefined();
    }
  });

  test('even a clean worktree with a local WIP stays while recycle holds it', () => {
    const f = fixture();
    const ws = f.worktree('unpublished');
    git(ws.cwd, 'commit', '--allow-empty', '-qm', 'WIP');
    f.archived(ws, { keepWorkspace: true });
    f.backdate(ws.cwd);
    const dir = join(f.install, 'recycle-held-workspaces');
    mkdirSync(dir);
    writeFileSync(join(dir, ws.id), ws.cwd + '\npush failed');
    f.pass();
    f.pass();
    expect(f.logs.join('\n')).toContain('held by recycle');
    expect(existsSync(ws.cwd)).toBe(true);
    expect(f.record(ws.id).archivedAt).toBeUndefined();
  });

  test('a failed hold lookup keeps a clean worktree', () => {
    const f = fixture();
    const ws = f.worktree('unreadable');
    f.archived(ws, { keepWorkspace: true });
    f.backdate(ws.cwd);
    writeFileSync(join(f.install, 'recycle-held-workspaces'), 'invalid');
    f.pass();
    expect(f.logs.join('\n')).toContain('held by recycle');
    expect(existsSync(ws.cwd)).toBe(true);
  });

  test('a sibling project hold protects a shared worktree even after the project is disabled', () => {
    const f = fixture();
    const ws = f.worktree('sibling');
    f.archived(ws, { keepWorkspace: true });
    f.backdate(ws.cwd);
    const registry = join(f.install, 'projects.json');
    writeFileSync(registry, '{');
    f.pass();
    expect(f.logs.join('\n')).toContain('project registry could not be read');
    expect(existsSync(ws.cwd)).toBe(true);

    const projects = [
      { id: 'first', repo: 'example/first', home: '.', enabled: true },
      { id: 'other', repo: 'example/other', home: 'other', enabled: false },
    ];
    writeFileSync(registry, JSON.stringify({ version: 1, projects }));
    const dir = join(f.install, 'other', 'recycle-held-workspaces');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ws.id), ws.cwd + '\npush failed');
    f.pass();
    expect(f.logs.join('\n')).toContain('held by recycle');
    expect(existsSync(ws.cwd)).toBe(true);
    expect(f.record(ws.id).archivedAt).toBeUndefined();
  });

  test('an archived claim blocks both the sweep and direct settlement before PID publication', () => {
    const f = fixture();
    const ws = f.worktree('starting');
    const one = f.session({ cwd: ws.cwd, workspaceId: ws.id });
    f.sessions.enqueue(one.id, 'start', 'queue');
    f.sessions.claim(one.id, one.turns + 1);
    f.runtime.archive(one.id, { force: true });
    expect(releaseStandaloneWorktree(f.deps(), ws.id)).toBe(1);
    expect(f.logs.at(-1)).toContain(
      `a turn of session ${one.id} is still stopping`,
    );
    const workspaces = createWorkspaceStore({
      home: f.install,
      run: realRunner,
    });
    expect(settleLeftWorkspace(f.sessions, workspaces, ws.id)).toEqual({
      archived: false,
      reason: `session ${one.id} still works in it`,
    });
    expect(existsSync(ws.cwd)).toBe(true);
  });

  test('a claimed CLI in the worktree folder guards it through an unrelated record', () => {
    const f = fixture();
    const ws = f.worktree('visiting');
    const one = f.session({ cwd: ws.cwd, workspaceId: f.lead.workspaceId });
    f.sessions.enqueue(one.id, 'start', 'queue');
    f.sessions.claim(one.id, one.turns + 1);
    f.runtime.archive(one.id, { force: true });
    expect(releaseStandaloneWorktree(f.deps(), ws.id)).toBe(1);
    expect(f.logs.at(-1)).toContain(`used by live session ${one.id}`);
    expect(existsSync(ws.cwd)).toBe(true);
  });

  test('release refuses a worktree a live session works in, and a clean one', () => {
    const f = fixture();
    const ws = f.worktree('busy');
    writeFileSync(join(ws.cwd, 'work.txt'), 'x\n');
    const live = f.session({ cwd: ws.cwd, workspaceId: ws.id });
    expect(releaseStandaloneWorktree(f.deps(), ws.id)).toBe(1);
    expect(f.logs.at(-1)).toContain(`used by live session ${live.id}`);
    const clean = f.worktree('clean');
    f.archived(clean, { keepWorkspace: true });
    expect(releaseStandaloneWorktree(f.deps(), clean.id)).toBe(1);
    expect(f.logs.at(-1)).toContain('it has no uncommitted changes');
    expect(releaseStandaloneWorktree(f.deps(), 'ws-nothere')).toBe(1);
  });

  test("a hard-stopped task's worktree that a successor took over is never touched", () => {
    const f = fixture();
    const ws = f.worktree('taken');
    const stopped = f.archived(ws, { keepWorkspace: true });
    // The successor works in a local workspace of its own on the worktree.
    const own = f.runtime.workspace.create({
      isolation: 'local',
      path: ws.cwd,
    });
    const successor = f.session({ cwd: own.cwd!, workspaceId: own.id });
    f.backdate(ws.cwd);
    for (let n = 0; n < 3; n += 1) f.pass();
    expect(f.logs.join('\n')).toContain(
      `kept workspace ${ws.id} ("${ws.cwd}"): left to session ${successor.id}, which took its task over`,
    );
    expect(f.logs.join('\n')).not.toMatch(/would (remove|archive)/);
    expect(existsSync(ws.cwd)).toBe(true);
    expect(f.removes).toEqual([]);
    expect(f.record(ws.id).archivedAt).toBeUndefined();
    expect(f.sessions.read(stopped).keepWorkspace).toBe(true);
  });

  test("a hard-stopped task's worktree no session took waits out the resume window, then goes", () => {
    const f = fixture();
    const ws = f.worktree('orphan');
    // Archived 30 h before the first pass: its task may still resume.
    const one = f.session({ cwd: ws.cwd, workspaceId: ws.id });
    f.at(BASE_TIME - 30 * 3_600_000);
    f.runtime.archive(one.id, { keepWorkspace: true });
    f.at(BASE_TIME);
    f.backdate(ws.cwd);
    expect(f.pass()).toBe('dry');
    expect(f.logs.join('\n')).toContain(
      'archived with its workspace kept within 48 h: its task may still resume in it',
    );
    expect(existsSync(ws.cwd)).toBe(true);
    // A day later, 54 h after the archive, it is listed, and the next pass
    // removes it.
    expect(RECENT_MS).toBe(48 * 3_600_000);
    f.logs.length = 0;
    expect(f.pass()).toBe('swept');
    expect(f.logs.join('\n')).toContain(`would remove worktree "${ws.cwd}"`);
    expect(existsSync(ws.cwd)).toBe(true);
    expect(f.pass()).toBe('swept');
    expect(existsSync(ws.cwd)).toBe(false);
    expect(f.sessions.read(one.id).keepWorkspace).toBeUndefined();
    expect(f.record(ws.id).archivedAt).toBeDefined();
    expect(git(f.repo, 'branch', '--list', 'task/orphan')).toContain(
      'task/orphan',
    );
  });

  test('a record whose folder is gone is archived on the second pass', () => {
    const f = fixture();
    const ws = f.worktree('gone');
    writeFileSync(join(ws.cwd, 'work.txt'), 'x\n');
    const id = f.archived(ws);
    rmSync(ws.cwd, { recursive: true, force: true });
    const local = createWorkspaceStore({
      home: f.install,
      run: realRunner,
      now: () => new Date(OLD_TIME),
    }).create({ isolation: 'local', path: f.base });
    expect(f.pass()).toBe('dry');
    expect(f.logs.join('\n')).toContain(
      `would archive workspace ${ws.id} ("${ws.cwd}"): every session archived 48 h+; its folder is gone`,
    );
    expect(f.logs.join('\n')).toContain(
      `would archive workspace ${local.id} ("${f.base}"): every session archived 48 h+; the folder stays`,
    );
    expect(f.record(ws.id).archivedAt).toBeUndefined();
    expect(f.pass()).toBe('swept');
    expect(f.record(ws.id).archivedAt).toBeDefined();
    expect(f.record(local.id).archivedAt).toBeDefined();
    expect(existsSync(f.base)).toBe(true);
    // The lead's record on a folder inside it is not in its group.
    expect(f.record(f.lead.workspaceId!).archivedAt).toBeUndefined();
    expect(git(f.repo, 'worktree', 'list')).not.toContain(ws.cwd);
    expect(f.sessions.read(id).workspaceKept).toBeUndefined();
    expect(f.told.at(-1)).toMatch(/archived 2 workspace records/);
  });

  test('a listed worktree used again before arming holds the sweep, and one changed between passes stays', () => {
    const f = fixture();
    const ws = f.worktree('used');
    f.archived(ws, { keepWorkspace: true });
    f.backdate(ws.cwd);
    expect(f.pass({ mode: 'dry' })).toBe('dry');
    expect(f.logs.join('\n')).toContain(`would remove worktree "${ws.cwd}"`);
    // A session starts in it before the sweep is armed.
    const again = f.session({ cwd: ws.cwd, workspaceId: ws.id });
    expect(f.pass()).toBe('held');
    expect(f.logs.join('\n')).toContain(
      `used again since it was listed: workspace:${ws.id} (used by live session ${again.id})`,
    );
    expect(f.pass()).toBe('held');
    expect(existsSync(ws.cwd)).toBe(true);

    // Armed: a worktree changed between its listing and the next pass stays.
    const g = fixture();
    expect(g.pass()).toBe('dry');
    expect(g.pass()).toBe('swept');
    const other = g.worktree('changed');
    g.archived(other, { keepWorkspace: true });
    g.backdate(other.cwd);
    expect(g.pass()).toBe('swept');
    expect(g.logs.join('\n')).toContain(`would remove worktree "${other.cwd}"`);
    utimesSync(
      join(other.cwd, 'README.md'),
      (OLD_TIME + 1000) / 1000,
      (OLD_TIME + 1000) / 1000,
    );
    expect(g.pass()).toBe('swept');
    expect(existsSync(other.cwd)).toBe(true);
    expect(g.removes).toEqual([]);
    expect(g.pass()).toBe('swept');
    expect(existsSync(other.cwd)).toBe(false);
  });

  test("keeps a worktree a process has open, a locked one, a roster seat's and the lead's", () => {
    const f = fixture();
    const seat = f.worktree('seat');
    const seated = f.archived(seat, { keepWorkspace: true });
    f.backdate(seat.cwd);
    const held = f.worktree('open');
    f.archived(held, { keepWorkspace: true });
    f.backdate(held.cwd);
    f.setOpen([join(held.cwd, 'README.md')]);
    const locked = f.worktree('locked');
    f.archived(locked, { keepWorkspace: true });
    git(f.repo, 'worktree', 'lock', locked.cwd);
    f.backdate(locked.cwd);
    const roster = () => ({ lead: f.lead.id, backendA: seated });
    for (let n = 0; n < 3; n += 1) f.pass({ roster });
    const log = f.logs.join('\n');
    expect(log).toContain(
      `kept workspace ${held.id} ("${held.cwd}"): a process has it open`,
    );
    expect(log).toContain(
      `kept workspace ${seat.id} ("${seat.cwd}"): holds a roster session`,
    );
    expect(log).toContain(
      `kept workspace ${locked.id} ("${locked.cwd}"): worktree is locked`,
    );
    expect(log).toContain(`("${f.repo}"): used by live session ${f.lead.id}`);
    expect(log).not.toMatch(/would (remove|archive)/);
    expect(existsSync(held.cwd)).toBe(true);
    expect(existsSync(locked.cwd)).toBe(true);
    expect(existsSync(seat.cwd)).toBe(true);
    expect(f.removes).toEqual([]);
  });

  test('refuses on unreadable evidence and changes nothing', () => {
    const f = fixture();
    const ws = f.worktree('refused');
    f.archived(ws, { keepWorkspace: true });
    f.backdate(ws.cwd);
    expect(workspaceSweep(f.deps({ roster: () => null }))).toBe('refused');
    expect(f.logs.at(-1)).toBe(
      'REFUSED: the roster could not be read; nothing was removed',
    );
    const corrupt = join(f.install, 'sessions', `${randomUUID()}.json`);
    writeFileSync(corrupt, '{');
    expect(workspaceSweep(f.deps())).toBe('refused');
    expect(f.logs.at(-1)).toBe(
      'REFUSED: a session record could not be read; nothing was removed',
    );
    rmSync(corrupt);
    f.breakEvidence('worktree list');
    expect(workspaceSweep(f.deps())).toBe('refused');
    expect(f.logs.at(-1)).toBe(
      `REFUSED: the git worktrees of ${f.repo} could not be read; nothing was removed`,
    );
    f.breakEvidence('lsof');
    expect(workspaceSweep(f.deps())).toBe('refused');
    expect(f.logs.at(-1)).toBe(
      'REFUSED: the open files could not be read; nothing was removed',
    );
    expect(existsSync(join(f.install, STANDALONE_SWEEP_STATE))).toBe(false);
    expect(existsSync(ws.cwd)).toBe(true);
  });

  test('crewmill status reads the waiting list of whichever sweep passed last', () => {
    const f = fixture();
    const write = (file: string, at: string, reason: string) =>
      writeFileSync(
        join(f.install, file),
        JSON.stringify({ waiting: { at, workspaces: { a: reason } } }),
      );
    write('workspace-sweep.json', '2026-12-01T00:00:00.000Z', 'paseo');
    write(STANDALONE_SWEEP_STATE, '2026-12-02T00:00:00.000Z', 'standalone');
    expect(readWorkspaceSweepWaiting(f.install)?.reasons).toEqual([
      ['standalone', 1],
    ]);
    write('workspace-sweep.json', '2026-12-03T00:00:00.000Z', 'paseo');
    expect(readWorkspaceSweepWaiting(f.install)?.reasons).toEqual([
      ['paseo', 1],
    ]);
  });

  test("refuses when the runtime's worktree folder is a link or others can write it", () => {
    const f = fixture();
    const ws = f.worktree('rooted');
    f.archived(ws, { keepWorkspace: true });
    f.backdate(ws.cwd);
    const root = join(f.install, 'worktrees');
    chmodSync(root, 0o777);
    expect(workspaceSweep(f.deps())).toBe('refused');
    expect(f.logs.at(-1)).toBe(
      `REFUSED: the worktree folder can be written by others (${root}); nothing was looked at`,
    );
    chmodSync(root, 0o700);
    renameSync(root, join(f.base, 'moved'));
    symlinkSync(join(f.base, 'moved'), root);
    expect(workspaceSweep(f.deps())).toBe('refused');
    expect(f.logs.at(-1)).toBe(
      `REFUSED: the worktree folder is a link (${root}); nothing was looked at`,
    );
    expect(existsSync(join(f.base, 'moved', 'rooted'))).toBe(true);
    expect(existsSync(join(f.install, STANDALONE_SWEEP_STATE))).toBe(false);
  });

  test("never removes a worktree a record places outside the runtime's worktree folder", () => {
    const f = fixture();
    const ws = f.worktree('placed');
    f.archived(ws, { keepWorkspace: true });
    // The record now names a registered worktree elsewhere.
    const elsewhere = join(f.base, 'elsewhere');
    git(f.repo, 'worktree', 'add', '-q', '-b', 'task/elsewhere', elsewhere);
    f.backdate(elsewhere);
    const file = join(f.install, 'workspaces', `${ws.id}.json`);
    writeFileSync(
      file,
      JSON.stringify({
        ...JSON.parse(readFileSync(file, 'utf8')),
        cwd: elsewhere,
      }),
    );
    for (let n = 0; n < 3; n += 1) f.pass();
    expect(f.logs.join('\n')).toContain(
      `kept workspace ${ws.id} ("${elsewhere}"): its folder is outside the runtime's worktree folder`,
    );
    expect(existsSync(elsewhere)).toBe(true);
    expect(f.removes).toEqual([]);
    expect(releaseStandaloneWorktree(f.deps(), ws.id)).toBe(1);
  });

  test("a released worktree goes whatever diff format the repository's settings ask for", () => {
    const f = fixture();
    const ws = f.worktree('formats');
    writeFileSync(join(ws.cwd, 'README.md'), 'edited\n');
    f.archived(ws);
    f.backdate(ws.cwd);
    git(f.repo, 'config', 'diff.noprefix', 'true');
    git(f.repo, 'config', 'diff.mnemonicPrefix', 'true');
    git(f.repo, 'config', 'color.diff', 'always');
    // A read folder a stopped pass left behind goes with the next pass; one
    // that may be in use stays.
    const left = join(f.install, '.workspace-sweep-read-left');
    const fresh = join(f.install, '.workspace-sweep-read-fresh');
    mkdirSync(left);
    mkdirSync(fresh);
    const hours = (Date.now() - 2 * 3_600_000) / 1000;
    utimesSync(left, hours, hours);
    expect(releaseStandaloneWorktree(f.deps(), ws.id)).toBe(0);
    expect(f.pass()).toBe('dry');
    expect(existsSync(left)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(f.pass()).toBe('swept');
    expect(existsSync(ws.cwd)).toBe(false);
    const [saved] = readdirSync(join(f.install, KEPT_CHANGES));
    const patch = readFileSync(
      join(f.install, KEPT_CHANGES, saved!, 'changes.patch'),
      'utf8',
    );
    expect(patch).toContain('diff --git a/README.md b/README.md');
    expect(patch).not.toContain('\u001b[');
  });

  test('a release whose copy cannot be proven ends: the copy goes, the worktree stays, and the lead is told', () => {
    const f = fixture();
    const ws = f.worktree('unproven');
    writeFileSync(join(ws.cwd, 'README.md'), 'edited\n');
    f.archived(ws);
    f.backdate(ws.cwd);
    expect(releaseStandaloneWorktree(f.deps(), ws.id)).toBe(0);
    expect(f.pass()).toBe('dry');
    f.fail(
      (command, args) =>
        command === 'git' && args.includes('apply') && args.includes('--check'),
    );
    f.logs.length = 0;
    expect(f.pass()).toBe('swept');
    expect(f.logs.join('\n')).toContain(
      `kept worktree "${ws.cwd}" (${ws.id}): its changes could not be saved (the saved patch does not apply to the worktree); the release ends`,
    );
    expect(f.removes).toEqual([]);
    expect(existsSync(ws.cwd)).toBe(true);
    expect(readdirSync(join(f.install, KEPT_CHANGES))).toEqual([]);
    expect(f.told.at(-1)).toContain(
      `the released changes of "${ws.cwd}" (${ws.id}) could not be saved (the saved patch does not apply to the worktree), so the worktree stays and its release ends`,
    );
    const state = JSON.parse(
      readFileSync(join(f.install, STANDALONE_SWEEP_STATE), 'utf8'),
    ) as { released: Record<string, unknown> };
    expect(state.released).toEqual({});
    // Not released any more: later passes keep it and save nothing.
    f.fail(null);
    f.logs.length = 0;
    expect(f.pass()).toBe('swept');
    expect(f.pass()).toBe('swept');
    expect(f.logs.join('\n')).toContain(
      `kept workspace ${ws.id} ("${ws.cwd}"): has 1 uncommitted change`,
    );
    expect(readdirSync(join(f.install, KEPT_CHANGES))).toEqual([]);
    expect(existsSync(ws.cwd)).toBe(true);
  });

  test('a release ends at once when its save fails, even when a later group refuses the pass', () => {
    const f = fixture();
    // Armed first, so a changed listing does not hold it.
    expect(f.pass()).toBe('dry');
    expect(f.pass()).toBe('swept');
    // Made first, so it is settled first.
    const ws = f.worktree('first', OLD_TIME - 3_600_000);
    writeFileSync(join(ws.cwd, 'README.md'), 'edited\n');
    f.archived(ws);
    const other = f.worktree('second');
    f.archived(other, { keepWorkspace: true });
    f.backdate(ws.cwd);
    f.backdate(other.cwd);
    const root = join(f.install, 'worktrees');
    expect(releaseStandaloneWorktree(f.deps(), ws.id)).toBe(0);
    expect(f.pass()).toBe('swept');
    expect(existsSync(other.cwd)).toBe(true);
    // The first group's proof fails, and the root turns unsafe before the
    // second group's removal.
    f.fail((command, args) => {
      if (command !== 'git' || !args.includes('apply')) return false;
      chmodSync(root, 0o777);
      return true;
    });
    expect(f.pass()).toBe('refused');
    expect(f.logs.join('\n')).toContain(
      'REFUSED: the worktree folder can be written by others',
    );
    const ended = () =>
      f.told.filter((one) => one.includes('its release ends')).length;
    expect(ended()).toBe(1);
    const state = () =>
      JSON.parse(
        readFileSync(join(f.install, STANDALONE_SWEEP_STATE), 'utf8'),
      ) as { released: Record<string, unknown> };
    expect(state().released).toEqual({});
    // The next tick, the root safe again: the first stays unreleased and
    // nothing is saved or told again; the second goes.
    f.fail(null);
    chmodSync(root, 0o700);
    expect(f.pass()).toBe('swept');
    expect(ended()).toBe(1);
    expect(existsSync(ws.cwd)).toBe(true);
    expect(existsSync(other.cwd)).toBe(false);
    expect(readdirSync(join(f.install, KEPT_CHANGES))).toEqual([]);
  });

  test('a release that ends on the first armed pass, which then refuses, does not hold the sweep', () => {
    const f = fixture();
    const ws = f.worktree('first', OLD_TIME - 3_600_000);
    writeFileSync(join(ws.cwd, 'README.md'), 'edited\n');
    f.archived(ws);
    const other = f.worktree('second');
    f.archived(other, { keepWorkspace: true });
    f.backdate(ws.cwd);
    f.backdate(other.cwd);
    const root = join(f.install, 'worktrees');
    expect(releaseStandaloneWorktree(f.deps(), ws.id)).toBe(0);
    expect(f.pass()).toBe('dry');
    f.fail((command, args) => {
      if (command !== 'git' || !args.includes('apply')) return false;
      chmodSync(root, 0o777);
      return true;
    });
    expect(f.pass()).toBe('refused');
    f.fail(null);
    chmodSync(root, 0o700);
    expect(f.pass()).toBe('swept');
    expect(f.pass()).toBe('swept');
    expect(f.logs.join('\n')).not.toContain('used again since it was listed');
    expect(existsSync(other.cwd)).toBe(false);
    expect(existsSync(ws.cwd)).toBe(true);
    expect(readdirSync(join(f.install, KEPT_CHANGES))).toEqual([]);
    const state = JSON.parse(
      readFileSync(join(f.install, STANDALONE_SWEEP_STATE), 'utf8'),
    ) as { released: Record<string, unknown>; held?: string[] };
    expect(state.released).toEqual({});
    expect(state.held ?? []).toEqual([]);
  });
});

test('the same operating keep protects a clean standalone record, doctor and explicit release', () => {
  const f = fixture();
  const wt = f.worktree('kept');
  f.archived(wt, { keepWorkspace: true });
  f.backdate(wt.cwd);
  const deps = f.deps({ runtime: f.runtime });
  const old = PRODUCT.worktreeKeep;
  try {
    PRODUCT.worktreeKeep = ['relative'];
    expect(f.pass()).toBe('refused');
    PRODUCT.worktreeKeep = [wt.cwd];
    expect(f.pass()).toBe('dry');
    expect(f.pass()).toBe('swept');
    expect(existsSync(wt.cwd)).toBe(true);
    expect(f.record(wt.id).archivedAt).toBeUndefined();
    expect(f.removes).toEqual([]);
    writeFileSync(join(wt.cwd, 'notes.txt'), 'kept bytes');
    const item = workspaceChecks(deps).find(
      (one) => one.name === `workspace ${wt.id}`,
    );
    expect(item?.lines).toContain(
      'protected by local.worktreeKeep ' + JSON.stringify(wt.cwd),
    );
    expect(item?.repair).toBeUndefined();
    expect(releaseStandaloneWorktree(deps, wt.id)).toBe(1);
    expect(f.logs.at(-1)).toContain(
      'local.worktreeKeep ' + JSON.stringify(wt.cwd),
    );
    expect(readFileSync(join(wt.cwd, 'notes.txt'), 'utf8')).toBe('kept bytes');
  } finally {
    if (old === undefined) delete PRODUCT.worktreeKeep;
    else PRODUCT.worktreeKeep = old;
  }
});

test.each(['status', 'HEAD'])(
  'a refused container export at %s retains the workspace and reaches the lead',
  (step) => {
    const f = runnerFixture();
    const held = f.retain('recovery-refusal');
    const call: Call = (request) => {
      if (request.op === 'hello')
        return { ...(f.call(request) as object), containers: true };
      if (
        request.op === 'git' &&
        request.cwd === held.cwd &&
        request.args.includes(step)
      )
        return {
          code: 1,
          stdout: '',
          stderr: 'container recovery quarantined',
        };
      return f.call(request);
    };
    f.pass({ remoteCall: () => call });
    expect(f.told.join(' ')).toContain('container recovery quarantined');
    expect(existsSync(held.cwd)).toBe(true);
  },
);

test('the lead hears about a hold raised during final recorded removal', () => {
  const publish: Runner = (cmd, args, options) => {
    if (cmd === 'git' && args[0] === 'check-ref-format')
      return { code: 0, stdout: '', stderr: '' };
    if (cmd === 'git' && args[2] === 'ls-remote')
      return {
        code: 0,
        stdout: git(f.repo, 'rev-parse', 'HEAD') + '\t' + args.at(-1) + '\n',
        stderr: '',
      };
    return f.deps().run(cmd, args, options);
  };
  const f = runnerFixture(publish);
  const held = f.retain('archive-held');
  let attempted = false;
  const call: Call = (request) => {
    if (request.op === 'remove' && request.item.path === held.cwd) {
      attempted = true;
      return { removed: false, recoveryHold: true };
    }
    return f.call(request);
  };
  const pass = () => f.pass({ run: publish, remoteCall: () => call });
  pass();
  pass();
  expect(attempted).toBe(true);
  expect(f.told.join(' ')).toContain('container recovery quarantined');
  expect(existsSync(held.cwd)).toBe(true);
});

test('archiving and the two retained sweep passes use the installation runner for publication', () => {
  const lookups: string[] = [];
  const upstream: Runner = (command, words, options) => {
    if (command === 'git' && words[0] === 'check-ref-format')
      return { code: 0, stdout: '', stderr: '' };
    if (command === 'git' && words[2] === 'ls-remote') {
      expect(words[1]).toBe(join(f.install, 'product'));
      expect(options?.timeoutMs).toBe(30000);
      const branch = words.at(-1)!;
      lookups.push(branch);
      return {
        code: 0,
        stdout: git(f.repo, 'rev-parse', 'HEAD') + '\t' + branch + '\n',
        stderr: '',
      };
    }
    return f.deps().run(command, words, options);
  };
  const f = runnerFixture(upstream);
  const first = f.make('container-now');
  f.oldRuntime.archive(first.session);
  expect(lookups).toEqual(['refs/heads/container-now']);
  expect(existsSync(first.cwd)).toBe(false);
  const held = f.retain('container-later');
  const pass = () => f.pass({ run: upstream });
  pass();
  expect(lookups, f.logs.slice(-6).join('\n')).toContain(
    'refs/heads/container-later',
  );
  expect(existsSync(held.cwd)).toBe(true);
  pass();
  expect(
    lookups.filter((one) => one === 'refs/heads/container-later').length,
  ).toBeGreaterThanOrEqual(3);
  expect(existsSync(held.cwd)).toBe(false);
});

test.each([
  'eligible',
  'cost missing',
  'cost and verdict missing',
  'other runner',
  'dry',
  'held',
  'changed',
])('finished remote review on the first armed listing: %s', (kind) => {
  const f = runnerFixture();
  const program = join(f.base, 'program');
  mkdirSync(join(program, HANDOVER_DIR), { recursive: true });
  const pass = () =>
    f.pass({
      program,
      runtime: f.runtime,
      mode: kind === 'dry' ? 'dry' : 'on',
    });
  pass();
  pass();
  if (kind === 'held') {
    const file = join(f.install, 'workspace-sweep-standalone.json');
    const state = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(
      file,
      JSON.stringify({ ...state, armed: false, held: ['workspace:reused'] }),
    );
  }
  const id = randomUUID();
  const folder = join(f.runner, 'scratch', 'review-' + id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'verdict.md'), 'proved');
  const now = new Date().toISOString();
  const record = (active = false) =>
    writeFileSync(
      join(f.install, 'review-sessions.json'),
      JSON.stringify([
        {
          id,
          repo: PRODUCT_REPO,
          number: 1,
          reviewer: 'g5',
          proofPlan: false,
          head: 'a'.repeat(40),
          host: kind === 'other runner' ? 'other' : f.host,
          status: active ? 'active' : 'finished',
          requestedAt: now,
          attempts: 1,
          ...(!active
            ? {
                archivedAt: now,
                verdict:
                  kind === 'cost and verdict missing'
                    ? undefined
                    : { word: 'APPROVE', id: 42 },
                ...(kind.startsWith('cost')
                  ? {}
                  : {
                      cost: {
                        amount: 1,
                        model: 'test',
                        at: now,
                        created: now,
                      },
                    }),
              }
            : {}),
        },
      ]),
    );
  record();
  let attempted = false;
  const result = f.pass({
    program,
    runtime: f.runtime,
    mode: kind === 'dry' ? 'dry' : 'on',
    remoteCall: () => (req) => {
      if (req.op === 'remove' && 'newest' in req.item) {
        attempted = true;
        if (kind === 'changed') throw Error('not rechecked');
        return removeFolder(f.runner, req.item, [], () => ({
          code: 0,
          stdout: 'n' + process.cwd() + '\n',
          stderr: '',
        }));
      }
      return f.call(req);
    },
    out: (line) => {
      f.logs.push(line);
      if (kind === 'changed' && line.includes('listed ') && line.includes(id))
        record(true);
    },
  });
  const eligible = kind === 'eligible' || kind === 'cost missing';
  expect(attempted, f.logs.join(' ')).toBe(eligible);
  if (kind === 'changed') expect(f.logs.join(' ')).toContain('after recheck');
  expect(existsSync(folder), result + ' ' + f.logs.join(' ')).toBe(!eligible);
});

test('runner review clones require clean isolated reads, upstream proof and a matching final reading', () => {
  const f = runnerFixture();
  const id = randomUUID();
  const folder = join(f.runner, 'scratch', 'review-' + id);
  const code = join(folder, 'code');
  mkdirSync(folder, { recursive: true });
  git(f.repo, 'clone', '-q', '--no-local', f.repo, code);
  git(code, 'config', 'user.name', 'Test');
  git(code, 'config', 'user.email', 'test@example.com');
  git(
    code,
    'remote',
    'set-url',
    'origin',
    'https://github.com/' + PRODUCT_REPO + '.git',
  );
  const published = git(code, 'rev-parse', 'HEAD');
  const read = () =>
    inspectFolders(f.runner, [], () => ({
      code: 0,
      stdout: 'n' + process.cwd() + '\n',
      stderr: '',
    })).scratch[0]!;
  writeFileSync(join(code, '.git', 'index.lock'), '');
  expect(read().keep).toContain('unfinished');
  rmSync(join(code, '.git', 'index.lock'));
  const ordinary = join(f.runner, 'scratch', 'builder');
  mkdirSync(ordinary);
  git(f.repo, 'clone', '-q', '--no-local', f.repo, join(ordinary, 'code'));
  writeFileSync(join(ordinary, 'code', 'draft'), 'keep');
  expect(
    inspectFolders(
      f.runner,
      [],
      () => ({
        code: 0,
        stdout: 'n' + process.cwd() + '\n',
        stderr: '',
      }),
      ordinary,
    ).scratch[0]?.keep,
  ).toContain('git checkout');
  rmSync(ordinary, { recursive: true });
  const stash = join(folder, 'node_modules');
  mkdirSync(stash);
  writeFileSync(join(stash, 'cache'), 'replaceable');
  writeFileSync(join(folder, 'unexpected.patch'), 'draft');
  expect(read().clones?.[0]?.head).toBe(published);
  expect(read().needsCompletion).toBe(true);
  const original = readFileSync(join(code, 'README.md'));
  writeFileSync(join(code, 'README.md'), 'dirty');
  expect(read().keep).toContain('unsaved');
  expect(read().disposableDownloads).toBe(true);
  expect(
    inspectFolders(
      f.runner,
      [],
      () => ({ code: 1, stderr: 'unreadable', stdout: '' }),
      folder,
    ).scratch[0]?.disposableDownloads,
  ).toBeUndefined();
  {
    const now = Date.now();
    using clock = vi
      .spyOn(Date, 'now')
      .mockReturnValueOnce(now)
      .mockReturnValue(now + 9000);
    const item = read();
    expect(item.keep).toContain('time');
    expect(item.disposableDownloads).toBeUndefined();
    expect(clock).toHaveBeenCalled();
  }
  const removeDownloads = {
    path: folder,
    newest: 0,
    downloadsOnly: true,
  } as const;
  expect(() =>
    handler(f.runner)({ version: 1, op: 'remove', item: removeDownloads }),
  ).toThrow();
  removeFolder(f.runner, removeDownloads, [], () => ({
    code: 0,
    stdout: 'n' + process.cwd() + '\n',
    stderr: '',
  }));
  expect(existsSync(stash)).toBe(false);
  const dependencies = join(code, 'node_modules');
  mkdirSync(dependencies);
  writeFileSync(join(dependencies, 'package'), 'download');
  symlinkSync(f.repo, join(dependencies, 'linked-package'));
  expect(readFileSync(join(code, '.gitignore'), 'utf8')).toContain(
    'node_modules/',
  );
  const prune = () =>
    removeFolder(f.runner, removeDownloads, [], () => ({
      code: 0,
      stdout: 'n' + process.cwd() + '\n',
      stderr: '',
    }));
  // One unreadable checkout and one loose link in Git metadata cannot
  // prevent inspection of another checkout or unrelated idle downloads.
  const broken = join(folder, 'broken');
  git(f.repo, 'clone', '-q', '--no-local', f.repo, broken);
  rmSync(join(broken, '.git', 'index'));
  mkdirSync(join(broken, 'node_modules'));
  symlinkSync(f.repo, join(broken, '.git', 'link'));
  const tools = join(folder, 'tools');
  mkdirSync(tools);
  const ignore = join(code, '.gitignore');
  const rules = readFileSync(ignore);
  writeFileSync(ignore, '');
  prune();
  expect(existsSync(tools)).toBe(false);
  expect(existsSync(join(broken, 'node_modules'))).toBe(true);
  expect(readFileSync(join(dependencies, 'package'), 'utf8')).toBe('download');
  writeFileSync(ignore, rules);
  git(code, 'add', '-f', 'node_modules/package');
  prune();
  expect(readFileSync(join(dependencies, 'package'), 'utf8')).toBe('download');
  git(code, 'reset', '-q', 'HEAD', '--', 'node_modules');
  const variant = join(code, 'Node_Modules');
  renameSync(dependencies, variant);
  git(code, '-c', 'core.ignorecase=false', 'add', '-f', 'Node_Modules/package');
  prune();
  expect(existsSync(join(variant, 'package'))).toBe(true);
  renameSync(variant, dependencies);
  prune();
  expect(existsSync(join(dependencies, 'package'))).toBe(true);
  git(code, 'commit', '-qm', 'tracked variant');
  git(code, 'rm', '--cached', '-q', 'Node_Modules/package');
  prune();
  expect(existsSync(join(dependencies, 'package'))).toBe(true);
  git(code, 'reset', '--soft', published);
  git(code, 'reflog', 'expire', '--expire=now', '--all');
  git(code, 'add', '-f', 'node_modules/package');
  git(code, 'commit', '-qm', 'tracked dependency');
  git(code, 'rm', '--cached', '-q', 'node_modules/package');
  prune();
  expect(existsSync(join(dependencies, 'package'))).toBe(true);
  git(code, 'reset', '--soft', published);
  git(code, 'reflog', 'expire', '--expire=now', '--all');
  prune();
  rmSync(broken, { recursive: true });
  expect(existsSync(dependencies)).toBe(false);
  expect(existsSync(join(f.repo, 'README.md'))).toBe(true);
  expect(readFileSync(join(code, 'README.md'), 'utf8')).toBe('dirty');

  expect(readFileSync(join(folder, 'unexpected.patch'), 'utf8')).toBe('draft');
  rmSync(join(folder, 'unexpected.patch'));
  writeFileSync(join(code, 'README.md'), original);

  const daemon = handler(f.runner);
  // Unreadable process evidence and an exhausted listing never prove idleness.
  mkdirSync(stash);
  writeFileSync(join(stash, 'guard'), 'keep');
  removeFolder(f.runner, removeDownloads, [], () => ({
    code: 1,
    stdout: '',
    stderr: 'error',
  }));
  expect(existsSync(stash)).toBe(true);
  rmSync(stash, { recursive: true });
  const aliasRoot = join(f.base, 'scratch-alias');
  symlinkSync(join(f.runner, 'scratch'), aliasRoot);
  const aliasPath = join(aliasRoot, basename(folder));
  const openFile = (file: string) => () => ({
    code: 0,
    stdout: 'n' + process.cwd() + '\nn' + file + '\n',
    stderr: '',
  });
  expect(
    inspectFolders(
      f.runner,
      [],
      openFile(join(folder, 'notes')),
      aliasPath,
      aliasRoot,
    ).scratch[0]?.keep,
  ).toContain('open');
  expect(
    inspectFolders(f.runner, [join(aliasPath, 'nested')], openFile('/'), folder)
      .scratch[0]?.keep,
  ).toContain('turn');
  expect(() =>
    daemon({
      version: 4,
      op: 'remove',
      item: {
        ...removeDownloads,
        path: join(f.runner, 'scratch', 'unrelated'),
      },
    }),
  ).toThrow();
  expect(() =>
    daemon({
      version: 4,
      op: 'remove',
      item: {
        ...removeDownloads,
        path: join(f.runner, 'scratch', basename(folder), 'tools'),
      },
    }),
  ).toThrow();
  expect(() =>
    daemon({ op: 'scratch', review: basename(folder), version: 1 }),
  ).toThrow('targeted');
  expect(() =>
    daemon({ op: 'scratch', review: '../review-' + id, version: 4 }),
  ).toThrow('targeted');
  expect(() =>
    daemon({
      op: 'remove',
      version: 4,
      item: { ...removeDownloads, repository: f.repo } as never,
    }),
  ).toThrow('download');
  const idle = () => ({
    code: 0,
    stdout: 'n' + process.cwd() + '\n',
    stderr: '',
  });
  for (const kind of [
    'checkout',
    'link',
    'outside hard link',
    'late open',
    'active',
    'open',
    'named',
    'changed',
    'nested git',
    'stale process',
    'new linked file',
  ]) {
    mkdirSync(stash, { recursive: true });
    writeFileSync(join(stash, 'package'), 'download');
    if (kind === 'checkout') mkdirSync(join(stash, '.git'));
    if (kind === 'nested git')
      mkdirSync(join(stash, 'deps', '.git'), { recursive: true });
    if (kind === 'link') symlinkSync(f.repo, join(stash, 'outside'));
    if (kind === 'outside hard link')
      linkSync(join(code, 'README.md'), join(stash, 'linked'));
    let reads = 0,
      opens = 0;
    removeFolder(
      f.runner,
      removeDownloads,
      kind === 'active' ? [folder] : [],
      (cmd) => {
        if (cmd === 'ps') {
          if (kind === 'stale process' && ++reads === 2)
            return { ...idle(), stdout: 'cmd ' + folder };
          if (kind === 'new linked file' && ++reads === 2)
            symlinkSync(f.repo, join(stash, 'late-link'));
          if (kind === 'changed' && ++reads === 2)
            writeFileSync(join(stash, 'late'), 'change');
          return {
            ...idle(),
            stdout: kind === 'named' ? 'command ' + folder : '',
          };
        }
        return {
          ...idle(),
          stdout:
            idle().stdout +
            (kind === 'open' || (kind === 'late open' && ++opens >= 2)
              ? 'n' + join(stash, 'package') + '\n'
              : ''),
        };
      },
    );
    expect(existsSync(stash), kind).toBe(true);
    rmSync(stash, { recursive: true });
  }
  expect(() =>
    daemon({
      version: 4,
      op: 'remove',
      item: {
        ...removeDownloads,
        path: join(f.runner, 'scratch', 'non-review'),
      },
    }),
  ).toThrow();
  const trap = join(f.base, 'executed');
  git(code, 'config', 'core.fsmonitor', 'touch ' + trap);
  git(code, 'config', 'filter.test.clean', 'touch ' + trap);
  writeFileSync(join(code, '.git', 'info', 'attributes'), '* filter=test\n');
  const clean = read();
  expect(clean.clones?.[0]?.head, clean.keep).toBe(published);
  expect(existsSync(trap)).toBe(false);
  git(code, 'config', '--unset', 'core.fsmonitor');
  git(code, 'config', '--unset', 'filter.test.clean');
  const metadata = join(code, '.git');
  const include = join(f.base, 'include');
  writeFileSync(
    include,
    '[remote "origin"]\nurl = https://github.com/extra/extra.git\n',
  );
  git(code, 'config', 'include.path', include);
  expect(read().clones).toEqual(clean.clones);
  git(code, 'config', '--unset', 'include.path');
  for (const name of ['index', 'objects']) {
    const path = join(metadata, name);
    renameSync(path, path + '-real');
    symlinkSync(path + '-real', path);
    expect(read().keep).toBeTruthy();
    rmSync(path);
    renameSync(path + '-real', path);
  }
  git(
    code,
    'update-index',
    '--add',
    '--cacheinfo',
    '160000,' + published + ',sub',
  );
  expect(read().keep).toContain('submodule');
  git(code, 'reset', '--hard', published);
  const large = join(metadata, 'logs', 'large');
  writeFileSync(large, '');
  truncateSync(large, 128 * 1024 * 1024 + 1);
  expect(read().keep).toBeTruthy();
  rmSync(large);
  const host = sshHost(f.host, f.sessions, (req) =>
    req.op === 'scratch'
      ? {
          worktrees: [],
          scratch: [
            { ...clean, notes: 'yes' },
            { ...clean, clones: [{}] },
            { ...clean, clones: [{ ...clean.clones![0], identity: 'bad\n' }] },
            {
              ...clean,
              clones: [{ ...clean.clones![0], identity: 'a'.repeat(8193) }],
            },
            { ...clean, clones: [{ ...clean.clones![0], extra: 'omit' }] },
          ],
        }
      : f.call(req),
  );
  const skipped: string[] = [];
  const entries = host.scratchEntries((reason) => skipped.push(reason));
  expect(skipped).toHaveLength(4);
  expect(entries.scratch.map((one) => one.clones)).toEqual([clean.clones]);
  const dispatch = handler(f.runner);
  for (const version of [1, 2])
    expect(() => dispatch({ version, op: 'remove', item: clean })).toThrow(
      'version 3',
    );
  expect(existsSync(folder)).toBe(true);
  writeFileSync(join(code, 'new'), 'new');
  expect(read().clones?.[0]?.head).toBe(published);
  rmSync(join(code, 'new'));
  const linked = join(folder, 'linked');
  mkdirSync(linked);
  writeFileSync(join(linked, '.git'), 'gitdir: ' + join(code, '.git'));
  expect(read().keep).toContain('linked');
  rmSync(linked, { recursive: true });
  writeFileSync(join(code, '.git', 'MERGE_HEAD'), published);
  expect(read().keep).toContain('unfinished');
  rmSync(join(code, '.git', 'MERGE_HEAD'));
  writeFileSync(join(code, 'README.md'), 'modified');
  expect(read().keep).toContain('unsaved');
  git(code, 'stash', 'push', '-q');
  expect(read().keep).toContain('stash');
  git(code, 'stash', 'drop', '-q');
  git(code, 'commit', '--allow-empty', '-qm', 'local');
  const current = read();
  expect(current.clones?.[0]?.head).not.toBe(published);
  expect(() =>
    removeFolder(f.runner, { ...clean, newest: current.newest }, [], () => ({
      code: 0,
      stdout: 'n' + process.cwd() + '\n',
      stderr: '',
    })),
  ).toThrow('scratch changed');
  const review = {
    id,
    repo: PRODUCT_REPO,
    number: 1,
    reviewer: 'g5',
    proofPlan: false,
    head: published,
    host: f.host,
    status: 'finished',
    requestedAt: new Date().toISOString(),
    attempts: 1,
    archivedAt: new Date().toISOString(),
    verdict: { word: 'APPROVE', id: 1 },
  };
  const record = (verified: boolean, paid = false) =>
    writeFileSync(
      join(f.install, 'review-sessions.json'),
      JSON.stringify([
        {
          ...review,
          // A legacy verdict predates host attribution. Without a host it
          // cannot authorize the first armed pass on this runner.
          host: paid ? review.host : undefined,
          verdict: verified ? review.verdict : undefined,
          ...(paid
            ? {
                cost: {
                  amount: 1,
                  model: 'test',
                  at: review.archivedAt,
                  created: review.archivedAt,
                },
              }
            : {}),
        },
      ]),
    );
  record(true);
  const quota = { remaining: 5000, limit: 5000 };
  const program = join(f.base, 'program');
  mkdirSync(join(program, HANDOVER_DIR), { recursive: true });
  let incompatible = true;
  const versions: number[] = [];
  const pass = () =>
    f.pass({
      program,
      runtime: f.runtime,
      remoteCall: () => (req) => {
        if (req.op !== 'remove') return f.call(req);
        versions.push(req.version);
        if (incompatible) throw Error('runner requires version 1');
        return dispatch(req);
      },
      run: (cmd, args, opts) => {
        if (cmd !== 'gh') return f.deps().run(cmd, args, opts);
        const reply = args.includes('rate_limit')
          ? { resources: { core: quota, graphql: quota } }
          : { data: { r0: { object: { oid: published } } } };
        return { code: 0, stdout: JSON.stringify(reply), stderr: '' };
      },
    });
  pass();
  expect(f.logs.join('\n')).toContain('unpublished or unconfirmed');
  expect(
    f.logs.some((line) => line.includes(folder) && line.startsWith('listed ')),
  ).toBe(false);
  expect(existsSync(folder)).toBe(true);
  git(code, 'reset', '--hard', published);
  expect(read().clones?.[0]?.commits).toContain(current.clones![0]!.head);
  git(code, 'reflog', 'expire', '--expire=now', '--all');
  git(
    code,
    'remote',
    'set-url',
    'origin',
    'https://github.com/extra/unknown.git',
  );
  expect(read().clones?.[0]?.repository).toBe('extra/unknown');
  pass();
  pass();
  expect(existsSync(folder)).toBe(true);
  expect(versions).toEqual([]);
  git(
    code,
    'remote',
    'set-url',
    'origin',
    'https://github.com/' + PRODUCT_REPO + '.git',
  );
  f.at(Date.now() + 2 * DAY);
  writeFileSync(join(code, 'new'), 'scratch');
  expect(read().needsCompletion).toBe(true);
  pass();
  pass();
  expect(versions).toEqual([]);
  expect(existsSync(join(code, 'new'))).toBe(true);
  rmSync(join(code, 'new'));
  expect(read().needsCompletion).toBeUndefined();
  mkdirSync(join(code, 'node_modules'));
  writeFileSync(join(code, 'node_modules', 'ignored'), 'ignored');
  expect(read().needsCompletion).toBe(true);
  rmSync(join(code, 'node_modules'), { recursive: true });
  writeFileSync(join(folder, 'draft.diff'), 'patch');
  pass();
  pass();
  expect(versions).toEqual([]);
  rmSync(join(folder, 'draft.diff'));
  writeFileSync(join(folder, 'tools'), 'draft');
  expect(read().needsCompletion).toBe(true);
  rmSync(join(folder, 'tools'));
  // A strictly clean clone with a legacy archive still gets its two readings.
  pass();
  expect(versions).toEqual([]);
  pass();
  expect(versions).toEqual([3]);
  expect(existsSync(folder)).toBe(true); // The incompatible runner refused removal.
  versions.length = 0;
  record(false);
  writeFileSync(join(folder, 'notes'), 'review notes');
  writeFileSync(join(code, 'temporary'), 'untracked');
  const notes = read();
  expect(notes.needsCompletion).toBe(true);
  expect(() =>
    removeFolder(
      f.runner,
      { ...notes, needsCompletion: undefined },
      [],
      () => ({
        code: 0,
        stdout: 'n' + process.cwd() + '\n',
        stderr: '',
      }),
    ),
  ).toThrow('scratch changed');
  expect(notes.notes).toBe(true);
  expect(() =>
    removeFolder(f.runner, { ...notes, notes: undefined }, [], () => ({
      code: 0,
      stdout: 'n' + process.cwd() + '\n',
      stderr: '',
    })),
  ).toThrow('scratch changed');
  pass();
  pass();
  expect(versions).toEqual([]);
  expect(existsSync(folder)).toBe(true);
  record(true, true);
  pass();
  expect(versions).toEqual([3]);
  expect(existsSync(folder)).toBe(true);
  incompatible = false;
  f.setBusy(folder);
  pass();
  expect(existsSync(folder)).toBe(true);
  f.setBusy('');
  // Exercise the actual daemon version fence and final read with idle process evidence.
  const run = execution.realRunner;
  using stub = vi
    .spyOn(execution, 'realRunner')
    .mockImplementation((cmd, args, opts) =>
      cmd === 'ps' || cmd === 'lsof'
        ? { code: 0, stdout: 'n' + process.cwd() + '\n', stderr: '' }
        : run(cmd, args, opts),
    );
  pass();
  expect(stub).toHaveBeenCalledWith('lsof', expect.any(Array));
  expect(versions).toEqual([3, 3]);
  expect(existsSync(folder), f.logs.join('\n')).toBe(false);
});

test('a slow scratch traversal leaves the remaining reviews on the runner', () => {
  const home = testTempDir('review-budget-');
  for (let i = 0; i < 2; i++)
    mkdirSync(join(home, 'scratch', 'review-' + randomUUID()), {
      recursive: true,
    });
  const now = Date.now();
  using clock = vi
    .spyOn(Date, 'now')
    .mockReturnValueOnce(now)
    .mockReturnValueOnce(now)
    .mockReturnValue(now + 16000);
  const folders = inspectFolders(home, [], () => ({
    code: 0,
    stdout: 'n' + process.cwd() + '\n',
    stderr: '',
  }));
  expect(clock).toHaveBeenCalled();
  expect(folders.scratch.map((one) => one.keep)).toEqual([
    'folder exceeds time limit',
    'scratch listing time exhausted',
  ]);
});
