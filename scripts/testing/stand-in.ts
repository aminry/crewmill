// Fake commands for tests. macOS inspects each new executable file before its
// first run, one file at a time for the whole machine: about 200 ms each, and
// several seconds when other work is writing executables too (product #4848).
// So a test does not write a new one. `standIn` links the command's name to one
// shim made once per run, and writes the script beside the link, where no
// first run has to wait for it.
import { rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

// The name of the variable which carries the run's shim to its workers.
const SHIM_PATH = 'TEST_STAND_IN_SHIM';

// $0 is the link the command was started by. The script's own `#!` line names
// what runs it: split into words, with globbing off.
const SHIM = `#!/bin/sh
set -f
IFS= read -r line <"$0.body"
exec \${line#??} "$0.body" "$@"
`;

/**
 * Writes the run's shim into the run's own folder. temp-run.ts calls it once,
 * before the workers start, so there is no race to make it and no file found
 * on disk to trust. Returns a function that gives the variable back its value
 * from before, for the run's teardown, which removes the shim with the folder.
 */
export function makeStandInShim(folder: string): () => void {
  const path = join(folder, 'stand-in');
  // Read-only, so writing through a link fails instead of changing every fake.
  writeFileSync(path, SHIM, { mode: 0o555, flag: 'wx' });
  const previous = process.env[SHIM_PATH];
  process.env[SHIM_PATH] = path;
  return () => {
    if (previous === undefined) delete process.env[SHIM_PATH];
    else process.env[SHIM_PATH] = previous;
  };
}

/**
 * Makes `path` a command which runs `script`, replacing what is there. The
 * script starts with a `#!` line, as a command file would, and sees its own
 * path as `path` plus `.body`.
 */
export function standIn(path: string, script: string): void {
  if (!script.startsWith('#!'))
    throw new Error(`The stand-in for ${path} needs a #! line`);
  const shim = process.env[SHIM_PATH];
  if (!shim)
    throw new Error(
      'standIn needs scripts/testing/temp-run.ts as a Vitest globalSetup',
    );
  writeFileSync(`${path}.body`, script);
  rmSync(path, { force: true });
  symlinkSync(shim, path);
}
