// `crewmill --version`: the version in the factory's package.json, and the
// commit when the factory runs from a Git checkout (a clone, or an
// installation's app). The npm package's staged copy has no Git folder of its
// own, so it names the version alone (bin/crewmill.js).
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkoutGit } from './project-bootstrap.ts';

const FACTORY_ROOT = resolve(import.meta.dirname, '../..');

export function factoryVersion(root = FACTORY_ROOT): string {
  const { version } = JSON.parse(
    readFileSync(join(root, 'package.json'), 'utf8'),
  ) as { version: string };
  if (!existsSync(join(root, '.git'))) return `crewmill ${version}`;
  try {
    const commit = checkoutGit(root, 'rev-parse', '--short=12', 'HEAD').trim();
    return `crewmill ${version} (${commit})`;
  } catch {
    return `crewmill ${version}`;
  }
}
