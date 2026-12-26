// The first step of the Linux setup job (ci.yml, "Setup on Linux"): a first
// install's setup plan, run as a person runs it on a Linux machine with
// systemd, from a fresh clone of this checkout, and held to what Linux has.
//
//   node scripts/ci/linux-setup-plan.ts
//
// It clones this checkout's HEAD, gives the run an empty home folder, and
// runs `scripts/setup.sh acme/shop --dry-run` and `crewmill setup --plan
// --json` twice: once as a first install (no installation yet), and once more
// as a run that resumes an installation whose app and product checkout exist,
// so the jobs and verify steps plan too. GitHub is a stand-in `gh` that serves
// the example project (scripts/factory/example-project/) as acme/shop; the
// system's own systemd user manager answers `systemctl --user`.
//
// It fails when the plan reaches a macOS-only command (each one on the PATH is
// a tripwire that records its call), when it runs systemctl or loginctl for
// anything but a read, when the output names a macOS-only path
// or tool, when systemd's user manager does not answer, or when the plan does
// not name the systemd user units it installs.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const source = resolve(import.meta.dirname, '../..');
export const REPO = 'acme/shop';

/**
 * Commands only macOS has, or that the factory runs only on a Mac. A Linux
 * plan that runs one is a bug, so each is a tripwire on the PATH. `getconf`
 * is real on Linux; only its Darwin names are macOS-only.
 */
export const MACOS_COMMANDS = [
  'launchctl',
  'sw_vers',
  'security',
  'plutil',
  'defaults',
  'osascript',
  'ditto',
  'scutil',
  'pmset',
  'caffeinate',
  'xcode-select',
  'taskpolicy',
  'brew',
] as const;

/** What a Linux plan's output may not name: macOS's job folder, files and tools. */
export const MACOS_TEXT: readonly [string, RegExp][] = [
  ['a ~/Library path', /(?:^|[\s'"(=:])(?:~|\$HOME|\/[^\s'"]*)\/Library\//],
  ['a property list', /\.plist\b/],
  // The jobs step's title names both schedulers.
  ['launchd', /\blaunchctl\b|\blaunchd\b(?! or systemd)|LaunchAgents/],
  ['sw_vers', /\bsw_vers\b/],
  ['Homebrew', /\bbrew (?:install|upgrade)\b/],
];

/** The lines of `text` that name something macOS-only, each with what it names. */
export function macosMentions(text: string): string[] {
  const found: string[] = [];
  for (const line of text.split('\n'))
    for (const [what, pattern] of MACOS_TEXT)
      if (pattern.test(line)) found.push(`${what}: ${line.trim()}`);
  return found;
}

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}

/**
 * The fake GitHub: the example project as acme/shop, every other call refused
 * and logged. `extra` holds more `case` arms, tried before the refusal.
 */
export function ghStandIn(projectFile: string, log: string, extra = '') {
  const sha = (char: string) => char.repeat(40);
  const file = JSON.stringify({
    type: 'file',
    sha: sha('b'),
    encoding: 'base64',
    content: Buffer.from(projectFile).toString('base64'),
  });
  const repository = JSON.stringify({
    full_name: REPO,
    default_branch: 'main',
    owner: { login: 'acme', type: 'Organization' },
    visibility: 'private',
    private: true,
    archived: false,
    permissions: { admin: true, push: true },
    allow_squash_merge: true,
    allow_merge_commit: false,
    allow_rebase_merge: false,
  });
  const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
  return `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${quote(log)}
case "$*" in
  "--version") echo 'gh version 2.88.1 (2026-03-12)' ;;
  "auth status") printf "github.com\\n  ✓ Logged in to github.com account tester (keyring)\\n  - Active account: true\\n  - Token scopes: 'read:org', 'repo', 'workflow'\\n" ;;
  *"repos/${REPO}/labels"*) echo '[]' ;;
  *"repos/${REPO}/rulesets"*) echo '[]' ;;
  *"repos/${REPO}/actions/variables"*) echo '{"total_count":0,"variables":[]}' ;;
  *"repos/${REPO}/branches/main/protection"*) echo 'HTTP 404: Not Found' >&2; exit 1 ;;
  *"repos/${REPO}/branches/main"*) echo '{"name":"main","commit":{"sha":"${sha('a')}"}}' ;;
  *"repos/${REPO}/contents/.factory?"*) echo '[{"name":"project.yml","type":"file"}]' ;;
  *"repos/${REPO}/contents/.factory/project.yml"*) echo ${quote(file)} ;;
  "issue list --repo ${REPO} "*) echo '[]' ;;
  *"repos/${REPO}") echo ${quote(repository)} ;;
  *"repos/${REPO}?"*) echo ${quote(repository)} ;;
${extra}  *) echo "gh stand-in: no answer for: $*" >&2; exit 1 ;;
esac
`;
}

/** A tripwire: records its call and fails, as a missing command would. */
export function tripwire(name: string, log: string) {
  return `#!/bin/sh
printf '%s\\n' "${name} $*" >> '${log}'
echo "${name}: macOS-only, reached by the Linux setup plan" >&2
exit 127
`;
}

export function getconfWrapper(log: string) {
  return `#!/bin/sh
case "$1" in
  DARWIN_*) printf '%s\\n' "getconf $*" >> '${log}'; echo "getconf $1: macOS-only" >&2; exit 1 ;;
esac
PATH=$(printf '%s' "$PATH" | sed "s|^$(dirname "$0"):||")
exec getconf "$@"
`;
}

/**
 * systemd's tools, which only read in a plan: `systemctl --user show` and
 * `loginctl show-user` reach the real user manager, and any other call is
 * recorded and refused, so a plan cannot start, enable or reload a unit.
 */
function readOnlySystemd(name: 'systemctl' | 'loginctl', log: string) {
  const reads =
    name === 'systemctl' ? '"--user show "*|"--user show"' : '"show-user "*';
  return `#!/bin/sh
case "$*" in
  ${reads}) ;;
  *) printf '%s\\n' "${name} $*" >> '${log}'; echo "${name}: a plan only reads" >&2; exit 1 ;;
esac
PATH=$(printf '%s' "$PATH" | sed "s|^$(dirname "$0"):||")
exec ${name} "$@"
`;
}

export function executable(path: string, text: string) {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

interface Run {
  label: string;
  status: number | null;
  stdout: string;
  stderr: string;
}

async function main() {
  if (process.platform !== 'linux') {
    console.error(
      'linux-setup-plan: runs only on Linux (it checks the plan on a real systemd)',
    );
    return 2;
  }
  const failures: string[] = [];
  const fail = (line: string) => {
    failures.push(line);
    console.log(`::error::${line}`);
  };

  const uid = process.getuid?.() ?? 0;
  const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  const version = spawnSync(
    'systemctl',
    ['--user', 'show', '--property=Version'],
    {
      encoding: 'utf8',
      env: { ...process.env, XDG_RUNTIME_DIR: runtimeDir },
    },
  );
  if (version.status !== 0) {
    fail(
      `systemd's user manager does not answer (systemctl --user show: ${version.stderr.trim() || `exit ${version.status}`}); the job starts it with loginctl enable-linger`,
    );
    return 1;
  }
  console.log(`systemd user manager: ${version.stdout.trim()}`);

  const scratch = mkdtempSync(
    join(process.env.RUNNER_TEMP || tmpdir(), 'linux-setup-'),
  );
  console.log(`scratch: ${scratch}`);

  // A fresh clone of this checkout's HEAD, with this checkout's origin.
  const clone = join(scratch, 'factory');
  const head = git(source, 'rev-parse', 'HEAD');
  mkdirSync(clone);
  git(clone, 'init', '--quiet', '--initial-branch=main');
  git(clone, 'fetch', '--quiet', '--depth=1', `file://${source}`, head);
  git(clone, 'checkout', '--quiet', '--detach', 'FETCH_HEAD');
  const origin = spawnSync(
    'git',
    ['-C', source, 'remote', 'get-url', 'origin'],
    {
      encoding: 'utf8',
    },
  );
  if (origin.status === 0)
    git(clone, 'remote', 'add', 'origin', origin.stdout.trim());
  console.log(`fresh clone of ${head} in ${clone}`);

  const home = join(scratch, 'home');
  mkdirSync(home);
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  const macosLog = join(scratch, 'macos-calls.log');
  const ghLog = join(scratch, 'gh-calls.log');
  writeFileSync(macosLog, '');
  writeFileSync(ghLog, '');
  for (const name of MACOS_COMMANDS)
    executable(join(bin, name), tripwire(name, macosLog));
  executable(join(bin, 'getconf'), getconfWrapper(macosLog));
  const systemdLog = join(scratch, 'systemd-writes.log');
  writeFileSync(systemdLog, '');
  for (const name of ['systemctl', 'loginctl'] as const)
    executable(join(bin, name), readOnlySystemd(name, systemdLog));
  const projectFile = readFileSync(
    join(clone, 'scripts/factory/example-project/.factory/project.yml'),
    'utf8',
  );
  executable(join(bin, 'gh'), ghStandIn(projectFile, ghLog));

  // A person's shell: none of this job's own variables, no session, no
  // XDG_RUNTIME_DIR (a job's environment and some remote shells have none,
  // and the factory finds the user manager without it).
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    USER: process.env.USER,
    LANG: 'C.UTF-8',
    TERM: 'dumb',
  };

  const answers = join(scratch, 'answers.yml');
  writeFileSync(
    answers,
    [
      `checkout: ${join(scratch, 'shop')}`,
      'mergeQueue: none',
      'jobs: [dashboard, cost, backup]',
      'lead.model: opus',
      '',
    ].join('\n'),
  );

  const runs: Run[] = [];
  const run = (label: string, command: string, args: string[]) => {
    console.log(`::group::${label}`);
    const result = spawnSync(command, args, {
      cwd: home,
      env,
      encoding: 'utf8',
      timeout: 10 * 60_000,
    });
    const shown: Run = {
      label,
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    };
    console.log(shown.stdout);
    if (shown.stderr) console.log(`stderr:\n${shown.stderr}`);
    console.log(
      `exit ${shown.status}${result.error ? ` (${result.error.message})` : ''}`,
    );
    console.log('::endgroup::');
    if (shown.status !== 0) fail(`${label} exited ${shown.status}`);
    runs.push(shown);
    return shown;
  };
  const setup = (label: string, ...args: string[]) =>
    run(label, 'node', [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      join(clone, 'scripts/factory/factory.ts'),
      'setup',
      ...args,
    ]);
  const plan = (label: string) => {
    const result = setup(label, REPO, '--plan', '--json', '--answers', answers);
    try {
      return JSON.parse(result.stdout) as PlanJson;
    } catch (error) {
      fail(`${label}: the plan is not JSON (${(error as Error).message})`);
      return null;
    }
  };

  // A first install: setup.sh installs the pinned dependencies and previews
  // every step; the installation step plans install.sh.
  const first = run('first install: scripts/setup.sh --dry-run', 'bash', [
    join(clone, 'scripts/setup.sh'),
    REPO,
    '--dry-run',
    '--answers',
    answers,
  ]);
  const firstPlan = plan('first install: crewmill setup --plan --json');
  expectLine(
    first.stdout,
    /^ {4}Linux: systemd \S+ \(the jobs run as its user units\)$/m,
    "the system as Linux with systemd's user manager",
    fail,
  );
  expectLine(
    first.stdout,
    /^ {4}pnpm: \d+\.\d+\.\d+$/m,
    'pnpm with its version',
    fail,
  );
  expectLine(
    first.stdout,
    /^ {7}job: collect, every 2 minutes \(systemd\)$/m,
    'the collect job as a systemd one in the installation plan',
    fail,
  );
  if (firstPlan) {
    const installation = firstPlan.steps.find(
      (step) => step.id === 'installation',
    );
    if (
      !installation?.changes?.some((change) =>
        /install\.sh/.test(JSON.stringify(change)),
      )
    )
      fail('first install: the installation step plans no install.sh');
  }

  // A setup run that resumes an installation whose app and product checkout
  // exist (install.sh stopped before its commands and collect job): every
  // later step plans, the jobs step its systemd user units.
  const installed = join(home, '.local/share/crewmill');
  mkdirSync(installed, { recursive: true, mode: 0o700 });
  symlinkSync(clone, join(installed, 'app'));
  // The clone's own copy, with the dependencies setup.sh installed there.
  const { exampleProjectCheckout } = (await import(
    pathToFileURL(join(clone, 'scripts/testing/example-project.ts')).href
  )) as typeof import('../testing/example-project.ts');
  const product = exampleProjectCheckout(join(installed, 'product'));
  git(product, 'remote', 'add', 'origin', `https://github.com/${REPO}.git`);
  const resumed = run('installed: scripts/setup.sh --dry-run', 'bash', [
    join(clone, 'scripts/setup.sh'),
    REPO,
    '--dry-run',
    '--answers',
    answers,
  ]);
  const resumedPlan = plan('installed: crewmill setup --plan --json');
  const units = join(home, '.config/systemd/user');
  expectLine(
    resumed.stdout,
    new RegExp(`^ {4}scheduler: systemd \\(${escape(units)}\\)$`, 'm'),
    'the jobs step reading systemd user units',
    fail,
  );
  if (resumedPlan) {
    const jobs = resumedPlan.steps.find((step) => step.id === 'jobs');
    const text = JSON.stringify(jobs?.changes ?? []);
    for (const label of [
      'watch',
      'recycle',
      'sweep',
      'dashboard',
      'cost',
      'backup',
    ])
      if (!text.includes(join(units, `io.github.crewmill.${label}.service`)))
        fail(`installed: the jobs step plans no ${label} unit in ${units}`);
  }

  // Nothing macOS-only, run or named.
  const changed = readFileSync(systemdLog, 'utf8').trim();
  if (changed)
    for (const line of changed.split('\n'))
      fail(`the setup plan ran systemd's tools to change something: ${line}`);
  const reached = readFileSync(macosLog, 'utf8').trim();
  if (reached)
    for (const line of reached.split('\n'))
      fail(`the Linux setup plan ran a macOS-only command: ${line}`);
  for (const shown of runs)
    for (const line of macosMentions(`${shown.stdout}\n${shown.stderr}`))
      fail(`${shown.label} names ${line}`);

  const unanswered = readFileSync(ghLog, 'utf8').trim();
  console.log(`::group::gh calls\n${unanswered}\n::endgroup::`);
  if (existsSync(join(home, '.config/systemd/user')))
    fail(`a dry run wrote ${join(home, '.config/systemd/user')}`);

  if (failures.length) {
    console.log(`linux-setup-plan: ${failures.length} failures`);
    return 1;
  }
  console.log(
    'linux-setup-plan: the setup plan on Linux runs no macOS-only command and names systemd user units',
  );
  return 0;
}

interface PlanJson {
  steps: { id: string; changes: unknown[] | null }[];
}

function escape(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function expectLine(
  text: string,
  pattern: RegExp,
  what: string,
  fail: (line: string) => void,
) {
  if (!pattern.test(text))
    fail(`the dry run does not name ${what} (${pattern})`);
}

if (import.meta.main) process.exitCode = await main();
