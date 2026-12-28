import {
  prepareContainer,
  stopContainer,
  retireContainers,
} from '../runner-container.ts';
import type { TurnLaunch } from '../runtime/standalone/turn-host.ts';
import { it, expect, vi } from 'vitest';
import { realpathSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { testTempDir } from '../../testing/temp-dir.ts';
import { handler } from '../runner-daemon.ts';
import { workspaceGit, removeFolder } from '../runner-folders.ts';
import { worktreeIdentity } from '../worktree-evidence.ts';
import type { Runner } from '../runner.ts';

it('refuses container configuration before the native runner can take a turn', () => {
  const home = testTempDir('container-refusal-');
  const native = handler(home);
  expect(native({ op: 'hello', version: 1 })).toMatchObject({
    version: 1,
  });
  writeFileSync(join(home, 'containers.json'), '{}');
  expect(() =>
    native({ op: 'start', version: 1, launch: {} as never }),
  ).toThrow(/verified image digest/);
  expect(() => handler(home)).toThrow(
    /verified image digest.*working session proxy.*real provider/,
  );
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
      true,
    );
    expect(result.code, result.stderr).toBe(0);
    expect(git(tree(branch), 'remote', 'get-url', 'origin')).toBe(
      'crewmill::factory',
    );
    expect(git(tree(branch), 'worktree', 'list', '--porcelain')).not.toContain(
      tree(branch === 'one' ? 'two' : 'one'),
    );
  }
  const path = tree('one');
  const run: Runner = () => ({
    code: 0,
    stdout: 'n' + process.cwd() + '\n',
    stderr: '',
  });
  const retire = () => {
    const listing = workspaceGit(
      home,
      repo,
      ['worktree', 'list', '--porcelain'],
      undefined,
      true,
    );
    expect(listing.code).toBe(0);
    const expected = worktreeIdentity(listing.stdout, repo, path);
    expect(expected).toMatchObject({ branch: 'refs/heads/one' });
    return removeFolder(
      home,
      { path, repository: repo, expected },
      [],
      run,
      true,
    );
  };
  writeFileSync(join(path, 'edit'), 'work');
  expect(retire()).toEqual({ removed: false, dirty: true });
  git(path, 'add', 'edit');
  commit(path);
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
  expect(retire()).toEqual({ removed: true });
  expect(existsSync(path)).toBe(false);
  expect(existsSync(tree('two'))).toBe(true);
});

it('adopts a recorded turn, fences other sessions and resumes with a new grant', () => {
  const home = realpathSync(testTempDir('podman-'));
  const cwd = join(home, 'worktrees', 'one');
  const common = join(home, 'private', 'one', 'checkout', '.git');
  const session = 'one';
  mkdirSync(common, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(home, 'sessions', session), { recursive: true });
  writeFileSync(
    join(cwd, '.git'),
    'gitdir: ' + join(common, 'worktrees', 'one'),
  );
  const digest = 'a'.repeat(64);
  const image = 'sha256:' + digest;
  const id = 'b'.repeat(64);
  const calls: string[][] = [];
  const run: Runner = (cmd, words) => {
    expect(cmd).toBe('podman');
    calls.push(words);
    const code = words[1] === 'exists' ? 1 : 0;
    const stdout =
      words[0] === 'info'
        ? 'linux true'
        : words[1] === 'inspect'
          ? [id, digest, cwd].join(' ')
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
        UNLISTED: 'outside',
      },
      turnVariables: { OTHER: 'outside' },
    };
  };
  const uid = vi.spyOn(process, 'getuid').mockReturnValue(501);
  try {
    const start = () => prepareContainer(home, { image }, turn(1), run);
    const first = start();
    expect(first.command).toBe('podman');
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
    expect(create.filter((x) => x.startsWith(home + ':'))).toHaveLength(0);
    expect(
      create.filter((x) => x.endsWith(':rw') || x.endsWith(':ro')),
    ).toEqual([
      cwd + ':' + cwd + ':rw',
      common + ':' + common + ':rw',
      home + '/forward:' + home + '/forward:ro',
      home + '/sessions/one/exchange:' + home + '/shared:rw',
    ]);
    expect(() => start()).toThrow(/still active/);
    expect(() => retireContainers(home, cwd, run)).toThrow(/in use/);
    stopContainer(home, session, 1, run);
    expect(() =>
      prepareContainer(
        home,
        { image: 'sha256:' + 'c'.repeat(64) },
        turn(2),
        run,
      ),
    ).toThrow(/image changed/);
    const second = prepareContainer(home, { image }, turn(2), run);
    expect(second.env.CREWMILL_RELAY_TOKEN).toBe('grant-2');
    expect(second.args).toContain(id);
    stopContainer(home, session, 1, run);
    stopContainer(home, session, 2, run);
    retireContainers(home, cwd, run);
    expect(calls.filter((a) => a[0] === 'create')).toHaveLength(1);
    expect(calls.filter((a) => a[0] === 'stop')).toHaveLength(2);
    expect(calls.at(-1)).toEqual(['rm', '--ignore', id]);
  } finally {
    uid.mockRestore();
  }
});
