// The scratch root is shared by the installation's projects, builders and
// checkouts. Each serialized lane signals before waiting for the suite turn,
// so a queue draft waiting behind local work already holds fresh starts.
import { createHash } from 'node:crypto';
import {
  readdirSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { lockHolder, takeLock, LockBusyError, withLock } from './lock.ts';
import { rootFault } from './scratch-root.ts';

const reservation = (scratch: string, lane: 'queue' | 'pulls') =>
  join(scratch, `contract-priority-${lane}.lock`);

export function reserveContract(scratch: string, lane: 'queue' | 'pulls') {
  return takeLock(reservation(scratch, lane), { timeoutMs: 1 });
}

export function contractDue(scratch: string) {
  // A builder can inherit an arbitrary path. Read lock owners only where
  // the job itself is permitted to write them.
  if (rootFault(scratch, { uid: process.getuid!(), home: homedir() }) !== null)
    return false;
  return (['queue', 'pulls'] as const).some(
    (lane) => lockHolder(reservation(scratch, lane)).state === 'held',
  );
}

// The project recycle lock owns its list. The short file lock preserves
// sibling projects' updates without holding it across a launch or suite.
export interface HeldBuilder {
  role: string;
  issue: string;
  since: number;
  urgent: boolean;
  until?: number;
}
type Waiting = Record<string, HeldBuilder[]>;
const waits = (home: string) => join(home, 'contract-builders.json');
const gate = (home: string) => join(home, 'contract-start.lock');
const windowMs = 90_000;
const deadline = 15 * 60_000;

function readWaits(home: string): Waiting {
  try {
    return JSON.parse(readFileSync(waits(home), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

function update(home: string, change: (all: Waiting) => void) {
  const file = waits(home);
  withLock(file + '.lock', () => {
    const all = readWaits(home);
    change(all);
    if (!Object.keys(all).length) return rmSync(file, { force: true });
    writeFileSync(file + '.new', JSON.stringify(all), { mode: 0o600 });
    renameSync(file + '.new', file);
  });
}

export function builderWaits(home: string, project: string) {
  return readWaits(home)[project] ?? [];
}

export function saveWaits(home: string, project: string, tasks: HeldBuilder[]) {
  if (!tasks.length && !existsSync(waits(home))) return;
  update(home, (all) => {
    // A suite can end between two refusals in one recycle pass.
    // Preserve its deadline when the pass writes its final list.
    if (tasks.length) {
      for (const task of tasks) {
        const earlier = all[project]?.find((one) => one.issue === task.issue);
        if (earlier?.until) task.until = earlier.until;
      }
      all[project] = tasks;
    } else delete all[project];
  });
}

// Reserve enough time for the short dispatch tick before the priority
// deadline even if a lane signalled and then died. Bound a stale request
// so a stopped project cannot indefinitely starve the queue.
export function owesStart(task: HeldBuilder, now: number) {
  return (
    (task.until ?? 0) > now ||
    (task.urgent &&
      (task.until ?? 0) < task.since + deadline - windowMs &&
      now - task.since >= deadline - windowMs &&
      now - task.since < deadline + windowMs)
  );
}

export function retryDue(
  home: string,
  project: string,
  scratch: string,
  now: number,
) {
  const tasks = builderWaits(home, project);
  return (
    tasks.length > 0 &&
    lockHolder(gate(home)).state !== 'held' &&
    (!contractDue(scratch) || tasks.some((task) => owesStart(task, now)))
  );
}

export function builderWaitLine(home: string, project: string, now: Date) {
  const tasks = builderWaits(home, project);
  if (!tasks.length) return null;
  return (
    'Builders waiting for contract runs: ' +
    tasks
      .map(
        (task) =>
          `${task.role} issue:${task.issue} (${Math.max(0, Math.floor((now.getTime() - task.since) / 1000))}s)`,
      )
      .join(', ')
  );
}

// Builders share the installation with each other. The existing capacity
// lock arbitrates their final slot. Only a suite needs exclusive access.
function tryGate(path: string) {
  try {
    return takeLock(path, { timeoutMs: 0 });
  } catch (error) {
    if (error instanceof LockBusyError) return null;
    throw error;
  }
}

// Publish the project launch before looking for the suite. Conversely,
// the suite must publish its lock before listing launches. If both race,
// at least one sees the other and backs off. A dead launcher leaves a
// stale lock that the project's next pass can reclaim.
export function startGate(home: string, project = home) {
  const key = createHash('sha256').update(project).digest('hex');
  const release = tryGate(join(home, 'contract-builder-' + key + '.lock'));
  if (!release) return null;
  try {
    if (['free', 'stale'].includes(lockHolder(gate(home)).state))
      return release;
  } catch (error) {
    release();
    throw error;
  }
  release();
  return null;
}

function launching(home: string) {
  return readdirSync(home).some((name) => {
    if (!/^contract-builder-[a-f0-9]{64}[.]lock$/.test(name)) return false;
    const { state } = lockHolder(join(home, name));
    return state === 'held' || state === 'unreadable';
  });
}

export function suiteGate(home: string, clock: () => Date) {
  const release = tryGate(gate(home));
  if (!release) return null;
  let running = false;
  try {
    if (launching(home)) return null;
    const now = clock().getTime();
    if (
      Object.values(readWaits(home))
        .flat()
        .some((task) => owesStart(task, now))
    )
      return null;
    running = true;
    return () => {
      try {
        if (existsSync(waits(home)))
          update(home, (all) => {
            const end = clock().getTime();
            for (const tasks of Object.values(all))
              for (const task of tasks)
                if (!task.until) task.until = end + windowMs;
          });
      } finally {
        release();
      }
    };
  } finally {
    if (!running) release();
  }
}
