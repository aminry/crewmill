// Temp folders for tests. `testTempDir` is the only way a test makes one
// (scripts/program/test/temp-dir-check.test.ts), and temp-dir-setup.ts removes
// them when the test file ends, whether its tests passed or not.
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const made: string[] = [];
let removal = false;

/** A new folder under the temp folder (or `parent`), removed with the file. */
export function testTempDir(prefix: string, parent = tmpdir()): string {
  if (!removal)
    throw new Error(
      'testTempDir needs scripts/testing/temp-dir-setup.ts in setupFiles',
    );
  const dir = mkdtempSync(join(parent, prefix));
  made.push(dir);
  return dir;
}

function removeAll() {
  const failures: unknown[] = [];
  for (const dir of made.splice(0))
    try {
      removeTree(dir);
    } catch (error) {
      failures.push(error);
    }
  if (failures.length)
    throw new AggregateError(failures, 'Temp folders could not be removed');
}

/** For the setup file: registers the removal with the test file's hooks. */
export function removeTempDirsAfterFile(
  afterAll: (hook: () => void) => void,
): void {
  removal = true;
  afterAll(removeAll);
}

/** A folder a test made unreadable or read-only can't be emptied as it is. */
function restoreOwnerAccess(path: string) {
  // lstat: a link is removed as a link, and its target is left alone.
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return;
  try {
    if ((stat.mode & 0o700) !== 0o700)
      chmodSync(path, (stat.mode & 0o7777) | 0o700);
    for (const name of readdirSync(path)) restoreOwnerAccess(join(path, name));
  } catch {
    // Not ours to change: the removal below reports what it could not remove.
  }
}

export function removeTree(path: string): void {
  restoreOwnerAccess(path);
  // Retries cover a child process that is still writing as it exits.
  rmSync(path, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
}
