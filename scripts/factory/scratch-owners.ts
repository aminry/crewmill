import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { basename, dirname, join, isAbsolute, normalize } from 'node:path';
import { writePrivate } from './seat-state.ts';
import {
  markedSession,
  SESSION_MARKER,
  sessionName,
  validMarker,
  reviewName,
} from './scratch-root.ts';
import { withLock } from './lock.ts';
import { REVIEW_LABEL } from './review-request.ts';
import { sharedScratchRoot } from './scratch.ts';
import { TASK_PROJECT } from './project.ts';
import type { SessionSpec, StartedSession } from './runtime/runtime.ts';

export interface Owner {
  name: string;
  root: string;
  inode: string;
  generation?: string;
  project: string;
  role: string;
  roles: string[];
  sessions: string[];
  hosts: string[];
  issue?: string;
  review?: string;
  pull?: string;
  waiting?: string;
  listed?: { signature: string; at: number };
  fallback?: true;
  refreshed?: number;
  inspected?: number;
}
const directory = (home: string) => join(home, 'session-scratch');
export function readOwner(home: string, name: string): Owner | undefined {
  if (!sessionName(name)) throw Error('invalid scratch folder');
  const file = join(directory(home), name + '.json');
  if (!existsSync(file)) return;
  const row: Owner = JSON.parse(readFileSync(file, 'utf8'));
  const fields = (data: unknown) =>
    Array.isArray(data) &&
    data.every((one) => typeof one === 'string' && !!one);
  if (
    row?.name !== name ||
    !isAbsolute(row.root) ||
    normalize(row.root) !== row.root ||
    !/^\d+:\d+$/.test(row.inode) ||
    (row.generation !== undefined && !/^[a-f0-9-]{36}$/.test(row.generation)) ||
    !fields(row.sessions) ||
    !fields(row.roles) ||
    !fields(row.hosts) ||
    !row.roles.includes(row.role) ||
    (row.inspected !== undefined && !Number.isSafeInteger(row.inspected)) ||
    !row.project ||
    !row.role ||
    (row.issue !== undefined && !/^[1-9]\d*$/.test(row.issue)) ||
    (row.listed &&
      (!Number.isSafeInteger(row.listed.at) ||
        !/^[0-9a-f]{64}$/.test(row.listed.signature))) ||
    !validMarker(
      join(row.root, name),
      JSON.stringify({
        name,
        project: row.project,
        kind: row.review ? 'review' : row.issue ? 'issue' : 'seat',
        task: row.review || row.issue || row.role,
      }),
    )
  )
    throw Error('invalid scratch evidence');
  return row;
}
export function owners(home: string, refuse?: (line: string) => void): Owner[] {
  const dir = directory(home);
  if (!existsSync(dir)) return [];
  const rows: Owner[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json')) continue;
    const name = file.slice(0, -5);
    try {
      const row = readOwner(home, name);
      if (row) rows.push(row);
    } catch (error) {
      if (!refuse) throw error;
      refuse('session ' + JSON.stringify(name) + ' kept: unreadable history');
    }
  }
  return rows;
}
export function forgetOwner(home: string, row: Owner) {
  rmSync(join(directory(home), row.name + '.json'), { force: true });
}
export function saveOwner(home: string, row: Owner) {
  mkdirSync(directory(home), { recursive: true, mode: 0o700 });
  writePrivate(join(directory(home), row.name + '.json'), JSON.stringify(row));
}
export function fromMarker(path: string): Owner {
  if (!markedSession(path)) throw Error('invalid marker');
  const { project, kind, task, name, generation } = JSON.parse(
    readFileSync(join(path, SESSION_MARKER), 'utf8'),
  );
  const info = lstatSync(path);
  return {
    name,
    root: dirname(path),
    generation,
    project,
    inode: info.dev + ':' + info.ino,
    role: kind === 'seat' ? task : kind,
    roles: [kind === 'seat' ? task : kind],
    sessions: [],
    hosts: [],
    ...(kind === 'issue'
      ? { issue: task }
      : kind === 'review'
        ? { review: task }
        : {}),
  };
}

// Record the outcome after dispatch, including a missing reply. No start
// waits for an archive scan. Runtime errors propagate exactly once.
export function startRecorded(
  home: string,
  spec: SessionSpec,
  start: (actual: SessionSpec) => StartedSession,
  warn: (line: string) => void,
) {
  const path = spec.env?.FACTORY_SCRATCH;
  if (!path || path !== spec.env?.TMPDIR) return start(spec);
  let result: StartedSession | undefined;
  try {
    result = start(spec);
    return result;
  } finally {
    try {
      withLock(
        join(home, 'session-scratch.lock'),
        () => {
          const remote = spec.host && spec.host !== 'local';
          const name = basename(path);
          const project =
            spec.env?.FACTORY_PROJECT_ID ||
            spec.labels?.team ||
            TASK_PROJECT.team;
          const review = spec.labels?.[REVIEW_LABEL];
          // Remote review workspaces exist only on the runner. Keep the local
          // path unclaimed and record the runner even if the request is retried.
          const marker: Owner =
            remote && review && reviewName(review) === name
              ? {
                  project,
                  review,
                  name,
                  root: sharedScratchRoot(),
                  inode: '0:0',
                  role: spec.role,
                  roles: [spec.role],
                  hosts: [],
                  sessions: [],
                }
              : fromMarker(path);
          const old = readOwner(home, marker.name);
          const row =
            old?.inode === marker.inode &&
            old.generation === marker.generation &&
            old.root === marker.root
              ? old
              : { ...marker, role: spec.role, roles: [] };
          if (row.project !== project && row.project !== spec.labels?.team)
            throw Error('different assignment');
          if (!row.roles.includes(spec.role)) row.roles.push(spec.role);
          if (result?.id && !row.sessions.includes(result.id))
            row.sessions.push(result.id);
          if (
            spec.host &&
            spec.host !== 'local' &&
            !row.hosts.includes(spec.host)
          )
            row.hosts.push(spec.host);
          if (!result?.id) row.fallback = true;
          if (marker.inode !== '0:0')
            row.refreshed = lstatSync(join(path, SESSION_MARKER)).mtimeMs;
          delete row.listed;
          delete row.waiting;
          saveOwner(home, row);
        },
        { timeoutMs: 0 },
      );
    } catch {
      warn(
        'scratch ' +
          basename(path) +
          ' launch history unavailable, retaining for inspection',
      );
    }
  }
}

// The marker predates the history index. Adopt only this project's folders,
// never another project's similarly numbered issue in the shared root.
export function recoverOwners(
  home: string,
  root: string,
  project: string,
  out: (message: string) => void,
) {
  const known = new Set(owners(home, out).map((one) => one.name));
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (
      !entry.isDirectory() ||
      !sessionName(entry.name) ||
      known.has(entry.name)
    )
      continue;
    const path = join(root, entry.name);
    if (!existsSync(join(path, SESSION_MARKER))) continue;
    try {
      const row = fromMarker(path);
      if (row.project !== project) continue;
      withLock(
        join(home, 'session-scratch.lock'),
        () => {
          if (readOwner(home, row.name)) return;
          saveOwner(home, {
            ...row,
            fallback: true,
            waiting: 'recovered marker, checking session history',
          });
        },
        { timeoutMs: 0 },
      );
    } catch {
      out(
        'session ' +
          JSON.stringify(entry.name) +
          ' retained: unverifiable marker',
      );
    }
  }
}
