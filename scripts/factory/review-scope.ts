// Whether a review covers the whole pull request or only the change since the
// head its gate last approved (a delta review). An approval that does not carry
// to a new head would otherwise cost a full review of a change the gate had
// just approved, for what is often a small push.
//
// A delta review is asked when the gate's latest standing approval is of an
// earlier head of the same pull request, the pull request's own change since
// that head can be read with git (review-delta.ts), and that change touches no
// path the review policy puts in a risk tier for the gate (review-policy.ts
// `riskFor`, which always counts the floor: script-read Markdown and `..`
// segments). Anything the factory cannot read or rule out makes it a full
// review.
import { guardedPaths } from './project-input.ts';
import { FACTORY, PRODUCT_REPO, REVIEW_POLICY } from './project.ts';
import { labelsNeedG6, type ReviewComment } from './review-facts.ts';
import type { OwnDeltaReader } from './review-delta.ts';
import { gateVerdicts } from './review-findings.ts';
import {
  checkGuardedPathsFailClosed,
  type CompiledReviewPolicy,
} from './review-policy.ts';
import type { ReviewTarget } from './review-request.ts';

const SHA = /^[0-9a-f]{40}$/;
/** A stored scope keeps at most this many paths. */
const MAX_PATHS = 600;
const MAX_PATH_LENGTH = 1_024;
const MAX_REASON_BYTES = 500;

export type ReviewScope =
  | {
      kind: 'delta';
      /** The head the gate approved, which the delta is compared from. */
      from: string;
      /** The paths of the pull request's own change since `from` (review-delta.ts), sorted. */
      paths: string[];
    }
  | {
      kind: 'full';
      /** The approved head a delta was considered from, when there was one. */
      from?: string;
      /** Why the review is not a delta review, when a delta was considered. */
      reason?: string;
    };

const short = (sha: string) => sha.slice(0, 8);

function boundedReason(text: string): string {
  let reason = text.replace(/[\r\n]+/g, ' ');
  while (Buffer.byteLength(reason) > MAX_REASON_BYTES)
    reason = reason.slice(0, -1);
  return reason;
}

/** A scope as kept on a review row, or undefined when it is not a valid one. */
export function readStoredScope(value: unknown): ReviewScope | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  const { kind, from, paths, reason } = value as Record<string, unknown>;
  if (kind === 'delta') {
    if (
      typeof from !== 'string' ||
      !SHA.test(from) ||
      !Array.isArray(paths) ||
      paths.length > MAX_PATHS ||
      !paths.every(
        (path) =>
          typeof path === 'string' &&
          path.length > 0 &&
          path.length <= MAX_PATH_LENGTH &&
          !/[\r\n]/.test(path),
      ) ||
      reason !== undefined
    )
      return undefined;
    return { kind, from, paths: [...(paths as string[])] };
  }
  if (kind === 'full') {
    if (from !== undefined && (typeof from !== 'string' || !SHA.test(from)))
      return undefined;
    if (
      reason !== undefined &&
      (typeof reason !== 'string' ||
        reason.length === 0 ||
        /[\r\n]/.test(reason) ||
        Buffer.byteLength(reason) > MAX_REASON_BYTES)
    )
      return undefined;
    if (paths !== undefined) return undefined;
    return {
      kind,
      ...(from !== undefined ? { from } : {}),
      ...(reason !== undefined ? { reason } : {}),
    };
  }
  return undefined;
}

/**
 * The head of this pull request the gate's approval stands on, when it is not
 * `head`: the latest APPROVE of the gate, unless the gate withdrew a verdict
 * since. A later CHANGES leaves it standing, since a delta from the approved
 * head covers every head after it and the CHANGES verdict is context.
 */
export function approvedHead(
  comments: readonly ReviewComment[],
  target: Pick<ReviewTarget, 'number' | 'reviewer' | 'head'>,
  login: string,
): string | undefined {
  let approved: string | undefined;
  for (const verdict of gateVerdicts(
    comments,
    { ...target, proofPlan: false },
    login,
  )) {
    if (verdict.word === 'APPROVE') approved = verdict.head;
    else if (verdict.word === 'WITHDRAWN') approved = undefined;
  }
  return approved !== undefined &&
    approved !== target.head &&
    SHA.test(approved)
    ? approved
    : undefined;
}

export interface ScopePull {
  base?: { sha?: string };
  labels?: { name?: string }[];
}

/**
 * The scope of a review of `target.head`, from the gate's verdicts in
 * `comments`. A delta review's paths are those of the pull request's own
 * change since the approved head (review-delta.ts): what only a merge of the
 * base brought in is the base's, not the builder's, and is left out.
 */
export function decideScope(
  target: Pick<ReviewTarget, 'repo' | 'number' | 'reviewer' | 'head'>,
  pull: ScopePull,
  comments: readonly ReviewComment[],
  login: string,
  options: {
    fork?: boolean;
    policy?: CompiledReviewPolicy;
    /**
     * How the change since the approved head is read (review-delta.ts
     * `fetchedDeltaReader`); a reader shared by one request deciding the
     * scope of two gates reads each change once.
     */
    delta: OwnDeltaReader;
    /** The product's `guarded-paths` hook; the project's own when absent (tests). */
    checkGuarded?: (files: string[], head?: string) => boolean;
  },
): ReviewScope {
  const policy = options.policy ?? REVIEW_POLICY;
  const { repo, head, reviewer } = target;
  const gate = reviewer.toUpperCase();
  const from = approvedHead(comments, target, login);
  if (from === undefined) return { kind: 'full' };
  const full = (reason: string): ReviewScope => ({
    kind: 'full',
    from,
    reason: boundedReason(reason),
  });
  if (!policy.deltaReviews(reviewer))
    return full(`delta reviews are off for ${gate} in the review policy`);
  if (options.fork) return full("a fork's head is reviewed whole");
  // A product's G6 is owed by its labels and, under the legacy rule or the
  // guarded-paths floor, by the paths its `guarded-paths` hook guards
  // (review-gates-owed.ts), which the policy's classes do not name: those are
  // its risk tier for G6.
  const productG6 =
    reviewer === 'g6' &&
    repo.toLowerCase() === PRODUCT_REPO.toLowerCase() &&
    repo.toLowerCase() !== FACTORY.repo.toLowerCase();
  const labels = (pull.labels ?? []).map(({ name }) => name);
  const labelledG6 = productG6 && labelsNeedG6(labels);
  if (
    labelledG6 &&
    (!policy.needsG6Delta || labelsNeedG6(labels, { riskOnly: true }))
  )
    return full('the pull request is labelled for G6');
  const base = pull.base?.sha;
  if (!base || !SHA.test(base) || !SHA.test(head))
    return full('the pull request base is unknown');
  const delta = options.delta(repo, { from, head, base });
  if ('problem' in delta) return full(delta.problem);
  const { paths } = delta;
  if (
    paths.length > MAX_PATHS ||
    paths.some(
      (path) =>
        path.length === 0 ||
        path.length > MAX_PATH_LENGTH ||
        /[\r\n]/.test(path),
    )
  )
    return full('the changed paths are too many or too long to keep');
  // A hook error or an unreadable verdict guards, so it fails closed. No head
  // is passed: the single-file project-file shortcut never lowers a risk.
  if (
    productG6 &&
    !policy.guardedDelta(reviewer) &&
    (labelledG6 || !policy.hasExplicitPolicy || policy.guardedPathsFloor) &&
    checkGuardedPathsFailClosed(
      paths,
      undefined,
      options.checkGuarded ?? guardedPaths,
    )
  )
    return full(
      `the change since ${short(from)} touches a path the project's guarded-paths rule guards, a risk tier for G6`,
    );
  for (const path of paths) {
    const why = policy.riskFor(reviewer, path);
    if (why)
      return full(
        `the change since ${short(from)} touches a risk path: ${why}`,
      );
  }
  return { kind: 'delta', from, paths: [...paths] };
}

/** The scope with its reason, for `crewmill review`. */
export function scopeText(scope: ReviewScope | undefined): string {
  if (!scope) return 'delta or full decided when it starts';
  if (scope.kind === 'delta') {
    const shown = scope.paths.slice(0, 5).join(', ');
    const more = scope.paths.length - 5;
    return scope.paths.length
      ? `delta review of the change since ${short(scope.from)}: ${shown}${more > 0 ? ` and ${more} more` : ''}`
      : `delta review of the change since ${short(scope.from)}, which only merges the base`;
  }
  return scope.reason
    ? `full review, not a delta from ${short(scope.from!)}: ${scope.reason}`
    : 'full review';
}

/** The scope in a few words, for `crewmill status`. */
export function scopeBrief(scope: ReviewScope | undefined): string {
  if (!scope) return 'scope at start';
  if (scope.kind === 'delta') return `delta from ${short(scope.from)}`;
  return 'full';
}
