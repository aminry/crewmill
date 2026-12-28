import { readHealth } from './main-health-state.ts';
import { classify } from './main-revert.ts';
import { currentDraftNotice } from './pr-check-notices.ts';
import { moverDrop } from './pr-recovery.ts';
import { readOwnerPull, readOwnerMarkers } from './pr-owner-markers.ts';
import { isHeldPull } from './task-idle.ts';
import { builderBranch } from './claims.ts';
import { BUILDER_SEATS } from './builders.ts';
import {
  PRODUCT,
  PROJECT,
  pullOfProject,
  sharedRepository,
} from './project.ts';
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
      !builderBranch(branch) ||
      !pullOfProject(pull.body ?? '', PROJECT.team, sharedRepository()) ||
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
    if (
      markers.malformed ||
      markers.owner !== owner ||
      (markers.role !== undefined &&
        !BUILDER_SEATS.some((seat) => seat.role === markers.role))
    )
      return false;
    if (cause === 'draft-red') {
      const notice = currentDraftNotice(run, {
        number,
        headRefOid: head,
        headRefName: branch,
      });
      if (
        !notice?.complete ||
        notice.result !== 'red' ||
        notice.early ||
        notice.pendingRun ||
        notice.pendingChecks?.length ||
        notice.slotRefusal ||
        !notice.runId
      )
        return false;
      // A required check ID belongs to the Checks API, never to Actions.
      // Follow only a GitHub Actions job link from the check on this head.
      const workflow =
        notice.source === 'checks'
          ? workflowOfCheck(read, notice.runId, head)
          : notice.workflow;
      if (
        !workflow ||
        workflow.conclusion !== 'failure' ||
        !Number.isSafeInteger(workflow.id) ||
        workflow.id <= 0
      )
        return false;
      return (
        classify(read, run, {
          databaseId: workflow.id,
          conclusion: workflow.conclusion,
        }) === 'regression'
      );
    }

    if (!pull.labels.some((label) => label.name === 'dequeued')) return false;
    const proof = moverDrop(
      paths,
      run,
      {
        repo: PRODUCT.repo,
        number,
        head,
        notice: { kind: 'dequeue' },
        moverDequeue: true,
      },
      now,
    );
    if (!proof || typeof proof.reason !== 'string') return false;
    const { comments, reason, since } = proof;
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
      /flak(?:e|y)|base (?:branch )?(?:is )?red|(?:fail(?:ure|ed)|failed checks) on (?:the )?base/i.test(
        reason,
      )
    )
      return false;
    if (
      !/failed checks|merge conflict|BATCH_MAX_FAILURE_RESOLUTION_ATTEMPTS|checks?[ _-]failed|conflict (?:with|against)|CONFLICT_WITH_BASE_BRANCH/i.test(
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

/** Resolve the workflow for an Actions check without trusting a suggested API path. */
function workflowOfCheck(
  read: <T>(path: string) => T,
  id: number,
  head: string,
) {
  if (!Number.isSafeInteger(id) || id <= 0) return;
  const check = read<{
    id: number;
    head_sha: string;
    status: string;
    conclusion: string;
    app?: { slug: string };
    details_url?: string;
  }>(`check-runs/${id}`);
  if (
    check.id !== id ||
    check.head_sha !== head ||
    check.app?.slug !== 'github-actions' ||
    check.status !== 'completed' ||
    check.conclusion !== 'failure'
  )
    return;
  const url = new URL(check.details_url ?? '');
  const path = url.pathname.match(
    /^\/([^/]+\/[^/]+)\/actions\/runs\/([1-9]\d*)\/job\/[1-9]\d*$/,
  );
  if (url.origin !== 'https://github.com' || !path || path[1] !== PRODUCT.repo)
    return;
  const runId = Number(path[2]);
  if (!Number.isSafeInteger(runId)) return;
  const run = read<{
    id: number;
    head_sha: string;
    status: string;
    conclusion: string;
  }>(`actions/runs/${runId}`);
  if (run.id === runId && run.head_sha === head && run.status === 'completed')
    return run;
}
