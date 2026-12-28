// A worker publishes samples. Range and model changes, including All projects,
// always reduce the original samples so small projects get their actual weight.
import { namesIssue } from '../../claims.ts';
import type { FactoryState, SubjectState } from '../../fold.ts';
import { readTail, type Paths } from '../../log.ts';
import { readAllReviews, type ReviewRequest } from '../../review-request.ts';
import {
  claimsFromLog,
  coveredFrom,
  firstClaim,
  landedAt,
  productPulls,
  previousLanding,
  roundOf,
  taskGroups,
  shortSession,
  type Claim,
} from '../../task-cost-report.ts';
import { readTaskCosts, type CostBook } from '../../task-runner.ts';
import { validRepository } from './timeline.ts';
import type { completedChecks } from '../../collectors/github.ts';

export { analytics, analyticsWindow, retryLabel } from '../ui/analytics.ts';
interface Target {
  project: string;
  repo: string;
  kind: 'pr';
  number: number;
}
export interface Landing extends Target {
  at: string;
  model: string;
  claim: string | null;
  leadMs: number | null;
  rounds: number | null;
  usd: number | null;
}
type Job = ReturnType<typeof completedChecks>['jobs'][number] & { url: string };
interface Check extends Target {
  head: string;
  workflow: string;
  job: string;
  first: Job;
  retry: Job | null;
}
export interface AnalyticsSnapshot {
  project: string;
  repo: string;
  asOf: string;
  reviewsFrom: string | null;
  costsFrom: string | null;
  checksFrom: string | null;
  landings: Landing[];
  checks: Check[];
}

interface Inputs {
  project: string;
  repo: string;
  now: Date;
  state: FactoryState;
  book: Pick<CostBook, 'finished'>;
  claims: readonly Claim[];
  reviews: readonly ReviewRequest[];
  events: readonly { text: string }[];
  /** Earliest instant with complete review records, if history was truncated. */
  reviewsFrom?: string;
}

function checkHistory({ events, repo, project, now }: Inputs) {
  const checks = new Map<string, Check>();
  let start = Infinity;
  for (const { text } of events) {
    if (!text.includes('"ciChecks"')) continue;
    let event: {
      by?: string;
      op?: string;
      subject?: string;
      ts?: string;
      fields?: { ciChecks?: ReturnType<typeof completedChecks> };
    };
    try {
      event = JSON.parse(text) as typeof event;
    } catch {
      continue;
    }
    const number = Number(/^pr:([1-9]\d*)$/.exec(event?.subject ?? '')?.[1]);
    const data = event?.fields?.ciChecks;
    const seen = Date.parse(event?.ts ?? '');
    if (
      event?.by !== 'collector:github' ||
      event.op !== 'set' ||
      !number ||
      typeof event.ts !== 'string' ||
      typeof data?.head !== 'string' ||
      !data.head ||
      !Array.isArray(data.jobs) ||
      !(seen <= now.getTime())
    )
      continue;
    start = Math.min(start, seen);
    for (const item of data.jobs) {
      if (
        typeof item?.workflow !== 'string' ||
        !item.workflow ||
        typeof item.job !== 'string' ||
        !item.job ||
        typeof item.result !== 'string' ||
        !item.result ||
        !Number.isSafeInteger(item.run) ||
        item.run < 1 ||
        (item.id !== undefined &&
          (!Number.isSafeInteger(item.id) || item.id < 1)) ||
        typeof item.at !== 'string' ||
        !(Date.parse(item.at) <= now.getTime()) ||
        !validRepository(repo)
      )
        continue;
      const url =
        'https://github.com/' +
        repo +
        '/actions/runs/' +
        item.run +
        (Number.isSafeInteger(item.id) ? '/job/' + item.id : '');
      const job: Job = {
        at: item.at,
        job: item.job,
        workflow: item.workflow,
        workflowId: item.workflowId,
        run: item.run,
        id: item.id,
        result: item.result,
        url,
      };
      const key = JSON.stringify([
        number,
        data.head,
        job.workflowId ?? job.workflow,
        job.job,
      ]);
      const check = checks.get(key);
      if (!check) {
        checks.set(key, {
          project,
          repo,
          kind: 'pr',
          number,
          head: data.head,
          workflow: job.workflow,
          job: job.job,
          first: job,
          retry: null,
        });
        continue;
      }
      // A rerun can keep its workflow run ID. Job completion orders attempts.
      if (Date.parse(job.at) < Date.parse(check.first.at)) {
        if (check.first.result === 'SUCCESS') check.retry = check.first;
        check.first = job;
      } else if (
        job.result === 'SUCCESS' &&
        Date.parse(job.at) > Date.parse(check.first.at) &&
        (!check.retry || Date.parse(job.at) < Date.parse(check.retry.at))
      )
        check.retry = job;
    }
  }
  for (const check of checks.values())
    if (
      !['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ERROR'].includes(
        check.first.result,
      )
    )
      check.retry = null;
  return {
    checks: [...checks.values()],
    checksFrom: Number.isFinite(start) ? new Date(start).toISOString() : null,
  };
}

// An owner wins over closing references, then a plan or issue reference.
// Never break ties by the insertion order of the cost book.
function builders(
  state: FactoryState,
  book: Inputs['book'],
  claims: Inputs['claims'],
) {
  const groups = taskGroups(book, claims);
  const tasks = [...groups.values()];
  const byId = new Map<string, (typeof tasks)[number]>();
  for (const group of groups.values())
    for (const id of group.sessions) byId.set(id, group);
  return (pull: SubjectState, at: number) => {
    const owner = pull.fields.owner;
    if (typeof owner === 'string' && owner) {
      const exact = byId.get(owner);
      if (exact) return exact;
      if (owner.length < 8) return undefined;
      const matches = new Set(
        [...byId]
          .filter(([id]) => id.startsWith(owner))
          .map(([, group]) => group),
      );
      return matches.size === 1 ? [...matches][0] : undefined;
    }
    const candidates = tasks.filter(
      ({ issue, start }) =>
        issue &&
        start <= at &&
        namesIssue(
          pull,
          issue,
          state.subjects['issue:' + issue]?.fields.plan_id,
        ),
    );
    const closed = candidates.filter(({ issue }) =>
      [pull.fields.closes, pull.fields.fixedIssues].some(
        (list) => Array.isArray(list) && list.map(String).includes(issue!),
      ),
    );
    const matches = closed.length ? closed : candidates;
    return matches.length === 1 ? matches[0]! : undefined;
  };
}

export function analyticsSnapshot(inputs: Inputs): AnalyticsSnapshot {
  const { project, repo, now, state, book, claims, reviews } = inputs;
  const costsFrom = coveredFrom(book);
  const find = builders(state, book, claims);
  const byPull = new Map<number, ReviewRequest[]>();
  for (const review of reviews) {
    if (
      review.repo !== repo ||
      !(Date.parse(review.requestedAt) <= now.getTime())
    )
      continue;
    const group = byPull.get(review.number) ?? [];
    group.push(review);
    byPull.set(review.number, group);
  }
  const pulls = productPulls(state);
  const rows = [];
  const used = new Map<string, Set<number>>();
  const recorded = new Set(Object.keys(book.finished).map(shortSession));
  for (const [number, pull] of pulls) {
    const at = landedAt(pull);
    if (!at || Date.parse(at) > now.getTime()) continue;
    const task = find(pull, Date.parse(at));
    const sessions = task?.costs ?? [];
    const own = byPull.get(number) ?? [];
    const started = own.filter((r) => r.agent && !r.unstarted);
    for (const id of [
      ...sessions.map(([id]) => id),
      ...started.map((r) => r.agent!),
    ]) {
      const numbers = used.get(id) ?? new Set<number>();
      numbers.add(number);
      used.set(id, numbers);
    }
    rows.push({ number, pull, at, sessions, own, started, start: task?.start });
  }
  const landings = rows.map(
    ({ number, pull, at, sessions, own, started, start }): Landing => {
      const ids = sessions.map(([id]) => id);
      const issue = sessions[0]?.[1].issue ?? null;
      const previous =
        issue && start !== undefined
          ? previousLanding(state, pulls.values(), issue, start)
          : -Infinity;
      const linked = claims.filter(
        (c) =>
          c.issue === issue &&
          Date.parse(c.at) > previous &&
          Date.parse(c.at) <= Date.parse(at),
      );
      // Claims can outlive the cost record. An exact owner prefix can still
      // supply a lead time when the model and price have been lost.
      const owner = pull.fields.owner;
      const matches =
        !ids.length && typeof owner === 'string' && owner.length >= 8
          ? claims.filter(
              (c) =>
                c.by.split(':')[1] === shortSession(owner) &&
                Date.parse(c.at) <= Date.parse(at),
            )
          : [];
      const orphanIssues = new Set(matches.map((c) => c.issue));
      const known = firstClaim(issue, ids, linked);
      const partial = linked.some(
        (c) =>
          !recorded.has(c.by.split(':')[1] ?? '') &&
          Date.parse(c.at) < Date.parse(known ?? ''),
      );
      const claim = partial
        ? null
        : (known ??
          (!ids.length && orphanIssues.size === 1
            ? firstClaim(matches[0]!.issue, [String(owner)], matches)
            : null));
      const missing = linked.some(
        (c) => !recorded.has(c.by.split(':')[1] ?? ''),
      );
      const models = new Set(
        sessions.map(([, cost]) => cost.model?.trim() || null),
      );
      const model =
        missing || models.has(null) || !models.size
          ? 'unknown'
          : models.size > 1
            ? 'mixed'
            : [...models][0]!;
      const complete =
        !inputs.reviewsFrom ||
        (!!claim && Date.parse(claim) >= Date.parse(inputs.reviewsFrom));
      const rounds = new Set<string>();
      const agentRounds = new Map<string, number>();
      for (const request of own) {
        const pair = request.reviewer + ':' + request.agent;
        const round =
          request.round ??
          (request.agent ? agentRounds.get(pair) : undefined) ??
          roundOf(request, own);
        if (request.agent) agentRounds.set(pair, round);
        rounds.add(
          request.reviewer + ':' + (request.proofPlan ? 'plan' : round),
        );
      }
      const prices = new Map<string, number>();
      let priced =
        complete &&
        !!sessions.length &&
        !missing &&
        (!costsFrom || (!!claim && Date.parse(claim) >= Date.parse(costsFrom)));
      function add(id: string, amount: number | null | undefined) {
        if (
          used.get(id)?.size !== 1 ||
          typeof amount !== 'number' ||
          !Number.isFinite(amount) ||
          amount < 0 ||
          (prices.has(id) && prices.get(id) !== amount)
        )
          priced = false;
        else prices.set(id, amount);
      }
      for (const [id, cost] of sessions)
        add(id, cost.unpricedRequests ? null : cost.cost);
      for (const review of started) add(review.agent!, review.cost?.amount);
      if (own.some((r) => !r.agent && !r.unstarted && r.startedAt))
        priced = false;
      return {
        project,
        repo,
        kind: 'pr',
        number,
        at,
        model,
        claim,
        leadMs: claim ? Date.parse(at) - Date.parse(claim) : null,
        rounds: complete ? rounds.size : null,
        usd: priced ? [...prices.values()].reduce((a, b) => a + b, 0) : null,
      };
    },
  );
  return {
    project,
    repo,
    asOf: now.toISOString(),
    reviewsFrom: inputs.reviewsFrom ?? null,
    costsFrom,
    landings,
    ...checkHistory(inputs),
  };
}

export function readAnalytics(
  paths: Paths,
  state: FactoryState,
  project: string,
  repo: string,
  now: Date,
) {
  const lines = readTail(paths, 0).lines;
  const book = readTaskCosts(paths.root);
  const { line, cut } = state.boundary ?? {};
  let events = lines;
  if (line && cut) {
    const boundary = Date.parse(cut);
    events = lines.filter(({ text }, index) => {
      if (index + 1 >= line) return true;
      if (!text.includes('"claimed_at"') && !text.includes('"ciChecks"'))
        return false;
      try {
        return Date.parse(JSON.parse(text)?.ts) > boundary;
      } catch {
        return false;
      }
    });
    book.finished = Object.fromEntries(
      Object.entries(book.finished).filter(([, cost]) => cost.at > cut),
    );
  }
  return analyticsSnapshot({
    project,
    repo,
    now,
    state,
    events,
    book,
    claims: claimsFromLog(events),
    reviews: readAllReviews(paths),
  });
}
