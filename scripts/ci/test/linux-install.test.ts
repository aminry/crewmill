// The stand-in ssh of the Linux install check (scripts/ci/linux-install.ts):
// git reaches `git@github.com:<owner>/<repo>.git` in bare repositories of a
// local folder, and nothing else.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { githubSsh } from '../linux-install.ts';

const env = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Factory test',
  GIT_AUTHOR_EMAIL: 'factory-test@example.invalid',
  GIT_COMMITTER_NAME: 'Factory test',
  GIT_COMMITTER_EMAIL: 'factory-test@example.invalid',
};

function world() {
  const root = testTempDir('github-ssh-');
  const github = join(root, 'github');
  const bare = join(github, 'acme/shop.git');
  mkdirSync(bare, { recursive: true });
  execFileSync(
    'git',
    ['init', '--quiet', '--bare', '--initial-branch=main', bare],
    { env },
  );
  const work = join(root, 'work');
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', work], {
    env,
  });
  writeFileSync(join(work, 'file'), 'one\n');
  execFileSync('git', ['-C', work, 'add', 'file'], { env });
  execFileSync('git', ['-C', work, 'commit', '--quiet', '-m', 'one'], { env });
  execFileSync('git', ['-C', work, 'push', '--quiet', bare, 'main'], { env });
  const ssh = join(root, 'github-ssh');
  standIn(ssh, githubSsh(github));
  const git = (cwd: string, ...args: string[]) =>
    spawnSync('git', ['-c', `core.sshCommand=${ssh}`, ...args], {
      cwd,
      env,
      encoding: 'utf8',
    });
  return { root, ssh, git };
}

test('git clones, fetches and pushes git@github.com: repositories from the local folder', () => {
  const { root, git } = world();
  const clone = git(
    root,
    'clone',
    '--quiet',
    'git@github.com:acme/shop.git',
    'shop',
  );
  expect([clone.status, clone.stderr]).toEqual([0, '']);
  const shop = join(root, 'shop');
  // The stored origin stays GitHub's, as setup's installation step reads it.
  expect(git(shop, 'remote', 'get-url', 'origin').stdout.trim()).toBe(
    'git@github.com:acme/shop.git',
  );
  writeFileSync(join(shop, 'file'), 'two\n');
  expect(git(shop, 'commit', '--quiet', '-am', 'two').status).toBe(0);
  expect(git(shop, 'push', '--quiet', 'origin', 'HEAD:main').status).toBe(0);
  const again = join(root, 'again');
  expect(
    git(root, 'clone', '--quiet', 'git@github.com:acme/shop.git', again).status,
  ).toBe(0);
  expect(git(again, 'log', '--format=%s', '-1').stdout.trim()).toBe('two');
});

test('it serves no other host, no other command and no missing repository', () => {
  const { root, ssh, git } = world();
  const run = (...args: string[]) =>
    spawnSync(ssh, args, { cwd: root, env, encoding: 'utf8' });
  expect(run('git@example.com', "git-upload-pack 'acme/shop.git'").status).toBe(
    255,
  );
  expect(run('git@github.com', 'cat /etc/passwd').status).toBe(255);
  // Only git's program on one repository of the folder: nothing after it runs.
  const marker = join(root, 'ran');
  for (const command of [
    `git-upload-pack ''; touch ${marker}; '`,
    `git-upload-pack 'acme/shop.git'; touch ${marker}`,
    "git-upload-pack '../github/acme/shop.git'",
    `git-upload-pack '${root}'`,
  ])
    expect(run('git@github.com', command).status).toBe(255);
  expect(existsSync(marker)).toBe(false);
  expect(run('-G', 'git@github.com').status).toBe(0);
  expect(
    git(root, 'clone', '--quiet', 'git@github.com:acme/other.git', 'other')
      .status,
  ).not.toBe(0);
});
