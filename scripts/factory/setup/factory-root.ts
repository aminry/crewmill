// The factory a setup run runs from: a Git checkout (scripts/setup.sh), or the
// npm package's staged copy (bin/crewmill.js), which has no Git folder.
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const FACTORY_ROOT = resolve(import.meta.dirname, '../../..');

/** Whether the factory at `root` is a Git checkout, not the npm package. */
export const isFactoryCheckout = (root = FACTORY_ROOT) =>
  existsSync(join(root, '.git'));

// From the package, the texts name no registry name: until the package is
// published nobody owns one, and whatever it serves would run with the user's
// login. They name the package's command, the way this run was started.

/** How setup runs again before the installation's `crewmill` exists, as a phrase in a sentence. */
export const firstSetupPhrase = (fromPackage = !isFactoryCheckout()) =>
  fromPackage
    ? "the package's `crewmill setup`, the way this run was started,"
    : '`scripts/setup.sh`';

/** How to give a repository an installation of its own before its `crewmill` exists. */
export const ownInstallationText = (
  repo: string,
  fromPackage = !isFactoryCheckout(),
) =>
  fromPackage
    ? `run the package's crewmill setup ${repo} again, the way this run was started, with FACTORY_INSTALLATION=<name>`
    : `FACTORY_INSTALLATION=<name> scripts/setup.sh ${repo}`;
