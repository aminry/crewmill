import { lstatSync } from 'node:fs';
import { join } from 'node:path';
// Fan-out gives each project a home while the workspace job's switch
// stays in the installation home. A dangling link counts as a stop too.
export function stopped(home: string, installationHome?: string) {
  const files = [
    join(home, 'workspace-sweep.off'),
    join(home, 'branch-sweep.off'),
  ];
  if (installationHome && installationHome !== home)
    files.push(join(installationHome, 'workspace-sweep.off'));
  for (const file of files) {
    try {
      lstatSync(file);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return false;
}
