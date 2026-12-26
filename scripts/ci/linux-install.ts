// The Linux install check (ci.yml, "Setup on Linux"): the installation step
// applied as a person runs it on a new Linux machine, and the collect job's
// next app update, with Corepack's pnpm and a real systemd user manager.
//
//   node scripts/ci/linux-install.ts [--keep]
//
// It needs Linux with systemd and sudo without a password (a hosted runner or
// a VM, never a machine with an installation of its own to keep). It makes a
// new user, whose home and systemd user manager are a new machine's, and
// removes it at the end (`--keep` keeps it, to look into a failure). As that
// user, from their home folder, it clones this checkout's HEAD and runs
// `scripts/setup.sh acme/shop --only installation --yes`: setup.sh installs
// the clone's dependencies, and the installation step's install.sh the app's
// and the product's and loads the collect job. Then it lands a commit on the
// factory's main and restarts the collect job, whose update.sh (from /, as
// systemd starts it) installs the new release's dependencies.
//
// GitHub is local: a stand-in `gh` serves the example project
// (scripts/factory/example-project/) as acme/shop, the user's git reaches
// `git@github.com:` through a stand-in ssh that serves bare repositories in
// the run's folder, and the factory's origin is a bare repository there.
//
// It fails when a step fails, when pnpm refuses its version
// (ERR_PNPM_BAD_PM_VERSION, issue 315), when an install leaves no packages,
// when the collect job is not loaded or the update does not land, and when
// anything runs a macOS-only command.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import {
  executable,
  getconfWrapper,
  ghStandIn,
  MACOS_COMMANDS,
  macosMentions,
  REPO,
  tripwire,
} from './linux-setup-plan.ts';

const source = resolve(import.meta.dirname, '../..');
const BAD_VERSION = 'ERR_PNPM_BAD_PM_VERSION';
/** The default agent runtime's command (runtime-tools in project-cli.ts). */
const RUNTIME_COMMAND = 'paseo';
/** How long the collect job may take to publish the next release. */
const UPDATE_WAIT_MS = 5 * 60_000;

/**
 * The stand-in ssh that git runs for `git@github.com:<owner>/<repo>.git`
 * (the user's `core.sshCommand`): it runs git's remote command against the
 * bare repository `<github>/<owner>/<repo>.git`, as GitHub's own sshd would.
 */
export function githubSsh(github: string) {
  return `#!/bin/sh
# OpenSSH's own probe of its options: nothing to report.
for arg; do [ "$arg" = -G ] && exit 0; done
host=
while [ $# -gt 1 ]; do
  case "$1" in
    -o|-p|-i|-l|-F) shift 2 ;;
    -*) shift ;;
    *) host=$1; shift; break ;;
  esac
done
[ "$host" = git@github.com ] || { echo "github ssh stand-in: no host $host" >&2; exit 255; }
for command; do :; done
# git's remote command: its program, then the repository in single quotes.
program=\${command%% *}
repository=\${command#"$program "}
case "$program" in
  git-upload-pack|git-receive-pack|git-upload-archive) ;;
  *) echo "github ssh stand-in: not a git command: $command" >&2; exit 255 ;;
esac
repository=\${repository#"'"}
repository=\${repository%"'"}
case "$repository" in
  *..*|/*|*[!A-Za-z0-9._/-]*|'') echo "github ssh stand-in: not a repository: $command" >&2; exit 255 ;;
esac
cd '${github}' && exec "$program" "$repository"
`;
}

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    'git',
    [
      '-C',
      cwd,
      '-c',
      'user.name=Linux install check',
      '-c',
      'user.email=linux-install@example.invalid',
      '-c',
      'commit.gpgSign=false',
      ...args,
    ],
    { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } },
  ).trim();
}

interface Shown {
  status: number | null;
  stdout: string;
  stderr: string;
}

function shown(label: string, result: ReturnType<typeof spawnSync>): Shown {
  const out: Shown = {
    status: result.status,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
  };
  console.log(`::group::${label}`);
  console.log(out.stdout);
  if (out.stderr) console.log(`stderr:\n${out.stderr}`);
  console.log(
    `exit ${out.status}${result.error ? ` (${result.error.message})` : ''}`,
  );
  console.log('::endgroup::');
  return out;
}

const sleep = (ms: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The run as the new user: everything a person on a new machine does. */
function inside(shared: string): number {
  const failures: string[] = [];
  const fail = (line: string) => {
    failures.push(line);
    console.log(`::error::${line}`);
  };
  // It writes this user's git configuration: only the user made for it.
  const made = join(shared, 'user');
  if (
    !existsSync(made) ||
    readFileSync(made, 'utf8').trim() !== process.env.USER
  ) {
    console.error(
      `linux-install: --inside runs only as the user linux-install.ts made (${made})`,
    );
    return 2;
  }
  const home = process.env.HOME!;
  const bin = join(shared, 'bin');
  const github = join(shared, 'github');
  mkdirSync(bin, { recursive: true });
  const macosLog = join(shared, 'macos-calls.log');
  const ghLog = join(shared, 'gh-calls.log');
  writeFileSync(macosLog, '');
  writeFileSync(ghLog, '');
  for (const name of MACOS_COMMANDS)
    executable(join(bin, name), tripwire(name, macosLog));
  executable(join(bin, 'getconf'), getconfWrapper(macosLog));
  // A plain clone of a GitHub repository over SSH (gh's git_protocol ssh), and
  // a green CI run for every commit of the factory's main.
  const ghExtra = `  "repo clone https://github.com/${REPO}.git "*) exec git clone --quiet git@github.com:${REPO}.git "$4" ;;
  *"/actions/workflows/"*"/runs?head_sha="*) echo success ;;
`;
  executable(
    join(bin, 'gh'),
    ghStandIn(
      readFileSync(
        join(source, 'scripts/factory/example-project/.factory/project.yml'),
        'utf8',
      ),
      ghLog,
      ghExtra,
    ),
  );
  // The default agent runtime's command, which install.sh puts on the jobs'
  // PATH; a stand-in, since nothing here starts a session.
  executable(join(bin, RUNTIME_COMMAND), '#!/bin/sh\nexit 0\n');
  executable(join(bin, 'github-ssh'), githubSsh(github));
  execFileSync('git', [
    'config',
    '--global',
    'core.sshCommand',
    join(bin, 'github-ssh'),
  ]);

  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    USER: process.env.USER,
    LOGNAME: process.env.LOGNAME,
    LANG: 'C.UTF-8',
    TERM: 'dumb',
  };
  const pin = (
    JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')) as {
      packageManager: string;
    }
  ).packageManager;
  const away = spawnSync('pnpm', ['--version'], {
    cwd: home,
    env,
    encoding: 'utf8',
  });
  console.log(
    `pnpm: ${execFileSync('sh', ['-c', 'command -v pnpm'], { env, encoding: 'utf8' }).trim()}; from the home folder Corepack runs ${away.stdout.trim() || `nothing (${away.stderr.trim()})`}, the factory pins ${pin}`,
  );
  if (pin === `pnpm@${away.stdout.trim()}`)
    console.log(
      '::warning::Corepack’s latest pnpm is the factory’s pin, so this run cannot show a pnpm run from the wrong folder',
    );

  // The project on "GitHub": the example project, with a package.json that
  // pins the factory's pnpm and one package of its own (no registry needed),
  // and the lockfile pnpm writes for it, so install.sh installs it.
  const work = join(shared, 'shop-work');
  cpSync(join(source, 'scripts/factory/example-project'), work, {
    recursive: true,
  });
  mkdirSync(join(work, 'tools'));
  writeFileSync(
    join(work, 'tools/package.json'),
    `${JSON.stringify({ name: 'shop-tools', version: '1.0.0' })}\n`,
  );
  writeFileSync(
    join(work, 'package.json'),
    `${JSON.stringify(
      {
        name: 'shop',
        private: true,
        packageManager: pin,
        dependencies: { 'shop-tools': 'link:./tools' },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(work, '.gitignore'), 'node_modules/\n');
  const locked = shown(
    'the project lockfile: pnpm install in the project',
    spawnSync('pnpm', ['install'], { cwd: work, env, encoding: 'utf8' }),
  );
  if (locked.status !== 0 || !existsSync(join(work, 'pnpm-lock.yaml'))) {
    fail('pnpm wrote no lockfile for the project');
    return 1;
  }
  const bare = join(github, `${REPO}.git`);
  mkdirSync(dirname(bare), { recursive: true });
  git(shared, 'init', '--quiet', '--bare', '--initial-branch=main', bare);
  git(work, 'init', '--quiet', '--initial-branch=main');
  git(work, 'add', '-A');
  git(work, 'commit', '--quiet', '-m', 'The example project');
  git(work, 'push', '--quiet', bare, 'main');

  const answers = join(shared, 'answers.yml');
  writeFileSync(answers, `checkout: ${join(home, 'shop')}\n`);

  // The installation step, as a person starts it from their home folder.
  const setup = shown(
    'scripts/setup.sh --only installation --yes',
    spawnSync(
      'bash',
      [
        join(source, 'scripts/setup.sh'),
        REPO,
        '--only',
        'installation',
        '--yes',
        '--answers',
        answers,
      ],
      { cwd: home, env, encoding: 'utf8', timeout: 15 * 60_000 },
    ),
  );
  const setupText = `${setup.stdout}\n${setup.stderr}`;
  if (setup.status !== 0) fail(`setup exited ${setup.status}`);
  if (setupText.includes(BAD_VERSION))
    fail(`pnpm refused its version during setup (${BAD_VERSION})`);
  if (!/^ {2}installation: done$/m.test(setup.stdout))
    fail('setup did not finish the installation step');
  for (const line of macosMentions(setupText)) fail(`setup names ${line}`);

  const installation = join(home, '.local/share/crewmill');
  const app = join(installation, 'app');
  const product = join(installation, 'product');
  const installed = (folder: string, name = 'yaml') =>
    existsSync(join(folder, 'node_modules/.modules.yaml')) &&
    existsSync(join(folder, 'node_modules', name));
  if (!installed(source))
    fail(`setup.sh installed no packages in the clone ${source}`);
  if (!installed(app)) fail(`install.sh installed no packages in ${app}`);
  if (!installed(product, 'shop-tools'))
    fail(`install.sh installed no packages in the product ${product}`);

  const units = join(home, '.config/systemd/user');
  const collect = existsSync(units)
    ? readdirSync(units).find((name) => name.endsWith('collect.service'))
    : undefined;
  const systemctl = (...args: string[]) =>
    spawnSync('systemctl', ['--user', ...args], {
      env: { ...env, XDG_RUNTIME_DIR: `/run/user/${process.getuid!()}` },
      encoding: 'utf8',
    });
  if (!collect) fail(`no collect job unit in ${units}`);
  else {
    const state = systemctl(
      'show',
      collect,
      '--property=LoadState',
      '--property=UnitFileState',
    ).stdout;
    console.log(`${collect}: ${state.trim().replace(/\n/g, ', ')}`);
    if (
      !/^LoadState=loaded$/m.test(state) ||
      !/^UnitFileState=enabled$/m.test(state)
    )
      fail(`${collect} is not loaded and enabled`);
  }

  // The collect job's update of the app, from /, as systemd starts it: a
  // commit lands on the factory's main, and the next pass publishes it with
  // its dependencies.
  if (collect && failures.length === 0) {
    systemctl('stop', collect);
    const origin = git(source, 'remote', 'get-url', 'origin');
    const landing = join(shared, 'factory-work');
    git(shared, 'clone', '--quiet', origin, landing);
    git(landing, 'commit', '--quiet', '--allow-empty', '-m', 'A later release');
    git(landing, 'push', '--quiet', 'origin', 'HEAD:main');
    const next = git(landing, 'rev-parse', 'HEAD');
    rmSync(join(installation, 'app-updated'), { force: true });
    const log = join(installation, 'collect.log');
    const before = existsSync(log) ? readFileSync(log, 'utf8').length : 0;
    systemctl('start', collect);
    const head = () =>
      spawnSync('git', ['-C', app, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).stdout.trim();
    const until = Date.now() + UPDATE_WAIT_MS;
    while (head() !== next && Date.now() < until) sleep(2_000);
    systemctl('stop', collect);
    const pass = existsSync(log) ? readFileSync(log, 'utf8').slice(before) : '';
    console.log(`::group::collect.log, the update pass\n${pass}\n::endgroup::`);
    if (head() !== next)
      fail(
        `the collect job did not move the app to ${next} within ${UPDATE_WAIT_MS / 60_000} minutes`,
      );
    else if (!installed(app))
      fail(`the update published ${app} with no packages`);
    if (pass.includes(BAD_VERSION))
      fail(`pnpm refused its version in the collect job (${BAD_VERSION})`);
  } else if (collect) systemctl('stop', collect);

  const reached = readFileSync(macosLog, 'utf8').trim();
  if (reached)
    for (const line of reached.split('\n'))
      fail(`the install ran a macOS-only command: ${line}`);
  console.log(
    `::group::gh calls\n${readFileSync(ghLog, 'utf8').trim()}\n::endgroup::`,
  );

  if (failures.length) {
    console.log(`linux-install: ${failures.length} failures`);
    return 1;
  }
  console.log(
    'linux-install: the installation step and the collect job installed every package with Corepack’s pnpm, from the home folder and from /',
  );
  return 0;
}

/** The run as the caller: a new user to run it as, and its removal. */
function outside(keep: boolean): number {
  if (process.platform !== 'linux') {
    console.error(
      'linux-install: runs only on Linux (it installs on a real systemd)',
    );
    return 2;
  }
  const sudo = (...args: string[]) =>
    spawnSync('sudo', ['-n', ...args], { encoding: 'utf8' });
  if (sudo('true').status !== 0) {
    console.error('linux-install: needs sudo without a password');
    return 2;
  }
  const user = `crewmill-${Math.random().toString(36).slice(2, 8)}`;
  // Readable by the new user, which cannot read the caller's checkout.
  const shared = mkdtempSync(join(tmpdir(), 'linux-install-'));
  // Only a user this run made is ever removed: a name that is taken is refused.
  let created = false;
  try {
    chmodSync(shared, 0o755);
    const factory = join(shared, 'factory.git');
    // The factory's repository: this checkout's HEAD as main, as one commit
    // with no parent. A checkout (CI's) can be shallow, and a local clone of a
    // shallow repository (update.sh's release candidate) lacks what it fetched.
    const head = git(source, 'rev-parse', 'HEAD');
    const tree = join(shared, 'factory-tree');
    mkdirSync(tree);
    execFileSync('sh', [
      '-c',
      'git -C "$1" archive HEAD | tar -x -C "$2"',
      'sh',
      source,
      tree,
    ]);
    git(tree, 'init', '--quiet', '--initial-branch=main');
    git(tree, 'add', '-A');
    git(tree, 'commit', '--quiet', '-m', `This checkout's HEAD, ${head}`);
    git(shared, 'clone', '--quiet', '--bare', tree, factory);
    rmSync(tree, { recursive: true });
    const made = sudo('useradd', '--create-home', '--shell', '/bin/bash', user);
    if (made.status !== 0) {
      console.error(`linux-install: useradd ${user}: ${made.stderr.trim()}`);
      return 1;
    }
    created = true;
    const uid = execFileSync('id', ['-u', user], { encoding: 'utf8' }).trim();
    const home = execFileSync('getent', ['passwd', user], { encoding: 'utf8' })
      .trim()
      .split(':')[5]!;
    console.log(`user ${user} (uid ${uid}, home ${home})`);
    writeFileSync(join(shared, 'user'), `${user}\n`);
    sudo('chown', '-R', `${user}:`, shared);
    // A person's login shell, which this user never gets: its own manager,
    // started by lingering, and nothing of the caller's environment.
    sudo('loginctl', 'enable-linger', user);
    const node = dirname(process.execPath);
    const as = (label: string, ...command: string[]) =>
      spawnSync(
        'sudo',
        [
          '-n',
          '-u',
          user,
          '--',
          'env',
          '-i',
          `HOME=${home}`,
          `USER=${user}`,
          `LOGNAME=${user}`,
          `PATH=${node}:/usr/local/bin:/usr/bin:/bin`,
          'LANG=C.UTF-8',
          'TERM=dumb',
          'sh',
          '-c',
          'cd && exec "$@"',
          label,
          ...command,
        ],
        { stdio: 'inherit' },
      ).status;
    // Runs systemctl or systemd-run against the new user's own manager.
    const manager = (...command: string[]) =>
      spawnSync(
        'sudo',
        [
          '-n',
          '-u',
          user,
          'env',
          `XDG_RUNTIME_DIR=/run/user/${uid}`,
          ...command,
        ],
        { encoding: 'utf8' },
      );
    let ready = false;
    for (let second = 0; second < 60 && !ready; second++) {
      ready = manager(
        'systemctl',
        '--user',
        'show',
        '--property=Version',
      ).stdout.startsWith('Version=');
      if (!ready) sleep(1_000);
    }
    if (!ready) {
      console.error(
        `linux-install: ${user}'s systemd user manager did not start`,
      );
      return 1;
    }
    // A hosted runner's /etc/environment gives every user manager the runner
    // user's XDG_CONFIG_HOME, which a new machine's user does not have.
    // `unset-environment` leaves that inherited value in every unit, so set
    // the XDG default, the new user's own ~/.config, and check that a unit
    // sees it.
    const config = `${home}/.config`;
    const set = manager(
      'systemctl',
      '--user',
      'set-environment',
      `XDG_CONFIG_HOME=${config}`,
    );
    const seen = manager(
      'systemd-run',
      '--user',
      '--wait',
      '--pipe',
      '--quiet',
      'printenv',
      'XDG_CONFIG_HOME',
    );
    if (
      set.status !== 0 ||
      seen.status !== 0 ||
      seen.stdout.trim() !== config
    ) {
      console.error(
        `linux-install: ${user}'s jobs would not use ${config} as XDG_CONFIG_HOME (they see ${JSON.stringify(seen.stdout.trim())}): ${set.stderr}${seen.stderr}`,
      );
      return 1;
    }
    if (
      as(
        'clone',
        'git',
        'clone',
        '--quiet',
        `file://${factory}`,
        'crewmill',
      ) !== 0
    ) {
      console.error('linux-install: the new user could not clone the factory');
      return 1;
    }
    return (
      as(
        'inside',
        'node',
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        join(home, 'crewmill/scripts/ci/linux-install.ts'),
        '--inside',
        shared,
      ) ?? 1
    );
  } finally {
    if (keep) console.log(`kept: user ${user}, ${shared}`);
    else if (!created) sudo('rm', '-rf', shared);
    else {
      sudo('loginctl', 'disable-linger', user);
      sudo('loginctl', 'terminate-user', user);
      sudo('pkill', '-KILL', '-u', user);
      for (let tries = 0; tries < 20; tries++) {
        if (sudo('userdel', '--remove', user).status === 0) break;
        sleep(500);
      }
      sudo('rm', '-rf', shared);
    }
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  process.exitCode =
    args[0] === '--inside' && args[1]
      ? inside(args[1])
      : outside(args.includes('--keep'));
}
