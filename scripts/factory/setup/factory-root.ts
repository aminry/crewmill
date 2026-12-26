// The factory a setup run runs from: a Git checkout (scripts/setup.sh), or the
// npm package's staged copy (bin/crewmill.js), which has no Git folder.
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const FACTORY_ROOT = resolve(import.meta.dirname, '../../..');

/** Whether the factory at `root` is a Git checkout, not the npm package. */
export const isFactoryCheckout = (root = FACTORY_ROOT) =>
  existsSync(join(root, '.git'));

/** How setup is run before the installation's `crewmill` exists: the way this run was started. */
export const firstSetupCommand = (root = FACTORY_ROOT) =>
  isFactoryCheckout(root) ? 'scripts/setup.sh' : 'npx crewmill setup';
