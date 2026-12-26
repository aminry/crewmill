// Node's compile cache for the factory's own processes (issue 292). Every
// command, wrapper and job start compiles the same few hundred modules again;
// with the cache warm, a start reads their compiled code instead, which took
// about a fifth off a `crewmill status` on a busy host.
//
// project-bootstrap.ts turns it on as it loads, which is before each entry
// (factory.ts, task.ts, project-cli.ts) imports the bulk of its command. ESM
// compiles an entry's static imports before any of them runs, so those few
// modules stay uncached; the command's own code is cached.
//
// The cache is in the factory checkout's own node_modules/.cache, as other
// tools keep theirs: one per checkout or installation app, written only by the
// user who installed its dependencies (a cache in a shared temporary folder
// could be written by another user of the host). Node keys each entry by the
// module's source and its own version, so a moved app never reads stale code,
// and when the folder cannot be made the process runs as without one.
// A NODE_COMPILE_CACHE of the environment turns Node's cache on from the start
// in the folder it names, which this leaves alone, and
// NODE_DISABLE_COMPILE_CACHE=1 turns it off.
import { enableCompileCache } from 'node:module';
import { resolve } from 'node:path';

/** The compile cache folder of the factory checkout at `root`. */
export const compileCacheDirectory = (root: string) =>
  resolve(root, 'node_modules/.cache/crewmill-compile');

export function enableFactoryCompileCache(root: string) {
  try {
    return enableCompileCache(compileCacheDirectory(root));
  } catch {
    // A cache is only ever a speed-up.
    return undefined;
  }
}
