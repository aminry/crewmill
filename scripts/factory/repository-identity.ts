import type { RepositoryIdentity } from './fold.ts';

/**
 * A configured change becomes usable only after collection verifies it.
 * A pull key with no date cannot distinguish two repositories that used the
 * same name. A dated row can, using the cuts through each old repository.
 */
export function productNames(
  configured: string,
  history: readonly RepositoryIdentity[],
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
    if (!at) return !other.has(key);
    const time = Date.parse(at);
    if (!Number.isFinite(time)) return false;
    let id: number | undefined;
    for (const row of history) {
      if (row.cut && time <= Date.parse(row.cut)) break;
      id = row.id;
    }
    return id === current.id;
  };
}
