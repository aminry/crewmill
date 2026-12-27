import { reportingState, belongsToProduct, type FactoryState } from './fold.ts';
import { readTail, type Paths } from './log.ts';
import { PRODUCT_REPO, REVIEW_ROLES } from './project.ts';
import {
  readAllReviews,
  SHA,
  type ReviewRequest,
  type Reviewer,
} from './review-request.ts';
import { readStoredTier, TIER_NAMES, type ReviewTier } from './review-tier.ts';
import type { FactoryEvent } from './schema.ts';

const group = (reviewer: Reviewer) => REVIEW_ROLES[reviewer].label;
const reviewers = ['g5', 'g6'] as const;
const BASELINE = '2026-12-11';

interface CostPeriod {
  start: string;
  end: string;
  dollars: number;
  landed: number;
}

interface TimedReview {
  reviewer: Reviewer;
  at: string;
  minutes: number;
}

/** The same collector-observed ready-to-approval interval before and after rollout. */
export function observedReviewWait(
  lines: readonly { text: string }[],
  inventory?: FactoryState['inventory'],
  identity?: number,
): TimedReview[] {
  const pulls = new Map<
    string,
    {
      head?: string;
      ready?: string;
      g5Head?: string;
      g6Head?: string;
      g5Verdict?: string;
    }
  >();
  const seen = new Set<string>();
  const waits: TimedReview[] = [];
  for (const { text } of lines) {
    let event: FactoryEvent;
    try {
      event = JSON.parse(text) as FactoryEvent;
    } catch {
      continue;
    }
    if (
      event?.by !== 'collector:github' ||
      !/^pr:[1-9]\d*$/.test(event.subject)
    )
      continue;
    if (!belongsToProduct(event, inventory, undefined, identity, true))
      continue;
    const pull = pulls.get(event.subject) ?? {};
    if (event.sha && event.sha !== pull.head) {
      pull.head = event.sha;
      delete pull.ready;
      delete pull.g5Head;
      delete pull.g6Head;
      delete pull.g5Verdict;
    }
    const fields = event.fields ?? {};
    for (const key of ['g5Head', 'g6Head', 'g5Verdict'] as const) {
      if (Object.hasOwn(fields, key))
        pull[key] = typeof fields[key] === 'string' ? fields[key] : undefined;
    }
    if (Object.hasOwn(fields, 'reviewReadyAt'))
      pull.ready =
        typeof fields.reviewReadyAt === 'string'
          ? fields.reviewReadyAt
          : undefined;
    pulls.set(event.subject, pull);
    if (!pull.head || !SHA.test(pull.head)) continue;
    for (const reviewer of reviewers) {
      const approved =
        reviewer === 'g5'
          ? pull.g5Head === pull.head && pull.g5Verdict === 'APPROVE'
          : pull.g6Head === pull.head;
      const key = `${event.subject}:${pull.head}:${reviewer}`;
      if (!approved || seen.has(key)) continue;
      seen.add(key);
      const minutes =
        (Date.parse(event.ts) - Date.parse(pull.ready ?? '')) / 60_000;
      if (Number.isFinite(minutes) && minutes > 0)
        waits.push({ reviewer, at: event.ts, minutes });
    }
  }
  return waits;
}

const median = (values: number[]) => {
  const sorted = values.sort((a, b) => a - b);
  const upper = sorted[Math.floor(sorted.length / 2)];
  if (upper === undefined) return 'unavailable (n=0)';
  const value =
    sorted.length % 2 ? upper : (upper + sorted[sorted.length / 2 - 1]!) / 2;
  return `${value.toFixed(1)} min (n=${sorted.length})`;
};

/**
 * Review sessions and landed pull requests by review tier (shadow
 * mode). A session's tier is the one its request recorded; a landed pull
 * request's is the highest its head ever had, from the ledger.
 */
export function reviewTierTable(
  requests: readonly ReviewRequest[],
  state: FactoryState | undefined,
  start: string,
  end: string,
): string[] {
  const inside = (at: string | null | undefined) =>
    typeof at === 'string' &&
    at.slice(0, 10) >= start &&
    at.slice(0, 10) <= end;
  type Key = ReviewTier | 'none';
  const keys: Key[] = [3, 2, 1, 'none'];
  const rows = new Map<
    Key,
    { g5: number; g6: number; costed: number; dollars: number; landed: number }
  >(
    keys.map((key) => [
      key,
      { g5: 0, g6: 0, costed: 0, dollars: 0, landed: 0 },
    ]),
  );
  for (const request of requests) {
    if (
      request.repo !== PRODUCT_REPO ||
      !request.agent ||
      !inside(request.startedAt)
    )
      continue;
    const row = rows.get(request.tier?.tier ?? 'none')!;
    row[request.reviewer] += 1;
    if (request.cost) {
      row.costed += 1;
      row.dollars += request.cost.amount;
    }
  }
  for (const subject of Object.values(
    state ? reportingState(state).subjects : {},
  )) {
    if (subject.kind !== 'pr' || subject.state !== 'landed') continue;
    const landedAt = subject.fields.landed_at;
    if (!inside(typeof landedAt === 'string' ? landedAt : subject.since))
      continue;
    rows.get(readStoredTier(subject.fields.reviewTier)?.tier ?? 'none')!
      .landed++;
  }
  const lines = [
    '',
    '## Review sessions by tier (shadow mode)',
    '',
    '| Tier | G5 sessions | G6 sessions | Sessions with a measured cost | Measured cost | Landed product PRs | Measured cost per landed PR |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const key of keys) {
    const row = rows.get(key)!;
    const label =
      key === 'none' ? 'not classified' : `${key} ${TIER_NAMES[key]}`;
    const money = (amount: number) =>
      amount > 0 ? `$${amount.toFixed(2)}` : 'unavailable';
    lines.push(
      `| ${label} | ${row.g5} | ${row.g6} | ${row.costed} | ${money(row.dollars)} | ${row.landed} | ${row.landed ? money(row.dollars / row.landed) : 'unavailable'} |`,
    );
  }
  lines.push(
    '',
    "Product PR reviews only (the factory repository's own are left out). A session is counted under the tier its request recorded, by the day it started; a landed pull request under the highest tier any of its heads had. Nothing here changes which reviews a pull request gets.",
  );
  return lines;
}

export function reviewCostSummary(
  paths: Paths,
  reports: {
    day: string;
    landed: number;
    rows: { role: string; dollars: number; estimated: number }[];
  }[],
  start: string,
  end: string,
  state?: FactoryState,
) {
  if (state) state = reportingState(state);
  const waits = observedReviewWait(
    readTail(paths, 0).lines,
    state?.inventory,
    state?.repositoryId,
  );
  // Only sessions started from `start` on are counted, and a row retires
  // after it starts, so the archive is read from then.
  const since = new Date(`${start}T00:00:00.000Z`);
  const requests = readAllReviews(
    paths,
    Number.isFinite(since.getTime()) ? { since } : {},
  );
  const between = (at: string, from: string, through: string) => {
    const day = at.slice(0, 10);
    return day >= from && day <= through;
  };
  const period = (from: string, through: string): CostPeriod => {
    const days = reports.filter((report) => between(report.day, from, through));
    return {
      start: from,
      end: through,
      dollars: days.reduce(
        (sum, day) =>
          sum +
          day.rows
            .filter((row) => reviewers.some((role) => group(role) === row.role))
            .reduce((total, row) => total + row.dollars + row.estimated, 0),
        0,
      ),
      landed: days.reduce((sum, day) => sum + day.landed, 0),
    };
  };
  const lines = [
    '# Review cost and wait',
    '',
    '| UTC period | Review cost | Landed product PRs | Review cost per landed PR | G5 median ready-to-approval | G6 median ready-to-approval |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const window of [period(BASELINE, BASELINE), period(start, end)]) {
    const dollars =
      window.dollars > 0 ? `$${window.dollars.toFixed(2)}` : 'unavailable';
    const per =
      window.landed && window.dollars > 0
        ? `$${(window.dollars / window.landed).toFixed(2)}`
        : 'unavailable';
    const observed = reviewers.map((reviewer) =>
      median(
        waits
          .filter(
            (one) =>
              one.reviewer === reviewer &&
              between(one.at, window.start, window.end),
          )
          .map((one) => one.minutes),
      ),
    );
    lines.push(
      `| ${window.start}${window.start === window.end ? '' : ` to ${window.end}`} | ${dollars} | ${window.landed} | ${per} | ${observed.join(' | ')} |`,
    );
  }
  lines.push(
    '',
    'Cost includes both reviewer roles using measured Paseo dollars and available list-price estimates. The denominator is product PRs landed during the same UTC dates.',
  );
  lines.push(
    'Ready-to-approval measures exact-head product PR approvals observed after the GitHub collector recorded a ready time. Draft reviews, heads already approved when first observed, and requests with missing observations are outside that sample.',
  );
  for (const reviewer of reviewers) {
    const samples = requests.flatMap((request) => {
      if (
        request.reviewer !== reviewer ||
        !request.startedAt ||
        !request.agent ||
        !between(request.startedAt, start, end)
      )
        return [];
      const minutes =
        (Date.parse(request.startedAt) - Date.parse(request.requestedAt)) /
        60_000;
      return Number.isFinite(minutes) && minutes >= 0 ? [minutes] : [];
    });
    lines.push(
      `${reviewer.toUpperCase()} median request-to-launch after cutover: ${median(samples)}.`,
    );
  }
  lines.push(...reviewTierTable(requests, state, start, end));
  return lines.join('\n') + '\n';
}

export { BASELINE };
