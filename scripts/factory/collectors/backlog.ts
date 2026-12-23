// The backlog collector (step5-design.md section 1): every open `type:task`
// issue and every open role-labelled issue, bug or flaky test, epics aside,
// with the facts its labels carry. An agent cannot write
// these fields (COLLECTOR_FIELDS), so a claim cannot move an issue to another
// role or past a `blocked` label. An issue it has seen and that is no longer in
// that set is closed. For a wave that exists only as a label it also reads the wave's closed issues, so the dashboard counts
// work done before the collector saw it, or labelled after it closed.
import { PLAN_ID, PRODUCT, PRODUCT_REPO, TASK_PROJECT } from '../project.ts';
import { isBuilderLabel } from '../claims.ts';
import { BUNDLE_LABEL, issueParent, MAX_BUNDLE_MEMBERS } from '../bundles.ts';
import { type Collector, type Observation } from '../collect.ts';
import { MAIN_RED_LABEL } from '../main-health.ts';
import { json, type Runner } from '../runner.ts';
import { rateProblem } from './github.ts';

interface Issue {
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

export interface RestIssue extends Issue {
  id?: number;
  repository_url?: string;
  pull_request?: unknown;
  comments?: number;
  state?: string;
}

/** A closed issue, and whether it was closed as not planned. */
interface ClosedIssue extends Issue {
  notPlanned: boolean;
  completed: boolean;
}

type ReadIssue = RestIssue & { state: 'open' | 'closed' };
const MAX_PAGES = 20;
const REPOSITORY_URL = `https://api.github.com/repos/${PRODUCT_REPO}`;

/** Read exactly one issue, leaving unavailable or malformed results undecided. */
export function readIssue(run: Runner, id: string): ReadIssue | null {
  if (!/^[1-9]\d*$/.test(id)) return null;
  try {
    const result = run('gh', ['api', `repos/${PRODUCT_REPO}/issues/${id}`], {
      timeoutMs: 10_000,
    });
    if (result.code !== 0) return null;
    const issue = JSON.parse(result.stdout) as RestIssue | null;
    return validIssue(issue) && String(issue.number) === id ? issue : null;
  } catch {
    return null;
  }
}

function validIssue(issue: RestIssue | null | undefined): issue is ReadIssue {
  return (
    !!issue &&
    Number.isSafeInteger(issue.number) &&
    issue.number > 0 &&
    (issue.repository_url === undefined ||
      issue.repository_url === REPOSITORY_URL) &&
    issue.pull_request === undefined &&
    (issue.state === 'open' || issue.state === 'closed') &&
    typeof issue.title === 'string' &&
    (issue.comments === undefined ||
      (Number.isSafeInteger(issue.comments) && issue.comments >= 0)) &&
    (issue.body == null || typeof issue.body === 'string') &&
    Array.isArray(issue.labels) &&
    issue.labels.every((label) => typeof label?.name === 'string')
  );
}

/** One bounded, complete list for an eligible bundle, with authoritative issue bodies. */
export function readBundleMembers(
  run: Runner,
  parent: RestIssue,
): ReadIssue[] | null {
  const total = parent.sub_issues_summary?.total;
  if (
    typeof total !== 'number' ||
    !Number.isSafeInteger(total) ||
    total < 1 ||
    total > MAX_BUNDLE_MEMBERS
  )
    return null;
  try {
    const result = json<RestIssue[]>(run, 'gh', [
      'api',
      `repos/${PRODUCT_REPO}/issues/${parent.number}/sub_issues?per_page=${MAX_BUNDLE_MEMBERS + 1}`,
    ]);
    if (
      !Array.isArray(result) ||
      result.length !== total ||
      new Set(result.map((member) => member?.number)).size !== total ||
      !result.every(
        (member): member is ReadIssue =>
          validIssue(member) &&
          member.repository_url === REPOSITORY_URL &&
          issueParent(member.parent_issue_url) === String(parent.number),
      )
    )
      return null;
    return result;
  } catch {
    return null;
  }
}

/**
 * Read every open non-PR issue via GitHub REST (zero GraphQL cost).
 * Fails closed if the open list exceeds MAX_PAGES so a truncated list can never
 * falsely close open issues.
 */
export function openIssues(run: Runner): Issue[] {
  const byNumber = new Map<number, Issue>();
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const listed = json<RestIssue[]>(run, 'gh', [
      'api',
      `repos/${PRODUCT_REPO}/issues?state=open&sort=created&direction=asc&per_page=100&page=${page}`,
    ]);
    for (const item of listed) {
      if (item.pull_request !== undefined) continue;
      byNumber.set(item.number, {
        number: item.number,
        title: item.title,
        labels: item.labels ?? [],
        body: item.body ?? null,
        parent_issue_url: item.parent_issue_url,
        sub_issues_summary: item.sub_issues_summary,
        issue_dependencies_summary: item.issue_dependencies_summary,
        closed_at: item.closed_at,
        state_reason: item.state_reason,
      });
    }
    if (listed.length < 100) return [...byNumber.values()];
  }
  throw new Error(`open issues did not fit in ${MAX_PAGES} REST pages`);
}

/**
 * Read the closed non-PR issues that carry one label, via GitHub REST like
 * `openIssues`, and fail closed past MAX_PAGES the same way.
 */
export function closedIssues(run: Runner, label: string): ClosedIssue[] {
  const byNumber = new Map<number, ClosedIssue>();
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const listed = json<RestIssue[]>(run, 'gh', [
      'api',
      `repos/${PRODUCT_REPO}/issues?state=closed&labels=${encodeURIComponent(label)}&sort=created&direction=asc&per_page=100&page=${page}`,
    ]);
    for (const item of listed) {
      if (item.pull_request !== undefined) continue;
      byNumber.set(item.number, {
        number: item.number,
        title: item.title,
        labels: item.labels ?? [],
        body: item.body ?? null,
        parent_issue_url: item.parent_issue_url,
        sub_issues_summary: item.sub_issues_summary,
        closed_at: item.closed_at,
        state_reason: item.state_reason,
        completed: item.state_reason === 'completed',
        // Closed as not planned or as a duplicate: not progress.
        notPlanned:
          item.state_reason === 'not_planned' ||
          item.state_reason === 'duplicate',
      });
    }
    if (listed.length < 100) return [...byNumber.values()];
  }
  throw new Error(
    `closed ${label} issues did not fit in ${MAX_PAGES} REST pages`,
  );
}

const { labels: LABELS } = PRODUCT;
/** The plan's issue body is a table; its "Depends on" row names the tasks. */
const DEPENDS_ON = /^\|\s*Depends on\s*\|(.*)\|\s*$/im;

/** The plan tasks an issue says it depends on, in the order written. */
export function dependsOn(body: string | null | undefined): string[] {
  const row = DEPENDS_ON.exec(body ?? '');
  return row ? [...new Set(row[1].match(PLAN_ID.words) ?? [])] : [];
}

/** Standalone dependency lines on a non-plan issue, retaining their stated order. */
function issueDependencies(body: Issue['body']): string[] {
  const lines = (body ?? '').matchAll(
    /^Depends on:[ \t]*(#[1-9]\d*(?:[ \t]*,[ \t]*#[1-9]\d*)*)[ \t]*\r?$/gim,
  );
  return [
    ...new Set(
      Array.from(lines).flatMap((line) => line[1]!.match(/\d+/g) ?? []),
    ),
  ];
}

const BLOCKER_PAGE = 100;
const API_REPOS = 'https://api.github.com/repos/';

/** The issues blocking one issue, and which of them are done. */
export interface Blockers {
  /**
   * An issue of this repository by its number, one of another repository as
   * `owner/repo#number` (GitHub allows it; its number means nothing here).
   */
  ids: string[];
  /** Each blocker as GitHub reports it now: closed as completed. */
  completed: Map<string, boolean>;
}

/**
 * The issues GitHub's "blocked by" dependencies name for an open issue, closed
 * ones included (the caller decides what is still waiting). Only an open issue
 * whose summary counts a blocker costs a read. A failed, short, truncated or
 * malformed read throws, so an issue is never offered as free for want of
 * knowing its blockers.
 */
export function githubBlockers(run: Runner, issue: Issue): Blockers {
  const none: Blockers = { ids: [], completed: new Map() };
  if (!Number.isSafeInteger(issue.number) || issue.number < 1)
    throw new Error('blockers asked for an issue without a valid number');
  const total = issue.issue_dependencies_summary?.total_blocked_by;
  if (
    issue.state === 'closed' ||
    typeof total !== 'number' ||
    !Number.isSafeInteger(total) ||
    total < 1
  )
    return none;
  const fail = (why: string): never => {
    throw new Error(`blockers of issue ${issue.number} ${why}`);
  };
  const listed = json<RestIssue[]>(run, 'gh', [
    'api',
    `repos/${PRODUCT_REPO}/issues/${issue.number}/dependencies/blocked_by?per_page=${BLOCKER_PAGE}`,
  ]);
  if (!Array.isArray(listed) || listed.length >= BLOCKER_PAGE)
    return fail('did not fit one page');
  if (listed.length !== total)
    return fail(`were ${listed.length} where GitHub counts ${total}`);
  const blockers: Blockers = { ids: [], completed: new Map() };
  for (const blocker of listed) {
    const url = blocker?.repository_url;
    const own = url === REPOSITORY_URL;
    const other = typeof url === 'string' ? url.slice(API_REPOS.length) : '';
    if (
      !blocker ||
      !Number.isSafeInteger(blocker.number) ||
      blocker.number < 1 ||
      blocker.pull_request !== undefined ||
      (blocker.state !== 'open' && blocker.state !== 'closed') ||
      (!own &&
        !(
          typeof url === 'string' &&
          url.startsWith(API_REPOS) &&
          /^[\w.-]+\/[\w.-]+$/.test(other)
        )) ||
      (own && blocker.number === issue.number)
    )
      return fail('were malformed');
    const id = own ? String(blocker.number) : `${other}#${blocker.number}`;
    // A repeat would hide a blocker the count includes.
    if (blockers.completed.has(id)) return fail('named one blocker twice');
    blockers.ids.push(id);
    blockers.completed.set(
      id,
      blocker.state === 'closed' && blocker.state_reason === 'completed',
    );
  }
  return blockers;
}

/**
 * `issueFacts` with the blockers GitHub's dependencies name read for it. The
 * blockers come back too, with whether each is done as GitHub reports it now.
 */
export function issueFactsWithBlockers(run: Runner, issue: Issue) {
  const blockers = githubBlockers(run, issue);
  return { ...issueFacts(issue, blockers.ids), blockers };
}

/**
 * What one open issue's labels and title say. `blockers` are the numbers of
 * the issues GitHub's dependencies name as blocking it, merged with the body's
 * `Depends on:` line.
 */
export function issueFacts(issue: Issue, blockers: string[] = []) {
  const labels = issue.labels.map((label) => label.name);
  const roles = labelled(issue, LABELS.role);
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
  const summary = issue.sub_issues_summary;
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      ? value
      : null;
  const planId = (task && PLAN_ID.title.exec(issue.title)?.[1]) || null;
  const ranks = labels.flatMap((label) => {
    const rank = /^rank:([1-9])$/.exec(label)?.[1];
    return rank ? [Number(rank)] : [];
  });
  return {
    subject: `issue:${issue.number}`,
    state: 'open',
    title: issue.title.slice(0, 200),
    fields: {
      backlog: tracked(issue),
      labels: [...labels].sort(),
      issue_parent: issueParent(issue.parent_issue_url),
      bundle: bundle || null,
      bundle_total: bundle ? count(summary?.total) : null,
      bundle_closed: bundle ? count(summary?.completed) : null,
      bundle_g6: labels.includes(LABELS.needsG6) || null,
      issue_closed_as: issue.state_reason === 'completed' ? 'completed' : null,
      issue_closed_at:
        typeof issue.closed_at === 'string' &&
        Number.isFinite(Date.parse(issue.closed_at))
          ? new Date(issue.closed_at).toISOString()
          : null,
      task_role: roles.find(isBuilderLabel) ?? roles[0] ?? null,
      required_capabilities: capabilities.length ? capabilities : null,
      size: value(LABELS.size),
      wave: value(LABELS.wave),
      epic: value(LABELS.epic),
      plan_id: planId,
      depends_on: task ? dependsOn(issue.body) : [],
      issue_dependencies: [
        ...new Set([
          ...(planId ? [] : issueDependencies(issue.body)),
          ...blockers,
        ]),
      ],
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
 * Whether the backlog holds an open issue. It also keeps issues with a wave
 * for the plan's counts.
 */
function tracked(issue: Issue) {
  const labels = issue.labels.map((label) => label.name);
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

const labelled = (issue: Issue, prefix: string) =>
  issue.labels
    .map((label) => label.name)
    .filter((name) => name.startsWith(prefix))
    .map((name) => name.slice(prefix.length));

/**
 * The title of the epic issue that holds an issue: the one with its key in its
 * wave, else, for a plan wave, another plan wave's (a named wave's epic holds
 * only its own).
 */
function epicTitles(issues: Issue[]) {
  const epics = issues
    .filter((issue) => labelled(issue, LABELS.type).includes('epic'))
    .sort((a, b) => a.number - b.number);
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

export const backlog: Collector = {
  name: 'backlog',
  collect({ run, state }) {
    const skipped = rateProblem(run);
    if (skipped) return { observations: [], skipped };
    const all = openIssues(run);
    const titleOf = epicTitles(all);
    // One read of an issue's blockers per pass, however often it is observed.
    const blockers = new Map<number, Blockers>();
    const facts = (issue: Issue) => {
      if (!blockers.has(issue.number))
        blockers.set(issue.number, githubBlockers(run, issue));
      const observation = issueFacts(issue, blockers.get(issue.number)?.ids);
      const { wave, epic } = observation.fields;
      return {
        ...observation,
        fields: {
          ...observation.fields,
          epic_title: wave && epic ? titleOf(wave, epic) : null,
        },
      };
    };
    const open = new Map(all.map((issue) => [`issue:${issue.number}`, issue]));
    const held = all.filter(tracked);
    const observations: Observation[] = [];
    const holding = new Set(held.map((issue) => `issue:${issue.number}`));
    // The closed issues of each label-only wave an open issue (or its epic)
    // names, with their labels as they are now. A completed one counts as
    // done; one closed as not planned (superseded, a duplicate) leaves the
    // counts, since it is not progress.
    const waves = new Set(
      all.flatMap((issue) => labelled(issue, LABELS.wave)).filter(labelOnly),
    );
    const closed = new Set<string>();
    const completed = new Map(
      all.map((issue) => [String(issue.number), false]),
    );
    for (const wave of [...waves].sort())
      for (const issue of closedIssues(run, `${LABELS.wave}${wave}`)) {
        const key = `issue:${issue.number}`;
        if (open.has(key)) continue;
        completed.set(String(issue.number), issue.completed);
        if (closed.has(key) || !tracked(issue)) continue;
        closed.add(key);
        if (!issue.notPlanned)
          observations.push({ ...facts(issue), state: 'closed' });
        else if (state.subjects[key]?.fields.backlog === true)
          observations.push({
            subject: key,
            state: 'closed',
            fields: { ...facts(issue).fields, backlog: null },
          });
      }
    const bundles = new Set(
      all
        .filter((issue) =>
          issue.labels.some(({ name }) => name === BUNDLE_LABEL),
        )
        .map(({ number }) => String(number)),
    );
    for (const issue of all) {
      const parent = issueParent(issue.parent_issue_url);
      const key = `issue:${issue.number}`;
      if (!holding.has(key) && parent && bundles.has(parent)) {
        observations.push(facts(issue));
        holding.add(key);
      }
    }
    for (const issue of held) {
      const observation = facts(issue);
      const dependencies = observation.fields.issue_dependencies;
      // A blocker's own state came with the read, so it needs no read of its own.
      for (const [id, done] of blockers.get(issue.number)?.completed ?? [])
        // A blocker seen open now waits, whatever an earlier read this pass said.
        if (!completed.has(id) || !done) completed.set(id, done);
      const waiting = dependencies.filter((id) => {
        // Reuse this pass's open and closed lists. A prerequisite outside
        // those lists gets a single REST read shared by all its dependents.
        if (!completed.has(id) && /^[1-9]\d*$/.test(id)) {
          const prerequisite = readIssue(run, id);
          completed.set(
            id,
            prerequisite?.state === 'closed' &&
              prerequisite.state_reason === 'completed',
          );
        }
        return !completed.get(id);
      });
      observations.push({
        ...observation,
        fields: { ...observation.fields, waiting_for_issues: waiting },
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
            state.subjects[`issue:${String(subject.fields.issue_parent)}`]
              ?.fields.bundle === true
          ) {
            const fresh = readIssue(run, subject.id);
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
    return { observations };
  },
};
