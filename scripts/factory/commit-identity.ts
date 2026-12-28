import { join } from 'node:path';
import { allowedEmail } from '../ci/check-commit-identities.ts';

export interface CommitIdentity {
  name: string;
  email: string;
}

export function commitIdentity(value: unknown): CommitIdentity | undefined {
  if (value === undefined) return undefined;
  if (value && typeof value === 'object') {
    const { name, email } = value as Partial<CommitIdentity>;
    if (
      Object.keys(value).length === 2 &&
      typeof name === 'string' &&
      name.trim() === name &&
      name.length > 0 &&
      !/[<>\p{Cc}]/u.test(name) &&
      typeof email === 'string' &&
      allowedEmail(email)
    )
      return { name, email };
  }
  throw new Error(
    'Expected commitIdentity with a name and GitHub noreply email',
  );
}

export const hookDirectory = join(import.meta.dirname, '../ci/git-hooks');

export function commitEnvironment(
  identity?: CommitIdentity,
  hooks = hookDirectory,
) {
  if (!identity) return {};
  return {
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: hooks,
  };
}
