import { spawnSync } from 'node:child_process';
import { readdirSync, statfsSync } from 'node:fs';
import { REVIEW_FOLDER } from './runtime/runtime.ts';
import { join } from 'node:path';

export function largestKept(
  root: string,
  kept: Map<string, string>,
  paths: string[],
  left: number,
  out: (line: string) => void,
) {
  const rows = folderSizes(root, paths, left);
  if (rows.length !== paths.length || rows.includes('deferred'))
    out('kept sizes incomplete: largest known only, other sizes unavailable');
  const basis = process.platform === 'darwin' ? 'private' : 'apparent only';
  const ranked = paths.map((path, index) => ({
    path,
    bytes:
      rows.length === paths.length && /^\d+$/.test(rows[index] ?? '')
        ? Number(rows[index])
        : NaN,
  }));
  for (const { path, bytes } of ranked
    .sort((a, b) => (b.bytes || 0) - (a.bytes || 0))
    .slice(0, 10)) {
    out(
      `largest kept ${JSON.stringify(path)} ${Number.isFinite(bytes) ? basis + ' ' + bytes + ' bytes' : 'size unavailable'}: ${kept.get(path)}`,
    );
  }
}

function folderSizes(root: string, paths: string[], left: number) {
  const sizes = spawnSync(
    'python3',
    ['-I', join(import.meta.dirname, 'sweep-size.py'), root, String(left)],
    {
      timeout: Math.ceil(left) + 1000,
      input: JSON.stringify(paths),
      encoding: 'utf8',
    },
  );
  return sizes.status === 0 && !sizes.signal
    ? sizes.stdout.trimEnd().split('\n')
    : [];
}

export function reviewPressure(root: string, free?: number) {
  try {
    const paths = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && REVIEW_FOLDER.test(entry.name))
      .map((entry) => join(root, entry.name));
    if (!paths.length) return '';
    const { bavail, bsize } = statfsSync(root);
    const rows = folderSizes(root, paths, 30000);
    const sizes = rows.filter((row) => /^\d+$/.test(row)).map(Number);
    const total = sizes.reduce((sum, value) => sum + value, 0);
    if (total <= (free ?? bavail * bsize) / 10) return '';
    const partial = sizes.length !== paths.length;
    return (
      ', ' +
      paths.length +
      (paths.length === 1 ? ' review folder holds ' : ' review folders hold ') +
      (partial ? 'at least ' : '') +
      total +
      ' bytes'
    );
  } catch {
    return '';
  }
}
