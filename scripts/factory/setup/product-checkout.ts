// Where a setup step finds the product checkout on this Mac, and the
// repository a step works on: the `repo` answer first, then the checkout's
// project file.
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ownProjectRevision, productDirectory } from '../project-bootstrap.ts';
import { loadProjectFile } from '../project-file.ts';
import { validRepo } from './github-read.ts';
import type { SetupContext } from './step.ts';

const APP_ROOT = resolve(import.meta.dirname, '../../..');

/**
 * The product checkout: `override` (tests), FACTORY_PRODUCT_DIR, the
 * installation home's `product`, or the one beside this app; null when none
 * is there.
 */
export function resolveProductCheckout(
  context: Pick<SetupContext, 'home' | 'env'>,
  override?: string,
): string | null {
  if (override !== undefined) return existsSync(override) ? override : null;
  if (context.env.FACTORY_PRODUCT_DIR)
    return resolve(context.env.FACTORY_PRODUCT_DIR);
  const insideHome = context.home ? join(context.home, 'product') : '';
  if (insideHome && existsSync(insideHome)) return insideHome;
  const fallback = productDirectory(APP_ROOT, context.env);
  return existsSync(fallback) ? fallback : null;
}

export type TargetRepo =
  | { repo: string; source: 'answer' | 'checkout'; error: null }
  | { repo: null; source: null; error: string };

/**
 * The repository a step works on: the `repo` answer (the command line, the
 * answers file or the setup state), else the product checkout's project file.
 */
export function targetRepo(
  context: SetupContext,
  checkoutOverride?: string,
): TargetRepo {
  const answered = context.answers?.repo;
  if (answered !== undefined) {
    if (validRepo(answered))
      return { repo: answered, source: 'answer', error: null };
    return {
      repo: null,
      source: null,
      error: `invalid repository "${String(answered).slice(0, 60)}"`,
    };
  }
  const checkout = resolveProductCheckout(context, checkoutOverride);
  if (!checkout)
    return {
      repo: null,
      source: null,
      error: 'no repository given and no product checkout',
    };
  return checkoutRepo(checkout);
}

export function checkoutRepo(checkout: string): TargetRepo {
  try {
    const { repo } = loadProjectFile(
      checkout,
      ownProjectRevision(checkout),
    ).product;
    return { repo, source: 'checkout', error: null };
  } catch (error) {
    return {
      repo: null,
      source: null,
      error: `no repository given, and the product checkout's project file does not load: ${(error as Error).message.split('\n')[0]}`,
    };
  }
}
