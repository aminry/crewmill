import { reportingState, belongsToProduct, type FactoryState } from './fold.ts';
import { readTail, type Paths } from './log.ts';
import { readTaskCosts } from './task-runner.ts';

export function routingLabel(value: unknown) {
  return typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= 500
    ? value
    : null;
}

export function routingSession(
  account: string | null,
  effort: string | undefined,
  createdAt: string,
  end: number,
) {
  const created = Date.parse(createdAt);
  return {
    account: routingLabel(account),
    effort: routingLabel(effort),
    startedAt: created <= end ? createdAt : new Date(end).toISOString(),
  };
}

export function routingFacts(
  paths: Paths,
  state: FactoryState,
  issue: string | null,
  id: string,
  slot: string,
  start: number,
  end: number,
) {
  state = reportingState(state);
  const task = issue ? state.subjects['issue:' + issue]?.fields : undefined;
  // Collector observations are deltas. Replay context even before the session.
  const pulls = new Map<
    string,
    {
      owner?: unknown;
      g5Verdict?: unknown;
      foreign?: unknown;
      sha?: string;
      closes: boolean;
      fixed: boolean;
    }
  >();
  const heads = {
    g5: new Set<string>(),
    g6: new Set<string>(),
    ci: new Set<string>(),
  };
  let landedAt: string | null = null;
  const files = new Set<string>();
  for (const { text } of readTail(paths, 0).lines) {
    let event;
    try {
      event = JSON.parse(text);
    } catch {
      continue;
    }
    if (
      (event?.by !== 'collector:github' && event?.by !== 'collector:history') ||
      typeof event.subject !== 'string' ||
      !event.subject.startsWith('pr:')
    )
      continue;
    if (
      typeof event.ts !== 'string' ||
      (event.fields != null &&
        (typeof event.fields !== 'object' || Array.isArray(event.fields)))
    )
      continue;
    if (
      !belongsToProduct(
        event,
        state.inventory,
        state.issueArrival,
        state.repositoryId,
        true,
      )
    )
      continue;
    const time = Date.parse(event.ts);
    if (!(time <= end)) continue;
    const f = event.fields ?? {};
    const pull = pulls.get(event.subject) ?? { closes: false, fixed: false };
    pulls.set(event.subject, pull);
    if ('g5Verdict' in f) pull.g5Verdict = f.g5Verdict;
    if ('owner' in f) pull.owner = f.owner;
    if ('foreign_head' in f) pull.foreign = f.foreign_head;
    if (typeof event.sha === 'string') pull.sha = event.sha;
    const linksTask = (refs: unknown) =>
      !!issue && Array.isArray(refs) && refs.includes(Number(issue));
    if ('closes' in f) pull.closes = linksTask(f.closes);
    if ('fixedIssues' in f) pull.fixed = linksTask(f.fixedIssues);
    if (
      !(time >= start) ||
      pull.foreign ||
      (pull.owner == null
        ? !pull.closes && !pull.fixed
        : typeof pull.owner !== 'string' ||
          pull.owner.length < 8 ||
          !id.startsWith(pull.owner))
    )
      continue;
    if (Array.isArray(f.headReviews))
      for (const review of f.headReviews) {
        if (
          (review?.word === 'CHANGES' || review?.word === 'APPROVE') &&
          typeof review.head === 'string' &&
          review.head.length > 0 &&
          review.head === pull.sha &&
          (review.reviewer === 'G5' || review.reviewer === 'G6')
        ) {
          const gate = review.reviewer === 'G5' ? 'g5' : 'g6';
          heads[gate].add(event.subject + '/' + review.head);
        }
      }
    for (const gate of ['g5', 'g6'] as const) {
      if (gate === 'g5' && pull.g5Verdict === 'WITHDRAWN') continue;
      const head = f[gate + 'Head'];
      if (typeof head === 'string' && head)
        heads[gate].add(event.subject + '/' + head);
    }
    if (f.ci === 'failure' && pull.sha)
      heads.ci.add(event.subject + '/' + pull.sha);
    if (Array.isArray(f.routingPaths))
      for (const path of f.routingPaths)
        if (
          typeof path === 'string' &&
          path.length > 0 &&
          path.length <= 120 &&
          !path.includes('/') &&
          files.size < 100
        )
          files.add(path);
    if (!landedAt && (event.state === 'landed' || f.merged === true))
      landedAt =
        [
          f.landed_at,
          state.subjects[event.subject]?.fields.landed_at,
          event.ts,
        ].find(
          (value) =>
            typeof value === 'string' &&
            Date.parse(value) >= start &&
            Date.parse(value) <= end,
        ) ?? null;
  }
  return {
    role: routingLabel(task?.task_role) ?? routingLabel(slot) ?? 'unknown',
    size: routingLabel(task?.size) ?? 'unknown',
    paths: [...files].sort(),
    landedAt,
    rounds: { g5: heads.g5.size, g6: heads.g6.size },
    ciFailures: heads.ci.size,
  };
}

export function routingReport(
  targets: { home: string; id: string }[],
  warn?: (line: string) => void,
) {
  const groups = new Map<
    string,
    {
      model: string | null;
      role: string;
      size: string;
      paths: string[];
      tasks: object[];
    }
  >();
  for (const target of targets) {
    for (const [session, task] of Object.entries(
      readTaskCosts(target.home, warn).finished,
    )) {
      const routing = task.routing;
      if (!routing) continue;
      const key = JSON.stringify([
        task.model,
        routing.role,
        routing.size,
        routing.paths,
      ]);
      const group = groups.get(key) ?? {
        model: task.model,
        role: routing.role,
        size: routing.size,
        paths: routing.paths,
        tasks: [],
      };
      group.tasks.push({
        project: target.id,
        session,
        issue: task.issue,
        provider: task.provider,
        model: task.model,
        account: routing.account,
        effort: routing.effort,
        startedAt: routing.startedAt,
        role: routing.role,
        size: routing.size,
        paths: routing.paths,
        landedAt: routing.landedAt,
        rounds: { g5: routing.rounds.g5, g6: routing.rounds.g6 },
        ciFailures: routing.ciFailures,
        outcome: routing.landedAt ? 'landed' : 'abandoned',
        timeToLandMs: routing.landedAt
          ? Date.parse(routing.landedAt) - Date.parse(routing.startedAt)
          : null,
        cost: task.cost,
        unpricedRequests: task.unpricedRequests ?? 0,
      });
      groups.set(key, group);
    }
  }
  return JSON.stringify([...groups.values()], null, 2) + '\n';
}
