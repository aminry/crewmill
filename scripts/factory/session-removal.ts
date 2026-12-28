import { lstatSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { sessionName, markedSession } from './scratch-root.ts';

function retiredPath(root: string, name: string, inode: string) {
  if (!sessionName(name) || !/^\d+:\d+$/.test(inode))
    throw Error('invalid retirement identity');
  return join(root, '.retired-' + name + '-' + inode.replace(':', '-'));
}

// A restart may finish only the original inode under its quarantine name.
// Never continue a partial recursive removal by opening the launch path.
export function finishRemoval(root: string, name: string, inode: string) {
  const path = retiredPath(root, name, inode);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return;
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid!() ||
    info.dev + ':' + info.ino !== inode
  )
    throw Error('quarantine changed');
  rmSync(path, { recursive: true });
}
export function commitRemoval(root: string, name: string, inode: string) {
  const path = join(root, name);
  const target = retiredPath(root, name, inode);
  const info = lstatSync(path);
  if (
    info.dev + ':' + info.ino !== inode ||
    !markedSession(path) ||
    lstatSync(target, { throwIfNoEntry: false })
  )
    throw Error('retirement identity changed');
  renameSync(path, target);
  finishRemoval(root, name, inode);
}
