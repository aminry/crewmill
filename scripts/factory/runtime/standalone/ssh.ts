import { validClones } from '../../runner-review.ts';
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
import { basename, dirname, join, resolve } from 'node:path';
import type { Cursor, Request } from '../../runner-daemon.ts';
import type { RemoteHost } from '../settings.ts';
import {
  chunkBytes,
  REMOTE_TURN_LIMITS,
  type RemoteTurnLimits,
} from './remote-limits.ts';
import type { HostPaths } from '../runtime.ts';
import {
  checkSharedAnswer,
  contentHash,
  copyRefusal,
  hostPaths,
  hostSharedPath,
  readCopy,
  readSynced,
  writeSynced,
  type SharedChange,
  type SharedCopy,
  type SharedCursor,
  type SyncedFiles,
} from './shared-files.ts';
import type { TurnHost, TurnRef } from './turn-host.ts';
import { writeWhole, type SessionStore } from './store.ts';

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
/** No SSH transport. A daemon refusal or a malformed answer is not a disconnect. */
export class RunnerOffline extends Error {
  readonly causeKind: 'master' | 'connection';
  constructor(
    message: string,
    causeKind: 'master' | 'connection' = 'connection',
  ) {
    super(message);
    this.causeKind = causeKind;
  }
}

/** A failed call can leave the SSH connection intact. Only SSH's own
 * connection failure is evidence that the runner host cannot be reached. */
export class RunnerCallFailed extends Error {
  readonly causeKind: 'timeout' | 'daemon';
  constructor(causeKind: 'timeout' | 'daemon') {
    super(
      causeKind === 'timeout'
        ? 'runner call timed out'
        : 'SSH answered but the runner daemon is unavailable',
    );
    this.causeKind = causeKind;
  }
}

export function checkRunnerExit(status: number | null) {
  if (status === 0) return;
  if (status === 255)
    throw new RunnerOffline('runner connection failed (SSH exit 255)');
  throw new RunnerCallFailed(status === null ? 'timeout' : 'daemon');
}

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
      'IdentitiesOnly=yes',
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
      throw new RunnerOffline(
        'runner connection failed: the relay holds no connection',
        'master',
      );
    const { status, stdout } = spawnSync('ssh', args, {
      cwd: dir,
      input: JSON.stringify(request) + '\n',
      encoding: 'utf8',
      timeout:
        request.op === 'git' ||
        request.op === 'scratch' ||
        request.op === 'remove'
          ? 125000
          : 10000,
      maxBuffer: 32 * 1024 * 1024,
    });
    checkRunnerExit(status);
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
): TurnHost &
  Required<Pick<TurnHost, 'scratchEntries' | 'remove'>> & {
    paths(): HostPaths;
  } {
  let hello:
    { home: string; release?: string; containers?: boolean } | undefined;
  const absolute = (value: unknown): value is string =>
    typeof value === 'string' &&
    /^\/[\w./ -]+$/.test(value) &&
    !value.includes('..');
  function greet() {
    if (!hello) {
      const answer = call({ version: 1, op: 'hello' }) as {
        release?: string;
        containers?: boolean;
      };
      hello = {
        home: checkedRunnerHome(answer),
        containers: answer.containers === true,
        ...(absolute(answer.release) ? { release: answer.release } : {}),
      };
    }
    return hello;
  }
  const home = () => greet().home;
  const sessionFolder = (id: string) => join(home(), 'sessions', id);
  // A reply can name only immediate children on the runner. The daemon
  // checks each component again there before it acts.
  function child(value: unknown, root: string) {
    return (
      typeof value === 'string' &&
      value === resolve(value) &&
      dirname(value) === join(home(), root) &&
      !/[\p{Cc}]/u.test(basename(value))
    );
  }
  return {
    name,
    sessionFolder,
    get containers() {
      return greet().containers;
    },
    get scratch() {
      return join(home(), 'scratch');
    },
    turnFolder: (id, n) => join(sessionFolder(id), 'turns', String(n)),
    mcpConfigPath: (id) => join(sessionFolder(id), 'mcp.json'),
    refusal: () => null,
    start(launch, files = []) {
      // Each shared file goes out with the start, so between turns the
      // installation's copy wins; what was sent is what a poll checks the
      // host's copy against.
      const synced: SyncedFiles = { hashes: {}, told: [] };
      const shared: SharedCopy[] = [];
      for (const file of files) {
        const copy = readCopy(file.path);
        const path = hostSharedPath(home(), file.path);
        if (copy.kind === 'file') {
          shared.push({ path, data: copy.data.toString('base64') });
          synced.hashes[file.path] = copy.hash;
        } else {
          // None goes out, and the host's copy goes too: an earlier turn's
          // (another task's handover) must not pass for the current one.
          shared.push({ path, data: null });
          synced.hashes[file.path] = null;
          if (copy.kind !== 'absent')
            store.log(
              launch.session,
              `turn ${launch.n}: shared file ${file.path} not sent: ${copyRefusal(copy)}`,
            );
        }
      }
      if (files.length)
        writeSynced(store.turnPath(launch.session, launch.n), synced);
      const answer = call({
        version: 1,
        op: 'start',
        launch: { ...launch, ...(files.length ? { shared } : {}) },
      }) as {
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
      // A turn's `both` files, by their host paths, and what was last agreed on.
      const mirrors = turns.map((t) => {
        const asked = new Map<string, string>();
        for (const file of t.files ?? [])
          if (file.direction === 'both')
            asked.set(hostSharedPath(home(), file.path), file.path);
        const folder = store.turnPath(t.session, t.n);
        return {
          asked,
          folder,
          synced: asked.size ? readSynced(folder) : { hashes: {}, told: [] },
        };
      });
      const cursors = turns.map(({ session, n }, i) => {
        const { asked, synced } = mirrors[i]!;
        const shared: SharedCursor[] = [...asked].map(([path, local]) => ({
          path,
          hash: synced.hashes[local] ?? null,
        }));
        return {
          turn: { session, n },
          output: size(paths[i]![0]),
          limit,
          stderr: size(paths[i]![1]),
          ...(shared.length ? { shared } : {}),
        };
      });
      const reply = call({ version: 1, op: 'batch', turns: cursors });
      if (!Array.isArray(reply) || reply.length !== turns.length)
        throw Error('invalid poll count');
      // Every answer is checked before anything is written.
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
          shared: checkSharedAnswer(
            item.data.shared,
            new Set(mirrors[i]!.asked.keys()),
          ),
        };
      });
      return chunks.map((chunk, i) => {
        if (typeof chunk === 'string') return chunk;
        const { running, output, stderr, outputSize, stderrSize, shared } =
          chunk;
        // A stream past its cap keeps none of this answer: what it holds
        // stays, and the turn is stopped (docs/plans/remote-runtime.md,
        // "Bounds on a remote turn").
        if (outputSize > limits.outputBytes) return 'output-cap' as const;
        if (stderrSize > limits.stderrBytes) return 'stderr-cap' as const;
        const [out, err] = paths[i]!;
        appendFileSync(out, output, { mode: 0o600 });
        appendFileSync(err, stderr, { mode: 0o600 });
        if (shared.length) takeShared(turns[i]!, mirrors[i]!, shared);
        if (running) return true;
        const cursor = cursors[i]!;
        const remaining = Math.max(
          outputSize - cursor.output - output.length,
          stderrSize - cursor.stderr - stderr.length,
        );
        return remaining > 0 ? { draining: remaining } : false;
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
    git(cwd, args, token) {
      const answer = call({
        version: 1,
        op: 'git',
        cwd,
        args: [...args],
        token,
      });
      if (
        !object(answer) ||
        !Number.isInteger(answer.code) ||
        typeof answer.stdout !== 'string' ||
        typeof answer.stderr !== 'string'
      )
        throw Error('invalid git answer');
      return {
        code: answer.code as number,
        stdout: answer.stdout,
        stderr: answer.stderr,
      };
    },
    scratchEntries(skip, review) {
      const reply = call(
        review
          ? { version: 4, op: 'scratch', review }
          : { version: 1, op: 'scratch' },
      );
      if (
        !object(reply) ||
        !Array.isArray(reply.scratch) ||
        !Array.isArray(reply.worktrees)
      )
        throw Error('invalid folder answer');
      const scratch: import('../../runner-folders.ts').FolderReading[] = [];
      const worktrees: string[] = [];
      for (const entry of reply.scratch) {
        if (
          object(entry) &&
          child(entry.path, 'scratch') &&
          typeof entry.newest === 'number' &&
          Number.isFinite(entry.newest) &&
          (entry.needsCompletion === undefined ||
            entry.needsCompletion === true) &&
          (entry.notes === undefined || entry.notes === true) &&
          (entry.clones === undefined || validClones(entry.clones)) &&
          (entry.reserved === undefined ||
            typeof entry.reserved === 'boolean') &&
          (entry.disposableDownloads === undefined ||
            (entry.disposableDownloads === true &&
              typeof entry.keep === 'string')) &&
          (entry.keep === undefined || typeof entry.keep === 'string')
        ) {
          scratch.push({
            path: entry.path as string,
            newest: entry.newest,
            ...(entry.needsCompletion ? { needsCompletion: true } : {}),
            ...(entry.notes ? { notes: true } : {}),
            ...(entry.clones
              ? {
                  clones: entry.clones.map(
                    ({ identity, repository, head, commits }) => ({
                      identity,
                      repository,
                      head,
                      commits,
                    }),
                  ),
                }
              : {}),
            ...(entry.reserved === true ? { reserved: true } : {}),
            ...(entry.disposableDownloads === true
              ? { disposableDownloads: true }
              : {}),
            keep: entry.keep as string | undefined,
          });
        } else skip?.('unsafe scratch entry');
      }
      for (const path of reply.worktrees) {
        if (child(path, 'worktrees')) worktrees.push(path);
        else skip?.('unsafe worktree entry');
      }
      return { scratch, worktrees };
    },
    remove(item) {
      if (
        'repository' in item
          ? !child(item.path, 'worktrees') ||
            !child(item.repository, 'checkouts')
          : !child(item.path, 'scratch')
      )
        throw Error('unsafe removal path');
      const reply = call({
        version:
          'repository' in item
            ? 2
            : item.downloadsOnly
              ? 4
              : item.clones
                ? 3
                : 1,
        op: 'remove',
        item,
      });
      if (
        object(reply) &&
        reply.removed === false &&
        reply.recoveryHold === true &&
        'repository' in item
      )
        throw Error('container recovery quarantined');
      if (
        object(reply) &&
        reply.removed === false &&
        reply.dirty === true &&
        'repository' in item
      )
        return 'dirty';
      if (!object(reply) || reply.removed !== true)
        throw Error('runner refused removal');
    },
    paths() {
      const { home, release } = greet();
      if (!release) throw Error('the runner named no release');
      return {
        ...hostPaths(home, release),
        ...(greet().containers && { containers: true }),
      };
    },
  };

  /**
   * Write the session's changed copies of its `both` files on the
   * installation, whole, each at its own path there: never through a link
   * or over something that is not a regular file. A copy the host could not
   * send as a file is refused, and each refusal is logged once a turn.
   */
  function takeShared(
    turn: TurnRef,
    mirror: { asked: Map<string, string>; folder: string; synced: SyncedFiles },
    changes: SharedChange[],
  ) {
    const { synced } = mirror;
    const tell = (local: string, why: string) => {
      const key = `${local}\n${why}`;
      if (synced.told.includes(key)) return;
      synced.told.push(key);
      store.log(
        turn.session,
        `turn ${turn.n}: shared file ${local} not taken: ${why}`,
      );
    };
    for (const change of changes) {
      const local = mirror.asked.get(change.path)!;
      if (change.kind !== 'file') {
        tell(
          local,
          `the session's copy on host ${name}: ${copyRefusal(change)}`,
        );
        continue;
      }
      const hash = contentHash(change.data);
      const current = readCopy(local);
      if (current.kind !== 'file' && current.kind !== 'absent') {
        tell(local, `the installation's copy: ${copyRefusal(current)}`);
        // Refused for good this turn: the host need not send it again.
        synced.hashes[local] = hash;
        continue;
      }
      const held = current.kind === 'file' ? current.hash : null;
      if (held !== hash) {
        try {
          writeWhole(local, change.data);
        } catch (error) {
          tell(local, (error as Error).message);
          continue;
        }
        // The factory changed it during the turn too: the session's copy wins.
        if (held !== (synced.hashes[local] ?? null))
          store.log(
            turn.session,
            `turn ${turn.n}: shared file ${local} changed on the installation while the turn ran; the session's copy replaced it`,
          );
      }
      synced.hashes[local] = hash;
    }
    writeSynced(mirror.folder, synced);
  }
}
