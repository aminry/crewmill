// Which gates a pull request needs on a head, and which of them already stand,
// so one request can ask every gate that still has to answer.
import { issueCommentsRest } from './collectors/github.ts';
import { guardedPaths } from './project-input.ts';
import { FACTORY, G6_APPROVAL, needsG6Review, PRODUCT } from './project.ts';
import {
  carryDecisionOf,
  carryText,
  labelsNeedG6,
  reviewCarryOf,
  reviewsOnHead,
} from './review-facts.ts';
import type { Reviewer } from './review-request.ts';
import { json, type Runner } from './runner.ts';

export interface GatePull {
  number: number;
  labels?: { name?: string }[];
}

/** Whether G6 is owed by the labels or the changed paths. A read error throws. */
export function g6Required(
  run: Runner,
  repo: string,
  pull: GatePull,
  head: string,
): boolean {
  const factory = repo === FACTORY.repo;
  if (!factory && labelsNeedG6((pull.labels ?? []).map(({ name }) => name)))
    return true;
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
    if (factory ? paths.some(needsG6Review) : guardedPaths(paths, head))
      return true;
    if (files.length < 100) return false;
  }
  // GitHub caps this list at 3,000 paths. Treat an incomplete list as guarded.
  return true;
}

export const reviewerLogin = (repo: string) =>
  repo === FACTORY.repo ? FACTORY.reviewerLogin : PRODUCT.owner;

/** The gates with a verdict on this very head. */
export function answeredGates(
  run: Runner,
  repo: string,
  number: number,
  head: string,
): ReadonlySet<Reviewer> {
  return new Set(
    reviewsOnHead(
      number,
      head,
      reviewerLogin(repo),
      issueCommentsRest(run, number, repo),
    )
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
  head: string,
): ReadonlyMap<Reviewer, string> {
  if (repo !== PRODUCT.repo) return new Map();
  try {
    const { check_runs: checks } = json<{
      check_runs: {
        id: number;
        head_sha?: string;
        output?: { summary?: string | null };
      }[];
    }>(run, 'gh', [
      'api',
      `repos/${repo}/commits/${head}/check-runs?check_name=${encodeURIComponent(PRODUCT.reviewGates.name)}&app_id=${PRODUCT.reviewGates.appId}&per_page=100`,
    ]);
    const latest = checks
      .filter((check) => check.head_sha === head)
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
 * words, for the builder's notice (product issue 4869): ` Review carry: G5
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
