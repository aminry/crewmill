// GitHub Issues implementation of TaskStore.
// This is the one module allowed to call GitHub issue endpoints for tasks.
// Label interpretation and the public text guard stay above the interface
// (`guard.ts`, `collectors/backlog.ts`, `claims.ts`, `close-tasks.ts`, etc.).
import { json, type Runner } from '../runner.ts';
import {
  issueBodyDependencies,
  TaskAttachError,
  TaskStoreWriteError,
  type CloseReason,
  type ClosingTask,
  type CommentFilter,
  type NewTask,
  type PullRef,
  type Task,
  type TaskBlockers,
  type TaskChange,
  type TaskChangePage,
  type TaskClosure,
  type TaskComment,
  type TaskFilter,
  type TaskInspection,
  type TaskSearchOptions,
  type TaskState,
  type TaskStateReason,
  type TaskStore,
} from './store.ts';

const REPO_SEGMENT = /^(?!\.\.?$)[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const ISSUE_ID = /^[1-9]\d*$/;
const BOUNDED_ISSUE_ID = /^[1-9]\d{0,6}$/;
const COMMENT_ID = /^[1-9]\d{0,14}$/;
const SHA = /^[0-9a-f]{40}$/;
const API_REPOS = 'https://api.github.com/repos/';
const ISSUE_API_URL =
  /^https:\/\/api\.github\.com\/repos\/([\w.-]+\/[\w.-]+)\/issues\/([1-9]\d{0,6})$/i;

function isValidRepo(repo: string): boolean {
  const parts = repo.split('/');
  return (
    parts.length === 2 &&
    REPO_SEGMENT.test(parts[0]!) &&
    REPO_SEGMENT.test(parts[1]!)
  );
}

const MAX_PAGES = 20;
const BLOCKER_PAGE = 100;
/** How many times a sub-issue link is posted before it counts as failed. */
const LINK_TRIES = 2;
const VALID_STATES = new Set(['open', 'closed', 'all']);
const VALID_SORTS = new Set(['created', 'updated']);
const VALID_DIRECTIONS = new Set(['asc', 'desc']);
const CLI_CLOSE_REASON: Record<CloseReason, string> = {
  completed: 'completed',
  not_planned: 'not planned',
};

function isSafeFilterLabel(label: string): boolean {
  if (!label || label === '.' || label === '..' || label.startsWith('-'))
    return false;
  for (let i = 0; i < label.length; i += 1) {
    const code = label.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

interface RestIssue {
  author_association?: unknown;
  id?: number;
  number: number;
  title?: string;
  labels?: { name: string }[];
  body?: string | null;
  parent_issue_url?: string | null;
  sub_issues_summary?: { total: number; completed: number };
  issue_dependencies_summary?: { total_blocked_by?: number };
  repository_url?: string;
  pull_request?: unknown;
  comments?: number;
  state?: string;
  closed_at?: string | null;
  updated_at?: string | null;
  state_reason?: string | null;
  user?: { login?: unknown } | null;
}

interface RestComment {
  id?: unknown;
  body?: unknown;
  author_association?: unknown;
  user?: { login?: unknown } | null;
  created_at?: unknown;
  updated_at?: unknown;
  html_url?: unknown;
  issue_url?: unknown;
}

function normalizeStateReason(raw: unknown): TaskStateReason {
  if (typeof raw !== 'string') return null;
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

function parseParent(
  url: unknown,
  repoUrl: string,
): { parentId: string | null; hasForeignParent: boolean } {
  if (typeof url !== 'string' || !url)
    return { parentId: null, hasForeignParent: false };
  const prefix = `${repoUrl}/issues/`;
  if (url.startsWith(prefix)) {
    const id = url.slice(prefix.length);
    if (BOUNDED_ISSUE_ID.test(id))
      return { parentId: id, hasForeignParent: false };
  }
  return { parentId: null, hasForeignParent: true };
}

function validFullIssue(
  issue: RestIssue | null | undefined,
  repoUrl: string,
): issue is RestIssue & {
  state: TaskState;
  title: string;
  labels: { name: string }[];
} {
  return (
    !!issue &&
    Number.isSafeInteger(issue.number) &&
    issue.number > 0 &&
    (issue.repository_url === undefined || issue.repository_url === repoUrl) &&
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

function toTask(
  item: RestIssue,
  repoUrl: string,
  fallbackState: TaskState = 'open',
): Task {
  const { parentId, hasForeignParent } = parseParent(
    item.parent_issue_url,
    repoUrl,
  );
  const lowerState =
    typeof item.state === 'string' ? item.state.toLowerCase() : '';
  const state: TaskState =
    lowerState === 'open' || lowerState === 'closed'
      ? lowerState
      : fallbackState;
  return {
    id: String(item.number),
    title: typeof item.title === 'string' ? item.title : '',
    body: item.body ?? null,
    state,
    stateReason: normalizeStateReason(item.state_reason),
    labels: Array.isArray(item.labels)
      ? item.labels
          .filter((label) => typeof label?.name === 'string')
          .map((label) => label.name)
      : [],
    parentId,
    ...(hasForeignParent ? { hasForeignParent: true } : {}),
    ...(item.sub_issues_summary !== undefined
      ? { subTasks: item.sub_issues_summary }
      : {}),
    ...(item.issue_dependencies_summary?.total_blocked_by !== undefined
      ? { blockedByCount: item.issue_dependencies_summary.total_blocked_by }
      : {}),
    ...(item.comments !== undefined ? { commentCount: item.comments } : {}),
    ...(item.closed_at !== undefined ? { closedAt: item.closed_at } : {}),
    ...(item.updated_at !== undefined ? { updatedAt: item.updated_at } : {}),
    ...(typeof item.author_association === 'string'
      ? { authorAssociation: item.author_association }
      : {}),
    ...(typeof item.user?.login === 'string'
      ? { authorLogin: item.user.login }
      : {}),
  };
}

const CLOSURE_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      number
      closed
      state
      stateReason
      timelineItems(last: 1, itemTypes: [CLOSED_EVENT]) {
        nodes {
          ... on ClosedEvent {
            closer {
              __typename
              ... on Commit { oid repository { nameWithOwner } }
              ... on PullRequest {
                merged
                number
                body
                repository { nameWithOwner }
                mergeCommit { oid }
              }
            }
          }
        }
      }
    }
  }
}`;

const CLOSING_ISSUES_QUERY =
  'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { headRefOid closingIssuesReferences(first: 100) { totalCount nodes { number repository { nameWithOwner } } } } } }';

/** Create an unguarded GitHub Issues TaskStore for `repo`. Prefer `taskStore()` for guarded access. */
export function createGitHubTaskStore(run: Runner, repo: string): TaskStore {
  if (!isValidRepo(repo))
    throw new Error(`invalid GitHub repository: ${JSON.stringify(repo)}`);
  const repoUrl = `${API_REPOS}${repo}`;
  /** GitHub internal database IDs per issue number, for sub-issue attachment/detachment. */
  const dbIds = new Map<string, number>();

  const rememberDbId = (item: RestIssue) => {
    if (
      Number.isSafeInteger(item.number) &&
      item.number > 0 &&
      Number.isSafeInteger(item.id) &&
      item.id! > 0
    )
      dbIds.set(String(item.number), item.id!);
  };

  const assertIssueId = (id: string) => {
    if (!ISSUE_ID.test(id))
      throw new Error(`invalid GitHub issue number: ${JSON.stringify(id)}`);
  };

  /**
   * Link an issue under a parent: null once GitHub holds the link, else why
   * not. GitHub refuses a link it already holds (one an earlier try made, or a
   * call whose answer was lost), so a refusal is read back. A link still
   * missing is tried once more, unless the issue is under another parent,
   * which a second try does not change.
   */
  const linkSubIssue = (parentId: string, childId: string): string | null => {
    if (!dbIds.has(childId)) store.get(childId);
    const subIssueId = dbIds.get(childId);
    if (subIssueId === undefined)
      return `GitHub did not supply the internal ID of #${childId}`;
    let reason = '';
    for (let attempt = 0; attempt < LINK_TRIES; attempt += 1) {
      const result = run(
        'gh',
        [
          'api',
          '--method',
          'POST',
          `repos/${repo}/issues/${parentId}/sub_issues`,
          '-F',
          `sub_issue_id=${subIssueId}`,
        ],
        { timeoutMs: 10_000 },
      );
      if (result.code === 0) return null;
      reason = result.stderr.trim() || `exit ${result.code}`;
      const child = store.get(childId);
      if (child?.parentId === parentId) return null;
      if (child?.parentId)
        return `#${childId} is under #${child.parentId}: ${reason}`;
      if (child?.hasForeignParent)
        return `#${childId} is under an issue of another repository: ${reason}`;
    }
    return reason;
  };

  const store: TaskStore = {
    kind: 'github-issues',
    target: repo,

    list(filter: TaskFilter): Task[] {
      const state = filter.state ?? 'open';
      const sort = filter.sort ?? 'created';
      const direction = filter.direction ?? 'asc';
      if (!VALID_STATES.has(state))
        throw new Error(`invalid state filter: ${String(state)}`);
      if (!VALID_SORTS.has(sort))
        throw new Error(`invalid sort filter: ${String(sort)}`);
      if (!VALID_DIRECTIONS.has(direction))
        throw new Error(`invalid direction filter: ${String(direction)}`);
      const maxPages = filter.maxPages ?? MAX_PAGES;
      if (
        !Number.isSafeInteger(maxPages) ||
        maxPages < 1 ||
        maxPages > MAX_PAGES
      )
        throw new Error(`invalid maxPages: ${String(maxPages)}`);
      const limit = filter.limit;
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
        throw new Error(`invalid limit: ${String(limit)}`);
      if (
        filter.label !== undefined &&
        (typeof filter.label !== 'string' || !isSafeFilterLabel(filter.label))
      )
        throw new Error(
          `invalid label filter: ${JSON.stringify(filter.label)}`,
        );
      if (
        limit !== undefined &&
        filter.since === undefined &&
        filter.sort === undefined &&
        filter.direction === 'desc' &&
        filter.maxPages === undefined
      ) {
        const listed = json<RestIssue[]>(run, 'gh', [
          'issue',
          'list',
          '--repo',
          repo,
          ...(filter.label !== undefined ? ['--label', filter.label] : []),
          '--state',
          state,
          '--limit',
          String(limit),
          '--json',
          'number,title,body,labels,state',
        ]);
        if (!Array.isArray(listed))
          throw new Error('issue list returned invalid payload');
        const byNumber = new Map<number, Task>();
        for (const item of listed) {
          if (
            !item ||
            typeof item !== 'object' ||
            item.pull_request !== undefined ||
            !Number.isSafeInteger(item.number) ||
            item.number < 1
          )
            continue;
          rememberDbId(item);
          byNumber.set(
            item.number,
            toTask(item, repoUrl, state === 'closed' ? 'closed' : 'open'),
          );
          if (byNumber.size >= limit) return [...byNumber.values()];
        }
        return [...byNumber.values()];
      }
      const byNumber = new Map<number, Task>();
      for (let page = 1; page <= maxPages; page += 1) {
        const params = [
          `state=${state}`,
          ...(filter.label !== undefined
            ? [`labels=${encodeURIComponent(filter.label)}`]
            : []),
          `sort=${sort}`,
          `direction=${direction}`,
          ...(filter.since !== undefined
            ? [`since=${encodeURIComponent(filter.since)}`]
            : []),
          'per_page=100',
          `page=${page}`,
        ].join('&');
        const listed = json<RestIssue[]>(run, 'gh', [
          'api',
          `repos/${repo}/issues?${params}`,
        ]);
        for (const item of listed) {
          if (
            item.pull_request !== undefined ||
            !Number.isSafeInteger(item.number) ||
            item.number < 1
          )
            continue;
          rememberDbId(item);
          byNumber.set(
            item.number,
            toTask(item, repoUrl, state === 'closed' ? 'closed' : 'open'),
          );
          if (limit !== undefined && byNumber.size >= limit)
            return [...byNumber.values()];
        }
        if (listed.length < 100) return [...byNumber.values()];
      }
      const scope = filter.label ? `${state} ${filter.label}` : state;
      throw new Error(`${scope} issues did not fit in ${maxPages} REST pages`);
    },

    search(query: string, options: TaskSearchOptions = {}): Task[] {
      const state = options.state ?? 'open';
      if (!VALID_STATES.has(state))
        throw new Error(`invalid state filter: ${String(state)}`);
      const limit = options.limit ?? 30;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
        throw new Error(`invalid limit: ${String(limit)}`);
      const stateQualifier = state === 'all' ? '' : ` is:${state}`;
      const response = run('gh', [
        'api',
        '-X',
        'GET',
        'search/issues',
        '-f',
        `q=repo:${repo} is:issue${stateQualifier} ${query}`,
        '-f',
        `per_page=${limit}`,
      ]);
      if (response.code !== 0)
        throw new Error(
          `issue search failed: ${response.stderr.trim() || `exit ${response.code}`}`,
        );
      let parsed: { items?: RestIssue[] };
      try {
        parsed = JSON.parse(response.stdout) as { items?: RestIssue[] };
      } catch {
        throw new Error('issue search returned invalid JSON');
      }
      if (!Array.isArray(parsed?.items))
        throw new Error('issue search returned no items list');
      const tasks: Task[] = [];
      for (const item of parsed.items) {
        if (
          !item ||
          typeof item !== 'object' ||
          item.pull_request !== undefined ||
          !Number.isSafeInteger(item.number) ||
          item.number < 1 ||
          (item.repository_url !== undefined && item.repository_url !== repoUrl)
        )
          continue;
        rememberDbId(item);
        tasks.push(
          toTask(item, repoUrl, state === 'closed' ? 'closed' : 'open'),
        );
      }
      return tasks;
    },

    listChanges(since: string, maxPages: number): TaskChangePage {
      if (
        !Number.isSafeInteger(maxPages) ||
        maxPages < 1 ||
        maxPages > MAX_PAGES
      )
        throw new Error(`invalid maxPages: ${String(maxPages)}`);
      let cursor = since;
      let page = 1;
      let complete = false;
      const tasks: Task[] = [];
      for (let request = 0; request < maxPages; request += 1) {
        const listed = json<RestIssue[]>(run, 'gh', [
          'api',
          `repos/${repo}/issues?state=all&sort=updated&direction=asc&since=${encodeURIComponent(cursor)}&per_page=100&page=${page}`,
        ]);
        for (const item of listed) {
          if (
            item.pull_request !== undefined ||
            !Number.isSafeInteger(item.number) ||
            item.number < 1
          )
            continue;
          rememberDbId(item);
          tasks.push(toTask(item, repoUrl));
        }
        if (listed.length < 100) {
          complete = true;
          break;
        }
        const last = listed.at(-1)?.updated_at;
        if (typeof last === 'string' && Date.parse(last) > Date.parse(cursor)) {
          cursor = last;
          page = 1;
        } else {
          page += 1;
        }
      }
      return { tasks, nextSince: cursor, complete };
    },

    get(id: string): Task | undefined {
      if (!ISSUE_ID.test(id)) return undefined;
      try {
        const result = run('gh', ['api', `repos/${repo}/issues/${id}`], {
          timeoutMs: 10_000,
        });
        if (result.code !== 0) return undefined;
        const issue = JSON.parse(result.stdout) as RestIssue | null;
        if (!validFullIssue(issue, repoUrl) || String(issue.number) !== id)
          return undefined;
        rememberDbId(issue);
        return toTask(issue, repoUrl);
      } catch {
        return undefined;
      }
    },

    inspect(id: string): TaskInspection {
      if (!ISSUE_ID.test(id))
        return { kind: 'error', error: 'invalid task id' };
      const view = run('gh', ['api', `repos/${repo}/issues/${id}`], {
        timeoutMs: 10_000,
      });
      if (view.code !== 0) {
        const error = view.stderr.trim() || `gh api failed (exit ${view.code})`;
        return {
          kind: /HTTP (404|410)\b/.test(view.stderr) ? 'not_found' : 'error',
          error,
        };
      }
      let read: RestIssue | null;
      try {
        read = JSON.parse(view.stdout) as RestIssue | null;
      } catch {
        return { kind: 'error', error: 'invalid JSON response' };
      }
      if (!read || typeof read !== 'object' || Array.isArray(read))
        return { kind: 'error', error: 'invalid issue payload' };
      if (read.pull_request !== undefined) return { kind: 'pull_request' };
      if (read.repository_url !== undefined && read.repository_url !== repoUrl)
        return { kind: 'error', error: 'foreign repository' };
      if (read.number !== undefined && String(read.number) !== id)
        return { kind: 'error', error: 'mismatched issue number' };
      const body = typeof read.body === 'string' ? read.body : null;
      if (read.state === 'open') return { kind: 'open', body };
      if (read.state === 'closed') return { kind: 'closed', body };
      return {
        kind: 'error',
        ...(typeof read.body === 'string' ? { body: read.body } : {}),
        error: 'missing issue state',
      };
    },

    create(task: NewTask): Task {
      if (task.parentId !== undefined) assertIssueId(task.parentId);
      const args = [
        'api',
        '--method',
        'POST',
        `repos/${repo}/issues`,
        '-f',
        `title=${task.title}`,
        '-f',
        `body=${task.body}`,
        ...(task.labels ?? []).flatMap((label) => ['-f', `labels[]=${label}`]),
      ];
      const result = run('gh', args, { timeoutMs: 10_000 });
      if (result.code !== 0)
        throw new TaskStoreWriteError(
          `could not create issue in ${repo}: ${result.stderr.trim() || `exit ${result.code}`}`,
        );
      let created: RestIssue;
      try {
        created = JSON.parse(result.stdout) as RestIssue;
      } catch {
        throw new TaskStoreWriteError(
          `GitHub returned invalid JSON when creating issue in ${repo}`,
        );
      }
      if (!Number.isSafeInteger(created?.number) || created.number < 1)
        throw new TaskStoreWriteError(
          `GitHub did not return an issue number for ${repo}`,
        );
      rememberDbId(created);
      const made = toTask(
        {
          ...created,
          title: created.title ?? task.title,
          body: created.body ?? task.body,
          state: created.state ?? 'open',
          labels:
            created.labels ?? (task.labels ?? []).map((name) => ({ name })),
        },
        repoUrl,
      );
      if (task.parentId === undefined || made.parentId === task.parentId)
        return made;
      // The issue exists from here on: a link that fails throws it with the
      // error, so the caller links it rather than creating a second one.
      const why = linkSubIssue(task.parentId, made.id);
      if (why !== null)
        throw new TaskAttachError(
          `could not attach #${made.id} to parent #${task.parentId}: ${why}`,
          made,
          task.parentId,
        );
      return { ...made, parentId: task.parentId };
    },

    update(id: string, change: TaskChange): void {
      assertIssueId(id);
      const patchFields: string[] = [];
      if (change.title !== undefined)
        patchFields.push('-f', `title=${change.title}`);
      if (change.body !== undefined)
        patchFields.push('-f', `body=${change.body}`);
      if (change.state !== undefined)
        patchFields.push('-f', `state=${change.state}`);
      if (patchFields.length) {
        const result = run(
          'gh',
          [
            'api',
            '--method',
            'PATCH',
            `repos/${repo}/issues/${id}`,
            ...patchFields,
          ],
          { timeoutMs: 10_000 },
        );
        if (result.code !== 0)
          throw new TaskStoreWriteError(
            `could not update ${repo}#${id}: ${result.stderr.trim() || `exit ${result.code}`}`,
          );
      }
      if (change.addLabels?.length) {
        const result = run(
          'gh',
          [
            'api',
            '--method',
            'POST',
            `repos/${repo}/issues/${id}/labels`,
            ...change.addLabels.flatMap((label) => ['-f', `labels[]=${label}`]),
          ],
          { timeoutMs: 10_000 },
        );
        if (result.code !== 0)
          throw new TaskStoreWriteError(
            `could not add labels to ${repo}#${id}: ${result.stderr.trim() || `exit ${result.code}`}`,
          );
      }
      for (const label of change.removeLabels ?? []) {
        const result = run(
          'gh',
          [
            'api',
            '--method',
            'DELETE',
            `repos/${repo}/issues/${id}/labels/${encodeURIComponent(label)}`,
          ],
          { timeoutMs: 10_000 },
        );
        if (result.code !== 0)
          throw new TaskStoreWriteError(
            `could not remove label ${label} from ${repo}#${id}: ${result.stderr.trim() || `exit ${result.code}`}`,
            { notFound: result.stderr.includes('HTTP 404') },
          );
      }
    },

    comment(id: string, body: string): void {
      assertIssueId(id);
      const result = run(
        'gh',
        [
          'api',
          '--method',
          'POST',
          `repos/${repo}/issues/${id}/comments`,
          '-f',
          `body=${body}`,
        ],
        { timeoutMs: 10_000 },
      );
      if (result.code !== 0)
        throw new TaskStoreWriteError(
          `could not comment on ${repo}#${id}: ${result.stderr.trim() || `exit ${result.code}`}`,
        );
    },

    close(id: string, reason: CloseReason, note?: string): void {
      assertIssueId(id);
      if (note !== undefined) {
        const result = run('gh', [
          'issue',
          'close',
          id,
          '--repo',
          repo,
          '--reason',
          CLI_CLOSE_REASON[reason],
          '--comment',
          note,
        ]);
        if (result.code !== 0)
          throw new TaskStoreWriteError(
            `could not close ${repo}#${id}: ${result.stderr.trim() || `exit ${result.code}`}`,
          );
        return;
      }
      const result = run('gh', [
        'api',
        '--method',
        'PATCH',
        `repos/${repo}/issues/${id}`,
        '-f',
        'state=closed',
        '-f',
        `state_reason=${reason}`,
      ]);
      if (result.code !== 0)
        throw new TaskStoreWriteError(
          `could not close ${repo}#${id}: ${result.stderr.trim() || `exit ${result.code}`}`,
        );
    },

    blockers(task: Task): TaskBlockers {
      const none: TaskBlockers = { ids: [], completed: new Map() };
      if (!ISSUE_ID.test(task.id))
        throw new Error('blockers asked for an issue without a valid number');
      const total = task.blockedByCount;
      if (
        task.state === 'closed' ||
        typeof total !== 'number' ||
        !Number.isSafeInteger(total) ||
        total < 1
      )
        return none;
      const fail = (why: string): never => {
        throw new Error(`blockers of issue ${task.id} ${why}`);
      };
      const listed = json<RestIssue[]>(run, 'gh', [
        'api',
        `repos/${repo}/issues/${task.id}/dependencies/blocked_by?per_page=${BLOCKER_PAGE}`,
      ]);
      if (!Array.isArray(listed) || listed.length >= BLOCKER_PAGE)
        return fail('did not fit one page');
      if (listed.length !== total)
        return fail(`were ${listed.length} where GitHub counts ${total}`);
      const result: TaskBlockers = { ids: [], completed: new Map() };
      for (const blocker of listed) {
        const url = blocker?.repository_url;
        const own = url === repoUrl;
        const other =
          typeof url === 'string' ? url.slice(API_REPOS.length) : '';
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
          (own && String(blocker.number) === task.id)
        )
          return fail('were malformed');
        const id = own ? String(blocker.number) : `${other}#${blocker.number}`;
        // A repeat would hide a blocker the count includes.
        if (result.completed.has(id)) return fail('named one blocker twice');
        result.ids.push(id);
        result.completed.set(
          id,
          blocker.state === 'closed' && blocker.state_reason === 'completed',
        );
      }
      return result;
    },

    dependencies(id: string): string[] {
      assertIssueId(id);
      const task = store.get(id);
      if (!task) throw new Error(`issue ${id} could not be read`);
      return [
        ...new Set([
          ...issueBodyDependencies(task.body),
          ...store.blockers(task).ids,
        ]),
      ];
    },

    closedBy(pull: PullRef): ClosingTask[] | null {
      if (
        !isValidRepo(pull.repo) ||
        !Number.isSafeInteger(pull.number) ||
        pull.number < 1
      )
        return null;
      const [owner, name] = pull.repo.split('/');
      const read = run('gh', [
        'api',
        'graphql',
        '-f',
        `query=${CLOSING_ISSUES_QUERY}`,
        '-F',
        `owner=${owner}`,
        '-F',
        `name=${name}`,
        '-F',
        `number=${pull.number}`,
      ]);
      if (read.code !== 0) return null;
      try {
        const found = (
          JSON.parse(read.stdout) as {
            data?: {
              repository?: {
                pullRequest?: {
                  headRefOid?: unknown;
                  closingIssuesReferences?: {
                    totalCount?: unknown;
                    nodes?: {
                      number?: unknown;
                      repository?: { nameWithOwner?: unknown };
                    }[];
                  };
                } | null;
              } | null;
            };
          }
        ).data?.repository?.pullRequest;
        const refs = found?.closingIssuesReferences;
        if (
          !found ||
          (pull.head !== undefined &&
            pull.head !== null &&
            found.headRefOid !== pull.head) ||
          !Array.isArray(refs?.nodes) ||
          refs.totalCount !== refs.nodes.length
        )
          return null;
        const tasks: ClosingTask[] = [];
        for (const node of refs.nodes) {
          const issue = Number(node?.number);
          const at = node?.repository?.nameWithOwner;
          if (
            !Number.isSafeInteger(issue) ||
            issue <= 0 ||
            typeof at !== 'string' ||
            !isValidRepo(at)
          )
            return null;
          tasks.push({ repo: at, id: String(issue) });
        }
        return tasks;
      } catch {
        return null;
      }
    },

    subTasks(parent: Task, maxMembers: number): Task[] | null {
      const total = parent.subTasks?.total;
      if (
        !ISSUE_ID.test(parent.id) ||
        typeof total !== 'number' ||
        !Number.isSafeInteger(total) ||
        total < 1 ||
        total > maxMembers
      )
        return null;
      try {
        const result = json<RestIssue[]>(run, 'gh', [
          'api',
          `repos/${repo}/issues/${parent.id}/sub_issues?per_page=${maxMembers + 1}`,
        ]);
        if (
          !Array.isArray(result) ||
          result.length !== total ||
          new Set(result.map((member) => member?.number)).size !== total ||
          !result.every(
            (member) =>
              validFullIssue(member, repoUrl) &&
              member.repository_url === repoUrl &&
              parseParent(member.parent_issue_url, repoUrl).parentId ===
                parent.id,
          )
        )
          return null;
        for (const member of result) rememberDbId(member);
        return result.map((member) => toTask(member, repoUrl));
      } catch {
        return null;
      }
    },

    attachSubTask(parentId: string, childId: string): boolean {
      assertIssueId(parentId);
      assertIssueId(childId);
      return linkSubIssue(parentId, childId) === null;
    },

    detachSubTask(parentId: string, childId: string): boolean {
      assertIssueId(parentId);
      assertIssueId(childId);
      let subIssueId = dbIds.get(childId);
      if (subIssueId === undefined) {
        store.get(childId);
        subIssueId = dbIds.get(childId);
      }
      if (!Number.isSafeInteger(subIssueId) || subIssueId! <= 0)
        throw new Error(`GitHub did not supply the ID for member #${childId}`);
      const result = run(
        'gh',
        [
          'api',
          '--method',
          'DELETE',
          `repos/${repo}/issues/${parentId}/sub_issue`,
          '-F',
          `sub_issue_id=${subIssueId}`,
        ],
        { timeoutMs: 10_000 },
      );
      return result.code === 0;
    },

    comments(id: string, filter: CommentFilter = {}): TaskComment[] {
      assertIssueId(id);
      const parseComments = (items: unknown[]): TaskComment[] =>
        (items as (RestComment | null)[]).map((comment) => {
          if (
            !comment ||
            typeof comment !== 'object' ||
            !Number.isSafeInteger(comment.id) ||
            (comment.id as number) < 1 ||
            typeof comment.body !== 'string' ||
            typeof comment.author_association !== 'string'
          )
            throw new Error('invalid issue comments');
          return {
            id: comment.id as number,
            body: comment.body,
            isOwner: comment.author_association === 'OWNER',
            authorAssociation: comment.author_association,
            ...(typeof comment.user?.login === 'string'
              ? { authorLogin: comment.user.login }
              : {}),
            ...(typeof comment.created_at === 'string'
              ? { createdAt: comment.created_at }
              : {}),
            ...(typeof comment.updated_at === 'string'
              ? { updatedAt: comment.updated_at }
              : {}),
            ...(typeof comment.html_url === 'string'
              ? { url: comment.html_url }
              : {}),
          };
        });
      if (filter.all) {
        const result = run(
          'gh',
          [
            'api',
            '--paginate',
            '--slurp',
            `repos/${repo}/issues/${id}/comments?per_page=100`,
          ],
          { timeoutMs: 10_000 },
        );
        if (result.code !== 0) throw new Error('issue comments unavailable');
        const pages: unknown = JSON.parse(result.stdout);
        if (!Array.isArray(pages) || !pages.every(Array.isArray))
          throw new Error('invalid issue comments');
        return parseComments((pages as unknown[][]).flat());
      }
      if (
        filter.perPage !== undefined &&
        (!Number.isSafeInteger(filter.perPage) || filter.perPage < 1)
      )
        throw new Error('invalid perPage');
      if (
        filter.page !== undefined &&
        (!Number.isSafeInteger(filter.page) || filter.page < 1)
      )
        throw new Error('invalid page');
      const query = [
        ...(filter.since !== undefined
          ? [`since=${encodeURIComponent(filter.since)}`]
          : []),
        ...(filter.perPage !== undefined ? [`per_page=${filter.perPage}`] : []),
        ...(filter.page !== undefined ? [`page=${filter.page}`] : []),
      ].join('&');
      const path = `repos/${repo}/issues/${id}/comments${query ? `?${query}` : ''}`;
      const response = run('gh', ['api', path], { timeoutMs: 10_000 });
      if (response.code !== 0) throw new Error('issue comments unavailable');
      const parsed: unknown = JSON.parse(response.stdout);
      if (!Array.isArray(parsed)) throw new Error('invalid issue comments');
      return parseComments(parsed);
    },

    commentBodies(id: string): string[] {
      assertIssueId(id);
      const result = run('gh', [
        'api',
        `repos/${repo}/issues/${id}/comments?per_page=100`,
        '--paginate',
        '--jq',
        '.[].body | @json',
      ]);
      if (result.code !== 0) throw new Error('issue comments unavailable');
      const bodies: string[] = [];
      for (const line of result.stdout.split('\n')) {
        if (!line.trim()) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          throw new Error('invalid issue comments');
        }
        if (typeof parsed !== 'string')
          throw new Error('invalid issue comments');
        bodies.push(parsed);
      }
      return bodies;
    },

    getComment(commentId: string): TaskComment | undefined {
      if (!COMMENT_ID.test(commentId)) return undefined;
      const response = run(
        'gh',
        ['api', `repos/${repo}/issues/comments/${commentId}`],
        { timeoutMs: 10_000 },
      );
      if (response.code !== 0) return undefined;
      let parsed: RestComment;
      try {
        parsed = JSON.parse(response.stdout) as RestComment;
      } catch {
        return undefined;
      }
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        parsed.id !== Number(commentId) ||
        typeof parsed.body !== 'string' ||
        typeof parsed.issue_url !== 'string'
      )
        return undefined;
      const match = ISSUE_API_URL.exec(parsed.issue_url);
      if (!match) return undefined;
      const [, commentRepo, issueNumber] = match;
      if (commentRepo!.toLowerCase() !== repo.toLowerCase()) return undefined;
      return {
        id: parsed.id,
        body: parsed.body,
        isOwner: parsed.author_association === 'OWNER',
        ...(typeof parsed.user?.login === 'string'
          ? { authorLogin: parsed.user.login }
          : {}),
        ...(typeof parsed.created_at === 'string'
          ? { createdAt: parsed.created_at }
          : {}),
        ...(typeof parsed.updated_at === 'string'
          ? { updatedAt: parsed.updated_at }
          : {}),
        ...(typeof parsed.html_url === 'string'
          ? { url: parsed.html_url }
          : {}),
        taskId: issueNumber!,
      };
    },

    closure(id: string): TaskClosure {
      assertIssueId(id);
      const [owner, name] = repo.split('/');
      const result = run('gh', [
        'api',
        'graphql',
        '-f',
        `query=${CLOSURE_QUERY}`,
        '-f',
        `owner=${owner}`,
        '-f',
        `repo=${name}`,
        '-F',
        `number=${id}`,
      ]);
      const response = JSON.parse(result.stdout) as {
        errors?: Array<{ type?: string; path?: unknown[] }>;
        data?: {
          repository?: {
            issue?: {
              number?: number;
              closed?: boolean;
              state?: string;
              stateReason?: string | null;
              timelineItems?: {
                nodes?: Array<{
                  closer?: {
                    __typename?: string;
                    oid?: unknown;
                    merged?: boolean;
                    mergeCommit?: { oid?: unknown };
                    number?: number;
                    body?: string | null;
                    repository?: { nameWithOwner?: unknown };
                  } | null;
                } | null>;
              } | null;
            } | null;
          };
        };
      };
      const issue = response.data?.repository?.issue;
      const errors = response.errors ?? [];
      if (
        issue === null &&
        errors.length > 0 &&
        errors.every(
          ({ type, path }) =>
            type === 'NOT_FOUND' && path?.join('.') === 'repository.issue',
        )
      )
        return { state: 'missing', stateReason: null };
      const isClosed =
        typeof issue?.closed === 'boolean'
          ? issue.closed
          : issue?.state === 'CLOSED'
            ? true
            : issue?.state === 'OPEN'
              ? false
              : undefined;
      if (
        result.code !== 0 ||
        errors.length > 0 ||
        isClosed === undefined ||
        (issue?.number !== undefined && String(issue.number) !== id)
      )
        throw new Error('issue state missing');
      if (!isClosed) return { state: 'open', stateReason: null };
      const stateReason = normalizeStateReason(issue?.stateReason);
      const rawCloser = issue?.timelineItems?.nodes?.at(-1)?.closer ?? null;
      if (!rawCloser) return { state: 'closed', stateReason, closer: null };
      const isPull =
        rawCloser.__typename === 'PullRequest' ||
        rawCloser.merged !== undefined ||
        rawCloser.number !== undefined;
      if (isPull) {
        const sha =
          typeof rawCloser.mergeCommit?.oid === 'string' &&
          SHA.test(rawCloser.mergeCommit.oid)
            ? rawCloser.mergeCommit.oid
            : undefined;
        const closerRepo =
          typeof rawCloser.repository?.nameWithOwner === 'string'
            ? rawCloser.repository.nameWithOwner
            : undefined;
        const pullNumber =
          Number.isSafeInteger(rawCloser.number) && rawCloser.number! > 0
            ? String(rawCloser.number)
            : undefined;
        return {
          state: 'closed',
          stateReason,
          closer: {
            kind: 'pull',
            ...(sha ? { sha } : {}),
            ...(closerRepo ? { repo: closerRepo } : {}),
            ...(pullNumber ? { pullNumber } : {}),
            ...(typeof rawCloser.body === 'string'
              ? { pullBody: rawCloser.body }
              : {}),
            ...(rawCloser.merged !== undefined
              ? { merged: rawCloser.merged }
              : {}),
          },
        };
      }
      const sha =
        typeof rawCloser.oid === 'string' && SHA.test(rawCloser.oid)
          ? rawCloser.oid
          : undefined;
      const closerRepo =
        typeof rawCloser.repository?.nameWithOwner === 'string'
          ? rawCloser.repository.nameWithOwner
          : undefined;
      return {
        state: 'closed',
        stateReason,
        closer: {
          kind: 'commit',
          ...(sha ? { sha } : {}),
          ...(closerRepo ? { repo: closerRepo } : {}),
        },
      };
    },
  };

  return store;
}

/** Doctor compares the numbers of both kinds, including pull requests which a
 * task store deliberately drops. This is one page of its read-only listing. */
export function openRepositoryPage(
  run: Runner,
  repo: string,
  page: number,
): { number: number; pull_request?: object }[] {
  const response = run('gh', [
    'api',
    `repos/${repo}/issues?state=open&per_page=100&page=${page}`,
  ]);
  if (response.code !== 0) throw new Error('Could not check open GitHub items');
  const items: unknown = JSON.parse(response.stdout);
  if (!Array.isArray(items)) throw new Error('Unreadable open GitHub items');

  if (
    !items.every((row) => Number.isSafeInteger(row?.number) && row.number > 0)
  )
    throw new Error('Missing GitHub item number');
  return items;
}

export interface Item {
  number: number;
  created_at: string;
  pull_request?: unknown;
  state: string;
}
export function allItems(run: Runner, slug: string) {
  const items = new Map<number, Item>();
  // Issues includes pull requests. A final short page and distinct
  // numbers prove that the traversal finished without looping or overlapping.
  for (let page = 1; ; page++) {
    const rows = json<Item[]>(run, 'gh', [
      'api',
      `repos/${slug}/issues?state=all&sort=created&direction=asc&per_page=100&page=${page}`,
    ]);
    if (!Array.isArray(rows) || rows.length > 100)
      throw new Error('Incomplete repository listing');
    for (const row of rows) {
      if (
        !Number.isSafeInteger(row.number) ||
        row.number < 1 ||
        items.has(row.number) ||
        !Number.isFinite(Date.parse(row.created_at)) ||
        !['open', 'closed'].includes(row.state)
      )
        throw new Error('Incomplete repository listing');

      items.set(row.number, row);
    }
    if (rows.length < 100) return items;
  }
}
