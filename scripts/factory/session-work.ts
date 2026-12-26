// What of its own a session still has running on this machine: archiving a
// session ends its processes, so the recycle job waits for a running test.
//
// A process belongs to the session whose ID it or its nearest parent carries
// in a runtime's session variable (Paseo's PASEO_AGENT_ID, the standalone
// runtime's CREWMILL_SESSION_ID). `ps -E` shows environments, which hold
// credentials: only that one ID is read from them, and nothing of a command
// line leaves this module.
import { readFileSync } from 'node:fs';
import { realRunner, type Runner } from './runner.ts';
import { SESSION_ID_VARIABLES } from './runtime/runtime.ts';

const SESSION_ID_IN_ENV = new RegExp(
  ` (?:${SESSION_ID_VARIABLES.join('|')})=([0-9a-f-]{36})(?= |$)`,
  'g',
);

/** The commands that make a session busy, matched against arguments only. */
const WORK: readonly [RegExp, string][] = [
  [
    /(^|[\s/])(crewmill|factory|factory\.ts) (release|staging-reset|factory-merge|landed)(\s|$)|(^|[\s/])(release|deploy)\.sh(\s|$)|(^|[\s/])gh pr merge(\s|$)/,
    'a landing or deploy',
  ],
  [/scripts\/program\/heavy\.sh(\s|$)/, 'a heavy run'],
  [/scripts\/program\/remote-test\.sh(\s|$)/, 'a remote test'],
  [/(^|[/\s(])vitest(\.mjs)?([\s)]|$)/, 'a Vitest run'],
  [/playwright(\/test)?(\/cli\.js)?\s+test(\s|$)/, 'a Playwright run'],
  [/(^|\s)pr:check(\s|$)/, 'a pr:check run'],
];

/**
 * An agent's own host process, whose arguments carry prompts and settings, and
 * a tool shell, whose text can name any command it only waits for: the work
 * itself runs as their children.
 */
const NOT_WORK = /^(\S*\/)?(claude|codex)(\s|$)|^(\S*\/)?(ba|z)?sh\s+-c(\s|$)/;

export interface Work {
  pid: number;
  what: string;
}

const ROW = /^\s*(\d+)\s+(\d+)\s+(.*)$/;
const ENV_ROW = /^\s*(\d+)\s+(.*)$/;

/**
 * What the session still runs, or `unread` when the processes or their
 * environments cannot be read: `self`, a process of this user whose environment
 * must show, is how that is known.
 */
export function sessionWork(
  run: Runner,
  agentId: string,
  self: number = process.pid,
  procEnv = process.platform === 'linux' && run === realRunner
    ? (pid: number) => readFileSync(`/proc/${pid}/environ`, 'utf8')
    : undefined,
): Work | null | 'unread' {
  const plain = run('ps', ['-axww', '-o', 'pid=,ppid=,command=']);
  const linux = procEnv !== undefined;
  const withEnv = linux
    ? { code: 0, stdout: '' }
    : run('ps', ['-axEww', '-o', 'pid=,command=']);
  if (plain.code !== 0 || withEnv.code !== 0) return 'unread';
  const processes = new Map<number, { parent: number; args: string }>();
  for (const line of plain.stdout.split('\n')) {
    const row = ROW.exec(line);
    if (row)
      processes.set(Number(row[1]), {
        parent: Number(row[2]),
        args: row[3]!.trimEnd(),
      });
  }
  const environments = new Map<number, string>();
  for (const line of withEnv.stdout.split('\n')) {
    const row = ENV_ROW.exec(line);
    if (!row) continue;
    const args = processes.get(Number(row[1]))?.args;
    if (args !== undefined && row[2]!.startsWith(`${args} `))
      environments.set(Number(row[1]), row[2]!.slice(args.length));
  }
  if (linux) {
    for (const pid of processes.keys()) {
      try {
        const values = procEnv(pid).split('\0');
        environments.set(
          pid,
          ' ' +
            values
              .filter(
                (value) =>
                  value.startsWith('PATH=') ||
                  SESSION_ID_VARIABLES.some((name) =>
                    value.startsWith(name + '='),
                  ),
              )
              .join(' '),
        );
      } catch {
        // A process can exit between ps and the read.
      }
    }
  }
  if (!/ PATH=/.test(environments.get(self) ?? '')) return 'unread';
  // Every ID the nearest environment with one shows: another value can quote
  // an ID too, and in doubt the run counts for each, which only delays.
  const owners = (pid: number) => {
    const seen = new Set<number>();
    for (let at = pid; at > 1 && !seen.has(at);) {
      seen.add(at);
      const ids = [
        ...(environments.get(at) ?? '').matchAll(SESSION_ID_IN_ENV),
      ].map((match) => match[1]);
      if (ids.length) return ids;
      at = processes.get(at)?.parent ?? 0;
    }
    return [];
  };
  for (const [pid, { args }] of processes) {
    if (NOT_WORK.test(args)) continue;
    const what = WORK.find(([pattern]) => pattern.test(args))?.[1];
    if (what && owners(pid).includes(agentId)) return { pid, what };
  }
  return null;
}
