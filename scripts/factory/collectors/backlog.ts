// The backlog collector (step5-design.md section 1): every open `type:task`
// issue and every open role-labelled issue, bug or flaky test, epics aside,
// with the facts its labels carry. An agent cannot write
// these fields (COLLECTOR_FIELDS), so a claim cannot move an issue to another
// role or past a `blocked` label. An issue it has seen and that is no longer in
// that set is closed. For a wave that exists only as a label it also reads the wave's closed issues, so the dashboard counts
// work done before the collector saw it, or labelled after it closed.
import { readRecords } from '../goal/approve.ts';
import { filedGraph } from '../goal/graph.ts';
import { goalPlan } from './goal-plan.ts';
import { PLAN_ID, PRODUCT, TASK_PROJECT, PROJECT_CONFIG } from '../project.ts';
import { isBuilderLabel, liveClaim, namesIssue } from '../claims.ts';
import { BUNDLE_LABEL, issueParent, MAX_BUNDLE_MEMBERS } from '../bundles.ts';
import { type Collector, type Observation } from '../collect.ts';
import type { FactoryState, SubjectState } from '../fold.ts';
import { factoryLogin, GOAL_LABEL } from '../goal/records.ts';
import { MAIN_RED_LABEL } from '../main-health.ts';
import { refsOf } from '../pr-description.ts';
import { printable } from '../printable.ts';
import { type MainLog, readMain } from '../proof.ts';
import type { Runner } from '../runner.ts';
import {
  issueBodyDependencyLines,
  taskStore,
  type Task,
  type TaskBlockers,
  type TaskStateReason,
  type TaskStore,
} from '../task-store/index.ts';
import { rateProblem } from '../github-reads.ts';

interface LegacyIssue {
  number: number;
  title: string;
  labels: { name: string }[];
  body?: string | null;
  parent_issue_url?: string;
  sub_issues_summary?: { total: number; completed: number };
  /** GitHub's "blocked by" counts: `total_blocked_by` includes closed blockers. */
  issue_dependencies_summary?: { total_blocked_by?: number };
  /** Set only when the issue came from a single read; the open list is all open. */
  state?: string;
  closed_at?: string | null;
  state_reason?: string | null;
}

export interface RestIssue extends LegacyIssue {
  id?: number;
  repository_url?: string;
  pull_request?: unknown;
  comments?: number;
  state?: string;
}

/** The issues blocking one issue, and which of them are done. */
export type Blockers = TaskBlockers;

type TaskInput = Task | LegacyIssue;

function isTask(value: TaskInput): value is Task {
  return typeof (value as Task).id === 'string';
}

function normalizeReason(raw: string | null | undefined): TaskStateReason {
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (
    lower === 'completed' ||
    lower === 'not_planned' ||
    lower === 'duplicate' ||
    lower === 'reopened'
  )
    return lower;
  return null;
}

function asTask(issue: TaskInput): Task {
  if (isTask(issue)) return issue;
  return {
    id: String(issue.number),
    title: issue.title,
    body: issue.body ?? null,
    state: issue.state === 'closed' ? 'closed' : 'open',
    stateReason: normalizeReason(issue.state_reason),
    labels: issue.labels.map((label) => label.name),
    parentId: issueParent(issue.parent_issue_url),
    ...(issue.sub_issues_summary !== undefined
      ? { subTasks: issue.sub_issues_summary }
      : {}),
    ...(issue.issue_dependencies_summary?.total_blocked_by !== undefined
      ? { blockedByCount: issue.issue_dependencies_summary.total_blocked_by }
      : {}),
    ...(issue.closed_at !== undefined ? { closedAt: issue.closed_at } : {}),
  };
}

/** Read exactly one issue through TaskStore, leaving unavailable or malformed results null. */
export function readIssue(
  run: Runner,
  id: string,
  store: TaskStore = taskStore(run),
): Task | null {
  return store.get(id) ?? null;
}

/** One bounded, complete list for an eligible bundle, with authoritative issue bodies. */
export function readBundleMembers(
  run: Runner,
  parent: TaskInput,
  store: TaskStore = taskStore(run),
): Task[] | null {
  return store.subTasks(asTask(parent), MAX_BUNDLE_MEMBERS);
}

/**
 * Read every open non-PR issue via TaskStore (zero GraphQL cost).
 * Fails closed if the open list exceeds MAX_PAGES so a truncated list can never
 * falsely close open issues.
 */
export function openIssues(
  run: Runner,
  store: TaskStore = taskStore(run),
): (Task & { number: number })[] {
  return store
    .list({ state: 'open' })
    .map((task) => ({ ...task, number: Number(task.id) }));
}

/**
 * Read the closed non-PR issues that carry one label via TaskStore.
 */
export function closedIssues(
  run: Runner,
  label: string,
  store: TaskStore = taskStore(run),
): (Task & { number: number; completed: boolean; notPlanned: boolean })[] {
  return store.list({ state: 'closed', label }).map((task) => ({
    ...task,
    number: Number(task.id),
    completed: task.stateReason === 'completed',
    // Closed as not planned or as a duplicate: not progress.
    notPlanned:
      task.stateReason === 'not_planned' || task.stateReason === 'duplicate',
  }));
}

const { labels: LABELS } = PRODUCT;
/**
 * A Markdown table row whose first cell is `Depends on` (plain or bold, with
 * an optional trailing colon). Checked line by line so `\r` and multiline
 * boundaries stay contained.
 */
const DEPENDS_ON_ROW =
  /^[ \t]*\|[ \t]*(?:\*\*Depends on(?::\*\*|\*\*:?)|__Depends on(?::__|__:?)|Depends on:?)[ \t]*\|(.*)$/i;
/** Explicit "no dependencies" cell values in a Markdown `Depends on` row. */
const TABLE_NONE_CELL = /^(?:none|n\/a|-+|\u2013|\u2014)$/i;
/** One issue a `Depends on` table cell names: `#N`, `issue N` or `issue #N`. */
const TABLE_ISSUE_REF = /^(?:#|issue[ \t]+#?)([1-9]\d*)$/i;
/** Longest an unread `Depends on` row is kept, matching `store.ts`. */
const UNREAD_LINE_MAX = 120;

function stripBackticks(value: string): string {
  const trimmed = value.trim();
  return trimmed.length >= 3 &&
    trimmed.startsWith('`') &&
    trimmed.endsWith('`') &&
    !trimmed.slice(1, -1).includes('`')
    ? trimmed.slice(1, -1).trim()
    : trimmed;
}

function clipUnread(line: string): string {
  const text = printable(line.trim());
  return text.length > UNREAD_LINE_MAX
    ? `${text.slice(0, UNREAD_LINE_MAX - 3)}...`
    : text;
}

export interface DependsOnTable {
  planIds: string[];
  issueIds: string[];
  unread: string[];
}

/**
 * Parse every `| Depends on | ... |` Markdown table row in an issue body.
 * Extracts plan task IDs (`PLAN_ID.words`) and `#N` / `issue N` / `issue #N`
 * issue references from comma-separated cells, ignores empty or `none` / `-` /
 * `n/a` placeholders, and records any non-empty, non-placeholder row whose
 * cell is not wholly valid (or yields neither a dispatch-read plan task ID nor
 * an issue number) in `unread`.
 */
export function dependsOnTable(
  body: string | null | undefined,
  options: { readPlanIds?: boolean } = {},
): DependsOnTable {
  const readPlanIds = options.readPlanIds ?? true;
  const planIds = new Set<string>();
  const issueIds = new Set<string>();
  const unread: string[] = [];
  for (const line of (body ?? '').split(/\r?\n/)) {
    const row = DEPENDS_ON_ROW.exec(line);
    if (!row) continue;
    const rawCell = row[1]!.trim().replace(/\|$/, '').trim();
    const cell = stripBackticks(rawCell);
    if (!cell || TABLE_NONE_CELL.test(cell)) continue;
    const rowPlans = [...new Set(rawCell.match(PLAN_ID.words) ?? [])];
    if (readPlanIds) for (const id of rowPlans) planIds.add(id);
    const parts = cell.split(',').map(stripBackticks);
    const rowIssues: string[] = [];
    let allValid = parts.length > 0;
    for (const part of parts) {
      if (!part) {
        allValid = false;
        break;
      }
      const issue = TABLE_ISSUE_REF.exec(part)?.[1];
      if (issue) {
        rowIssues.push(issue);
        continue;
      }
      if (!readPlanIds || !PLAN_ID.exact.test(part)) {
        allValid = false;
        break;
      }
    }
    if (allValid) for (const id of rowIssues) issueIds.add(id);
    const effectivePlans = readPlanIds ? rowPlans.length : 0;
    const effectiveIssues = allValid ? rowIssues.length : 0;
    if (!allValid || (effectivePlans === 0 && effectiveIssues === 0))
      unread.push(clipUnread(line));
  }
  return {
    planIds: [...planIds],
    issueIds: [...issueIds],
    unread,
  };
}

/** The plan tasks an issue says it depends on, in the order written. */
export function dependsOn(body: string | null | undefined): string[] {
  return dependsOnTable(body).planIds;
}

/**
 * The issues the store's "blocked by" dependencies name for an open task, closed
 * ones included (the caller decides what is still waiting).
 */
export function githubBlockers(
  run: Runner,
  issue: TaskInput,
  store: TaskStore = taskStore(run),
): Blockers {
  return store.blockers(asTask(issue));
}

/**
 * `issueFacts` with the blockers the store's dependencies name read for it. The
 * blockers come back too, with whether each is done as the store reports it now.
 */
export function issueFactsWithBlockers(
  run: Runner,
  issue: TaskInput,
  store: TaskStore = taskStore(run),
) {
  const task = asTask(issue);
  const blockers = store.blockers(task);
  return { ...issueFacts(task, blockers.ids), blockers };
}

/** The plan task an issue is: only a task issue is, by its title's ID. */
function planIdOf(task: Task): string | null {
  return (
    (task.labels.includes(LABELS.task) &&
      PLAN_ID.title.exec(task.title)?.[1]) ||
    null
  );
}

/**
 * How one dependency of an open issue ended for it: its issue closed as
 * completed, a pull request naming it landed on main and main still holds it,
 * or its plan task is done. `crewmill status` names it, so a lead can tell why
 * a task started while its prerequisite is still open.
 */
export type DependencyEnd =
  | { issue: string; by: 'closed' }
  | { issue: string; by: 'landed'; pr: string }
  | { issue: string; by: 'plan-task'; task: string };

/** The dependency ends a subject's `dependency_ends` field holds, in its order. */
export function dependencyEnds(value: unknown): DependencyEnd[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw: unknown): DependencyEnd[] => {
    const { issue, by, pr, task } = (raw ?? {}) as Record<string, unknown>;
    if (typeof issue !== 'string') return [];
    if (by === 'closed') return [{ issue, by }];
    if (by === 'landed' && typeof pr === 'string') return [{ issue, by, pr }];
    if (by === 'plan-task' && typeof task === 'string')
      return [{ issue, by, task }];
    return [];
  });
}

/**
 * The dependencies the last collect found ended while their issue was still
 * open (landed or plan task done). A live blocker read that sees one open is
 * not news: it was open when it ended.
 */
export function endedWhileOpen(fields: Record<string, unknown>): Set<string> {
  return new Set(
    dependencyEnds(fields.dependency_ends)
      .filter(({ by }) => by !== 'closed')
      .map(({ issue }) => issue),
  );
}

/**
 * Whether work on an open prerequisite is still under way: a pull request of
 * this repository that names it is open (a draft too), or a session holds a
 * live claim on it. A landing that left such work behind is a step of the
 * prerequisite, not its end (one of ten criteria, say, with a draft open for
 * the rest). A fork's open pull request is not the factory's work, and anyone
 * can open one naming any issue, so it holds no dependent.
 */
function workUnderWay(state: FactoryState, issue: string, now: Date) {
  return (
    liveClaim(state.subjects[`issue:${issue}`], now, state) !== null ||
    Object.values(state.subjects).some(
      (pr) =>
        pr.kind === 'pr' &&
        pr.state !== 'landed' &&
        pr.state !== 'closed' &&
        pr.fields.foreign_head !== true &&
        namesIssue(pr, issue, null),
    )
  );
}

/** What main could not judge: the prerequisite's end turned on main's landings and reverts, and main was unread. */
export const UNREAD = 'unread';

/**
 * How an open prerequisite has ended for its dependents, or null while it has
 * not. Its plan task done ends a plan-task prerequisite, and nothing else
 * first does: the plan marks the task done once landings on main name all its
 * criteria, so one that names only some of them (a split's first part) leaves
 * the rest to be done. Any other prerequisite ends once a pull request that
 * names it (its refs, closing lines or branch) has landed on main since it
 * last became open, no revert has taken that landing back and no work on it
 * is still under way: a prerequisite often stays open after its code lands,
 * for a later hosted, staging or week-long check. A landing from before a
 * reopening fixed what was filed then, not what the reopening says is broken
 * (claims.ts `landedBy`).
 *
 * `ended` says this dependent saw the prerequisite end before (closed,
 * landed or plan task done). Then any standing landing that names it (its
 * plan task too) keeps it ended: work started on it since, a fix for a failed
 * check or a reopening say, is new work on the prerequisite and does not hold
 * the dependent again, while a revert of every such landing does.
 *
 * `UNREAD` says the answer turned on main and main could not be read: the
 * dependent waits, and the caller keeps what it had seen.
 */
export function openPrerequisiteEnd(
  state: FactoryState,
  prerequisite: Task,
  main: () => MainLog | null,
  now: Date,
  ended = false,
  outsidePlans: (sha: string) => boolean | typeof UNREAD = () => false,
): DependencyEnd | null | typeof UNREAD {
  const issue = prerequisite.id;
  const plan = planIdOf(prerequisite);
  if (plan && state.subjects[`task:${plan}`]?.state === 'done')
    return { issue, by: 'plan-task', task: plan };
  if (plan && !ended) return null;
  const naming = Object.values(state.subjects).filter(
    (pr) =>
      pr.kind === 'pr' &&
      pr.state === 'landed' &&
      /^[1-9]\d*$/.test(pr.id) &&
      namesIssue(pr, issue, plan),
  );
  if (!naming.length || (!ended && workUnderWay(state, issue, now)))
    return null;
  const log = main();
  if (!log) return UNREAD;
  // When it last became open: the fold's `since`, or now for one the fold
  // still holds closed (this pass reads it reopened). One the fold does not
  // track (no factory label) has no known time: every landing counts, unless
  // GitHub says it was reopened, when none from before now does.
  const subject = state.subjects[`issue:${issue}`];
  const opened = ended
    ? NaN
    : subject?.state === 'open'
      ? Date.parse(subject.since ?? '')
      : subject || prerequisite.stateReason === 'reopened'
        ? now.getTime()
        : NaN;
  let unread = false;
  const standing = naming
    .flatMap((pr) => {
      const number = Number(pr.id);
      const landing = log.landings.get(number);
      if (
        !landing ||
        log.reverted.has(number) ||
        Date.parse(landing.at) < opened
      )
        return [];
      const branch = pr.fields.branch;
      const ownBranch =
        pr.fields.foreign_head !== true &&
        typeof branch === 'string' &&
        refsOf('', branch).includes(`issue:${issue}`);
      const closes = namesIssue(
        {
          ...pr,
          fields: {
            fixedIssues: pr.fields.fixedIssues,
            closes:
              !Array.isArray(pr.fields.fixedIssues) &&
              pr.fields.foreign_head !== true
                ? pr.fields.closes
                : undefined,
          },
        },
        issue,
        null,
      );
      if (!ownBranch && !closes) {
        const changed = outsidePlans(landing.sha);
        if (changed === UNREAD) unread = true;
        if (changed !== true) return [];
      }
      return [{ pr: pr.id, at: landing.at, number }];
    })
    .sort((a, b) => a.at.localeCompare(b.at) || a.number - b.number);
  // The latest: the landing that left no work under way.
  const last = standing.at(-1);
  if (!last) return unread ? UNREAD : null;
  return { issue, by: 'landed', pr: last.pr };
}

const REPO_NAME =
  /^(?!\.\.?$)[A-Za-z0-9][A-Za-z0-9_.-]*\/(?!\.\.?$)[A-Za-z0-9][A-Za-z0-9_.-]*$/;

interface RestPull {
  number?: unknown;
  state?: unknown;
  merged?: unknown;
  base?: { ref?: unknown; repo?: { full_name?: unknown } | null } | null;
}

/**
 * A collector-confirmed pull request subject in state, or null when absent,
 * marked `not_a_pr`, or only written with an agent-owned state (which could
 * be a mistaken bare number for an issue).
 */
function knownStatePull(state: FactoryState, id: string): SubjectState | null {
  const pull = state.subjects[`pr:${id}`];
  if (!pull || pull.kind !== 'pr' || pull.fields.not_a_pr === true) return null;
  if (
    pull.state === 'landed' ||
    pull.state === 'closed' ||
    pull.state === 'in-train' ||
    pull.state === 'draft' ||
    pull.state === 'review' ||
    pull.fields.github_open === true
  )
    return pull;
  return null;
}

/**
 * Whether GitHub reports `#id` in `repo` as a pull request merged into
 * `PRODUCT.base`. Any error, 404, open/unmerged state or other base branch
 * returns false.
 */
function mergedBasePullOnGitHub(
  run: Runner,
  repo: string,
  id: string,
): boolean {
  if (!REPO_NAME.test(repo) || !/^[1-9]\d*$/.test(id)) return false;
  try {
    const result = run('gh', ['api', `repos/${repo}/pulls/${id}`], {
      timeoutMs: 10_000,
    });
    if (result.code !== 0 || result.signal) return false;
    const pull = JSON.parse(result.stdout) as RestPull | null;
    if (!pull || typeof pull !== 'object' || Array.isArray(pull)) return false;
    if (pull.number !== Number(id)) return false;
    if (pull.state !== 'closed') return false;
    const baseRepo = pull.base?.repo?.full_name;
    if (
      baseRepo !== undefined &&
      (typeof baseRepo !== 'string' ||
        baseRepo.toLowerCase() !== repo.toLowerCase())
    )
      return false;
    return pull.merged === true && pull.base?.ref === PRODUCT.base;
  } catch {
    return false;
  }
}

/**
 * How a same-repository pull request referenced directly on `Depends on: #N`
 * has ended for its dependents, or null while it has not.
 *
 * A pull request already tracked in state (`pr:N`) must have `state === 'landed'`;
 * when absent from state, a GitHub pull read must confirm it merged into
 * `PRODUCT.base`. In both cases `main` must be readable and hold the pull
 * request's landing without having reverted it (a standing revert pull request
 * itself still counts as landed until undone). Open, closed-unmerged, non-base,
 * and not-yet-fetched merges keep the dependent waiting.
 */
export function pullPrerequisiteEnd(
  state: FactoryState,
  id: string,
  main: () => MainLog | null,
  readPull?: (id: string) => boolean,
): DependencyEnd | null | typeof UNREAD {
  if (!/^[1-9]\d*$/.test(id)) return null;
  const number = Number(id);
  const tracked = knownStatePull(state, id);
  if (tracked) {
    if (tracked.state !== 'landed') return null;
  } else if (!readPull?.(id)) {
    return null;
  }
  const log = main();
  if (!log) return UNREAD;
  if (!log.landings.has(number) || log.undone.has(number)) return null;
  return { issue: id, by: 'landed', pr: id };
}

/**
 * What one open task's labels and title say. `blockers` are the IDs of
 * the tasks store dependencies name as blocking it, merged with the body's
 * `Depends on:` line. Label rules apply here, above the TaskStore interface.
 */
export function issueFacts(issue: TaskInput, blockers: string[] = []) {
  const taskItem = asTask(issue);
  const labels = taskItem.labels;
  const roles = labelled(taskItem, LABELS.role);
  const capabilities = TASK_PROJECT.capabilities
    .filter(({ label }) => labels.includes(label))
    .map(({ name }) => name);
  const value = (prefix: string) =>
    labels.find((label) => label.startsWith(prefix))?.slice(prefix.length) ??
    null;
  // Only a task issue is its plan task: a follow-up titled with the ID is not,
  // and would be hidden once that task is done (G5).
  const task = labels.includes(LABELS.task);
  const bundle = labels.includes(BUNDLE_LABEL);
  const summary = taskItem.subTasks;
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      ? value
      : null;
  const planId = planIdOf(taskItem);
  // A plan task's dependencies are its plan's, so standalone `Depends on:` lines
  // are not read, while its Markdown `| Depends on | ... |` table row is read.
  const lines = planId
    ? { ids: [], unread: [] }
    : issueBodyDependencyLines(taskItem.body);
  const table = dependsOnTable(taskItem.body, { readPlanIds: task });
  const unread = [...table.unread, ...lines.unread];
  const ranks = labels.flatMap((label) => {
    const rank = /^rank:([1-9])$/.exec(label)?.[1];
    return rank ? [Number(rank)] : [];
  });
  return {
    subject: `issue:${taskItem.id}`,
    state: 'open',
    title: taskItem.title.slice(0, 200),
    fields: {
      backlog: tracked(taskItem),
      labels: [...labels].sort(),
      issue_parent: taskItem.parentId,
      bundle: bundle || null,
      // A goal issue (goal mode): not a task, but close-tasks closes it once
      // its filed tasks are closed.
      goal: labels.includes(GOAL_LABEL) || null,
      bundle_total: bundle ? count(summary?.total) : null,
      bundle_closed: bundle ? count(summary?.completed) : null,
      bundle_g6: labels.includes(LABELS.needsG6) || null,
      issue_closed_as:
        taskItem.state === 'closed' && taskItem.stateReason === 'completed'
          ? 'completed'
          : null,
      issue_closed_at:
        taskItem.state === 'closed' &&
        typeof taskItem.closedAt === 'string' &&
        Number.isFinite(Date.parse(taskItem.closedAt))
          ? new Date(taskItem.closedAt).toISOString()
          : null,
      task_role: roles.find(isBuilderLabel) ?? roles[0] ?? null,
      required_capabilities: capabilities.length ? capabilities : null,
      size: value(LABELS.size),
      wave: value(LABELS.wave),
      epic: value(LABELS.epic),
      plan_id: planId,
      depends_on: table.planIds,
      issue_dependencies: [
        ...new Set([...table.issueIds, ...lines.ids, ...blockers]),
      ],
      // A `Depends on:` line or `| Depends on | ... |` table row that names
      // nothing the dispatcher reads, so the issue would start without waiting
      // (issue 362): the status report and the watch's `issue-depends-unread`
      // tell the lead.
      depends_on_unread: unread.length ? unread.slice(0, 3) : null,
      rank: ranks.length ? Math.min(...ranks) : null,
      blocked_label: labels.includes(LABELS.blocked) || null,
      // Not due yet: it waits for wave 2b, or the lead parked it.
      deferred_label:
        labels.find((label) =>
          LABELS.deferred.some((deferred) => deferred === label),
        ) ?? null,
      train_priority: labels.includes(LABELS.trainPriority) || null,
      release_critical: labels.includes(LABELS.releaseCritical) || null,
      flaky: labels.includes(LABELS.flaky) || null,
      bug: labels.includes(LABELS.bug) || null,
      main_red: labels.includes(MAIN_RED_LABEL) || null,
    },
  } satisfies Observation;
}

/**
 * Whether the backlog holds an open task. It also keeps issues with a wave
 * for the plan's counts.
 */
function tracked(task: Task) {
  const labels = task.labels;
  return (
    labels.includes(LABELS.task) ||
    (!labels.includes(LABELS.epicType) &&
      labels.some(
        (label) =>
          label === BUNDLE_LABEL ||
          label === LABELS.flaky ||
          label === LABELS.bug ||
          label.startsWith(LABELS.role) ||
          label.startsWith(LABELS.wave),
      ))
  );
}

/** A plan wave's name starts with a digit (2a, 2b); any other exists only as a label. */
const labelOnly = (wave: string) => !/^\d/.test(wave);

const labelled = (task: Task, prefix: string) =>
  task.labels
    .filter((name) => name.startsWith(prefix))
    .map((name) => name.slice(prefix.length));

/**
 * The title of the epic issue that holds an issue: the one with its key in its
 * wave, else, for a plan wave, another plan wave's (a named wave's epic holds
 * only its own).
 */
function epicTitles(tasks: Task[]) {
  const epics = tasks
    .filter((task) => labelled(task, LABELS.type).includes('epic'))
    .sort((a, b) => Number(a.id) - Number(b.id));
  const plan = (wave: string) => /^\d/.test(wave);
  return (wave: string, key: string): string | null => {
    const same = epics.filter((epic) =>
      labelled(epic, LABELS.epic).includes(key),
    );
    const found =
      same.find((epic) => labelled(epic, LABELS.wave).includes(wave)) ??
      (plan(wave)
        ? same.find((epic) => labelled(epic, LABELS.wave).every(plan))
        : undefined);
    return found?.title.slice(0, 200) ?? null;
  };
}

/**
 * Collect backlog observations from any TaskStore implementation. `mainLog`
 * reads main's landings and reverts; it runs at most once a pass, and only
 * when an open prerequisite has a landed pull request naming it. Without it,
 * or when it throws, a landing ends no dependency.
 */
export function collectBacklog(
  store: TaskStore,
  state: FactoryState,
  mainLog?: () => MainLog,
  now = new Date(),
  outsidePlans?: (sha: string) => boolean | typeof UNREAD,
  run?: Runner,
): Observation[] {
  let main: MainLog | null | undefined;
  const mainOnce = () => {
    if (main === undefined)
      try {
        main = mainLog ? mainLog() : null;
      } catch {
        // An unmatched revert or an unreadable main judges no landing, so the
        // dependents wait as they would without one (the plan collector
        // reports an unmatched revert).
        main = null;
      }
    return main;
  };
  const all = store.list({ state: 'open' });
  const titleOf = epicTitles(all);
  // One read of a task's blockers per pass, however often it is observed.
  const blockers = new Map<string, Blockers>();
  const facts = (task: Task) => {
    if (!blockers.has(task.id)) blockers.set(task.id, store.blockers(task));
    const observation = issueFacts(task, blockers.get(task.id)?.ids);
    const { wave, epic } = observation.fields;
    return {
      ...observation,
      fields: {
        ...observation.fields,
        epic_title: wave && epic ? titleOf(wave, epic) : null,
      },
    };
  };
  const open = new Map(all.map((task) => [`issue:${task.id}`, task]));
  const held = all.filter(tracked);
  const observations: Observation[] = [];
  const holding = new Set(held.map((task) => `issue:${task.id}`));
  // The closed issues of each label-only wave an open issue (or its epic)
  // names, with their labels as they are now. A completed one counts as
  // done; one closed as not planned (superseded, a duplicate) leaves the
  // counts, since it is not progress.
  const waves = new Set(
    all.flatMap((task) => labelled(task, LABELS.wave)).filter(labelOnly),
  );
  const closed = new Set<string>();
  const completed = new Map(all.map((task) => [task.id, false]));
  for (const wave of [...waves].sort())
    for (const task of store.list({
      state: 'closed',
      label: `${LABELS.wave}${wave}`,
    })) {
      const key = `issue:${task.id}`;
      if (open.has(key)) continue;
      const isCompleted = task.stateReason === 'completed';
      const notPlanned =
        task.stateReason === 'not_planned' || task.stateReason === 'duplicate';
      completed.set(task.id, isCompleted);
      if (closed.has(key) || !tracked(task)) continue;
      closed.add(key);
      if (!notPlanned) observations.push({ ...facts(task), state: 'closed' });
      else if (state.subjects[key]?.fields.backlog === true)
        observations.push({
          subject: key,
          state: 'closed',
          fields: { ...facts(task).fields, backlog: null },
        });
    }
  const bundles = new Set(
    all
      .filter((task) => task.labels.includes(BUNDLE_LABEL))
      .map(({ id }) => id),
  );
  for (const task of all) {
    const parent = task.parentId;
    const key = `issue:${task.id}`;
    // A goal is seen outside the backlog (backlog false), so close-tasks
    // knows it is open and its close is observed.
    if (
      !holding.has(key) &&
      ((parent && bundles.has(parent)) || task.labels.includes(GOAL_LABEL))
    ) {
      observations.push(facts(task));
      holding.add(key);
    }
  }
  // A prerequisite read outside the open list, when it turned out open.
  const readOpen = new Map<string, Task>();
  // IDs already confirmed to be real issues (open list, closed wave list,
  // GitHub blockers, or a successful `store.get` read), never pull requests.
  const knownIssues = new Set(completed.keys());
  // How each open prerequisite has ended, read once a pass for all its
  // dependents that saw it end before, and once for the rest.
  const openEnds = new Map<string, ReturnType<typeof openPrerequisiteEnd>>();
  const openEnd = (id: string, ended: boolean) => {
    const prerequisite = open.get(`issue:${id}`) ?? readOpen.get(id);
    if (!prerequisite) return null;
    const key = `${id} ${ended}`;
    if (!openEnds.has(key))
      openEnds.set(
        key,
        openPrerequisiteEnd(
          state,
          prerequisite,
          mainOnce,
          now,
          ended,
          outsidePlans,
        ),
      );
    return openEnds.get(key) ?? null;
  };
  // How each direct pull-request prerequisite has ended, read once a pass.
  const pullEnds = new Map<string, ReturnType<typeof pullPrerequisiteEnd>>();
  const readPull =
    run && store.kind === 'github-issues'
      ? (id: string) => mergedBasePullOnGitHub(run, store.target, id)
      : undefined;
  const pullEnd = (id: string) => {
    if (!pullEnds.has(id))
      pullEnds.set(id, pullPrerequisiteEnd(state, id, mainOnce, readPull));
    return pullEnds.get(id) ?? null;
  };
  for (const task of held) {
    const observation = facts(task);
    const dependencies = observation.fields.issue_dependencies;
    // A blocker's own state came with the read, so it needs no read of its own.
    for (const [id, done] of blockers.get(task.id)?.completed ?? []) {
      knownIssues.add(id);
      // A blocker seen open now waits, whatever an earlier read this pass said.
      if (!completed.has(id) || !done) completed.set(id, done);
    }
    const ends: DependencyEnd[] = [];
    // The dependencies this issue saw end before, and still sees ended or
    // could not judge this pass (main unread): it does not forget an end a
    // pass without main could not confirm.
    const earlier = state.subjects[observation.subject]?.fields;
    const before = new Set(
      Array.isArray(earlier?.dependencies_seen_ended)
        ? earlier.dependencies_seen_ended.filter(
            (id): id is string => typeof id === 'string',
          )
        : [],
    );
    const seen: string[] = [];
    const waiting = dependencies.filter((id) => {
      // Reuse this pass's open and closed lists. A prerequisite outside
      // those lists gets a single store read shared by all its dependents,
      // unless state already tracks it as a pull request.
      if (!completed.has(id) && /^[1-9]\d*$/.test(id)) {
        if (knownStatePull(state, id)) {
          completed.set(id, false);
        } else {
          const prerequisite = store.get(id);
          if (prerequisite) knownIssues.add(id);
          if (prerequisite?.state === 'open') readOpen.set(id, prerequisite);
          completed.set(
            id,
            prerequisite?.state === 'closed' &&
              prerequisite.stateReason === 'completed',
          );
        }
      }
      if (completed.get(id)) {
        ends.push({ issue: id, by: 'closed' });
        seen.push(id);
        return false;
      }
      const end =
        open.has(`issue:${id}`) || readOpen.has(id)
          ? openEnd(id, before.has(id))
          : !knownIssues.has(id) && /^[1-9]\d*$/.test(id)
            ? pullEnd(id)
            : null;
      if (end === UNREAD) {
        if (before.has(id)) seen.push(id);
        return true;
      }
      if (end) {
        ends.push(end);
        seen.push(id);
      }
      return !end;
    });
    observations.push({
      ...observation,
      fields: {
        ...observation.fields,
        waiting_for_issues: waiting,
        dependency_ends: ends.length ? ends : null,
        dependencies_seen_ended: seen.length ? seen : null,
      },
    });
  }
  // A known issue outside the backlog can still close or reopen.
  // Keep its state and labels current with backlog false so it stays out
  // of the plan's counts.
  for (const [key, subject] of Object.entries(state.subjects))
    if (
      subject.kind === 'issue' &&
      !holding.has(key) &&
      !closed.has(key) &&
      ((subject.state === 'open' &&
        typeof subject.fields.backlog === 'boolean') ||
        (subject.state === 'closed' && open.has(key)))
    ) {
      const still = open.get(key);
      if (!still) {
        if (
          subject.fields.bundle === true ||
          state.subjects[`issue:${String(subject.fields.issue_parent)}`]?.fields
            .bundle === true
        ) {
          const fresh = store.get(subject.id);
          if (fresh?.state === 'closed')
            observations.push({ ...facts(fresh), state: 'closed' });
        } else observations.push({ subject: key, state: 'closed' });
        continue;
      }
      // Seen, so its close is still observed, but not counted.
      const seen = facts(still);
      observations.push({
        ...seen,
        fields: { ...seen.fields, backlog: false },
      });
    }
  // Resolve the graph after reading closures, so every task reflects this pass.
  if (run) {
    const issues = new Map(observations.map((item) => [item.subject, item]));
    const roles = [
      ...new Set(PROJECT_CONFIG.builderSeats.map((seat) => seat.label)),
    ];
    let login: string | undefined;
    for (const task of all) {
      const fields = issues.get('issue:' + task.id)?.fields;
      if (!fields) continue;
      const previous = state.subjects['issue:' + task.id]?.fields;
      if (!task.labels.includes(GOAL_LABEL)) {
        if (previous?.goal_tasks) fields.goal_tasks = null;
        if (previous?.goal_plan) fields.goal_plan = null;
        continue;
      }
      try {
        login ??= factoryLogin(run);
        // Filing is authoritative even if the design can no longer be read.
        const records = readRecords(store, task.id, login);
        fields.goal_tasks = records.filed?.issues ?? null;
        fields.goal_plan = goalPlan({ run, store, roles }, task.id, {
          records,
          repo: store.target,
          state,
          open: all,
          login,
          issues,
          now,
        });
      } catch {
        // A failed design read must not prevent the backlog from updating.
        if (!filedGraph(previous?.goal_plan))
          fields.goal_plan = { error: 'Could not refresh the goal plan.' };
      }
    }
  }
  return observations;
}

export const backlog: Collector = {
  name: 'backlog',
  collect({ run, state, paths, now }) {
    const skipped = rateProblem(run);
    if (skipped) return { observations: [], skipped };
    const changes = new Map<string, boolean | typeof UNREAD>();
    const plans = new Set(['docs/plans']);
    const directory = PRODUCT.plansDir.replace(/\/+$/, '');
    if (
      directory
        .split('/')
        .every(
          (part) =>
            part && part !== '.' && part !== '..' && !part.includes('\0'),
        )
    )
      plans.add(directory);
    const outsidePlans = (sha: string) => {
      if (!/^[0-9a-f]{40}$/.test(sha)) return UNREAD;
      if (!changes.has(sha)) {
        const diff = run('git', [
          'diff',
          '--name-only',
          '-z',
          '--no-relative',
          '--no-renames',
          '--no-ext-diff',
          '--no-textconv',
          `${sha}^1`,
          sha,
          '--',
        ]);
        if (diff.code !== 0 || diff.signal) changes.set(sha, UNREAD);
        else {
          const paths = diff.stdout.split('\0');
          changes.set(
            sha,
            paths.some(
              (path) =>
                path && ![...plans].some((dir) => path.startsWith(`${dir}/`)),
            ),
          );
        }
      }
      return changes.get(sha)!;
    };
    return {
      observations: collectBacklog(
        taskStore(run),
        state,
        () => readMain(state, run, paths.root),
        now,
        outsidePlans,
        run,
      ),
    };
  },
};
