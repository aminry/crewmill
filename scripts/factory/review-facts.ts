import type { SubjectState } from './fold.ts';
import { parseFindings, type Findings } from './review-findings.ts';
import { foldInCount, releases } from './fold-in-hold.ts';
import {
  G6_APPROVAL,
  PRODUCT,
  REVIEW_COMMENT,
  REVIEW_POLICY,
} from './project.ts';
import type { CompiledReviewPolicy, ReviewGate } from './review-policy.ts';

export interface ReviewComment {
  body: string;
  createdAt?: string;
  author?: string;
  id?: number;
}

export interface ReviewFacts {
  g6Head?: string;
  g5Head?: string;
  g5Verdict?: string;
  g5Text?: string;
}

export interface ReviewCarry {
  head: string;
  g5?: string;
  g6?: string;
}

const REVIEW_FREE_LINE =
  /^review-free: ([a-z][a-z-]{0,39}(?:, [a-z][a-z-]{0,39}){0,19})$/;

/**
 * The review-free class list a passing `Review gates` check reports when a
 * head needs no review (for example `operations` or `docs, operations`).
 * Anything other than that exact bounded single-line marker returns undefined.
 */
export function reviewFreeOf(summary: string): string | undefined {
  const trimmed = summary.trim();
  if (trimmed.length > 500) return undefined;
  const match = REVIEW_FREE_LINE.exec(trimmed);
  return match?.[1];
}

/**
 * Whether a recorded G5 verdict objects to landing (`CHANGES` or `UNKNOWN`),
 * excluding approvals and `WITHDRAWN`.
 */
export function isObjectingG5Verdict(verdict: string | undefined): boolean {
  return (
    verdict !== undefined && verdict !== 'APPROVE' && verdict !== 'WITHDRAWN'
  );
}

/**
 * Whether trusted reviewer comments on a pull request leave an open objecting
 * verdict (latest G5 verdict is `CHANGES`/`UNKNOWN`, latest G6 comment is
 * `g6-changes`, or a `CHANGES` verdict stands on `head`).
 */
export function hasObjectingReview(
  number: number,
  head: string,
  author: string,
  comments: ReviewComment[],
): boolean {
  const trusted = comments.filter((comment) => comment.author === author);
  const facts = reviewFacts(number, trusted);
  if (isObjectingG5Verdict(facts.g5Verdict)) return true;
  let g6Negative: string | undefined;
  for (const { body } of trusted) {
    const g6 = REVIEW_COMMENT.g6.exec(body)?.groups;
    if (g6) g6Negative = g6.negative?.toUpperCase();
  }
  if (g6Negative === 'CHANGES') return true;
  return reviewsOnHead(number, head, author, comments).some(
    ({ word }) => word === 'CHANGES',
  );
}

// Only the judge writes this first line. Its four fields are the PR,
// pinned head and two verdict SHAs (a dash means no carried approval).
export function carryHeader(
  number: number,
  head: string,
  approvals: readonly { reviewer: string; head: string }[],
) {
  const source = (gate: string) => {
    const from = approvals.find(({ reviewer }) => reviewer === gate)?.head;
    return from && SHA.test(from) && from !== head ? from : '-';
  };
  return ['review-carry-v1', number, head, source('G5'), source('G6')].join(
    ' ',
  );
}

/** Call only for a completed, successful check from the pinned App on this PR and head. */
export function carrySummary(
  number: number,
  head: string,
  summary: string | null | undefined,
  legacy: boolean,
): ReviewCarry | undefined {
  if (
    !summary ||
    !SHA.test(head) ||
    !Number.isSafeInteger(number) ||
    number < 1
  )
    return undefined;
  const first = summary.slice(0, 180).split('\n', 1)[0]!;
  if (first.startsWith('review-carry-')) {
    const match =
      /^review-carry-v1 ([1-9][0-9]*) ([a-f0-9]{40}) (-|[a-f0-9]{40}) (-|[a-f0-9]{40})$/.exec(
        first,
      );
    if (
      !match ||
      match[1] !== String(number) ||
      match[2] !== head ||
      match[3] === head ||
      match[4] === head
    )
      return undefined;
    const result: ReviewCarry = { head };
    if (match[3] !== '-') result.g5 = match[3]!;
    if (match[4] !== '-') result.g6 = match[4]!;
    return result.g5 || result.g6 ? result : undefined;
  }
  // Existing product publishers report clean base merges in a fixed block
  // of up to two lines, optionally preceded by the PR/head approval line.
  // Projects opting into path carry must publish the versioned header.
  if (!legacy || summary.length > 256) return undefined;
  const lines = summary.replace(/\n$/, '').split('\n');
  if (lines[0] === 'The reviews #' + number + ' needs approve ' + head + '.')
    lines.shift();
  if (!lines.length || lines.length > 2) return undefined;
  const result: ReviewCarry = { head };
  for (const line of lines) {
    const match = CARRIED_LINE.exec(line);
    if (!match?.[2] || match[2] === head) return undefined;
    const gate = match[1] === 'G5' ? 'g5' : 'g6';
    if (result[gate]) return undefined;
    result[gate] = match[2];
  }
  return result;
}

/**
 * Whether one reviewer's approval of an earlier head carried to a head, as the
 * product gate's carry check says. A refusal keeps
 * only its kind and a plain file path, never the gate's own words, so that no
 * text from a pull request reaches a notice.
 */
export type CarryOutcome =
  | { from: string; carried: true }
  | { from: string; carried: false; code: string; file?: string };

/** The carry check's decisions on one head: the `review_carry` field. */
export interface CarryDecision {
  head: string;
  g5?: CarryOutcome;
  g6?: CarryOutcome;
}

/** The factory's words for each kind of refusal the gate names. */
const CARRY_REASONS: Record<string, string> = {
  files: 'the pull request changes other files',
  status: "a file's status changed",
  patch: "a file's patch changed",
  binary: 'a file without a patch changed its content or mode',
  compare: 'GitHub would not compare the approved head with the base',
  'clean-merge': 'Git did not prove the head a clean merge of the approved one',
};

const SHA = /^[0-9a-f]{40}$/;
const CARRIED_LINE = /^- (G[56]) carried from ([0-9a-f]{40})$/;
const REFUSED_LINE =
  /^- (G[56]) not carried from ([0-9a-f]{40}) \[([a-z][a-z-]{0,19})(?: ((?=[^\s\]]{1,200}\])[A-Za-z0-9_.@+-]+(?:\/[A-Za-z0-9_.@+-]+)*))?\]: /;

/**
 * The decisions a carry check's summary names for this head; undefined when
 * it names none. A reviewer's first line counts, a line naming the head itself
 * is no carry, and anything that does not parse is left out.
 */
export function carryDecisionOf(
  head: string,
  summary: string,
): CarryDecision | undefined {
  if (!SHA.test(head)) return undefined;
  const decision: CarryDecision = { head };
  for (const line of summary.split('\n')) {
    const carried = CARRIED_LINE.exec(line);
    const refused = carried ? null : REFUSED_LINE.exec(line);
    const match = carried ?? refused;
    if (!match || match[2] === head) continue;
    const reviewer = match[1] === 'G5' ? 'g5' : 'g6';
    if (decision[reviewer]) continue;
    decision[reviewer] = carried
      ? { from: match[2]!, carried: true }
      : {
          from: match[2]!,
          carried: false,
          code: match[3]!,
          ...(match[4] ? { file: match[4] } : {}),
        };
  }
  return decision.g5 || decision.g6 ? decision : undefined;
}

/** A `review_carry` field as the fold holds it, if it is one, for this head. */
export function carryDecisionAt(
  value: unknown,
  head: string | null | undefined,
): CarryDecision | undefined {
  if (!value || typeof value !== 'object' || typeof head !== 'string')
    return undefined;
  const decision = value as Partial<CarryDecision>;
  if (decision.head !== head) return undefined;
  const valid = (one: unknown): one is CarryOutcome => {
    if (!one || typeof one !== 'object') return false;
    const outcome = one as Record<string, unknown>;
    if (typeof outcome.from !== 'string' || !SHA.test(outcome.from))
      return false;
    if (outcome.carried === true) return true;
    return (
      outcome.carried === false &&
      typeof outcome.code === 'string' &&
      /^[a-z][a-z-]{0,19}$/.test(outcome.code) &&
      (outcome.file === undefined ||
        (typeof outcome.file === 'string' &&
          /^(?=.{1,200}$)[A-Za-z0-9_.@+-]+(?:\/[A-Za-z0-9_.@+-]+)*$/.test(
            outcome.file,
          )))
    );
  };
  const g5 = valid(decision.g5) ? decision.g5 : undefined;
  const g6 = valid(decision.g6) ? decision.g6 : undefined;
  return g5 || g6
    ? { head, ...(g5 ? { g5 } : {}), ...(g6 ? { g6 } : {}) }
    : undefined;
}

/**
 * One reviewer's carry decision in the factory's words: `G5 carried from
 * abcd1234`, or `G5 not carried from abcd1234: a file's patch changed (path)`.
 */
export function carryText(
  reviewer: 'g5' | 'g6',
  outcome: CarryOutcome,
): string {
  const who = reviewer.toUpperCase();
  const from = outcome.from.slice(0, 8);
  if (outcome.carried) return `${who} carried from ${from}`;
  const reason =
    CARRY_REASONS[outcome.code] ??
    `a difference of kind ${outcome.code}; see the carry check`;
  return `${who} not carried from ${from}: ${reason}${outcome.file ? ` (${outcome.file})` : ''}`;
}

/**
 * The refused carries of this head that still matter, in the factory's words:
 * one per reviewer whose approval of an earlier head did not carry and who has
 * not approved the head itself since.
 */
export function refusedCarries(
  subject: Pick<SubjectState, 'sha' | 'fields'>,
): string[] {
  const decision = carryDecisionAt(subject.fields.review_carry, subject.sha);
  if (!decision) return [];
  return (['g5', 'g6'] as const).flatMap((reviewer) => {
    const outcome = decision[reviewer];
    if (!outcome || outcome.carried) return [];
    // Only an approval of the head clears a refusal, as Review gates counts
    // one: another verdict on the head leaves the earlier approval refused.
    const since =
      reviewer === 'g5'
        ? subject.fields.g5Verdict === 'APPROVE' &&
          subject.fields.g5Head === subject.sha
        : g6Approved(subject);
    return since ? [] : [carryText(reviewer, outcome)];
  });
}

/** The source of a carried approval, while the head and verdict still match. */
export function carriedFrom(
  subject: Pick<SubjectState, 'sha' | 'fields'>,
  reviewer: 'g5' | 'g6',
): string | undefined {
  const fields = subject.fields;
  const carry = fields.reviewCarry as Partial<ReviewCarry> | null | undefined;
  const approved = carry?.[reviewer];
  if (
    carry?.head !== subject.sha ||
    typeof approved !== 'string' ||
    approved === subject.sha ||
    !/^[0-9a-f]{40}$/.test(approved) ||
    fields[reviewer === 'g5' ? 'g5Head' : 'g6Head'] !== approved
  )
    return undefined;
  if (reviewer === 'g5')
    return fields.g5Verdict === 'APPROVE' ? approved : undefined;
  return Array.isArray(fields.labels) && fields.labels.includes(G6_APPROVAL)
    ? approved
    : undefined;
}

/**
 * Whether the labels alone ask for G6: the label the project names, or any in
 * its risk family. One copy of the label half of the rule, for every decider.
 */
export function labelsNeedG6(
  labels: readonly unknown[],
  { riskOnly = false } = {},
): boolean {
  return labels.some(
    (label) =>
      (!riskOnly && label === PRODUCT.labels.needsG6) ||
      (typeof label === 'string' && label.startsWith(PRODUCT.labels.risk)),
  );
}

const GATE_ORDER: readonly ReviewGate[] = ['g5', 'g6'];

/**
 * Validated `reviewGates` collector observation, or null when absent or
 * unreadable. An unknown gate entry fails closed to null.
 */
export function observedReviewGates(value: unknown): ReviewGate[] | null {
  if (!Array.isArray(value)) return null;
  const set = new Set<ReviewGate>();
  for (const item of value) {
    if (item !== 'g5' && item !== 'g6') return null;
    set.add(item);
  }
  return GATE_ORDER.filter((gate) => set.has(gate));
}

/**
 * Whether a pull request needs G5 under the active review policy. Under the
 * legacy default (no explicit `review.policy`), G5 is always required. Under an
 * explicit policy, returns `false` when G5 is absent from `default` or omitted
 * by the observed `reviewGates`, `true` when required, and `null` when paths
 * are unread and `g5` is conditional.
 */
export function g5Needed(
  subject: Pick<SubjectState, 'fields'>,
  policy: CompiledReviewPolicy = REVIEW_POLICY,
): boolean | null {
  if (!policy.hasExplicitPolicy) return true;
  if (!policy.gateInDefault('g5')) return false;
  const observed = observedReviewGates(subject.fields.reviewGates);
  if (observed !== null) return observed.includes('g5');
  if (policy.gateNeeded('g5') === undefined) return true;
  return null;
}

/**
 * Whether a pull request needs G6: the labels, `reviewGates` (under an explicit
 * `review.policy`), or `reviewGuarded`, which the collector sets from the
 * project's path rule and file limit. An attempted but incomplete path read
 * also requires G6 when `g6` is in `default`. `null` means there has been no
 * path read on this head.
 */
export function g6Needed(
  subject: Pick<SubjectState, 'fields'>,
  policy: CompiledReviewPolicy = REVIEW_POLICY,
): boolean | null {
  const labels = Array.isArray(subject.fields.labels)
    ? subject.fields.labels
    : [];
  if (labelsNeedG6(labels)) return true;
  if (policy.hasExplicitPolicy) {
    if (!policy.gateInDefault('g6') && !policy.guardedPathsFloor) return false;
    const observed = observedReviewGates(subject.fields.reviewGates);
    if (observed !== null) return observed.includes('g6');
    if (policy.gateNeeded('g6') === undefined) return true;
    return subject.fields.reviewGuarded === true ? true : null;
  }
  if (subject.fields.reviewGuarded === true) return true;
  return subject.fields.reviewGuarded === false ? false : null;
}

/**
 * G5 is needed and is still owed on this head: it has not approved it (here or
 * by a carried approval) and has not already answered CHANGES on it.
 */
export function g5Missing(
  subject: Pick<SubjectState, 'sha' | 'fields'>,
  policy: CompiledReviewPolicy = REVIEW_POLICY,
): boolean {
  const rejected =
    currentHeadReviews(subject).some(
      ({ reviewer, word }) => reviewer === 'G5' && word === 'CHANGES',
    ) ||
    (!Array.isArray(subject.fields.headReviews) &&
      subject.fields.g5Verdict === 'CHANGES' &&
      (!subject.sha || subject.fields.g5Head === subject.sha));
  return (
    g5Needed(subject, policy) === true && !g5Approved(subject) && !rejected
  );
}

/**
 * G6 is needed and is still owed on this head: it has not approved it the way
 * `Review gates` counts an approval (the comment and the `g6-approved` label,
 * here or by a carried approval), and has not already answered CHANGES on it.
 */
export function g6Missing(
  subject: Pick<SubjectState, 'sha' | 'fields'>,
  policy: CompiledReviewPolicy = REVIEW_POLICY,
): boolean {
  const rejected = currentHeadReviews(subject).some(
    ({ reviewer, word }) => reviewer === 'G6' && word === 'CHANGES',
  );
  return (
    g6Needed(subject, policy) === true &&
    !g6Approved(subject) &&
    !carriedFrom(subject, 'g6') &&
    !rejected
  );
}

/**
 * Every review gate required for this head under the active policy is
 * satisfied. Under an explicit `review.policy`, unread paths fail closed: a
 * gate whose requirement is `null` still requires approval so an unread PR is
 * not marked approved prematurely.
 */
export function gatesApproved(
  subject: Pick<SubjectState, 'sha' | 'fields'>,
  policy: CompiledReviewPolicy = REVIEW_POLICY,
): boolean {
  const g5Ok = g5Approved(subject);
  const g6Ok = g6Approved(subject) || Boolean(carriedFrom(subject, 'g6'));
  const needG5 = g5Needed(subject, policy);
  const needG6 = g6Needed(subject, policy);
  if (!policy.hasExplicitPolicy) return g5Ok && (needG6 !== true || g6Ok);
  return (needG5 === false || g5Ok) && (needG6 === false || g6Ok);
}

/**
 * G6 approved this very head the way `Review gates` counts it: a valid head,
 * the `g6-approved` comment for it, and the `g6-approved` label.
 */
export function g6Approved(
  subject: Pick<SubjectState, 'sha' | 'fields'>,
): boolean {
  const labels = Array.isArray(subject.fields.labels)
    ? subject.fields.labels
    : [];
  return (
    typeof subject.sha === 'string' &&
    /^[0-9a-f]{40}$/.test(subject.sha) &&
    subject.fields.g6Head === subject.sha &&
    labels.includes(G6_APPROVAL)
  );
}

export function g5Approved(
  subject: Pick<SubjectState, 'sha' | 'fields'>,
): boolean {
  return (
    subject.fields.g5Verdict === 'APPROVE' &&
    (!subject.sha ||
      subject.fields.g5Head === subject.sha ||
      Boolean(carriedFrom(subject, 'g5')))
  );
}

function g5Review(number: number, body: string) {
  const match = REVIEW_COMMENT.g5.exec(body);
  const head = match?.groups?.sha;
  if (!match || !head || Number(match.groups?.number) !== number) return;
  const after = body.slice(match.index + match[0].length);
  return {
    head,
    word: REVIEW_COMMENT.g5Verdict.exec(after)?.[1] ?? 'UNKNOWN',
    text: /\*\*([^*]+)\*\*/.exec(after)?.[1]?.trim().slice(0, 300),
  };
}

/** The latest G6 approval, if still in force, and G5 verdict among the comments. */
export function reviewFacts(
  number: number,
  comments: ReviewComment[],
): ReviewFacts {
  const facts: ReviewFacts = {};
  for (const { body } of comments) {
    const g6 = REVIEW_COMMENT.g6.exec(body)?.groups;
    if (g6 && !g6.negative) facts.g6Head = g6.sha;
    else if (g6) delete facts.g6Head;
    const g5 = g5Review(number, body);
    if (g5) {
      facts.g5Head = g5.head;
      facts.g5Verdict = g5.word;
      if (g5.text) facts.g5Text = g5.text;
      else delete facts.g5Text;
    }
  }
  return facts;
}

export interface HeadReview {
  head: string;
  reviewer: 'G5' | 'G6';
  word: 'APPROVE' | 'CHANGES' | 'WITHDRAWN';
  at: string;
  id: number;
  /** The reviewer's finding counts, on a verdict that carries them. */
  findings?: Findings;
  /** How many of its findings are `[fold-in]` items, when any (fold-in-hold.ts). */
  foldIns?: number;
  /** Set when the lead released this head after this verdict, deferring its fold-ins. */
  foldInsDeferred?: true;
}

/** Display the latest trusted comment per reviewer on this head only. */
export function reviewsOnHead(
  number: number,
  head: string,
  author: string,
  comments: ReviewComment[],
): HeadReview[] {
  const latest = new Map<HeadReview['reviewer'], HeadReview>();
  for (const comment of comments) {
    if (comment.author !== author) continue;
    // A release defers only the fold-ins the lead saw: those of the verdicts
    // posted before it, not of a later one.
    if (releases(comment.body, head)) {
      for (const [gate, review] of latest)
        if (review.foldIns)
          latest.set(gate, { ...review, foldInsDeferred: true });
      continue;
    }
    const g5 = g5Review(number, comment.body);
    const g6 = REVIEW_COMMENT.g6.exec(comment.body)?.groups;
    const reviewer = g5?.head === head ? 'G5' : g6?.sha === head ? 'G6' : null;
    if (!reviewer) continue;
    const word =
      reviewer === 'G5' ? g5?.word : (g6?.negative?.toUpperCase() ?? 'APPROVE');
    const at = Date.parse(comment.createdAt ?? '');
    const { id } = comment;
    if (
      (word !== 'APPROVE' && word !== 'CHANGES' && word !== 'WITHDRAWN') ||
      !Number.isFinite(at) ||
      id === undefined ||
      !Number.isSafeInteger(id) ||
      id < 1
    ) {
      latest.delete(reviewer);
      continue;
    }
    const findings = parseFindings(comment.body);
    const foldIns = foldInCount(comment.body);
    latest.set(reviewer, {
      head,
      reviewer,
      word,
      at: new Date(at).toISOString(),
      id,
      ...(findings ? { findings } : {}),
      ...(foldIns ? { foldIns } : {}),
    });
  }
  return [...latest.values()].sort((a, b) =>
    a.reviewer.localeCompare(b.reviewer),
  );
}

export function currentHeadReviews(
  pull: Pick<SubjectState, 'sha' | 'fields'>,
): HeadReview[] {
  const reviews = pull.fields.headReviews;
  if (!pull.sha || !Array.isArray(reviews)) return [];
  return reviews.filter((value: unknown): value is HeadReview => {
    if (!value || typeof value !== 'object') return false;
    const { head, reviewer, word, at, id } = value as Partial<HeadReview>;
    return (
      head === pull.sha &&
      (reviewer === 'G5' || reviewer === 'G6') &&
      (word === 'APPROVE' || word === 'CHANGES' || word === 'WITHDRAWN') &&
      typeof at === 'string' &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(at) &&
      Number.isFinite(Date.parse(at)) &&
      typeof id === 'number' &&
      Number.isSafeInteger(id) &&
      id > 0
    );
  });
}
