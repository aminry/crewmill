import type { RoutingSettings } from './project-types.ts';
import type { TaskCost } from './task-runner.ts';
import { openCandidates, type Choice, type Route } from './router.ts';

type Kind = Pick<NonNullable<TaskCost['routing']>, 'role' | 'size' | 'paths'>;

export function outcomeRoute(
  route: Extract<Route, { entry: object }>,
  history: TaskCost[],
  issue: string,
  kind: Kind,
  now: Date,
  policy: NonNullable<RoutingSettings['outcomes']> = {},
  held: Choice | null = null,
  liveProviders: Iterable<string> = [],
) {
  // A second ranking pass could undo the builder's credit choice or veto
  // the only fallback still open.
  if (route.builderPolicyApplied) return route;
  const providers = new Map<string, number>();
  let starts = 0;
  const countStart = (provider: string) => {
    starts++;
    providers.set(provider, (providers.get(provider) ?? 0) + 1);
  };
  for (const provider of liveProviders) if (provider) countStart(provider);
  const paths = new Set(kind.paths);
  const scores = new Map<
    string,
    { cost: number; landed: number; samples: number }
  >();
  const key = (entry: { provider: string; model: string }) =>
    entry.provider + '/' + entry.model;
  for (const task of history) {
    if (!task.provider || !task.routing) continue;
    countStart(task.provider);
    if (
      !task.model ||
      task.cost === null ||
      task.cost <= 0 ||
      task.unpricedRequests ||
      task.routing.role !== kind.role ||
      task.routing.size !== kind.size ||
      (paths.size && !task.routing.paths.some((path) => paths.has(path)))
    )
      continue;
    const model = key({ provider: task.provider, model: task.model });
    const score = scores.get(model) ?? { cost: 0, landed: 0, samples: 0 };
    score.cost += task.cost;
    score.samples++;
    if (task.routing.landedAt) score.landed++;
    scores.set(model, score);
  }

  const mode = policy.mode ?? 'dry';
  const prefix = 'outcomes ' + mode + ' issue ' + issue + ': ';
  const fallback = (why: string) => ({
    ...route,
    reason: prefix + key(route.entry) + ' (' + why + '); ' + route.reason,
  });
  const unavailable = (why: string) =>
    mode === 'dry'
      ? fallback(why)
      : { ...route, entry: null, reason: prefix + why };
  if (!route.room) return unavailable('limited route');
  // Without a role table startEntry has already checked the default account.
  const eligible = route.candidates.length
    ? openCandidates(route.candidates, false)
    : [{ entry: route.entry, account: route.account, over: false }];
  const options = eligible
    .map((candidate) => {
      const provider = candidate.entry.provider;
      const bounds =
        policy.providers && Object.hasOwn(policy.providers, provider)
          ? policy.providers[provider]
          : undefined;
      const count = providers.get(provider) ?? 0;
      const score = scores.get(key(candidate.entry));
      const ceiling = bounds?.ceilingPct ?? 100;
      return {
        candidate,
        deficit: (bounds?.floorPct ?? 0) * (starts + 1) - count * 100,
        room: ceiling * (starts + 1) - (count + 1) * 100,
        samples: score?.samples ?? 0,
        rate: score ? score.landed / score.cost : 0,
      };
    })
    .filter((option) => option.room > -100);
  if (!options.length)
    return unavailable('no eligible provider within ceilings');
  // Fractional shares cannot always be met by whole sessions. Choose the
  // smallest overshoot only if under one task and no exact option fits.
  const threshold = Math.min(
    0,
    Math.max(...options.map((option) => option.room)),
  );
  const within = options.filter((option) => option.room >= threshold);
  const available = within.some((option) => !option.candidate.over)
    ? within.filter((option) => !option.candidate.over)
    : within;
  const deficit = Math.max(0, ...available.map((option) => option.deficit));
  const pool = available.filter(
    (option) => !deficit || option.deficit === deficit,
  );
  // Stable across retries of one offer, including the two-pass start check.
  const explore =
    (Math.imul(Number(issue), 2654435761) >>> 0) % 100 <
    (policy.explorationPct ?? 10);
  const best = pool.sort((a, b) =>
    explore ? a.samples - b.samples : b.rate - a.rate,
  );
  const winner =
    best.find(
      (option) =>
        option.candidate.account === route.account &&
        (explore
          ? option.samples === best[0]!.samples
          : option.rate === best[0]!.rate),
    ) ?? best[0]!;
  const { entry, account } = winner.candidate;
  const why = [
    threshold < 0 ? 'nearest whole share' : '',
    deficit ? 'provider floor' : '',
    explore
      ? 'explore least sampled'
      : winner.rate
        ? 'best landed/$'
        : 'no wins, headroom tie-break',
    winner.rate.toPrecision(3) + ' landed/$ from ' + winner.samples,
    paths.size ? 'matching paths' : 'paths unknown',
  ]
    .filter(Boolean)
    .join(', ');
  const reason = prefix + key(entry) + ' (' + why + ')';
  if (mode === 'dry') return { ...route, reason: reason + '; ' + route.reason };
  if (account === route.account) return { ...route, reason };
  return {
    ...route,
    entry,
    account,
    reason,
    switchedFrom: held && held.account !== account ? held.account : null,
    since: held?.account === account ? held.since : now.toISOString(),
  };
}
