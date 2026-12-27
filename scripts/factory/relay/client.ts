// The relay client on a remote host (docs/plans/remote-runtime.md,
// "Commands, gh and git: the relay"): a turn there runs `crewmill`,
// `crewmill-task` and `gh` as this program (the runner's `bin/` shims, first
// on every turn's PATH), which sends the request through the runner's
// `relay.sock`, forwarded to the installation, and prints the answer.
//
//   client.ts <crewmill|crewmill-task|gh> <argument>...
//
// It reads the turn's token from `CREWMILL_RELAY_TOKEN` and the socket from
// `CREWMILL_RELAY_SOCKET`, sends a file argument's content in its place, and
// standard input only when an argument reads it (`-`).
//
// It never sends a request twice:
// - with no relay (no socket, nothing answering, or a relay that is
//   draining), it waits up to 60 seconds, then exits 75 with
//   `relay unavailable: nothing was sent`;
// - once its request is sent, a lost answer exits 76 with
//   `outcome unknown: check before running it again`, since the command may
//   have run (a push, a verdict, a comment) and the relay runs it to its end.
// - a refusal exits 77 with the relay's reason, and nothing ran.
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { isEntryPoint } from '../entry-point.ts';
import { fileArguments, isRelayCommand, type RelayCommand } from './policy.ts';
import {
  EXIT_REFUSED,
  EXIT_UNAVAILABLE,
  EXIT_UNKNOWN,
  MAX_FILE_BYTES,
  RELAY_PROTOCOL,
  type RelayRequest,
} from './protocol.ts';

export interface ClientOptions {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  /** Reads standard input whole. */
  stdin: () => Buffer;
  out: (data: Buffer) => void;
  err: (text: string) => void;
  /** How long to wait for a relay that is not there. */
  waitMs?: number;
  /** Runs git in the turn's folder (request-checks). */
  git?: (args: string[]) => string;
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** A regular file's content, up to the limit; throws with the reason. */
function readArgumentFile(path: string): Buffer {
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw Error(`${path} is not a regular file`);
    if (stat.size > MAX_FILE_BYTES)
      throw Error(`${path} is over ${MAX_FILE_BYTES} bytes`);
    const data = Buffer.alloc(stat.size);
    let read = 0;
    while (read < data.length) {
      const n = readSync(fd, data, read, data.length - read, read);
      if (n <= 0) break;
      read += n;
    }
    return data.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

type Exchange =
  | { sent: false; why: string }
  | { sent: true; answer: Record<string, unknown> | undefined };

/**
 * One connection: wait for the relay's greeting, send the request, read the
 * answer. Nothing counts as sent before the greeting said the relay takes it.
 */
export const GIT_PROBE = '{"gitProbe":1}\n';
export function exchange(
  path: string,
  request: string,
  greetMs: number,
): Promise<Exchange> {
  return new Promise((done) => {
    const socket = createConnection(path);
    // A forward whose relay is not there may hold the connection open
    // without a word: wait for the greeting no longer than the wait left.
    const greeting = setTimeout(
      () => settle({ sent: false, why: 'the relay did not greet' }),
      greetMs,
    );
    let buffer = '';
    let sent = false;
    let settled = false;
    const settle = (result: Exchange) => {
      if (settled) return;
      settled = true;
      clearTimeout(greeting);
      socket.destroy();
      done(result);
    };
    socket.setEncoding('utf8');
    socket.on('error', (error) =>
      settle(
        sent
          ? { sent: true, answer: undefined }
          : { sent: false, why: error.message },
      ),
    );
    socket.on('close', () =>
      settle(
        sent
          ? { sent: true, answer: undefined }
          : {
              sent: false,
              why: 'the connection closed before the relay answered',
            },
      ),
    );
    socket.on('data', (data: string) => {
      buffer += data;
      if (request === GIT_PROBE && buffer.length > 1024)
        return settle({ sent: true, answer: undefined });
      for (;;) {
        const end = buffer.indexOf('\n');
        if (end < 0) return;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let message: Record<string, unknown> | undefined;
        try {
          message = JSON.parse(line) as Record<string, unknown>;
        } catch {
          message = undefined;
        }
        if (!sent) {
          if (message?.draining === true)
            return settle({ sent: false, why: 'the relay is draining' });
          if (message?.ready !== true || message.relay !== RELAY_PROTOCOL)
            return settle({ sent: false, why: 'the relay did not greet' });
          sent = true;
          if (request !== GIT_PROBE) clearTimeout(greeting);
          socket.write(request);
          continue;
        }
        // A relay that started draining as the request came answers that it
        // did not take it.
        if (message?.draining === true)
          return settle({ sent: false, why: 'the relay is draining' });
        return settle({ sent: true, answer: message });
      }
    });
  });
}

/** Run one relayed command; its exit code. */
export async function runClient(options: ClientOptions): Promise<number> {
  const { command, env } = options;
  let args = [...options.args];
  const unavailable = (why: string) => {
    options.err(`relay unavailable: ${why}: nothing was sent\n`);
    return EXIT_UNAVAILABLE;
  };
  if (!isRelayCommand(command)) {
    options.err(`relay: no command ${command}\n`);
    return 2;
  }
  const token = env.CREWMILL_RELAY_TOKEN;
  const path = env.CREWMILL_RELAY_SOCKET;
  if (!token || !path)
    return unavailable(
      'this shell is not in a turn on a remote host (no CREWMILL_RELAY_TOKEN or CREWMILL_RELAY_SOCKET)',
    );
  if (command === 'crewmill-task' && args[0] === 'request-checks') {
    // The command compares the worktree's head with the pull request's: the
    // worktree is here, so its state goes with the request.
    if (args.includes('--worktree-head')) {
      options.err(
        'relay refused: the relay client sends --worktree-head itself\n',
      );
      return EXIT_REFUSED;
    }
    const git =
      options.git ??
      ((gitArgs: string[]) =>
        execFileSync('git', gitArgs, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }));
    try {
      if (git(['status', '--porcelain']).trim()) {
        options.err(
          'refused: the worktree has uncommitted work; commit and push it, then ask\n',
        );
        return 1;
      }
      args = [...args, '--worktree-head', git(['rev-parse', 'HEAD']).trim()];
    } catch (error) {
      options.err(
        `refused: git could not read the worktree: ${(error as Error).message}\n`,
      );
      return 1;
    }
  }
  if (
    command === 'crewmill-task' &&
    (args[0] === 'pr-open' || args[0] === 'pr-edit')
  ) {
    // With no --body-file the command reads the session's description from
    // its scratch root, which is here on the host: name that file, so it
    // goes with the request as any file argument does.
    const named = fileArguments('crewmill-task', args);
    if (
      typeof named !== 'string' &&
      !named.some((file) => file.option === 'body-file')
    ) {
      const scratch = env.FACTORY_SCRATCH;
      const session = env.CREWMILL_SESSION_ID;
      if (!scratch || !session) {
        options.err(
          `relay refused: crewmill-task ${args[0]} needs --body-file, or FACTORY_SCRATCH and CREWMILL_SESSION_ID for its default file\n`,
        );
        return EXIT_REFUSED;
      }
      args = [...args, '--body-file', join(scratch, `pr-body-${session}.md`)];
    }
  }
  const files = fileArguments(command as RelayCommand, args);
  if (typeof files === 'string') {
    options.err(`relay refused: ${files}\n`);
    return EXIT_REFUSED;
  }
  const sentFiles: { arg: number; data: string }[] = [];
  let stdin: Buffer | undefined;
  for (const file of files) {
    if (file.path === '-') {
      stdin ??= options.stdin();
      if (stdin.length > MAX_FILE_BYTES) {
        options.err(`relay: standard input is over ${MAX_FILE_BYTES} bytes\n`);
        return 2;
      }
      continue;
    }
    try {
      sentFiles.push({
        arg: file.index,
        data: readArgumentFile(file.path).toString('base64'),
      });
    } catch (error) {
      options.err(`relay: --${file.option}: ${(error as Error).message}\n`);
      return 2;
    }
  }
  const request: RelayRequest = {
    version: RELAY_PROTOCOL,
    token,
    command: command as RelayCommand,
    args,
    ...(stdin ? { stdin: stdin.toString('base64') } : {}),
    ...(sentFiles.length ? { files: sentFiles } : {}),
  };
  const line = JSON.stringify(request) + '\n';
  const waitMs = options.waitMs ?? 60_000;
  let deadline = Date.now() + waitMs;
  let drained = false;
  for (;;) {
    const result = await exchange(
      path,
      line,
      Math.max(100, Math.min(10_000, deadline - Date.now())),
    );
    if (result.sent) {
      const answer = result.answer;
      if (answer && typeof answer.refused === 'string') {
        options.err(`relay refused: ${answer.refused}\n`);
        return EXIT_REFUSED;
      }
      if (
        !answer ||
        !Number.isSafeInteger(answer.exit) ||
        typeof answer.stdout !== 'string' ||
        typeof answer.stderr !== 'string'
      ) {
        options.err('outcome unknown: check before running it again\n');
        return EXIT_UNKNOWN;
      }
      options.out(Buffer.from(answer.stdout, 'base64'));
      options.err(Buffer.from(answer.stderr, 'base64').toString('utf8'));
      return answer.exit as number;
    }
    const why = result.why;
    // A draining relay is about to be replaced: wait the whole span for the
    // new one from the first time it says so.
    if (why === 'the relay is draining' && !drained) {
      drained = true;
      deadline = Date.now() + waitMs;
    }
    if (Date.now() >= deadline) return unavailable(why);
    await sleep(Math.min(1000, Math.max(0, deadline - Date.now())));
  }
}

if (isEntryPoint(import.meta.url)) {
  const [command = '', ...args] = process.argv.slice(2);
  process.exitCode = await runClient({
    command,
    args,
    env: process.env,
    stdin: () => readFileSync(0),
    out: (data) => process.stdout.write(data),
    err: (text) => process.stderr.write(text),
  });
}
