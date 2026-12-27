import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { productNames } from './repository-identity.ts';
import type { FactoryState } from './fold.ts';
import { factoryPaths, type Paths } from './log.ts';
import { current } from './state.ts';
import { PRODUCT_REPO, FACTORY } from './project.ts';
import { repositoryAfterRename } from './legacy-installation.ts';

export function repositoryName(
  state: Pick<FactoryState, 'boundary' | 'repositoryHistory'>,
  fileId?: number,
) {
  const history =
    state.repositoryHistory ?? (state.boundary ? [state.boundary] : []);
  const configured = PRODUCT_REPO.toLowerCase();
  const known = new Set(history.map((row) => row.slug.toLowerCase()));
  const matches = productNames(PRODUCT_REPO, history, fileId);
  return (saved: string, at?: string) => {
    if (matches(saved, at)) return PRODUCT_REPO;
    if (state.boundary && saved.toLowerCase() === configured) return undefined;
    if (
      state.boundary &&
      (FACTORY.repo === PRODUCT_REPO || known.has(saved.toLowerCase()))
    )
      return undefined;
    if (
      repositoryAfterRename(FACTORY.repo, saved).toLowerCase() ===
      FACTORY.repo.toLowerCase()
    )
      return FACTORY.repo;
    return undefined;
  };
}

export function repositoryState({
  root,
}: Pick<Paths, 'root'>): Pick<FactoryState, 'boundary' | 'repositoryHistory'> {
  const paths = factoryPaths({ FACTORY_HOME: root });
  return existsSync(paths.log) ? current(paths) : {};
}

export function savedRepository(paths: Pick<Paths, 'root'>) {
  return repositoryName(repositoryState(paths));
}

/**
 * A name shared by two IDs cannot identify an undated receipt. From the
 * first reuse onwards keep that ID's receipt book in its own file, even
 * through another rename. Seed it only from proven aliases in the old book.
 * No write to the log or the old file is needed, and a failed first pass
 * leaves the same input for the next one.
 */
export function receiptBook(
  root: string,
  state: Pick<FactoryState, 'boundary' | 'repositoryHistory'>,
  name: 'factory-merge' | 'unowned-pr-alerts',
  target = PRODUCT_REPO,
) {
  const original = join(root, name + '.json');
  // Product moves do not change the installation's separate merge target.
  const id = target === PRODUCT_REPO ? state.boundary?.id : undefined;
  if (id !== undefined && (!Number.isSafeInteger(id) || id < 1))
    throw new Error('Unreadable repository identity');
  const history = state.repositoryHistory ?? [];
  const names = new Set(
    history.filter((row) => row.id === id).map((row) => row.slug.toLowerCase()),
  );
  const reused =
    id &&
    history.some((row) => row.id !== id && names.has(row.slug.toLowerCase()));
  const file = reused ? join(root, `${name}.${id}.json`) : original;
  const seed = file !== original && !existsSync(file);
  return {
    file,
    source: seed ? original : file,
    seed,
    resolve: repositoryName(state, seed ? undefined : id),
  };
}

/** Expose current rows while retaining the original names and other repositories on save. */
export function repositoryRows<T extends { repo: string; id: string }>(
  paths: Pick<Paths, 'root'>,
  saved: T[],
  at: (row: T) => string,
) {
  const resolve = savedRepository(paths);
  const rows: T[] = [];
  const inactive: T[] = [];
  const names = new Map<string, string>();
  for (const row of saved) {
    const repo = resolve(row.repo, at(row));
    if (!repo) inactive.push(row);
    else {
      names.set(row.id, row.repo);
      rows.push({ ...row, repo });
    }
  }
  const original = (row: T) => ({
    ...row,
    repo: names.get(row.id) ?? row.repo,
  });
  return {
    rows,
    original,
    stored: (live: readonly T[]) => [...inactive, ...live.map(original)],
  };
}

/** Read a repository-qualified pull key, keeping a value already under the configured name first. */
export function pullRecords<T>(
  state: FactoryState,
  entries: Record<string, T>,
  at?: string,
) {
  const resolve = repositoryName(state);
  const result: Record<string, T> = {};
  for (const [key, value] of Object.entries(entries)) {
    const [repo, number] = key.split('#');
    const name = repo && resolve(repo, at);
    if (name && number) {
      const target = `${name}#${number}`;
      if (key === target || !Object.hasOwn(result, target))
        result[target] = value;
    }
  }
  return result;
}
