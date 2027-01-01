import { reminderBlock } from '../role-reminders.ts';
import { paseoRunArgs } from '../runtime/index.ts';
import { generateKeyPairSync, sign } from 'node:crypto';
import { writeInstallationSettings } from '../runtime/settings.ts';
import { createSessionStore } from '../runtime/standalone/store.ts';
import { createWorkspaceStore } from '../runtime/standalone/workspaces.ts';
import { remoteCandidates } from '../remote-workspace-sweep.ts';
import { publication, reportedHead } from '../worktree-evidence.ts';
vi.mock('node:fs', async (load) => {
  const fs = await load<typeof import('node:fs')>();
  return { ...fs, rmSync: vi.fn(fs.rmSync) };
});
import { createHash } from 'node:crypto';
import { relayForward } from '../relay/link.ts';
import {
  verifiedContainerPolicy,
  inspectGit,
  prepareContainer,
  hostLeaders,
  removeGuestDirectory,
  stopContainer,
  retireContainers,
  reconcileRetirements,
} from '../runner-container.ts';
import type { TurnLaunch } from '../runtime/standalone/turn-host.ts';
import { it, expect, vi, afterEach } from 'vitest';
import {
  lstatSync,
  readdirSync,
  linkSync,
  realpathSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  rmSync,
  renameSync,
  readFileSync,
  truncateSync,
  chmodSync,
  existsSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { testTempDir } from '../../testing/temp-dir.ts';
import * as execution from '../runner.ts';
import {
  background,
  handler,
  relayClients,
  workReport,
} from '../runner-daemon.ts';
import { SESSION_MARKER } from '../scratch-root.ts';
import {
  inspectFolders,
  workspaceGit,
  removeFolder,
} from '../runner-folders.ts';
import { worktreeIdentity } from '../worktree-evidence.ts';
import type { Runner } from '../runner.ts';

const policy = { image: 'sha256:' + 'a'.repeat(64) };
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
import { bindScratch, durable, provision } from '../container-recovery.ts';

function stopped(home: string, session: string) {
  const data = JSON.parse(
    readFileSync(join(home, 'sessions', session, 'container.json'), 'utf8'),
  );
  const mounts = [
    { Source: data.cwd, Destination: data.cwd, Type: 'bind', RW: true },
    {
      Source: durable(home, data.name, data.generation),
      Destination: join(home, 'scratch'),
      Type: 'bind',
      RW: true,
      Options: ['nosuid', 'nodev', 'noexec'],
    },
  ];
  return [
    data.id,
    data.image.slice(7),
    data.cwd,
    data.name,
    data.generation,
    'false',
    JSON.stringify(mounts),
  ].join('\n');
}

function fakeSave(words: readonly string[], head = 'a'.repeat(40)) {
  const dest = words.find((x) => x.endsWith(':/save:rw'))!.slice(0, -9);
  writeFileSync(join(dest, 'history.bundle'), 'fixture');
  writeFileSync(
    join(dest, 'manifest.json'),
    JSON.stringify({ head, branch: 'ref: refs/heads/one', dirty: false }),
  );
  return 'verified';
}

it('refuses container configuration before the native runner can take a turn', () => {
  const home = realpathSync(testTempDir('container-refusal-'));
  const native = handler(home);
  expect(native({ op: 'hello', version: 1 })).toMatchObject({
    version: 1,
  });
  vi.stubEnv('RUNNER_CONTAINERS', '1');
  expect(() => handler(home)).toThrow(/real provider/);
  vi.unstubAllEnvs();
  const guest = handler(home, undefined, undefined, undefined, policy);
  expect(guest({ op: 'relay-reset', version: 1 })).toEqual({
    path: join(home, 'forward', 'relay.sock'),
  });
  for (const client of relayClients(home, 'default', policy))
    expect(readFileSync(client, 'utf8')).toContain(
      join(home, 'forward', 'relay.sock'),
    );
  expect(relayForward(home, join(home, 'forward', 'relay.sock'))).toBe(
    join(home, 'forward', 'relay.sock'),
  );
  expect(() =>
    relayForward(home, join(home, 'sessions', 'relay.sock')),
  ).toThrow('invalid relay socket path');
  mkdirSync(join(home, 'private'));
  expect(() => handler(home)).toThrow(/verified image digest/);
  rmSync(join(home, 'private'), { recursive: true });
  writeFileSync(join(home, 'containers.json'), '{}');
  expect(() =>
    native({ op: 'start', version: 1, launch: {} as never }),
  ).toThrow(/verified image digest/);
  expect(() => handler(home)).toThrow(
    /verified image digest.*working session proxy.*real provider/,
  );
});

it('keeps the guest checkout and exchange outside the private scratch listing', () => {
  const home = realpathSync(testTempDir('container-paths-'));
  const name = 's-0123456789abcd';
  const path = join(home, 'scratch', name);
  const checkout = join(home, 'worktrees', name);
  const exchange = join(home, 'sessions', name, 'exchange');
  for (const folder of [path, checkout, exchange]) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(join(folder, SESSION_MARKER), name);
  }
  const quiet = () => ({
    code: 0,
    stdout: 'n' + process.cwd() + '\n',
    stderr: '',
  });
  const listing = inspectFolders(home, [], quiet);
  expect(listing.worktrees).toEqual([checkout]);
  expect(listing.scratch).toEqual([
    expect.objectContaining({ path, reserved: true }),
  ]);
  expect(() =>
    removeFolder(home, { path, newest: listing.scratch[0]!.newest }, [], quiet),
  ).toThrow('scratch changed or in use');
  expect(lstatSync(path).isDirectory()).toBe(true);
  for (const other of [checkout, exchange])
    expect(() =>
      removeFolder(home, { ...listing.scratch[0]!, path: other }, [], quiet),
    ).toThrow();
});

const maintenance: Parameters<typeof workReport>[1] = {
  op: 'work',
  session: 'maintenance',
  active: [],
  budgetGb: 0,
  usedPct: 50,
  stopPct: 95,
};

it('continues enforcing disk limits when engine inventory fails', () => {
  const home = realpathSync(testTempDir('maintenance-'));
  const cache = join(home, 'cache', 'old');
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, 'large'), 'x'.repeat(4096));
  const alert = vi.spyOn(console, 'error').mockImplementation(() => {});
  const engine = vi
    .spyOn(execution, 'realRunner')
    .mockReturnValue({ code: 125, stdout: '', stderr: 'engine unavailable' });
  expect(workReport(home, maintenance, policy).budgetGb).toBe(0);
  expect(
    engine.mock.calls.some(
      ([cmd, args]) => cmd === 'podman' && args[0] === 'ps',
    ),
  ).toBe(true);
  expect(alert).toHaveBeenCalledWith('runner cannot read container inventory');
  expect(existsSync(cache)).toBe(false);
});

it('keeps private Git histories apart and holds dirty and unpublished checkouts', () => {
  const home = realpathSync(testTempDir('private-git-'));
  const repo = join(home, 'checkouts', 'factory');
  mkdirSync(repo, { recursive: true });
  mkdirSync(join(home, 'worktrees'));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  git(repo, 'init', '-q');
  const commit = (cwd: string) =>
    git(
      cwd,
      '-c',
      'user.name=builder',
      '-c',
      'user.email=builder@example.org',
      'commit',
      '--allow-empty',
      '-qm',
      'proof',
    );
  commit(repo);
  const upstream = join(home, 'upstream.git');
  git(home, 'init', '--bare', upstream);
  git(repo, 'remote', 'add', 'origin', upstream);
  mkdirSync(join(home, 'product'));
  git(repo, 'push', '-q', 'origin', 'HEAD:main');
  const tree = (name: string) => join(home, 'worktrees', name);
  for (const branch of ['one', 'two']) {
    const result = workspaceGit(
      home,
      repo,
      [
        'worktree',
        'add',
        '-b',
        branch,
        '--',
        tree(branch),
        'refs/remotes/origin/main',
      ],
      undefined,
      policy,
    );
    expect(result.code, result.stderr).toBe(0);
    expect(lstatSync(join(tree(branch), '.git')).isDirectory()).toBe(true);
    expect(git(tree(branch), 'remote', 'get-url', 'origin')).toBe(
      'crewmill::factory',
    );
    expect(git(tree(branch), 'worktree', 'list', '--porcelain')).not.toContain(
      tree(branch === 'one' ? 'two' : 'one'),
    );
  }
  mkdirSync(join(home, 'private', 'broken'));
  writeFileSync(join(home, 'private', 'broken', 'project'), 'factory');
  const path = tree('one');
  let refuse = false;
  let stuck = false;
  let failedExport = false;
  const order: string[] = [];
  const run: Runner = (cmd, words) => {
    const ok = (stdout: string, code = 0) => ({ code, stdout, stderr: '' });
    if (cmd === 'lsof' || cmd === 'podman')
      order.push(cmd === 'lsof' ? cmd : words[0]!);
    if (cmd === 'lsof') return ok('n' + process.cwd() + '\n');
    if (cmd === 'git') {
      if (words[0] === 'check-ref-format') return ok('');
      expect(words[1]).toBe(
        words[2] === 'ls-remote' ? join(home, 'product') : repo,
      );
      if (words[2] === 'ls-remote')
        return ok(
          git(repo, 'ls-remote', '--refs', upstream, words.at(-1)!) + '\n',
        );
      return ok(git(repo, ...words.slice(2)) + '\n');
    }
    expect(cmd).toBe('podman');
    if (words[0] === 'info') return ok('linux true');
    if (words[0] === 'image') return ok(policy.image.slice(7));
    if (words[1] === 'exists')
      return ok('', order.includes('rm') && !refuse && !stuck ? 1 : 0);
    if (words[0] === 'container') return ok(stopped(home, 'one'));
    if (words.includes('--entrypoint=/usr/local/bin/node'))
      return failedExport
        ? ok('', 1)
        : ok(fakeSave(words, git(path, 'rev-parse', 'HEAD')));
    if (words[0] === 'rm') return ok('', refuse ? 1 : 0);
    if (words[0] === 'stop') return ok('');
    expect(words).not.toContain('--env');
    expect(words).not.toContain('--env-file');
    expect(words).toEqual(
      expect.arrayContaining([
        '--read-only',
        '--network=none',
        '--cap-drop=all',
        '--entrypoint=/usr/bin/git',
      ]),
    );
    const dir = words[words.indexOf('-C') + 1]!;
    const args = words.slice(words.indexOf('-C') + 2);
    if (
      args[0] === 'symbolic-ref' &&
      git(dir, 'branch', '--show-current') === ''
    )
      return ok('', 1);
    expect(words.filter((x) => x.endsWith(':ro') || x.endsWith(':rw'))).toEqual(
      [dir + ':' + dir + ':ro'],
    );
    // Simulate only the fixed inspection commands on fixture-owned repositories.
    return ok(git(dir, ...args) + '\n'.repeat(args.includes('status') ? 0 : 1));
  };
  const reported = () => git(path, 'rev-parse', 'HEAD');
  const retire = (earlier = reported()) => {
    const listing = workspaceGit(
      home,
      repo,
      ['worktree', 'list', '--porcelain'],
      undefined,
      policy,
      run,
    );
    expect(listing.code).toBe(0);
    expect(listing.stdout).not.toContain('broken');
    expect(listing.stdout.match(/worktree .*?worktrees\/two/g)).toHaveLength(1);
    const expected = worktreeIdentity(listing.stdout, repo, path);
    expect(expected).toMatchObject({ branch: 'refs/heads/one' });
    let proof;
    try {
      proof = publication(home, repo, expected, earlier, run);
    } catch {
      return { removed: false, dirty: true };
    }
    return removeFolder(
      home,
      { path, repository: repo, expected, ...proof },
      [],
      run,
      policy,
    );
  };
  const marker = join(home, 'private', 'two.json');
  renameSync(marker, marker + '.saved');
  writeFileSync(marker, 'broken');

  const siblings = workspaceGit(
    home,
    repo,
    ['worktree', 'list', '--porcelain'],
    undefined,
    policy,
    run,
  );
  expect(worktreeIdentity(siblings.stdout, repo, path)).toMatchObject({
    branch: 'refs/heads/one',
  });
  expect(worktreeIdentity(siblings.stdout, repo, tree('two'))).toBe('missing');
  rmSync(marker);
  renameSync(marker + '.saved', marker);
  writeFileSync(join(path, 'edit'), 'work');
  expect(retire()).toEqual({ removed: false, dirty: true });
  git(path, 'add', 'edit');
  commit(path);
  expect(retire()).toEqual({ removed: false, dirty: true });
  git(path, 'fetch', '--quiet', path, 'HEAD:refs/remotes/origin/one');
  expect(retire()).toEqual({ removed: false, dirty: true });
  git(
    path,
    '-c',
    'remote.origin.pushurl=' + upstream,
    'push',
    '-q',
    'origin',
    'HEAD:one',
  );
  const install = join(home, 'installation');
  const product = join(install, 'product');
  mkdirSync(product, { recursive: true });
  git(product, 'init', '-q');
  git(product, 'remote', 'add', 'origin', upstream);
  const env = { ...process.env, CREWMILL_HOME: install };
  writeInstallationSettings(
    install,
    {
      runtime: 'standalone',
      hosts: [
        {
          name: 'proof',
          ssh: 'builder@proof.example',
          maxTurns: 2,
          roles: ['builder'],
          providers: ['codex'],
        },
      ],
    },
    env,
  );
  const sessions = createSessionStore({ home: install, env });
  const workspaces = createWorkspaceStore({ home: install, run, env });
  let response: string | undefined;
  const sweep = () =>
    remoteCandidates(
      install,
      sessions,
      workspaces,
      new Date(),
      () => {},
      () => (request) => {
        switch (request.op) {
          case 'hello':
            return { version: 1, home, containers: true };
          case 'scratch':
            return { scratch: [], worktrees: [path] };
          case 'git':
            if (
              request.args.join(' ') === 'rev-parse HEAD' &&
              response !== undefined
            )
              return { code: 0, stdout: response, stderr: '' };
            return workspaceGit(
              home,
              request.cwd,
              request.args,
              undefined,
              policy,
              run,
            );
          case 'remove':
            return removeFolder(home, request.item, [], run, policy);
          default:
            throw Error('unexpected runner call');
        }
      },
      () => '',
    );
  const first = reported();
  const firstPass = sweep()[0]!;
  expect(JSON.parse(firstPass.print)[2]).toEqual({ guestReportedHead: first });
  for (response of ['', 'not-a-commit\n', 'a'.repeat(39) + '\n'])
    expect(sweep()).toHaveLength(0);
  response = undefined;
  expect(first).not.toBe(git(repo, 'rev-parse', 'HEAD'));
  expect(retire('not-hex')).toEqual({ removed: false, dirty: true });
  commit(path);
  expect(sweep()).toHaveLength(0);
  expect(() => firstPass.remove()).toThrow(/changed|confirmed/);
  expect(retire(first)).toEqual({ removed: false, dirty: true });
  git(
    path,
    '-c',
    'remote.origin.pushurl=' + upstream,
    'push',
    '-q',
    'origin',
    'HEAD:one',
  );
  const published = sweep()[0]!;
  expect(published.print).not.toEqual(firstPass.print);
  expect(JSON.parse(published.print)[1].head).toBe(
    git(repo, 'rev-parse', 'HEAD'),
  );
  expect(JSON.parse(published.print)[2]).toEqual({
    guestReportedHead: reported(),
  });
  git(path, 'checkout', '-q', '--detach');
  const detached = {
    path,
    repository: repo,
    expected: {
      head: git(repo, 'rev-parse', 'HEAD'),
      branch: 'refs/heads/one',
    },
    guestReportedHead: reported(),
    publishedHead: reported(),
  };
  expect(removeFolder(home, detached, [], run, policy)).toEqual({
    removed: false,
    dirty: true,
  });
  git(path, 'checkout', '-q', '-b', 'wrong');
  expect(removeFolder(home, detached, [], run, policy)).toEqual({
    removed: false,
    dirty: true,
  });
  git(path, 'checkout', '-q', 'one');
  const foreign = join(home, 'checkouts', 'other');
  mkdirSync(foreign);
  expect(() =>
    removeFolder(
      home,
      { repository: foreign, path, expected: 'missing' },
      [],
      run,
      policy,
    ),
  ).toThrow(/foreign private checkout/);
  const metadata = join(home, 'private', 'one.json');
  renameSync(metadata, metadata + '.saved');
  symlinkSync(metadata + '.saved', metadata);
  expect(() =>
    removeFolder(
      home,
      { repository: repo, path, expected: 'missing' },
      [],
      run,
      policy,
    ),
  ).toThrow(/linked private checkout/);
  rmSync(metadata);
  renameSync(metadata + '.saved', metadata);
  const attached = join(home, 'sessions', 'one', 'container.json');
  const name = createHash('sha256')
    .update(JSON.stringify([home, 'one']))
    .digest('hex');
  const owner = {
    home,
    session: 'one',
    generation: 'sample',
    name: 'cm-' + name,
    id: 'f'.repeat(64),
    cwd: path,
    image: policy.image,
  };
  provision(home, owner.name, owner.generation);
  bindScratch(owner);
  mkdirSync(dirname(attached), { recursive: true });
  writeFileSync(
    attached,
    JSON.stringify({
      generation: owner.generation,
      name: 'cm-' + name,
      session: 'one',
      id: 'f'.repeat(64),
      cwd: path,
      active: null,
      files: [],
      image: policy.image,
    }),
  );
  order.length = 0;
  const inspect = () =>
    workspaceGit(home, path, ['rev-parse', 'HEAD'], undefined, policy, run);
  expect(inspect().stdout).toBe(reported() + '\n');
  expect(order.indexOf('stop')).toBeLessThan(order.indexOf('run'));
  expect(order).toContain('stop');
  expect(inspect().stdout).toBe(reported() + '\n');
  expect(readdirSync(join(home, 'recovery'))).toEqual([]);
  failedExport = true;
  expect(inspect()).toMatchObject({
    code: 1,
    stderr: 'container recovery quarantined',
  });
  expect(existsSync(path)).toBe(true);
  expect(retire()).toEqual({ removed: false, recoveryHold: true });
  rmSync(join(dirname(durable(home, owner.name, owner.generation)), 'HOLD'));
  failedExport = false;
  order.length = 0;
  refuse = true;
  expect(() => retire()).toThrow(/podman rm failed/);
  expect(existsSync(path)).toBe(true);
  expect(order.slice(0, 2)).toEqual(['stop', 'lsof']);
  expect(order.indexOf('run')).toBeGreaterThan(order.indexOf('stop'));
  expect(order.indexOf('rm')).toBeGreaterThan(order.indexOf('run'));
  expect(existsSync(attached)).toBe(true);
  expect(existsSync(metadata)).toBe(true);
  refuse = false;
  stuck = true;
  expect(() => retire()).toThrow('container still present');
  expect(existsSync(attached)).toBe(true);
  expect(existsSync(durable(home, owner.name, owner.generation))).toBe(true);
  const receipt = join(dirname(attached), 'retirement.json');
  const unresolved = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    reconcileRetirements(home, (cmd, args, options) =>
      args[0] === 'ps'
        ? { code: 0, stdout: owner.id + ' ' + owner.name, stderr: '' }
        : run(cmd, args, options),
    );
    expect(unresolved.mock.calls).toEqual([
      [
        'runner retained an unresolved container session',
        owner.session,
        owner.id,
      ],
    ]);
    expect(existsSync(receipt)).toBe(true);
  } finally {
    unresolved.mockRestore();
  }
  stuck = false;
  // Keep the original directories alive so inode reuse cannot hide a swap.
  const scratch = dirname(durable(home, owner.name, owner.generation));
  for (const [target, reason] of [
    [path, 'retirement ownership changed'],
    [scratch, 'scratch identity changed'],
  ] as const) {
    renameSync(target, target + '.original');
    mkdirSync(target, { mode: 0o700 });
    expect(() => retireContainers(home, path, run)).toThrow(reason);
    expect(existsSync(target)).toBe(true);
    expect(existsSync(receipt)).toBe(true);
    rmSync(target, { recursive: true });
    renameSync(target + '.original', target);
  }
  const original = readFileSync(metadata, 'utf8');
  writeFileSync(
    metadata,
    JSON.stringify({ ...JSON.parse(original), base: 'b'.repeat(40) }),
  );
  expect(() => retireContainers(home, path, run)).toThrow(
    'retirement ownership changed',
  );
  expect(existsSync(metadata)).toBe(true);
  expect(existsSync(receipt)).toBe(true);
  writeFileSync(metadata, original);
  const realRemove = vi.mocked(rmSync).getMockImplementation()!;
  const remove = vi.mocked(rmSync);
  let interrupt = durable(home, owner.name, owner.generation);
  remove.mockImplementation((name, opts) => {
    if (name === interrupt) {
      if (name === durable(home, owner.name, owner.generation))
        realRemove(name, opts);
      throw Error('interrupted deletion');
    }
    return realRemove(name, opts);
  });
  const retry = () =>
    removeFolder(
      home,
      { repository: repo, path, expected: 'missing' },
      [],
      run,
      policy,
    );
  expect(() => retire()).toThrow(/interrupted deletion/);
  expect(existsSync(interrupt)).toBe(false);
  expect(JSON.parse(readFileSync(receipt, 'utf8'))).toMatchObject({
    removed: true,
    emptied: false,
  });
  interrupt = path;
  expect(() => retire()).toThrow(/interrupted deletion/);
  expect(existsSync(dirname(durable(home, owner.name, owner.generation)))).toBe(
    false,
  );
  expect(existsSync(join(home, 'container-scratch'))).toBe(true);
  expect(existsSync(attached)).toBe(false);
  expect(existsSync(path)).toBe(true);
  expect(existsSync(metadata)).toBe(true);
  interrupt = metadata;
  expect(() => published.remove()).toThrow(/interrupted deletion/);
  expect(existsSync(path)).toBe(false);
  expect(existsSync(metadata)).toBe(true);
  interrupt = receipt;
  expect(() => retry()).toThrow(/interrupted deletion/);
  expect(existsSync(metadata)).toBe(false);
  expect(() =>
    workspaceGit(
      home,
      repo,
      ['worktree', 'add', '-b', 'one', '--', path, 'refs/remotes/origin/main'],
      undefined,
      policy,
    ),
  ).toThrow('container retirement pending');
  expect(existsSync(path)).toBe(false);
  expect(existsSync(metadata)).toBe(false);
  remove.mockImplementation(realRemove);
  const alert = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    vi.spyOn(execution, 'realRunner').mockImplementation((cmd, args) => ({
      code: args[1] === 'exists' ? 1 : 0,
      stdout:
        cmd === 'podman' && args[0] === 'ps'
          ? 'a'.repeat(64) + ' cm-orphan'
          : '',
      stderr: '',
    }));
    workReport(home, maintenance, policy);
    expect(alert).toHaveBeenCalledWith(
      'runner found an unregistered container',
      'a'.repeat(64),
    );
    expect(existsSync(join(dirname(attached), 'retirement.json'))).toBe(false);
  } finally {
    alert.mockRestore();
  }
  expect(retry()).toEqual({ removed: true });
  expect(existsSync(metadata)).toBe(false);
  expect(retry()).toEqual({ removed: true });
  expect(existsSync(path)).toBe(false);
  expect(existsSync(tree('two'))).toBe(true);
});

it.each([false, true])(
  'adopts a recorded turn, fences other sessions and resumes with a new grant (identity %s)',
  exerciseContainer,
);

function exerciseContainer(configured: boolean) {
  const author = {
    GIT_AUTHOR_NAME: 'Seat',
    GIT_AUTHOR_EMAIL: 'seat@users.noreply.github.com',
  };
  const home = join(realpathSync(testTempDir('podman-')), 'runner with spaces');
  const cwd = join(home, 'worktrees', 'one');
  const common = join(home, 'private');
  const session = 'one';
  mkdirSync(common, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(home, 'sessions', session), { recursive: true });
  const filePath = join(common, 'one.json');
  writeFileSync(
    filePath,
    JSON.stringify({
      project: 'factory',
      cwd,
      branch: 'refs/heads/one',
      base: 'a'.repeat(40),
    }),
  );
  const digest = 'a'.repeat(64);
  const image = 'sha256:' + digest;
  const id = 'b'.repeat(64);
  const calls: string[][] = [];
  const run: Runner = (cmd, words) => {
    expect(cmd).toBe('podman');
    calls.push(words);
    if (words[2] === '--format' && words[3]?.includes('.Mounts'))
      return { code: 0, stdout: stopped(home, session), stderr: '' };
    if (words[0] === 'image') return { code: 0, stdout: digest, stderr: '' };
    if (words[0] === 'run')
      return { code: 0, stdout: fakeSave(words), stderr: '' };
    const code =
      words[1] === 'exists' &&
      (words[2] !== id || calls.some((call) => call[0] === 'rm'))
        ? 1
        : 0;
    const stdout =
      words[0] === 'info'
        ? 'linux true'
        : words[1] === 'inspect'
          ? [id, digest, cwd].join('\n')
          : '';
    return { code, stdout, stderr: '' };
  };
  const turn = (n: number): TurnLaunch => {
    const folder = join(home, 'sessions', session, 'turns', String(n));
    return {
      session,
      n,
      folder,
      cwd,
      stdin: join(folder, 'prompt'),
      files: [],
      args: ['exec', '-o', join(folder, 'last-message.txt'), '-'],
      provider: 'codex',
      command: 'codex',
      variables: {
        CREWMILL_SESSION_ID: session,
        CREWMILL_RELAY_TOKEN: 'grant-' + n,
        FACTORY_SCRATCH: '/foreign',
        ...(configured ? author : {}),
        UNLISTED: 'outside',
      },
      turnVariables: { OTHER: 'outside' },
    };
  };
  const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const rehearsal = { image, apiRehearsal: true } as const;
    expect(() => prepareContainer(home, { image }, turn(1), run)).toThrow(
      /public or open-source/,
    );
    const start = () => prepareContainer(home, rehearsal, turn(1), run);
    for (const bad of [
      { GIT_AUTHOR_EMAIL: author.GIT_AUTHOR_EMAIL },
      { GIT_AUTHOR_NAME: author.GIT_AUTHOR_NAME },
      { ...author, GIT_AUTHOR_EMAIL: 'other@example.invalid' },
      { ...author, GIT_AUTHOR_NAME: '<bad>' },
      { ...author, GIT_AUTHOR_NAME: 2 as unknown as string },
    ]) {
      const attempt = turn(1);
      const variables = { ...attempt.variables };
      delete variables.GIT_AUTHOR_NAME;
      delete variables.GIT_AUTHOR_EMAIL;
      expect(() =>
        prepareContainer(
          home,
          rehearsal,
          { ...attempt, variables: Object.assign(variables, bad) },
          run,
        ),
      ).toThrow(/commitIdentity/);
    }

    mkdirSync(join(home, 'sessions', 'not.a.session'));
    writeFileSync(join(home, 'sessions', 'unrelated.txt'), 'ignore');
    const dot = filePath;
    renameSync(dot, dot + '.saved');
    expect(start).toThrow(/missing private checkout/);
    symlinkSync(dot + '.saved', dot);
    expect(start).toThrow(/linked private checkout/);
    rmSync(dot);
    renameSync(dot + '.saved', dot);
    expect(() =>
      prepareContainer(
        home,
        rehearsal,
        {
          ...turn(1),
          session: 'test.dot',
          variables: {
            ...turn(1).variables,
            CREWMILL_SESSION_ID: 'test.dot',
          },
        },
        run,
      ),
    ).toThrow(/invalid container session/);
    const late: Runner = (command, words, options) => {
      if (words[1] === 'exists') {
        expect(options?.timeoutMs).toBe(30000);
        return { code: 1, signal: 'SIGKILL', stdout: '', stderr: '' };
      }
      return run(command, words, options);
    };
    expect(() => prepareContainer(home, rehearsal, turn(1), late)).toThrow(
      /cannot reconcile container/,
    );
    expect(calls.some((words) => words[0] === 'create')).toBe(false);
    const collision: Runner = (cmd, words) =>
      words[1] === 'exists' || words[1] === 'inspect'
        ? { code: 0, stdout: 'someone else', stderr: '' }
        : run(cmd, words);
    expect(() => prepareContainer(home, rehearsal, turn(1), collision)).toThrow(
      /foreign container/,
    );
    expect(calls.some((a) => a[0] === 'rm')).toBe(false);
    const orphan: Runner = (cmd, words) =>
      words[1] === 'exists'
        ? { code: 0, stdout: '', stderr: '' }
        : words[1] === 'inspect'
          ? { code: 0, stdout: words.at(-1)!, stderr: '' }
          : run(cmd, words);
    expect(() => prepareContainer(home, rehearsal, turn(1), orphan)).toThrow(
      /unregistered container/,
    );
    expect(calls.some((a) => a[0] === 'rm')).toBe(false);
    expect(() =>
      prepareContainer(
        home,
        rehearsal,
        { ...turn(1), shared: [{ path: join(home, 'outside'), data: null }] },
        run,
      ),
    ).toThrow(/exchange path/);
    calls.length = 0;
    const invalids: Partial<TurnLaunch>[] = [
      { provider: 'gemini' },
      { variables: {} },
      {
        variables: {
          CREWMILL_SESSION_ID: 'another',
          CREWMILL_RELAY_TOKEN: 'fixture',
        },
      },
    ];
    for (const invalid of invalids) {
      expect(() =>
        prepareContainer(home, rehearsal, { ...turn(1), ...invalid }, run),
      ).toThrow(/requires a matching session/);
    }
    expect(() =>
      prepareContainer(
        home,
        { image: 'tag', apiRehearsal: true },
        turn(1),
        run,
      ),
    ).toThrow(/digest/);
    expect(() =>
      prepareContainer(home, rehearsal, turn(1), () => ({
        code: 0,
        stdout: 'linux false',
        stderr: '',
      })),
    ).toThrow(/rootless/);
    for (const dir of [home, cwd + ':ro', cwd + ',ro']) {
      expect(() =>
        prepareContainer(home, rehearsal, { ...turn(1), cwd: dir }, run),
      ).toThrow(/private worktree/);
    }
    const shared = join(home, 'shared', 'notes');
    mkdirSync(dirname(shared), { recursive: true });
    writeFileSync(shared, 'from installation');
    const file = join(home, 'sessions', session, 'exchange', 'notes');
    const first = prepareContainer(
      home,
      rehearsal,
      { ...turn(1), shared: [{ path: shared, data: null }] },
      run,
    );
    expect(readFileSync(file, 'utf8')).toBe('from installation');
    writeFileSync(file, 'from guest');
    expect(first.command).toBe('podman');
    expect(first.args).toContain('/usr/local/lib/container-codex.ts');
    expect(first.args).toContain(id);
    expect(first.env.CREWMILL_RELAY_TOKEN).toBe('grant-1');
    expect(first.args.join(' ')).not.toMatch(/grant-1|outside|foreign/);
    const create = calls.find((one) => one[0] === 'create')!;
    expect(create).toEqual(
      expect.arrayContaining([
        '--network=none',
        '--cap-drop=all',
        '--userns=keep-id',
        '--pids-limit=256',
        '--security-opt=no-new-privileges',
        image,
      ]),
    );
    const info = JSON.parse(
      readFileSync(join(home, 'sessions', session, 'container.json'), 'utf8'),
    );
    const privatePath = join(
      home,
      'container-scratch',
      'session-' + info.name + '-' + info.generation,
      'files',
    );
    const privateMount =
      privatePath + ':' + join(home, 'scratch') + ':nosuid,nodev,noexec,rw';
    expect(create).toContain(privateMount);
    expect(realpathSync(privatePath)).toBe(privatePath);
    expect(lstatSync(privatePath).uid).toBe(process.getuid!());
    expect(lstatSync(privatePath).mode & 0o7777).toBe(0o700);
    writeFileSync(join(privatePath, 'proof'), 'retained');
    expect(first.args).toContain('FACTORY_SCRATCH=' + join(home, 'scratch'));
    expect(create.filter((x) => x.startsWith(home + ':'))).toHaveLength(0);
    expect(create.filter((_, i) => create[i - 1] === '--volume')).toEqual([
      privateMount,
      cwd + ':' + cwd + ':rw',
      ...(configured
        ? [
            expect.stringMatching(/:.*identity\/ci\/git-hooks:ro$/),
            expect.stringMatching(
              /:.*identity\/ci\/check-commit-identities.ts:ro$/,
            ),
            expect.stringMatching(/:.*identity\/factory\/entry-point.ts:ro$/),
          ]
        : []),
      home + '/forward:' + home + '/forward:ro',
      home + '/sessions/one/exchange:' + home + '/shared:rw',
    ]);
    if (configured) {
      expect(first.args).toContain('GIT_AUTHOR_NAME=Seat');
      expect(first.args).toContain(
        'GIT_COMMITTER_EMAIL=' + author.GIT_AUTHOR_EMAIL,
      );
      expect(first.args).toContain(
        'GIT_CONFIG_VALUE_0=/opt/identity/ci/git-hooks',
      );
    } else expect(first.args.join(' ')).not.toContain('GIT_');
    const secondSession = {
      ...turn(1),
      session: 'second',
      variables: { ...turn(1).variables, CREWMILL_SESSION_ID: 'second' },
    };
    expect(() => prepareContainer(home, rehearsal, secondSession, run)).toThrow(
      /already assigned/,
    );
    expect(() => start()).toThrow(/still active/);
    expect(() => retireContainers(home, cwd, run)).toThrow(/in use/);
    stopContainer(home, session, 1, run);
    expect(readFileSync(shared, 'utf8')).toBe('from guest');
    expect(() =>
      prepareContainer(
        home,
        { image: 'sha256:' + 'c'.repeat(64), apiRehearsal: true },
        turn(2),
        run,
      ),
    ).toThrow(/image changed/);
    const changed = turn(2);
    if (configured) {
      delete changed.variables.GIT_AUTHOR_NAME;
      delete changed.variables.GIT_AUTHOR_EMAIL;
    } else Object.assign(changed.variables, author);
    expect(() => prepareContainer(home, rehearsal, changed, run)).toThrow(
      /identity mounts changed/,
    );
    const locked = join(dirname(file), 'locked');
    mkdirSync(locked);
    writeFileSync(join(locked, 'artifact'), 'data');
    chmodSync(locked, 0);
    const second = prepareContainer(
      home,
      rehearsal,
      { ...turn(2), shared: [{ path: shared, data: null }] },
      run,
    );
    expect(readFileSync(join(privatePath, 'proof'), 'utf8')).toBe('retained');
    rmSync(file);
    symlinkSync(join(home, 'sessions', session, 'container.json'), file);
    expect(existsSync(locked)).toBe(false);
    expect(second.env.CREWMILL_RELAY_TOKEN).toBe('grant-2');
    expect(second.args).toContain(id);
    stopContainer(home, session, 1, run);
    stopContainer(home, session, 2, run);
    expect(warn).toHaveBeenCalledOnce();
    expect(readFileSync(shared, 'utf8')).toBe('from guest');
    for (const n of [3, 4]) {
      prepareContainer(
        home,
        rehearsal,
        { ...turn(n), shared: [{ path: shared, data: null }] },
        run,
      );
      if (n === 3) truncateSync(file, 1024 * 1024 + 1);
      else {
        rmSync(file);
        mkdirSync(file);
      }
      stopContainer(home, session, n, run);
      expect(readFileSync(shared, 'utf8')).toBe('from guest');
    }
    expect(warn).toHaveBeenCalledTimes(3);
    const recordPath = join(home, 'sessions', session, 'container.json');
    const snapshot = readFileSync(recordPath, 'utf8');
    const missing = JSON.parse(snapshot);
    delete missing.generation;
    writeFileSync(recordPath, JSON.stringify(missing));
    expect(() => prepareContainer(home, rehearsal, turn(5), run)).toThrow(
      /invalid container identity/,
    );
    writeFileSync(recordPath, snapshot);
    const hold = join(dirname(privatePath), 'HOLD');
    writeFileSync(hold, 'fixture');
    expect(() => prepareContainer(home, rehearsal, turn(5), run)).toThrow(
      /quarantined/,
    );
    rmSync(hold);
    const marker = join(dirname(privatePath), SESSION_MARKER);
    const original = readFileSync(marker, 'utf8');
    writeFileSync(marker, original + '-sibling');
    expect(() => retireContainers(home, cwd, run)).toThrow(/scratch/);
    expect(calls.some((args) => args[0] === 'rm')).toBe(false);
    writeFileSync(marker, original);
    const stale = { ...missing, generation: 'stale' };
    writeFileSync(recordPath, JSON.stringify(stale));
    expect(() => retireContainers(home, cwd, run)).toThrow();
    expect(calls.some((args) => args[0] === 'rm')).toBe(false);
    writeFileSync(recordPath, snapshot);
    retireContainers(home, cwd, run);
    expect(calls.filter((a) => a[0] === 'create')).toHaveLength(1);
    expect(calls.filter((a) => a[0] === 'stop')).toHaveLength(4);
    expect(calls).toContainEqual(['rm', '--ignore', id]);
    expect(calls.at(-1)).toEqual(['container', 'exists', missing.name]);
    expect(existsSync(dirname(privatePath))).toBe(false);
  } finally {
    warn.mockRestore();
  }
}

it('carries the handler policy into a separate Git worker', async () => {
  const home = realpathSync(testTempDir('runner-worker-'));
  const handle = handler(home, 99, 50, background, policy);
  await expect(
    handle({
      version: 1,
      op: 'git',
      cwd: join(home, 'scratch', 'outside'),
      args: ['rev-parse', 'HEAD'],
    }),
  ).rejects.toThrow(/trusted checkout/);
});

it('settles the guest on terminal poll and forced stop, leaving the TERM grace intact', async () => {
  const home = realpathSync(testTempDir('container-state-'));
  const cwd = join(home, 'worktrees', 'one');
  const meta = join(home, 'private');
  const bin = join(home, 'bin');
  for (const dir of [cwd, meta, bin]) mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(meta, 'one.json'),
    JSON.stringify({
      project: 'factory',
      cwd,
      branch: 'refs/heads/one',
      base: 'a'.repeat(40),
    }),
  );
  const pidLog = join(home, 'events');
  const engine = join(bin, 'podman');
  writeFileSync(
    engine,
    [
      '#!/bin/sh',
      'echo "$1" >> "' + pidLog + '"',
      'case "$1" in',
      ' info) echo "linux true";;',
      ' image) echo "' + policy.image.slice(7) + '";;',
      ' create) for word in "$@"; do case "$word" in crewmill.generation=*) echo "${word#*=}" > "' +
        home +
        '/gen";; crewmill.session=*) echo "${word#*=}" > "' +
        home +
        '/label";; esac; done;;',
      ' container) case "$4" in *Mounts*) cat "' +
        home +
        '/label" "' +
        home +
        '/gen" > /dev/null; echo "' +
        'e'.repeat(64) +
        '"; echo "' +
        'a'.repeat(64) +
        '"; echo "' +
        cwd +
        '"; cat "' +
        home +
        '/label" "' +
        home +
        '/gen"; echo false; label=$(cat "' +
        home +
        '/label"); gen=$(cat "' +
        home +
        '/gen"); echo \'[{"Source":"' +
        cwd +
        '","Destination":"' +
        cwd +
        '","Type":"bind","RW":true},{"Source":"' +
        home +
        '/container-scratch/session-\'"$label-$gen"\'/files","Destination":"' +
        home +
        '/scratch","Type":"bind","RW":true,"Options":["nosuid","nodev","noexec"]}]\';exit;; esac; if [ "$2" = exists ]; then exit 1; fi; echo "' +
        'e'.repeat(64) +
        '\n' +
        'a'.repeat(64) +
        '\n' +
        cwd +
        '";;',
      ' exec) case "$*" in *fake-session-only*) exit 8;; *"/usr/bin/env -i "*"container-claude.ts"*) :;; *) exit 7;; esac; test "$CLAUDE_CODE_OAUTH_TOKEN" = fake-session-only || exit 9; echo authenticated >> "' +
        pidLog +
        '"; trap "" TERM; while :; do sleep 1; done;;',
      'esac',
    ].join('\n'),
    { mode: 0o700 },
  );
  vi.stubEnv('PATH', bin + ':' + process.env.PATH);
  const { key, manifest, save } = signedRelease(home);
  save(manifest);
  const approved = verifiedContainerPolicy(home, key, 'r1');
  const directory = join(home, 'secrets');
  mkdirSync(directory, { mode: 0o700 });
  const secret = join(home, 'secrets', 'claude-token');
  const egress = join(home, 'claude-egress');
  mkdirSync(egress, { mode: 0o700 });
  // Bind relative to the socket directory to fit the Unix path limit.
  execFileSync(
    process.execPath,
    [
      '-e',
      "require('node:net').createServer().listen('connect.sock',()=>process.exit(0))",
    ],
    { cwd: egress },
  );
  const guest = () => handler(home, 100, 50, undefined, approved);
  const turn = { session: 'mine', n: 1 };
  const folder = join(home, 'sessions', 'mine', 'turns', '1');
  const stdin = join(folder, 'prompt');
  const launch = {
    ...turn,
    folder,
    cwd,
    stdin,
    files: [{ path: stdin, text: 'fixture' }],
    provider: 'claude',
    command: 'claude',
    args: ['exec', '-o', join(folder, 'last-message.txt'), '-'],
    variables: {
      CREWMILL_SESSION_ID: turn.session,
      CREWMILL_RELAY_TOKEN: 'fixture',
    },
    turnVariables: {},
  };
  const start = { version: 1, op: 'start', launch } as const;
  const signals = () => readFileSync(pidLog, 'utf8').split('\n');
  const stop = (signal: 'SIGTERM' | 'SIGKILL') =>
    guest()({ version: 1, op: 'signal', turn, signal });
  expect(handler(home, 100, 50, undefined, policy)(start)).toEqual({
    error: 'missing signed container release',
  });
  expect(signals()).not.toContain('exec');
  const codex = { ...launch, provider: 'codex', command: 'codex' };
  expect(() => prepareContainer(home, approved, codex)).toThrow(
    /public or open-source/,
  );
  expect(() =>
    prepareContainer(
      home,
      {
        ...approved,
        trustedTurn: { ...manifest.trustedTurn, visibility: 'private' },
      },
      codex,
    ),
  ).toThrow(/private repositories are not built yet/);
  expect(() =>
    prepareContainer(home, approved, {
      ...launch,
      session: 'another',
      variables: { ...launch.variables, CREWMILL_SESSION_ID: 'another' },
    }),
  ).toThrow(/factory approval/);
  expect(() => prepareContainer(home, approved, launch)).toThrow(
    /claude setup-token/,
  );
  const prepare = () => prepareContainer(home, approved, launch);
  const noEngine = vi.fn(() => {
    throw Error('unexpected engine call');
  });
  expect(() =>
    prepareContainer(
      home,
      { ...approved, release: undefined },
      launch,
      noEngine,
    ),
  ).toThrow(/missing signed container release/);
  expect(() =>
    prepareContainer(
      home,
      { ...approved, apiRehearsal: true },
      launch,
      noEngine,
    ),
  ).toThrow(/missing signed factory session/);
  expect(noEngine).not.toHaveBeenCalled();
  for (const change of [{ base: 'b'.repeat(40) }, { project: 'another' }]) {
    const updated = { ...manifest.trustedTurn, ...change };
    save({ ...manifest, trustedTurn: updated });
    expect(prepare).toThrow(/release changed/);
    expect(() =>
      prepareContainer(home, verifiedContainerPolicy(home, key, 'r1'), launch),
    ).toThrow(/factory approval/);
  }
  save(manifest);
  const loginFailure = () => expect(prepare).toThrow(/claude setup-token/);
  for (const value of ['', '   ', 'two words', '  padded', 'bad\0login']) {
    writeFileSync(secret, value, { mode: 0o600 });
    loginFailure();
  }
  writeFileSync(secret, 'fake-session-only', { mode: 0o600 });
  chmodSync(secret, 0o644);
  loginFailure();
  chmodSync(secret, 0o600);
  linkSync(secret, secret + '.alias');
  loginFailure();
  rmSync(secret + '.alias');
  renameSync(secret, secret + '.real');
  symlinkSync(secret + '.real', secret);
  loginFailure();
  rmSync(secret);
  renameSync(secret + '.real', secret);
  const refusedSocket = () => expect(prepare).toThrow(/egress socket/);
  for (const [dir, refuse] of [
    [directory, loginFailure],
    [egress, refusedSocket],
  ] as const) {
    chmodSync(dir, 0o755);
    refuse();
    chmodSync(dir, 0o700);
    renameSync(dir, dir + '.real');
    symlinkSync(dir + '.real', dir);
    refuse();
    rmSync(dir);
    renameSync(dir + '.real', dir);
  }
  const socket = join(egress, 'connect.sock');
  renameSync(socket, join(home, 'saved.sock'));
  refusedSocket();
  symlinkSync(join(home, 'saved.sock'), socket);
  refusedSocket();
  rmSync(socket);
  renameSync(join(home, 'saved.sock'), socket);
  writeFileSync(join(egress, 'extra'), 'fixture');
  refusedSocket();
  rmSync(join(egress, 'extra'));
  const result = guest()(start) as { pid: number };
  try {
    await vi.waitFor(() => expect(signals()).toContain('authenticated'));
    expect(signals()).not.toContain('fake-session-only');
    expect(guest()(start)).toMatchObject({ pid: result.pid, running: true });
    expect(signals().filter((x) => x === 'exec')).toHaveLength(1);
    stop('SIGTERM');
    expect(signals()).not.toContain('stop');
  } finally {
    stop('SIGKILL');
  }
  expect(signals().filter((x) => x === 'stop')).toHaveLength(1);
  const poll = () =>
    guest()({ version: 1, op: 'poll', turn, output: 0, stderr: 0 });
  await vi.waitFor(() => expect(poll()).toMatchObject({ running: false }));
  expect(signals().filter((x) => x === 'stop')).toHaveLength(1);
  const second = join(home, 'sessions', 'mine', 'turns', '2');
  writeFileSync(
    engine,
    readFileSync(engine, 'utf8').replace(/ exec\).*;;/, ' exec) exit 0;;'),
  );
  const prompt = join(second, 'prompt');
  const next = {
    ...launch,
    n: 2,
    folder: second,
    stdin: prompt,
    files: [{ path: prompt, text: 'fixture' }],
    args: ['exec', '-o', join(second, 'last-message.txt'), '-'],
  };
  const metadata = join(home, 'sessions', turn.session, 'container.json');
  const stored = readFileSync(metadata, 'utf8');
  expect(stored).not.toContain('fake-session-only');
  writeFileSync(
    metadata,
    JSON.stringify({ ...JSON.parse(stored), subscription: false }),
  );
  expect(() => prepareContainer(home, approved, next)).toThrow(/image changed/);
  writeFileSync(metadata, stored);
  const resume = () => prepareContainer(home, approved, next);
  save({ ...manifest, image: 'sha256:' + 'b'.repeat(64) });
  const changed = { ...approved, image: policy.image };
  const inspect: Runner = (_, args) => ({
    code: 0,
    stdout: args[0] === 'info' ? 'linux true' : 'b'.repeat(64),
    stderr: '',
  });
  expect(() => prepareContainer(home, changed, next, inspect)).toThrow(
    /release changed/,
  );
  save({ ...manifest, expires: '2000-01-01' });
  expect(resume).toThrow(/expired/);
  writeFileSync(join(home, 'containers.json'), '{}');
  expect(resume).toThrow(/signature/);
  save(manifest);
  guest()({ ...start, launch: next });
  await vi.waitFor(() =>
    expect(
      guest()({
        version: 1,
        op: 'poll',
        turn: { ...turn, n: 2 },
        output: 0,
        stderr: 0,
      }),
    ).toMatchObject({ running: false }),
  );
  expect(signals().filter((x) => x === 'stop')).toHaveLength(2);
  const third = join(home, 'sessions', 'mine', 'turns', '3');
  const input = join(third, 'prompt');
  writeFileSync(
    engine,
    readFileSync(engine, 'utf8').replace(
      'case "$1" in',
      'case "$1" in\n start|stop) exit 1;;',
    ),
  );
  expect(() =>
    guest()({
      ...start,
      launch: {
        ...next,
        n: 3,
        folder: third,
        stdin: input,
        files: [{ path: input, text: 'fixture' }],
      },
    }),
  ).toThrow(/stop failed/);
  expect(existsSync(join(third, 'pid'))).toBe(false);
  expect(existsSync(join(home, 'sessions', 'mine', 'pending'))).toBe(false);
});

it('validates an uninterrupted full guest object ID before referring to upstream', () => {
  const home = realpathSync(testTempDir('head-'));
  const record = { branch: 'refs/heads/one', head: 'a'.repeat(40) };
  const run = vi.fn();
  for (const stdout of [
    '',
    'HEAD\n',
    'c'.repeat(39) + '\n',
    'd'.repeat(40) + '\ntrailer',
    'e'.repeat(41) + '\n',
  ]) {
    expect(() => reportedHead({ code: 0, stdout, stderr: '' })).toThrow();
    expect(() => publication(home, 'factory', record, stdout, run)).toThrow();
  }
  expect(run).not.toHaveBeenCalled();
  const stdout = 'b'.repeat(40) + '\n';
  expect(() => reportedHead({ code: 124, stdout, stderr: '' })).toThrow();
  expect(() => reportedHead({ code: 0, stdout, stderr: 'late' })).toThrow();
  expect(reportedHead({ code: 0, stdout, stderr: '' })).toBe('b'.repeat(40));
});

it('ignores a matching leader in a guest PID namespace or one that vanished', () => {
  const marker = '/sessions/one/';
  const candidates = vi.fn(() => [100, 101, 102]);
  const namespace = (id: string) => {
    if (id === '102') throw Error('exited');
    return id === '101' ? 'pid:[2]' : 'pid:[1]';
  };
  expect(hostLeaders(marker, candidates, namespace)).toEqual([100]);
  expect(candidates).toHaveBeenCalledWith(marker);
  expect(() =>
    hostLeaders(marker, candidates, () => {
      throw Error('unreadable host namespace');
    }),
  ).toThrow('unreadable host namespace');
});
it('cleans up read-only guest directories without following a sibling link', () => {
  const home = realpathSync(testTempDir('guest-permissions-'));
  const tree = join(home, 'tree');
  const peer = join(home, 'peer');
  mkdirSync(tree);
  mkdirSync(peer, { mode: 0o700 });
  const before = lstatSync(peer).mode;
  writeFileSync(join(peer, 'data'), 'retained');
  symlinkSync(peer, join(tree, 'link'));
  const deep = join(tree, 'cache');
  mkdirSync(deep);
  writeFileSync(join(deep, 'object'), 'object');
  chmodSync(deep, 0);
  chmodSync(tree, 0o500);
  const uid = process.getuid!();
  const foreign = vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
  expect(() => removeGuestDirectory(tree)).toThrow(/foreign guest directory/);
  expect(lstatSync(tree).mode & 0o777).toBe(0o500);
  foreign.mockRestore();
  removeGuestDirectory(tree);
  expect(existsSync(tree)).toBe(false);
  expect(lstatSync(peer).mode).toEqual(before);
  expect(readFileSync(join(peer, 'data'), 'utf8')).toBe('retained');
});

function signedRelease(home: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const key = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const manifest = {
    build: 'r1',
    proxy: 'claude-subscription-v1',
    trustedTurn: {
      session: 'mine',
      project: 'factory',
      base: 'a'.repeat(40),
      visibility: 'public',
    },
    image: policy.image,
    expires: new Date(Date.now() + 60000).toISOString(),
  };
  const save = (data: object) => {
    const bytes = Buffer.from(JSON.stringify(data));
    writeFileSync(join(home, 'containers.json'), bytes);
    writeFileSync(join(home, 'containers.sig'), sign(null, bytes, privateKey));
  };
  return { key, manifest, save };
}

it('admits only a signed, current release matching the exact local image and runner', () => {
  const home = testTempDir('signed-container-');
  const { key, manifest, save } = signedRelease(home);
  save(manifest);
  const verify = (image = policy.image) =>
    verifiedContainerPolicy(home, key, 'r1', (_, args) => ({
      code: 0,
      stdout: args[0] === 'info' ? 'linux true' : image.slice(7),
      stderr: '',
    }));
  expect(verify()).toEqual({
    ...policy,
    trustedTurn: manifest.trustedTurn,
    release: { publicKey: key, build: 'r1' },
  });
  expect(() => verify('sha256:' + 'b'.repeat(64))).toThrow(
    /local container image/,
  );
  writeFileSync(join(home, 'containers.json'), '{}');
  expect(() => verify()).toThrow(/signature/);
  for (const change of [
    { build: 'r2' },
    { proxy: null },
    { proxy: 'codex-responses-v1' },
    { trustedTurn: undefined },
    ...['session', 'project', 'base', 'visibility'].flatMap((key) =>
      [undefined, 1, ''].map((value) => ({
        trustedTurn: { ...manifest.trustedTurn, [key]: value },
      })),
    ),
    { expires: '2000-01-01' },
  ]) {
    save({ ...manifest, ...change });
    expect(() => verify()).toThrow(/release/);
  }
});

it('rejects a tag resolving to another image before starting the Git inspector', () => {
  const seen: string[] = [];
  expect(() =>
    inspectGit(policy, '/worktrees/one', ['status'], (_, args) => {
      seen.push(args[0]!);
      return {
        code: 0,
        stdout: args[0] === 'info' ? 'linux true' : 'b'.repeat(64),
        stderr: '',
      };
    }),
  ).toThrow(/local container image/);
  expect(seen).toEqual(['info', 'image']);
});

it('starts a scripted Claude with just the subscription for its turn', () => {
  const bin = testTempDir('scripted-provider-');
  writeFileSync(
    join(bin, 'claude'),
    [
      '#!/bin/sh',
      'test "$CLAUDE_CODE_OAUTH_TOKEN" = "$1" || exit 2',
      'test -n "$HTTPS_PROXY" || exit 3',
      'test -z "${ANTHROPIC_API_KEY+x}${OPENAI_API_KEY+x}${ANTHROPIC_AUTH_TOKEN+x}" || exit 4',
      'printf "%s" "scripted-"',
      'printf "%s" "${1#scripted-}"',
      'echo ready',
      'while IFS= read -r line; do printf "%s\\n" "$line"; done',
      'echo "$CLAUDE_CODE_OAUTH_TOKEN" >&2',
    ].join('\n'),
    { mode: 0o700 },
  );
  const wrapper = join(process.cwd(), 'scripts/factory/container-claude.ts');
  const refuse = (args: string[], env: NodeJS.ProcessEnv) =>
    spawnSync(process.execPath, [wrapper, ...args], {
      cwd: bin,
      env,
      encoding: 'utf8',
    }).stderr;
  expect(refuse(['--'], {})).toContain('claude setup-token');
  for (const item of ['PATHx', 'ANTHROPIC_API_KEY=unused'])
    expect(
      refuse([item, '--'], { CLAUDE_CODE_OAUTH_TOKEN: 'fixture' }),
    ).toContain('unexpected session variable');
  const block = reminderBlock(
    '## Reviewed role reminders\n- backend 2099-01-01 Check both sides of a rename.',
    'backend',
    new Date('2027-01-01T00:00:00Z'),
  );
  expect(block).toContain('Check both sides');
  const initial = {
    role: 'backend-a',
    workspace: 'wks_aabb',
    entry: { provider: 'claude' },
    prompt: 'Read the area notes.\n\n' + block,
  };
  const prompt = paseoRunArgs(initial).at(-1);
  expect(prompt).toBe(initial.prompt);
  for (const fake of ['scripted-one', 'scripted-two']) {
    const result = spawnSync(
      process.execPath,
      [wrapper, 'PATH=' + bin, '--', fake],
      {
        cwd: bin,
        input: fake === 'scripted-one' ? '' : prompt + '\n',
        encoding: 'utf8',
        env: {
          CLAUDE_CODE_OAUTH_TOKEN: fake,
          ANTHROPIC_API_KEY: 'unused',
          OPENAI_API_KEY: 'unused',
          ANTHROPIC_AUTH_TOKEN: 'unused',
        },
      },
    );
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('[redacted]\n');
    if (fake === 'scripted-one')
      expect(result.stdout).toBe('[redacted]ready\n');
    else
      expect(result.stdout).toBe('[redacted]ready\n' + initial.prompt + '\n');
  }
});
