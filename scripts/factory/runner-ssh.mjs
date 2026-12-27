// The dedicated account's authorized_keys forced command. This file is
// copied once by the operator, before the first release exists. Never
// evaluate SSH_ORIGINAL_COMMAND, even during the first installation.
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';

import { Buffer } from 'node:buffer';
import console from 'node:console';
import { setTimeout } from 'node:timers';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  readdirSync,
  realpathSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';

const id = process.argv[2];
if (!id || !/^[a-z0-9-]+$/.test(id) || !process.env.SSH_ORIGINAL_COMMAND)
  process.exit(2);
const home = join(homedir(), '.local/share/crewmill-runner', id);
const current = join(home, 'release');
const runner = (dir) => join(dir, 'scripts/factory/crewmill-runner.ts');
const [prefix, op, target, arg, encoded, ...extra] =
  process.env.SSH_ORIGINAL_COMMAND.split(' ');
const flags = [
  '--disable-warning=ExperimentalWarning',
  '--experimental-strip-types',
];
const env = { ...process.env, CREWMILL_RUNNER_HOME: home };
const run = (command, args, options = {}) =>
  spawnSync(command, args, {
    env,
    encoding: 'utf8',
    timeout: 90000,
    maxBuffer: 65536,
    ...options,
  });
const node = (dir, action, args = [], options = {}) =>
  run(process.execPath, [...flags, runner(dir), action, id, ...args], options);

// Like platform/systemd.ts systemctlEnv, even in a non-interactive ssh shell.
if (process.platform === 'linux')
  env.XDG_RUNTIME_DIR ||= '/run/user/' + process.getuid();
if (process.env.SSH_ORIGINAL_COMMAND === 'false') {
  // Without the forced command, false returns no marker.
  console.log(
    JSON.stringify({
      forced: id,
      user: userInfo().username,
      platform: process.platform,
      node: process.versions.node,
      scheduler:
        run(
          process.platform === 'darwin' ? 'launchctl' : 'systemctl',
          process.platform === 'darwin'
            ? ['print', 'gui/' + process.getuid()]
            : ['--user', 'show', '--property=Version'],
          { stdio: 'ignore', timeout: 5000 },
        ).status === 0,
      git: run('git', ['--version']).status === 0,
      lsof: run('lsof', ['-v'], { stdio: 'ignore' }).status === 0,
      pnpm: run('pnpm', ['--version']).status === 0,
      installed: existsSync(current),
    }),
  );
  process.exit(0);
}
if (prefix !== 'crewmill-runner' || target !== id || extra.length)
  process.exit(2);
if (op === 'call' && arg === undefined && encoded === undefined) {
  // Preserve the daemon's framing and its large poll answers.
  const result = node(current, 'call', [], {
    stdio: 'inherit',
    timeout: 35000,
  });
  process.exit(result.status ?? 1);
}
if (op === 'check' && arg && encoded === undefined && /^[a-z,]+$/.test(arg)) {
  // Forward the short-lived Git grant only on standard input.
  const result = node(current, 'check', arg.split(','), {
    stdio: ['inherit', 'pipe', 'ignore'],
  });
  if (result.status === 0) process.stdout.write(result.stdout);
  process.exit(result.status ?? 1);
}
if (
  (op !== 'install' && op !== 'repair') ||
  !/^[a-f0-9]{64}$/.test(arg ?? '') ||
  !encoded ||
  !/^[a-zA-Z0-9_-]+$/.test(encoded)
)
  process.exit(2);
process.umask(0o077);
mkdirSync(home, { recursive: true, mode: 0o700 });
// The bootstrap predates the first release, so it cannot import that
// release's lock helper. SQLite's writer lock is released by the kernel
// even after a lost SSH session, SIGKILL or reboot.
const config = Buffer.from(encoded, 'base64url').toString();
try {
  if (Buffer.from(config).toString('base64url') !== encoded) throw Error();
  const settings = JSON.parse(config);
  if (!settings || typeof settings !== 'object' || Array.isArray(settings))
    throw Error();
} catch {
  process.exit(2);
}
const db = new DatabaseSync(join(home, 'installer.sqlite'));
try {
  db.exec('BEGIN IMMEDIATE');
} catch (error) {
  if (error.errcode !== 5) throw error;
  process.exit(75);
}

// A dead connection may give a successful exit and no JSON. An empty or
// torn reply says nothing about whether an upgrade is safe.
function request(dir, op, timeout) {
  const result = node(dir, 'call', [], {
    input: JSON.stringify({ version: 1, op }) + '\n',
    timeout,
  });
  if (result.status !== 0) return;
  try {
    return JSON.parse(result.stdout).result;
  } catch {
    return;
  }
}
// HOME may be reached through a link (including /var on macOS). Compare
// physical directories on both sides before pruning a previous release.
let release;
let handedToScheduler = false;
try {
  const previous = existsSync(current) ? realpathSync(current) : null;
  release = mkdtempSync(join(home, 'release-'));
  writeFileSync(join(release, '.managed-release'), arg);
  if (
    run('tar', ['-xzf', '-', '-C', release], {
      stdio: ['inherit', 'ignore', 'pipe'],
    }).status !== 0
  )
    throw Error('release transfer failed');
  if (
    run(
      'pnpm',
      ['install', '--prod', '--frozen-lockfile', '--ignore-scripts'],
      { cwd: release },
    ).status !== 0
  )
    throw Error('install dependencies with pnpm');
  writeFileSync(join(release, '.runner-settings'), config, { mode: 0o600 });

  // Do this only after staging the approved release. Even if an older
  // version is broken, the staged release can check for an abandoned job.
  if (previous) {
    const idle = request(current, 'idle-for-upgrade', 10000);
    if (idle === false) process.exitCode = 75;
    else if (idle !== true) {
      if (op !== 'repair') process.exitCode = 69;
      else {
        const evidence = node(release, 'repair-check', [], { timeout: 15000 });
        if (evidence.status !== 0) {
          const reason = evidence.stdout?.trim();
          if (/^(?:pid [1-9]\d{0,14}|records|scheduler|scan)$/.test(reason))
            console.log(reason);
          process.exitCode = 69;
        }
      }
    }
  }
  if (!process.exitCode) {
    // A job may already have been removed when installation reports failure.
    // Reload the previous release with its own scheduler and disk settings.
    const start = async (dir, build, limits) => {
      const result = node(dir, 'install', [limits], {
        env: { ...env, RUNNER_BUILD: build },
        timeout: 60000,
      });
      if (result.status !== 0) throw Error('job install failed');
      failure = 71;
      const deadline = Date.now() + 45000;
      do {
        const hello = request(dir, 'hello', 2000);
        if (hello?.build === build && hello.release === realpathSync(dir))
          return;
        await new Promise((done) => setTimeout(done, 250));
      } while (Date.now() < deadline);
      throw Error('runner did not answer');
    };
    let failure = 70;
    handedToScheduler = true;
    try {
      await start(release, arg, config);
      failure = 72;
      const link = join(home, 'release.next');
      rmSync(link, { force: true });
      symlinkSync(release, link);
      renameSync(link, current);
    } catch {
      process.exitCode = failure;
      if (previous) {
        try {
          await start(
            previous,
            readFileSync(join(previous, '.managed-release'), 'utf8'),
            readFileSync(join(previous, '.runner-settings'), 'utf8'),
          );
          handedToScheduler = false;
        } catch {
          // The symlink stays on the previous release. Only an operator
          // with both independent idle checks can repair the job now.
          process.exitCode = 73;
        }
      }
    }
  }
  if (!process.exitCode) {
    // The new job and symlink are both live. Preserve one rollback copy.
    for (const dir of readdirSync(home, { withFileTypes: true })) {
      if (!dir.isDirectory() || !/^release-[a-zA-Z0-9]{6}$/.test(dir.name))
        continue;
      const path = join(home, dir.name);
      if (
        path === release ||
        realpathSync(path) === previous ||
        !existsSync(join(path, '.managed-release'))
      )
        continue;
      rmSync(path, { recursive: true, force: true });
    }
    console.log('installed');
  }
} finally {
  if (release && !handedToScheduler)
    rmSync(release, { recursive: true, force: true });
  db.close();
}
