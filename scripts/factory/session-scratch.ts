import { lockHolder, withLock } from './lock.ts';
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
import { join, isAbsolute, normalize } from 'node:path';
import { writePrivate } from './seat-state.ts';
import { markedSession, sessionName } from './scratch-root.ts';
import {
  RuntimeError,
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
  roles: string[];
  deleting?: string;
  issue?: string;
  review?: string;
  pull?: string;
  sessions: string[];
  pending?: string;
  hosts?: string[];
  waiting?: string;
}

const directory = (home: string) => join(home, 'session-scratch');
function validOwner(row: Owner, file: string) {
  const field = (value: unknown): value is string =>
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 1024 &&
    !/[\r\n\0]/.test(value);
  const fields = (items: unknown) => Array.isArray(items) && items.every(field);
  return (
    row &&
    typeof row === 'object' &&
    field(row.name) &&
    sessionName(row.name) &&
    file === row.name + '.json' &&
    field(row.root) &&
    isAbsolute(row.root) &&
    normalize(row.root) === row.root &&
    /^-?\d+:\d+$/.test(row.inode) &&
    field(row.project) &&
    field(row.role) &&
    fields(row.roles) &&
    row.roles.includes(row.role) &&
    fields(row.sessions) &&
    (row.hosts === undefined || fields(row.hosts)) &&
    [row.waiting, row.pending, row.deleting, row.pull].every(
      (item) => item === undefined || field(item),
    ) &&
    (row.issue === undefined ||
      (typeof row.issue === 'string' && /^[1-9]\d*$/.test(row.issue))) &&
    (row.review === undefined
      ? row.name.startsWith('session-') && row.pull === undefined
      : !row.issue && row.name === 'review-' + row.review)
  );
}

export function owners(home: string): Owner[] {
  const dir = directory(home);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .map((file) => {
      const row: Owner = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      if (!validOwner(row, file)) throw Error('Invalid scratch ownership');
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
  id?: string,
  match?: Pick<Owner, 'name'> | Pick<Owner, 'role' | 'issue'>,
) {
  if (!workspace) return;
  withLock(join(home, 'session-scratch.lock'), () => {
    const pending = owners(home).filter(
      // Providers can give distinct seats the same workspace. A slot's
      // reconciliation can only settle its own launch on this task.
      (row) =>
        row.pending === workspace &&
        (!match ||
          ('name' in match
            ? row.name === match.name
            : row.role === match.role && row.issue === match.issue)),
    );
    if (pending.length !== 1) return;
    const row = pending[0]!;
    delete row.pending;
    if (id && !row.sessions.includes(id)) row.sessions.push(id);
    saveOwner(home, row);
  });
}

export function startWithScratch(
  home: string,
  spec: SessionSpec,
  task: Pick<Owner, 'issue' | 'review' | 'pull'>,
  start: (spec: SessionSpec) => StartedSession,
  installation?: string,
) {
  const sessionRoot = spec.env?.FACTORY_SCRATCH;
  if (!sessionRoot) return start(spec);
  // A remote review's workspace is created lazily by the runner. Only
  // open the installation's own matching reservation on this machine.
  const root = installation ?? sessionRoot;
  const lock = join(home, 'session-scratch.lock');
  const owner = withLock(lock, () => {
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
      roles: [],
      sessions: [],
      ...task,
    };
    const recovering = !!owner.deleting;
    if (owner.deleting) {
      const holder = lockHolder(join(home, owner.name + '.retire.lock'));
      if (holder.state === 'free' || holder.state === 'stale')
        delete owner.deleting;
    }
    if (owner.pending || owner.deleting)
      throw new RuntimeError('Session scratch is busy', {
        reason: 'invalid-shape',
      });
    if (!sessionName(owner.name)) throw Error('Invalid scratch name');
    const folder = join(root, owner.name);
    if (previous && previous.root !== root) throw Error('Scratch root changed');
    const create =
      (!task.review || (spec.host && spec.host !== LOCAL_HOST)) &&
      (!previous ||
        (recovering && !lstatSync(folder, { throwIfNoEntry: false })));
    if (create) mkdirSync(folder, { mode: 0o700 });
    const stat = lstatSync(folder);
    if (
      !stat.isDirectory() ||
      stat.uid !== process.getuid!() ||
      stat.mode & 0o077
    )
      throw Error('Unsafe session scratch folder');
    if (previous && !create && previous.inode !== stat.dev + ':' + stat.ino)
      throw Error('Session scratch changed');
    owner.inode = stat.dev + ':' + stat.ino;
    if (!previous || create) {
      if (task.review && readdirSync(folder).length)
        throw Error('Unowned review scratch is not empty');
      writeFileSync(join(folder, '.factory-session'), owner.name, {
        flag: 'wx',
        mode: 0o600,
      });
    }
    if (!markedSession(folder))
      throw Error('Session scratch ownership changed');
    if (!owner.roles.includes(spec.role)) owner.roles.push(spec.role);
    owner.role = spec.role;
    delete owner.waiting;
    // Persist the launch intent before calling the daemon. A lost response
    // must never make the previous owner's archive enough to remove the folder.
    owner.pending =
      typeof spec.workspace === 'string'
        ? spec.workspace
        : spec.workspace.folder;
    if (spec.host && spec.host !== LOCAL_HOST)
      (owner.hosts ??= []).push(spec.host);
    saveOwner(home, owner);
    return owner;
  });
  const folder = join(sessionRoot, owner.name);
  let started: StartedSession;
  try {
    started = start({
      ...spec,
      env: { ...spec.env, FACTORY_SCRATCH: folder, TMPDIR: folder },
      prompt: task.review
        ? spec.prompt
        : spec.prompt +
          '\nKeep every scratch file in your own $FACTORY_SCRATCH folder.',
    });
  } catch (error) {
    if (error instanceof RuntimeError && error.reason !== 'command-failed')
      adoptScratch(home, owner.pending, undefined, { name: owner.name });
    throw error;
  }
  if (started.id)
    adoptScratch(home, owner.pending, started.id, { name: owner.name });
  return started;
}
