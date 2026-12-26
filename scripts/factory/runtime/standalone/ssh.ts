import { installationName } from '../../installation.ts';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Cursor, Request } from '../../runner-daemon.ts';
import type { RemoteHost } from '../settings.ts';
import type { TurnHost } from './turn-host.ts';
import type { SessionStore } from './store.ts';

export type Call = (request: Request) => unknown;

export function sshCall(home: string, host: RemoteHost): Call {
  const dir = join(home, 'hosts');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const quote = (path: string) =>
    '"' + path.replaceAll('%', '%%').replaceAll('"', '\\"') + '"';
  return (request) => {
    const pin = join(dir, 'known_hosts');
    const stamp = createHash('sha256')
      .update(home)
      .update(host.name)
      .update(host.ssh)
      .update(readFileSync(pin))
      .digest('hex')
      .slice(0, 32);
    const { status, stdout } = spawnSync(
      'ssh',
      [
        '-o',
        'BatchMode=yes',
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
        'crewmill-runner call ' + (installationName() ?? 'default'),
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
    if (!Object.hasOwn(reply, 'result')) throw Error('runner refused request');
    return reply.result;
  };
}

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
    if (!root) {
      const hello = call({ version: 1, op: 'hello' }) as {
        home: string;
        version: number;
      };
      if (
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
      };
      if (typeof answer.error === 'string')
        return { error: 'runner refused start' };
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
          item.turn.session !== expected.turn.session ||
          item.turn.n !== expected.turn.n ||
          item.output !== expected.output ||
          item.stderr !== expected.stderr ||
          typeof item.data.running !== 'boolean'
        )
          throw Error('invalid poll key or offset');
        return {
          running: item.data.running as boolean,
          output: bytes(item.data.output),
          stderr: bytes(item.data.stderr),
        };
      });
      return chunks.map(({ running, output, stderr }, i) => {
        const [out, err] = paths[i]!;
        appendFileSync(out, output);
        appendFileSync(err, stderr);
        return running || output.length === 65536 || stderr.length === 65536;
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
