import type { RepositoryIdentity } from './fold.ts';

/**
 * A configured change becomes usable only after collection verifies it.
 * A pull key with no date cannot distinguish two repositories that used the
 * same name. A dated row can, using the cuts through each old repository.
 */
export function productNames(
  configured: string,
  history: readonly RepositoryIdentity[],
  fileId?: number,
) {
  const current = history.at(-1);
  const name = configured.toLowerCase();
  const verified = !current || current.slug.toLowerCase() === name;
  const own = new Set<string>();
  const other = new Set<string>();
  const moved = history.some((row) => row.cut);
  for (const row of history)
    (row.id === current?.id ? own : other).add(row.slug.toLowerCase());
  return (saved: string, at?: string) => {
    const key = saved.toLowerCase();
    if (!current) return key === name;
    if (!verified || !own.has(key)) return false;
    if (!other.has(key) && !moved) return true;
    if (!at) return !other.has(key) || fileId === current.id;
    const time = Date.parse(at);
    if (!Number.isFinite(time)) return false;
    // Collector cuts include the entire stated second, as in the event fold.
    const second = Math.floor(time / 1000);
    let id: number | undefined;
    for (const row of history) {
      if (row.cut && second <= Math.floor(Date.parse(row.cut) / 1000)) break;
      id = row.id;
    }
    return id === current.id;
  };
}
