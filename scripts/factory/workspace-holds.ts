import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { printable } from './printable.ts';

export const holds = 'recycle-held-workspaces';

export function heldWorkspaces(home: string): string[] {
  const dir = join(home, holds);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    return ['unreadable workspace holds directory'];
  }
  return entries.sort().flatMap((name) => {
    const unreadable = [`unreadable workspace hold ${printable(name)}`];
    try {
      const file = join(dir, name);
      if (!lstatSync(file).isFile()) return unreadable;
      const [folder, message] = readFileSync(file, 'utf8').split('\n');
      if (!folder || !message) return unreadable;
      return existsSync(folder)
        ? [printable(`${message} Folder: ${folder}`)]
        : [];
    } catch {
      return unreadable;
    }
  });
}
