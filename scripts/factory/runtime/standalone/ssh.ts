import { installationName } from '../../installation.ts';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  mkdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Cursor, Request } from '../../runner-daemon.ts';
import type { RemoteHost } from '../settings.ts';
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

/**
 * How the installation reaches a host over SSH: the folder its connections
 * run in (`hosts/` in the home, which holds the installation's own pins), the
 * master's control socket there, named after the home, the host, the
 * installation and the pinned keys (a new pin names a new master), and the
 * options every connection takes: only the installation's pins, checked
 * strictly, and nothing of the operator's agent, display or local commands.
 */
export function sshTarget(
  home: string,
  host: RemoteHost,
  env: NodeJS.ProcessEnv = process.env,
): { dir: string; control: string; options: string[] } {
  const dir = join(home, 'hosts');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const quote = (path: string) =>
    '"' + path.replaceAll('%', '%%').replaceAll('"', '\\"') + '"';
  const pin = join(dir, 'known_hosts');
  const control = createHash('sha256')
    .update(JSON.stringify([home, host.name, host.ssh, installationName(env)]))
    .update(pins(pin))
    .digest('hex')
    .slice(0, 32);
  return {
    dir,
    // Relative to `dir`, so the socket's path stays within the length a
    // Unix socket's name may have.
    control,
    options: [
      '-o',
      'BatchMode=yes',
      '-o',
      'ForwardAgent=no',
      '-o',
      'ForwardX11=no',
      '-o',
      'PermitLocalCommand=no',
      '-o',
      'RequestTTY=no',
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
      'ControlPath=' + control,
      '-o',
      'ConnectTimeout=4',
    ],
  };
}

/** Whether the relay's master connection to a host is up: its control socket is there. */
export function masterUp(dir: string, control: string): boolean {
  return (
    lstatSync(join(dir, control), { throwIfNoEntry: false })?.isSocket() ??
    false
  );
}

/**
 * The command line of one call to a host's runner, over the master
 * connection the relay holds (relay/link.ts) and never one of its own.
 */
export function runnerCallCommand(
  home: string,
  host: RemoteHost,
  env: NodeJS.ProcessEnv = process.env,
): { dir: string; control: string; args: string[] } {
  const { dir, control, options } = sshTarget(home, host, env);
  return {
    dir,
    control,
    args: [
      ...options,
      '-o',
      'ClearAllForwardings=yes',
      '-o',
      'ServerAliveInterval=2',
      '-o',
      'ServerAliveCountMax=2',
      '-o',
      'ControlMaster=no',
      // With no live master (a socket a killed master left, or one that
      // ended since masterUp looked), ssh would open a connection of its
      // own, which has no relay forward: this makes that connection fail.
      '-o',
      'ProxyCommand=false',
      '--',
      host.ssh,
      'crewmill-runner call ' + (installationName(env) ?? 'default'),
    ],
  };
}

/** A runner's answer, read: its result, or a refusal. */
export function runnerReply(stdout: string): unknown {
  const reply = JSON.parse(stdout);
  if (!object(reply)) throw Error('invalid runner reply');
  if (!Object.hasOwn(reply, 'result'))
    throw new RunnerRefusal('runner refused request');
  return reply.result;
}

/**
 * Calls to a host's runner, each one short request over the master
 * connection the relay holds, so a turn never starts on a host whose relay
 * forward is down: with no master, a call fails and the host counts as
 * unreachable.
 */
export function sshCall(
  home: string,
  host: RemoteHost,
  env: NodeJS.ProcessEnv = process.env,
): Call {
  return (request) => {
    const { dir, control, args } = runnerCallCommand(home, host, env);
    if (!masterUp(dir, control))
      throw Error('runner connection failed: the relay holds no connection');
    const { status, stdout } = spawnSync('ssh', args, {
      cwd: dir,
      input: JSON.stringify(request) + '\n',
      encoding: 'utf8',
      timeout: 10000,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (status !== 0) throw Error('runner connection failed');
    return runnerReply(stdout);
  };
}

/** The runner's home on its host, from its `hello` answer, checked. */
export function checkedRunnerHome(hello: unknown): string {
  if (
    !object(hello) ||
    hello.version !== 1 ||
    typeof hello.home !== 'string' ||
    !/^\/[\w./ -]+$/.test(hello.home) ||
    hello.home.includes('..')
  )
    throw Error('invalid runner home');
  return hello.home;
}

const runnerHome = (call: Call) =>
  checkedRunnerHome(call({ version: 1, op: 'hello' }));

function bytes(value: unknown) {
  if (typeof value !== 'string' || value.length > 87384)
    throw Error('invalid stream');
  const data = Buffer.from(value, 'base64');
  if (data.length > 65536 || data.toString('base64') !== value)
    throw Error('invalid stream');
  return data;
}

export function sshHost(
  name: string,
  store: SessionStore,
  call: Call,
): TurnHost {
  let root: string;
  function home() {
    if (!root) root = runnerHome(call);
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
      const cursors = turns.map(({ session, n }, i) => ({
        turn: { session, n },
        output: size(paths[i]![0]),
        stderr: size(paths[i]![1]),
      }));
      const reply = call({ version: 1, op: 'batch', turns: cursors });
      if (!Array.isArray(reply) || reply.length !== turns.length)
        throw Error('invalid poll count');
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
        return {
          running: item.data.running as boolean,
          output: bytes(item.data.output),
          stderr: bytes(item.data.stderr),
        };
      });
      return chunks.map((chunk, i) => {
        if (typeof chunk === 'string') return chunk;
        const { running, output, stderr } = chunk;
        const [out, err] = paths[i]!;
        appendFileSync(out, output, { mode: 0o600 });
        appendFileSync(err, stderr, { mode: 0o600 });
        if (running) return true;
        return output.length === 65536 || stderr.length === 65536
          ? ('draining' as const)
          : false;
      });
    },
    signal({ session, n }, signal) {
      call({ version: 1, op: 'signal', turn: { session, n }, signal });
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
