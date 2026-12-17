import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { changeDifference, type ChangedFile } from './patch-comparison.ts';
import type { Project } from './project.ts';
import type { RunResult, Runner } from './runner.ts';
import { defaultScratchRoot, ensureScratchRoot } from './scratch.ts';

const SHA = /^[0-9a-f]{40}$/;
const statuses = { A: 'added', D: 'removed', M: 'modified', R: 'renamed' };

interface ReviewChange {
  head: string;
  change: ChangedFile[];
}

/** Read the file names and modes from the NUL-delimited raw header, and the review hunks from the patch. */
function readPatch(
  diff: string,
): { change: ChangedFile[]; modes: string[] } | null {
  const headerEnd = diff.indexOf('\0\0');
  if (headerEnd < 0) return null;
  const headers = diff.slice(0, headerEnd).split('\0');
  const sections = diff.slice(headerEnd + 2).split(/(?=^diff --git )/m);
  const change: ChangedFile[] = [];
  const modes: string[] = [];
  for (let i = 0; i < headers.length;) {
    const header =
      /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([ADMR])\d*$/.exec(
        headers[i++]!,
      );
    if (!header) return null;
    const [, oldMode, newMode, oldSha, newSha, kind] = header as unknown as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    const mode = `${oldMode} ${newMode}`;
    // Git writes an absent side as mode 000000 and a blob id of zeros.
    const entry = (at: string, sha: string) =>
      at === '000000' ? null : { mode: at, sha };
    const first = headers[i++];
    const filename = kind === 'R' ? headers[i++] : first;
    const section = sections[change.length];
    if (
      !first ||
      !filename ||
      first.includes('\uFFFD') ||
      filename.includes('\uFFFD') ||
      !section?.startsWith('diff --git ')
    )
      return null;
    const hunkStart = section.indexOf('\n@@ ');
    const patch =
      hunkStart < 0
        ? undefined
        : section.slice(hunkStart + 1).replace(/\n$/, '');
    const lines = patch?.split('\n') ?? [];
    change.push({
      filename,
      ...(kind === 'R' ? { previous_filename: first } : {}),
      status: statuses[kind as keyof typeof statuses],
      additions: lines.filter((line) => line.startsWith('+')).length,
      deletions: lines.filter((line) => line.startsWith('-')).length,
      patch,
      // The objects of a file without a patch stand in for it (issue 4868).
      ...(patch === undefined
        ? {
            blobs: {
              base: entry(oldMode, oldSha),
              head: entry(newMode, newSha),
            },
          }
        : {}),
    });
    modes.push(JSON.stringify([first, filename, mode]));
  }
  return change.length === sections.length
    ? { change, modes: modes.sort() }
    : null;
}

export type BranchUpdate =
  | { kind: 'updated'; head: string; needsReview: boolean }
  | {
      kind: 'conflict' | 'approval' | 'stale' | 'push' | 'unreadable';
      detail: string;
      attemptedPush?: boolean;
      overlappingFiles?: string[];
    };

interface UpdateOptions {
  run: Runner;
  project: Project;
  scratch?: string;
  base: string;
  branch: string;
  head: string;
  reviewed: ReviewChange[];
  /** Recheck PR eligibility just before attempting to write its ref. */
  current: () => boolean;
  retryable: (result: RunResult) => boolean;
  /** Persist the fresh review requirement before an approval-changing push. */
  beforeReviewPush?: (head: string) => void;
}

export function updateFactoryBranch({
  run,
  project,
  scratch,
  base,
  branch,
  head,
  reviewed,
  current,
  retryable,
  beforeReviewPush,
}: UpdateOptions): BranchUpdate {
  if (
    !SHA.test(base) ||
    !SHA.test(head) ||
    branch === project.base ||
    !/^[\w.-]+\/[\w.-]+$/.test(project.repo)
  )
    return {
      kind: 'stale',
      detail: 'the base or branch could not be verified',
    };

  let checkout: string | undefined;
  const failed = (detail: string): BranchUpdate => ({
    kind: 'unreadable',
    detail,
  });
  try {
    const root = ensureScratchRoot(scratch ?? defaultScratchRoot(), {
      uid: process.getuid!(),
      home: homedir(),
      repo: resolve(import.meta.dirname, '../..'),
    });
    if ('refused' in root) return failed('factory scratch root was refused');
    checkout = mkdtempSync(join(root.root, 'factory-branch-update-'));
    // A bare repo with a clean Git configuration never checks out PR files
    // or runs merge drivers, diff drivers or hooks supplied by a branch.
    const env = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
      ),
      GIT_ATTR_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    };
    const git = (...args: string[]) =>
      run(
        'git',
        [
          '-C',
          checkout!,
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'credential.helper=!gh auth git-credential',
          ...args,
        ],
        { env },
      );
    const baseRef = 'refs/heads/' + project.base;
    const branchRef = 'refs/heads/' + branch;
    if (
      git('check-ref-format', branchRef).code !== 0 ||
      git('check-ref-format', baseRef).code !== 0
    )
      return { kind: 'stale', detail: 'the branch ref was invalid' };

    const remote = 'https://github.com/' + project.repo + '.git';
    if (
      git('init', '--bare', '--quiet', '--template=').code !== 0 ||
      git(
        'fetch',
        '--quiet',
        '--no-tags',
        '--no-recurse-submodules',
        remote,
        baseRef + ':refs/factory/base',
        branchRef + ':refs/factory/head',
      ).code !== 0
    )
      return failed('could not fetch the branch and base');
    const roots = git('rev-parse', 'refs/factory/base', 'refs/factory/head');
    if (roots.code !== 0 || roots.stdout.trim() !== base + '\n' + head)
      return { kind: 'stale', detail: 'the branch or base moved' };

    const mergeBase = git('merge-base', base, head);
    const previousBase = mergeBase.stdout.trim();
    if (mergeBase.code !== 0 || !SHA.test(previousBase))
      return failed('could not read the merge base');

    // Use the fetched commits, since GitHub's PR comparison only lists
    // changes on the PR side. NUL separation preserves paths with newlines.
    const overlappingFiles = () => {
      const changed = (tip: string) =>
        git(
          'diff',
          '--name-only',
          '--no-renames',
          '-z',
          previousBase,
          tip,
          '--',
        );
      const mainFiles = changed(base);
      const branchFiles = changed(head);
      if (mainFiles.code !== 0 || branchFiles.code !== 0) return [];
      const onMain = new Set(mainFiles.stdout.split('\0'));
      return branchFiles.stdout
        .split('\0')
        .filter(
          (path) =>
            onMain.has(path) &&
            path.length <= 180 &&
            !/[^a-zA-Z0-9_./-]/.test(path) &&
            !path
              .split('/')
              .some((part) => !part || part === '.' || part === '..'),
        )
        .slice(0, 10);
    };
    const merge = git('merge-tree', '--write-tree', head, base);
    if (merge.code === 1 && !merge.signal)
      return {
        kind: 'conflict',
        detail: 'merging the base would conflict',
        overlappingFiles: overlappingFiles(),
      };
    const tree = merge.stdout.trim();
    if (merge.code !== 0 || !SHA.test(tree))
      return failed('could not build the merged tree');

    const commit = git(
      '-c',
      'user.name=Factory Branch Updater',
      '-c',
      'user.email=factory@users.noreply.github.com',
      'commit-tree',
      tree,
      '-p',
      head,
      '-p',
      base,
      '-m',
      'Merge ' + project.base,
    );
    const next = commit.stdout.trim();
    if (commit.code !== 0 || !SHA.test(next))
      return failed('could not create the merge commit');

    const diff = (from: string, to: string) => {
      const result = git(
        'diff',
        '--raw',
        '--patch',
        // Full blob ids in the raw header, so that a file without a patch compares by its objects.
        '--no-abbrev',
        '-z',
        '--find-renames=50%',
        '--unified=3',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        from,
        to,
        '--',
      );
      return result.code === 0 ? readPatch(result.stdout) : null;
    };
    const was = diff(previousBase, head);
    const proposed = diff(base, next);
    if (!was || !proposed)
      return {
        kind: 'approval',
        detail: 'could not prove the same files and modes',
        overlappingFiles: overlappingFiles(),
      };
    const sameModes =
      JSON.stringify(was.modes) === JSON.stringify(proposed.modes);
    const needsReview =
      !sameModes ||
      reviewed.some((approval) =>
        changeDifference(approval, { head: next, change: proposed.change }),
      );
    if (needsReview && !beforeReviewPush)
      return {
        kind: 'approval',
        detail: sameModes
          ? 'the candidate changes or cannot reproduce the reviewed patch'
          : 'could not prove the same files and modes',
        overlappingFiles: overlappingFiles(),
      };

    if (!current())
      return { kind: 'stale', detail: 'the pull request changed' };
    const tracking = git('ls-remote', '--refs', remote, baseRef);
    if (tracking.code !== 0) return failed('could not reread the base ref');
    if (tracking.stdout.trim() !== base + '\t' + baseRef)
      return { kind: 'stale', detail: 'the base moved' };

    // A normal push rejects non-fast-forwards, but can accept a concurrent
    // rewind or deletion. Check the advertised old SHA in a trusted hook;
    // send-pack uses that same SHA as the server-side update precondition.
    const hooks = join(checkout, 'factory-hooks');
    mkdirSync(hooks);
    writeFileSync(
      join(hooks, 'pre-push'),
      [
        '#!/bin/sh',
        'read -r local_ref local_sha remote_ref remote_sha || exit 1',
        'test "$local_sha" = ' + next + ' && test "$remote_sha" = ' + head,
        '',
      ].join('\n'),
      { mode: 0o700 },
    );
    if (needsReview) beforeReviewPush?.(next);
    const pushed = git(
      '-c',
      'core.hooksPath=' + hooks,
      'push',
      '--quiet',
      '--no-follow-tags',
      '--no-recurse-submodules',
      remote,
      next + ':' + branchRef,
    );

    if (pushed.code === 0) return { kind: 'updated', head: next, needsReview };

    // A transport error can follow a successful push. Read the destination
    // before deciding whether to notify the owner or try again next pass.
    const remoteHead = git('ls-remote', '--refs', remote, branchRef);
    if (
      remoteHead.code === 0 &&
      remoteHead.stdout.trim() === next + '\t' + branchRef
    )
      return { kind: 'updated', head: next, needsReview };
    if (
      remoteHead.code === 0 &&
      remoteHead.stdout.trim() !== head + '\t' + branchRef
    )
      return {
        kind: 'stale',
        detail: 'the branch moved during the push',
        attemptedPush: true,
      };
    if (remoteHead.code !== 0 || retryable(pushed))
      return {
        kind: 'unreadable',
        detail: 'could not confirm the guarded branch push',
        attemptedPush: true,
      };
    return {
      kind: 'push',
      detail: 'the guarded branch push was refused',
      attemptedPush: true,
      overlappingFiles: overlappingFiles(),
    };
  } finally {
    if (checkout) rmSync(checkout, { recursive: true, force: true });
  }
}
