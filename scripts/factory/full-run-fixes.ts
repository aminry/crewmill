import { existsSync } from 'node:fs';
import { issuesClosedBy, maskedProse } from '../train/fixed-issues.ts';
import { pendingFixes, type FixHold } from './heavy-runs.ts';
import { issuesForTest, testKey, type RunRecord } from './main-health.ts';
import { byStart, offFile, readHealth } from './main-health-state.ts';
import {
  isNightly,
  isRelease,
  isSafetyNet,
  mainCIRuns,
  type CIRun,
  type CIProject,
} from './release-ci.ts';
import { json, type Runner } from './runner.ts';

const LIMIT = 12 * 60 * 60_000;
type Project = CIProject & { owner: string };
interface Authored {
  user: { login: string };
  author_association: string;
  body: string | null;
}
interface Issue extends Authored {
  number: number;
  title: string;
  pull_request?: unknown;
  comments: number;
}
interface Pull extends Authored {
  number: number;
  state: string;
  merged_at: string | null;
  updated_at: string;
  head: { repo: { full_name: string } | null };
}

function api<T>(run: Runner, repo: string, path: string) {
  return json<T>((cmd, args) => run(cmd, args, { timeoutMs: 10000 }), 'gh', [
    'api',
    `repos/${repo}/${path}`,
  ]);
}

function pendingPulls(
  run: Runner,
  project: Project,
  red: RunRecord,
  issues: number[],
  standing?: number,
) {
  const { repo, base, owner } = project;
  const trusted = (entry: Authored) =>
    entry.user.login === owner ||
    ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(entry.author_association);
  const issue = (id: number) => api<Issue>(run, repo, `issues/${id}`);
  const ids = new Set(issues);
  if ([...ids].some((id) => !Number.isSafeInteger(id) || id <= 0)) return [];
  if (standing) {
    if (!Number.isSafeInteger(standing) || standing < 1) return [];
    const tracker = issue(standing);
    const comments = tracker.comments
      ? api<Authored[]>(run, repo, `issues/${standing}/comments?per_page=100`)
      : [];
    if (comments.length !== tracker.comments) return [];
    for (const entry of [tracker, ...comments].filter(trusted)) {
      for (const match of maskedProse(entry.body ?? '').matchAll(
        /(?:^|\s|\[|\()#([1-9]\d*)\b/g,
      )) {
        const number = Number(match[1]);
        if (!Number.isSafeInteger(number)) return [];
        ids.add(number);
      }
    }
  }
  ids.delete(standing ?? 0);
  if (!ids.size || ids.size > 30) return [];
  const candidates = [...ids]
    .map(issue)
    .filter((item) => !item.pull_request && trusted(item))
    .map((item) => ({
      number: item.number,
      title: item.title,
      body: item.body ?? '',
      labels: [],
    }));
  const targets = red.tests.map((test) => issuesForTest(test, candidates));
  if (targets.some((group) => !group.length)) return [];
  const pending = new Set<number>();
  const covered = new Set<number>();
  const complete = () =>
    targets.every((group) => group.some((id) => covered.has(id)));
  // Read recently merged fixes too: a landing can close its issue between ticks.
  for (const state of ['open', 'closed']) {
    for (let page = 1; page <= 5; page++) {
      const pulls = api<Pull[]>(
        run,
        repo,
        `pulls?base=${encodeURIComponent(base)}&state=${state}&sort=updated&direction=desc&per_page=100&page=${page}`,
      );
      if (!Array.isArray(pulls)) return [];
      for (const pull of pulls) {
        const open = pull.state === 'open';
        if (
          !open &&
          !(
            pull.merged_at &&
            Date.parse(pull.merged_at) >= Date.parse(red.updated)
          )
        )
          continue;
        if (!trusted(pull) || pull.head.repo?.full_name !== repo) continue;
        for (const fixed of issuesClosedBy(pull.body ?? '', repo)) {
          if (!targets.some((group) => group.includes(fixed))) continue;
          covered.add(fixed);
          if (open) {
            if (!Number.isSafeInteger(pull.number) || pull.number < 1)
              return [];
            pending.add(pull.number);
          }
        }
      }
      if (
        pulls.length < 100 ||
        (state === 'closed' &&
          Date.parse(pulls.at(-1)!.updated_at) < Date.parse(red.updated))
      )
        break;
      if (page === 5) return [];
    }
    if (!pending.size) return [];
    if (complete()) return [...pending].sort((a, b) => a - b);
  }
  return [];
}

export interface FixDecision {
  hold?: FixHold;
  due?: boolean;
}

export function fullRunFixes(
  root: string,
  at: number,
  run: Runner,
  project: Project,
  enabled: boolean,
  dispatches: CIRun[] | null | (() => CIRun[] | null),
  schedules?: CIRun[] | null,
): FixDecision {
  const previous = pendingFixes(root);
  const release = { due: Boolean(previous) };
  try {
    const state = readHealth(root);
    const red = state?.records
      .filter(
        (item) => item.verdict !== 'skip' && item.conclusion !== 'cancelled',
      )
      .sort(byStart)
      .at(-1);
    if (!state || !red) return release;
    if (red.verdict !== 'red') return {};
    const until = Date.parse(red.updated) + LIMIT;
    // The safety tick pays for the two workflow lists only during the
    // possible hold. Admission already read both lists for the nightly.
    if (!previous && (!enabled || until <= at || existsSync(offFile(root))))
      return {};
    if (typeof dispatches === 'function') {
      dispatches = dispatches();
      schedules = mainCIRuns(run, project, 'schedule');
    }
    if (!dispatches || !schedules) return release;
    const runs = [...dispatches, ...schedules].filter(
      (item) => isNightly(item) || isSafetyNet(item) || isRelease(item),
    );
    const replaced = (id: number) =>
      runs.some((item) => item.id > id && item.conclusion !== 'cancelled');
    if (previous && replaced(previous.id)) release.due = false;
    if (!enabled || existsSync(offFile(root))) return release;
    // A manual or release dispatch consumes a wait even before health has
    // judged it. A cancelled run supplies no verdict and leaves the clock alone.
    if (replaced(red.id)) return {};

    const observed = runs.find((item) => item.id === red.id);
    if (
      !observed ||
      observed.head_sha !== red.sha ||
      observed.status !== 'completed' ||
      observed.conclusion !== red.conclusion ||
      observed.updated_at !== red.updated ||
      (observed.run_attempt ?? 1) !== (red.attempt ?? 1)
    )
      return release;
    if (
      !Number.isFinite(until) ||
      until <= at ||
      until > at + LIMIT ||
      !red.whole ||
      red.unread ||
      red.reportUnreadable ||
      red.unreadJobs?.length ||
      red.checks.length ||
      !red.tests.length ||
      red.tests.some((test) => !test.file || test.file.startsWith('<'))
    )
      return release;
    const keys = new Set(red.tests.map(testKey));
    const issues = state.failing
      .filter((test) => keys.has(testKey(test)))
      .flatMap((test) => test.issues);
    if (previous?.id === red.id) issues.push(...(previous.issues ?? []));
    const pulls = pendingPulls(
      run,
      project,
      red,
      issues,
      state.standing?.number,
    );
    if (!pulls.length) return release;
    return {
      hold: {
        id: red.id,
        until,
        pulls,
        issues: [...new Set(issues)],
      },
    };
  } catch {
    return release;
  }
}

export function personCancelled(run: Runner, repo: string, id: number) {
  try {
    const jobs = api<{
      jobs: { id: number; conclusion: string }[];
    }>(run, repo, `actions/runs/${id}/jobs?per_page=100`);
    if (!Array.isArray(jobs.jobs)) return false;
    for (const job of jobs.jobs
      .filter((one) => one.conclusion === 'cancelled')
      .slice(0, 5)) {
      const notes = api<{ message: string }[]>(
        run,
        repo,
        `check-runs/${job.id}/annotations?per_page=100`,
      );
      if (
        notes.some((note) =>
          /^The run was canceled by @[a-z\d-]+\.?$/i.test(note.message),
        )
      )
        return true;
    }
  } catch {
    return false;
  }
  return false;
}
