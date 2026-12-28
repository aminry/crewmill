import type { FactoryState, SubjectState } from './fold.ts';
import { productQueueEngine } from './merge-queue/index.ts';
import { FACTORY, PRODUCT, REVIEW_POLICY } from './project.ts';
import { pendingFoldIns } from './fold-in-hold.ts';
import type { CompiledReviewPolicy } from './review-policy.ts';
import {
  currentHeadReviews,
  g5Approved,
  gatesApproved,
} from './review-facts.ts';

const SHA = /^[0-9a-f]{40}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const id = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export type RecoveryNotice =
  | { kind: 'dequeue'; code?: string }
  | { kind: 'red'; draft: number; run: number | null }
  | {
      kind: 'changes';
      reviewer: 'G5' | 'G6';
      comment: number;
      /** The comment is an approval that lists fold-in items still to push (fold-in-hold.ts). */
      foldIns?: true;
    }
  | { kind: 'checks-missing' | 'checks-not-requested' }
  | { kind: 'draft-red' }
  | { kind: 'conflict' }
  /**
   * A draft's Self-check names another head than this one, and the change
   * since is more than base merges, so the factory cannot write the `Head:`
   * line (the pull request mover's rule 1): `stated` is the head it names,
   * null for a line that names none.
   */
  | { kind: 'self-check'; stated: string | null };

export interface PullRecovery {
  repo: string;
  number: number;
  head: string;
  owner: string | null;
  notice: RecoveryNotice;
  /**
   * The factory hands this pull request to a builder seat from an owner that
   * is not a builder: the lead's own pull request left untouched past its
   * deadline, or one on a branch no builder slot names (issue 505, item 3).
   * The owner may still be live, so its liveness does not make the recovery
   * stale; the head and the owner marker still must not change.
   */
  handoff?: true;
  /**
   * A hand-off from a live builder owner that let its deadline pass (the pull
   * request mover, issue 3 rule 3): only with `handoff`. The owner was told to
   * stop pushing before this was recorded, and its claim is released with it,
   * so its liveness does not make the recovery stale either; the head and the
   * owner marker still must not change.
   */
  takeover?: true;
}

/**
 * Whether a recorded owner's liveness keeps a pull request from this
 * recovery: it does not for a hand-off of the lead's own pull request (`role`
 * the lead's marker), or for a takeover from a builder past its deadline.
 */
export const liveOwnerHolds = (
  recovery: Pick<PullRecovery, 'handoff' | 'takeover'>,
  role: string | undefined,
): boolean =>
  !(recovery.handoff && (role === 'lead' || recovery.takeover === true));

/**
 * An approved head (or a queued one) that GitHub reports as conflicting with
 * the base, and nothing else blocking it: the one shape a merge of the base
 * clears. The same rule the watch's `pr-conflict` line uses.
 */
export function approvedConflict(
  subject: SubjectState,
  policy: CompiledReviewPolicy = REVIEW_POLICY,
): boolean {
  const labels = Array.isArray(subject.fields.labels)
    ? subject.fields.labels
    : [];
  const blockers = subject.fields.queueBlockers;
  return (
    subject.kind === 'pr' &&
    subject.state !== 'landed' &&
    subject.state !== 'closed' &&
    subject.state !== 'blocked' &&
    subject.fields.draft === false &&
    typeof subject.fields.train !== 'string' &&
    typeof subject.sha === 'string' &&
    SHA.test(subject.sha) &&
    (g5Approved(subject) ||
      gatesApproved(subject, policy) ||
      subject.state === 'queued' ||
      labels.includes('queued')) &&
    Array.isArray(blockers) &&
    blockers.length === 1 &&
    blockers[0] === 'conflict'
  );
}

export const recoveryRef = (recovery: PullRecovery) =>
  `${recovery.repo === PRODUCT.repo ? 'pr' : 'factory-pr'}:${recovery.number}`;

/** A notice contains only verified identifiers, never review prose or CI logs. */
export function recoveryMessage(recovery: PullRecovery): string {
  const { repo, number, head, notice } = recovery;
  const url = `https://github.com/${repo}/pull/${number}`;
  switch (notice.kind) {
    case 'dequeue':
      return `Mergify dequeued ${url} at ${head}${notice.code ? ` (${notice.code})` : ''}. Read Mergify's comment for the cause and resolve it before requesting another queue entry.`;
    case 'red':
      return `Mergify dequeued ${url} at ${head} after queue draft #${notice.draft} failed. Read the red report on the pull request.${notice.run ? ` Run: https://github.com/${repo}/actions/runs/${notice.run}` : ''}`;
    case 'changes':
      if (notice.foldIns)
        return `${notice.reviewer} approved ${url} at ${head} with fold-in items still to push: ${url}#issuecomment-${notice.comment}. The factory does not queue that head. ${recovery.handoff ? `Check whether the other required gate has answered before pushing. Fold in every [fold-in] item in that comment, push, then ask the re-review with crewmill review '${repo}#${number}' --head <your new head>; the factory queues it once every required gate approves.` : 'Check whether the other required gate has answered before pushing.'}`;
      return `${notice.reviewer} CHANGES for ${url} at ${head}: ${url}#issuecomment-${notice.comment}. ${recovery.handoff ? `Check whether the other required gate has answered before pushing. Fix every finding in that comment, push, then ask the re-review with crewmill review '${repo}#${number}' --head <your new head>; the factory queues it once every required gate approves.` : 'Check whether the other required gate has answered before pushing.'}`;
    case 'checks-missing':
    case 'checks-not-requested':
      return `Checks were ${notice.kind === 'checks-missing' ? 'missing after a request' : 'never requested'} on ${url} at ${head}. Check the current runs and use crewmill-task request-checks pr:${number} if still needed.`;
    case 'draft-red':
      return `Draft checks failed on ${url} at ${head}. Inspect the failed jobs, fix the failure and push.`;
    case 'conflict':
      return `${url} was approved at ${head} and now conflicts with ${PRODUCT.base}. Merge ${PRODUCT.base} into its branch, resolve the conflicts without other changes, push, then ask the re-review the review gates need with crewmill review '${repo}#${number}' --head <your new head>; the factory queues it once approved.`;
    case 'self-check':
      return `The Self-check of ${url} ${notice.stated ? `names head ${notice.stated}` : 'names no valid head'}, but its head is ${head} and the change since is more than merges of ${PRODUCT.base}, so its review cannot be asked. Run crewmill review '${repo}#${number}' --checklist, check the whole diff against every item, update the Self-check and its Head line for ${head}, then ask with crewmill review '${repo}#${number}' --head ${head}.`;
  }
}

export function readRecovery(value: unknown): PullRecovery | undefined {
  if (!value || typeof value !== 'object') return;
  const recovery = value as Partial<PullRecovery>;
  if (
    (recovery.repo !== PRODUCT.repo && recovery.repo !== FACTORY.repo) ||
    !id(recovery.number) ||
    recovery.number > 9_999_999 ||
    typeof recovery.head !== 'string' ||
    !SHA.test(recovery.head) ||
    (recovery.owner !== null &&
      (typeof recovery.owner !== 'string' || !UUID.test(recovery.owner)))
  )
    return;
  const notice = recovery.notice;
  const validNotice =
    (notice?.kind === 'dequeue' &&
      (notice.code === undefined ||
        (typeof notice.code === 'string' &&
          /^[A-Z0-9_]{1,60}$/.test(notice.code)))) ||
    (notice?.kind === 'red' &&
      id(notice.draft) &&
      (notice.run === null || id(notice.run))) ||
    (notice?.kind === 'changes' &&
      (notice.reviewer === 'G5' || notice.reviewer === 'G6') &&
      id(notice.comment) &&
      (notice.foldIns === undefined || notice.foldIns === true)) ||
    ((notice?.kind === 'checks-missing' ||
      notice?.kind === 'checks-not-requested' ||
      notice?.kind === 'draft-red' ||
      notice?.kind === 'conflict') &&
      Object.keys(notice).length === 1) ||
    (notice?.kind === 'self-check' &&
      Object.keys(notice).length === 2 &&
      (notice.stated === null ||
        (typeof notice.stated === 'string' && SHA.test(notice.stated))));
  if (
    validNotice &&
    (recovery.handoff === undefined || recovery.handoff === true) &&
    (recovery.takeover === undefined ||
      (recovery.takeover === true && recovery.handoff === true))
  )
    return recovery as PullRecovery;
}

export function recoveryMatches(
  recovery: PullRecovery,
  repo: string,
  number: number,
  head: unknown,
  owner: unknown,
): boolean {
  return (
    recovery.repo === repo &&
    recovery.number === number &&
    recovery.head === head &&
    recovery.owner === (owner ?? null)
  );
}

export function pullRecovery(pr: SubjectState): PullRecovery | undefined {
  const recovery = readRecovery(pr.fields.pr_recovery);
  if (
    (recovery?.notice.kind === 'checks-missing' ||
      recovery?.notice.kind === 'checks-not-requested') &&
    pr.fields.requestedChecks === 'success' &&
    (pr.fields.requiredChecksMissing == null ||
      (Array.isArray(pr.fields.requiredChecksMissing) &&
        pr.fields.requiredChecksMissing.length === 0))
  )
    return;
  if (recovery?.notice.kind === 'changes') {
    const { reviewer, comment, foldIns } = recovery.notice;
    // A release from the lead, or a later approval without them, ends a
    // fold-in hand-off on the same head.
    if (foldIns && !pendingFoldIns(currentHeadReviews(pr), pr.sha ?? '').length)
      return;
    if (
      currentHeadReviews(pr).some(
        (one) =>
          one.reviewer === reviewer &&
          one.id > comment &&
          one.word !== 'CHANGES',
      )
    )
      return;
  }
  if (
    recovery &&
    recoveryMatches(
      recovery,
      PRODUCT.repo,
      Number(pr.id),
      pr.sha,
      pr.fields.owner ?? recovery.owner,
    )
  )
    return recovery;
}

export function issueRecovery(
  state: FactoryState,
  issue: SubjectState | undefined,
): PullRecovery | undefined {
  const recovery = readRecovery(issue?.fields.pr_recovery);
  if (!recovery) return;
  if (recovery.repo !== PRODUCT.repo) return recovery;
  const pr = state.subjects[recoveryRef(recovery)];
  if (
    pr &&
    pr.state !== 'closed' &&
    pr.state !== 'landed' &&
    pullRecovery(pr) &&
    recoveryMatches(
      recovery,
      PRODUCT.repo,
      Number(pr.id),
      pr.sha,
      pr.fields.owner ?? recovery.owner,
    )
  )
    return recovery;
}

/**
 * A branch a hand-off may take (issue 505, item 3): any of the project's own
 * branches but a merge queue draft's, whether or not a builder slot names it.
 */
export const handoffBranch = (ref: unknown): ref is string =>
  typeof ref === 'string' &&
  /^[A-Za-z0-9][\w./-]{0,199}$/.test(ref) &&
  !ref.includes('..') &&
  ref !== PRODUCT.base &&
  !productQueueEngine().isDraft({ branch: ref });

/** Closed and stopped sessions may be adopted; every other listed status holds ownership. */
export const sessionGone = (status: string) =>
  status === 'closed' || status === 'stopped';
