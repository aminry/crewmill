import type { Entry } from './patch-comparison.ts';

const SHA = /^[0-9a-f]{40}$/;

export class Unreadable extends Error {
  /** `cut` marks an answer GitHub will give again: a listing that cannot be used. */
  kind?: 'cut';
  constructor(message: string, kind?: 'cut') {
    super(message);
    if (kind) this.kind = kind;
  }
}

/**
 * The git mode and blob id of a path at a commit, read one tree at a time
 * from the root, or null where the path does not exist. Trees are kept by id.
 * Throws when GitHub cuts a tree short or cannot give one.
 */
export function entryAt(
  tree: (sha: string) => { tree?: unknown; truncated?: unknown },
  commit: string,
  path: string,
): Entry | null {
  const parts = path.split('/');
  let sha = commit;
  for (const [index, part] of parts.entries()) {
    const answer = tree(sha);
    if (!Array.isArray(answer.tree) || answer.truncated !== false)
      throw new Unreadable(`the tree ${sha.slice(0, 8)} is cut short`, 'cut');
    const entry = (
      answer.tree as {
        path?: unknown;
        mode?: unknown;
        sha?: unknown;
        type?: unknown;
      }[]
    ).find((one) => one?.path === part);
    if (entry === undefined) return null;
    if (index === parts.length - 1)
      return { mode: String(entry.mode), sha: String(entry.sha) };
    if (entry.type !== 'tree') return null;
    sha = String(entry.sha);
    if (!SHA.test(sha)) throw new Unreadable('a tree id is not a SHA', 'cut');
  }
  return null;
}
