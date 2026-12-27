import { withLock } from './lock.ts';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { writePrivate } from './seat-state.ts';
import { MARKER, MARKER_TEXT } from './scratch.ts';
import {
  LOCAL_HOST,
  type SessionSpec,
  type StartedSession,
} from './runtime/runtime.ts';

export interface Owner {
  name: string;
  root: string;
  inode: string;
  project: string;
  role: string;
  issue?: string;
  review?: string;
  pull?: string;
  sessions: string[];
  pending?: string;
  hosts?: string[];
  waiting?: string;
}

const directory = (home: string) => join(home, 'session-scratch');
export function owners(home: string): Owner[] {
  const dir = directory(home);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .map((file) => {
      const row: Owner = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      if (
        !/^(session|review)-[a-zA-Z0-9_-]+$/.test(row.name) ||
        file !== row.name + '.json'
      )
        throw Error('Invalid scratch ownership');
      return row;
    });
}
export function saveOwner(home: string, row: Owner) {
  mkdirSync(directory(home), { recursive: true, mode: 0o700 });
  writePrivate(join(directory(home), row.name + '.json'), JSON.stringify(row));
}
export function forgetOwner(home: string, row: Owner) {
  rmSync(join(directory(home), row.name + '.json'), { force: true });
}

// The launch response may be lost. Only the launcher's own unique
// workspace match can attach that late session to the existing task.
export function adoptScratch(
  home: string,
  workspace: string | undefined,
  id: string,
) {
  if (!workspace) return;
  withLock(join(home, 'session-scratch.lock'), () => {
    const pending = owners(home).filter((row) => row.pending === workspace);
    if (pending.length !== 1) return;
    const row = pending[0]!;
    delete row.pending;
    row.sessions.push(id);
    saveOwner(home, row);
  });
}

export function startWithScratch(
  home: string,
  spec: SessionSpec,
  task: Pick<Owner, 'issue' | 'review' | 'pull'>,
  start: (spec: SessionSpec) => StartedSession,
) {
  const root = spec.env?.FACTORY_SCRATCH;
  if (!root) return start(spec);
  return withLock(join(home, 'session-scratch.lock'), () => {
    const project = spec.env?.FACTORY_PROJECT_ID || spec.labels?.team;
    if (!project) throw Error('No scratch project');
    const previous = owners(home).find(
      (row) =>
        row.project === project &&
        (task.review
          ? row.review === task.review
          : task.issue && row.issue === task.issue),
    );
    const owner: Owner = previous ?? {
      root,
      inode: '',
      name: task.review ? 'review-' + task.review : 'session-' + randomUUID(),
      project,
      role: spec.role,
      sessions: [],
      ...task,
    };
    if (!/^(session|review)-[a-zA-Z0-9_-]+$/.test(owner.name))
      throw Error('Invalid scratch name');
    const folder = join(root, owner.name);
    if (previous && previous.root !== root) throw Error('Scratch root changed');
    if (!task.review && !previous) mkdirSync(folder, { mode: 0o700 });
    const stat = lstatSync(folder);
    if (
      !stat.isDirectory() ||
      stat.uid !== process.getuid!() ||
      stat.mode & 0o077
    )
      throw Error('Unsafe session scratch folder');
    if (previous && previous.inode !== stat.dev + ':' + stat.ino)
      throw Error('Session scratch changed');
    owner.inode = stat.dev + ':' + stat.ino;
    if (!previous) {
      if (task.review && readdirSync(folder).length)
        throw Error('Unowned review scratch is not empty');
      writeFileSync(join(folder, MARKER), MARKER_TEXT, {
        flag: 'wx',
        mode: 0o600,
      });
      writeFileSync(join(folder, '.factory-session'), owner.name, {
        flag: 'wx',
        mode: 0o600,
      });
      saveOwner(home, owner);
    }
    if (
      !lstatSync(join(folder, MARKER)).isFile() ||
      readFileSync(join(folder, MARKER), 'utf8') !== MARKER_TEXT
    )
      throw Error('Invalid session scratch marker');
    if (
      !lstatSync(join(folder, '.factory-session')).isFile() ||
      readFileSync(join(folder, '.factory-session'), 'utf8') !== owner.name
    )
      throw Error('Session scratch ownership changed');
    owner.role = spec.role;
    delete owner.waiting;
    // Persist the launch intent before calling the daemon. A lost response
    // must never make the previous owner's archive enough to remove the folder.
    owner.pending =
      typeof spec.workspace === 'string' ? spec.workspace : undefined;
    if (spec.host && spec.host !== LOCAL_HOST)
      (owner.hosts ??= []).push(spec.host);
    saveOwner(home, owner);
    const started = start({
      ...spec,
      env: { ...spec.env, FACTORY_SCRATCH: folder, TMPDIR: folder },
      prompt: task.review
        ? spec.prompt
        : spec.prompt +
          '\nKeep every scratch file in your own $FACTORY_SCRATCH folder.',
    });
    if (started.id) {
      if (!owner.sessions.includes(started.id)) owner.sessions.push(started.id);
      delete owner.pending;
    }
    saveOwner(home, owner);
    return started;
  });
}
