import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { hookDirectory, commitEnvironment } from '../commit-identity.ts';
import { onboardingSpec } from '../init.ts';
import { operationsPath, commitOperations } from '../project-operations.ts';

test('session commits and push checks follow a fresh clone despite global defaults', () => {
  const root = testTempDir('session-git-');
  const repo = 'example/widgets';
  const identity = {
    name: 'Example Seat',
    email: 'seat@users.noreply.github.com',
  };
  const other = 'other@example.invalid';
  const global = join(root, 'global');
  const bare = join(root, 'remote.git');
  const clone = join(root, 'clone');
  const git = (
    cwd: string,
    args: string[],
    extra: NodeJS.ProcessEnv = {},
    status = 0,
  ) => {
    const result = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: root,
        GIT_CONFIG_GLOBAL: global,
        GIT_CONFIG_NOSYSTEM: '1',
        ...extra,
      },
    });
    expect(result.status, result.stderr).toBe(status);
    return (status ? result.stderr : result.stdout).trim();
  };
  git(root, ['config', '--global', 'user.name', 'Other']);
  git(root, ['config', '--global', 'user.email', other]);
  git(root, ['init', '-b', 'main', 'seed']);
  const seed = join(root, 'seed');
  git(seed, ['commit', '--allow-empty', '-m', 'Existing base']);
  git(root, ['clone', '--bare', seed, bare]);
  const previous = process.env.FACTORY_INSTALLATION_HOME;
  try {
    process.env.FACTORY_INSTALLATION_HOME = root;
    expect(onboardingSpec(repo, clone, 'Start').env).toBeUndefined();
    commitOperations(operationsPath(root, repo), { commitIdentity: identity });
    const env = onboardingSpec(repo, clone, 'Start').env!;
    expect(env).toEqual(commitEnvironment(identity));
    git(root, ['clone', bare, clone], env);
    const run = (...args: string[]) => git(clone, args, env);
    run('switch', '-c', 'topic');
    run('commit', '--allow-empty', '-m', 'Work');
    const ident = `${identity.name} <${identity.email}>`;
    expect(run('log', '-1', '--format=%an <%ae> %cn <%ce>')).toBe(
      ident + ' ' + ident,
    );
    git(clone, ['commit', '--allow-empty', '-m', 'Queue'], {
      ...env,
      GIT_AUTHOR_EMAIL: '12+mergify[bot]@users.noreply.github.com',
      GIT_COMMITTER_EMAIL: 'commit-signer@mergify.com',
    });
    run('push', 'origin', 'topic');
    expect(git(bare, ['rev-parse', 'topic'])).toBe(run('rev-parse', 'HEAD'));
    // An existing topic can have a newer legacy base after a rebase.
    git(seed, ['commit', '--allow-empty', '-m', 'Older contributor']);
    git(seed, ['push', bare, 'main']);
    run('fetch', 'origin');
    run('commit', '--allow-empty', '-m', 'Rebased work');
    run('rebase', '--onto', 'origin/main', 'origin/topic');
    run('push', '--force-with-lease', 'origin', 'topic');
    expect(git(bare, ['rev-parse', 'topic'])).toBe(run('rev-parse', 'HEAD'));

    const missing = 'f'.repeat(40);
    const update =
      'refs/heads/topic ' +
      missing +
      ' refs/heads/topic ' +
      run('rev-parse', 'HEAD');
    for (const input of [update, update + ' extra', 'malformed']) {
      const hook = spawnSync(
        join(hookDirectory, 'pre-push'),
        ['origin', bare],
        {
          cwd: clone,
          input: input + '\n',
          encoding: 'utf8',
          env: { PATH: process.env.PATH, HOME: root, ...env },
        },
      );
      expect(hook.status).toBe(1);
      expect(hook.stderr).toContain('Cannot verify commit identities');
      expect(hook.stderr).not.toContain(other);
    }
    run('push', 'origin', 'HEAD:refs/heads/disposable');
    run('push', 'origin', '--delete', 'disposable');
    git(
      bare,
      ['show-ref', '--verify', '--quiet', 'refs/heads/disposable'],
      {},
      1,
    );

    for (const field of ['AUTHOR', 'COMMITTER']) {
      git(clone, ['commit', '--allow-empty', '-m', 'Wrong'], {
        ...env,
        ['GIT_' + field + '_EMAIL']: other,
      });
      const bad = run('rev-parse', 'HEAD');
      run('commit', '--allow-empty', '-m', 'Later');
      const output = git(clone, ['push', 'origin', 'topic'], env, 1);
      expect(output).toContain(bad);
      expect(output).toContain('--reset-author');
      expect(output).not.toContain(other);
      git(bare, ['cat-file', '-e', bad], {}, 1);
      run('switch', '--detach', 'origin/topic');
      run('branch', '-f', 'topic', 'HEAD');
      run('switch', 'topic');
    }
  } finally {
    if (previous === undefined) delete process.env.FACTORY_INSTALLATION_HOME;
    else process.env.FACTORY_INSTALLATION_HOME = previous;
  }
});
