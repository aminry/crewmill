// The Paseo session listing the factory's ownership checks read: who holds a
// seat, a claim or a pull request. `paseo ls` without `--global` can leave out
// a session Paseo created late, after `paseo run` had already given up on it:
// Paseo records such a session under a workspace of its own that the plain
// listing does not show. This listing adds those sessions back, but only this
// team's and only in this installation's worktrees (the project's own Paseo
// worktree folder and the product checkout), so a session of another team, of
// another installation of the same project, or one that runs elsewhere, still
// never counts.
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { paseoWorktreesIn } from './local-settings.ts';
import { programDirectory } from './product.ts';
import { PRODUCT, TASK_PROJECT } from './project.ts';
import { realRunner, type RunResult, type Runner } from './runner.ts';

/** The plain listing every caller read before (`paseo ls --json --background`). */
export const LISTING = ['ls', '--json', '--background'] as const;
/** The same listing across every workspace Paseo records. */
export const GLOBAL_LISTING = [...LISTING, '--global'] as const;

/** Which sessions of the global listing count: this team's, in these folders. */
export interface ListingScope {
  team: string;
  /** The installation's worktrees: the project's Paseo worktree folder (when known) and the checkout. */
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

/**
 * The project's own Paseo worktree folder, in full: the configured one, else
 * the one Paseo lists the project's worktrees in (local-settings.ts), else
 * null. Never the shared Paseo worktree root, which holds every Paseo
 * project's worktrees on the machine, another installation's included.
 */
export function projectWorktrees(
  run: Runner,
  home = homedir(),
  configured = PRODUCT.paseoWorktrees,
): string | null {
  if (configured) return join(home, configured);
  let listed: unknown;
  try {
    const listing = run('paseo', ['workspace', 'ls', '--json', '--background']);
    listed = listing.code === 0 ? JSON.parse(listing.stdout) : undefined;
  } catch {
    listed = undefined;
  }
  const folder = paseoWorktreesIn(
    listed,
    PRODUCT.paseoProject,
    home,
    PRODUCT.paseoWorktreeRoot,
  );
  return folder ? join(home, folder) : null;
}

const rootsByProgram = new Map<string, string[]>();

/**
 * The installation's worktrees the global listing's additions must be in:
 * the project's Paseo worktree folder, when it can be placed, and the product
 * checkout. One that cannot be placed adds no Paseo worktree (fails closed).
 */
export function installationRoots(
  env: NodeJS.ProcessEnv = process.env,
  run: Runner = realRunner,
  home = homedir(),
): string[] {
  const key = `${env.FACTORY_PROGRAM_DIR ?? ''}\0${process.cwd()}\0${home}`;
  let roots = rootsByProgram.get(key);
  if (!roots) {
    const program = programDirectory(env);
    const worktrees = projectWorktrees(run, home);
    roots = [
      ...(worktrees ? [worktrees] : []),
      ...(program ? [join(program, PRODUCT.checkoutFromProgram)] : []),
    ];
    // An unplaced folder is asked again next time, since Paseo may list it by then.
    if (worktrees) rootsByProgram.set(key, roots);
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
