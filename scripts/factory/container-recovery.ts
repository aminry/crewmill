import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { markedSession, SESSION_MARKER } from './scratch-root.ts';
import type { Runner } from './runner.ts';

export interface Ownership {
  home: string;
  session: string;
  generation: string;
  id: string;
  name: string;
  cwd: string;
  image: string;
}

export function durable(home: string, name: string, generation: string) {
  return join(
    home,
    'container-scratch',
    'session-' + name + '-' + generation,
    'files',
  );
}

function marker(owner: Ownership) {
  const { home, session, generation, id, name, cwd, image } = owner;
  return JSON.stringify({
    name: 'session-' + name + '-' + generation,
    home,
    session,
    generation,
    id,
    cwd,
    image,
  });
}

export function provision(home: string, name: string, generation: string) {
  const root = join(home, 'container-scratch');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (
    realpathSync(root) !== root ||
    lstatSync(root).uid !== process.getuid!() ||
    (lstatSync(root).mode & 0o7777) !== 0o700
  )
    throw Error('unsafe scratch parent');
  const dir = join(
    home,
    'container-scratch',
    'session-' + name + '-' + generation,
  );
  mkdirSync(dir, { mode: 0o700 });
  mkdirSync(join(dir, 'files'), { mode: 0o700 });
}
export function bindScratch(owner: Ownership) {
  const name = 'session-' + owner.name + '-' + owner.generation;
  const dir = join(owner.home, 'container-scratch', name);
  writeFileSync(join(dir, SESSION_MARKER), name, { flag: 'wx', mode: 0o600 });
  writeFileSync(join(dir, 'ownership.json'), marker(owner), {
    flag: 'wx',
    mode: 0o600,
  });
}

export function verifyScratch(owner: Ownership, allowRemovedFiles = false) {
  const dir = join(
    owner.home,
    'container-scratch',
    'session-' + owner.name + '-' + owner.generation,
  );
  const files = join(dir, 'files');
  if (
    typeof owner.generation !== 'string' ||
    !/^[a-zA-Z0-9_-]+$/.test(owner.generation) ||
    realpathSync(dir) !== dir ||
    (lstatSync(dir).mode & 0o7777) !== 0o700
  )
    throw Error('unsafe scratch generation');
  const info = lstatSync(files, { throwIfNoEntry: false });
  if (
    !owner.generation ||
    !markedSession(dir) ||
    readFileSync(join(dir, SESSION_MARKER), 'utf8') !==
      'session-' + owner.name + '-' + owner.generation ||
    !lstatSync(join(dir, 'ownership.json')).isFile() ||
    readFileSync(join(dir, 'ownership.json'), 'utf8') !== marker(owner) ||
    (info
      ? !info.isDirectory() ||
        info.uid !== process.getuid!() ||
        (info.mode & 0o7777) !== 0o700 ||
        realpathSync(files) !== files
      : !allowRemovedFiles) ||
    !lstatSync(owner.cwd).isDirectory() ||
    realpathSync(owner.cwd) !== owner.cwd
  )
    throw Error('unsafe private container scratch');
  return files;
}

export const ownershipFormat =
  '{{.Id}}\n{{.Image}}\n{{.Config.WorkingDir}}\n{{index .Config.Labels "crewmill.session"}}\n{{index .Config.Labels "crewmill.generation"}}\n{{.State.Running}}\n{{json .Mounts}}';

export function verifyStopped(owner: Ownership, run: Runner) {
  const source = verifyScratch(owner);
  const result = run(
    'podman',
    ['container', 'inspect', '--format', ownershipFormat, owner.id],
    { timeoutMs: 30000 },
  );
  const [id, image, cwd, name, generation, running, mounts] = result.stdout
    .trim()
    .split('\n');
  if (
    result.code !== 0 ||
    result.signal ||
    id !== owner.id ||
    'sha256:' + image !== owner.image ||
    cwd !== owner.cwd ||
    name !== owner.name ||
    generation !== owner.generation ||
    running !== 'false' ||
    !mounts
  )
    throw Error('container ownership changed');
  const list = JSON.parse(mounts);
  // A second bind of an ancestor or sibling defeats the private bind.
  // The only installation paths allowed alongside it are exact turn inputs.
  const permitted = new Set([
    owner.cwd,
    join(owner.home, 'forward'),
    join(owner.home, 'claude-egress'),
    join(owner.home, 'sessions', owner.session, 'exchange'),
  ]);
  const target = join(owner.home, 'scratch');
  for (const m of list) {
    if (m.Source === source && m.Destination === target) continue;
    if (
      m.Destination === target ||
      m.Destination?.startsWith(target + '/') ||
      m.Source === source
    )
      throw Error('shared scratch mount');
    if (m.Type !== 'bind' || permitted.has(m.Source)) continue;
    if (
      !m.Source ||
      m.Source === '/' ||
      m.Source === owner.home ||
      owner.home.startsWith(m.Source + '/') ||
      m.Source.startsWith(owner.home + '/')
    )
      throw Error('shared scratch mount');
  }
  for (const [from, to] of [
    [source, join(owner.home, 'scratch')],
    [owner.cwd, owner.cwd],
  ]) {
    const matches = list.filter(
      (m: { Destination: string }) => m.Destination === to,
    );
    if (
      matches.length !== 1 ||
      matches[0].Type !== 'bind' ||
      matches[0].Source !== from ||
      matches[0].RW !== true ||
      (from === source &&
        !['nosuid', 'nodev', 'noexec'].every((flag) =>
          matches[0].Options?.includes(flag),
        ))
    )
      throw Error('unexpected container mount');
  }
  return source;
}

export const RECOVERY_HOLD = 'container recovery quarantined';
function hold(owner: Ownership) {
  return join(
    owner.home,
    'container-scratch',
    'session-' + owner.name + '-' + owner.generation,
    'HOLD',
  );
}
export function requireReleased(owner: Ownership) {
  if (lstatSync(hold(owner), { throwIfNoEntry: false }))
    throw Error(RECOVERY_HOLD);
}
export function saveStopped(owner: Ownership, run: Runner) {
  requireReleased(owner);
  const root = join(owner.home, 'recovery');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (
    realpathSync(root) !== root ||
    lstatSync(root).mode & 0o077 ||
    lstatSync(root).uid !== process.getuid!()
  )
    throw Error('unsafe recovery root');
  const out = join(root, owner.name + '-' + randomUUID());
  mkdirSync(out, { mode: 0o700 });
  try {
    if (!/^sha256:[a-f0-9]{64}$/.test(owner.image))
      throw Error('untrusted image');
    const source = verifyStopped(owner, run);
    const turns = join(owner.home, 'sessions', owner.session, 'turns');
    const logs = existsSync(turns);
    if (
      logs &&
      (!lstatSync(turns).isDirectory() || realpathSync(turns) !== turns)
    )
      throw Error('unsafe turn directory');
    const result = run(
      'podman',
      [
        'run',
        '--rm',
        '--pull=never',
        '--network=none',
        '--read-only',
        '--cap-drop=all',
        '--security-opt=no-new-privileges',
        '--userns=keep-id',
        '--user',
        process.getuid!() + ':' + process.getgid!(),
        '--memory=2g',
        '--pids-limit=64',
        '--cpus=1',
        '--http-proxy=false',
        '--volume',
        owner.cwd + ':/checkout:ro',
        '--volume',
        source + ':/scratch:ro',
        '--volume',
        out + ':/save:rw',
        ...(logs ? ['--volume', turns + ':/turns:ro'] : []),
        '--volume',
        join(import.meta.dirname, 'entry-point.ts') + ':/entry-point.ts:ro',
        '--volume',
        join(import.meta.dirname, 'save-container.ts') +
          ':/save-container.ts:ro',
        '--entrypoint=/usr/local/bin/node',
        owner.image,
        '/save-container.ts',
        ...(logs ? ['/turns'] : []),
      ],
      { timeoutMs: 120000 },
    );
    if (
      result.code !== 0 ||
      result.signal ||
      result.stdout.trim() !== 'verified' ||
      !existsSync(join(out, 'manifest.json'))
    )
      throw Error('incomplete export');
    savedState(out);
    writeFileSync(join(out, 'verified.json'), marker(owner), {
      flag: 'wx',
      mode: 0o600,
    });
    return out;
  } catch {
    writeFileSync(join(out, 'QUARANTINE'), marker(owner), {
      flag: 'wx',
      mode: 0o600,
    });
    if (
      typeof owner.generation === 'string' &&
      /^[a-zA-Z0-9_-]+$/.test(owner.generation)
    ) {
      const dir = dirname(hold(owner));
      if (existsSync(dir) && realpathSync(dir) === dir)
        try {
          writeFileSync(hold(owner), out, { flag: 'wx', mode: 0o600 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
    }
    throw Error(RECOVERY_HOLD);
  }
}

function requireFile(path: string) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1) throw Error('unsafe recovery file');
}

export function savedState(path: string) {
  requireFile(join(path, 'manifest.json'));
  requireFile(join(path, 'history.bundle'));
  const row = JSON.parse(readFileSync(join(path, 'manifest.json'), 'utf8'));
  if (
    typeof row.dirty !== 'boolean' ||
    typeof row.branch !== 'string' ||
    !/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(row.head)
  )
    throw Error('incomplete recovery manifest');
  return {
    dirty: row.dirty,
    head: row.head as string,
    branch: row.branch as string,
  };
}

export function verifySave(owner: Ownership, path: string) {
  requireReleased(owner);
  if (
    dirname(path) !== join(owner.home, 'recovery') ||
    realpathSync(path) !== path ||
    lstatSync(join(path, 'QUARANTINE'), { throwIfNoEntry: false })
  )
    throw Error('unsafe recovery receipt');
  requireFile(join(path, 'verified.json'));
  savedState(path);
  if (readFileSync(join(path, 'verified.json'), 'utf8') !== marker(owner))
    throw Error('foreign recovery copy');
}
