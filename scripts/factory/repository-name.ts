import { existsSync } from 'node:fs';
import type { FactoryState } from './fold.ts';
import { factoryPaths, type Paths } from './log.ts';
import { current } from './state.ts';
import { PRODUCT_REPO, FACTORY } from './project.ts';
import { repositoryAfterRename } from './legacy-installation.ts';

/** A later boundary for a reused name supersedes the earlier association. */
export function repositoryName(
  state: Pick<FactoryState, 'boundary' | 'repositoryIds'>,
) {
  const configured = PRODUCT_REPO.toLowerCase();
  const boundary = state.boundary;
  return (saved: string) => {
    const key = saved.toLowerCase();
    if (boundary?.slug.toLowerCase() === key) return PRODUCT_REPO;
    if (boundary && state.repositoryIds?.[key] !== undefined)
      return state.repositoryIds[key] === boundary.id
        ? PRODUCT_REPO
        : undefined;
    if (key === configured) return PRODUCT_REPO;
    // A separate factory repository has its own installation-wide rename.
    if (key === FACTORY.repo.toLowerCase()) return FACTORY.repo;
    if (
      (!boundary || FACTORY.repo !== PRODUCT_REPO) &&
      repositoryAfterRename(FACTORY.repo, saved) === FACTORY.repo
    )
      return FACTORY.repo;
    return undefined;
  };
}

export function savedRepository({ root }: Pick<Paths, 'root'>) {
  const paths = factoryPaths({ FACTORY_HOME: root });
  return repositoryName(existsSync(paths.log) ? current(paths) : {});
}

/** Expose current rows while retaining the original names and other repositories on save. */
export function repositoryRows<T extends { repo: string; id: string }>(
  paths: Pick<Paths, 'root'>,
  saved: T[],
) {
  const resolve = savedRepository(paths);
  const rows: T[] = [];
  const inactive: T[] = [];
  const names = new Map<string, string>();
  for (const row of saved) {
    const repo = resolve(row.repo);
    if (!repo) inactive.push(row);
    else {
      names.set(row.id, row.repo);
      rows.push({ ...row, repo });
    }
  }
  return {
    rows,
    stored: (live: readonly T[]) => [
      ...inactive,
      ...live.map((row) => ({ ...row, repo: names.get(row.id) ?? row.repo })),
    ],
  };
}

/** Read a repository-qualified pull key, keeping a value already under the configured name first. */
export function pullRecords<T>(
  state: FactoryState,
  entries: Record<string, T>,
) {
  const resolve = repositoryName(state);
  const result: Record<string, T> = {};
  for (const [key, value] of Object.entries(entries)) {
    const [repo, number] = key.split('#');
    const name = repo && resolve(repo);
    if (name && number) {
      const target = `${name}#${number}`;
      result[target] = entries[target] ?? value;
    }
  }
  return result;
}
