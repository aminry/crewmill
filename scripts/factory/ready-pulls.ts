import { join } from 'node:path';
import { changeDifference } from './patch-comparison.ts';
import { draftChecksGreen } from './pr-check-notices.ts';
import { readOwnerPull, writeOwnerBody } from './pr-owner-markers.ts';
import { PRODUCT } from './project.ts';
import type { ReadyPulls } from './review-request.ts';
import { json, type Runner } from './runner.ts';

/**
 * The product pull requests as the watch tick's review-ready pass
 * (review-request.ts) and pr-mover (pr-mover.ts) read and write them: the
 * body, head and base from the pull request,
 * the Draft checks from the check notice's record or the head's own runs, and
 * the change at two heads from GitHub's compare against the base.
 */
export function readyPulls(run: Runner, root: string): ReadyPulls {
  const path = (number: number) => `repos/${PRODUCT.repo}/pulls/${number}`;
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
      try {
        const change = (sha: string) =>
          json<{ files?: unknown }>(run, 'gh', [
            'api',
            `repos/${PRODUCT.repo}/compare/${encodeURIComponent(PRODUCT.base)}...${sha}`,
          ]).files;
        const [was, is] = [change(stated), change(head)];
        return (
          Array.isArray(was) &&
          Array.isArray(is) &&
          changeDifference(
            { head: stated, change: was },
            { head, change: is },
          ) === undefined
        );
      } catch {
        return false;
      }
    },
  };
}
