import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

export function largestKept(
  root: string,
  kept: Map<string, string>,
  paths: string[],
  left: number,
  out: (line: string) => void,
) {
  const sizes = spawnSync(
    'python3',
    ['-I', join(import.meta.dirname, 'sweep-size.py'), root, String(left)],
    {
      timeout: Math.ceil(left) + 1000,
      input: JSON.stringify(paths),
      encoding: 'utf8',
    },
  );
  const rows =
    sizes.status === 0 && !sizes.signal
      ? sizes.stdout.trimEnd().split('\n')
      : [];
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
