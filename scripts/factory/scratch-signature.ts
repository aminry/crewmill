import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// The newest timestamp alone misses a replacement with preserved dates or an
// edit underneath another, newer file. Include directory identity and ctime.
export function scratchSignature(folder: string, until: number) {
  const digest = createHash('sha256');
  const volume = lstatSync(folder, { bigint: true }).dev;
  const stack = [folder];
  while (stack.length) {
    if (Date.now() >= until) throw Error('scratch inspection expired');
    const path = stack.pop()!;
    const info = lstatSync(path, { bigint: true });
    if (volume !== info.dev) throw Error('scratch mount changed');
    digest.update(
      JSON.stringify([
        path,
        ...[
          info.dev,
          info.ino,
          info.mode,
          info.size,
          info.mtimeNs,
          info.ctimeNs,
        ].map(String),
      ]),
    );
    if (info.isDirectory())
      for (const file of readdirSync(path).sort()) stack.push(join(path, file));
  }
  return digest.digest('hex');
}
