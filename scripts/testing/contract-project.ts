// The Vitest globalSetup of the contract tests (scripts/factory/contract/):
// they run against a real project's checkout in ./product, the one the
// project's own hooks live in. Without it the suite stops with the reason.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export default function setup() {
  const checkout = resolve(import.meta.dirname, '../../product');
  if (!existsSync(resolve(checkout, '.factory/project.yml')))
    throw new Error(
      'The contract tests need a checkout of the project at ./product ' +
        '(a clone or a link) with .factory/project.yml: see scripts/factory/contract/README.md',
    );
  process.env.FACTORY_PRODUCT_DIR = checkout;
}
