import { existsSync } from 'node:fs';
import { issuesClosedBy, maskedProse } from '../train/fixed-issues.ts';
import { pendingFixes, withHeavyRuns, type FixHold } from './heavy-runs.ts';
import { issuesForTest, testKey, type RunRecord } from './main-health.ts';
import { offFile, readHealth } from './main-health-state.ts';
import {
  isNightly,
  isRelease,
  isSafetyNet,
  mainCIRuns,
  type CIRun,
  type CIProject,
} from './release-ci.ts';
import { taskStore, type Task } from './task-store/index.ts';
import { json, type Runner } from './runner.ts';

const EVIDENCE_WAIT = 30 * 60_000;
const LIMIT = 12 * 60 * 60_000;
type Project = CIProject & { owner: string };
interface Authored {
  user: { login: string };
  author_association: string;
  body: string | null;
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
  const trusted = (login?: string, association?: string) =>
    login === owner ||
    ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(association ?? '');
  const store = taskStore(run, { repo });
  const issue = (id: number) => {
    const task = store.get(String(id));
    if (!task) throw new Error('Incomplete issue evidence');
    return task;
  };
  const ids = new Set(issues);
  if ([...ids].some((id) => !Number.isSafeInteger(id) || id <= 0)) return null;
  if (standing) {
    if (!Number.isSafeInteger(standing) || standing < 1) return null;
    const tracker = issue(standing);
    const comments = tracker.commentCount
      ? store.comments(tracker.id, { perPage: 100 })
      : [];
    if (comments.length !== tracker.commentCount) return null;
    for (const entry of [tracker, ...comments]) {
      if (!trusted(entry.authorLogin, entry.authorAssociation)) continue;
      for (const match of maskedProse(entry.body ?? '').matchAll(
        /(?:^|\s|\[|\()#([1-9]\d*)\b/g,
      )) {
        const number = Number(match[1]);
        if (!Number.isSafeInteger(number)) return null;
        ids.add(number);
      }
    }
  }
  ids.delete(standing ?? 0);
  if (ids.size > 30) return null;
  const candidates = new Map<number, Task>();
  const add = (id: number) => {
    if (candidates.has(id)) return;
    if (!Number.isSafeInteger(id) || id <= 0 || candidates.size >= 30)
      throw new Error('Invalid or incomplete fix list');
    const item = issue(id);
    if (trusted(item.authorLogin, item.authorAssociation))
      candidates.set(id, item);
  };
  for (const id of ids) add(id);
  const targets = () =>
    red.tests.map((test) =>
      issuesForTest(
        test,
        [...candidates.values()].map((item) => ({
          number: Number(item.id),
          title: item.title,
          body: item.body ?? '',
          labels: [],
        })),
      ),
    );
  const pending = new Map<number, number[]>();
  const covered = new Set<number>();
  const complete = () =>
    targets().every((group) => group.some((id) => covered.has(id)));
  const started = Date.parse(red.created);
  if (!Number.isFinite(started) || started > Date.parse(red.updated))
    return null;
  // Read recently merged fixes too: a landing can close its issue between ticks.
  for (const state of ['open', 'closed']) {
    for (let page = 1; page <= 5; page++) {
      const pulls = api<Pull[]>(
        run,
        repo,
        `pulls?base=${encodeURIComponent(base)}&state=${state}&sort=updated&direction=desc&per_page=100&page=${page}`,
      );
      if (!Array.isArray(pulls)) return null;
      for (const pull of pulls) {
        if (pull.state !== state) return null;
        if (
          !trusted(pull.user.login, pull.author_association) ||
          pull.head.repo?.full_name !== repo
        )
          continue;
        const fixed = issuesClosedBy(pull.body ?? '', repo);
        if (!fixed.length) continue;
        if (state === 'open') {
          if (!Number.isSafeInteger(pull.number) || pull.number < 1)
            return null;
          pending.set(pull.number, fixed);
        } else {
          // The tested SHA predates any fix merged while CI was running.
          // Health lists only open issues. Recover the closed ones from
          // trusted merged fixes when health never got to see them open.
          if (!pull.merged_at || !(Date.parse(pull.merged_at) >= started))
            continue;
          for (const id of fixed) if (id !== standing) add(id);
        }
        for (const id of fixed) covered.add(id);
      }
      if (
        pulls.length < 100 ||
        (state === 'closed' && Date.parse(pulls.at(-1)!.updated_at) < started)
      )
        break;
      if (page === 5) return null;
    }
    if (complete()) {
      const matches = new Set(targets().flat());
      const pulls = [...pending]
        .filter(([, fixed]) => fixed.some((id) => matches.has(id)))
        .map(([id]) => id)
        .sort((a, b) => a - b);
      return { pulls, issues: [...matches] };
    }
  }
  return null;
}

export interface FixDecision {
  hold?: FixHold;
  due?: boolean;
  // A completed attempt may appear before the health tick has read its jobs.
  awaiting?: number;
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
  if (!enabled || existsSync(offFile(root))) return {};
  try {
    const previous = pendingFixes(root);
    const state = readHealth(root);
    if (typeof dispatches === 'function') {
      dispatches = dispatches();
      schedules = mainCIRuns(run, project, 'schedule');
    }
    if (!dispatches || !schedules) return {};
    const records = new Map(
      state?.records.map((record) => [record.id, record]),
    );
    const latest = [...dispatches, ...schedules]
      .filter(
        (item) =>
          (isNightly(item) || isSafetyNet(item) || isRelease(item)) &&
          item.conclusion !== 'cancelled',
      )
      .sort((a, b) => b.id - a.id)
      .find((item) => {
        const record = records.get(item.id);
        return !(
          record?.verdict === 'skip' &&
          (item.run_attempt ?? 1) === (record.attempt ?? 1)
        );
      });
    // A verdict already read from a newer full run wins over an older
    // Actions listing. In particular do not reinstate an old red after green.
    if (
      latest &&
      state?.records.some(
        (record) =>
          record.id > latest.id &&
          record.verdict !== 'skip' &&
          record.conclusion !== 'cancelled',
      )
    )
      return {};
    if (!latest) return {};
    // A human dispatch, release, or previously unconfirmed automatic run can
    // consume an existing wait. Credit it even if the nightly polls much later.
    if (previous && latest.id > previous.id) {
      const created = Date.parse(latest.created_at);
      if (Number.isFinite(created) && created <= at)
        withHeavyRuns(root, (heavy) => heavy.observed(previous.id, created));
    }
    if (latest.status !== 'completed') return {};
    const red = records.get(latest.id);
    const finished = Date.parse(latest.updated_at);
    if (!Number.isFinite(finished) || finished > at) return {};
    // Both automatic dispatchers can see completion before the health poll.
    // Use the workflow attempt's finish time, never the time of our first read.
    if (!red || (latest.run_attempt ?? 1) > (red.attempt ?? 1)) {
      return at < finished + EVIDENCE_WAIT ? { awaiting: latest.id } : {};
    }
    if (
      !state ||
      red.verdict !== 'red' ||
      latest.head_sha !== red.sha ||
      latest.conclusion !== red.conclusion ||
      latest.updated_at !== red.updated ||
      (latest.run_attempt ?? 1) !== (red.attempt ?? 1)
    )
      return {};
    const until = finished + LIMIT;
    const held = previous?.id === red.id && previous.until === until;
    if (held && until <= at) return { due: true };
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
      return {};
    const keys = new Set(red.tests.map(testKey));
    const issues = state.failing
      .filter((test) => keys.has(testKey(test)))
      .flatMap((test) => test.issues);
    if (held) issues.push(...(previous.issues ?? []));
    const coverage = pendingPulls(
      run,
      project,
      red,
      issues,
      state.standing?.number,
    );
    if (!coverage) return {};
    if (!coverage.pulls.length) return held ? { due: true } : {};

    return {
      hold: {
        id: red.id,
        until,
        ...coverage,
      },
    };
  } catch {
    return {};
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
