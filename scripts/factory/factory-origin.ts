// Where a new installation's app is cloned from (install.sh): the origin of
// the factory checkout setup runs from, or, from the npm package's staged copy
// (bin/crewmill.js), which has no Git folder, the repository its package.json
// names. Either way the app is a clone of the factory's repository, so
// update.sh moves it the same way.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitEnvironment } from './project-bootstrap.ts';

/** A URL git clones: over HTTPS or SSH, or a local mirror's `file://` one. */
const CLONE_URL = /^(?:https:\/\/|ssh:\/\/|git@|file:\/\/)\S+$/;

/** The clone URL of a package.json `repository` field, or why there is none. */
export function packageRepositoryUrl(manifest: unknown): string {
  const field = (manifest as { repository?: unknown } | null)?.repository;
  const url =
    typeof field === 'string'
      ? field
      : typeof (field as { url?: unknown } | undefined)?.url === 'string'
        ? (field as { url: string }).url
        : undefined;
  if (url === undefined)
    throw new Error("the factory's package.json names no repository");
  const clone = url.replace(/^git\+/, '');
  if (!CLONE_URL.test(clone))
    throw new Error(
      `the factory's package.json names a repository that is not a clone URL: ${url.slice(0, 120)}`,
    );
  return clone;
}

export function factoryOrigin(root: string): string {
  if (existsSync(join(root, '.git')))
    return execFileSync('git', ['-C', root, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      env: gitEnvironment(),
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  return packageRepositoryUrl(
    JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')),
  );
}
