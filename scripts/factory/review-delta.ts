// The pull request's own change since the head a gate approved, for a delta
// review (review-scope.ts), computed with git from the commits themselves
// rather than through GitHub's compare API.
//
// The approved head is merged with the new head's merge base with the base
// branch, as `git merge` would merge it, and the delta is what the new head
// changes against that merge: the builder's own change since the approval
// and how the builder resolved any conflict. A merge of the base that changes
// nothing of the pull request's own reproduces the new head and gives an
// empty delta however many files the base brought in, and a rebase of the
// approved head onto a newer base does the same. This is the comparison
// `git range-diff` draws between two versions of a branch, made on trees so
// that a conflict resolution shows as the change it is.
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import {
  validRepository,
  withScratchRepository,
  type ScratchGit,
} from './scratch-git.ts';
import { defaultScratchRoot, ensureScratchRoot } from './scratch.ts';

const SHA = /^[0-9a-f]{40}$/;
/** How long fetching and comparing the three commits may take together. */
const DELTA_TIMEOUT = 60_000;
/** The largest diff kept for the reviewer's prompt, which shows less still. */
const DIFF_BUFFER = 16 * 1024 * 1024;

export interface DeltaHeads {
  /** The head the gate approved. */
  from: string;
  /** The head to review. */
  head: string;
  /** The pull request's base commit. */
  base: string;
}

export interface OwnChange {
  /** The new head's merge base with the base, which the approved head is merged with. */
  onto: string;
  /** Every path the new head changes against that merge, and every path it conflicted on, sorted. */
  paths: string[];
  /** The paths where the approved head did not merge cleanly with `onto`, sorted. */
  conflicts: string[];
  /** The change as a unified diff; missing when it was too large to read. */
  diff?: string;
}

export type OwnDelta = OwnChange | { problem: string };

/** The change since an approved head, by repository and heads. */
export type OwnDeltaReader = (repo: string, heads: DeltaHeads) => OwnDelta;

const short = (sha: string) => sha.slice(0, 8);
const problem = (text: string): OwnDelta => ({ problem: text });

/** NUL-separated names, or undefined when one is not valid UTF-8. */
function names(stdout: string): string[] | undefined {
  if (stdout.includes('\uFFFD')) return undefined;
  return stdout.split('\0').filter((name) => name !== '');
}

/**
 * The change since `from` in a repository that holds the three commits, or
 * why it could not be read. Every command reads objects only.
 */
export function ownDelta(git: ScratchGit, heads: DeltaHeads): OwnDelta {
  const { from, head, base } = heads;
  if (![from, head, base].every((sha) => SHA.test(sha)))
    return problem('a commit ID is not valid');
  const has = (sha: string) =>
    git('cat-file', '-e', `${sha}^{commit}`).code === 0;
  if (!has(head) || !has(base))
    return problem(`could not read the head ${short(head)} or the base`);
  if (!has(from))
    return problem(
      `the approved head ${short(from)} could not be fetched, so the branch may have been rewritten`,
    );
  const bases = git('merge-base', '--all', base, head);
  const found = bases.code === 0 ? bases.stdout.trim().split('\n') : [];
  if (found.length !== 1 || !SHA.test(found[0]!))
    return problem(
      found.length > 1
        ? `${short(head)} has more than one merge base with the base`
        : `${short(head)} has no merge base with the base`,
    );
  const onto = found[0]!;
  // Exit 1 is a merge with conflicts, whose tree holds the conflict markers.
  const merged = git(
    'merge-tree',
    '--write-tree',
    '--name-only',
    '--no-messages',
    '-z',
    from,
    onto,
  );
  const [tree, ...listed] =
    merged.code === 0 || merged.code === 1 ? merged.stdout.split('\0') : [];
  const conflicted = names(listed.join('\0'));
  if (
    !tree ||
    !SHA.test(tree) ||
    conflicted === undefined ||
    (merged.code === 1) !== conflicted.length > 0
  )
    return problem(
      `git could not merge the approved head ${short(from)} with the base at ${short(onto)}`,
    );
  const conflicts = [...new Set(conflicted)].sort();
  const changed = git(
    'diff',
    '--name-only',
    '-z',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    tree,
    head,
    '--',
  );
  const paths = changed.code === 0 ? names(changed.stdout) : undefined;
  if (paths === undefined)
    return problem(`could not list the paths changed since ${short(from)}`);
  const shown = git(
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--find-renames',
    tree,
    head,
    '--',
  );
  return {
    onto,
    paths: [...new Set([...paths, ...conflicts])].sort(),
    conflicts,
    ...(shown.code === 0 ? { diff: shown.stdout } : {}),
  };
}

function fetchOwnDelta(
  repo: string,
  heads: DeltaHeads,
  options: { scratch?: string; url?: (repo: string) => string },
): OwnDelta {
  const { from, head, base } = heads;
  if (
    !validRepository(repo) ||
    ![from, head, base].every((sha) => SHA.test(sha))
  )
    return problem('the repository or a commit ID is not valid');
  const root = ensureScratchRoot(options.scratch ?? defaultScratchRoot(), {
    uid: process.getuid!(),
    home: homedir(),
    repo: resolve(import.meta.dirname, '../..'),
  });
  if ('refused' in root) return problem('the scratch root could not be opened');
  try {
    return withScratchRepository(
      repo,
      {
        scratch: root.root,
        prefix: 'review-delta-',
        timeoutMs: DELTA_TIMEOUT,
        maxBuffer: DIFF_BUFFER,
        ...(options.url ? { url: options.url(repo) } : {}),
      },
      (git, fetch) => {
        // One fetch in the usual case; a second tells a gone approved head
        // from a fetch that fails for every commit.
        if (!fetch(from, head, base) && !fetch(head, base))
          return problem(
            `could not fetch the head ${short(head)} and the base`,
          );
        return ownDelta(git, heads);
      },
    );
  } catch {
    return problem(
      `could not compute the change since ${short(from)} in a scratch repository`,
    );
  }
}

/**
 * A reader that fetches the commits into a disposable repository in the
 * scratch root and reads each repository and heads once, so that the scope
 * of two gates and the reviewer's prompt share one computation.
 */
export function fetchedDeltaReader(
  options: { scratch?: string; url?: (repo: string) => string } = {},
): OwnDeltaReader {
  const read = new Map<string, OwnDelta>();
  return (repo, heads) => {
    const key = JSON.stringify([repo, heads.from, heads.head, heads.base]);
    let delta = read.get(key);
    if (!delta) {
      delta = fetchOwnDelta(repo, heads, options);
      read.set(key, delta);
    }
    return delta;
  };
}
