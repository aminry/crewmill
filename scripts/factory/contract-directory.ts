import { lstatSync, openSync, closeSync, readSync, constants } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { lockHolder } from './lock.ts';

export const LOCAL_RUN_PREFIX = 'contract-local-';

/** A crash can leave the two disposable clones and their build outputs.
 * Require the exact owner header in the adjacent private log. Never follow
 * links to the run, project, marker or log. The ordinary sweep checks age
 * inside the project, all open paths and the previous pass's listing. */
export function abandonedProject(
  dir: string,
  uid: number,
  changedSince: number,
) {
  const run = dirname(dir);
  const part = basename(dir);
  if (!/^p[0-9]+$/.test(part) || !basename(run).startsWith(LOCAL_RUN_PREFIX))
    return false;
  try {
    for (const path of [run, dir]) {
      const stat = lstatSync(path);
      if (!stat.isDirectory() || stat.uid !== uid || stat.mode & 0o077)
        return false;
    }
    const header = (file: string) => {
      const stat = lstatSync(file);
      if (
        !stat.isFile() ||
        stat.uid !== uid ||
        stat.mode & 0o077 ||
        stat.nlink !== 1 ||
        Math.max(stat.ctimeMs, stat.mtimeMs) >= changedSince
      )
        return '';
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const data = Buffer.alloc(1024);
        const count = readSync(fd, data);
        const end = data.subarray(0, count).indexOf(10);
        return end > 0 ? data.toString('utf8', 0, end) : '';
      } finally {
        closeSync(fd);
      }
    };
    const marker = header(join(dir, 'owner'));
    if (!marker || marker !== header(join(run, part + '.log'))) return false;
    const row = JSON.parse(marker);
    return (
      row.run === basename(run) &&
      row.part === part &&
      typeof row.token === 'string' &&
      /^[a-f0-9-]{36}$/.test(row.token) &&
      Number.isSafeInteger(row.pid) &&
      row.pid > 0 &&
      typeof row.start === 'string' &&
      !!row.start &&
      lockHolder(dir).state === 'stale'
    );
  } catch {
    return false;
  }
}
