// How a Change record is previewed and how it is made. The preview prints the
// exact call, file, agent or command; `makeChange` is the only code in setup
// that changes anything, and the engine reaches it only through a step's
// `context.perform`, which refuses a change the step did not plan.
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { ghWrites } from '../public-text.ts';
import type { Runner } from '../runner.ts';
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

/** Where a launchd agent's property list goes. */
export function launchdPlistPath(userHome: string, label: string) {
  if (!LAUNCHD_LABEL.test(label))
    throw new Error(`setup: launchd label ${label.slice(0, 60)} is not valid`);
  return join(userHome, 'Library', 'LaunchAgents', `${label}.plist`);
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
    case 'launchd':
      return {
        heading: `load launchd agent ${change.label} from ${launchdPlistPath(userHome, change.label)}: ${change.summary}`,
        detail: change.plist.replace(/\n$/, '').split('\n'),
      };
    case 'command':
      return {
        heading: `run ${shellLine(change.command, change.args)}: ${change.summary}`,
        detail: [],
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
  /** Shows a manual change to the person and resolves once they are done. */
  waitForPerson: (change: Extract<Change, { kind: 'manual' }>) => Promise<void>;
}

function check(result: ReturnType<Runner>, what: string) {
  if (result.code !== 0)
    throw new Error(
      `setup: ${what} failed: ${result.stderr.trim().split('\n')[0] ?? ''}`.slice(
        0,
        400,
      ),
    );
}

function writeAtomically(path: string, content: string, mode: number) {
  if (!isAbsolute(path))
    throw new Error(`setup: ${path.slice(0, 80)} is not an absolute path`);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.setup-${process.pid}`;
  writeFileSync(temporary, content, { mode });
  chmodSync(temporary, mode);
  renameSync(temporary, path);
}

/** Make one change. Only the engine calls it, for a change a step planned. */
export async function makeChange(change: Change, deps: MakeDeps) {
  switch (change.kind) {
    case 'github': {
      const args = ['api', '--method', change.method, change.path];
      if (change.body !== undefined) args.push('--input', '-');
      check(
        deps.run(
          'gh',
          args,
          change.body === undefined
            ? undefined
            : { input: JSON.stringify(change.body) },
        ),
        `GitHub ${change.method} ${change.path}`,
      );
      return;
    }
    case 'file':
      writeAtomically(change.path, change.content, change.mode ?? 0o600);
      return;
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
      check(
        deps.run(change.command, change.args, {
          timeoutMs: 15 * 60_000,
          group: true,
        }),
        shellLine(change.command, change.args),
      );
      return;
    case 'manual':
      await deps.waitForPerson(change);
      return;
  }
}

/** Commands a read-only phase may not run: they change GitHub or launchd. */
export function writesSomething(command: string, args: readonly string[]) {
  if (command === 'gh') return ghWrites(args);
  if (command === 'launchctl')
    return !['print', 'list', 'blame', 'print-disabled'].includes(
      args[0] ?? '',
    );
  if (command === 'git') return ['push', 'update-ref'].includes(args[0] ?? '');
  return false;
}

/** A runner that refuses every command `writesSomething` names. */
export function readOnlyRunner(run: Runner, phase: string): Runner {
  return (command, args, options) => {
    if (writesSomething(command, args))
      throw new Error(
        `setup: ${phase} is read-only: refused ${shellLine(command, args.slice(0, 4))}`,
      );
    return run(command, args, options);
  };
}
