import { join } from 'node:path';
import { markReady } from './auto-queue.ts';
import { changeDifference } from './patch-comparison.ts';
import { draftChecksGreen } from './pr-check-notices.ts';
import type { MoverPulls } from './pr-mover.ts';
import { readOwnerPull, writeOwnerBody } from './pr-owner-markers.ts';
import { PRODUCT } from './project.ts';
import { readQueuePull } from './queue-command.ts';
import { json, type Runner } from './runner.ts';
import { isHeldPull } from './task-idle.ts';

/** GitHub's compare of the base with one head, as far as these reads use it. */
interface Compare {
  files?: unknown;
  commits?: unknown;
  total_commits?: unknown;
}

/** A compare's commits, oldest first, only when GitHub listed every one of them. */
function ownCommits(
  compare: Compare | null,
): { sha: string; parents: number }[] | null {
  const { commits, total_commits: total } = compare ?? {};
  if (
    !Array.isArray(commits) ||
    !Number.isSafeInteger(total) ||
    total !== commits.length
  )
    return null;
  const listed = commits.map((commit: unknown) => {
    const { sha, parents } = (commit ?? {}) as {
      sha?: unknown;
      parents?: unknown;
    };
    return typeof sha === 'string' && Array.isArray(parents)
      ? { sha, parents: parents.length }
      : null;
  });
  return listed.every((one) => one !== null) ? listed : null;
}

/**
 * The product pull requests as the watch tick's review-ready pass
 * (review-request.ts) and pr-mover (pr-mover.ts) read and write them: the
 * body, head and base from the pull request,
 * the Draft checks from a green the check notice told or the head's own runs, and
 * the change at two heads from GitHub's compare against the base, read once
 * per head for the life of this reader (one pass).
 */
export function readyPulls(run: Runner, root: string): MoverPulls {
  const path = (number: number) => `repos/${PRODUCT.repo}/pulls/${number}`;
  const compares = new Map<string, Compare | null>();
  const compare = (sha: string): Compare | null => {
    if (!compares.has(sha))
      try {
        compares.set(
          sha,
          json<Compare>(run, 'gh', [
            'api',
            `repos/${PRODUCT.repo}/compare/${encodeURIComponent(PRODUCT.base)}...${sha}`,
          ]),
        );
      } catch {
        compares.set(sha, null);
      }
    return compares.get(sha)!;
  };
  return {
    read: (number) => {
      const pull = readOwnerPull(run, path(number));
      return pull &&
        typeof pull.body === 'string' &&
        typeof pull.head?.sha === 'string' &&
        typeof pull.head.ref === 'string'
        ? {
            body: pull.body,
            head: pull.head.sha,
            branch: pull.head.ref,
            ...(typeof pull.base?.ref === 'string'
              ? { base: pull.base.ref }
              : {}),
            ...(Array.isArray(pull.labels) ? { labels: pull.labels } : {}),
          }
        : null;
    },
    write: (number, body) =>
      writeOwnerBody(run, path(number), body)?.body === body,
    green: (number, head, branch) =>
      draftChecksGreen(run, join(root, 'pr-check-notices.json'), {
        number,
        headRefOid: head,
        headRefName: branch,
      }),
    samePatch: (stated, head) => {
      const [was, is] = [compare(stated)?.files, compare(head)?.files];
      return (
        Array.isArray(was) &&
        Array.isArray(is) &&
        changeDifference(
          { head: stated, change: was },
          { head, change: is },
        ) === undefined
      );
    },
    baseMergesOnly: (stated, head) => {
      const [was, is] = [
        ownCommits(compare(stated)),
        ownCommits(compare(head)),
      ];
      if (!was || !is) return false;
      const now = new Set(is.map(({ sha }) => sha));
      // The stated head is the pull request's own and an ancestor of this
      // head, so every commit of its own is one of this head's own.
      if (!now.has(stated) || !was.every(({ sha }) => now.has(sha)))
        return false;
      const before = new Set(was.map(({ sha }) => sha));
      const since = is.filter(({ sha }) => !before.has(sha));
      // A commit of another branch merged in would be one of these too, with
      // a single parent: only merges, whose other side is on the base, pass.
      return since.length > 0 && since.every(({ parents }) => parents >= 2);
    },
    markReady: (number, head) => {
      try {
        const pull = readQueuePull(run, number);
        return (
          pull.number === number &&
          pull.state === 'open' &&
          pull.draft === true &&
          pull.head?.sha === head &&
          pull.head.repo?.full_name === PRODUCT.repo &&
          !isHeldPull(PRODUCT.repo, pull.labels ?? []) &&
          markReady(run, pull, number, head)
        );
      } catch {
        return false;
      }
    },
  };
}
