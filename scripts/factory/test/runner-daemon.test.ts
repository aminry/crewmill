import { prepareSession } from '../session-scratch.ts';
import { chmodSync, rmSync, appendFileSync } from 'node:fs';
import { serve, privateHome } from '../runner-daemon.ts';
import {
  lstatSync,
  readFileSync,
  renameSync,
  symlinkSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { it, expect, vi } from 'vitest';
import { mkdirSync, existsSync, realpathSync } from 'node:fs';
import { testTempDir } from '../../testing/temp-dir.ts';
import { basename, dirname, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';
import {
  inspectFolders,
  removeFolder,
  workspaceGit,
} from '../runner-folders.ts';
import { handler, diskUsage, relayClients } from '../runner-daemon.ts';
import { STANDALONE_ADAPTERS } from '../runtime/standalone/adapters.ts';
import { REMOTE_TURN_LIMITS } from '../runtime/standalone/remote-limits.ts';
import {
  contentHash,
  hostSharedPath,
  RELEASE_ROOT,
  SHARED_FILE_LIMIT,
} from '../runtime/standalone/shared-files.ts';

it('an unpublished replacement cannot accept a turn while rollback is possible', () => {
  const home = realpathSync(testTempDir('pending-'));
  const handle = handler(home, 100);
  vi.stubEnv('RUNNER_BUILD', 'candidate');
  try {
    expect(handle({ version: 1, op: 'hello' })).toMatchObject({
      published: false,
    });
    expect(
      handle({ version: 1, op: 'start', launch: {} as never }),
    ).toMatchObject({ retryLater: true });
    symlinkSync(RELEASE_ROOT, join(home, 'release'));
    expect(handle({ version: 1, op: 'hello' })).toMatchObject({
      published: true,
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

it('reserves an idle scheduler handoff against a racing launch', () => {
  const home = realpathSync(testTempDir('handoff-'));
  const handle = handler(home, 100);
  expect(handle({ version: 1, op: 'upgrade-ready' })).toBe(true);
  expect(handle({ version: 1, op: 'idle-for-upgrade' })).toBe(true);
  expect(
    handle({ version: 1, op: 'start', launch: {} as never }),
  ).toMatchObject({ retryLater: true });
});

it('adopts a live turn and refuses stale starts', async () => {
  const home = realpathSync(testTempDir('run-'));
  const folder = join(home, 'sessions', 'abc', 'turns', '2');
  const stdin = join(folder, 'input');
  const busy = join(home, 'scratch', 'busy');
  const other = join(home, 'scratch', 'idle');
  const cwd = join(busy, 'nested');
  for (const dir of [cwd, other]) mkdirSync(dir, { recursive: true });
  const launch = {
    session: 'abc',
    n: 2,
    folder,
    stdin,
    files: [{ path: stdin, text: '' }],
    command: process.execPath,
    args: ['-e', 'setInterval(()=>{},1000)', stdin],
    cwd,
    variables: {},
    turnVariables: {},
    provider: Object.keys(STANDALONE_ADAPTERS)[0]!,
  };
  const scratchPath = join(home, 'scratch', 'session-current');
  Object.assign(launch.variables, {
    FACTORY_SCRATCH: scratchPath,
    TMPDIR: scratchPath,
  });
  const request = { version: 1, op: 'start', launch } as const;
  const boot = () =>
    spawn(
      process.execPath,
      ['scripts/factory/crewmill-runner.ts', 'serve', 'test'],
      {
        env: {
          ...process.env,
          CREWMILL_RUNNER_HOME: home,
          RUNNER_STOP_PCT: '100',
        },
        stdio: 'inherit',
      },
    );
  let daemon = boot();
  async function start() {
    for (let i = 0; i < 100; i++) {
      const socket = createConnection(join(home, 'runner.sock'));
      try {
        await once(socket, 'connect');
      } catch {
        await new Promise((done) => setTimeout(done, 30));
        continue;
      }
      socket.write(JSON.stringify(request) + '\n');
      let reply = '';
      for await (const data of socket) reply += data;
      const response = JSON.parse(reply);
      if (response.error) throw Error(response.error);
      return response.result;
    }
    throw Error('daemon unavailable');
  }
  const raw = handler(home, 100);
  function refuse(path: string) {
    const variables = { FACTORY_SCRATCH: path, TMPDIR: path };
    return () => raw({ ...request, launch: { ...launch, variables } });
  }
  expect(refuse(join(home, 'outside'))).toThrow('invalid session scratch');
  mkdirSync(scratchPath, { mode: 0o700 });
  chmodSync(scratchPath, 0o755);
  expect(() => prepareSession(scratchPath, basename(scratchPath))).toThrow(
    'unsafe scratch permissions',
  );
  chmodSync(scratchPath, 0o700);
  writeFileSync(join(scratchPath, '.factory-session'), 'wrong');
  expect(() => prepareSession(scratchPath, basename(scratchPath))).toThrow(
    'unowned scratch',
  );
  const variables: Record<string, string> = {
    FACTORY_SCRATCH: scratchPath,
    TMPDIR: scratchPath,
  };
  const failedSeat = { ...launch, variables, cwd: scratchPath, stdin: home };
  // Stop after resolving the environment, before spawning a child.
  expect(() => raw({ ...request, launch: failedSeat })).toThrow(
    'invalid stdin',
  );
  expect(variables.FACTORY_SCRATCH).toBe(join(home, 'scratch'));
  expect(variables.TMPDIR).toBeUndefined();
  expect(failedSeat.cwd).toBe(join(home, 'scratch'));
  expect(readFileSync(join(scratchPath, '.factory-session'), 'utf8')).toBe(
    'wrong',
  );
  // A crash after mkdir leaves a private empty directory. The next
  // turn claims that directory without replacing it.
  rmSync(join(scratchPath, '.factory-session'));
  expect(Buffer.byteLength(join(home, 'runner.sock'))).toBeLessThan(104);
  const first = await start();
  try {
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(statSync(join(home, 'runner.sock')).mode & 0o777).toBe(0o600);
    expect(first.pid).toBeGreaterThan(0);
    expect(statSync(scratchPath).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(scratchPath, '.factory-session'), 'utf8')).toBe(
      'session-current',
    );
    expect(handler(home, 100)({ version: 1, op: 'idle-for-upgrade' })).toBe(
      false,
    );
    await new Promise((done) => setTimeout(done, 200));
    daemon.kill('SIGKILL');
    await once(daemon, 'exit');
    writeFileSync(join(folder, 'pid'), '0');
    writeFileSync(join(home, 'sessions', 'abc', 'pending'), '2');
    rmSync(join(home, 'sessions', 'abc', 'last'));
    daemon = boot();
    expect(await start()).toEqual({ pid: first.pid, running: true });
    const again = handler(home, 100);
    const { scratch } = again({ version: 1, op: 'scratch' }) as ReturnType<
      typeof inspectFolders
    >;
    // The worker saw a quiet path before the turn started. Give the real
    // handler that old snapshot. The final locked read must override it.
    const observed = inspectFolders(
      home,
      [],
      undefined,
      scratchPath,
      basename(scratchPath),
    ).scratch[0]!;
    expect(observed.keep).toBeUndefined();
    expect(() =>
      again({
        version: 3,
        op: 'remove',
        item: {
          path: scratchPath,
          newest: observed.newest,
          signature: observed.signature,
          session: basename(scratchPath),
        },
        active: [],
      }),
    ).toThrow('scratch in use');
    expect(existsSync(scratchPath)).toBe(true);
    expect(scratch.find((entry) => entry.path === scratchPath)?.keep).toBe(
      'a turn is running',
    );
    expect(scratch.find((entry) => entry.path === busy)?.keep).toBe(
      'a turn is running',
    );
    expect(scratch.some((entry) => entry.path === other)).toBe(true);
    expect(scratch.find((entry) => entry.path === other)?.keep).not.toBe(
      'a turn is running',
    );
    appendFileSync(join(folder, 'output.jsonl'), 'abc');
    const turn = { session: 'abc', n: 2 };
    expect(again({ version: 1, op: 'leaders', session: 'abc' })).toContain(
      first.pid,
    );
    expect(
      again({ version: 1, op: 'poll', turn, output: 0, stderr: 0 }),
    ).toMatchObject({ running: true });
    expect(() =>
      again({ version: 1, op: 'poll', turn, output: -1, stderr: 0 }),
    ).toThrow();
    expect(() => again({ ...request, launch: { ...launch, n: 3 } })).toThrow(
      'busy',
    );
    expect(
      again({ version: 1, op: 'poll', turn, output: 1, stderr: 0 }),
    ).toMatchObject({ output: 'YmM=' });
    expect(() =>
      again({ version: 1, op: 'signal', turn, signal: 'SIGSTOP' as 'SIGTERM' }),
    ).toThrow('invalid signal');
    expect(again(request)).toEqual({ pid: first.pid, running: true });
    expect(() => again({ ...request, launch: { ...launch, n: 1 } })).toThrow(
      'stale',
    );
    expect(
      again({ version: 1, op: 'signal', turn, signal: 'SIGTERM' }),
    ).toMatchObject({ running: true });
    await new Promise((done) => setTimeout(done, 200));
    expect(
      again({ version: 1, op: 'poll', turn, output: 3, stderr: 0 }),
    ).toMatchObject({ running: false });
  } finally {
    daemon.kill();
    if (first.pid) killFixture(first.pid);
  }
});

it('keeps active scratch and refuses writes beyond the home', () => {
  const home = realpathSync(testTempDir('disk-'));
  const keep = join(home, 'scratch', 'busy');
  writeFileSync(join(home, 'anchor'), 'x'.repeat(8192));
  const old = join(home, 'cache', 'old');
  for (const dir of [keep, old]) mkdirSync(dir, { recursive: true });
  expect(diskUsage(home, 0, [join(keep, 'repo')]).budgetGb).toBe(0);
  expect(existsSync(keep)).toBe(true);
  expect(existsSync(old)).toBe(false);
  const run = handler(home);
  expect(() => run({ version: 2, op: 'hello' })).toThrow();
});

it.each(['link', 'shared', 'foreign'])(
  'refuses a %s review folder before starting a CLI',
  (kind) => {
    const home = realpathSync(testTempDir('review-'));
    const call = handler(home, 100);
    const folder = join(home, 'sessions', 'bad', 'turns', '1');
    const stdin = join(folder, 'input');
    const cwd = join(
      home,
      'scratch',
      'review-10000000-0000-4000-8000-000000000000',
    );
    mkdirSync(dirname(cwd), { recursive: true });
    if (kind === 'link') symlinkSync(home, cwd);
    else {
      mkdirSync(cwd, { mode: 0o700 });
      if (kind === 'shared') chmodSync(cwd, 0o750);
      if (kind === 'foreign') {
        const uid = process.getuid!();
        vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
      }
    }
    try {
      expect(() =>
        call({
          version: 1,
          op: 'start',
          launch: {
            session: 'bad',
            n: 1,
            folder,
            stdin,
            files: [{ path: stdin, text: '' }],
            command: process.execPath,
            args: [stdin],
            cwd,
            variables: {},
            turnVariables: {},
            provider: Object.keys(STANDALONE_ADAPTERS)[0]!,
          },
        }),
      ).toThrow(kind === 'link' ? 'linked path' : 'unsafe review folder');
      expect(existsSync(join(folder, 'launch'))).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  },
);

it('a refused first start does not hold unrelated scratch or block worktree removal', () => {
  const home = realpathSync(testTempDir('bad-start-'));
  const run = handler(home, 100);
  const folder = join(home, 'sessions', 'failed', 'turns', '1');
  const stdin = join(folder, 'input');
  const cwd = join(home, 'scratch', 'failed');
  mkdirSync(cwd, { recursive: true });
  const result = run({
    version: 1,
    op: 'start',
    launch: {
      session: 'failed',
      n: 1,
      folder,
      stdin,
      files: [{ path: stdin, text: '' }],
      command: join(home, 'absent-cli'),
      args: [stdin],
      cwd,
      variables: {},
      turnVariables: {},
      provider: Object.keys(STANDALONE_ADAPTERS)[0]!,
    },
  });
  expect(result).toHaveProperty('error');
  expect(existsSync(join(folder, 'launch'))).toBe(true);
  expect(existsSync(join(folder, 'pid'))).toBe(false);
  expect(run({ version: 1, op: 'upgrade-ready' })).toBe(true);
  expect(run({ version: 1, op: 'scratch' })).toMatchObject({
    scratch: [expect.not.objectContaining({ keep: 'a turn is running' })],
  });
  const item = {
    expected: 'missing' as const,
    path: join(home, 'worktrees', 'unused'),
    repository: join(home, 'checkouts', 'repo'),
  };
  mkdirSync(item.repository, { recursive: true });
  const git = (...args: string[]) => workspaceGit(home, item.repository, args);
  expect(git('init', '-q').code).toBe(0);
  expect(run({ version: 2, op: 'remove', item })).toEqual({ removed: true });
  const unknown = join(home, 'checkouts', 'uninitialized');
  mkdirSync(unknown);
  expect(() =>
    run({ version: 2, op: 'remove', item: { ...item, repository: unknown } }),
  ).toThrow('unknown repository');
});

it('refuses an active, foreign, open or newly dirty linked worktree', () => {
  const home = realpathSync(testTempDir('linked-'));
  const repository = join(home, 'checkouts', 'project');
  const path = join(home, 'worktrees', 'unclaimed');
  const other = join(home, 'checkouts', 'other');
  for (const folder of [repository, other, dirname(path)])
    mkdirSync(folder, { recursive: true });
  const git = (...args: string[]) =>
    expect(workspaceGit(home, repository, args).code).toBe(0);
  git('init', '-q');
  git(
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.com',
    'commit',
    '-qm',
    'first',
    '--allow-empty',
  );
  git('worktree', 'add', '-q', '--detach', path, 'HEAD');
  const head = workspaceGit(home, path, ['rev-parse', 'HEAD']).stdout.trim();
  const item = { path, repository, expected: { head, branch: null } };
  const open = (file: string) => () => ({
    code: 0,
    stdout: 'n' + process.cwd() + '\nn' + file + '\n',
    stderr: '',
  });
  expect(() =>
    removeFolder(home, item, [join(path, 'child')], open(home)),
  ).toThrow('worktree in use');
  expect(() =>
    removeFolder(home, { ...item, repository: other }, [], open(home)),
  ).toThrow('foreign worktree');
  expect(() =>
    removeFolder(home, item, [], open(join(path, 'tracked'))),
  ).toThrow('worktree open');
  const run = handler(home);
  expect(() => run({ version: 1, op: 'remove', item })).toThrow(
    'worktree removal requires version 2',
  );
  expect(existsSync(path)).toBe(true);
  expect(() =>
    removeFolder(home, { ...item, expected: 'missing' }, [], open(home)),
  ).toThrow('worktree changed');
  expect(workspaceGit(home, path, ['switch', '-c', 'new-branch']).code).toBe(0);
  expect(() => removeFolder(home, item, [], open(home))).toThrow(
    'worktree changed',
  );
  expect(workspaceGit(home, path, ['switch', '--detach']).code).toBe(0);
  git(
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.com',
    'commit',
    '-qm',
    'second',
    '--allow-empty',
  );
  expect(
    workspaceGit(home, path, [
      'checkout',
      '--detach',
      workspaceGit(home, repository, ['rev-parse', 'HEAD']).stdout.trim(),
    ]).code,
  ).toBe(0);
  expect(() => removeFolder(home, item, [], open(home))).toThrow(
    'worktree changed',
  );
  expect(workspaceGit(home, path, ['checkout', '--detach', head]).code).toBe(0);
  const marker = join(home, 'monitor-ran');
  const hook = join(home, 'monitor');
  writeFileSync(hook, '#!/bin/sh\ntouch "' + marker + '"\n', { mode: 0o755 });
  git('config', 'core.fsmonitor', hook);
  writeFileSync(join(path, 'late'), 'new');
  expect(removeFolder(home, item, [], open(home))).toEqual({
    removed: false,
    dirty: true,
  });
  expect(existsSync(join(path, 'late'))).toBe(true);
  expect(existsSync(marker)).toBe(false);
  rmSync(join(path, 'late'));
  expect(removeFolder(home, item, [], open(home))).toEqual({ removed: true });
  expect(existsSync(marker)).toBe(false);
});

it('a retry finishes an interrupted clone but refuses a different remote', () => {
  const home = realpathSync(testTempDir('resume-'));
  const checkout = join(home, 'checkouts', 'factory');
  mkdirSync(checkout, { recursive: true });
  const run = (...args: string[]) => workspaceGit(home, checkout, args);
  expect(run('init', '-q').code).toBe(0);
  const resume = () =>
    workspaceGit(home, checkout, ['remote', 'get-url', 'origin'], 'grant');
  expect(resume().stdout.trim()).toBe('crewmill::factory');
  expect(run('remote', 'set-url', 'origin', 'crewmill::other').code).toBe(0);
  expect(resume).toThrow('unexpected checkout origin');
});

it('retains quiet runner sessions with and without a nested checkout', () => {
  const home = realpathSync(testTempDir('session-runner-'));
  const scratch = join(home, 'scratch');
  const session = join(scratch, 'session-live');
  mkdirSync(join(session, 'source', '.git'), { recursive: true });
  writeFileSync(join(session, '.factory-session'), 'session-live');
  const quiet = () => ({
    code: 0,
    stdout: 'n' + process.cwd() + '\n',
    stderr: '',
  });
  const proof = () => inspectFolders(home, [], quiet, session).scratch[0]!;
  expect(proof().keep).toBe('holds a git checkout');
  expect(() =>
    removeFolder(home, { path: session, newest: 0 }, [], quiet),
  ).toThrow('scratch changed or in use');
  rmSync(join(session, 'source'), { recursive: true });
  expect(proof().keep).toBe('reserved for a session');
  expect(() =>
    removeFolder(home, { path: session, newest: 0 }, [], quiet),
  ).toThrow('scratch changed or in use');
  expect(existsSync(session)).toBe(true);
});
it('reports nested checkouts and the newest change deep in scratch without following links', () => {
  const home = realpathSync(testTempDir('inspect-'));
  const scratch = join(home, 'scratch');
  const checkout = join(scratch, 'checkout', 'a', 'b', '.git');
  const deep = join(scratch, 'old', 'a', 'b', 'c');
  for (const dir of [checkout, deep]) mkdirSync(dir, { recursive: true });
  const file = join(deep, 'changed');
  writeFileSync(file, 'active');
  const future = new Date(Date.now() + 60000);
  utimesSync(file, future, future);
  const { scratch: readings } = inspectFolders(home, [], (cmd) => ({
    code: 0,
    stdout: cmd === 'lsof' ? 'n' + process.cwd() + '\n' : '',
    stderr: '',
  }));
  const votes = inspectFolders(home, [], (cmd) => ({
    code: 0,
    stdout: cmd === 'lsof' ? 'n' + process.cwd() + '\nn' + file + '\n' : '',
    stderr: '',
  }));
  expect(
    votes.scratch.find((item) => item.path === join(scratch, 'old'))?.keep,
  ).toBe('a process has it open');
  expect(readings).toEqual([
    expect.objectContaining({
      path: join(scratch, 'checkout'),
      keep: 'holds a git checkout',
    }),
    expect.objectContaining({
      path: join(scratch, 'old'),
      newest: statSync(file).mtimeMs,
    }),
  ]);
});

it('holds a managed runner folder through ownership, checkout and final launch checks', () => {
  const home = realpathSync(testTempDir('owned-'));
  const session = 'session-test';
  const path = join(home, 'scratch', session);
  const marker = join(path, '.factory-session');
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const evidence = () => ({
    code: 0,
    stdout: 'n' + process.cwd() + '\n',
    stderr: '',
  });
  const entry = (name?: string) =>
    inspectFolders(home, [], evidence, path, name).scratch[0]!;
  expect(entry('session-other').keep).toBe('another session');
  expect(entry(session).keep).toBe('missing session marker');
  symlinkSync(join(home, 'missing'), marker);
  expect(entry().keep).toBe('reserved for a session');
  expect(entry(session).keep).toBe('reserved for a session');
  rmSync(marker);
  writeFileSync(marker, session);
  expect(entry().keep).toBe('reserved for a session');
  const old = entry(session);
  const data = join(path, 'work');
  writeFileSync(data, 'new');
  expect(() => removeFolder(home, { ...old, session }, [], evidence)).toThrow(
    'scratch changed',
  );
  expect(readFileSync(data, 'utf8')).toBe('new');
  const item = { ...entry(session), session };
  expect(item.keep).toBeUndefined();
  expect(() =>
    removeFolder(home, { ...item, session: '../unsafe' }, [], evidence),
  ).toThrow('invalid scratch name');
  expect(() =>
    removeFolder(home, item, [], evidence, () => {
      throw Error('scratch in use');
    }),
  ).toThrow('scratch in use');
  expect(existsSync(path)).toBe(true);
  mkdirSync(join(path, '.git'));
  expect(entry(session).keep).toContain('configuration');
  rmSync(join(path, '.git'), { recursive: true });
  expect(() =>
    removeFolder(
      home,
      { ...entry(session), session },
      [],
      evidence,
      (_folder, commit) => {
        renameSync(path, path + '.old');
        mkdirSync(path, { mode: 0o700 });
        commit();
      },
    ),
  ).toThrow('replaced');
  expect(existsSync(path)).toBe(true);
});

it('rechecks a scratch reading before removing just the chosen folder', () => {
  const home = realpathSync(testTempDir('reread-'));
  const path = join(home, 'scratch', 'stale');
  mkdirSync(path, { recursive: true });
  const evidence = () => ({
    code: 0,
    stdout: 'n' + process.cwd() + '\n',
    stderr: '',
  });
  const read = () =>
    inspectFolders(home, [], evidence).scratch.find(
      (one) => one.path === path,
    )!;
  const first = read();
  expect(first.keep).toBeUndefined();
  const unrelated = join(home, 'scratch', 'active');
  mkdirSync(unrelated);
  const readings = inspectFolders(
    home,
    [join(unrelated, 'nested')],
    evidence,
  ).scratch;
  expect(readings.find((one) => one.path === unrelated)?.keep).toBe(
    'a turn is running',
  );
  expect(readings.find((one) => one.path === path)?.keep).toBeUndefined();
  expect(() => removeFolder(home, first, [home], evidence)).toThrow(
    'scratch changed',
  );
  const file = join(path, 'changed');
  writeFileSync(file, 'new');
  const after = new Date(Date.now() + 5000);
  utimesSync(file, after, after);
  expect(() => removeFolder(home, first, [], evidence)).toThrow(
    'scratch changed',
  );
  expect(existsSync(file)).toBe(true);
  removeFolder(home, read(), [], evidence);
  expect(existsSync(path)).toBe(false);
});

it('refuses removal outside scratch and worktrees, each root and linked paths', () => {
  const home = realpathSync(testTempDir('roots-'));
  const run = handler(home);
  const scratch = join(home, 'scratch');
  const trees = join(home, 'worktrees');
  const outside = join(home, 'checkouts', 'repo');
  const dir = join(outside, 'nested');
  for (const path of [dir, scratch, trees])
    mkdirSync(path, { recursive: true });
  const link = join(scratch, 'linked');
  symlinkSync(outside, link);
  for (const path of [
    outside,
    scratch,
    trees,
    link,
    join(link, 'nested'),
    scratch + '/../checkouts/repo',
  ]) {
    expect(() =>
      run({ version: 1, op: 'remove', item: { path, newest: 0 } }),
    ).toThrow('unsafe removal path');
    expect(existsSync(dir)).toBe(true);
  }
});

it('checks disk settings, linked parents and state writes', () => {
  const home = realpathSync(testTempDir('guard-'));
  expect(() => handler(home, NaN)).toThrow();
  expect(() => handler(home, 95, NaN)).toThrow();
  const run = handler(home);
  expect(run({ version: 1, op: 'hello' })).toMatchObject({
    home,
    release: RELEASE_ROOT,
    version: 1,
  });
  expect(() =>
    run({ version: 1, op: 'git', cwd: '/', args: ['status'] }),
  ).toThrow();
});

it('a start writes the shared copies it carries, and a poll answers each changed both file or what stands in its place', () => {
  const home = realpathSync(testTempDir('shared-'));
  const run = handler(home, 100);
  const folder = join(home, 'sessions', 'abc', 'turns', '1');
  const stdin = join(folder, 'input');
  const handover = hostSharedPath(home, '/program/handover/slot.md');
  const stale = hostSharedPath(home, '/program/task-handovers/old.md');
  mkdirSync(dirname(stale), { recursive: true });
  writeFileSync(stale, 'an earlier session left this');
  const base64 = (text: string) => Buffer.from(text).toString('base64');
  const launch = {
    session: 'abc',
    n: 1,
    folder,
    stdin,
    files: [{ path: stdin, text: '' }],
    command: process.execPath,
    args: ['-e', 'process.exit()', stdin],
    cwd: home,
    variables: {},
    turnVariables: {},
    provider: Object.keys(STANDALONE_ADAPTERS)[0]!,
  };
  const start = (shared: unknown, n = 1) =>
    run({
      version: 1,
      op: 'start',
      launch: {
        ...launch,
        n,
        folder: join(home, 'sessions', 'abc', 'turns', String(n)),
        stdin: join(home, 'sessions', 'abc', 'turns', String(n), 'input'),
        files: [
          {
            path: join(home, 'sessions', 'abc', 'turns', String(n), 'input'),
            text: '',
          },
        ],
        shared: shared as never,
      },
    });

  // Nothing is written, and no turn starts, for a copy outside shared/,
  // through a link, given twice or not in base64.
  mkdirSync(join(home, 'shared'), { recursive: true });
  symlinkSync(join(home, 'elsewhere'), join(home, 'shared', 'link'));
  for (const shared of [
    [{ path: join(home, 'sessions', 'abc', 'last'), data: base64('x') }],
    [{ path: join(home, 'shared-other', 'file'), data: base64('x') }],
    [{ path: join(home, 'shared', 'link', 'file'), data: base64('x') }],
    [
      { path: handover, data: base64('x') },
      { path: handover, data: base64('y') },
    ],
    [{ path: handover, data: 'not base64!' }],
    [{ path: handover, data: 'A'.repeat(4 * (SHARED_FILE_LIMIT / 3 + 2)) }],
    'not a list',
  ]) {
    expect(() => start(shared)).toThrow();
    expect(existsSync(handover)).toBe(false);
    expect(existsSync(join(home, 'sessions', 'abc', 'last'))).toBe(false);
  }

  expect(
    start([
      { path: handover, data: base64('first') },
      { path: stale, data: null },
    ]),
  ).toHaveProperty('pid');
  expect(readFileSync(handover, 'utf8')).toBe('first');
  expect(existsSync(stale)).toBe(false);

  const turn = { session: 'abc', n: 1 };
  const poll = (hash: string | null) =>
    run({
      version: 1,
      op: 'poll',
      turn,
      output: 0,
      stderr: 0,
      shared: [{ path: handover, hash }],
    }) as { shared: unknown[] };
  // The copy the installation last agreed on stays here.
  expect(poll(contentHash(Buffer.from('first'))).shared).toEqual([]);
  writeFileSync(handover, 'second');
  expect(poll(contentHash(Buffer.from('first'))).shared).toEqual([
    { path: handover, kind: 'file', data: base64('second') },
  ]);
  // A batch carries the same, and a poll without shared files answers none.
  expect(
    run({
      version: 1,
      op: 'batch',
      turns: [
        {
          turn,
          output: 0,
          stderr: 0,
          shared: [{ path: handover, hash: null }],
        },
        { turn, output: 0, stderr: 0 },
      ],
    }),
  ).toMatchObject([
    { data: { shared: [{ path: handover, kind: 'file' }] } },
    { data: expect.not.objectContaining({ shared: expect.anything() }) },
  ]);
  writeFileSync(handover, 'x'.repeat(SHARED_FILE_LIMIT + 1));
  expect(poll(null).shared).toEqual([
    { path: handover, kind: 'large', size: SHARED_FILE_LIMIT + 1 },
  ]);
  rmSync(handover);
  expect(poll(null).shared).toEqual([]);
  symlinkSync(stale, handover);
  expect(poll(null).shared).toEqual([{ path: handover, kind: 'link' }]);
  rmSync(handover);
  mkdirSync(handover);
  expect(poll(null).shared).toEqual([{ path: handover, kind: 'other' }]);
  // The next start's copy replaces a link the session left, not its target.
  for (let i = 0; (poll(null) as { running?: boolean }).running; i++) {
    if (i > 200) throw Error('turn 1 still runs');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  rmSync(handover, { recursive: true });
  symlinkSync(stale, handover);
  writeFileSync(stale, 'target');
  expect(start([{ path: handover, data: base64('third') }], 2)).toHaveProperty(
    'pid',
  );
  expect(lstatSync(handover).isFile()).toBe(true);
  expect(readFileSync(handover, 'utf8')).toBe('third');
  expect(readFileSync(stale, 'utf8')).toBe('target');
  // A cursor for a path outside shared/ is refused.
  expect(() =>
    run({
      version: 1,
      op: 'poll',
      turn,
      output: 0,
      stderr: 0,
      shared: [{ path: join(home, 'sessions', 'abc', 'last'), hash: null }],
    }),
  ).toThrow('outside shared');
});

function killFixture(pid: number) {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

it('locks the private home and refuses a linked home', async () => {
  const home = realpathSync(testTempDir('private-'));
  chmodSync(home, 0o755);
  expect(privateHome(home)).toBe(home);
  expect(statSync(home).mode & 0o777).toBe(0o700);
  symlinkSync(home, join(home, 'alias'));
  expect(() => privateHome(join(home, 'alias'))).toThrow();
  const server = serve(home);
  try {
    await once(server, 'listening');
    expect(() => serve(home)).toThrow();
  } finally {
    server.close();
  }
});

it('guards launch inputs and consumes an interrupted key after exit', () => {
  const home = realpathSync(testTempDir('guards-'));
  const run = handler(home, 100);
  const session = 'abc';
  const dir = join(home, 'sessions', session);
  const folder = join(dir, 'turns', '2');
  const stdin = join(folder, 'input');
  const launch = {
    session,
    n: 2,
    folder,
    stdin,
    files: [{ path: stdin, text: '' }],
    command: process.execPath,
    args: ['-e', 'process.exit()', stdin],
    cwd: home,
    variables: {},
    turnVariables: {},
    provider: Object.keys(STANDALONE_ADAPTERS)[0]!,
  };
  const request = { version: 1, op: 'start', launch } as const;
  for (const change of [
    { cwd: '/' },
    { folder: home },
    { stdin: join(home, 'other') },
    { session: '../bad' },
    { n: -1 },
    ...['pid', 'launch', 'output.jsonl', 'stderr.log', '../outside'].map(
      (name) => ({ files: [{ path: join(folder, name), text: '' }] }),
    ),
  ]) {
    expect(() =>
      run({ ...request, launch: { ...launch, ...change } }),
    ).toThrow();
  }
  expect(handler(home, Number.MIN_VALUE)(request)).toMatchObject({
    retryLater: true,
  });
  expect(() =>
    run({ ...request, launch: { ...launch, provider: 'missing' } }),
  ).toThrow();
  expect(existsSync(join(dir, 'last'))).toBe(false);
  expect(existsSync(join(folder, 'pid'))).toBe(false);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'pid'), '0');
  writeFileSync(join(dir, 'pending'), '2');
  expect(run(request)).toMatchObject({ running: false });
  expect(() => run({ ...request, launch: { ...launch, n: 1 } })).toThrow(
    'stale',
  );
  symlinkSync(join(home, 'gone'), join(folder, 'output.jsonl'));
  expect(() =>
    run({
      version: 1,
      op: 'poll',
      turn: { session, n: 2 },
      output: 0,
      stderr: 0,
    }),
  ).toThrow();
  writeFileSync(join(dir, 'last'), 'broken');
  expect(run({ version: 1, op: 'work', session })).toHaveProperty('work');
});

it('a batch isolates missing keys and accepts only poll fields from a cursor', () => {
  const home = realpathSync(testTempDir('batch-'));
  const handle = handler(home, 100);
  const turn = { session: 'session', n: 1 };
  const cursor = { turn, output: 0, stderr: 0 };
  const dir = join(home, 'sessions', 'session', 'turns', '1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'pid'), '-1');
  const disguised = { ...cursor, op: 'hello', version: 2 };
  expect(
    handle({
      version: 1,
      op: 'batch',
      turns: [null as never, { ...cursor, turn: { ...turn, n: 2 } }, disguised],
    }),
  ).toEqual([
    { data: { unavailable: true } },
    { turn: { ...turn, n: 2 }, output: 0, stderr: 0, data: { missing: true } },
    {
      ...cursor,
      data: {
        pid: 0,
        running: false,
        output: '',
        stderr: '',
        outputSize: 0,
        stderrSize: 0,
      },
    },
  ]);
  expect(() =>
    handle({ version: 1, op: 'batch', turns: null as never }),
  ).toThrow('invalid batch');
});

it('a poll serves at most the bytes asked for and the stream sizes, and refuses a limit past the most', () => {
  const home = realpathSync(testTempDir('chunk-'));
  const handle = handler(home, 100);
  const turn = { session: 'session', n: 1 };
  const dir = join(home, 'sessions', 'session', 'turns', '1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'pid'), '-1');
  writeFileSync(join(dir, 'output.jsonl'), 'x'.repeat(100));
  writeFileSync(join(dir, 'stderr.log'), 'e'.repeat(5));
  const poll = (output: number, limit?: number) =>
    handle({
      version: 1,
      op: 'poll',
      turn,
      output,
      stderr: 0,
      ...(limit === undefined ? {} : { limit }),
    }) as Record<string, unknown>;
  expect(poll(10, 30)).toEqual({
    pid: 0,
    running: false,
    output: Buffer.from('x'.repeat(30)).toString('base64'),
    stderr: Buffer.from('eeeee').toString('base64'),
    outputSize: 100,
    stderrSize: 5,
  });
  // Without a limit, the least a poll asks for; past the end, nothing.
  expect(poll(0).output).toBe(Buffer.from('x'.repeat(100)).toString('base64'));
  expect(poll(100, 30)).toMatchObject({ output: '', outputSize: 100 });
  for (const limit of [0, 1.5, REMOTE_TURN_LIMITS.chunkMaxBytes + 1])
    expect(() => poll(0, limit)).toThrow('invalid limit');
  expect(
    handle({
      version: 1,
      op: 'batch',
      turns: [{ turn, output: 0, stderr: 0, limit: 2 }],
    }),
  ).toEqual([
    {
      turn,
      output: 0,
      stderr: 0,
      data: expect.objectContaining({ output: 'eHg=', outputSize: 100 }),
    },
  ]);
});

it('a stop delivered before a delayed launch fences the key', () => {
  const home = realpathSync(testTempDir('stop-'));
  const handle = handler(home, 100, 1e-9);
  const scratch = join(home, 'scratch', 'idle');
  mkdirSync(scratch, { recursive: true });
  writeFileSync(join(scratch, 'message'), 'keep');
  const cache = join(home, 'cache', 'old');
  mkdirSync(cache, { recursive: true });
  const turn = { session: 'session', n: 1 };
  expect(handle({ version: 1, op: 'signal', turn, signal: 'SIGKILL' })).toEqual(
    { pid: 0, running: false },
  );
  expect(() =>
    handle({ version: 1, op: 'start', launch: { ...turn } as never }),
  ).toThrow('cancelled turn');
  handle({ version: 1, op: 'work', session: turn.session });
  expect(existsSync(cache)).toBe(false);
  expect(existsSync(join(scratch, 'message'))).toBe(true);
});

it('queues a checked removal behind a worktree add at the same path', async () => {
  const home = realpathSync(testTempDir('queue-'));
  const repository = join(home, 'checkouts', 'repo');
  const path = join(home, 'worktrees', 'same');
  const bin = join(home, 'bin');
  for (const dir of [repository, dirname(path), bin])
    mkdirSync(dir, { recursive: true });
  expect(workspaceGit(home, repository, ['init', '-q']).code).toBe(0);
  expect(
    workspaceGit(home, repository, [
      '-c',
      'user.name=test',
      '-c',
      'user.email=t@example.com',
      'commit',
      '-qm',
      'base',
      '--allow-empty',
    ]).code,
  ).toBe(0);
  const release = join(home, 'release-add');
  const marker = join(home, 'adding');
  // Pause before git creates the path. An overlapping remove would report success.
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh
if [ "$4" = add ]; then
  touch "$2/../../adding"
  for i in $(seq 1 300); do
    if [ -f "$2/../../release-add" ]; then break; fi
    sleep .02
  done
fi
PATH=\${PATH#*:} exec git "$@"
`,
    { mode: 0o755 },
  );
  const server = serve(home);
  await once(server, 'listening');
  async function request(fields: object) {
    const socket = createConnection(join(home, 'runner.sock'));
    socket.end(JSON.stringify({ version: 1, ...fields }) + '\n');
    let reply = '';
    for await (const data of socket) reply += data;
    return JSON.parse(reply);
  }
  try {
    const add = request({
      op: 'git',
      cwd: repository,
      args: ['worktree', 'add', '--detach', path, 'HEAD'],
    });
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), {
      timeout: 5000,
    });
    const remove = request({
      version: 2,
      op: 'remove',
      item: { path, repository, expected: 'missing' },
    });
    expect(
      await Promise.race([
        remove.then(() => 'removed'),
        request({ op: 'hello' }).then(() => 'hello'),
      ]),
    ).toBe('hello');
    writeFileSync(release, '');
    expect(await add).toMatchObject({ result: { code: 0 } });
    expect(await remove).toHaveProperty('error');
    expect(existsSync(path)).toBe(true);
  } finally {
    writeFileSync(release, '');
    server.close();
    await once(server, 'close');
  }
}, 20000);

it.each(['git', 'work'])(
  'serves poll, signal and relay reset during %s',
  async (op) => {
    const home = realpathSync(testTempDir('io-'));
    const turn = { session: 'busy', n: 1 };
    const dir = join(home, 'sessions', turn.session, 'turns', '1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'pid'), '-1');
    writeFileSync(join(dir, 'output.jsonl'), 'abc');
    const repo = join(home, 'repo');
    mkdirSync(repo);
    const oldest = join(home, 'cache', 'oldest');
    const tree = join(home, 'cache', 'tree');
    if (op === 'work') {
      writeFileSync(join(home, 'sessions', turn.session, 'last'), '1');
      mkdirSync(tree, { recursive: true });
      writeFileSync(oldest, 'old');
      utimesSync(oldest, 1, 1);
      for (let i = 0; i < 1500; i++)
        writeFileSync(join(tree, String(i)), 'data');
      vi.stubEnv('RUNNER_BUDGET_GB', '1e-9');
    }
    // Move the socket before close so Node cannot unlink it on cleanup.
    const path = join(home, 'relay.sock');
    const stale = createServer().listen(join(home, 'old.sock'));
    await once(stale, 'listening');
    try {
      renameSync(join(home, 'old.sock'), path);
    } finally {
      stale.close();
    }
    expect(lstatSync(path).isSocket()).toBe(true);
    const server = serve(home);
    vi.unstubAllEnvs();
    const connect = () => createConnection(join(home, 'runner.sock'));
    const frame = (fields: object) =>
      JSON.stringify({ version: 1, ...fields }) + '\n';
    async function readReply(socket: Socket) {
      let reply = '';
      for await (const data of socket) reply += data;
      const response = JSON.parse(reply);
      if (response.error) throw Error(response.error);
      return response.result;
    }
    async function request(fields: object) {
      const socket = connect();
      socket.end(frame(fields));
      return readReply(socket);
    }
    await once(server, 'listening');
    const release = join(repo, 'release');
    try {
      const socket = connect();
      const marker = join(repo, 'started');
      socket.write(
        frame(
          op === 'git'
            ? {
                op,
                cwd: repo,
                args: [
                  '-c',
                  'alias.slow=!printf 1 >> started && for i in $(seq 1 200); do if test -f release; then test -f ../sessions/new/turns/2/cancelled; exit $?; fi; sleep 0.05; done; exit 1',
                  'slow',
                ],
              }
            : { op, session: turn.session },
        ),
      );
      let done = false;
      const result = readReply(socket).finally(() => {
        done = true;
      });
      // Wait for Git to enter the alias or the scan to begin oldest-first eviction.
      while (!done && (op === 'git' ? !existsSync(marker) : existsSync(oldest)))
        await new Promise((resolve) => setTimeout(resolve, 1));
      const next = { session: 'new', n: 2 };
      let start;
      if (op === 'git') {
        // A second frame delivered while the first awaits Git must have no effect.
        socket.end(
          frame({
            op: 'signal',
            turn: { session: 'ignored', n: 1 },
            signal: 'SIGKILL',
          }),
        );
        const accepted = once(server, 'connection');
        start = expect(request({ op: 'start', launch: next })).rejects.toThrow(
          'cancelled turn',
        );
        const [peer] = await accepted;
        await once(peer, 'data');
      } else {
        socket.end();
        expect(existsSync(tree)).toBe(true);
      }
      const [poll, signal, reset] = await Promise.all([
        request({ op: 'poll', turn, output: 0, stderr: 0 }),
        request({ op: 'signal', turn: next, signal: 'SIGKILL' }),
        request({ op: 'relay-reset' }),
      ]);
      expect(reset).toEqual({ path });
      expect(existsSync(path)).toBe(false);
      const pending = !done;
      writeFileSync(release, '');
      expect(await result).toMatchObject(
        op === 'git' ? { code: 0 } : { bytes: expect.any(Number) },
      );
      if (op === 'git') {
        await start;
        expect(existsSync(join(home, 'sessions', 'ignored'))).toBe(false);
        // A rejected launch must leave the mutation queue usable.
        expect(
          await request({ op: 'git', cwd: repo, args: ['init', '-q'] }),
        ).toMatchObject({ code: 0 });
        expect(existsSync(join(repo, '.git'))).toBe(true);
        expect(readFileSync(marker, 'utf8')).toBe('1');
      } else {
        expect(existsSync(tree)).toBe(false);
      }
      expect(pending).toBe(true);
      expect(poll).toMatchObject({ output: 'YWJj' });
      expect(signal).toEqual({ running: false, pid: 0 });
    } finally {
      writeFileSync(release, '');
      server.close();
      await once(server, 'close');
    }
  },
  20000,
);

it("puts the relay clients first on a turn's PATH, with the relay socket, and resets a socket a forward left", async () => {
  const home = realpathSync(testTempDir('relay-'));
  const clients = relayClients(home, 'i1');
  expect(clients.map((path) => path.slice(home.length + 1)).sort()).toEqual([
    'bin/crewmill',
    'bin/crewmill-i1',
    'bin/crewmill-task',
    'bin/crewmill-task-i1',
    'bin/gh',
    'bin/git-remote-crewmill',
  ]);
  expect(statSync(join(home, 'bin')).mode & 0o777).toBe(0o700);
  for (const path of clients) expect(statSync(path).mode & 0o777).toBe(0o700);
  // A client in a shell that is not a remote turn's sends nothing.
  const ran = spawnSync(join(home, 'bin', 'gh'), ['pr', 'view', '1'], {
    env: { PATH: process.env.PATH },
    encoding: 'utf8',
  });
  expect(ran.status).toBe(75);
  expect(ran.stderr).toMatch(/relay unavailable: .*nothing was sent/);

  const run = handler(home, 100);
  // A socket an earlier connection's forward left behind.
  const stale = createServer().listen(join(home, 'relay.sock'));
  await once(stale, 'listening');
  stale.close();
  expect(run({ version: 1, op: 'relay-reset' })).toEqual({
    path: join(home, 'relay.sock'),
  });
  expect(existsSync(join(home, 'relay.sock'))).toBe(false);

  const folder = join(home, 'sessions', 'abc', 'turns', '1');
  const stdin = join(folder, 'input');
  const seen = join(folder, 'seen');
  run({
    version: 1,
    op: 'start',
    launch: {
      session: 'abc',
      n: 1,
      folder,
      stdin,
      files: [{ path: stdin, text: '' }],
      command: process.execPath,
      args: [
        '-e',
        "require('fs').writeFileSync(process.argv[1], JSON.stringify([process.env.PATH, process.env.CREWMILL_RELAY_SOCKET, process.env.CREWMILL_RELAY_TOKEN]))",
        seen,
        stdin,
      ],
      cwd: home,
      variables: { CREWMILL_RELAY_TOKEN: 'turn-token' },
      turnVariables: {},
      provider: Object.keys(STANDALONE_ADAPTERS)[0]!,
    },
  });
  while (!existsSync(seen)) await new Promise((done) => setTimeout(done, 20));
  const [path, socket, token] = JSON.parse(readFileSync(seen, 'utf8'));
  expect(path.split(':')[0]).toBe(join(home, 'bin'));
  expect(socket).toBe(join(home, 'relay.sock'));
  expect(token).toBe('turn-token');
});
