import { admittedDrop } from './factory-merge.ts';
import { readHealth } from './main-health-state.ts';
import { classify } from './main-revert.ts';
import { latestEntry } from './mergify-left.ts';
import { issueComments } from './mergify-landed.ts';
import { currentDraftNotice } from './pr-check-notices.ts';
import { verifiedProductDequeue } from './pr-recovery.ts';
import { readOwnerPull, readOwnerMarkers } from './pr-owner-markers.ts';
import { isHeldPull } from './task-idle.ts';
import { PRODUCT } from './project.ts';
import { json, type Runner } from './runner.ts';
import type { Paths } from './log.ts';

/** Only positive evidence of work on this head can displace its builder. */
export function needsFix(
  paths: Paths,
  now: Date,
  run: Runner,
  number: number,
  head: string,
  branch: string,
  cause: 'draft-red' | 'dequeue',
  owner?: string,
): boolean {
  try {
    if (readHealth(paths.root)?.status === 'red') return false;
    const read = <T>(path: string) =>
      json<T>(run, 'gh', ['api', `repos/${PRODUCT.repo}/${path}`]);
    const pull = readOwnerPull(run, `repos/${PRODUCT.repo}/pulls/${number}`);
    if (
      !pull ||
      pull.number !== number ||
      pull.state !== 'open' ||
      pull.head?.sha !== head ||
      pull.head.ref !== branch ||
      pull.head.repo?.full_name !== PRODUCT.repo ||
      pull.base?.ref !== PRODUCT.base ||
      pull.draft !== (cause === 'draft-red') ||
      !Array.isArray(pull.labels) ||
      isHeldPull(PRODUCT.repo, pull.labels) ||
      pull.labels.some((label) => label.name === 'queued')
    )
      return false;
    const markers = readOwnerMarkers(pull.body ?? '');
    if (markers.malformed || markers.owner !== owner) return false;
    if (cause === 'draft-red') {
      const notice = currentDraftNotice(run, {
        number,
        headRefOid: head,
        headRefName: branch,
      });
      if (
        !notice ||
        notice.result !== 'red' ||
        notice.early ||
        notice.pendingRun ||
        notice.pendingChecks?.length ||
        notice.slotRefusal ||
        !notice.runId
      )
        return false;
      return (
        classify(read, run, {
          databaseId: notice.runId,
          conclusion: 'failure',
        }) === 'regression'
      );
    }

    if (!pull.labels.some((label) => label.name === 'dequeued')) return false;
    const admission = admittedDrop(paths, number, head);
    const comments = issueComments(run, number);
    if (!comments) return false;
    const entry = latestEntry(comments);
    const target = {
      repo: PRODUCT.repo,
      number,
      head,
      notice: { kind: 'dequeue' as const },
      handoff: true as const,
    };
    if (
      !admission &&
      !verifiedProductDequeue(paths, run, target, now, comments)
    )
      return false;
    if (entry && entry.state !== 'dequeued') return false;
    const reason = admission?.reason ?? entry?.dequeue_reason?.code;
    if (typeof reason !== 'string') return false;
    const left = Date.parse(admission?.at ?? entry?.left_at ?? '');
    if (!Number.isFinite(left) || left > now.getTime()) return false;
    // The queue report can precede the bot's drop. Ignore older entries.
    const since = Date.parse(entry?.queued_at ?? '') || left;
    if (
      comments.some(
        ({ body, at, author }) =>
          author === PRODUCT.owner &&
          Date.parse(at) >= since &&
          /flak(?:e|y)|base branch (?:is )?red|@mergify(?:io)? (?:re)?queue\b/i.test(
            body,
          ),
      )
    )
      return false;
    if (
      /flak(?:e|y)|base (?:branch )?(?:is )?red|fail(?:ure|ed) on (?:the )?base/i.test(
        reason,
      )
    )
      return false;
    if (
      !/checks?[ _-]failed|conflict (?:with|against)|CONFLICT_WITH_BASE_BRANCH/i.test(
        reason,
      )
    )
      return false;
    const runs = read<{
      workflow_runs: { status: string }[];
      total_count: number;
    }>(`actions/runs?head_sha=${head}&per_page=100`);
    return (
      runs.total_count === runs.workflow_runs.length &&
      runs.workflow_runs.every((one) => one.status === 'completed')
    );
  } catch {
    return false;
  }
}
