import {
  containerPolicy,
  type ContainerPolicy,
  prepareContainer,
  reconcileRetirements,
  stopContainer,
  hostLeaders,
} from './runner-container.ts';
import {
  workspaceGit,
  inspectFolders,
  removeFolder,
  type Removal,
} from './runner-folders.ts';
import { sessionName } from './scratch-root.ts';
import { prepareSession } from './session-scratch.ts';
import { Worker } from 'node:worker_threads';
import { takeLock } from './lock.ts';
import { chmodSync } from 'node:fs';
import { createServer, createConnection } from 'node:net';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  readdirSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  existsSync,
  rmSync,
  realpathSync,
  openSync,
  readSync,
  closeSync,
  fstatSync,
  statfsSync,
} from 'node:fs';
import {
  createLocalTurnHost,
  type TurnLaunch,
  type TurnRef,
} from './runtime/standalone/turn-host.ts';
import { STANDALONE_ADAPTERS } from './runtime/standalone/adapters.ts';
import {
  decodeCopy,
  hostSharedPath,
  readCopy,
  RELEASE_ROOT,
  type SharedAnswer,
  type SharedCopy,
  type SharedCursor,
} from './runtime/standalone/shared-files.ts';
import { REVIEW_FOLDER } from './runtime/runtime.ts';
import { writeWhole } from './runtime/standalone/store.ts';
import { sessionWork } from './session-work.ts';
import { realRunner } from './runner.ts';
import { REMOTE_TURN_LIMITS } from './runtime/standalone/remote-limits.ts';

type Key = Pick<TurnRef, 'session' | 'n'>;
/**
 * Where the installation's copy of a turn's two streams ends, and how many
 * bytes of each it asks for (`chunkBytes`); a poll without `limit` gets the
 * least a poll asks for.
 * The shared cursors identify the last agreed hashes of mirrored files.
 */
export type Cursor = {
  turn: Key;
  output: number;
  stderr: number;
  limit?: number;
  shared?: SharedCursor[];
};
export type Request = { version: number } & (
  | { op: 'hello' }
  | { op: 'idle-for-upgrade' | 'upgrade-ready' }
  | { op: 'batch'; turns: Cursor[] }
  | { op: 'start'; launch: TurnLaunch }
  | ({ op: 'poll' } & Cursor)
  | { op: 'signal'; turn: Key; signal: 'SIGTERM' | 'SIGKILL' }
  | { op: 'leaders' | 'work'; session: string }
  | { op: 'git'; cwd: string; args: string[]; token?: string }
  | { op: 'scratch'; review?: string; active?: string[] }
  | { op: 'remove'; item: Removal; active?: string[] }
  | { op: 'relay-reset' }
);

/**
 * Up to `limit` bytes of a turn's stream from `offset`, and the stream's size
 * now, so the installation can tell a CLI that has ended with output still to
 * hand over from one whose output has all arrived.
 */
function chunk(path: string, offset: number, limit: number) {
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw Error('invalid offset');
  if (!existsSync(path)) return { data: '', size: 0 };
  if (!lstatSync(path).isFile()) throw Error('invalid stream');
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const bytes = Buffer.alloc(Math.min(limit, Math.max(0, size - offset)));
    const read = bytes.length
      ? readSync(fd, bytes, 0, bytes.length, offset)
      : 0;
    return {
      data: bytes.subarray(0, read).toString('base64'),
      size: Math.max(size, offset + read),
    };
  } finally {
    closeSync(fd);
  }
}

export function diskUsage(home: string, budgetGb: number, active: string[]) {
  const candidates: { path: string; mtime: number; size: number }[] = [];
  function measure(path: string): { size: number; mtime: number } {
    try {
      return walk(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return { size: 0, mtime: 0 };
      throw error;
    }
  }
  function walk(path: string): { size: number; mtime: number } {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return { size: 0, mtime: 0 };
    let size = stat.blocks * 512;
    let mtime = stat.mtimeMs;
    if (stat.isDirectory()) {
      for (const name of readdirSync(path)) {
        const child = measure(join(path, name));
        size += child.size;
        mtime = Math.max(mtime, child.mtime);
      }
    }
    return { size, mtime };
  }
  let bytes = measure(home).size;
  // Only the installation sweep knows which idle sessions still own scratch.
  for (const root of ['cache', 'logs']) {
    const dir = join(home, root);
    if (!existsSync(dir) || !lstatSync(dir).isDirectory()) continue;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (active.includes(home) || active.some((value) => value.includes(path)))
        continue;
      candidates.push({ path, ...measure(path) });
    }
  }
  for (const item of candidates.sort((a, b) => a.mtime - b.mtime)) {
    if (bytes <= budgetGb * 1e9) break;
    rmSync(item.path, { recursive: true, force: true });
    bytes -= item.size;
  }
  return { bytes, budgetGb };
}

export type Job =
  | Extract<Request, { op: 'git' | 'scratch' | 'remove' }>
  | {
      op: 'work';
      session: string;
      active: string[];
      budgetGb: number;
      usedPct: number;
      stopPct: number;
    };

export function workReport(
  home: string,
  job: Extract<Job, { op: 'work' }>,
  containers?: ContainerPolicy,
) {
  if (containers && job.session === 'maintenance') reconcileRetirements(home);
  return {
    work: sessionWork(realRunner, job.session),
    ...diskUsage(home, job.budgetGb, job.active),
    usedPct: job.usedPct,
    stopPct: job.stopPct,
  };
}

export function background(
  home: string,
  job: Job,
  containers?: ContainerPolicy,
) {
  return new Promise<unknown>((resolve, reject) => {
    const worker = new Worker(new URL('./runner-worker.ts', import.meta.url), {
      workerData: { home, job, containers },
    });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () =>
      reject(Error('runner worker exited without a reply')),
    );
  });
}

export function handler(
  home: string,
  stopPct = 95,
  budgetGb = 50,
  runJob?: typeof background,
  containers = containerPolicy(home),
) {
  home = privateHome(home);
  if (
    !Number.isFinite(stopPct) ||
    stopPct <= 0 ||
    stopPct > 100 ||
    !Number.isFinite(budgetGb) ||
    budgetGb <= 0
  )
    throw Error('invalid disk limits');
  // A stop can arrive before the first launch, creating only fences.
  // Keep protecting cache and logs for any incomplete or unrecognised launch.
  function noLaunch(session: string) {
    const turns = join(folder(session), 'turns');
    check(turns);
    const keys = readdirSync(turns);
    return (
      keys.length > 0 &&
      keys.every((key) => {
        const dir = turnPath(session, Number(key));
        if (String(Number(key)) !== key) return false;
        check(join(dir, 'cancelled'));
        const files = readdirSync(dir);
        if (files.length === 1 && files[0] === 'cancelled') return true;
        // failedStart leaves the launch input for a retry, but clears the
        // pid and pending key. An incomplete or unknown turn still holds.
        check(join(dir, 'launch'));
        check(join(dir, 'pid'));
        return files.includes('launch') && !files.includes('pid');
      })
    );
  }
  function activePaths(foldersOnly = false) {
    const active: string[] = [];
    host.poll([]);
    const sessions = join(home, 'sessions');
    if (existsSync(sessions)) {
      for (const session of readdirSync(sessions)) {
        if (!/^[a-zA-Z0-9_-]+$/.test(session)) continue;
        try {
          const last = join(folder(session), 'last');
          check(last);
          const pending = join(folder(session), 'pending');
          check(pending);
          if (
            existsSync(pending) ||
            (!existsSync(last)
              ? !noLaunch(session)
              : state({ session, n: Number(readFileSync(last, 'utf8')) })
                  .running)
          ) {
            if (!foldersOnly) active.push(home);
            else {
              const launch = join(
                turnPath(
                  session,
                  Number(
                    readFileSync(existsSync(pending) ? pending : last, 'utf8'),
                  ),
                ),
                'launch',
              );
              check(launch);
              const { cwd, scratch } = JSON.parse(readFileSync(launch, 'utf8'));
              if (typeof scratch === 'string') active.push(scratch);
              active.push(
                typeof cwd === 'string' && resolve(cwd) === cwd ? cwd : home,
              );
            }
          }
        } catch {
          // Unknown ownership must retain cache and logs without blocking other sessions.
          active.push(home);
        }
      }
    }
    return active;
  }

  const folder = (id: string) => {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw Error('invalid session');
    return join(home, 'sessions', id);
  };
  const turnPath = (id: string, n: number) => {
    if (!Number.isSafeInteger(n) || n < 0) throw Error('invalid turn');
    return join(folder(id), 'turns', String(n));
  };
  const relaySocket = containers
    ? join(home, 'forward', 'relay.sock')
    : join(home, 'relay.sock');
  if (containers)
    mkdirSync(dirname(relaySocket), { recursive: true, mode: 0o700 });
  const host = createLocalTurnHost({
    groupLeaders:
      containers && process.platform === 'linux' ? hostLeaders : undefined,
    wrapTurn: containers
      ? (launch) => {
          if (!containers.release)
            throw Error('missing signed container release');
          return prepareContainer(home, containers, launch);
        }
      : undefined,
    store: {
      folder,
      turnPath,
      mcpConfigPath: (id) => join(folder(id), 'mcp.json'),
    },
    // A turn's crewmill, crewmill-task and gh are the relay clients in
    // `bin/` (relayClients), which reach the installation through the
    // socket the relay forwards here.
    env: {
      ...process.env,
      PATH: [join(home, 'bin'), process.env.PATH].filter(Boolean).join(':'),
      CREWMILL_RELAY_SOCKET: relaySocket,
    },
    adapters: STANDALONE_ADAPTERS,
  });
  function check(path: string) {
    if (path !== resolve(path) || !path.startsWith(home + sep))
      throw Error('outside runner home');
    let at = home;
    for (const part of path.slice(home.length + 1).split(sep)) {
      at = join(at, part);
      if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink())
        throw Error('linked path');
    }
  }
  const sharedRoot = hostSharedPath(home, sep);
  /** A shared file's path here, under `shared/`; one to write goes through no link. */
  function sharedPath(path: unknown, write = true): string {
    if (
      typeof path !== 'string' ||
      path !== resolve(path) ||
      !path.startsWith(sharedRoot)
    )
      throw Error('outside shared');
    if (write) check(path);
    return path;
  }
  /** The installation's copies a start carries, checked before anything is written. */
  function sharedCopies(
    copies: readonly SharedCopy[] | undefined,
  ): { path: string; data: Buffer | null }[] {
    if (copies === undefined) return [];
    if (!Array.isArray(copies)) throw Error('invalid shared files');
    const paths = new Set<string>();
    return copies.map((copy) => {
      if (!copy || typeof copy !== 'object') throw Error('invalid shared file');
      // A link the session left at the name itself is replaced, never followed.
      const path = sharedPath(copy.path, false);
      check(dirname(path));
      if (paths.has(path)) throw Error('invalid shared file');
      paths.add(path);
      return {
        path,
        data: copy.data === null ? null : decodeCopy(copy.data, 'shared file'),
      };
    });
  }
  function sharedCursors(cursors: readonly SharedCursor[] | undefined) {
    if (cursors === undefined) return [];
    if (!Array.isArray(cursors)) throw Error('invalid shared files');
    return cursors.map((cursor) => {
      if (
        !cursor ||
        typeof cursor !== 'object' ||
        (cursor.hash !== null && typeof cursor.hash !== 'string')
      )
        throw Error('invalid shared file');
      // A link there is answered as one (changedShared), never read through.
      return { path: sharedPath(cursor.path, false), hash: cursor.hash };
    });
  }
  /**
   * The session's copies that differ from what the installation last agreed
   * on, and what is there instead of a file the installation can take.
   */
  function changedShared(asked: SharedCursor[]): SharedAnswer[] {
    return asked.flatMap(({ path, hash }): SharedAnswer[] => {
      let copy;
      try {
        check(path);
        copy = readCopy(path);
      } catch (error) {
        if ((error as Error).message !== 'linked path') throw error;
        copy = { kind: 'link' as const };
      }
      switch (copy.kind) {
        case 'absent':
          return [];
        case 'file':
          return copy.hash === hash
            ? []
            : [{ path, kind: 'file', data: copy.data.toString('base64') }];
        case 'large':
          return [{ path, kind: 'large', size: copy.size }];
        default:
          return [{ path, kind: copy.kind }];
      }
    });
  }
  function state(key: Key) {
    const dir = turnPath(key.session, key.n);
    const path = join(dir, 'pid');
    check(path);
    host.poll([]);
    if (!existsSync(path)) throw Error('unknown turn');
    let pid = Number(readFileSync(path, 'utf8'));
    if (pid === 0) {
      const owner = ['pending', 'last'].some((name) => {
        const record = join(folder(key.session), name);
        check(record);
        return (
          existsSync(record) && readFileSync(record, 'utf8') === String(key.n)
        );
      });
      if (!owner) throw Error('uncommitted turn');
      const leaders = host.leaders(key.session);
      if (leaders.length > 1) throw Error('ambiguous leaders');
      if (leaders.length === 1) {
        pid = leaders[0]!;
        writeWhole(path, String(pid));
      }
    }
    if (pid === -1) return { pid: 0, running: false };
    const turn = { ...key, pid };
    const running = pid > 0 && host.poll([turn])[0] === true;
    if (!running) {
      if (pid) host.finish(turn);
      if (containers) stopContainer(home, key.session, key.n);
      writeWhole(path, '-1');
    }
    return { pid, running };
  }
  // A new job may be reachable before the operator publishes its clients.
  // Until that handoff commits it may still be rolled back: keep it idle.
  function published() {
    const link = join(home, 'release');
    return existsSync(link) && realpathSync(link) === RELEASE_ROOT;
  }
  let pauseStartsUntil = 0;
  function handle(r: Request): unknown {
    // Older runners ignore extra item fields. Require a distinct wire
    // version so they cannot execute an unchecked worktree removal.
    if (r.op === 'remove' && 'downloadsOnly' in r.item) {
      if (
        r.version !== 4 ||
        r.item.downloadsOnly !== true ||
        'repository' in r.item
      )
        throw Error('invalid download cleanup');
    } else if (r.op === 'remove' && 'repository' in r.item) {
      if (r.version !== 2) throw Error('worktree removal requires version 2');
    } else if (r.op === 'remove' && 'clones' in r.item && r.item.clones) {
      if (r.version !== 3)
        throw Error('review clone removal requires version 3');
    } else if (r.op === 'scratch' && r.review !== undefined) {
      if (
        r.version !== 4 ||
        typeof r.review !== 'string' ||
        !REVIEW_FOLDER.test(r.review)
      )
        throw Error('invalid targeted review inspection');
    } else if (r.version !== 1) throw Error('runner requires version 1');
    const { blocks, bavail } = statfsSync(home);
    const usedPct = 100 * (1 - bavail / blocks);
    switch (r.op) {
      case 'batch':
        if (!Array.isArray(r.turns)) throw Error('invalid batch');
        return r.turns.map((cursor) => {
          if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor))
            return { data: { unavailable: true } };
          const { turn, output, stderr, limit, shared } = cursor;
          try {
            const data = handle({
              version: 1,
              op: 'poll',
              turn,
              output,
              stderr,
              ...(limit === undefined ? {} : { limit }),
              ...(shared === undefined ? {} : { shared }),
            });
            return { turn, output, stderr, data };
          } catch (error) {
            if ((error as Error).message === 'unknown turn')
              return { turn, output, stderr, data: { missing: true } };
            return { turn, output, stderr, data: { unavailable: true } };
          }
        });
      case 'hello':
        return {
          home,
          release: RELEASE_ROOT,
          ...(containers ? { containers: true } : {}),
          ...(process.env.RUNNER_BUILD
            ? {
                build: process.env.RUNNER_BUILD,
                published: published(),
              }
            : {}),
          platform: process.platform,
          version: 1,
        };
      case 'leaders':
        return host.leaders(r.session);
      case 'relay-reset':
        // A forward of an earlier connection left its socket behind, which
        // the host's sshd would not bind again: only the relay's new
        // connection forwards here, and it asks for this first.
        if (lstatSync(relaySocket, { throwIfNoEntry: false })?.isSocket())
          rmSync(relaySocket);
        return { path: relaySocket };
      case 'work': {
        const job = {
          op: r.op,
          session: r.session,
          active: activePaths(),
          budgetGb,
          usedPct,
          stopPct,
        } as const;
        return runJob
          ? runJob(home, job, containers)
          : workReport(home, job, containers);
      }
      case 'scratch':
      case 'remove': {
        const owners = () => activePaths(true);
        const active = runJob ? owners() : (r.active ?? owners());
        if (runJob) return runJob(home, { ...r, active }, containers);
        return r.op === 'scratch'
          ? inspectFolders(
              home,
              active,
              realRunner,
              r.review ? join(home, 'scratch', r.review) : undefined,
            )
          : removeFolder(home, r.item, active, realRunner, containers);
      }
      case 'git':
        check(r.cwd);
        if (r.args[0] === 'worktree' && r.args[1] === 'add')
          check(r.args.at(-2)!);

        if (runJob) return runJob(home, r, containers);
        return workspaceGit(home, r.cwd, r.args, r.token, containers);
      case 'upgrade-ready':
        return activePaths().length === 0;
      case 'idle-for-upgrade': {
        // Serialized with launches. Fence new launches through the scheduler
        // handoff, expiring the fence if the installer dies before restart.
        if (activePaths().length) return false;
        pauseStartsUntil = Date.now() + 120000;
        return true;
      }
      case 'start': {
        // Configuration installed after startup must also fence a native daemon.
        if (!containers && containerPolicy(home))
          throw Error('restart the runner for containers');
        if (
          Date.now() < pauseStartsUntil ||
          (process.env.RUNNER_BUILD && !published())
        )
          return { error: 'runner upgrading', retryLater: true };
        const l = r.launch;
        const dir = turnPath(l.session, l.n);
        const last = join(folder(l.session), 'last');
        check(last);
        check(join(folder(l.session), 'pending'));
        const pending = join(folder(l.session), 'pending');
        let previous = existsSync(last)
          ? Number(readFileSync(last, 'utf8'))
          : -1;
        if (existsSync(pending)) {
          // A crash can hide both the spawn and its exit. Consume the key
          // even when the leader has already disappeared.
          const n = Number(readFileSync(pending, 'utf8'));
          turnPath(l.session, n);
          previous = Math.max(previous, n);
          writeWhole(last, String(previous));
          rmSync(pending);
        }
        const cancelled = join(dir, 'cancelled');
        check(cancelled);
        if (existsSync(cancelled)) throw Error('cancelled turn');
        if (l.n < previous) throw Error('stale turn');
        if (l.n === previous) return state(l);
        if (previous >= 0 && state({ session: l.session, n: previous }).running)
          throw Error('session busy');
        if (!Number.isFinite(usedPct) || usedPct >= stopPct)
          return {
            retryLater: true,
            error: 'runner filesystem reached diskStopPct',
          };
        if (l.folder !== dir) throw Error('invalid folder');
        const scratch = join(home, 'scratch');
        const seat =
          l.variables.TMPDIR === l.variables.FACTORY_SCRATCH
            ? l.variables.FACTORY_SCRATCH
            : undefined;
        if (seat) {
          if (
            dirname(seat) !== scratch ||
            !sessionName(basename(seat)) ||
            join(scratch, basename(seat)) !== seat
          )
            throw Error('invalid session scratch');
          try {
            check(scratch);
            mkdirSync(scratch, { recursive: true, mode: 0o700 });
            check(scratch);
            prepareSession(seat, basename(seat));
          } catch (error) {
            process.stderr.write(
              'runner scratch ' +
                JSON.stringify(seat) +
                ' unavailable (' +
                (error as Error).message.split('\n')[0] +
                '), using the shared root\n',
            );
            l.variables.FACTORY_SCRATCH = scratch;
            delete l.variables.TMPDIR;
            if (l.cwd === seat) l.cwd = scratch;
          }
        }
        if (l.cwd !== home) check(l.cwd);
        if (
          dirname(l.cwd) === scratch &&
          REVIEW_FOLDER.test(l.cwd.slice(scratch.length + 1))
        ) {
          mkdirSync(l.cwd, { recursive: true, mode: 0o700 });
          check(l.cwd);
          const dirInfo = lstatSync(l.cwd);
          if (
            !dirInfo.isDirectory() ||
            dirInfo.uid !== process.getuid!() ||
            dirInfo.mode & 0o077
          )
            throw Error('unsafe review folder');
        }
        for (const name of [
          'pid',
          'launch',
          'cancelled',
          'output.jsonl',
          'stderr.log',
        ])
          check(join(dir, name));
        for (const file of l.files) {
          check(file.path);
          if (
            file.path !== host.mcpConfigPath(l.session) &&
            (!file.path.startsWith(dir + sep) ||
              [
                'pid',
                'launch',
                'cancelled',
                'output.jsonl',
                'stderr.log',
              ].includes(file.path.slice(dir.length + 1).split(sep)[0]!))
          )
            throw Error('reserved path');
        }
        if (!l.stdin.startsWith(dir + sep)) throw Error('invalid stdin');
        check(l.stdin);
        check(dir);
        const shared = sharedCopies(l.shared);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeWhole(
          join(dir, 'launch'),
          JSON.stringify({
            session: l.session,
            n: l.n,
            command: l.command,
            args: l.args,
            cwd: l.cwd,
            scratch: l.variables.FACTORY_SCRATCH,
          }),
        );
        // The installation's copies, before the CLI can read them.
        for (const file of shared) {
          mkdirSync(dirname(file.path), { recursive: true, mode: 0o700 });
          check(dirname(file.path));
          if (file.data === null) {
            if (lstatSync(file.path, { throwIfNoEntry: false })?.isDirectory())
              throw Error('invalid shared file');
            rmSync(file.path, { force: true });
          } else writeWhole(file.path, file.data);
        }
        writeWhole(join(dir, 'pid'), '0');
        writeWhole(join(folder(l.session), 'pending'), String(l.n));
        function failedStart() {
          try {
            if (containers) stopContainer(home, l.session, l.n);
          } finally {
            rmSync(join(dir, 'pid'), { force: true });
            rmSync(pending, { force: true });
          }
        }
        const result = (() => {
          try {
            const refusal = host.refusal(l.provider, l.variables);
            if (refusal) return { error: refusal };
            return host.start(l);
          } catch (error) {
            failedStart();
            throw error;
          }
        })();
        if ('error' in result) {
          failedStart();
          return result;
        }
        writeWhole(last, String(l.n));
        if ('pid' in result) writeWhole(join(dir, 'pid'), String(result.pid));
        rmSync(pending);
        return result;
      }
      case 'poll': {
        const limit = r.limit ?? REMOTE_TURN_LIMITS.chunkMinBytes;
        if (
          !Number.isSafeInteger(limit) ||
          limit < 1 ||
          limit > REMOTE_TURN_LIMITS.chunkMaxBytes
        )
          throw Error('invalid limit');
        const dir = turnPath(r.turn.session, r.turn.n);
        check(join(dir, 'output.jsonl'));
        check(join(dir, 'stderr.log'));
        const asked = sharedCursors(r.shared);
        // The state first: output a CLI writes as it ends is in the sizes read after.
        const current = state(r.turn);
        const output = chunk(join(dir, 'output.jsonl'), r.output, limit);
        const stderr = chunk(join(dir, 'stderr.log'), r.stderr, limit);
        return {
          ...current,
          output: output.data,
          stderr: stderr.data,
          outputSize: output.size,
          stderrSize: stderr.size,
          ...(r.shared === undefined ? {} : { shared: changedShared(asked) }),
        };
      }
      case 'signal': {
        if (!['SIGTERM', 'SIGKILL'].includes(r.signal))
          throw Error('invalid signal');
        // A lost start may still be in flight. Fence its key even if no pid arrived.
        if (r.signal === 'SIGKILL') {
          const dir = turnPath(r.turn.session, r.turn.n);
          const marker = join(dir, 'cancelled');
          check(marker);
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          writeWhole(marker, '1');
          const pid = join(dir, 'pid');
          check(pid);
          if (!existsSync(pid)) return { running: false, pid: 0 };
        }
        const current = state(r.turn);
        if (current.running && ['SIGTERM', 'SIGKILL'].includes(r.signal)) {
          host.signal({ ...r.turn, pid: current.pid }, r.signal);
          if (containers && r.signal === 'SIGKILL')
            stopContainer(home, r.turn.session, r.turn.n);
        }
        return current;
      }
      default:
        throw Error('unknown operation');
    }
  }
  return handle;
}

/** Quote a word for sh. */
const sh = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;

/**
 * The relay clients first on every turn's PATH: `crewmill`, `crewmill-task`
 * and `gh` (and a named installation's own command names), each the
 * release's relay client for that command, written whole on every start so
 * they follow the runner's release.
 */
export function relayClients(
  home: string,
  installation: string,
  containers = containerPolicy(home),
): string[] {
  const relay = containers
    ? join(home, 'forward', 'relay.sock')
    : join(home, 'relay.sock');
  const bin = join(home, 'bin');
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  chmodSync(bin, 0o700);
  const client = fileURLToPath(new URL('./relay/client.ts', import.meta.url));
  const names: [string, string][] = [
    ['crewmill', 'crewmill'],
    ['crewmill-task', 'crewmill-task'],
    ['gh', 'gh'],
    ['git-remote-crewmill', 'git-remote-crewmill'],
  ];
  if (installation !== 'default')
    names.push(
      [`crewmill-${installation}`, 'crewmill'],
      [`crewmill-task-${installation}`, 'crewmill-task'],
    );
  for (const [name, command] of names) {
    const path = join(bin, name);
    const entry =
      command === 'git-remote-crewmill'
        ? sh(fileURLToPath(new URL('./relay/git-client.ts', import.meta.url)))
        : `${sh(client)} ${command}`;
    writeWhole(
      path,
      [
        '#!/bin/sh',
        '# Crewmill relay client: the command runs on the installation.',
        `CREWMILL_RELAY_SOCKET=${sh(relay)} exec ${sh(process.execPath)} --disable-warning=ExperimentalWarning --experimental-strip-types ${entry} "$@"`,
        '',
      ].join('\n'),
    );
    chmodSync(path, 0o700);
  }
  return names.map(([name]) => join(bin, name));
}

export function privateHome(home: string) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const stat = lstatSync(home);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.())
    throw Error('unsafe runner home');
  chmodSync(home, 0o700);
  return realpathSync(home);
}

export function serve(home: string) {
  home = privateHome(home);
  const socket = join(home, 'runner.sock');
  const dispatch = handler(
    home,
    Number(process.env.RUNNER_STOP_PCT ?? 95),
    Number(process.env.RUNNER_BUDGET_GB ?? 50),
    background,
  );
  // Worktree add and removal share this queue until the worker replies.
  // A launch must not acquire a cache path between the ownership check and eviction.
  // Relay reset only touches relay.sock and must beat the SSH timeout.
  let tail = Promise.resolve();
  async function handle(request: Request) {
    if (
      ['poll', 'batch', 'signal', 'hello', 'leaders', 'relay-reset'].includes(
        request.op,
      )
    )
      return dispatch(request);
    const result = tail.then(() => dispatch(request));
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  const lock = join(home, 'daemon.lock');
  const unlock = takeLock(lock, { timeoutMs: 100 });
  rmSync(socket, { force: true });
  let maintaining = false;
  async function maintain() {
    if (maintaining) return;
    maintaining = true;
    try {
      await handle({ version: 1, op: 'work', session: 'maintenance' });
    } catch {
      console.error('runner maintenance failed');
    } finally {
      maintaining = false;
    }
  }
  if (containerPolicy(home)) void maintain();
  const timer = setInterval(maintain, 180000);
  timer.unref();
  let released = false;
  function release() {
    if (released) return;
    released = true;
    clearInterval(timer);
    unlock();
  }
  return createServer({ allowHalfOpen: true }, (client) => {
    client.setTimeout(30000, () => client.destroy());
    let line = '';
    client.on('error', () => {});
    let received = false;
    client.on('end', () => {
      if (!received) client.end();
    });
    client.setEncoding('utf8').on('data', async (data) => {
      if (received) return;
      line += data;
      if (Buffer.byteLength(line) > 16777216) {
        client.destroy();
        return;
      }
      if (!line.includes('\n') || client.writableEnded) return;
      received = true;
      // The framing deadline must not truncate a long git operation.
      client.setTimeout(0);
      try {
        client.end(
          JSON.stringify({
            result: await handle(JSON.parse(line.slice(0, line.indexOf('\n')))),
          }) + '\n',
        );
      } catch (error) {
        client.end(JSON.stringify({ error: String(error) }) + '\n');
      } finally {
        client.setTimeout(30000);
      }
    });
  })
    .once('close', release)
    .once('error', release)
    .listen(socket, () => chmodSync(socket, 0o600));
}

export function call(home: string) {
  const socket = createConnection(join(home, 'runner.sock'));
  socket.on('error', () => {
    console.error('runner unavailable');
    process.exitCode = 1;
    process.stdin.pause();
  });
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
}
