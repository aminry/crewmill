import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { PRODUCT_DIR, productPath } from './product.ts';
import { PRODUCT } from './project.ts';
import { labelsNeedG6 } from './review-facts.ts';

type Input = 'plans' | 'guarded-paths' | 'guarded-config' | 'staging-budget';

/**
 * What each input reads for a project that declares no input command: no
 * plans, every path guarded (so a change owes G6 wherever the command would
 * have been asked), and no staging.
 */
const WITHOUT_COMMAND: Readonly<Record<Input, unknown>> = {
  plans: [],
  'guarded-paths': true,
  'guarded-config': true,
  'staging-budget': null,
};

/** Read JSON from the project's declared command in its trusted checkout. */
function readInput<T>(input: Input, args: string[] = []): T {
  if (PRODUCT.inputScript === undefined)
    return structuredClone(WITHOUT_COMMAND[input]) as T;
  const script = productPath(PRODUCT.inputScript);
  const result = spawnSync(
    process.execPath,
    ['--experimental-strip-types', script, input, ...args],
    {
      cwd: PRODUCT_DIR,
      encoding: 'utf8',
      timeout: 90_000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  if (result.status !== 0)
    throw new Error(`Project command ${PRODUCT.inputScript} ${input} failed`);
  return JSON.parse(result.stdout) as T;
}

interface Plan {
  milestones: {
    code: string;
    title: string;
    epics: {
      key: string;
      title: string;
      tasks: { id: string; title: string; acceptance: { id: string }[] }[];
    }[];
  }[];
}

export function readPlans(directory: string): Plan[] {
  return readInput('plans', [resolve(directory)]);
}

export const needsG6 = (labels: readonly string[]): boolean =>
  labelsNeedG6(labels);

export const PROJECT_CONFIG_PATH = '.factory/project.yml';

/**
 * Whether a single-file `.factory/project.yml` edit at `head` still needs G6
 * according to the product's optional `guarded-config` exact-blob comparison.
 * Absent, unreadable, or failing commands fail closed (`true`).
 */
export function guardedConfig(head?: string): boolean {
  if (!head || !/^[a-f0-9]{40}$/.test(head)) return true;
  // The optional project command checks its own exact-head comparison.
  // Older projects still require the path's original review.
  try {
    const yaml = createRequire(import.meta.url).resolve('yaml');
    return (
      readInput<unknown>('guarded-config', [
        PRODUCT.repo,
        PRODUCT.base,
        head,
        yaml,
      ]) !== false
    );
  } catch {
    return true;
  }
}

export function guardedPaths(files: string[], head?: string): boolean {
  if (!files.length) return false;
  const guarded = readInput<unknown>('guarded-paths', files);
  if (typeof guarded !== 'boolean')
    throw new Error('Invalid project review-path verdict');
  if (guarded && files.length === 1 && files[0] === PROJECT_CONFIG_PATH)
    return guardedConfig(head);
  return guarded;
}

export interface BudgetVerdict {
  run: boolean;
  reasons: string[];
}

export function stagingBudget(): BudgetVerdict | null {
  const verdict = readInput<BudgetVerdict | null>('staging-budget');
  if (verdict === null) return null;
  if (
    typeof verdict.run !== 'boolean' ||
    !Array.isArray(verdict.reasons) ||
    verdict.reasons.some((reason) => typeof reason !== 'string')
  )
    throw new Error('Invalid project staging-budget verdict');
  return verdict;
}
