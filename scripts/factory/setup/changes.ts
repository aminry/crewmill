// How a Change record is previewed and how it is made. The preview prints the
// exact call, file, agent or command; `makeChange` is the only code in setup
// that changes anything, and the engine reaches it only through a step's
// `context.perform`, which refuses a change the step did not plan.
import { isDashboardProbe, probeOptions } from '../dashboard-probe.ts';
import {
  chmodSync,
  mkdirSync,
  rmSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { PULL_QUERY, QUEUE_QUERY } from '../merge-queue/github.ts';
import { ghApiArgs, ghWrites } from '../public-text.ts';
import { launchdPlistPath as plistPath } from '../platform/launchd.ts';
import type { Runner } from '../runner.ts';
import { contentsPath, isValidRepo } from './github-read.ts';
import type { Change } from './step.ts';

/** A command line as a shell would read it back. */
export function shellLine(command: string, args: readonly string[]) {
  return [command, ...args]
    .map((word) =>
      /^[A-Za-z0-9_./:=@%+,-]+$/.test(word)
        ? word
        : `'${word.replaceAll("'", `'\\''`)}'`,
    )
    .join(' ');
}

/** Two equal changes are the same change: plans are compared by value. */
export const changeKey = (change: Change) => JSON.stringify(change);

const LAUNCHD_LABEL = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
/** An API path `gh api` takes as one, never as an option or a full URL. */
const GITHUB_PATH =
  /^(?![A-Za-z][A-Za-z0-9+.-]*:)[A-Za-z0-9][A-Za-z0-9/_.,:=&%?+-]*$/;
/** A branch name `gh api` and git take as one: no `..`, `//`, `@{` or leading option. */
const BRANCH_NAME = /^(?!.*(?:\.\.|\/\/|@\{))[A-Za-z0-9][A-Za-z0-9._/-]*$/;
/** A repository path: relative, and no part empty, `.` or `..`. */
const REPO_PATH =
  /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

/** Why a repository file change cannot be made, or undefined. */
export function repoFileProblem(
  change: Extract<Change, { kind: 'repo-file' }>,
) {
  if (!isValidRepo(change.repo))
    return `${change.repo.slice(0, 80)} is not a GitHub owner/repository`;
  if (!BRANCH_NAME.test(change.branch) || change.branch.length > 200)
    return `${change.branch.slice(0, 80)} is not a branch name`;
  if (!REPO_PATH.test(change.path) || change.path.length > 400)
    return `${change.path.slice(0, 80)} is not a repository path`;
  if (change.previous && !/^[0-9a-f]{40}$/.test(change.previous.sha))
    return `the file it replaces has no blob SHA`;
  return undefined;
}

/** A program by name or by absolute path, never an option. */
const COMMAND_NAME = /^(\/[^\0]+|[A-Za-z0-9_][A-Za-z0-9_.+-]*)$/;

/** Where a launchd agent's property list goes. */
export function launchdPlistPath(userHome: string, label: string) {
  if (!LAUNCHD_LABEL.test(label))
    throw new Error(`setup: launchd label ${label.slice(0, 60)} is not valid`);
  return plistPath(userHome, label);
}

const CONTEXT = 2;
const DIFF_LIMIT = 4_000_000;

/**
 * A line diff of a file's current text against the new one: unchanged runs
 * longer than the context shrink to a count, so the preview shows every
 * changed line and a little around it.
 */
export function lineDiff(before: string | null, after: string): string[] {
  const split = (text: string) =>
    text === '' ? [] : text.replace(/\n$/, '').split('\n');
  const a = before === null ? [] : split(before);
  const b = split(after);
  if (before === null)
    return [`--- (new file)`, ...b.map((line) => `+${line}`)];
  if (before === after) return ['(unchanged)'];
  if (a.length * b.length > DIFF_LIMIT)
    return [
      `(replaces ${a.length} lines with ${b.length})`,
      ...b.map((line) => `+${line}`),
    ];
  // Longest common subsequence, from the end, then walk it from the start.
  const width = b.length + 1;
  const lengths = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      lengths[i * width + j] =
        a[i] === b[j]
          ? lengths[(i + 1) * width + j + 1]! + 1
          : Math.max(
              lengths[(i + 1) * width + j]!,
              lengths[i * width + j + 1]!,
            );
  const rows: { mark: ' ' | '-' | '+'; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      rows.push({ mark: ' ', text: a[i]! });
      i++;
      j++;
    } else if (
      i < a.length &&
      (j >= b.length ||
        lengths[(i + 1) * width + j]! >= lengths[i * width + j + 1]!)
    ) {
      // A removed line before the line that replaces it.
      rows.push({ mark: '-', text: a[i]! });
      i++;
    } else {
      rows.push({ mark: '+', text: b[j]! });
      j++;
    }
  }
  const near = rows.map((row, index) =>
    rows
      .slice(Math.max(0, index - CONTEXT), index + CONTEXT + 1)
      .some((other) => other.mark !== ' '),
  );
  const out: string[] = [];
  let skipped = 0;
  rows.forEach((row, index) => {
    if (!near[index]) {
      skipped++;
      return;
    }
    if (skipped) out.push(`  (${skipped} unchanged)`);
    skipped = 0;
    out.push(`${row.mark}${row.text}`);
  });
  if (skipped) out.push(`  (${skipped} unchanged)`);
  return out;
}

const octal = (mode: number) => `0${mode.toString(8)}`;

function readIfPresent(path: string) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** The preview of one change: a heading line, then its detail, indented by the caller. */
export function previewChange(
  change: Change,
  userHome: string,
): { heading: string; detail: string[] } {
  switch (change.kind) {
    case 'github':
      return {
        heading: `GitHub ${change.method} ${change.path}: ${change.summary}`,
        detail:
          change.body === undefined
            ? []
            : JSON.stringify(change.body, null, 2).split('\n'),
      };
    case 'file':
      return {
        heading: `write ${change.path} (mode ${octal(change.mode ?? 0o600)}): ${change.summary}`,
        detail: lineDiff(readIfPresent(change.path), change.content),
      };
    case 'repo-file':
      return {
        heading: `commit ${change.path} to ${change.repo} branch ${change.branch}: ${change.summary}`,
        detail: [
          `message: ${change.message}`,
          ...lineDiff(change.previous?.content ?? null, change.content),
        ],
      };
    case 'launchd':
      return {
        heading: `load launchd agent ${change.label} from ${launchdPlistPath(userHome, change.label)}: ${change.summary}`,
        detail: change.plist.replace(/\n$/, '').split('\n'),
      };
    case 'command':
      return {
        heading: `run ${shellLine(change.command, change.args)}${change.requireYes ? ' (runs only with --yes)' : ''}: ${change.summary}`,
        detail: change.detail ? [...change.detail] : [],
      };
    case 'manual':
      return {
        heading: `by hand: ${change.summary}`,
        detail: [
          ...(change.url ? [`open ${change.url}`] : []),
          ...change.instructions,
        ],
      };
  }
}

export interface MakeDeps {
  /** The real runner: the only one allowed to write. */
  run: Runner;
  /** The user's home folder, for ~/Library/LaunchAgents. */
  userHome: string;
  /** The launchd domain's user ID. */
  uid: number;
  /** Environment for command changes; defaults to the process environment when omitted. */
  env?: NodeJS.ProcessEnv;
  /** Shows a manual change to the person and resolves once they are done. */
  waitForPerson: (change: Extract<Change, { kind: 'manual' }>) => Promise<void>;
}

/**
 * Throws why a call failed. A `gh` call puts its reason on its first line; a
 * command (an installer that prints its progress first) on its last
 * (docs/notes/maintenance.md, "Keep the reason a child command failed").
 */
function check(
  result: ReturnType<Runner>,
  what: string,
  reasonLine: 'first' | 'last' = 'first',
) {
  if (result.code !== 0) {
    // Shorten the command, not the failure reason, so long paths never hide why it failed.
    const label = what.length > 160 ? `${what.slice(0, 157)}...` : what;
    const line = (text: string) => {
      const lines = text
        .trim()
        .split('\n')
        .filter((one) => one.trim() !== '');
      return (reasonLine === 'first' ? lines[0] : lines.at(-1))?.trim() ?? '';
    };
    const detail = (
      line(result.stderr) ||
      line(result.stdout) ||
      `exit ${result.code}`
    ).slice(0, 220);
    throw new Error(`setup: ${label} failed: ${detail}`);
  }
}

function writeAtomically(path: string, content: string, mode: number) {
  if (!isAbsolute(path))
    throw new Error(`setup: ${path.slice(0, 80)} is not an absolute path`);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.setup-${process.pid}`;
  // A file or link left at the temporary name by a killed run goes first; the
  // new one is created, never opened through whatever is there.
  rmSync(temporary, { force: true });
  writeFileSync(temporary, content, { mode, flag: 'wx' });
  chmodSync(temporary, mode);
  renameSync(temporary, path);
}

/** Make one change. Only the engine calls it, for a change a step planned. */
export async function makeChange(change: Change, deps: MakeDeps) {
  switch (change.kind) {
    case 'github': {
      if (!GITHUB_PATH.test(change.path))
        throw new Error(
          `setup: ${change.path.slice(0, 80)} is not a GitHub API path`,
        );
      const args = ['api', '--method', change.method, change.path];
      if (change.body !== undefined) args.push('--input', '-');
      check(
        deps.run(
          'gh',
          args,
          change.body === undefined
            ? deps.env
              ? { env: deps.env }
              : undefined
            : {
                input: JSON.stringify(change.body),
                ...(deps.env ? { env: deps.env } : {}),
              },
        ),
        `GitHub ${change.method} ${change.path}`,
      );
      return;
    }
    case 'file':
      writeAtomically(change.path, change.content, change.mode ?? 0o600);
      return;
    case 'repo-file': {
      const problem = repoFileProblem(change);
      if (problem) throw new Error(`setup: ${problem}`);
      const path = contentsPath(change.repo, change.path);
      // The contents API refuses a write whose `sha` is not the branch's
      // file now, so a file changed since the preview is never overwritten.
      check(
        deps.run('gh', ['api', '--method', 'PUT', path, '--input', '-'], {
          ...(deps.env ? { env: deps.env } : {}),
          input: JSON.stringify({
            message: change.message,
            content: Buffer.from(change.content, 'utf8').toString('base64'),
            branch: change.branch,
            ...(change.previous ? { sha: change.previous.sha } : {}),
          }),
        }),
        `GitHub PUT ${path}`,
      );
      return;
    }
    case 'launchd': {
      const path = launchdPlistPath(deps.userHome, change.label);
      writeAtomically(path, change.plist, 0o644);
      const domain = `gui/${deps.uid}`;
      // An agent loaded from an older plist keeps it until it is booted out.
      deps.run('launchctl', ['bootout', `${domain}/${change.label}`]);
      check(
        deps.run('launchctl', ['bootstrap', domain, path]),
        `launchctl bootstrap ${change.label}`,
      );
      return;
    }
    case 'command':
      if (!COMMAND_NAME.test(change.command))
        throw new Error(
          `setup: ${change.command.slice(0, 80)} is not a command name or path`,
        );
      check(
        deps.run(change.command, change.args, {
          timeoutMs: 15 * 60_000,
          group: true,
          ...(deps.env ? { env: deps.env } : {}),
        }),
        shellLine(change.command, change.args),
        'last',
      );
      return;
    case 'manual':
      await deps.waitForPerson(change);
      return;
  }
}

/** `gh` groups whose listed verbs only read. */
const GH_READS: Readonly<Record<string, readonly string[]>> = {
  auth: ['status'],
  issue: ['list', 'status', 'view'],
  label: ['list'],
  pr: ['checks', 'diff', 'list', 'status', 'view'],
  release: ['list', 'view'],
  repo: ['list', 'view'],
  ruleset: ['check', 'list', 'view'],
  run: ['list', 'view'],
  search: ['code', 'commits', 'issues', 'prs', 'repos'],
  secret: ['list'],
  variable: ['get', 'list'],
  workflow: ['list', 'view'],
};

/** The GraphQL documents a read-only phase may send: each one is a query. */
const GRAPHQL_READS: ReadonlySet<string> = new Set([PULL_QUERY, QUEUE_QUERY]);

/**
 * A GraphQL call that only reads: `api graphql`, then `-f`/`-F` fields alone,
 * one of them `query=` naming a document listed in GRAPHQL_READS verbatim. A
 * `-F` field is a number, since gh reads `-F name=@path` from a file.
 */
function graphqlReads(args: readonly string[]) {
  if (args[0] !== 'api' || args[1] !== 'graphql') return false;
  const fields = args.slice(2);
  if (fields.length % 2) return false;
  let queries = 0;
  for (let i = 0; i < fields.length; i += 2) {
    const flag = fields[i]!;
    const field = fields[i + 1]!;
    const equals = field.indexOf('=');
    const name = field.slice(0, equals);
    const value = field.slice(equals + 1);
    if (equals < 1 || !/^[A-Za-z][A-Za-z0-9]*$/.test(name)) return false;
    if (name === 'query') {
      if (flag !== '-f' || !GRAPHQL_READS.has(value)) return false;
      queries++;
    } else if (flag === '-F') {
      if (!/^-?\d{1,15}$/.test(value)) return false;
    } else if (flag !== '-f') return false;
  }
  return queries === 1;
}

function ghReads(args: readonly string[]) {
  const [group, verb] = args;
  if (group === 'api')
    // A GraphQL call can be a mutation whatever its method, so only a listed
    // query document is a read.
    return (
      graphqlReads(args) ||
      (!ghWrites(args) &&
        !ghApiArgs(args).positional.some((path) =>
          /(^|\/)graphql\/?(\?|$)/.test(path),
        ))
    );
  if (group === '--version' || group === 'version') return args.length === 1;
  // `auth status --show-token` prints the token.
  if (group === 'auth' && args.some((arg) => /^(-t|--show-token)/.test(arg)))
    return false;
  return (GH_READS[group ?? ''] ?? []).includes(verb ?? '');
}

/** `git` subcommands that only read, given no option that writes a file. */
const GIT_READS = new Set([
  'describe',
  'diff',
  'for-each-ref',
  'log',
  'ls-files',
  'merge-base',
  'rev-list',
  'rev-parse',
  'show',
  'status',
]);

/**
 * A git command line without its leading `-C <dir>`, or null when it sets
 * configuration: `-c core.fsmonitor=<program>` or `-c diff.external=<program>`
 * makes any read run a program.
 */
function gitSubcommand(args: readonly string[]) {
  let i = 0;
  while (args[i] === '-C') i += 2;
  if (args.slice(0, i + 1).some((arg) => /^(-c|--config-env)/.test(arg)))
    return null;
  return args.slice(i);
}

function gitReads(args: readonly string[]) {
  // The workspace guards disable repository hooks and index refresh. Accept
  // only these complete invocations, never an arbitrary -c or worktree edit.
  const prefix = args[0] === '--no-optional-locks' ? 1 : 0;
  const offset =
    prefix === 1 && args[1] === '-c' && args[2] === 'core.fsmonitor=false'
      ? 3
      : prefix;
  if (args[offset] === '-C' && args[offset + 1]?.startsWith('/')) {
    const rest = args.slice(offset + 2).join(' ');
    if (rest === 'worktree list --porcelain' && args.length === offset + 5)
      return true;
    if (
      prefix === 1 &&
      ((args.length === offset + 6 &&
        rest === 'ls-files --others --exclude-standard -z') ||
        (args.length === offset + 6 &&
          rest === 'status --porcelain=v1 --untracked-files=all --ignored') ||
        (args.length === offset + 5 &&
          [
            'status --porcelain=v1 --untracked-files=normal',
            'status --porcelain=v1 --untracked-files=all',
          ].includes(rest)))
    )
      return true;
  }
  const command = gitSubcommand(args);
  if (!command) return false;
  const [sub, ...rest] = command;
  if (sub === undefined || sub.startsWith('-c')) return false;
  if (sub === '--version' || sub === 'version') return rest.length === 0;
  // `--output=<file>` writes the diff or log to a file; an external diff, a
  // text conversion, a filter driver or another upload-pack runs a program.
  if (
    rest.some((arg) =>
      /^--(output|ext-diff|textconv|filters|upload-pack|exec)/.test(arg),
    ) ||
    (sub === 'ls-remote' && rest.some((arg) => /^-u/.test(arg)))
  )
    return false;
  if (GIT_READS.has(sub)) return true;
  const options = rest.filter((arg) => arg.startsWith('-'));
  const positional = rest.filter((arg) => !arg.startsWith('-'));
  const only = (allowed: readonly string[]) =>
    options.every((option) => allowed.includes(option));
  switch (sub) {
    // Both take any unambiguous abbreviation of a long option (`--upl=` for
    // `--upload-pack`, `--textc` for `--textconv`), so only listed ones pass.
    case 'ls-remote':
      return only([
        '--branches',
        '--heads',
        '--tags',
        '--refs',
        '-b',
        '-h',
        '-t',
        '-q',
        '--quiet',
        '--symref',
        '--exit-code',
      ]);
    case 'cat-file':
      return only(['-t', '-s', '-e', '-p', '--batch-check']);
    case 'config':
      return (
        options.some((arg) =>
          ['--get', '--get-all', '--get-regexp', '--list', '-l'].includes(arg),
        ) &&
        only([
          '--get',
          '--get-all',
          '--get-regexp',
          '--list',
          '-l',
          '--local',
          '--global',
          '--null',
          '-z',
          '--show-origin',
        ])
      );
    case 'remote':
      return (
        (positional.length === 0 && only(['-v', '--verbose'])) ||
        (positional[0] === 'get-url' &&
          positional.length === 2 &&
          only(['--push', '--all']))
      );
    case 'symbolic-ref':
      // A second name points the first at it, and --delete removes it.
      return positional.length === 1 && only(['-q', '--quiet', '--short']);
    case 'worktree':
      return positional[0] === 'list' && only(['--porcelain', '-v', '-z']);
    case 'branch':
      return (
        positional.length === 0 &&
        only(['--list', '-a', '-r', '--show-current', '-v', '-vv'])
      );
    default:
      return false;
  }
}

function securityReads(args: readonly string[]) {
  const [sub, ...rest] = args;
  switch (sub) {
    case 'find-generic-password':
    case 'find-internet-password':
      // -w and -g print the password itself.
      return !rest.some((arg) => /^-[a-zA-Z]*[wg]/.test(arg));
    case 'list-keychains':
      // -s sets the search list.
      return (
        rest.length === 0 ||
        (rest.length === 2 &&
          rest[0] === '-d' &&
          ['user', 'system', 'common', 'dynamic'].includes(rest[1]!))
      );
    case 'show-keychain-info':
      return rest.length <= 1;
    default:
      return false;
  }
}

/**
 * The options a `systemctl --user` or `loginctl` read may pass: which
 * properties to print and how. Any other option (`--host` runs ssh, `--machine`
 * reaches a container) is refused.
 */
const UNIT_READ_OPTION =
  /^--(property=[A-Za-z]+(,[A-Za-z]+)*|value|no-pager|lines=\d+)$/;
const unitReadArgs = (args: readonly string[]) =>
  args.every((arg) => !arg.startsWith('-') || UNIT_READ_OPTION.test(arg));

/** `systemctl --user` reads a job's record or its unit, and nothing it says starts or stops one. */
function systemctlReads(args: readonly string[]) {
  return (
    args[0] === '--user' &&
    ['show', 'status', 'cat', 'is-active', 'is-enabled', 'is-failed'].includes(
      args[1] ?? '',
    ) &&
    unitReadArgs(args.slice(2))
  );
}

/** `loginctl show-user` reads whether a user's jobs outlive their logout. */
function loginctlReads(args: readonly string[]) {
  return args[0] === 'show-user' && unitReadArgs(args.slice(1));
}

function paseoReads(args: readonly string[]) {
  const id = args[1] ?? '';
  if (/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/.test(id)) {
    if (args.length === 3 && args[0] === 'inspect' && args[2] === '--json')
      return true;
    if (
      args.length === 7 &&
      args[0] === 'logs' &&
      args.slice(2).join(' ') === '--tail 1 --filter text --json'
    )
      return true;
  }
  if (
    args.length === 4 &&
    args.join(' ') === 'workspace ls --json --background'
  )
    return true;
  if (
    args.length === 4 &&
    ['ls --json --background --global', 'ls --global --all --json'].includes(
      args.join(' '),
    )
  )
    return true;
  if (
    args.length === 3 &&
    args[0] === 'inspect' &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(args[1]!) &&
    args[2] === '--json'
  )
    return true;
  if (
    args.length === 4 &&
    args[0] === 'provider' &&
    args[1] === 'models' &&
    /^[a-z][a-z0-9-]*$/.test(args[2]!) &&
    args[3] === '--json'
  )
    return true;
  if (args.length === 1 && ['--version', '-v', '-V'].includes(args[0]!))
    return true;
  if (args.length === 2 && args[0] === 'status' && args[1] === '--json')
    return true;
  // The session listings, plain and global (runtime/paseo.ts).
  if (
    args[0] === 'ls' &&
    args[1] === '--json' &&
    args[2] === '--background' &&
    (args.length === 3 || (args.length === 4 && args[3] === '--global'))
  )
    return true;
  if (
    args.length === 3 &&
    (args[0] === 'provider' || args[0] === 'usage' || args[0] === 'project') &&
    args[1] === 'ls' &&
    args[2] === '--json'
  )
    return true;
  if (
    args.length === 4 &&
    args[0] === 'usage' &&
    args[1] === 'ls' &&
    args[2] === '--refresh' &&
    args[3] === '--json'
  )
    return true;
  return false;
}

function claudeReads(args: readonly string[]) {
  return (
    (args.length === 1 && ['--version', '-v', '-V'].includes(args[0]!)) ||
    (args.length === 3 &&
      args[0] === 'auth' &&
      args[1] === 'status' &&
      args[2] === '--json')
  );
}

function codexReads(args: readonly string[]) {
  return (
    (args.length === 1 && ['--version', '-v', '-V'].includes(args[0]!)) ||
    (args.length === 2 && args[0] === 'login' && args[1] === 'status')
  );
}

function agyReads(args: readonly string[]) {
  return (
    (args.length === 1 && ['--version', '-v', '-V'].includes(args[0]!)) ||
    (args.length === 1 && args[0] === 'usage')
  );
}

function brewReads(args: readonly string[]) {
  return (
    args.length === 1 &&
    ['--version', '-v', '-V', '--prefix'].includes(args[0]!)
  );
}

/** Programs a probe may run with any arguments: each only reports. */
const REPORTERS = new Set(['sw_vers', 'uname', 'whoami', 'id']);

/**
 * Whether a read-only phase may run a command. `gh`, `git`, `launchctl`,
 * `systemctl`, `loginctl`, `security`, `paseo`, `claude`, `codex` and `brew` run only in the forms
 * listed here. Any other program runs only to report its version, or when it
 * only ever reports (REPORTERS). A step that needs another probe adds its form
 * here, where review sees it. The state step's owner-key read fetches the
 * factory checkout's origin/main outside this runner, as the doctor always has.
 */
export function readsOnly(command: string, args: readonly string[]) {
  if (isDashboardProbe(command, args)) return true;
  if (command === 'lsof')
    return args.length === 3 && args.join(' ') === '-n -P -FpRucfn';
  if (command === 'ps')
    return (
      args.length === 4 &&
      args[0] === '-o' &&
      args[2] === '-p' &&
      ((args[1] === 'lstart=' && /^[1-9]\d*$/.test(args[3]!)) ||
        (args[1] === 'pid=,lstart=' &&
          /^[1-9]\d*(?:,[1-9]\d*)*$/.test(args[3]!)))
    );
  switch (command) {
    case 'gh':
      return ghReads(args);
    case 'git':
      return gitReads(args);
    case 'launchctl':
      return ['print', 'list', 'blame', 'print-disabled'].includes(
        args[0] ?? '',
      );
    case 'systemctl':
      return systemctlReads(args);
    case 'loginctl':
      return loginctlReads(args);
    case 'security':
      return securityReads(args);
    case 'paseo':
      return paseoReads(args);
    case 'claude':
      return claudeReads(args);
    case 'codex':
      if (args.length === 2 && args[0] === 'debug' && args[1] === 'models')
        return true;
      return codexReads(args);
    case 'agy':
      if (args.length === 1 && args[0] === 'models') return true;
      return agyReads(args);
    case 'brew':
      return brewReads(args);
    default:
      return (
        REPORTERS.has(command) ||
        (args.length === 1 && ['--version', '-v', '-V'].includes(args[0]!))
      );
  }
}

/**
 * The environment a git read runs in: no `GIT_*` variable but its own lock
 * switch. Many of them add configuration (`GIT_CONFIG_GLOBAL`,
 * `GIT_CONFIG_COUNT`), name a program (`GIT_SSH_COMMAND`, `GIT_EXTERNAL_DIFF`,
 * `GIT_EXEC_PATH`) or write a file (`GIT_TRACE`), any of which would let a read
 * run a program or change something as `-c` would.
 */
export function gitReadEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept = Object.fromEntries(
    Object.entries(env).filter(([name]) => !name.startsWith('GIT_')),
  );
  return { ...kept, GIT_OPTIONAL_LOCKS: '0' };
}

/**
 * A runner that refuses every command `readsOnly` does not take. Git runs
 * without its optional locks, so a `git status` never takes `index.lock` in
 * a checkout a job is using.
 */
export function readOnlyRunner(run: Runner, phase: string): Runner {
  return (command, args, options) => {
    if (!readsOnly(command, args))
      throw new Error(
        `setup: ${phase} is read-only: refused ${shellLine(command, args.slice(0, 4))}`,
      );
    // Node preload, coverage and proxy settings can change even a fixed read.
    if (isDashboardProbe(command, args))
      return run(command, args, probeOptions());
    if (command !== 'git') return run(command, args, options);
    return run(command, args, {
      ...options,
      env: gitReadEnv(options?.env ?? process.env),
    });
  };
}
