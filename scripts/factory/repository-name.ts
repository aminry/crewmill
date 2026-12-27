import { existsSync } from 'node:fs';
import { productNames } from './repository-identity.ts';
import type { FactoryState } from './fold.ts';
import { factoryPaths, type Paths } from './log.ts';
import { current } from './state.ts';
import { PRODUCT_REPO, FACTORY } from './project.ts';
import { repositoryAfterRename } from './legacy-installation.ts';

export function repositoryName(
  state: Pick<FactoryState, 'boundary' | 'repositoryHistory'>,
) {
  const history =
    state.repositoryHistory ?? (state.boundary ? [state.boundary] : []);
  const configured = PRODUCT_REPO.toLowerCase();
  const known = new Set(history.map((row) => row.slug.toLowerCase()));
  const matches = productNames(PRODUCT_REPO, history);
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

export function savedRepository({ root }: Pick<Paths, 'root'>) {
  const paths = factoryPaths({ FACTORY_HOME: root });
  return repositoryName(existsSync(paths.log) ? current(paths) : {});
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
) {
  const resolve = repositoryName(state);
  const result: Record<string, T> = {};
  for (const [key, value] of Object.entries(entries)) {
    const [repo, number] = key.split('#');
    const name = repo && resolve(repo);
    if (name && number) {
      const target = `${name}#${number}`;
      if (key === target || !Object.hasOwn(result, target))
        result[target] = value;
    }
  }
  return result;
}
