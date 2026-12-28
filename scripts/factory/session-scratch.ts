import { randomUUID } from 'node:crypto';
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { withLock } from './lock.ts';
import { join } from 'node:path';
import {
  markedSession,
  SESSION_MARKER,
  scratchKey,
  reviewName,
  validMarker,
} from './scratch-root.ts';
import type { SessionSpec } from './runtime/runtime.ts';

export interface ScratchOwner {
  project: string;
  kind: 'issue' | 'seat' | 'review';
  task: string;
}

export function sessionFolder(owner: ScratchOwner) {
  return owner.kind === 'review'
    ? reviewName(owner.task)
    : 's-' + scratchKey(owner.project, owner.kind, owner.task);
}

// A released inode may be reused immediately, particularly on Linux. Give
// each newly created ownership marker a fresh identity. Existing installations
// can still reopen their original marker and runners keep their text marker.
function sameMarker(path: string, expected: string) {
  if (!markedSession(path)) return false;
  const saved = readFileSync(join(path, SESSION_MARKER), 'utf8');
  if (saved === expected) return true;
  if (!expected.startsWith('{')) return false;
  const { generation, ...owner } = JSON.parse(saved);
  return (
    typeof generation === 'string' &&
    /^[a-f0-9-]{36}$/.test(generation) &&
    JSON.stringify(owner) === expected
  );
}

// The marker is the only ownership record. A second attempt can complete an
// interrupted mkdir, but cannot claim an existing folder that contains work.
export function prepareSession(path: string, expected: string) {
  if (!validMarker(path, expected)) throw Error('invalid session identity');
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) mkdirSync(path, { mode: 0o700 });
  const found = lstatSync(path);
  if (
    !found.isDirectory() ||
    found.uid !== process.getuid!() ||
    found.mode & 0o077 ||
    (found.mode & 0o700) !== 0o700
  )
    throw Error('unsafe scratch permissions');
  const marker = join(path, SESSION_MARKER);
  const saved = lstatSync(marker, { throwIfNoEntry: false });
  if (!saved) {
    if (readdirSync(path).length) throw Error('nonempty unmarked folder');
    const value = expected.startsWith('{')
      ? JSON.stringify({ ...JSON.parse(expected), generation: randomUUID() })
      : expected;
    writeFileSync(marker, value, { flag: 'wx', mode: 0o600 });
  }
  if (!sameMarker(path, expected)) throw Error('unowned scratch');
  accessSync(path, constants.R_OK | constants.W_OK | constants.X_OK);
  const now = new Date();
  utimesSync(marker, now, now);
}

// Preparing scratch is best effort. Keep runtime.start outside this catch:
// even a lost launch response must never trigger a second launch.
export function privateScratch(
  root: string,
  owner: ScratchOwner,
  warn: (line: string) => void,
) {
  const name = sessionFolder(owner);
  const path = join(root, name);
  try {
    const marker = JSON.stringify({ ...owner, name });
    // A refusal must not even change the parent directory's timestamp.
    // Only an existing, valid child could be on a removal list. An empty
    // directory has no marker and cannot pass the final ownership check.
    const found = lstatSync(path, { throwIfNoEntry: false });
    if (
      found?.isDirectory() &&
      (found.mode & 0o777) === 0o700 &&
      sameMarker(path, marker)
    )
      withLock(
        join(root, '.' + name + '.retire.lock'),
        () => prepareSession(path, marker),
        { timeoutMs: 0 },
      );
    else prepareSession(path, marker);
    return path;
  } catch (error) {
    const reason =
      error instanceof Error ? error.message.split('\n')[0] : 'unavailable';
    warn(
      'scratch ' +
        JSON.stringify(path) +
        ' unavailable (' +
        reason +
        '), using the shared root',
    );
    return root;
  }
}

export function sessionSpec(
  spec: SessionSpec,
  issue: string | undefined,
  warn: (line: string) => void,
): SessionSpec {
  const root = spec.env?.FACTORY_SCRATCH;
  if (!root) return spec;
  const owner: ScratchOwner = {
    project: spec.env?.FACTORY_PROJECT_ID || spec.labels?.team || '',
    kind: issue ? 'issue' : 'seat',
    task: issue || spec.role,
  };
  const folder = privateScratch(root, owner, warn);
  if (folder === root) return spec;
  return {
    ...spec,
    env: { ...spec.env, FACTORY_SCRATCH: folder, TMPDIR: folder },
    prompt:
      spec.prompt +
      '\nKeep every scratch file in your own $FACTORY_SCRATCH folder.',
  };
}
