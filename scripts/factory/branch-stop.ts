import { lstatSync } from 'node:fs';
import { join } from 'node:path';
// Check the project stop files before loading job settings or opening Git.
export function stopped(home: string) {
  for (const file of ['workspace-sweep.off', 'branch-sweep.off']) {
    try {
      lstatSync(join(home, file));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return false;
}
