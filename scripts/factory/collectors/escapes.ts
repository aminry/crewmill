// The issues that name the pull request that caused them: a `Caused by: #N` line in a bug, red-run or flake issue body.
// The collector puts each cause on the pull request as `escape_issues`, the
// issues that name it, so the escape report (escapes.ts) reads one folded
// state like the cost report does.
//
// It is a collector of its own so the backlog and GitHub collectors keep
// their reads and call counts. It lists the issues GitHub says changed since
// its last pass (the repository's issue list, oldest change first, so a long
// backlog is worked off over several passes), reads the line from each body,
// and keeps what it read in a small cache. An issue that is closed counts
// too, since a bug is usually closed before anyone counts it; one closed as
// not planned or as a duplicate is not a cause.
import { chmodSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Collector, Observation } from '../collect.ts';
import { causedByOf, ESCAPE_FIRST_DAY } from '../escapes.ts';
import { taskStore, type Task } from '../task-store/index.ts';
import { belongsToProduct, type FactoryState } from '../fold.ts';
import { PRODUCT_REPO } from '../project.ts';
import { rateProblem } from '../github-reads.ts';

/** One page is 100 issues; a pass reads at most this many, and the next carries on. */
export const ESCAPE_PAGES_PER_PASS = 10;
/** The overlap kept when a pass resumes, so an issue edited in the same second as the last one read is not missed. */
const OVERLAP_MS = 60_000;

interface RestIssue {
  number: number;
  body?: string | null;
  state?: string;
  state_reason?: string | null;
  updated_at?: string;
  pull_request?: unknown;
}

interface Cache {
  repository?: string;
  v: 1;
  /** Issues changed on or after this time have not all been read. */
  since: string;
  /** Each issue that names a pull request, with the pull requests it names. */
  issues: Record<string, number[]>;
}

const cachePath = (root: string) => join(root, 'escapes-cache.json');

function readCache(root: string, state: FactoryState): Cache {
  try {
    const cache = JSON.parse(
      readFileSync(cachePath(root), 'utf8'),
    ) as Partial<Cache>;
    if (
      cache.v === 1 &&
      (!cache.repository || cache.repository === PRODUCT_REPO.toLowerCase()) &&
      typeof cache.since === 'string' &&
      Number.isFinite(Date.parse(cache.since)) &&
      cache.issues &&
      typeof cache.issues === 'object'
    ) {
      if (!cache.repository) {
        if (!state.inventory?.issue || !state.inventory.pr)
          return cache as Cache;
        for (const [issue, causes] of Object.entries(cache.issues)) {
          const belongs = (key: string) =>
            belongsToProduct(
              { subject: key, ts: cache.since! },
              state.inventory,
              state.issueArrival,
            );
          if (!belongs('issue:' + issue)) delete cache.issues[issue];
          else cache.issues[issue] = causes.filter((n) => belongs('pr:' + n));
        }
        cache.repository = PRODUCT_REPO.toLowerCase();
      }
      return cache as Cache;
    }
  } catch {
    // A missing or damaged cache only costs a read of the issues again.
  }
  return {
    repository: PRODUCT_REPO.toLowerCase(),
    v: 1,
    since: `${ESCAPE_FIRST_DAY}T00:00:00Z`,
    issues: {},
  };
}

function writeCache(root: string, cache: Cache) {
  const temp = `${cachePath(root)}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(cache), { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, cachePath(root));
}

/** The pull requests an issue counts as caused by: none once it is closed as not planned or a duplicate. */
export function issueCauses(issue: RestIssue | Task): number[] {
  const reason =
    'stateReason' in issue ? issue.stateReason : issue.state_reason;
  if (reason === 'not_planned' || reason === 'duplicate') return [];
  return causedByOf(issue.body);
}

export const escapes: Collector = {
  name: 'escapes',
  collect(context) {
    const skipped = rateProblem(context.run);
    if (skipped) return { observations: [], skipped };
    const store = taskStore(context.run);
    const cache = readCache(context.paths.root, context.state);
    const { tasks, nextSince, complete } = store.listChanges(
      cache.since,
      ESCAPE_PAGES_PER_PASS,
    );
    for (const task of tasks) {
      const causes = issueCauses(task);
      if (causes.length) cache.issues[task.id] = causes;
      else delete cache.issues[task.id];
    }
    cache.since = complete
      ? new Date(context.now.getTime() - OVERLAP_MS).toISOString()
      : nextSince;
    writeCache(context.paths.root, cache);

    // The pull requests each issue names, flipped, for those the state knows:
    // a number that is no pull request must not create a subject.
    const named = new Map<number, number[]>();
    for (const [issue, pulls] of Object.entries(cache.issues))
      for (const pull of pulls)
        named.set(pull, [...(named.get(pull) ?? []), Number(issue)]);
    const observations: Observation[] = [];
    for (const [key, subject] of Object.entries(context.state.subjects)) {
      if (subject.kind !== 'pr') continue;
      const issues = (named.get(Number(subject.id)) ?? []).sort(
        (a, b) => a - b,
      );
      const had = subject.fields.escape_issues;
      if (issues.length === 0 && (!Array.isArray(had) || had.length === 0))
        continue;
      if (JSON.stringify(had ?? []) === JSON.stringify(issues)) continue;
      observations.push({ subject: key, fields: { escape_issues: issues } });
    }
    return { observations };
  },
};
