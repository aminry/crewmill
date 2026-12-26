import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { testTempDir } from '../../testing/temp-dir.ts';
import type { CheckRequestSettings } from '../project-types.ts';
import { PRODUCT } from '../project.ts';

/** Requested checks whose source files are everything under `src/`. */
export const recheckSettings: CheckRequestSettings = {
  kind: 'label',
  label: 'run-heavy',
  checks: ['Pre-queue checks'],
  sourcePaths: [{ source: '^src/', flags: '' }],
};

/**
 * A product checkout with two source files and a document, first committed
 * at `firstAt`; each later commit lands at the time it is given.
 */
export function productCheckout(firstAt: string) {
  const checkout = testTempDir('base-recheck-');
  const git = (args: string[], date = firstAt) =>
    execFileSync('git', ['-C', checkout, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
      },
    }).trim();
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    writeFileSync(join(checkout, path), text);
  };
  const commit = (message: string, date: string) => {
    git(['add', '-A'], date);
    git(['commit', '-qm', message], date);
    return git(['rev-parse', 'HEAD']);
  };
  git(['init', '-q', '-b', PRODUCT.base]);
  git(['config', 'user.name', 'Factory test']);
  git(['config', 'user.email', 'factory@example.test']);
  git(['config', 'commit.gpgsign', 'false']);
  put('src/cart.ts', 'export const cart = 1;\n');
  put('src/price.ts', 'export const price = 1;\n');
  put('docs/cart.md', '# Cart\n');
  const base = commit('first', firstAt);
  return { checkout, git, put, commit, base };
}
