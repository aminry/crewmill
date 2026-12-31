import type { AnalyticsSummary, Check, Landing } from '../src/analytics.ts';
const day = 86400000;
export const retryLabel = 'Same-head retry proxy';

export type AnalyticsSource = AnalyticsSummary & {
  checks?: Check[];
};

export function analyticsWindow(now: Date) {
  const until = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  return {
    from: new Date(until - 7 * day).toISOString(),
    until: new Date(until).toISOString(),
  };
}

function measures(rows: Landing[]) {
  function measure(key: 'leadMs' | 'rounds' | 'usd') {
    const sample = rows.flatMap((row) => row[key] ?? []).sort((a, b) => a - b);
    let value: number | null = null;
    if (sample.length) {
      const middle = Math.floor(sample.length / 2);
      value =
        key === 'usd'
          ? sample.reduce((a, b) => a + b, 0) / sample.length
          : (sample[middle]! + sample[Math.floor((sample.length - 1) / 2)]!) /
            2;
    }
    return { value, count: sample.length, total: rows.length };
  }
  return {
    landed: rows.length,
    leadMs: measure('leadMs'),
    rounds: measure('rounds'),
    usd: measure('usd'),
  };
}

export function analytics(
  snapshots: readonly AnalyticsSource[],
  filter: {
    from: string;
    until: string;
    project?: string;
    model?: string;
  } = analyticsWindow(new Date()),
) {
  // A reconnect can briefly supply two snapshots of a repository.
  const latest = new Map<string, AnalyticsSource>();
  for (const snapshot of snapshots) {
    if (snapshot.unavailable.includes('repository')) continue;
    if (filter.project && snapshot.project !== filter.project) continue;
    const key = snapshot.repo.toLowerCase();
    const previous = latest.get(key);
    if (!previous || Date.parse(previous.asOf) < Date.parse(snapshot.asOf))
      latest.set(key, snapshot);
  }
  const selected = [...latest.values()];
  const from = Date.parse(filter.from);
  const until = Date.parse(filter.until);
  const inWindow = (at: string) =>
    Date.parse(at) >= from && Date.parse(at) < until;
  const all = selected.flatMap((s) => s.landings);
  const pulls = new Set(
    all
      .filter((l) => l.model === filter.model)
      .map((l) => JSON.stringify([l.repo, l.number])),
  );
  const landings = all.filter(
    (l) => inWindow(l.at) && (!filter.model || l.model === filter.model),
  );
  const checks: Check[] = [];
  let retries = 0;
  let totalChecks = 0;
  for (const snapshot of selected) {
    if (snapshot.checks !== undefined) {
      for (const c of snapshot.checks) {
        if (
          inWindow(c.first.at) &&
          (!filter.model || pulls.has(JSON.stringify([c.repo, c.number])))
        ) {
          checks.push(c);
          totalChecks += 1;
          if (c.retry) retries += 1;
        }
      }
    } else if (snapshot.checkBuckets) {
      for (const bucket of snapshot.checkBuckets) {
        const dayStart = Date.parse(bucket.day + 'T00:00:00.000Z');
        if (
          dayStart >= from &&
          dayStart < until &&
          (!filter.model || bucket.model === filter.model)
        ) {
          totalChecks += bucket.total;
          retries += bucket.retries;
        }
      }
    }
  }
  const grouped = new Map<string, Landing[]>();
  for (const row of landings) {
    const group = grouped.get(row.model) ?? [];
    group.push(row);
    grouped.set(row.model, group);
  }
  const models = [...grouped]
    .map(([model, rows]) => ({ model, ...measures(rows) }))
    .sort((a, b) => b.landed - a.landed || a.model.localeCompare(b.model));
  return {
    projects: selected.map(
      ({
        project,
        repo,
        asOf,
        reviewsFrom,
        costsFrom,
        checksFrom,
        unavailable,
      }) => ({
        project,
        repo,
        asOf,
        unavailable,
        reviewsFrom,
        costsFrom,
        checksFrom,
      }),
    ),
    landings,
    checks,
    models,
    ...measures(landings),
    retry: {
      label: retryLabel,
      value: totalChecks ? retries / totalChecks : null,
      count: retries,
      total: totalChecks,
    },
  };
}
