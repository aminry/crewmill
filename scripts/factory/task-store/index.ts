import { PRODUCT_REPO } from '../project.ts';
import type { PublicTextGuard } from '../public-text.ts';
import type { Runner } from '../runner.ts';
import { createGitHubTaskStore } from './github.ts';
import { guardedTaskStore } from './guard.ts';
import type { TaskStore } from './store.ts';

export * from './store.ts';
export * from './guard.ts';
export { createGitHubTaskStore } from './github.ts';

export interface TaskStoreOptions {
  /** Target repository (`owner/repo`). Defaults to `PRODUCT_REPO`. */
  repo?: string;
  /** Override the public text guard (for tests). Defaults to `installedGuard()`. */
  guard?: PublicTextGuard;
}

/** Create the guarded TaskStore for a repository (GitHub Issues today). */
export function taskStore(
  run: Runner,
  options: TaskStoreOptions = {},
): TaskStore {
  return guardedTaskStore(
    createGitHubTaskStore(run, options.repo ?? PRODUCT_REPO),
    options.guard,
  );
}
