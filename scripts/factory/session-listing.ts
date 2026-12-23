// The Paseo session listing the factory's ownership checks read: who holds a
// seat, a claim or a pull request. `paseo ls` without `--global` can leave out
// a session Paseo created late, after `paseo run` had already given up on it:
// Paseo records such a session under a workspace of its own that the plain
// listing does not show. This listing adds those sessions back, but only this
// team's and only in this installation's worktrees, so a session of another
// team, or one that runs elsewhere, still never counts.
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { programDirectory } from './product.ts';
import { PRODUCT, TASK_PROJECT } from './project.ts';
import type { RunResult, Runner } from './runner.ts';

/** The plain listing every caller read before (`paseo ls --json --background`). */
export const LISTING = ['ls', '--json', '--background'] as const;
/** The same listing across every workspace Paseo records. */
export const GLOBAL_LISTING = [...LISTING, '--global'] as const;

/** Which sessions of the global listing count: this team's, in these folders. */
export interface ListingScope {
  team: string;
  /** The installation's worktree roots: the Paseo worktree root and the checkout. */
  roots: readonly string[];
}

/** `paseo ls` shortens the home directory to `~`; paths are compared in full. */
export const fullPath = (cwd: string, home = homedir()) =>
  cwd === '~' || cwd.startsWith('~/') ? home + cwd.slice(1) : cwd;

/** Whether a folder is one of the roots or inside one, by real path. */
export function underRoots(path: string, roots: readonly string[]): boolean {
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return false;
  }
  return roots.some((root) => {
    let base: string;
    try {
      base = realpathSync(root);
    } catch {
      return false;
    }
    return real === base || real.startsWith(`${base}/`);
  });
}

const rootsByProgram = new Map<string, string[]>();

/**
 * The installation's worktree roots, as the recycle job reads them: the Paseo
 * worktree root and the product checkout (commands/recycle.ts).
 */
export function installationRoots(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const key = `${env.FACTORY_PROGRAM_DIR ?? ''}\0${process.cwd()}`;
  let roots = rootsByProgram.get(key);
  if (!roots) {
    const program = programDirectory(env);
    roots = [
      join(homedir(), PRODUCT.paseoWorktreeRoot),
      ...(program ? [join(program, PRODUCT.checkoutFromProgram)] : []),
    ];
    rootsByProgram.set(key, roots);
  }
  return roots;
}

/** This project's scope: its team, in the installation's worktrees. */
export const projectScope = (): ListingScope => ({
  team: TASK_PROJECT.team,
  roots: installationRoots(),
});

const parsed = (result: RunResult): unknown[] | null => {
  if (result.code !== 0) return null;
  try {
    const body = JSON.parse(result.stdout) as unknown;
    return Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
};

/**
 * A global session that counts for the scope: it names the team, and its
 * folder is in one of the installation's worktrees.
 */
export function inScope(session: unknown, scope: ListingScope): boolean {
  if (!session || typeof session !== 'object') return false;
  const { id, cwd, labels } = session as {
    id?: unknown;
    cwd?: unknown;
    labels?: unknown;
  };
  return (
    typeof id === 'string' &&
    typeof cwd === 'string' &&
    !!labels &&
    typeof labels === 'object' &&
    (labels as Record<string, unknown>).team === scope.team &&
    underRoots(fullPath(cwd), scope.roots)
  );
}

/**
 * `paseo ls --json --background`, with the sessions of the scope that only
 * `--global` lists added after the plain ones. The answer has the shape of
 * the plain listing's, so a caller reads it as before: a plain listing that
 * fails is returned as it is, and a global one that fails or does not answer
 * with a list leaves the plain one as it is.
 */
export function scopedListing(
  run: Runner,
  scope: ListingScope,
  options?: Parameters<Runner>[2],
): RunResult {
  const plain = run('paseo', [...LISTING], options);
  const local = parsed(plain);
  if (!local) return plain;
  const global = parsed(run('paseo', [...GLOBAL_LISTING], options));
  if (!global) return plain;
  const seen = new Set(
    local.flatMap((one) =>
      one && typeof (one as { id?: unknown }).id === 'string'
        ? [(one as { id: string }).id]
        : [],
    ),
  );
  const added = global.filter(
    (one) => inScope(one, scope) && !seen.has((one as { id: string }).id),
  );
  if (!added.length) return plain;
  return {
    code: 0,
    stdout: JSON.stringify([...local, ...added]),
    stderr: plain.stderr,
  };
}

/**
 * A runner that answers the plain listing with the scoped one, for a caller
 * that reads `paseo ls --json --background` through a runner.
 */
export const scopedRunner =
  (run: Runner, scope: ListingScope): Runner =>
  (command, args, options) =>
    command === 'paseo' && args.join(' ') === LISTING.join(' ')
      ? scopedListing(run, scope, options)
      : run(command, args, options);
