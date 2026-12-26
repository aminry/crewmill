import type { FactoryState } from './fold.ts';
import { readTail, type Paths } from './log.ts';
import { readTaskCosts } from './task-runner.ts';

export function routingFacts(
  paths: Paths,
  state: FactoryState,
  issue: string | null,
  id: string,
  slot: string,
  start: number,
  end: number,
) {
  const task = issue ? state.subjects['issue:' + issue]?.fields : undefined;
  // Collector observations are deltas. Replay context even before the session.
  const pulls = new Map<
    string,
    { owner?: unknown; foreign?: unknown; sha?: string; linked: boolean }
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
    const time = Date.parse(event.ts);
    if (!(time <= end)) continue;
    const f = event.fields ?? {};
    const pull = pulls.get(event.subject) ?? { linked: false };
    pulls.set(event.subject, pull);
    if ('owner' in f) pull.owner = f.owner;
    if ('foreign_head' in f) pull.foreign = f.foreign_head;
    if (typeof event.sha === 'string') pull.sha = event.sha;
    if ('closes' in f || 'fixedIssues' in f)
      pull.linked =
        !!issue &&
        [f.closes, f.fixedIssues].some(
          (refs) => Array.isArray(refs) && refs.includes(Number(issue)),
        );
    if (
      !(time >= start) ||
      pull.foreign ||
      (pull.owner == null
        ? !pull.linked
        : typeof pull.owner !== 'string' ||
          pull.owner.length < 8 ||
          !id.startsWith(pull.owner))
    )
      continue;
    if (Array.isArray(f.headReviews))
      for (const review of f.headReviews) {
        if (
          (review?.word === 'CHANGES' || review?.word === 'APPROVE') &&
          review.head === pull.sha &&
          (review.reviewer === 'G5' || review.reviewer === 'G6')
        ) {
          const gate = review.reviewer === 'G5' ? 'g5' : 'g6';
          heads[gate].add(event.subject + '/' + review.head);
        }
      }
    for (const gate of ['g5', 'g6'] as const) {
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
    role: String(task?.task_role ?? slot),
    size: String(task?.size ?? 'unknown'),
    paths: [...files].sort(),
    landedAt,
    rounds: { g5: heads.g5.size, g6: heads.g6.size },
    ciFailures: heads.ci.size,
  };
}

export function routingReport(targets: { home: string; id: string }[]) {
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
      readTaskCosts(target.home).finished,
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
