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
  uncovered: RunRecord['tests'],
  wasHeld: boolean,
  standing?: number,
) {
  const { repo, base, owner } = project;
  const trusted = (login?: string, association?: string) =>
    login === owner ||
    ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(association ?? '');
  const store = taskStore(run, { repo });
  const issue = (id: number) => {
    const task = store.get(String(id));
    // TaskStore deliberately excludes pulls. Both draft evidence in the
    // tracker and trusted comments can name a pull in the same #N namespace.
    if (!task && store.inspect(String(id)).kind !== 'pull_request')
      throw new Error('Incomplete issue evidence');
    return task;
  };
  const ids = new Set(issues);
  if ([...ids].some((id) => !Number.isSafeInteger(id) || id <= 0)) return null;
  if (standing) {
    if (!Number.isSafeInteger(standing) || standing < 1) return null;
    const tracker = issue(standing);
    if (!tracker) return null;
    const comments = tracker.commentCount
      ? store.comments(tracker.id, { all: true })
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
  // Intersect trusted links with actual closing directives before reading
  // issue text. Queue references and unrelated fixes do not cost issue reads.
  const pending = new Map<number, number[]>();
  const missing = new Set(red.tests);
  const matches = new Set<number>();
  const checked = new Set<number>();
  const match = (task: Task) => {
    if (!trusted(task.authorLogin, task.authorAssociation)) return;
    const number = Number(task.id);
    const candidate = {
      number,
      title: task.title,
      body: task.body ?? '',
      labels: [],
    };
    for (const test of missing) {
      if (!issuesForTest(test, [candidate]).length) continue;
      matches.add(number);
      missing.delete(test);
    }
  };
  const check = (id: number) => {
    if (checked.has(id)) return;
    if (!Number.isSafeInteger(id) || id <= 0)
      throw new Error('Invalid issue link');
    checked.add(id);
    const item = issue(id);
    if (item) match(item);
  };
  const result = () => ({
    pulls: [...pending]
      .filter(([, fixed]) => fixed.some((id) => matches.has(id)))
      .map(([id]) => id)
      .sort((a, b) => a - b),
    issues: [...matches],
  });
  const started = Date.parse(red.created);
  if (!Number.isFinite(started) || started > Date.parse(red.updated))
    return null;
  // A landing may have closed an issue before health ever saw it open.
  // Only when a test has no linked issue, index the recently closed tasks in
  // bulk and keep just those naming an uncovered failure. No per-merge reads.
  let closed: Map<number, Task> | undefined;
  const recover = (id: number) => {
    closed ??= new Map(
      store
        .list({
          state: 'closed',
          sort: 'updated',
          direction: 'desc',
          since: red.created,
          maxPages: 5,
        })
        .map((item) => [Number(item.id), item]),
    );
    const item = closed.get(id);
    if (item) match(item);
  };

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
          if (!Number.isSafeInteger(pull.number) || pull.number <= 0)
            return null;
          pending.set(pull.number, fixed);
        } else if (!pull.merged_at || !(Date.parse(pull.merged_at) >= started))
          continue;
        for (const id of fixed) {
          if (id === standing) continue;
          if (ids.has(id)) check(id);
          else if (
            state === 'closed' &&
            uncovered.some((test) => missing.has(test))
          )
            recover(id);
          if (!missing.size) return result();
        }
      }
      if (
        pulls.length < 100 ||
        (state === 'closed' && Date.parse(pulls.at(-1)!.updated_at) < started)
      )
        break;
      if (page === 5) return null;
    }
    // A first decision needs a pending pull. After a wait, a complete
    // closed list can instead prove that every remaining fix landed.
    if (!pending.size && !wasHeld) return null;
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
          !record.unread &&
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
          (record.verdict !== 'skip' || record.unread) &&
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
    if (!red || red.unread || (latest.run_attempt ?? 1) > (red.attempt ?? 1)) {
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
      red.reportUnreadable ||
      red.unreadJobs?.length ||
      red.checks.length ||
      !red.tests.length ||
      red.tests.some((test) => !test.file || test.file.startsWith('<'))
    )
      return {};
    const keys = new Set(red.tests.map(testKey));
    const linked = new Set(
      state.failing.filter((item) => item.issues.length).map(testKey),
    );
    const issues = state.failing
      .filter((test) => keys.has(testKey(test)))
      .flatMap((test) => test.issues);
    if (held) issues.push(...(previous.issues ?? []));
    const coverage = pendingPulls(
      run,
      project,
      red,
      issues,
      // A recorded wait already matched every spec to its issue. A landing
      // can remove an open link from health, but the recorded IDs survive.
      held && previous.issues?.length
        ? []
        : red.tests.filter((test) => !linked.has(testKey(test))),
      held,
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
