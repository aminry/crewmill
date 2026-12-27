// The installation owns this cache. A slug is a lookup address only. It
// never decides the identity of a ledger event or a local project marker.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Paths, ensureRoot } from './log.ts';
import { writePrivate } from './seat-state.ts';
import { PRODUCT_REPO } from './project.ts';
import type { Runner } from './runner.ts';

const identityFile = (paths: Pick<Paths, 'root'>) =>
  join(paths.root, 'repository-id.json');

export function repositoryId(
  paths: Pick<Paths, 'root'>,
  slug = PRODUCT_REPO,
): number | undefined {
  try {
    const row = JSON.parse(readFileSync(identityFile(paths), 'utf8'));
    if (
      row.slug === slug.toLowerCase() &&
      Number.isSafeInteger(row.id) &&
      row.id > 0
    )
      return row.id;
  } catch {
    // An event can be recorded before the first successful listing.
  }
  return undefined;
}

/** Called only by the CLI under collect.lock. A failed lookup leaves no guess. */
export function identifyRepository(
  paths: Paths,
  run: Runner,
  slug = PRODUCT_REPO,
) {
  const saved = repositoryId(paths, slug);
  if (saved) return saved;
  const address = slug.toLowerCase();
  try {
    const prior = JSON.parse(readFileSync(identityFile(paths), 'utf8'));
    if (prior.slug === address && prior.retryAfter > Date.now())
      return undefined;
  } catch {
    // First collection, or a damaged cache.
  }
  let id: number | undefined;
  try {
    const response = run('gh', ['api', 'repos/' + slug, '--jq', '.id']);
    const parsed = Number(response.stdout.trim());
    if (response.code === 0 && Number.isSafeInteger(parsed) && parsed > 0)
      id = parsed;
  } catch {
    // The untagged path also works on an offline installation.
  }
  ensureRoot(paths);
  const row = id
    ? { slug: address, id }
    : { slug: address, retryAfter: Date.now() + 30 * 60_000 };
  writePrivate(identityFile(paths), JSON.stringify(row) + '\n');
  return id;
}
