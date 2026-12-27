// Run in a dedicated process: readers hold the lock only for refresh.
// The hook takes it again for the upstream push on behalf of this process,
// which releases it once receive-pack has finished its local ref update.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  writeSync,
  readdirSync,
  rmSync,
  renameSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LockBusyError,
  processStart,
  releaseHeldBy,
  withLock,
} from '../lock.ts';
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
const lock = join(dir, 'relay.lock');
const hooks = join(dir, 'hooks');
// A killed receiver may leave a .lock file behind. Every service registers
// its detached process group while holding relay.lock. A child in a group
// may outlive its leader, so even a dead leader's group prevents recovery.
const users = join(dir, 'services');
const user = join(users, String(process.pid));
function registerService() {
  mkdirSync(users, { recursive: true, mode: 0o700 });
  let busy = false;
  for (const name of readdirSync(users)) {
    if (!/^[1-9][0-9]*$/.test(name)) throw Error('invalid git service owner');
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      process.kill(-pid, 0);
      busy = true;
    } catch (error) {
      // A service always runs as the relay user. A group we cannot signal
      // belongs to a different user who has since been assigned the PID.
      const { code } = error as NodeJS.ErrnoException;
      if (code !== 'ESRCH' && code !== 'EPERM') throw error;
      rmSync(join(users, name), { force: true });
    }
  }
  if (!busy) {
    // Never walk the product checkout. Only this private bare repository
    // can carry locks left by an interrupted relay transaction.
    for (const name of [
      'HEAD.lock',
      'config.lock',
      'packed-refs.lock',
      'shallow.lock',
      'FETCH_HEAD.lock',
    ])
      rmSync(join(dir, name), { force: true });
    const refs = join(dir, 'refs');
    if (statSync(refs, { throwIfNoEntry: false }))
      for (const entry of readdirSync(refs, {
        recursive: true,
        withFileTypes: true,
      })) {
        if (entry.isFile() && entry.name.endsWith('.lock'))
          rmSync(join(entry.parentPath, entry.name), { force: true });
      }
  }
  writeFileSync(user, '', { mode: 0o600 });
}
let failure = 'preparation failed';
try {
  withLock(
    lock,
    () => {
      registerService();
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
      const alternates = join(dir, 'objects/info/alternates');
      const last = statSync(stamp, { throwIfNoEntry: false })?.mtimeMs;
      if (last === undefined || Date.now() - last >= 30_000) {
        // Record a failed attempt too. A broken upstream must never cause a
        // burst of refreshes or make the next caller silently use stale refs.
        writeWhole(stamp, 'pending');
        failure = 'upstream refresh failed';
        // Borrow only to negotiate the first fetch. The checkout can prune a
        // pull head that is still the parent of a ref in the relay repository.
        if (last === undefined) writeFileSync(alternates, objects + '\n');
        bare(
          'fetch',
          '--quiet',
          '--no-auto-maintenance',
          // Prune in advance of creation: one atomic transaction cannot
          // replace a branch with a nested name or the other way around.
          '--prune',
          '--no-tags',
          '--',
          'origin',
          '+refs/heads/*:refs/heads/*',
          '+refs/pull/*/head:refs/pull/*/head',
        );
        if (statSync(alternates, { throwIfNoEntry: false })) {
          bare('repack', '-a', '-d');
          rmSync(alternates);
        }
        writeWhole(stamp, 'ready');
      } else if (readFileSync(stamp, 'utf8') !== 'ready') {
        failure = 'previous refresh failed';
        throw Error(failure);
      }
      failure = 'policy setup failed';
      mkdirSync(hooks, { recursive: true });
      const hook = join(hooks, 'pre-receive');
      const policy = fileURLToPath(new URL('./git-policy.ts', import.meta.url));
      writeFileSync(
        hook + '.next',
        '#!/bin/sh\nexec ' +
          quote(process.execPath) +
          ' --experimental-strip-types ' +
          quote(policy) +
          ' 2>/dev/null\n',
        { mode: 0o700 },
      );
      renameSync(hook + '.next', hook);
    },
    { timeoutMs: 60_000 },
  );
} catch (error) {
  rmSync(user, { force: true });
  console.error(error instanceof LockBusyError ? 'repository busy' : failure);
  process.exit(1);
}

const owner = { pid: process.pid, start: processStart(process.pid) };
const outcome = join(dir, 'result-' + process.pid);
rmSync(outcome, { force: true });
try {
  // The parent forwards this header before the first Git packet.
  writeSync(1, '{"connected":true}\n');
  const result = spawnSync(
    'git',
    [
      '-c',
      'core.hooksPath=' + hooks,
      '-c',
      'receive.fsckObjects=true',
      '-c',
      'gc.auto=0',
      service.slice(4),
      dir,
    ],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        CREWMILL_RECEIVER: String(owner.pid),
        CREWMILL_RESULT: outcome,
        CREWMILL_CHECKOUT: checkout,
      },
    },
  );
  process.exitCode = result.status ?? 1;
  if (process.exitCode !== 0) console.error('pack service failed');
  else if (statSync(outcome, { throwIfNoEntry: false }))
    console.error(readFileSync(outcome, 'utf8'));
} finally {
  rmSync(user, { force: true });
  releaseHeldBy(lock, owner);
  rmSync(outcome, { force: true });
}
