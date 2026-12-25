// A seat's second session. A builder whose pull request is with
// the checks, the reviewers or the merge queue has nothing to do until a
// notice arrives, so its seat may start the next issue in a second session
// beside it. This module says whether a session is only waiting, from facts
// about each of its pull requests. A product pull request's facts are the
// collected state's; a factory one's are read from GitHub, which the state
// does not hold. Anything unread or unclear counts as work to do.
import { issueCommentsRest } from './collectors/github.ts';
import { latestCheck, type CheckRun } from './factory-merge.ts';
import {
  configuredQueueEngineForProject,
  productQueueEngine,
  queueEntryFromField,
  type MergeQueueEngine,
  type QueueEntrySnapshot,
  type QueueSnapshot,
} from './merge-queue/index.ts';
import type { SubjectState } from './fold.ts';
import { FACTORY, PRODUCT, REVIEW_POLICY } from './project.ts';
import type { CompiledReviewPolicy } from './review-policy.ts';
import {
  currentHeadReviews,
  g5Approved,
  g5Needed,
  g6Missing,
  reviewsOnHead,
} from './review-facts.ts';
import { pendingFinalReviews, type ReviewActivity } from './review-request.ts';
import type { Runner } from './runner.ts';

/** What decides whether a pull request leaves its builder anything to do. */
export interface PullFacts {
  draft: boolean;
  labels: readonly string[];
  /** The head's checks, or null when not known. */
  checks: 'pending' | 'success' | 'failure' | null;
  /** A reviewer asked for changes on this head. */
  changes: boolean;
  conflict: boolean;
  /** The project's queue gate failed on this head. */
  gateFailed: boolean;
  /** G5 approved this head and the factory still owes it a G6 review. */
  g6Owed: boolean;
  /** A final review of this head is queued or running. */
  reviewPending: boolean;
  /**
   * Its entry in the engine's queue, null when the queue holds none, and
   * absent when the engine's pull request fields show the queue (`labels`).
   */
  queueEntry?: QueueEntrySnapshot | null;
}

/** What the pull request waits for, or null when it may be the builder's move. */
export function pullWait(
  facts: PullFacts,
  queueEngine: MergeQueueEngine = productQueueEngine(),
): string | null {
  const { draft, labels, checks } = facts;
  if (facts.changes || facts.conflict || checks === 'failure') return null;
  const queueStatus = queueEngine.status({
    repo: '',
    number: 0,
    labels,
    queueEntry: facts.queueEntry,
  });
  if (queueStatus.kind === 'queued' || queueStatus.kind === 'checking')
    return 'in the merge queue';
  if (queueStatus.kind === 'left' || facts.gateFailed) return null;
  if (labels.includes(FACTORY.holdLabel)) return 'held';
  if (facts.reviewPending) return 'in review';
  if (checks === 'pending') return 'running checks';
  if (checks !== 'success') return null;
  if (facts.g6Owed) return 'waiting for G6';
  // A ready pull request is with its reviewers or waits to land. A draft whose
  // checks passed with no review asked for is the builder's to move on.
  return draft ? null : 'waiting to land';
}

/** An open pull request as the live list names it. */
export interface LivePull {
  repo: string;
  number: number;
  head: string | null;
  draft: boolean;
  owner: string | null;
  role: string | null;
  branch: string;
  /** Whether its role line and branch may tie it to this project's role (OpenPull, issue 342). */
  ours: boolean;
}

const names = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.flatMap((one) => (typeof one === 'string' ? [one] : []))
    : [];

/** A product pull request's facts from the state, or null until it holds this head. */
function productFacts(
  subject: SubjectState | undefined,
  pull: LivePull,
  reviewPending: boolean,
  gateFailed: boolean,
  policy: CompiledReviewPolicy = REVIEW_POLICY,
): PullFacts | null {
  if (!subject || subject.sha !== pull.head) return null;
  const { ci, g5Head, g5Verdict, labels, queueBlockers } = subject.fields;
  return {
    draft: pull.draft,
    labels: names(labels),
    checks:
      ci === 'pending' || ci === 'success' || ci === 'failure' ? ci : null,
    changes:
      (g5Verdict === 'CHANGES' && g5Head === pull.head) ||
      currentHeadReviews(subject).some(({ word }) => word === 'CHANGES'),
    conflict: names(queueBlockers).includes('conflict'),
    gateFailed,
    g6Owed:
      (g5Approved(subject) ||
        (!pull.draft && g5Needed(subject, policy) === false)) &&
      g6Missing(subject, policy),
    reviewPending,
    queueEntry: queueEntryFromField(subject.fields.queueEntry),
  };
}

/**
 * The factory repository's queue engine and, read at most once and only for a
 * configured engine whose pull request fields do not show the queue
 * (`github`), a pull request's entry in its queue. `entry` throws when that
 * queue cannot be read.
 */
function factoryQueue(run: Runner) {
  const configured = configuredQueueEngineForProject(FACTORY, run);
  let read: QueueSnapshot | undefined;
  let tried = false;
  return {
    engine: configured ?? productQueueEngine(run),
    entry(number: number): QueueEntrySnapshot | null | undefined {
      if (!tried) {
        tried = true;
        read = configured?.readQueue?.();
      }
      if (!read) return undefined;
      if (!read.ok) throw new Error(read.error);
      return read.entries.get(number) ?? null;
    },
  };
}

const object = (run: Runner, endpoint: string) => {
  const read = run('gh', ['api', endpoint]);
  if (read.code !== 0) throw new Error('unread');
  return JSON.parse(read.stdout) as Record<string, unknown>;
};

/**
 * A factory pull request's labels, mergeability and required checks on its
 * head, read now; null unless GitHub still has that head. Throws when GitHub
 * cannot be read.
 */
function factoryLive(
  run: Runner,
  pull: LivePull & { head: string },
): {
  labels: string[];
  mergeable: unknown;
  checks: NonNullable<PullFacts['checks']>;
} | null {
  const { repo, number, head } = pull;
  const live = object(run, `repos/${repo}/pulls/${number}`);
  if (
    (live.head as { sha?: unknown } | undefined)?.sha !== head ||
    !Array.isArray(live.labels) ||
    !FACTORY.requiredChecks.length
  )
    return null;
  let checks: NonNullable<PullFacts['checks']> = 'success';
  for (const check of FACTORY.requiredChecks) {
    const { check_runs: runs } = object(
      run,
      `repos/${repo}/commits/${head}/check-runs?check_name=${encodeURIComponent(check.name)}&filter=all&per_page=100`,
    );
    if (!Array.isArray(runs)) return null;
    const latest = latestCheck(check, runs as CheckRun[], head);
    if (latest?.status === 'completed' && latest.conclusion !== 'success') {
      checks = 'failure';
      break;
    }
    // Not reported yet is still running: the factory's CI runs on every head.
    if (latest?.status !== 'completed') checks = 'pending';
  }
  return {
    labels: live.labels.map((label) =>
      String((label as { name?: unknown } | null)?.name),
    ),
    mergeable: live.mergeable,
    checks,
  };
}

/** A factory pull request's facts, read now; throws when GitHub cannot be read. */
function factoryFacts(
  run: Runner,
  pull: LivePull & { head: string },
  reviewPending: boolean,
  queue: ReturnType<typeof factoryQueue>,
  contractRed = false,
): PullFacts | null {
  const { repo, number, head } = pull;
  const live = factoryLive(run, pull);
  if (!live) return null;
  return {
    draft: pull.draft,
    labels: live.labels,
    // A contract suite that failed on this head is the builder's to fix, as
    // a red check is (issue 190).
    checks: contractRed ? 'failure' : live.checks,
    changes: reviewsOnHead(
      number,
      head,
      FACTORY.reviewerLogin,
      issueCommentsRest(run, number, repo),
    ).some(({ word }) => word === 'CHANGES'),
    conflict: live.mergeable === false,
    // The factory's own repository has no queue, so no queue gate.
    gateFailed: false,
    g6Owed: false,
    reviewPending,
    queueEntry: queue.entry(number),
  };
}

export interface WaitInput {
  run: Runner;
  subjects: Record<string, SubjectState>;
  reviews: readonly ReviewActivity[];
  /** Product heads whose queue gate failed (auto-queue.ts). */
  gateFailures: ReadonlySet<string>;
  /** Override the active review policy in tests. */
  reviewPolicy?: CompiledReviewPolicy;
  /** Whether a contract suite failed on a factory pull request's head (contract-notices.ts). */
  contractRed?: (number: number, head: string) => boolean;
}

/**
 * Why a session is only waiting, or null. It answers for the open pull requests
 * that name it, or that name no session and are its role's in this project: it
 * waits only when it has at least one and every one waits.
 */
export function sessionWait(
  input: WaitInput,
  pulls: readonly LivePull[],
  session: string,
  role: string,
): string | null {
  const own = pulls.filter((pull) =>
    pull.owner === null
      ? pull.ours && (pull.role === role || pull.branch.startsWith(`${role}/`))
      : pull.owner === session,
  );
  const waits: string[] = [];
  const queue = factoryQueue(input.run);
  for (const pull of own) {
    const { repo, number, head } = pull;
    if (!head) return null;
    const reviewPending =
      pendingFinalReviews(input.reviews, repo, number, head).size > 0;
    let facts: PullFacts | null;
    try {
      facts =
        repo === PRODUCT.repo
          ? productFacts(
              input.subjects[`pr:${number}`],
              pull,
              reviewPending,
              input.gateFailures.has(`${number} ${head}`),
              input.reviewPolicy,
            )
          : factoryFacts(
              input.run,
              { ...pull, head },
              reviewPending,
              queue,
              input.contractRed?.(number, head) === true,
            );
    } catch {
      return null;
    }
    const why =
      facts &&
      pullWait(
        facts,
        repo === PRODUCT.repo ? productQueueEngine() : queue.engine,
      );
    if (!why) return null;
    waits.push(
      `${repo === PRODUCT.repo ? '' : 'factory '}#${number} is ${why}`,
    );
  }
  return waits.length ? waits.join(', ') : null;
}

/**
 * What one of the pull requests waits on the factory for, or null: it is in
 * the merge queue, the checks on its current head are queued or running, or a
 * final review of that head is queued or running. Unlike `sessionWait`, one
 * such pull request is enough and nothing else counts, since the long-task
 * check-in asks only whether the factory or CI holds the session's work
 * (issue 54). Each wait keeps its own limit and notice, so one past its limit
 * still counts here. A pull request whose facts cannot be read, or a factory
 * head that conflicts with its base, waits on nothing. Product facts are the
 * collected state's; a factory pull request is read from GitHub only when no
 * cheaper fact already answers.
 */
export function factoryWait(
  input: Pick<WaitInput, 'run' | 'subjects' | 'reviews'>,
  pulls: readonly LivePull[],
): string | null {
  const named = (pull: LivePull, why: string) =>
    `${pull.repo === PRODUCT.repo ? '' : 'factory '}#${pull.number} is ${why}`;
  const live: (LivePull & { head: string })[] = [];
  for (const pull of pulls) {
    const { repo, number, head } = pull;
    if (!head) continue;
    if (pendingFinalReviews(input.reviews, repo, number, head).size > 0)
      return named(pull, 'in review');
    if (repo !== PRODUCT.repo) {
      live.push({ ...pull, head });
      continue;
    }
    const subject = input.subjects[`pr:${number}`];
    if (!subject || subject.sha !== head) continue;
    const productEngine = productQueueEngine();
    const productStatus = productEngine.status({
      repo,
      number,
      labels: names(subject.fields.labels),
      queueEntry: queueEntryFromField(subject.fields.queueEntry),
    });
    if (
      subject.state === 'queued' ||
      productStatus.kind === 'queued' ||
      productStatus.kind === 'checking'
    )
      return named(pull, 'in the merge queue');
    if (subject.fields.ci === 'pending') return named(pull, 'running checks');
  }
  const queue = factoryQueue(input.run);
  for (const pull of live) {
    let facts: ReturnType<typeof factoryLive>;
    try {
      facts = factoryLive(input.run, pull);
    } catch {
      continue;
    }
    // A conflicting head gets no CI run at all (GitHub runs no
    // `pull_request` workflow on it), so a check not reported is no wait.
    if (!facts || facts.mergeable === false) continue;
    let queueEntry: QueueEntrySnapshot | null | undefined;
    try {
      queueEntry = queue.entry(pull.number);
    } catch {
      continue;
    }
    const factoryStatus = queue.engine.status({
      repo: pull.repo,
      number: pull.number,
      labels: facts.labels,
      queueEntry,
    });
    if (factoryStatus.kind === 'queued' || factoryStatus.kind === 'checking')
      return named(pull, 'in the merge queue');
    if (facts.checks === 'pending') return named(pull, 'running checks');
  }
  return null;
}
