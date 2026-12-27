import { installationName } from '../../installation.ts';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  openSync,
  mkdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Cursor, Request } from '../../runner-daemon.ts';
import type { RemoteHost } from '../settings.ts';
import {
  chunkBytes,
  REMOTE_TURN_LIMITS,
  type RemoteTurnLimits,
} from './remote-limits.ts';
import type { TurnHost } from './turn-host.ts';
import type { SessionStore } from './store.ts';

export type Call = (request: Request) => unknown;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pins(path: string) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 1048576)
      throw Error('invalid known_hosts');
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export class RunnerRefusal extends Error {}

export function sshCall(
  home: string,
  host: RemoteHost,
  env: NodeJS.ProcessEnv = process.env,
): Call {
  const dir = join(home, 'hosts');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const quote = (path: string) =>
    '"' + path.replaceAll('%', '%%').replaceAll('"', '\\"') + '"';
  return (request) => {
    const pin = join(dir, 'known_hosts');
    const stamp = createHash('sha256')
      .update(
        JSON.stringify([home, host.name, host.ssh, installationName(env)]),
      )
      .update(pins(pin))
      .digest('hex')
      .slice(0, 32);
    const { status, stdout } = spawnSync(
      'ssh',
      [
        '-o',
        'BatchMode=yes',
        '-o',
        'ForwardAgent=no',
        '-o',
        'ForwardX11=no',
        '-o',
        'ClearAllForwardings=yes',
        '-o',
        'PermitLocalCommand=no',
        '-o',
        'RequestTTY=no',
        '-o',
        'ServerAliveInterval=2',
        '-o',
        'ServerAliveCountMax=2',

        '-o',
        'VerifyHostKeyDNS=no',
        '-o',
        'CheckHostIP=no',
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        'GlobalKnownHostsFile=none',
        '-o',
        'UpdateHostKeys=no',
        '-o',
        'UserKnownHostsFile=' + quote(pin),
        '-o',
        'ControlMaster=auto',
        '-o',
        'ControlPersist=60',
        '-o',
        'ControlPath=' + stamp,
        '-o',
        'ConnectTimeout=4',
        '--',
        host.ssh,
        'crewmill-runner call ' + (installationName(env) ?? 'default'),
      ],
      {
        cwd: dir,
        input: JSON.stringify(request) + '\n',
        encoding: 'utf8',
        timeout: 10000,
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    if (status !== 0) throw Error('runner connection failed');
    const reply = JSON.parse(stdout);
    if (!object(reply)) throw Error('invalid runner reply');
    if (!Object.hasOwn(reply, 'result'))
      throw new RunnerRefusal('runner refused request');
    return reply.result;
  };
}

/** A stream's chunk from a poll answer: canonical base64 of at most `limit` bytes. */
function bytes(value: unknown, limit: number) {
  if (typeof value !== 'string' || value.length > 4 * Math.ceil(limit / 3))
    throw Error('invalid stream');
  const data = Buffer.from(value, 'base64');
  if (data.length > limit || data.toString('base64') !== value)
    throw Error('invalid stream');
  return data;
}

/** A stream's size from a poll answer: at least what the installation holds and the chunk brings. */
function streamSize(value: unknown, offset: number, chunk: Buffer) {
  if (!Number.isSafeInteger(value) || (value as number) < offset + chunk.length)
    throw Error('invalid stream size');
  return value as number;
}

export function sshHost(
  name: string,
  store: SessionStore,
  call: Call,
  limits: RemoteTurnLimits = REMOTE_TURN_LIMITS,
): TurnHost {
  let root: string;
  function home() {
    if (!root) {
      const hello = call({ version: 1, op: 'hello' }) as {
        home: string;
        version: number;
      };
      if (
        !object(hello) ||
        hello.version !== 1 ||
        typeof hello.home !== 'string' ||
        !/^\/[\w./ -]+$/.test(hello.home) ||
        hello.home.includes('..')
      )
        throw Error('invalid runner home');
      root = hello.home;
    }
    return root;
  }
  const sessionFolder = (id: string) => join(home(), 'sessions', id);
  return {
    name,
    sessionFolder,
    get scratch() {
      return join(home(), 'scratch');
    },
    turnFolder: (id, n) => join(sessionFolder(id), 'turns', String(n)),
    mcpConfigPath: (id) => join(sessionFolder(id), 'mcp.json'),
    refusal: () => null,
    start(launch) {
      const answer = call({ version: 1, op: 'start', launch }) as {
        pid: number;
        error?: string;
        retryLater?: boolean;
      };
      if (!object(answer)) throw Error('invalid start');
      if (typeof answer.error === 'string')
        return {
          error:
            'runner refused start: ' +
            answer.error.slice(0, 200).replace(/[^ -~]/g, '?'),
          retryLater: answer.retryLater === true,
        };
      if (!Number.isSafeInteger(answer.pid) || answer.pid < 0)
        throw Error('invalid start');
      return { pid: answer.pid };
    },
    poll(turns) {
      if (!turns.length) return [];
      const paths = turns.map((t) => {
        const dir = store.turnPath(t.session, t.n);
        return [join(dir, 'output.jsonl'), join(dir, 'stderr.log')] as const;
      });
      const size = (path: string) =>
        statSync(path, { throwIfNoEntry: false })?.size ?? 0;
      const limit = chunkBytes(limits, turns.length);
      const cursors = turns.map(({ session, n }, i) => ({
        turn: { session, n },
        output: size(paths[i]![0]),
        stderr: size(paths[i]![1]),
        limit,
      }));
      const reply = call({ version: 1, op: 'batch', turns: cursors });
      if (!Array.isArray(reply) || reply.length !== turns.length)
        throw Error('invalid poll count');
      // Every answer is checked before any byte is kept, so a forged one
      // keeps none of the batch's.
      const chunks = reply.map((item, i) => {
        const expected: Cursor = cursors[i]!;
        if (
          !object(item) ||
          !object(item.turn) ||
          item.turn.session !== expected.turn.session ||
          item.turn.n !== expected.turn.n ||
          item.output !== expected.output ||
          item.stderr !== expected.stderr ||
          !object(item.data) ||
          (item.data.unavailable !== true &&
            item.data.missing !== true &&
            typeof item.data.running !== 'boolean')
        )
          throw Error('invalid poll key or offset');
        if (item.data.unavailable === true) return 'unavailable' as const;
        if (item.data.missing === true) return 'missing' as const;
        const output = bytes(item.data.output, limit);
        const stderr = bytes(item.data.stderr, limit);
        return {
          running: item.data.running as boolean,
          output,
          stderr,
          outputSize: streamSize(item.data.outputSize, expected.output, output),
          stderrSize: streamSize(item.data.stderrSize, expected.stderr, stderr),
        };
      });
      return chunks.map((chunk, i) => {
        if (typeof chunk === 'string') return chunk;
        const { running, output, stderr, outputSize, stderrSize } = chunk;
        // A stream past its cap keeps none of this answer: what it holds
        // stays, and the turn is stopped (docs/plans/remote-runtime.md,
        // "Bounds on a remote turn").
        if (outputSize > limits.outputBytes) return 'output-cap' as const;
        if (stderrSize > limits.stderrBytes) return 'stderr-cap' as const;
        const [out, err] = paths[i]!;
        appendFileSync(out, output, { mode: 0o600 });
        appendFileSync(err, stderr, { mode: 0o600 });
        if (running) return true;
        const cursor = cursors[i]!;
        return cursor.output + output.length < outputSize ||
          cursor.stderr + stderr.length < stderrSize
          ? ('draining' as const)
          : false;
      });
    },
    signal({ session, n }, signal) {
      const answer = call({
        version: 1,
        op: 'signal',
        turn: { session, n },
        signal,
      });
      if (!object(answer) || typeof answer.running !== 'boolean')
        throw Error('invalid signal answer');
      return answer.running;
    },
    finish() {
      /* runner settles the group before answering */
    },
    leaders() {
      throw Error('remote starts use durable keys');
    },
    git() {
      throw Error('remote workspaces unavailable');
    },
  };
}
