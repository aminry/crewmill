// The factory scratch root (the owner, 2026-12-06, option 2 for the scratch
// sweep): one folder that our team sessions are told to put scratch in
// (`FACTORY_SCRATCH`, set by the recycle launcher), and the only place the sweep
// deletes in. What is in it is ours by construction, so the sweep needs no
// name patterns; the marker file proves the folder was made as a scratch root
// and not just named like one.
import { FACTORY_SCRATCH } from './project-bootstrap.ts';
import { legacyScratches } from './legacy-installation.ts';
import { FACTORY_PATHS } from './project.ts';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  installationScratch,
  MARKER,
  MARKER_TEXT,
  rootFault,
  type RootCheck,
} from './scratch-root.ts';

export {
  MARKER,
  MARKER_TEXT,
  SHARED,
  rootFault,
  type RootCheck,
} from './scratch-root.ts';

/** Where the root is by default: the user's own cache, never a shared temp folder. */
export function scratchRoots(home: string) {
  return [
    defaultScratchRoot(home),
    join(home, FACTORY_SCRATCH),
    ...legacyScratches().map(({ root }) => join(home, root)),
  ];
}

export const defaultScratchRoot = (home = homedir()) =>
  join(home, FACTORY_PATHS.scratch);

// Commands that coordinate across seats need the installation, while
// session files (for example a PR body) stay in their inherited child.
export function sharedScratchRoot(
  configured = process.env.FACTORY_SCRATCH,
  fallback = defaultScratchRoot(),
) {
  return installationScratch(configured || fallback);
}

/**
 * Make the root when it is not there, with its marker (mode 0700). An existing
 * folder gets a marker only when it is empty: a folder that already holds
 * things is never turned into a place the sweep deletes in.
 * The root's path, or why it is not usable.
 */
export function ensureScratchRoot(
  root: string,
  check: RootCheck,
): { root: string } | { refused: string } {
  const fault = rootFault(root, check);
  if (fault === null) return { root };
  if (fault !== 'missing' && fault !== 'the scratch root has no marker file')
    return { refused: fault };
  try {
    if (fault === 'missing') {
      mkdirSync(dirname(root), { recursive: true, mode: 0o700 });
      mkdirSync(root, { mode: 0o700 });
    } else if (readdirSync(root).length)
      return { refused: 'the folder is not empty and has no marker file' };
    writeFileSync(join(root, MARKER), MARKER_TEXT, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    return {
      refused: `the scratch root could not be made (${(error as NodeJS.ErrnoException).code ?? 'error'})`,
    };
  }
  const again = rootFault(root, check);
  return again === null ? { root } : { refused: again };
}

/**
 * The watcher's line while `ensureScratchRoot` would refuse the root, so that
 * recycle's new sessions would start without FACTORY_SCRATCH. It makes and changes
 * nothing. The state word is the reason, so a new reason is a new message.
 */
export function scratchRootLines(root: string, check: RootCheck): string[] {
  let fault = rootFault(root, check);
  if (fault === null || fault === 'missing') return [];
  // An empty folder without a marker is one recycle marks and uses.
  if (fault === 'the scratch root has no marker file') {
    try {
      if (!readdirSync(root).length) return [];
      fault = 'the folder is not empty and has no marker file';
    } catch {
      fault = 'the scratch root could not be read';
    }
  }
  const word = fault
    .replace(/^the (scratch root )?/, '')
    .replace(/[^a-z0-9]+/gi, '-');
  return [`ACTION scratch-root-refused factory:scratch ${word} 0`];
}
