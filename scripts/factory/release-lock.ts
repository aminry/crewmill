import { execFileSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { basename, join } from 'node:path';

// Direct commands, services and detached passes can outlive the launching
// shell. Keep this descriptor open for the life of this process. Python takes
// the lock on the same open file description, as in project-env.sh.
export function keepRelease(release: string) {
  if (!/^app-release\.(?:[A-Za-z0-9]{8}|[0-9a-f]{32})$/.test(basename(release)))
    return;
  const fd = openSync(join(release, 'scripts/factory/project-env.sh'), 'r');
  try {
    execFileSync(
      'python3',
      [
        '-I',
        '-c',
        'import fcntl; fcntl.flock(3, fcntl.LOCK_SH | fcntl.LOCK_NB)',
      ],
      { stdio: ['ignore', 'ignore', 'inherit', fd] },
    );
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
