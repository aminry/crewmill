import {
  validRepository,
  validScratch,
  withScratchRepository,
} from './scratch-git.ts';

const SHA = /^[0-9a-f]{40}$/;

function unproven(reason: string): string {
  return `no clean-merge proof (${reason})`;
}

export interface CleanMergeHeads {
  approved: string;
  head: string;
  main: string;
  carryPaths?: readonly string[];
}

// Git returns stdout only for commands that exited successfully.
export type Git = (...args: string[]) => string | undefined;

/** The file names and before/after modes of a Git diff, without object IDs. */
function changedModes(git: Git, base: string, head: string) {
  const raw = git(
    'diff',
    '--raw',
    '-z',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    base,
    head,
    '--',
  );
  if (!raw?.endsWith('\0') || raw.includes('\uFFFD')) return undefined;
  const entries = raw.slice(0, -1).split('\0');
  const files: { name: string; modes: string }[] = [];
  for (let i = 0; i < entries.length; i += 2) {
    const mode = /^:(\d{6} \d{6}) [0-9a-f]+ [0-9a-f]+ [ADMT]$/.exec(
      entries[i]!,
    );
    const name = entries[i + 1];
    if (!mode || !name) return undefined;
    files.push({ name, modes: mode[1]! });
  }
  return files;
}

function fileModes(git: Git, base: string, head: string) {
  return changedModes(git, base, head)
    ?.map(({ name, modes }) => JSON.stringify([name, modes]))
    .sort()
    .join('\n');
}

/** Reproduce each merge on the approved head's first-parent path and compare file modes. */
export function cleanMergeProblem(
  git: Git,
  { approved, head, main, carryPaths }: CleanMergeHeads,
): string | undefined {
  if (![approved, head, main].every((sha) => SHA.test(sha)))
    return unproven('invalid commit ID');
  if (approved === head) return undefined;
  // Compare the two pinned trees directly, without rename detection. Require
  // the same base so a base update cannot hide a change to another file.
  if (carryPaths?.length) {
    const before = git('merge-base', '--all', main, approved)?.trim();
    const after = git('merge-base', '--all', main, head)?.trim();
    if (!before || !SHA.test(before) || before !== after)
      return unproven('the merge base changed or is unreadable');
    const files = changedModes(git, approved, head);
    if (!files?.length) return unproven('the change is unreadable');
    for (const { name, modes } of files) {
      if (!carryPaths.includes(name))
        return unproven('the change is outside carryPaths');
      if (!['000000 100644', '100644 100644', '100644 000000'].includes(modes))
        return unproven('listed files must be regular non-executable files');
    }
    return undefined;
  }
  const commits = git(
    'log',
    '--first-parent',
    '--format=%H %P %T',
    `${approved}..${head}`,
    '--',
  );
  if (!commits?.trim())
    return unproven('approved head is outside the merge history');
  const mainLine = git('rev-list', '--first-parent', main, '--');
  if (!mainLine?.trim()) return unproven('main history could not be verified');
  const mainCommits = new Set(mainLine.trim().split('\n'));
  let next = head;
  for (const line of commits.trim().split('\n')) {
    const [commit, first, second, tree, extra] = line.split(' ');
    if (
      commit !== next ||
      extra !== undefined ||
      !first ||
      !second ||
      !tree ||
      ![first, second, tree].every((sha) => SHA.test(sha))
    )
      return unproven('history contains a commit other than a merge of main');
    if (!mainCommits.has(second))
      return unproven('merge parent is outside main');
    const merged = git('merge-tree', '--write-tree', first, second)?.trim();
    if (merged !== tree)
      return unproven('Git could not reproduce a conflict-free merge tree');
    next = first;
  }
  if (next !== approved)
    return unproven('approved head is outside the merge history');

  const oldBase = git('merge-base', '--all', main, approved)?.trim();
  const newBase = git('merge-base', '--all', main, head)?.trim();
  if (!oldBase || !newBase || !SHA.test(oldBase) || !SHA.test(newBase))
    return unproven('merge base could not be verified');
  const before = fileModes(git, oldBase, approved);
  const after = fileModes(git, newBase, head);
  if (before === undefined || after === undefined)
    return unproven('file modes could not be read');
  if (before !== after) return unproven('file modes differ');
  return undefined;
}

/** Fetch immutable objects in a disposable bare repository. No PR files are checked out. */
export function verifyCleanMerge(
  repository: string,
  heads: CleanMergeHeads,
  { scratch }: { scratch: string },
): string | undefined {
  if (
    !validRepository(repository) ||
    ![heads.approved, heads.head, heads.main].every((sha) => SHA.test(sha))
  )
    return unproven('invalid repository or commit ID');
  if (!validScratch(scratch)) return unproven('invalid scratch root');
  try {
    return withScratchRepository(
      repository,
      { scratch, prefix: 'review-clean-merge-', timeoutMs: 90_000 },
      (run, fetch) => {
        if (!fetch(heads.approved, heads.head, heads.main))
          return unproven('could not fetch the reviewed commits');
        const git: Git = (...args) => {
          const result = run(...args);
          return result.code === 0 ? result.stdout : undefined;
        };
        return cleanMergeProblem(git, heads);
      },
    );
  } catch {
    return unproven('could not verify the reviewed commits');
  }
}
