// Run in a dedicated process: the lock covers refresh, advertisement, the
// upstream push and receive-pack's own ref transaction, across relay restarts.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withLock } from '../lock.ts';
import { writeWhole } from '../runtime/standalone/store.ts';

const [service, dir] = process.argv.slice(2);
if (!dir || (service !== 'git-upload-pack' && service !== 'git-receive-pack'))
  throw Error('invalid git service');
const checkout = process.cwd();
const fresh = !statSync(join(dir, 'HEAD'), { throwIfNoEntry: false });
const base = fresh ? (await import('../project.ts')).PRODUCT.base : undefined;
const git = (...args: string[]) =>
  execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
const quote = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'";

mkdirSync(dir, { recursive: true, mode: 0o700 });
withLock(
  join(dir, 'relay.lock'),
  () => {
    const origin = git('remote', 'get-url', 'origin');
    const push = git('remote', 'get-url', '--push', 'origin');
    const objects = git(
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'objects',
    );
    const bare = (...args: string[]) => git('--git-dir', dir, ...args);
    const stamp = join(dir, 'last-fetch');
    if (base && !statSync(join(dir, 'HEAD'), { throwIfNoEntry: false })) {
      git('init', '--bare', '--initial-branch', base, dir);
    }
    bare('config', 'remote.origin.url', origin);
    bare('config', 'remote.origin.pushurl', push);
    writeFileSync(join(dir, 'objects/info/alternates'), objects + '\n');
    const last = statSync(stamp, { throwIfNoEntry: false })?.mtimeMs;
    if (last === undefined || Date.now() - last >= 30_000) {
      // Record a failed attempt too. A broken upstream must never cause a
      // burst of refreshes or make the next caller silently use stale refs.
      writeWhole(stamp, 'pending');
      bare(
        'fetch',
        '--atomic',
        '--prune',
        '--no-tags',
        '--',
        'origin',
        '+refs/heads/*:refs/heads/*',
        '+refs/pull/*/head:refs/pull/*/head',
      );
      writeWhole(stamp, 'ready');
    } else if (readFileSync(stamp, 'utf8') !== 'ready')
      throw Error('previous git refresh failed');
    const hooks = join(dir, 'hooks');
    mkdirSync(hooks, { recursive: true });
    const hook = join(hooks, 'pre-receive');
    const policy = fileURLToPath(new URL('./git-policy.ts', import.meta.url));
    writeFileSync(
      hook,
      '#!/bin/sh\nexec ' +
        quote(process.execPath) +
        ' --experimental-strip-types ' +
        quote(policy) +
        '\n',
      { mode: 0o700 },
    );
    const result = spawnSync(
      'git',
      [
        '-c',
        'core.hooksPath=' + hooks,
        '-c',
        'receive.fsckObjects=true',
        service.slice(4),
        dir,
      ],
      {
        stdio: 'inherit',
        env: { ...process.env, CREWMILL_CHECKOUT: checkout },
      },
    );
    process.exitCode = result.status ?? 1;
  },
  { timeoutMs: 60_000 },
);
