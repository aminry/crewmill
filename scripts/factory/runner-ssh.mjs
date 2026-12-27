// The dedicated account's authorized_keys forced command. This file is
// copied once by the operator, before the first release exists. Never
// evaluate SSH_ORIGINAL_COMMAND, even during the first installation.
import process from 'node:process';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { setTimeout } from 'node:timers';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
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
      pnpm: run('pnpm', ['--version']).status === 0,
      installed: existsSync(current),
    }),
  );
  process.exit(0);
}
if (prefix !== 'crewmill-runner' || target !== id || extra.length)
  process.exit(2);
if (op === 'call' && !arg && !encoded) {
  // Preserve the daemon's framing and its large poll answers.
  const result = node(current, 'call', [], {
    stdio: 'inherit',
    timeout: 35000,
  });
  process.exit(result.status ?? 1);
}
if (op === 'check' && arg && !encoded && /^[a-z,]+$/.test(arg)) {
  const result = node(current, 'check', arg.split(','));
  if (result.status === 0) process.stdout.write(result.stdout);
  process.exit(result.status ?? 1);
}
if (
  op !== 'install' ||
  !/^[a-f0-9]{64}$/.test(arg ?? '') ||
  !encoded ||
  !/^[a-zA-Z0-9_-]+$/.test(encoded)
)
  process.exit(2);
process.umask(0o077);
mkdirSync(home, { recursive: true, mode: 0o700 });
const lock = join(home, 'install.lock');
mkdirSync(lock);
const release = mkdtempSync(join(home, 'release-'));
let handedToScheduler = false;
try {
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
  const config = Buffer.from(encoded, 'base64url').toString();
  JSON.parse(config);
  const install = () =>
    node(release, 'install', [config], {
      env: { ...env, RUNNER_BUILD: arg },
      timeout: 60000,
    });
  // Refuse an unresponsive existing daemon. Its state is unknown.
  if (existsSync(current)) {
    const idle = node(current, 'call', [], {
      input: '{"version":1,"op":"idle-for-upgrade"}\n',
      timeout: 10000,
    });
    if (idle.status !== 0 || JSON.parse(idle.stdout).result !== true) {
      console.log('deferred');

      process.exitCode = 75;
    }
  }
  if (!process.exitCode) {
    handedToScheduler = true;
    if (install().status !== 0) throw Error('job install failed');
    // Confirm the job actually started the requested build before switching
    // the forced command's clients. Keep the old release for outstanding calls.
    let ready = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      const hello = node(release, 'call', [], {
        input: '{"version":1,"op":"hello"}\n',
        timeout: 2000,
      });
      if (
        hello.status === 0 &&
        JSON.parse(hello.stdout).result?.build === arg
      ) {
        ready = true;
        break;
      }
      await new Promise((done) => setTimeout(done, 250));
    }
    if (!ready) throw Error('new runner did not answer');
    const link = join(lock, 'next');
    symlinkSync(release, link);
    renameSync(link, current);
    console.log('installed');
  }
} finally {
  if (!handedToScheduler) rmSync(release, { recursive: true, force: true });
  rmSync(lock, { recursive: true, force: true });
}
