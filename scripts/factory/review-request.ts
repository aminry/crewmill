import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { withLock, type LockOptions } from './lock.ts';
import { ensureRoot, type Paths } from './log.ts';
import { repositoryAfterRename } from './legacy-installation.ts';
import { FACTORY, PRODUCT_REPO } from './project.ts';
import {
  checklistText,
  selfCheckMissing,
  selfCheckTemplate,
} from './review-checklist.ts';
import {
  answeredGates,
  carriedGates,
  g6Required,
} from './review-gates-owed.ts';
import type { Findings } from './review-findings.ts';
import { readStoredTier, type StoredTier } from './review-tier.ts';
import { tierForHead } from './review-tier-read.ts';
import { json, type Runner } from './runner.ts';
import { writePrivate } from './seat-state.ts';
import type { FactoryState } from './fold.ts';
import { current } from './state.ts';

export const SHA = /^[0-9a-f]{40}$/;
export const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const WORKSPACE = /^wks_[0-9a-f]+$/;
export const REVIEW_LABEL = 'review';
export const REVIEW_ROLLOUT = 'review-sessions.on';
export const MAX_REVIEWS_PER_ROLE = 6;
export const REVIEW_VERDICT_GRACE = 2 * 60_000;
const MAX_REREVIEW_REASON_BYTES = 500;

function validRereviewReason(reason: unknown): reason is string {
  return (
    typeof reason === 'string' &&
    reason.trim().length > 0 &&
    Buffer.byteLength(reason) <= MAX_REREVIEW_REASON_BYTES
  );
}

export type Reviewer = 'g5' | 'g6';
export interface ReviewTarget {
  repo: string;
  number: number;
  reviewer: Reviewer;
  proofPlan: boolean;
  head: string;
  proofRevision?: string;
  rereviewReason?: string;
  /**
   * The pull request's review tier when this was asked, in shadow mode (issue
   * 4879): the highest it had had by then. It is not part of what makes two
   * requests the same review.
   */
  tier?: StoredTier;
}

export interface ReviewRequest extends ReviewTarget {
  id: string;
  requestedAt: string;
  status: 'queued' | 'starting' | 'active' | 'finished' | 'stale' | 'failed';
  attempts: number;
  workspace?: string;
  agent?: string;
  startedAt?: string;
  /** This reviewer's verdict number on the pull request, set when the session is prompted. */
  round?: number;
  finishedAt?: string;
  archivedAt?: string;
  /** A failed start waits until here, so frequent passes do not repeat its calls. */
  retryAt?: string;
  /** Since when every pass that saw the session found it between turns. */
  settledAt?: string;
  /** When a pass last said it could not reconcile the session. */
  troubleLoggedAt?: string;
  verdict?: {
    word: 'APPROVE' | 'CHANGES' | 'WITHDRAWN';
    id?: number;
    findings?: Findings;
  };
  cost?: { amount: number; model: string; at: string; created: string };
}

/**
 * Whether this review holds one of its role's slots. A recorded verdict frees
 * it at once; a stale or failed review holds it until its session is cleared.
 */
export const occupiesSlot = (row: ReviewRequest) =>
  !row.archivedAt &&
  row.status !== 'finished' &&
  (row.status === 'active' ||
    row.status === 'starting' ||
    row.agent !== undefined);

export type ReviewActivity = Pick<ReviewRequest, keyof ReviewTarget | 'status'>;

/** A request still in progress for this exact final review. */
export function pendingFinalReviews(
  rows: readonly ReviewActivity[],
  repo: string,
  number: number,
  head: string,
): ReadonlySet<Reviewer> {
  return new Set(
    rows
      .filter(
        (row) =>
          row.repo === repo &&
          row.number === number &&
          row.head === head &&
          !row.proofPlan &&
          (row.status === 'queued' ||
            row.status === 'starting' ||
            row.status === 'active'),
      )
      .map(({ reviewer }) => reviewer),
  );
}

/**
 * The heads of a repository whose final G5 has been requested, as
 * `<number> <head>`, unless that review already asked for changes. The queue
 * gate starts on them.
 */
export function finalReviewHeads(paths: Paths, repo: string): Set<string> {
  return new Set(
    readReviews(paths)
      .filter(
        (row) =>
          row.repo === repo &&
          row.reviewer === 'g5' &&
          !row.proofPlan &&
          row.status !== 'stale' &&
          row.verdict?.word !== 'CHANGES' &&
          row.verdict?.word !== 'WITHDRAWN',
      )
      .map(({ number, head }) => `${number} ${head}`),
  );
}

export interface ReviewPull {
  state?: string;
  labels?: { name?: string }[];
  body?: string | null;
  head?: { sha?: string; repo?: { full_name?: string } | null };
  base?: { sha?: string };
  changed_files?: number;
}

export const sameHeadRepo = (
  repo: string,
  pull: ReviewPull | null | undefined,
) => pull?.head?.repo?.full_name === repo;

export const reviewTarget = (review: Pick<ReviewTarget, 'repo' | 'number'>) =>
  `${review.repo}#${review.number}`;

export const sameReview = (a: ReviewTarget, b: ReviewTarget) =>
  a.repo === b.repo &&
  a.number === b.number &&
  a.reviewer === b.reviewer &&
  a.head === b.head &&
  a.proofPlan === b.proofPlan;

export const proofRevision = (body: string | null | undefined) =>
  createHash('sha256')
    .update(body ?? '')
    .digest('hex');

export const currentProofPlan = (review: ReviewTarget, pull: ReviewPull) =>
  !review.proofPlan || review.proofRevision === proofRevision(pull.body);

export const reviewsEnabled = (paths: Pick<Paths, 'root'>) =>
  existsSync(join(paths.root, REVIEW_ROLLOUT));

const reviewsFile = (paths: Paths) => join(paths.root, 'review-sessions.json');

export function readReviews(paths: Paths): ReviewRequest[] {
  let contents: string;
  try {
    contents = readFileSync(reviewsFile(paths), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const rows = JSON.parse(contents) as ReviewRequest[];
  if (
    !Array.isArray(rows) ||
    rows.some(
      (row) =>
        !row ||
        !UUID.test(row.id) ||
        ![FACTORY.repo, PRODUCT_REPO].includes(
          repositoryAfterRename(FACTORY.repo, row.repo),
        ) ||
        !Number.isSafeInteger(row.number) ||
        row.number < 1 ||
        !['g5', 'g6'].includes(row.reviewer) ||
        typeof row.proofPlan !== 'boolean' ||
        (row.proofPlan &&
          (row.reviewer !== 'g5' ||
            !/^[0-9a-f]{64}$/.test(row.proofRevision ?? ''))) ||
        (row.rereviewReason !== undefined &&
          !validRereviewReason(row.rereviewReason)) ||
        !SHA.test(row.head) ||
        !Number.isFinite(Date.parse(row.requestedAt)) ||
        [row.retryAt, row.settledAt, row.troubleLoggedAt].some(
          (time) => time !== undefined && !Number.isFinite(Date.parse(time)),
        ) ||
        !Number.isSafeInteger(row.attempts) ||
        row.attempts < 0 ||
        ![
          'queued',
          'starting',
          'active',
          'finished',
          'stale',
          'failed',
        ].includes(row.status) ||
        (row.workspace !== undefined && !WORKSPACE.test(row.workspace)) ||
        (row.agent !== undefined && !UUID.test(row.agent)),
    )
  )
    throw new Error('Unreadable review session state');
  return rows.map(({ tier, ...row }) => {
    const stored = readStoredTier(tier);
    return {
      ...row,
      repo: repositoryAfterRename(FACTORY.repo, row.repo),
      ...(stored ? { tier: stored } : {}),
    };
  });
}

/**
 * The tier a new request for this head records: the head's own tier from its
 * files and labels, and never below a tier this pull request has had before,
 * on an earlier review row or in the ledger. A tier that cannot be read is the
 * earlier one, or none: a request is never held back by it. An automated
 * pass that must stay quick passes `readFiles` false and relies on the earlier
 * tiers and the labels.
 */
export function requestTier(
  paths: Paths,
  run: Runner,
  repo: string,
  number: number,
  head: string,
  labels: readonly string[],
  readFiles = true,
  state?: FactoryState,
): StoredTier | undefined {
  try {
    const earlier = readReviews(paths)
      .filter((row) => row.repo === repo && row.number === number)
      .map((row) => row.tier);
    if (repo === PRODUCT_REPO)
      earlier.push(
        readStoredTier(
          (state ?? current(paths)).subjects[`pr:${number}`]?.fields.reviewTier,
        ),
      );
    return tierForHead(run, repo, number, head, labels, earlier, readFiles);
  } catch {
    return undefined;
  }
}

/** A dispatch pass can start six sessions in a row: requests and verdicts wait. */
const REVIEW_LOCK_WAIT = 60_000;

/** Serialize requests, launches and verdicts, even across a manual and scheduled tick. */
export function withReviews<T>(
  paths: Paths,
  action: (rows: ReviewRequest[], save: () => void) => T,
  options: LockOptions = { timeoutMs: REVIEW_LOCK_WAIT },
): T {
  ensureRoot(paths);
  return withLock(
    join(paths.root, 'review-sessions.lock'),
    () => {
      const rows = readReviews(paths);
      return action(rows, () =>
        writePrivate(reviewsFile(paths), JSON.stringify(rows) + '\n'),
      );
    },
    options,
  );
}

/**
 * Queue the review each overdue `review-waiting` line of a product PR asks
 * for, and return the lines that are left to notify. The tier comes from the
 * ledger and the labels, with no file read, so a slow product script cannot
 * stretch the watch pass: the collector read this head's files when it was
 * pushed.
 */
export function queueOverdueReviews(
  paths: Paths,
  state: FactoryState,
  lines: readonly string[],
  now: Date,
  err: (text: string) => void,
): string[] {
  // A damaged queue file costs only this queueing: the lines are still
  // returned, so the notices that follow go out, as each line's own catch did.
  let rows: ReviewRequest[] | undefined;
  try {
    rows = readReviews(paths);
  } catch {
    err('crewmill watch: could not queue an overdue review\n');
  }
  return lines.filter((line) => {
    const match =
      /^ACTION review-waiting pr:([1-9]\d{0,9}) (g5|g6):([0-9a-f]{40}) \d+$/.exec(
        line,
      );
    if (!match) return true;
    const [, number, reviewer, head] = match;
    const subject = state.subjects[`pr:${number}`];
    const target: ReviewTarget = {
      repo: PRODUCT_REPO,
      number: Number(number),
      reviewer: reviewer as Reviewer,
      head: head!,
      proofPlan: false,
    };
    // A review already asked for this head stays as it is: nothing to read.
    const asked = rows && standingRequest(rows, target, false) !== undefined;
    if (rows && subject?.fields.foreign_head === false && !asked) {
      try {
        const labels = subject.fields.labels;
        const tier = requestTier(
          paths,
          // Nothing is read: the runner is never called.
          () => ({ code: 1, stdout: '', stderr: 'no reads' }),
          PRODUCT_REPO,
          Number(number),
          head!,
          Array.isArray(labels)
            ? labels.filter(
                (label): label is string => typeof label === 'string',
              )
            : [],
          false,
          state,
        );
        enqueueReview(
          paths,
          {
            repo: PRODUCT_REPO,
            number: Number(number),
            reviewer: reviewer as Reviewer,
            head: head!,
            proofPlan: false,
            ...(tier ? { tier } : {}),
          },
          now,
          false,
        );
      } catch {
        err('crewmill watch: could not queue an overdue review\n');
      }
    }
    return false;
  });
}

/**
 * Whether a plain request for the same review asks a failed one again. A
 * comment it posted counts for its gate and stands, so asking again would only
 * spend another session; a product G6 approval is the exception, because its
 * label is added after the comment and may be missing.
 */
export const failedAsksAgain = (row: ReviewRequest) =>
  !row.verdict?.id ||
  (row.repo === PRODUCT_REPO &&
    row.reviewer === 'g6' &&
    row.verdict.word === 'APPROVE');

const sameRequests = (rows: readonly ReviewRequest[], target: ReviewTarget) =>
  rows.filter(
    (row) =>
      sameReview(row, target) && row.proofRevision === target.proofRevision,
  );

/**
 * The request `enqueueReview` returns for a plain request on this target, if
 * one stands: the latest for the same review and proof plan, unless it failed
 * and a manual request (`retryFailed`) asks it again, archived or not. One rule
 * for the dedup and for every caller that skips work for a review already
 * asked.
 */
export function standingRequest(
  rows: readonly ReviewRequest[],
  target: ReviewTarget,
  retryFailed: boolean,
): ReviewRequest | undefined {
  const last = sameRequests(rows, target).at(-1);
  return last &&
    (!retryFailed || last.status !== 'failed' || !failedAsksAgain(last))
    ? last
    : undefined;
}

/**
 * The reason of a lost re-review that a plain request asks again: the
 * replacement keeps it, so the notice's command needs no `--again`.
 */
export function lostRereviewReason(
  rows: readonly ReviewRequest[],
  target: ReviewTarget,
): string | undefined {
  const last = sameRequests(rows, target).at(-1);
  return last?.status === 'failed' && failedAsksAgain(last)
    ? last.rereviewReason
    : undefined;
}

/**
 * Record a request unless an earlier one for the same review stands.
 *
 * A manual request (`retryFailed`) asks a failed session again, archived or
 * not: the command a lost notice names must queue a review even when cleanup
 * of the failed row has not finished. A retry keeps the reason of the
 * re-review it replaces. `--again` treats a failed row as a review only for a
 * verdict it posted. The automatic callers pass `false` and never retry.
 */
export function enqueueReview(
  paths: Paths,
  target: ReviewTarget,
  now: Date,
  retryFailed = true,
  /** A re-review reason may open the first request on a head whose approval was carried. */
  carried = false,
): ReviewRequest | undefined {
  return withReviews(paths, (rows, save) => {
    const reason = target.rereviewReason;
    let kept: string | undefined;
    if (reason !== undefined) {
      const same = sameRequests(rows, target);
      const reviews = retryFailed
        ? same.filter((row) => row.status !== 'failed' || row.verdict?.id)
        : same;
      const latest = reviews.at(-1);
      if (!latest && !carried) return undefined;
      if (
        latest &&
        ((latest.status !== 'finished' && latest.status !== 'failed') ||
          latest.verdict?.word !== 'CHANGES' ||
          reviews.some((row) => row.rereviewReason === reason))
      )
        return latest;
    } else {
      const standing = standingRequest(rows, target, retryFailed);
      if (standing) return standing;
      kept = lostRereviewReason(rows, target);
    }
    const requested: ReviewRequest = {
      ...target,
      ...(kept !== undefined ? { rereviewReason: kept } : {}),
      id: randomUUID(),
      requestedAt: now.toISOString(),
      status: 'queued',
      attempts: 0,
    };
    rows.push(requested);
    save();
    return requested;
  });
}

export function getReviewPull(
  run: Runner,
  target: Pick<ReviewTarget, 'repo' | 'number'>,
): ReviewPull {
  return json<ReviewPull>(run, 'gh', [
    'api',
    `repos/${target.repo}/pulls/${target.number}`,
  ]);
}

interface RequestDeps {
  paths: Paths;
  run: Runner;
  now: () => Date;
  out: (line: string) => void;
  err: (line: string) => void;
  legacy: (target: ReviewTarget) => number;
}

export function requestReview(args: string[], deps: RequestDeps): number {
  const usage =
    'usage: crewmill review <owner/repo>#<pr> [--as g5|g6] [--head <sha>] [--proof-plan] [--again <reason>] [--checklist]';
  if (args.length === 1 && args[0] === '--help') {
    deps.out(usage);
    return 0;
  }
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        as: { type: 'string' },
        head: { type: 'string' },
        'proof-plan': { type: 'boolean' },
        again: { type: 'string' },
        checklist: { type: 'boolean' },
      },
    });
  } catch {
    deps.err(usage);
    return 2;
  }
  const [target] = parsed.positionals;
  const [name, pr] = target?.split('#') ?? [];
  const repo = [PRODUCT_REPO, FACTORY.repo].find(
    (one) =>
      one.toLowerCase() ===
      repositoryAfterRename(FACTORY.repo, name?.toLowerCase() ?? ''),
  );
  const number = Number(pr);
  const asked = parsed.values.as;
  const expected = parsed.values.head;
  const proofPlan = parsed.values['proof-plan'] ?? false;
  const checklist = parsed.values.checklist ?? false;
  const reason = parsed.values.again?.trim();
  if (
    parsed.positionals.length !== 1 ||
    !repo ||
    target !== `${name}#${number}` ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    (asked !== undefined && asked !== 'g5' && asked !== 'g6') ||
    (proofPlan && asked === 'g6') ||
    (checklist && (proofPlan || reason !== undefined)) ||
    (expected !== undefined && !SHA.test(expected))
  ) {
    deps.err(usage);
    return 2;
  }
  const reviewer: Reviewer | undefined = proofPlan ? 'g5' : asked;

  if (reason !== undefined && !validRereviewReason(reason)) {
    deps.err(
      `crewmill review: --again requires a nonblank reason of at most ${MAX_REREVIEW_REASON_BYTES} bytes`,
    );
    return 2;
  }
  if (reason !== undefined && !reviewer) {
    deps.err('crewmill review: --again needs --as, the gate to ask again');
    return 2;
  }

  try {
    const enabled = reviewsEnabled(deps.paths);
    if (reason !== undefined && !enabled) {
      deps.err('crewmill review: --again requires the review session queue');
      return 1;
    }
    if (!enabled && !reviewer && !checklist) {
      deps.err(
        'crewmill review: without the review session queue, name one gate with --as',
      );
      return 2;
    }
    const pull = getReviewPull(deps.run, { repo, number });
    const head = pull.head?.sha;
    if (!sameHeadRepo(repo, pull)) {
      deps.err(
        'crewmill review: the head must belong to the pull request repository',
      );
      return 1;
    }
    if (
      pull.state !== 'open' ||
      !head ||
      !SHA.test(head) ||
      (expected && expected !== head)
    ) {
      deps.err(
        'crewmill review: the pull request is closed or the requested head has moved',
      );
      return 1;
    }
    // Read once, and only for a request that makes a new row.
    let tier: StoredTier | undefined;
    let tierRead = false;
    const tierOnce = () => {
      if (!tierRead) {
        tierRead = true;
        tier = requestTier(
          deps.paths,
          deps.run,
          repo,
          number,
          head,
          (pull.labels ?? []).flatMap(({ name }) => (name ? [name] : [])),
        );
      }
      return tier;
    };
    const review = (gate: Reviewer, again?: string): ReviewTarget => {
      const target: ReviewTarget = {
        repo,
        number,
        reviewer: gate,
        proofPlan,
        head,
        ...(proofPlan ? { proofRevision: proofRevision(pull.body) } : {}),
        ...(again !== undefined ? { rereviewReason: again } : {}),
      };
      // The legacy path records no row, so it reads nothing, and a request
      // already queued for this head is returned as it is, so it reads nothing
      // either. An explicit re-review makes a new row, so it reads.
      const made =
        enabled &&
        (again !== undefined ||
          !standingRequest(readReviews(deps.paths), target, true));
      const stored = made ? tierOnce() : undefined;
      return stored ? { ...target, tier: stored } : target;
    };
    const report = (row: ReviewRequest) =>
      deps.out(
        `${row.status}: ${row.reviewer.toUpperCase()} ${reviewTarget(row)} at ${head}${proofPlan ? ' (proof plan)' : ''}`,
      );
    // A final review asks every gate the change needs; G5 reviews every change,
    // and asking G6 says the builder knows it is needed.
    const gates = (): Reviewer[] =>
      reviewer === 'g6' ||
      g6Required(deps.run, repo, { number, labels: pull.labels }, head)
        ? ['g5', 'g6']
        : ['g5'];
    if (checklist) {
      deps.out(checklistText(gates(), head));
      return 0;
    }
    if (!enabled) return deps.legacy(review(reviewer!));
    if (proofPlan) {
      const row = enqueueReview(deps.paths, review('g5', reason), deps.now());
      if (!row) return noPrevious(deps);
      report(row);
      return 0;
    }

    const needed = gates();
    const missing = selfCheckMissing(pull.body, needed, head);
    if (missing.length) {
      deps.err(
        [
          `crewmill review: the pull request body needs a self-check for this head before a final review. Missing: ${missing.join(', ')}.`,
          `Run \`crewmill review '${repo}#${number}' --checklist\` for what each item asks, then add:`,
          '',
          selfCheckTemplate(needed, head),
        ].join('\n'),
      );
      return 1;
    }
    // Every read comes before the first request, so none is left half made.
    const others = needed.filter((gate) => gate !== reviewer);
    const answered = others.length
      ? answeredGates(deps.run, repo, number, head)
      : new Set<Reviewer>();
    const carried = carriedGates(deps.run, repo, head);
    // The gate named is asked unless its approval is carried to this head,
    // which `--again` overrides, as does a lost re-review asked again; the
    // others only while they owe.
    if (reviewer) {
      const from = carried.get(reviewer);
      if (
        from !== undefined &&
        reason === undefined &&
        lostRereviewReason(readReviews(deps.paths), {
          repo,
          number,
          reviewer,
          proofPlan,
          head,
        }) === undefined
      ) {
        deps.err(
          `crewmill review: ${reviewer.toUpperCase()} approval is already carried to ${head} from ${from}, so a review would be paid for twice. Check \`crewmill status\` or the Review gates check; to ask anyway, repeat the command with --again '<why the carried approval is not enough>'.`,
        );
        return 1;
      }
      const row = enqueueReview(
        deps.paths,
        review(reviewer, reason),
        deps.now(),
        true,
        from !== undefined,
      );
      if (!row) return noPrevious(deps);
      report(row);
    }
    let asks = reviewer ? 1 : 0;
    for (const gate of others) {
      if (answered.has(gate) || carried.has(gate)) {
        deps.out(
          `${gate.toUpperCase()} ${answered.has(gate) ? 'already has a verdict on' : 'approval is carried to'} ${head}; not asked`,
        );
        continue;
      }
      const row = enqueueReview(deps.paths, review(gate), deps.now());
      if (row) report(row);
      asks += 1;
    }
    if (!asks) deps.out(`No gate owes a verdict on ${head}`);
    return 0;
  } catch {
    deps.err(
      'crewmill review: could not read the pull request or record the request',
    );
    return 1;
  }
}

function noPrevious(deps: RequestDeps): number {
  deps.err(
    'crewmill review: --again requires a previous review of this head and phase',
  );
  return 1;
}
