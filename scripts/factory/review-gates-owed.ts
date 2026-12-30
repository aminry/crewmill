// Which gates a pull request needs on a head, and which of them already stand,
// so one request can ask every gate that still has to answer.
import { issueCommentsRest } from './github-reads.ts';
import { guardedConfig, guardedPaths } from './project-input.ts';
import { FACTORY, G6_APPROVAL, PRODUCT, REVIEW_POLICY } from './project.ts';
import {
  carryDecisionOf,
  carryText,
  hasObjectingReview,
  labelsNeedG6,
  reviewCarryOf,
  reviewFreeOf,
  reviewsOnHead,
  type ReviewComment,
} from './review-facts.ts';
import {
  productPolicyGates,
  REVIEW_GATE_FILE_LIMIT,
  withGuardedFloor,
  type CompiledReviewPolicy,
} from './review-policy.ts';
import type { Reviewer } from './review-request.ts';
import { json, type Runner } from './runner.ts';

export interface GatePull {
  number: number;
  labels?: { name?: string }[];
  base?: { ref?: string };
  /** Pre-read PR comments when the caller already fetched them. */
  comments?: ReviewComment[];
}

/**
 * Whether the product's `Review gates` App has completed on this exact PR and
 * head with a passing `review-free: <classes>` verdict (for example
 * `operations` for operating-limits-only `.factory/project.yml` or fast-lane
 * `scripts/ops/**` changes). Fails closed (`false`) when absent, pending,
 * failed, truncated, from another PR or head, missing identity fields, or
 * unreadable.
 */
export function reviewFreeGate(
  run: Runner,
  repo: string,
  number: number,
  head: string,
): boolean {
  if (
    repo.toLowerCase() !== PRODUCT.repo.toLowerCase() ||
    repo.toLowerCase() === FACTORY.repo.toLowerCase() ||
    !PRODUCT.reviewGates.name ||
    !Number.isSafeInteger(PRODUCT.reviewGates.appId) ||
    PRODUCT.reviewGates.appId <= 0 ||
    !/^[0-9a-f]{40}$/.test(head) ||
    !Number.isSafeInteger(number) ||
    number < 1
  )
    return false;
  try {
    const response = json<{
      total_count?: number;
      check_runs?: {
        id?: number;
        name?: string;
        head_sha?: string;
        external_id?: string | null;
        status?: string;
        conclusion?: string | null;
        app?: { id?: number } | null;
        output?: { summary?: string | null };
      }[];
    }>(run, 'gh', [
      'api',
      `repos/${repo}/commits/${head}/check-runs?check_name=${encodeURIComponent(PRODUCT.reviewGates.name)}&app_id=${PRODUCT.reviewGates.appId}&filter=all&per_page=100`,
    ]);
    const checks = response.check_runs;
    // Fail closed if GitHub omitted total_count or truncated the check-run
    // list: a newer revocation could sit past page 1.
    if (
      !Array.isArray(checks) ||
      !Number.isSafeInteger(response.total_count) ||
      response.total_count !== checks.length
    )
      return false;
    const matching = checks.filter(
      (check) =>
        check.head_sha === head &&
        check.external_id === String(number) &&
        check.name === PRODUCT.reviewGates.name &&
        check.app?.id === PRODUCT.reviewGates.appId,
    );
    if (
      matching.some(
        (check) => !Number.isSafeInteger(check.id) || check.id! <= 0,
      )
    )
      return false;
    const latest = matching.sort((a, b) => b.id! - a.id!)[0];
    return (
      latest?.status === 'completed' &&
      latest.conclusion === 'success' &&
      reviewFreeOf(latest.output?.summary ?? '') !== undefined
    );
  } catch {
    return false;
  }
}

function hasObjectingComments(
  run: Runner,
  repo: string,
  pull: GatePull,
  head: string,
): boolean {
  try {
    const comments = pull.comments ?? issueCommentsRest(run, pull.number, repo);
    return hasObjectingReview(pull.number, head, reviewerLogin(repo), comments);
  } catch {
    return true;
  }
}

function readPullPaths(
  run: Runner,
  repo: string,
  number: number,
  fileLimit?: number,
): { paths: string[]; incomplete: boolean } {
  const paths: string[] = [];
  let fileCount = 0;
  for (let page = 1; page <= 30; page++) {
    const files = json<{ filename: string; previous_filename?: string }[]>(
      run,
      'gh',
      ['api', `repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`],
    );
    fileCount += files.length;
    for (const { filename, previous_filename } of files) {
      paths.push(filename);
      if (previous_filename) paths.push(previous_filename);
    }
    if (fileLimit !== undefined && fileCount >= fileLimit)
      return { paths, incomplete: true };
    if (files.length < 100) return { paths, incomplete: false };
  }
  // GitHub caps this list at 3,000 paths. Treat an incomplete list as default.
  return { paths, incomplete: true };
}

/**
 * The gates a pull request needs under the configured review policy (or legacy
 * product path/label rules when no explicit policy applies). A read error throws.
 */
export function requiredGates(
  run: Runner,
  repo: string,
  pull: GatePull,
  head: string,
  policy: CompiledReviewPolicy = REVIEW_POLICY,
  checkGuarded: (files: string[], head?: string) => boolean = guardedPaths,
  checkGuardedConfig: (head?: string) => boolean = guardedConfig,
): Reviewer[] {
  const factory = repo.toLowerCase() === FACTORY.repo.toLowerCase();
  if (factory || policy.hasExplicitPolicy) {
    const labelG6 =
      !factory && labelsNeedG6((pull.labels ?? []).map(({ name }) => name));
    const { paths, incomplete } = readPullPaths(
      run,
      repo,
      pull.number,
      !factory && policy.guardedPathsFloor ? REVIEW_GATE_FILE_LIMIT : undefined,
    );
    if (factory) return policy.gatesForPaths(paths, incomplete);
    const defaultBase = pull.base?.ref === PRODUCT.base;
    const rawGates = policy.gatesForPaths(paths, incomplete);
    const isReviewFree = () =>
      reviewFreeGate(run, repo, pull.number, head) &&
      !hasObjectingComments(run, repo, pull, head);
    if (!labelG6 && defaultBase && rawGates.length > 0 && isReviewFree())
      return [];
    const configProof = { checkGuardedConfig, defaultBase };
    if (labelG6)
      return withGuardedFloor(
        productPolicyGates(
          policy,
          paths,
          incomplete,
          head,
          () => false,
          configProof,
        ),
        true,
      );
    const gates = productPolicyGates(
      policy,
      paths,
      incomplete,
      head,
      checkGuarded,
      configProof,
    );
    if (
      gates.length > 0 &&
      rawGates.length === 0 &&
      defaultBase &&
      isReviewFree()
    )
      return [];
    return gates;
  }
  return g6Required(run, repo, pull, head, policy, checkGuarded)
    ? ['g5', 'g6']
    : ['g5'];
}

/** Whether G6 is owed by the labels or the changed paths. A read error throws. */
export function g6Required(
  run: Runner,
  repo: string,
  pull: GatePull,
  head: string,
  policy: CompiledReviewPolicy = REVIEW_POLICY,
  checkGuarded: (files: string[], head?: string) => boolean = guardedPaths,
  checkGuardedConfig: (head?: string) => boolean = guardedConfig,
): boolean {
  const factory = repo.toLowerCase() === FACTORY.repo.toLowerCase();
  if (factory)
    return requiredGates(
      run,
      repo,
      pull,
      head,
      policy,
      checkGuarded,
      checkGuardedConfig,
    ).includes('g6');
  if (labelsNeedG6((pull.labels ?? []).map(({ name }) => name))) return true;
  if (policy.hasExplicitPolicy)
    return requiredGates(
      run,
      repo,
      pull,
      head,
      policy,
      checkGuarded,
      checkGuardedConfig,
    ).includes('g6');
  for (let page = 1; page <= 30; page++) {
    const files = json<{ filename: string; previous_filename?: string }[]>(
      run,
      'gh',
      [
        'api',
        `repos/${repo}/pulls/${pull.number}/files?per_page=100&page=${page}`,
      ],
    );
    const paths = files.flatMap(({ filename, previous_filename }) =>
      previous_filename ? [filename, previous_filename] : [filename],
    );
    if (checkGuarded(paths, head)) return true;
    if (files.length < 100) return false;
  }
  // GitHub caps this list at 3,000 paths. Treat an incomplete list as guarded.
  return true;
}

export const reviewerLogin = (repo: string) =>
  repo === FACTORY.repo ? FACTORY.reviewerLogin : PRODUCT.owner;

/** The gates with a verdict on this very head, from the comments when already read. */
export function answeredGates(
  run: Runner,
  repo: string,
  number: number,
  head: string,
  comments = issueCommentsRest(run, number, repo),
): ReadonlySet<Reviewer> {
  return new Set(
    reviewsOnHead(number, head, reviewerLogin(repo), comments)
      .filter((review) => review.word !== 'WITHDRAWN')
      .map((review) => review.reviewer.toLowerCase() as Reviewer),
  );
}

/**
 * The approvals the product's Review gates carried to this head from an earlier
 * one, each with the head it carries from. An unreadable or absent result
 * carries nothing, which at worst asks a review that was not needed.
 */
export function carriedGates(
  run: Runner,
  repo: string,
  number: number,
  head: string,
): ReadonlyMap<Reviewer, string> {
  if (repo !== PRODUCT.repo) return new Map();
  try {
    const { check_runs: checks } = json<{
      check_runs: {
        id: number;
        head_sha?: string;
        external_id?: string;
        output?: { summary?: string | null };
      }[];
    }>(run, 'gh', [
      'api',
      `repos/${repo}/commits/${head}/check-runs?check_name=${encodeURIComponent(PRODUCT.reviewGates.name)}&app_id=${PRODUCT.reviewGates.appId}&per_page=100`,
    ]);
    const scoped = Boolean(REVIEW_POLICY.policy.carryPaths?.length);
    if (scoped && checks.length >= 100) return new Map();
    const latest = checks
      .filter(
        (check) =>
          check.head_sha === head &&
          (!scoped || check.external_id === String(number)),
      )
      .sort((a, b) => b.id - a.id)[0];
    const carry = reviewCarryOf(head, latest?.output?.summary ?? '');
    return new Map(
      (['g5', 'g6'] as const).flatMap((gate) => {
        const from = carry?.[gate];
        return from === undefined ? [] : [[gate, from] as const];
      }),
    );
  } catch {
    return new Map();
  }
}

/**
 * What the product gate's carry check says of this head, in the factory's
 * words, for the builder's notice: ` Review carry: G5
 * not carried from abcd1234: a file's patch changed (path).` An absent or
 * unreadable check says nothing, so the notice goes out as before. A refusal
 * whose reviewer has since approved the head itself is left out, as
 * `refusedCarries` leaves it out of `crewmill status`: the gate keeps its old
 * carry check once no decision is left.
 */
export function carryNote(
  run: Runner,
  repo: string,
  number: number,
  head: string,
  labels: readonly string[],
): string {
  const name = PRODUCT.reviewGates.carryName;
  if (repo !== PRODUCT.repo || !name) return '';
  try {
    const { check_runs: checks } = json<{
      check_runs: {
        id: number;
        head_sha?: string;
        external_id?: string | null;
        status?: string;
        output?: { summary?: string | null };
      }[];
    }>(run, 'gh', [
      'api',
      `repos/${repo}/commits/${head}/check-runs?check_name=${encodeURIComponent(name)}&app_id=${PRODUCT.reviewGates.appId}&filter=all&per_page=100`,
    ]);
    const latest = checks
      .filter(
        (check) =>
          check.head_sha === head &&
          check.external_id === String(number) &&
          check.status === 'completed',
      )
      .sort((a, b) => b.id - a.id)[0];
    const decision = carryDecisionOf(head, latest?.output?.summary ?? '');
    if (!decision) return '';
    const refused = (['g5', 'g6'] as const).some(
      (reviewer) => decision[reviewer]?.carried === false,
    );
    // Approved on the head the way Review gates counts it: G6 also needs its label.
    const approved = new Set(
      refused
        ? reviewsOnHead(
            number,
            head,
            PRODUCT.owner,
            issueCommentsRest(run, number, repo),
          )
            .filter(
              ({ reviewer, word }) =>
                word === 'APPROVE' &&
                (reviewer === 'G5' || labels.includes(G6_APPROVAL)),
            )
            .map(({ reviewer }) => reviewer.toLowerCase())
        : [],
    );
    const texts = (['g5', 'g6'] as const).flatMap((reviewer) => {
      const outcome = decision[reviewer];
      return !outcome || (!outcome.carried && approved.has(reviewer))
        ? []
        : [carryText(reviewer, outcome)];
    });
    return texts.length ? ` Review carry: ${texts.join('; ')}.` : '';
  } catch {
    return '';
  }
}
