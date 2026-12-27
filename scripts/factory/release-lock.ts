import { execFileSync } from 'node:child_process';
import { closeSync, openSync, fstatSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';

// The pulls pass is detached. Pass the open descriptor explicitly so the
// parent can exit even before the child starts loading the CLI.
export let releaseDescriptor: number | undefined;

// Direct commands, services and detached passes can outlive the launching
// shell. Keep this descriptor open for the life of this process. Python takes
// the lock on the same open file description, as in project-env.sh.
export function keepRelease(checkout: string) {
  const release = realpathSync(checkout);
  if (!/^app-release\.(?:[A-Za-z0-9]{8}|[0-9a-f]{32})$/.test(basename(release)))
    return;
  const fd = openSync(join(release, 'scripts/factory/project-env.sh'), 'r');
  try {
    execFileSync(
      'python3',
      [
        '-I',
        '-c',
        `import fcntl, os
fcntl.flock(3, fcntl.LOCK_SH | fcntl.LOCK_NB)
if not os.fstat(3).st_nlink:
    raise SystemExit("The running job lost its app release")`,
      ],
      { stdio: ['ignore', 'ignore', 'inherit', fd] },
    );
    // A tick execs Node with its shell lock. Drop that inheritable copy
    // before starting any children, even on platforms that pass extra fds.
    const copy = process.env.FACTORY_RELEASE_FD;
    delete process.env.FACTORY_RELEASE_FD;
    if ((copy === '9' || copy === '3') && Number(copy) !== fd) {
      const previous = Number(copy);
      const own = fstatSync(fd);
      let inherited;
      try {
        inherited = fstatSync(previous);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EBADF') throw error;
      }
      if (inherited?.dev === own.dev && inherited.ino === own.ino)
        closeSync(previous);
    }
    releaseDescriptor = fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
