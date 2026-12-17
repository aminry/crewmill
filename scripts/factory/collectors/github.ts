// The GitHub collector (step1-design.md section 4, G5 change 2, issue 1650):
// pull requests and trains. Every agent, the train bot and the RM share one
// `gh` login, so this collector must never drain it:
// - it reads `gh api rate_limit` first (free) and skips the run below 40%
//   remaining in either REST or GraphQL;
// - it lists open pull requests over paginated REST (`gh api`, zero GraphQL),
//   and fetches a PR's comments (REST) and check rollup (one batched GraphQL
//   query per tick for all PRs that need checks) only when its head or
//   `updatedAt` moved, checks are still running, or an earlier approval could
//   carry, or an approved or queued PR needs its queue conditions refreshed.
//   With no such PR, a quiet run makes two REST calls and zero GraphQL calls.
// Interactive collection reads only. The released tick also reports the
// private-fork security fallback from the same open PR metadata.
import { G6_APPROVAL, ownerOf, PLAN_ID, PRODUCT } from '../project.ts';
import { chmodSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixedIssueLines, issuesClosedBy } from '../../train/fixed-issues.ts';
import {
  accountedMembers,
  namedByTitle,
  queueCandidates,
  type QueueCommit,
  type QueuePull,
} from '../queue-members.ts';
import {
  blockEnd,
  blockStart,
  criteriaOf,
  criterionIds,
  headOf,
  mainOf,
} from '../pr-description.ts';
import { openBundleMembers } from '../bundles.ts';
import { TASK_PROJECT } from '../project.ts';
import { guardedPaths, needsG6 } from '../project-input.ts';
import { readyForReview, REVIEW_WAIT_MIN } from '../resets/watch.ts';
import {
  carriedFrom,
  carryDecisionOf,
  type CarryDecision,
  g5Approved,
  g6Approved,
  reviewCarryOf,
  reviewFacts,
  type ReviewCarry,
  reviewsOnHead,
  type HeadReview,
  type ReviewComment,
  type ReviewFacts,
} from '../review-facts.ts';
import type { Collector, Context, Observation } from '../collect.ts';
import {
  hitItsLimit,
  isNoVerdict,
  isRollUp,
  mayHaveHitItsLimit,
  ROLL_UPS,
} from '../ci-jobs.ts';
import { json, type Runner } from '../runner.ts';
import { textProblem, type Role } from '../schema.ts';
import { BUILDER_ROLES, ownerRoleOf, ROLE_NAMES } from '../send.ts';
import { handoffRefs } from '../task-runner.ts';
import { checkBlockers, queueBlockers } from '../queue-blockers.ts';
import { rosterRoles } from './roster.ts';
import { isRefreshClosure } from '../workflow-refresh-state.ts';
import { repairOwnerMarkers } from './pr-owner-repair.ts';
import { FORK_SECURITY_STATUS, reportForkSecurity } from './fork-security.ts';

/** Below this share of either limit left, a run is skipped. */
export const RATE_FLOOR = 0.4;

const REPO = PRODUCT.repo;
// The repository's own owner and name, not `product.name`, which is the
// product's display name and need not be the repository's.
const [REPO_OWNER, REPO_NAME] = REPO.split('/') as [string, string];
const MAX_OPEN_PAGES = 10;
const MAX_COMMENT_PAGES = 20;
const ROLLUP_BATCH_SIZE = 25;
const MAX_ROLLUP_PAGES = 10;

export interface ListedPull {
  number: number;
  title: string;
  headRefOid: string;
  headRefName: string;
  baseRefName?: string;
  foreignHead: boolean;
  privateFork: boolean;
  isDraft: boolean;
  updatedAt: string;
  labels: { name: string }[];
  body: string;
}

interface RollupItem {
  databaseId?: number;
  app?: string;
  status?: string;
  conclusion?: string;
  state?: string;
  /** A check run's job name; a commit status has `context` instead. */
  name?: string;
  context?: string;
  detailsUrl?: string;
  targetUrl?: string;
  /** The workflow of a check run; empty for one an App published. */
  workflowName?: string;
  workflowId?: number;
  workflowRunId?: number;
  startedAt?: string;
  completedAt?: string;
}

interface RestPullItem {
  number: number;
  title: string;
  state?: string;
  merged?: boolean;
  merged_at?: string | null;
  closed_at?: string | null;
  draft?: boolean;
  updated_at: string;
  head: { sha: string; ref: string; repo?: { full_name?: string } | null };
  base?: { ref?: string; repo?: { full_name?: string; private?: boolean } };
  labels?: { name: string }[];
  body?: string | null;
}

interface RestCommentItem {
  id?: number;
  user?: { login?: string };
  body?: string | null;
  created_at?: string;
}

interface GraphqlContextNode {
  databaseId?: number | null;
  __typename?: string;
  name?: string | null;
  status?: string | null;
  conclusion?: string | null;
  detailsUrl?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  checkSuite?: {
    app?: { slug?: string | null } | null;
    workflowRun?: {
      databaseId?: number | null;
      workflow?: { databaseId?: number | null; name?: string | null } | null;
    } | null;
  } | null;
  context?: string | null;
  state?: string | null;
  targetUrl?: string | null;
}

interface GraphqlContexts {
  pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null;
  nodes?: (GraphqlContextNode | null)[] | null;
}

interface GateRun {
  databaseId?: number | null;
  externalId?: string | null;
  conclusion?: string | null;
  status?: string | null;
  summary?: string | null;
}

interface GateConnection<T> {
  pageInfo: { hasPreviousPage: boolean };
  nodes: (T | null)[];
}

interface GraphqlCommit {
  oid?: string | null;
  statusCheckRollup?: { contexts?: GraphqlContexts | null } | null;
  checkSuites?: GateConnection<{
    checkRuns: GateConnection<GateRun>;
    /** The App's carry check, where the project names one. */
    carryRuns?: { nodes?: (GateRun | null)[] | null } | null;
  }> | null;
}

interface GraphqlPullRollup {
  mergeable?: string | null;
  commits?: {
    nodes?: ({ commit?: GraphqlCommit | null } | null)[] | null;
  } | null;
}

interface PullChecks {
  items: RollupItem[];
  head?: string;
  mergeable?: string | null;
  gatePassed?: true;
  gateMissing?: true;
  reviewCarry?: ReviewCarry;
  carryDecision?: CarryDecision;
}

interface GraphqlBatchResponse {
  data?: { repository?: Record<string, GraphqlPullRollup | null> | null };
  errors?: { message?: string }[];
}

interface GraphqlCursorResponse {
  data?: { repository?: { pullRequest?: GraphqlPullRollup | null } | null };
  errors?: { message?: string }[];
}

const ROLLUP_CONTEXT_FIELDS =
  'pageInfo { hasNextPage endCursor } nodes { __typename ... on CheckRun { databaseId name status conclusion detailsUrl startedAt completedAt checkSuite { app { slug } workflowRun { databaseId workflow { databaseId name } } } } ... on StatusContext { context state targetUrl } }';

const GATE_RUN_FIELDS = 'databaseId externalId conclusion status summary';
const CARRY_FIELDS = PRODUCT.reviewGates.carryName
  ? ` carryRuns: checkRuns(last: 5, filterBy: { checkName: ${JSON.stringify(PRODUCT.reviewGates.carryName)}, checkType: ALL }) { nodes { ${GATE_RUN_FIELDS} } }`
  : '';
const GATE_FIELDS = `checkSuites(last: 5, filterBy: { appId: ${PRODUCT.reviewGates.appId} }) { pageInfo { hasPreviousPage } nodes { checkRuns(last: 25, filterBy: { checkName: ${JSON.stringify(PRODUCT.reviewGates.name)}, checkType: ALL }) { pageInfo { hasPreviousPage } nodes { ${GATE_RUN_FIELDS} } }${CARRY_FIELDS} } }`;

const restPullState = (pull: {
  state?: string;
  merged?: boolean;
  merged_at?: string | null;
}) =>
  pull.merged || Boolean(pull.merged_at)
    ? 'MERGED'
    : (pull.state ?? '').toUpperCase();

function assertPullNumber(number: number) {
  if (!Number.isInteger(number) || number <= 0)
    throw new Error(`invalid pull request number: ${String(number)}`);
}

/**
 * List every open pull request over paginated REST (zero GraphQL cost,
 * issue 1650). Fails closed if the list exceeds MAX_OPEN_PAGES so a truncated
 * list can never falsely close open pull requests.
 */
export function openPullsRest(run: Runner, repo = REPO): ListedPull[] {
  const byNumber = new Map<number, ListedPull>();
  const baseRepository = repo.toLowerCase();
  for (let page = 1; page <= MAX_OPEN_PAGES; page += 1) {
    const listed = json<RestPullItem[]>(run, 'gh', [
      'api',
      `repos/${repo}/pulls?state=open&sort=created&direction=asc&per_page=100&page=${page}`,
    ]);
    for (const item of listed) {
      byNumber.set(item.number, {
        number: item.number,
        title: item.title,
        headRefOid: item.head.sha,
        headRefName: item.head.ref,
        baseRefName: item.base?.ref,
        foreignHead: item.head.repo?.full_name !== repo,
        privateFork:
          item.base?.repo?.private === true &&
          item.base.repo.full_name?.toLowerCase() === baseRepository &&
          (item.head.repo === null ||
            (typeof item.head.repo?.full_name === 'string' &&
              item.head.repo.full_name.toLowerCase() !== baseRepository)),
        isDraft: Boolean(item.draft),
        updatedAt: item.updated_at,
        labels: item.labels ?? [],
        body: item.body ?? '',
      });
    }
    if (listed.length < 100) return [...byNumber.values()];
  }
  throw new Error(
    `open pull requests did not fit in ${MAX_OPEN_PAGES} REST pages`,
  );
}

/**
 * Read a pull request's issue comments over paginated REST (zero GraphQL cost,
 * issue 1650). Fails closed if a thread exceeds MAX_COMMENT_PAGES so a newer
 * G5 or G6 verdict at the bottom is never silently dropped.
 */
export function issueCommentsRest(
  run: Runner,
  number: number,
  repo = REPO,
): ReviewComment[] {
  assertPullNumber(number);
  const comments: ReviewComment[] = [];
  for (let page = 1; page <= MAX_COMMENT_PAGES; page += 1) {
    const listed = json<RestCommentItem[]>(run, 'gh', [
      'api',
      `repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`,
    ]);
    for (const item of listed)
      comments.push({
        body: item.body ?? '',
        ...(item.user?.login ? { author: item.user.login } : {}),
        ...(item.id !== undefined ? { id: item.id } : {}),
        ...(item.created_at ? { createdAt: item.created_at } : {}),
      });
    if (listed.length < 100) return comments;
  }
  throw new Error(
    `comments on #${number} did not fit in ${MAX_COMMENT_PAGES} REST pages`,
  );
}

// Read paths only for an overdue head whose labels do not already name G6.
const MAX_FILE_PAGES = 30; // GitHub returns at most 3,000 changed files.
// Review gates uses GitHub's compare response, capped at 300 changed files.
// Even if the pull files endpoint can list more, the gate cannot rule out G6.
const REVIEW_GATE_FILE_LIMIT = 300;
interface ReviewPaths {
  guarded: boolean | null;
  changes?: number | null;
  gateFileLimit?: true;
}

function reviewPaths(
  run: Runner,
  number: number,
  measure: boolean,
  head: string,
): ReviewPaths {
  let guarded = false;
  let fileCount = 0;
  let changes: number | null = 0;
  try {
    for (let page = 1; page <= MAX_FILE_PAGES; page++) {
      const files = json<
        { filename: string; previous_filename?: string; changes?: number }[]
      >(run, 'gh', [
        'api',
        `repos/${REPO}/pulls/${number}/files?per_page=100&page=${page}`,
      ]);
      const names = files.flatMap(({ filename, previous_filename }) =>
        previous_filename ? [filename, previous_filename] : [filename],
      );
      fileCount += files.length;
      guarded ||= guardedPaths(names, head);
      if (!measure && (guarded || fileCount >= REVIEW_GATE_FILE_LIMIT)) break;
      if (measure && changes !== null) {
        for (const file of files) {
          if (!Number.isSafeInteger(file.changes) || file.changes! < 0) {
            changes = null;
            break;
          }
          changes += file.changes!;
        }
      }
      if (files.length < 100)
        return {
          guarded,
          ...(measure ? { changes } : {}),
          ...(fileCount >= REVIEW_GATE_FILE_LIMIT
            ? { gateFileLimit: true }
            : {}),
        };
    }
  } catch {
    // An incomplete read can confirm a guarded path, but cannot rule one out.
  }
  return {
    guarded: guarded || null,
    ...(measure ? { changes: null } : {}),
    ...(fileCount >= REVIEW_GATE_FILE_LIMIT ? { gateFileLimit: true } : {}),
  };
}

export function bundlePullProblems(
  changed: ReviewPaths | undefined,
  expectedG6: boolean,
  ids: string[],
  fixes: number[],
  cap = TASK_PROJECT.bundleChangedLines,
): string | null {
  const problems: string[] = [];
  const missing = ids.filter((id) => !fixes.includes(Number(id)));
  if (missing.length)
    problems.push(
      `missing closing lines for ${missing.map((id) => `#${id}`).join(', ')}`,
    );
  if (changed?.changes == null)
    problems.push('changed-line count could not be verified');
  else if (changed.changes > cap)
    problems.push(
      `${changed.changes} changed lines exceed cap ${cap}; split the bundle`,
    );
  if (changed?.guarded && !expectedG6)
    problems.push(
      'touches G6-guarded paths with non-G6 members; split the bundle and send the whole PR to G6',
    );
  else if (changed?.guarded == null)
    problems.push('G6 paths could not be verified');
  return problems.join('; ') || null;
}

function normalizeRollupNode(node: GraphqlContextNode): RollupItem {
  if (
    node.__typename === 'StatusContext' ||
    (node.__typename === undefined && node.context !== undefined)
  ) {
    const item: RollupItem = {};
    if (node.context) item.context = node.context;
    if (node.state) item.state = node.state;
    if (node.targetUrl) item.targetUrl = node.targetUrl;
    return item;
  }
  const item: RollupItem = {};
  if (Number.isSafeInteger(node.databaseId)) item.databaseId = node.databaseId!;
  if (node.checkSuite?.app?.slug) item.app = node.checkSuite.app.slug;
  if (node.name) item.name = node.name;
  if (node.status) item.status = node.status;
  if (node.conclusion) item.conclusion = node.conclusion;
  if (node.detailsUrl) item.detailsUrl = node.detailsUrl;
  if (node.startedAt) item.startedAt = node.startedAt;
  if (node.completedAt) item.completedAt = node.completedAt;
  const workflowRun = node.checkSuite?.workflowRun;
  if (workflowRun?.workflow?.name)
    item.workflowName = workflowRun.workflow.name;
  if (Number.isSafeInteger(workflowRun?.workflow?.databaseId))
    item.workflowId = workflowRun!.workflow!.databaseId!;
  if (Number.isSafeInteger(workflowRun?.databaseId))
    item.workflowRunId = workflowRun!.databaseId!;
  return item;
}

// A cancelled Actions job can carry the unexpanded conditional name.
const IGNORED_LABEL_NAME = /&& '([^']+)' \|\| '\1 \(ignored label\)'$/;

function workflowCheckKey(item: RollupItem) {
  if (
    item.app !== 'github-actions' ||
    !item.workflowId ||
    !item.workflowRunId ||
    !item.databaseId ||
    !item.name
  )
    return null;
  const name =
    item.conclusion === 'CANCELLED'
      ? (IGNORED_LABEL_NAME.exec(item.name)?.[1] ?? item.name)
      : item.name;
  return JSON.stringify([item.workflowId, name]);
}

function latestWorkflowChecks(items: RollupItem[]) {
  const latest = new Map<string, RollupItem>();
  for (const item of items) {
    const key = workflowCheckKey(item);
    if (!key) continue;
    const previous = latest.get(key);
    // A late attempt of an older workflow can have a higher job ID.
    if (
      !previous ||
      item.workflowRunId! > previous.workflowRunId! ||
      (item.workflowRunId === previous.workflowRunId &&
        item.databaseId! > previous.databaseId!)
    )
      latest.set(key, item);
  }
  return items.filter((item) => {
    const key = workflowCheckKey(item);
    return !key || latest.get(key) === item;
  });
}

function appendRollupContexts(
  run: Runner,
  number: number,
  initialCursor: string | null | undefined,
  head: string | null | undefined,
  items: RollupItem[],
) {
  let cursor = initialCursor ?? '';
  for (let page = 2; page <= MAX_ROLLUP_PAGES; page += 1) {
    if (!cursor)
      throw new Error(`GraphQL rollup for #${number} missing endCursor`);
    const query = `query($owner: String!, $name: String!, $number: Int!, $cursor: String!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100, after: $cursor) { ${ROLLUP_CONTEXT_FIELDS} } } } } } } } }`;
    const response = json<GraphqlCursorResponse>(run, 'gh', [
      'api',
      'graphql',
      '-f',
      `owner=${REPO_OWNER}`,
      '-f',
      `name=${REPO_NAME}`,
      '-F',
      `number=${number}`,
      '-f',
      `cursor=${cursor}`,
      '-f',
      `query=${query}`,
    ]);
    if (response.errors?.length)
      throw new Error(
        `GraphQL rollup query failed for #${number}: ${response.errors.map((e) => e.message ?? 'unknown').join('; ')}`,
      );
    const commit =
      response.data?.repository?.pullRequest?.commits?.nodes?.[0]?.commit;
    if (head && commit?.oid !== head) return false;
    const contexts = commit?.statusCheckRollup?.contexts;
    if (!contexts)
      throw new Error(
        `GraphQL rollup page ${page} for #${number} missing contexts`,
      );
    for (const node of contexts.nodes ?? [])
      if (node) items.push(normalizeRollupNode(node));
    if (!contexts.pageInfo?.hasNextPage) return true;
    cursor = contexts.pageInfo.endCursor ?? '';
  }
  throw new Error(
    `statusCheckRollup on #${number} did not fit in ${MAX_ROLLUP_PAGES} GraphQL pages`,
  );
}

/** The newest Review gates check for this PR, null if absent, undefined if unverified. */
function latestGateOf(
  commit: GraphqlCommit,
  number: number,
): GateRun | null | undefined {
  const head = commit.oid;
  const suites = commit.checkSuites;
  if (
    !head ||
    !/^[0-9a-f]{40}$/.test(head) ||
    !suites ||
    suites.pageInfo?.hasPreviousPage !== false ||
    !Array.isArray(suites.nodes)
  )
    return undefined;
  let latest: GateRun | null = null;
  for (const suite of suites.nodes) {
    const runs = suite?.checkRuns;
    if (
      !runs ||
      runs.pageInfo?.hasPreviousPage !== false ||
      !Array.isArray(runs.nodes)
    )
      return undefined;
    for (const run of runs.nodes) {
      if (!run) return undefined;
      if (run.externalId !== String(number)) continue;
      if (!Number.isSafeInteger(run.databaseId)) return undefined;
      if (!latest || run.databaseId! > latest.databaseId!) latest = run;
    }
  }
  return latest;
}

/**
 * What the gate App's newest carry check for this PR says of the head, if it
 * says anything (product issue 4869). It only reports, so a partial read
 * gives what it has instead of nothing.
 */
function carryDecisionIn(
  commit: GraphqlCommit,
  number: number,
): CarryDecision | undefined {
  const head = commit.oid;
  if (!head || !/^[0-9a-f]{40}$/.test(head)) return undefined;
  let latest: GateRun | undefined;
  for (const suite of commit.checkSuites?.nodes ?? [])
    for (const run of suite?.carryRuns?.nodes ?? [])
      if (
        run?.externalId === String(number) &&
        run.status === 'COMPLETED' &&
        Number.isSafeInteger(run.databaseId) &&
        (!latest || run.databaseId! > latest.databaseId!)
      )
        latest = run;
  return latest?.summary ? carryDecisionOf(head, latest.summary) : undefined;
}

function carryOf(
  commit: GraphqlCommit,
  number: number,
): { carryDecision?: CarryDecision } {
  const carryDecision = carryDecisionIn(commit, number);
  return carryDecision ? { carryDecision } : {};
}

/**
 * Fetch the check rollup and the Review gates App's result for each refreshed PR
 * in one batched GraphQL query (chunked by ROLLUP_BATCH_SIZE, issue 1650).
 * Makes zero calls when `numbers` is empty.
 */
export function batchRollups(
  run: Runner,
  numbers: number[],
): Map<number, PullChecks | null> {
  const result = new Map<number, PullChecks | null>();
  const unique = [...new Set(numbers)];
  for (const number of unique) assertPullNumber(number);
  for (let start = 0; start < unique.length; start += ROLLUP_BATCH_SIZE) {
    const chunk = unique.slice(start, start + ROLLUP_BATCH_SIZE);
    const fields = chunk
      .map(
        (number) =>
          `p${number}: pullRequest(number: ${number}) { mergeable commits(last: 1) { nodes { commit { oid ${GATE_FIELDS} statusCheckRollup { contexts(first: 100) { ${ROLLUP_CONTEXT_FIELDS} } } } } } }`,
      )
      .join(' ');
    const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`;
    const response = json<GraphqlBatchResponse>(run, 'gh', [
      'api',
      'graphql',
      '-f',
      `owner=${REPO_OWNER}`,
      '-f',
      `name=${REPO_NAME}`,
      '-f',
      `query=${query}`,
    ]);
    if (response.errors?.length)
      throw new Error(
        `GraphQL rollup query failed: ${response.errors.map((e) => e.message ?? 'unknown').join('; ')}`,
      );
    const repository = response.data?.repository;
    if (!repository)
      throw new Error('GraphQL rollup response missing repository');
    for (const number of chunk) {
      const alias = `p${number}`;
      if (!Object.hasOwn(repository, alias))
        throw new Error(`GraphQL rollup response missing ${alias}`);
      const pull = repository[alias];
      const commit = pull?.commits?.nodes?.[0]?.commit;
      const contexts = commit?.statusCheckRollup?.contexts;
      if (!commit || !contexts) {
        result.set(
          number,
          commit?.oid &&
            commit.statusCheckRollup === null &&
            latestGateOf(commit, number) === null
            ? {
                items: [],
                head: commit.oid,
                gateMissing: true,
                ...(pull?.mergeable ? { mergeable: pull.mergeable } : {}),
                ...carryOf(commit, number),
              }
            : null,
        );
        continue;
      }
      const items: RollupItem[] = [];
      for (const node of contexts.nodes ?? [])
        if (node) items.push(normalizeRollupNode(node));
      if (
        contexts.pageInfo?.hasNextPage &&
        !appendRollupContexts(
          run,
          number,
          contexts.pageInfo.endCursor,
          commit.oid,
          items,
        )
      ) {
        result.set(number, null);
        continue;
      }
      const latestGate = latestGateOf(commit, number);
      const gatePassed =
        latestGate?.status === 'COMPLETED' &&
        latestGate.conclusion === 'SUCCESS';
      const reviewCarry =
        gatePassed && latestGate.summary && commit.oid
          ? reviewCarryOf(commit.oid, latestGate.summary)
          : undefined;
      result.set(number, {
        items: latestWorkflowChecks(items),
        ...(commit.oid ? { head: commit.oid } : {}),
        ...(pull?.mergeable ? { mergeable: pull.mergeable } : {}),
        ...(gatePassed ? { gatePassed } : {}),
        ...(latestGate === null ? { gateMissing: true } : {}),
        ...(reviewCarry ? { reviewCarry } : {}),
        ...carryOf(commit, number),
      });
    }
  }
  return result;
}

/** What one fetch of a pull request says, kept until its head or updatedAt moves. */
export interface Facts extends ReviewFacts {
  headReviews?: HeadReview[];
  reviewCarry?: ReviewCarry;
  /**
   * Whether each earlier approval carried to the head and why not, from the
   * gate's carry check. Every head it first appears on, or changes on, is one
   * `review_carry` event in the log, which the carry report counts.
   */
  review_carry?: CarryDecision;
  blockHead?: string;
  blockMain?: string;
  blockResult?: string;
  blockCriteria?: string[];
  /** The criteria the body's `Refs` lines name. */
  linkCriteria?: string[];
  ci?: 'success' | 'failure' | 'pending';
  /** Latest job start or completion timestamp of a train's CI rollup (issue 2637). */
  ciActivity?: string;
  /** The failed jobs and the run of a red train (watch lines name them). */
  failed?: { jobs: string[]; run: number | null };
  members?: { number: number; sha: string }[];
  /** Why a queue draft's members could not be read; read again next pass. */
  members_error?: string;
  reverts?: number[];
  /** `issue:N` and `task:<plan ID>` the body names (claims, step 5). */
  refs?: string[];
}

/** A check can finish publishing carry without moving the PR's updatedAt. */
function hasEarlierApproval(pull: ListedPull, facts: Facts): boolean {
  return (
    (facts.g5Verdict === 'APPROVE' &&
      facts.g5Head !== undefined &&
      facts.g5Head !== pull.headRefOid) ||
    (facts.g6Head !== undefined &&
      facts.g6Head !== pull.headRefOid &&
      pull.labels.some((label) => label.name === G6_APPROVAL))
  );
}

function watchQueue(
  pull: ListedPull,
  facts: Facts,
  state?: string | null,
): boolean {
  return (
    !pull.isDraft &&
    (facts.g5Verdict === 'APPROVE' ||
      state === 'queued' ||
      pull.labels.some(({ name }) => name === 'queued'))
  );
}

interface Cache {
  v: 1;
  open: number[];
  prs: Record<
    string,
    {
      head: string;
      updatedAt: string;
      facts: Facts;
      reviewPaths?: ReviewPaths & { at: number };
    }
  >;
  /** Every agent ID ever seen on the roster, so a retired owner keeps a role. */
  agents: Record<string, Role>;
  /** The `refsOf` rule the cached `refs` were read with. */
  refsRule?: number;
  /** The `trainCiOf` rule the cached trains' `ci` was read with. */
  ciRule?: number;
  /** The rule used by cached path reads. */
  reviewPathsRule?: number;
  /** Of each cancelled train job asked about, whether it hit its time limit. */
  limits?: Record<string, boolean>;
}

/** Bump when `refsOf` learns a new form, or a new fact comes from the body: each is read again once. */
const REFS_RULE = 5;
/** Bump when `trainCiOf` changes: cached trains' checks are read again once. */
const CI_RULE = 3;
const REVIEW_PATHS_RULE = 2;
/** Answers about cancelled jobs that are kept. */
const LIMITS_KEPT = 500;

const cachePath = (context: Context) =>
  join(context.paths.root, 'github-cache.json');

function readCache(context: Context): Cache {
  try {
    const cache = JSON.parse(readFileSync(cachePath(context), 'utf8')) as Cache;
    if (cache.v === 1) {
      // Refs from older rules can miss declarations or hold prose citations
      // (issue 4490). Read each open PR again; keep the agents map.
      if (cache.refsRule !== REFS_RULE) {
        for (const entry of Object.values(cache.prs)) delete entry.facts.refs;
        cache.refsRule = REFS_RULE;
      }
      // A train's passed checks are not read again, so a verdict from an
      // older rule would stay until the pull request moved.
      if (cache.ciRule !== CI_RULE) {
        for (const { facts } of Object.values(cache.prs))
          if (facts.members) delete facts.ci;
        cache.ciRule = CI_RULE;
      }
      if (cache.reviewPathsRule !== REVIEW_PATHS_RULE) {
        for (const entry of Object.values(cache.prs)) delete entry.reviewPaths;
        cache.reviewPathsRule = REVIEW_PATHS_RULE;
      }
      return cache;
    }
  } catch {
    // A missing or damaged cache only costs a full fetch.
  }
  return {
    v: 1,
    open: [],
    prs: {},
    agents: {},
    refsRule: REFS_RULE,
    ciRule: CI_RULE,
    reviewPathsRule: REVIEW_PATHS_RULE,
  };
}

function writeCache(context: Context, cache: Cache) {
  const temp = `${cachePath(context)}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(cache), { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, cachePath(context));
}

/** The issues and plan tasks a PR declares for ownership. */
export function refsOf(body: string, branch = ''): string[] {
  const refs = new Set<string>();
  const branchIssue = /(?:^|\/)issue-([1-9]\d{0,6})(?:-|$)/.exec(branch)?.[1];
  if (branchIssue) refs.add(`issue:${branchIssue}`);
  for (const issue of fixedIssueLines(
    body,
    /^ {0,3}(?:(?:Refs?|Fixes):[ \t]*|(?:No-task:[ \t]*)?Part of[ \t]+|No-task:[ \t]*)issue #?([1-9]\d{0,6})(?=$|[ \t.,(:])/i,
  ))
    refs.add(`issue:${issue}`);
  // "Related task: X", "Related task X", "Refs: X.AC1, X.AC2", "Refs X.AC3":
  // a line that opens with the keyword (a list bullet is allowed), then only
  // the list of plan IDs right after it, stopping at the first other word. Prose
  // after the list, such as "Related task: issue 814 (from 2a-OPS-05 item 4 ...)",
  // names nothing: a no-task PR that mentions a task does not hold it.
  // One blank run before the optional separator, which carries its own: two
  // adjacent runs split the same spaces every way (quadratic, G6 on this change).
  const id = String.raw`${PLAN_ID.source}(?:\.AC\d+)?\b`;
  const keyword = String.raw`(?:Related tasks?|Refs?):?[ \t]+`;
  const list = new RegExp(
    String.raw`^[ \t]*(?:[-*][ \t]+)?${keyword}((?:${id})(?:[ \t]*(?:(?:,|;|and|&)[ \t]*)?(?:${keyword})?(?:${id}))*)`,
    'gm',
  );
  for (const line of body.matchAll(list))
    for (const named of line[1].matchAll(PLAN_ID.words))
      refs.add(`task:${named[0]}`);
  return [...refs].sort();
}

/** Most landed bodies read in one pass: the backlog drains over a few. */
const LANDED_READS = 40;
/** How far back a landed pull request read before its branch was kept is read again: two cost weeks. */
const OWNER_READ_DAYS = 15;

/**
 * The criteria a pull request names, by the parser the landing run's
 * `criterion-coverage` check uses: named criteria on `Refs` lines, not a bare
 * task. A `no-task` pull request is not checked, so it names none.
 */
const namedCriteria = (body: string, labels: { name: string }[] = []) =>
  labels.some((label) => label.name === PRODUCT.labels.noTask)
    ? []
    : criterionIds(body);

interface Body {
  body?: string;
  labels?: { name: string }[];
  head?: { ref?: unknown; repo?: { full_name?: string } | null };
  base?: { ref?: string };
}

/** Only a landing on the default branch can finish an issue. */
const fixesOf = (pull: Pick<RestPullItem, 'body' | 'base'>) =>
  pull.base?.ref === PRODUCT.base ? issuesClosedBy(pull.body ?? '', REPO) : [];
const handoffsOf = (pull: Pick<RestPullItem, 'body' | 'base'>) =>
  pull.base?.ref === PRODUCT.base ? handoffRefs(pull.body ?? '') : [];

/** The pr:check block's facts, or nothing when the body has no block. */
export function blockFacts(body: string): Facts {
  const start = body.indexOf(blockStart);
  if (start < 0) return {};
  const end = body.indexOf(blockEnd, start);
  const block = body.slice(start, end < 0 ? undefined : end);
  const facts: Facts = {};
  const head = headOf(body);
  if (head) facts.blockHead = head;
  const main = mainOf(body);
  if (main) facts.blockMain = main;
  const result = /^RESULT: (\w+)/m.exec(block)?.[1];
  if (result) facts.blockResult = result;
  try {
    const criteria = JSON.parse(criteriaOf(body) ?? 'null') as unknown;
    if (Array.isArray(criteria))
      facts.blockCriteria = criteria.filter(
        (item): item is string => typeof item === 'string',
      );
  } catch {
    // A block without a readable criteria line names none.
  }
  return facts;
}

const FAILED_STATES = new Set([
  'FAILURE',
  'CANCELLED',
  'TIMED_OUT',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
  'ERROR',
]);

/** The checks' overall state: any failure, else anything unfinished, else success. */
export function ciOf(rollup: RollupItem[] | null): Facts['ci'] {
  if (!rollup?.length) return undefined;
  if (
    rollup.some((item) =>
      FAILED_STATES.has(item.conclusion ?? item.state ?? ''),
    )
  )
    return 'failure';
  if (
    rollup.some(
      (item) =>
        (item.status !== undefined && item.status !== 'COMPLETED') ||
        item.state === 'PENDING' ||
        item.state === 'EXPECTED',
    )
  )
    return 'pending';
  return 'success';
}

/**
 * The rollup without the review gates: the App's check and the jobs of the
 * workflow that publishes it say who has approved a head, not how its CI went.
 * A train carries no verdict at all (2026-12-05: train 432 was reported red
 * while its CI ran).
 */
function trainJobs(rollup: RollupItem[] | null): RollupItem[] {
  return (rollup ?? []).filter(
    (item) =>
      item.name !== PRODUCT.reviewGates.name &&
      item.workflowName !== PRODUCT.reviewGates.name,
  );
}

const stateOf = (item: RollupItem) => item.conclusion ?? item.state ?? '';
const nameOf = (item: RollupItem) => item.name ?? item.context ?? '';

/**
 * A train's rollup with each job that its own time limit ended marked as timed
 * out, which Actions does not do. A finished job is asked about once; one whose
 * answer cannot be read stays cancelled until a later pass reads it.
 */
function withTimeouts(
  run: Runner,
  rollup: RollupItem[] | null,
  known: Record<string, boolean>,
): RollupItem[] | null {
  if (!rollup) return rollup;
  return rollup.map((item) => {
    if (
      item.conclusion !== 'CANCELLED' ||
      isNoVerdict(item.name ?? '') ||
      !mayHaveHitItsLimit(item.startedAt, item.completedAt)
    )
      return item;
    const id = /\/actions\/runs\/\d+\/job\/(\d{1,15})\b/.exec(
      item.detailsUrl ?? '',
    )?.[1];
    if (!id) return item;
    const hit = known[id] ?? hitItsLimit(run, REPO, Number(id));
    if (hit !== null) known[id] = hit;
    return hit ? { ...item, conclusion: 'TIMED_OUT' } : item;
  });
}

/**
 * What broke in a train. A cancelled job broke nothing: Mergify cancels a batch's
 * run when it supersedes it or takes it out of the queue (run 47996402517,
 * 2026-12-08: the notice named four cancelled jobs and not the failed one). A
 * roll-up counts only when no other job failed and none it reports was
 * cancelled.
 */
function trainFailures(rollup: RollupItem[] | null): RollupItem[] {
  const jobs = trainJobs(rollup).filter((item) => !isNoVerdict(nameOf(item)));
  const cancelled = jobs
    .filter((item) => stateOf(item) === 'CANCELLED')
    .map(nameOf);
  const failed = jobs.filter(
    (item) => stateOf(item) !== 'CANCELLED' && FAILED_STATES.has(stateOf(item)),
  );
  const own = failed.filter((item) => !isRollUp(nameOf(item)));
  if (own.length) return own;
  return failed.filter(
    (item) => !cancelled.some((name) => ROLL_UPS[nameOf(item)]!.test(name)),
  );
}

/**
 * A train's verdict. Nothing failed and nothing unfinished is not a pass: a
 * head whose CI never started carries only skipped jobs (the Train workflow's
 * `tick`, 2026-12-02), a later job is reported only once its needs end, and a
 * cancelled run judged nothing. So a train passed only when every job it needs
 * to land has succeeded; until then it has no verdict.
 */
export function trainCiOf(rollup: RollupItem[] | null): Facts['ci'] {
  if (trainFailures(rollup).length) return 'failure';
  const jobs = trainJobs(rollup);
  const ended = (item: RollupItem) => FAILED_STATES.has(stateOf(item));
  if (ciOf(jobs.filter((item) => !ended(item))) === 'pending') return 'pending';
  if (jobs.some((item) => ended(item) && !isNoVerdict(nameOf(item))))
    return undefined;
  const passed = PRODUCT.queueChecks.every((name) =>
    rollup?.some((item) => item.name === name && item.conclusion === 'SUCCESS'),
  );
  return passed ? 'success' : undefined;
}

/**
 * The latest job start or completion timestamp of a train's CI rollup (ISO
 * string), or undefined when none is recorded (issue 2637).
 */
export function ciActivityOf(rollup: RollupItem[] | null): string | undefined {
  let latestMs = -Infinity;
  let latest: string | undefined;
  for (const item of trainJobs(rollup)) {
    if (isNoVerdict(nameOf(item))) continue;
    for (const raw of [item.startedAt, item.completedAt]) {
      if (typeof raw !== 'string') continue;
      const ms = Date.parse(raw);
      if (!Number.isFinite(ms) || ms <= latestMs) continue;
      latestMs = ms;
      latest = raw;
    }
  }
  return latest;
}

/** Job names reach an agent through a watch line: only these characters, one token. */
const JOB_NAME = /[^A-Za-z0-9._/()-]+/g;
const MAX_FAILED_JOBS = 5;

/** The failed jobs of a rollup (names cleaned for a watch line) and the run of the first. */
export function failedOf(
  rollup: RollupItem[] | null,
  train: boolean,
): Facts['failed'] {
  const failed = train
    ? trainFailures(rollup)
    : trainJobs(rollup).filter((item) => FAILED_STATES.has(stateOf(item)));
  if (!failed.length) return undefined;
  const jobs = [
    ...new Set(
      failed
        .map((item) =>
          (item.name ?? item.context ?? '')
            .replace(JOB_NAME, '_')
            .replace(/^_+|_+$/g, '')
            .slice(0, 50),
        )
        .filter(Boolean),
    ),
  ].slice(0, MAX_FAILED_JOBS);
  const run = failed
    .map(
      (item) =>
        /\/actions\/runs\/(\d{1,12})\b/.exec(item.detailsUrl ?? '')?.[1],
    )
    .find(Boolean);
  return { jobs, run: run ? Number(run) : null };
}

/**
 * The members a queue draft checks, which its title names; the others are queued
 * ahead of it. The title only narrows what the commits hold.
 */
function checkedBy(title: string, members: { number: number }[] | undefined) {
  const numbers = new Set(namedByTitle(title));
  const found = members
    ?.map((member) => member.number)
    .filter((number) => numbers.has(number));
  return found?.length ? found : null;
}

/** A train body's `- #N at <sha>` rows, in order. */
export function trainMembers(body: string) {
  return [...body.matchAll(/^- #(\d+) at ([0-9a-f]{40})\b/gm)].map((match) => ({
    number: Number(match[1]),
    sha: match[2],
  }));
}

/**
 * The builder a pull request names without a known owner ID: its `factory-owner-role`
 * line, else the role its branch is named for (`platform/...`). Both are text
 * anyone can edit, so they name a role, never a session, and only a builder.
 */
const namedOwner = (line: string | undefined, branch: string) =>
  [line, branch.split('/')[0]].find(
    (name): name is string =>
      name !== undefined &&
      Object.hasOwn(ROLE_NAMES, name) &&
      BUILDER_ROLES.has(ROLE_NAMES[name]!),
  ) ?? null;

// A placeholder records that the branch was read, so historical reads do not
// retry it on every pass. The rest of the event still goes through validation.
const branchForEvent = (branch: string): string | null =>
  textProblem('fields.branch', branch) ? '[redacted]' : branch || null;

/** A train's number, or `qN` for the merge queue draft that is #N. */
const trainOf = (branch: string, number: number) =>
  branch.startsWith(PRODUCT.mergeQueue.branchPrefix)
    ? `q${number}`
    : /^train\/(\d+)$/.exec(branch)?.[1];

/** GitHub's REST pull request, as far as the member rule reads it. */
interface RestPull extends QueuePull {
  user?: unknown;
}

/**
 * The members of a queue draft, by the rule criterion coverage uses: its
 * commits, never its text. REST, since `gh pr view` lists no commit parents.
 */
function queueDraft(run: Runner, number: number) {
  const read = <T>(path: string, paginate = false) => {
    const value = json<unknown>(run, 'gh', [
      'api',
      ...(paginate ? ['--paginate', '--slurp'] : []),
      `repos/${REPO}/${path}`,
    ]);
    return (paginate ? (value as unknown[][]).flat() : value) as T;
  };
  const commitsOf = (pull: number) =>
    read<QueueCommit[]>(`pulls/${pull}/commits?per_page=100`, true);
  const input = {
    draft: read<RestPull>(`pulls/${number}`),
    draftCommits: commitsOf(number),
    open: read<RestPull[]>('pulls?state=open&base=main&per_page=100', true),
    // A member ahead that landed since the draft was built is among the latest.
    merged: read<RestPull[]>(
      'pulls?state=closed&base=main&sort=updated&direction=desc&per_page=100',
    ).filter((pull) => pull.merged_at !== null),
  };
  return accountedMembers(input, queueCandidates(input), commitsOf).map(
    (pull) => ({ number: pull.number, sha: pull.head.sha }),
  );
}

/** The pull requests a body's `Reverts owner/repo#N` lines name. */
export const revertsOf = (body: string) =>
  [...body.matchAll(/^Reverts [\w.-]+\/[\w.-]+#(\d+)[ \t\r]*$/gm)].map(
    (match) => Number(match[1]),
  );

export function rateProblem(run: Runner): string | undefined {
  const limits = json<{
    resources: Record<string, { limit: number; remaining: number }>;
  }>(run, 'gh', ['api', 'rate_limit']);
  for (const name of ['core', 'graphql']) {
    const { limit, remaining } = limits.resources[name] ?? {};
    if (!limit) continue;
    if (remaining / limit < RATE_FLOOR)
      return `gh ${name === 'core' ? 'REST' : 'GraphQL'} has ${remaining} of ${limit} left (under ${RATE_FLOOR * 100}%), so this run was skipped`;
  }
  return undefined;
}

export const github: Collector = {
  name: 'github',
  collect(context) {
    const { run, state } = context;
    const skipped = rateProblem(run);
    if (skipped) return { observations: [], skipped };

    const cache = readCache(context);
    for (const [id, role] of rosterRoles()) cache.agents[id] = role;
    const pulls = openPullsRest(run);
    const ownerMarkerProblems = repairOwnerMarkers(context, pulls, (body) => [
      ...refsOf(body),
      ...issuesClosedBy(body, REPO).map((issue) => `issue:${issue}`),
    ]);

    const observations: Observation[] = [];
    const openNow = new Set(pulls.map((pull) => pull.number));

    // Pull requests that left the open list since the last run: trains first,
    // because a landed train's bot-closed members landed with it.
    const gone = cache.open.filter((number) => !openNow.has(number));
    const landedTrains = new Set<string>();
    const closedTrains = new Set<string>();
    const vanished: {
      number: number;
      merged: boolean;
      train?: string;
      named: string[];
      reverts: number[];
      fixedIssues: number[];
      handoffs: string[];
      foreignHead: boolean;
    }[] = [];
    for (const number of gone) {
      assertPullNumber(number);
      const view = json<RestPullItem>(run, 'gh', [
        'api',
        `repos/${REPO}/pulls/${number}`,
      ]);
      const stateText = restPullState(view);
      if (stateText === 'OPEN' || isRefreshClosure(context.paths.root, view)) {
        // The list can race a reopen. Keep this PR in the cache so a later
        // genuine close is still detected.
        openNow.add(number);
        continue;
      }
      const train = trainOf(view.head.ref, number);
      vanished.push({
        number,
        merged: stateText === 'MERGED',
        train,
        // The body as it left: it may have changed since the last open read.
        named: namedCriteria(view.body ?? '', view.labels),
        reverts: revertsOf(view.body ?? ''),
        fixedIssues: fixesOf(view),
        handoffs: handoffsOf(view),
        foreignHead: view.head.repo?.full_name !== REPO,
      });
      if (train)
        (stateText === 'MERGED' ? landedTrains : closedTrains).add(train);
    }
    for (const {
      number,
      merged,
      train,
      named,
      reverts,
      fixedIssues,
      handoffs,
      foreignHead,
    } of vanished) {
      if (train) {
        observations.push({
          subject: `train:${train}`,
          state: merged ? 'landed' : 'closed',
        });
        continue;
      }
      const subject = state.subjects[`pr:${number}`];
      const rode = subject?.fields.train as string | undefined;
      const landed =
        merged ||
        (rode !== undefined &&
          (landedTrains.has(rode) ||
            state.subjects[`train:${rode}`]?.state === 'landed'));
      observations.push({
        subject: `pr:${number}`,
        state: landed ? 'landed' : 'closed',
        fields: landed
          ? {
              merged: landed,
              linkCriteria: named,
              fixedIssues,
              handoff_refs: handoffs,
              foreign_head: foreignHead,
              ...(reverts.length ? { reverts } : {}),
            }
          : { merged: landed },
      });
      delete cache.prs[number];
    }

    // A `pr:` subject an agent wrote for a number that is not a pull request
    // (`crewmill-task blocked 814 ...` reads a bare number as a PR, and 814 is an
    // issue) is on no open list and in no cache, so nothing ever closes it and
    // the rail shows a PR GitHub does not have. Ask once over REST; GitHub's
    // HTTP 404 closes it, and any other failure waits.
    const terminal = new Set(['landed', 'closed']);
    const known = new Set(gone);
    for (const [key, subject] of Object.entries(state.subjects)) {
      const match = /^pr:(\d+)$/.exec(key);
      if (!match || terminal.has(subject.state ?? '')) continue;
      const number = Number(match[1]);
      if (
        !Number.isInteger(number) ||
        number <= 0 ||
        openNow.has(number) ||
        known.has(number)
      )
        continue;
      const view = run('gh', ['api', `repos/${REPO}/pulls/${number}`]);
      if (view.code !== 0) {
        if (
          /\bHTTP 404\b|could not resolve to a pullrequest/i.test(view.stderr)
        )
          observations.push({
            subject: key,
            state: 'closed',
            fields: { merged: false, not_a_pr: true },
          });
        continue;
      }
      let parsed: RestPullItem;
      let viewed: string;
      try {
        parsed = JSON.parse(view.stdout) as RestPullItem;
        viewed = restPullState(parsed);
      } catch {
        continue;
      }
      // Open: the list above was read before the agent's write, and the next run sees it.
      // Not the `gone` rule that lets a train's bot-closed members land with it:
      // a pull request this collector saw open is in the cache and takes the
      // `gone` path above, so one that arrives here was never seen on a train.
      if (
        viewed === 'MERGED' ||
        (viewed === 'CLOSED' && !isRefreshClosure(context.paths.root, parsed))
      )
        observations.push({
          subject: key,
          state: viewed === 'MERGED' ? 'landed' : 'closed',
          fields:
            viewed === 'MERGED'
              ? {
                  merged: true,
                  fixedIssues: fixesOf(parsed),
                  handoff_refs: handoffsOf(parsed),
                  foreign_head: parsed.head.repo?.full_name !== REPO,
                }
              : { merged: false },
        });
    }

    // Landed pull requests whose body was never read (landed before this was
    // read, or opened and landed between two passes): newest first, a few a
    // pass. One that cannot be read now is tried again. The read also takes
    // whose it was (its owner lines and branch), so a landing the history
    // collector wrote with no owner can still be put to a role by the cost
    // report; one that landed in the last OWNER_READ_DAYS with its body read
    // before the branch was kept is read once more (product #3501: after
    // the event log lost 2026-12-08 to 12-10, all 42 of 12-09 were "unknown").
    // For old records with only loose refs, backfill the closing references
    // if the old refs could still affect an open issue (product #3549).
    const recent = context.now.getTime() - OWNER_READ_DAYS * 86_400_000;
    const unread = Object.values(state.subjects)
      .filter((subject) => {
        const number = Number(subject.id);
        const landedAt = subject.fields.landed_at;
        const when = Date.parse(
          typeof landedAt === 'string' ? landedAt : (subject.since ?? ''),
        );
        const { fixedIssues, refs } = subject.fields;
        const needsFixes =
          fixedIssues === undefined &&
          Array.isArray(refs) &&
          refs.some(
            (ref) =>
              typeof ref === 'string' &&
              ref.startsWith('issue:') &&
              state.subjects[ref]?.state === 'open',
          );
        return (
          subject.kind === 'pr' &&
          subject.state === 'landed' &&
          (subject.fields.linkCriteria === undefined ||
            (subject.fields.branch === undefined && when >= recent) ||
            needsFixes ||
            (subject.fields.handoff_refs === undefined &&
              when >= context.now.getTime() - 4 * 3_600_000 &&
              Array.isArray(refs) &&
              refs.some(
                (ref) =>
                  typeof ref === 'string' &&
                  ref.startsWith('issue:') &&
                  typeof state.subjects[ref]?.fields.claimed_by === 'string',
              ))) &&
          Number.isInteger(number) &&
          number > 0 &&
          !openNow.has(number) &&
          !known.has(number)
        );
      })
      .map((subject) => Number(subject.id))
      .sort((a, b) => b - a)
      .slice(0, LANDED_READS);
    for (const number of unread) {
      const view = run('gh', ['api', `repos/${REPO}/pulls/${number}`]);
      if (view.code !== 0) continue;
      let parsed: Body;
      try {
        parsed = JSON.parse(view.stdout) as Body;
      } catch {
        continue;
      }
      const { body, labels } = parsed;
      const reverts = revertsOf(body ?? '');
      const branch =
        typeof parsed.head?.ref === 'string' ? parsed.head.ref : '';
      // Only what the body names: an owner the open list saw stays.
      const owner = ownerOf(body) ?? undefined;
      const ownerRole = namedOwner(
        ownerRoleOf(body ?? '') ?? undefined,
        branch,
      );
      const role = owner ? cache.agents[owner] : undefined;
      observations.push({
        subject: `pr:${number}`,
        ...(role && !state.subjects[`pr:${number}`]?.role ? { role } : {}),
        fields: {
          linkCriteria: namedCriteria(body ?? '', labels),
          fixedIssues: fixesOf(parsed),
          handoff_refs: handoffsOf(parsed),
          foreign_head: parsed.head?.repo?.full_name !== REPO,
          ...(reverts.length ? { reverts } : {}),
          branch: branchForEvent(branch),
          ...(owner ? { owner } : {}),
          ...(ownerRole ? { owner_role: ownerRole } : {}),
        },
      });
    }

    // Open pull requests: decide which moved and which only need check refresh,
    // then fetch all needed check rollups in one batched GraphQL query.
    const changed = new Set<number>();
    const refreshChecks = new Set<number>();
    for (const pull of pulls) {
      const cached = cache.prs[pull.number];
      if (
        !cached ||
        cached.facts.members_error !== undefined ||
        // Entries from before refs existed are read once more.
        cached.facts.refs === undefined ||
        cached.facts.headReviews === undefined ||
        cached.head !== pull.headRefOid ||
        cached.updatedAt !== pull.updatedAt
      )
        changed.add(pull.number);
      else if (
        pull.privateFork ||
        cached.facts.ci === 'pending' ||
        cached.facts.ci === 'failure' ||
        watchQueue(
          pull,
          cached.facts,
          state.subjects[`pr:${pull.number}`]?.state,
        ) ||
        hasEarlierApproval(pull, cached.facts) ||
        (trainOf(pull.headRefName, pull.number) &&
          cached.facts.ci !== 'success')
      )
        refreshChecks.add(pull.number);
    }
    const checks = batchRollups(run, [...changed, ...refreshChecks]);

    for (const pull of pulls) {
      const cached = cache.prs[pull.number];
      const check = checks.get(pull.number);
      // The list and the rollup can see different heads during a push.
      const headMoved =
        check?.head !== undefined && check.head !== pull.headRefOid;
      // GitHub statuses follow the commit. A same-repository PR may use the
      // same SHA as a fork PR and still has its own scanner coverage.
      const statusCheckRollup =
        check?.head === pull.headRefOid
          ? check.items.filter(
              ({ context }) =>
                pull.privateFork || context !== FORK_SECURITY_STATUS,
            )
          : null;
      const reviewCarry =
        check?.reviewCarry?.head === pull.headRefOid
          ? check.reviewCarry
          : undefined;
      // A decision stays with its head: a read that failed, or that saw
      // another head during a push, keeps the one known rather than logging
      // it gone and back.
      const carryDecision =
        check?.head === pull.headRefOid
          ? check.carryDecision?.head === pull.headRefOid
            ? check.carryDecision
            : undefined
          : cached?.head === pull.headRefOid &&
              cached.facts.review_carry?.head === pull.headRefOid
            ? cached.facts.review_carry
            : undefined;
      if (changed.has(pull.number)) {
        const comments = issueCommentsRest(run, pull.number);
        const facts: Facts = {
          ...blockFacts(pull.body),
          // Only the reviewers' login counts, as in `Review gates`: a stranger's
          // comment must not start a path read or a G6 request.
          ...reviewFacts(
            pull.number,
            comments.filter(({ author }) => author === PRODUCT.owner),
          ),
          headReviews: reviewsOnHead(
            pull.number,
            pull.headRefOid,
            PRODUCT.owner,
            comments,
          ),
          ...(reviewCarry ? { reviewCarry } : {}),
          ...(carryDecision ? { review_carry: carryDecision } : {}),
          refs: refsOf(
            pull.body,
            pull.foreignHead ? undefined : pull.headRefName,
          ),
          linkCriteria: criterionIds(pull.body),
        };
        const train = trainOf(pull.headRefName, pull.number);
        const rollup = train
          ? withTimeouts(run, statusCheckRollup, (cache.limits ??= {}))
          : statusCheckRollup;
        const ci = headMoved ? 'pending' : (train ? trainCiOf : ciOf)(rollup);
        if (ci) facts.ci = ci;
        const ciActivity = train ? ciActivityOf(rollup) : undefined;
        if (ciActivity) facts.ciActivity = ciActivity;
        const failed = failedOf(rollup, Boolean(train));
        if (failed) facts.failed = failed;
        if (pull.headRefName.startsWith(PRODUCT.mergeQueue.branchPrefix))
          try {
            facts.members = queueDraft(run, pull.number);
          } catch (error) {
            facts.members_error =
              `could not read its members: ${(error as Error).message}`.slice(
                0,
                200,
              );
          }
        else if (train) facts.members = trainMembers(pull.body);
        const reverts = revertsOf(pull.body);
        if (reverts.length) facts.reverts = reverts;
        cache.prs[pull.number] = {
          head: pull.headRefOid,
          updatedAt: pull.updatedAt,
          facts,
          ...(cached?.head === pull.headRefOid
            ? { reviewPaths: cached.reviewPaths }
            : {}),
        };
      } else if (refreshChecks.has(pull.number)) {
        // A check finishing does not move updatedAt (G5, #1413), so a pull
        // request whose checks were unfinished, and an open train whose checks
        // had not passed (a red one too: a rerun of a failed job moves no
        // timestamp), have only their checks read again.
        if (reviewCarry) cached.facts.reviewCarry = reviewCarry;
        else delete cached.facts.reviewCarry;
        if (carryDecision) cached.facts.review_carry = carryDecision;
        else delete cached.facts.review_carry;
        const train = Boolean(trainOf(pull.headRefName, pull.number));
        const rollup = train
          ? withTimeouts(run, statusCheckRollup, (cache.limits ??= {}))
          : statusCheckRollup;
        const ci = headMoved ? 'pending' : (train ? trainCiOf : ciOf)(rollup);
        if (ci) cached.facts.ci = ci;
        else delete cached.facts.ci;
        const ciActivity = train ? ciActivityOf(rollup) : undefined;
        if (ciActivity) cached.facts.ciActivity = ciActivity;
        else delete cached.facts.ciActivity;
        const failed = failedOf(rollup, train);
        if (failed) cached.facts.failed = failed;
        else delete cached.facts.failed;
      }
    }

    // Members of open trains, so their pull requests show `in-train`.
    const inTrain = new Map<number, string>();
    for (const pull of pulls) {
      const train = trainOf(pull.headRefName, pull.number);
      if (!train) continue;
      const { facts } = cache.prs[pull.number];
      for (const member of facts.members ?? [])
        inTrain.set(member.number, train);
      const ci = facts.ci;
      observations.push({
        subject: `train:${train}`,
        title: pull.title,
        sha: pull.headRefOid,
        state:
          ci === 'success'
            ? 'green'
            : ci === 'failure'
              ? 'red'
              : ci === 'pending'
                ? 'ci'
                : 'open',
        fields: {
          members:
            facts.members?.map((member) => member.number) ??
            (facts.members_error ? null : []),
          members_error: facts.members_error ?? null,
          checking: checkedBy(pull.title, facts.members),
          head: pull.headRefOid,
          ci: ci ?? null,
          ci_activity: facts.ciActivity ?? null,
          failed_jobs: facts.failed?.jobs.join(',') || null,
          run: facts.failed?.run ?? null,
        },
        links: [`pr:${pull.number}`],
      });
    }

    const bundles = Object.values(state.subjects).filter(
      (issue) =>
        issue.kind === 'issue' &&
        issue.state === 'open' &&
        issue.fields.bundle === true,
    );
    for (const pull of pulls) {
      if (trainOf(pull.headRefName, pull.number)) continue;
      const observed = cache.prs[pull.number];
      const { facts } = observed;
      const owner = ownerOf(pull.body);
      const shown = Object.fromEntries(
        Object.entries(facts).filter(
          ([key]) =>
            !['members', 'members_error', 'owner', 'ownerRole'].includes(key),
        ),
      );
      const subject = state.subjects[`pr:${pull.number}`];
      const train = inTrain.get(pull.number);
      const role = owner ? cache.agents[owner] : undefined;
      const labels = pull.labels.map((label) => label.name).sort();
      const now = context.now.getTime();
      const reopened = subject?.state === 'closed';
      let reviewReadyAt: string | null = null;
      if (
        readyForReview(reopened ? null : (subject?.state ?? null), pull.isDraft)
      ) {
        reviewReadyAt = context.now.toISOString();
        if (!reopened && subject?.sha === pull.headRefOid) {
          const previous = subject.fields.reviewReadyAt;
          if (typeof previous === 'string') reviewReadyAt = previous;
          else if (
            previous === undefined &&
            (subject.fields.draft === false || subject.state === 'ready')
          ) {
            // Seed existing ready heads at cutover with the later of the PR's
            // last GitHub update and its ledger state change.
            const latest = Math.max(
              Date.parse(pull.updatedAt),
              Date.parse(subject.since ?? pull.updatedAt),
            );
            if (Number.isFinite(latest) && latest <= now)
              reviewReadyAt = new Date(latest).toISOString();
          }
        }
      }
      const fixes =
        bundles.length && !pull.foreignHead
          ? issuesClosedBy(pull.body, REPO)
          : [];
      const bundle =
        !pull.foreignHead &&
        bundles.find(
          ({ id }) =>
            fixes.includes(Number(id)) || facts.refs?.includes(`issue:${id}`),
        );
      if (
        bundle &&
        (observed.reviewPaths?.changes === undefined ||
          (observed.reviewPaths.changes === null &&
            now - observed.reviewPaths.at >= 30 * 60_000))
      )
        observed.reviewPaths = {
          at: now,
          ...reviewPaths(run, pull.number, true, pull.headRefOid),
        };
      const members = bundle ? openBundleMembers(state, bundle.id) : [];
      const bundleProblem = bundle
        ? bundlePullProblems(
            observed.reviewPaths,
            bundle.fields.bundle_g6 === true &&
              members.every((member) => member.fields.bundle_g6 === true),
            [bundle.id, ...members.map(({ id }) => id)],
            fixes,
          )
        : null;
      // Read the changed paths once the head is overdue, or at once when G5 has
      // approved it: from then on the paths decide whether G6 is owed, and a
      // queued pull request waits in Mergify for a G6 nobody asked for.
      const g5Done = g5Approved({
        sha: pull.headRefOid,
        fields: { ...facts, labels },
      });
      if (
        (reviewReadyAt || g5Done) &&
        !pull.foreignHead &&
        !bundle &&
        !train &&
        !labels.includes('hold') &&
        (g5Done || !labels.includes('queued')) &&
        // As `Review gates` counts it: the comment and the label together.
        !g6Approved({ sha: pull.headRefOid, fields: { ...facts, labels } }) &&
        !carriedFrom(
          { sha: pull.headRefOid, fields: { ...facts, labels } },
          'g6',
        ) &&
        !needsG6(labels) &&
        (g5Done ||
          (reviewReadyAt !== null &&
            now - Date.parse(reviewReadyAt) > REVIEW_WAIT_MIN * 60_000)) &&
        (observed.reviewPaths === undefined ||
          (observed.reviewPaths.guarded === null &&
            observed.reviewPaths.gateFileLimit !== true &&
            now - observed.reviewPaths.at >= 30 * 60_000))
      )
        observed.reviewPaths = {
          at: now,
          ...reviewPaths(run, pull.number, false, pull.headRefOid),
        };
      const check = checks.get(pull.number);
      const blockers =
        watchQueue(pull, facts, subject?.state) &&
        check &&
        check.head === pull.headRefOid
          ? checkBlockers(
              check.mergeable,
              check.gatePassed === true,
              check.items,
            )
          : null;
      const observation: Observation = {
        subject: `pr:${pull.number}`,
        title: pull.title,
        sha: pull.headRefOid,
        fields: {
          labels,
          draft: pull.isDraft,
          queueBlockers: queueBlockers(pull, blockers),
          reviewReadyAt,
          reviewGuarded: observed.reviewPaths
            ? observed.reviewPaths.gateFileLimit === true ||
              observed.reviewPaths.guarded !== false
            : null,
          bundle_pr_problem: bundleProblem,
          fixedIssues: bundle ? fixes : null,
          closes: pull.foreignHead ? [] : issuesClosedBy(pull.body, REPO),
          owner: owner ?? null,
          ...(ownerMarkerProblems.has(pull.number)
            ? { owner_marker_problem: ownerMarkerProblems.get(pull.number) }
            : {}),
          owner_role: namedOwner(
            ownerRoleOf(pull.body) ?? undefined,
            pull.headRefName,
          ),
          branch: branchForEvent(pull.headRefName),
          foreign_head: pull.foreignHead,
          train: train ?? null,
          blockHead: null,
          blockMain: null,
          blockResult: null,
          blockCriteria: null,
          linkCriteria: null,
          g6Head: null,
          g5Head: null,
          g5Verdict: null,
          g5Text: null,
          headReviews: null,
          reviewCarry: null,
          review_carry: null,
          ci: null,
          failed: null,
          refs: null,
          reverts: null,
          ...shown,
          ...(pull.labels.some((label) => label.name === PRODUCT.labels.noTask)
            ? { linkCriteria: [] }
            : {}),
        },
      };
      if (role) observation.role = role;
      if (train) observation.state = 'in-train';
      else if (
        subject?.state === 'in-train' &&
        typeof subject.fields.in_train_from === 'string' &&
        (closedTrains.has(String(subject.fields.train)) ||
          state.subjects[`train:${String(subject.fields.train)}`]?.state ===
            'closed')
      )
        // Its train closed unmerged: hand it back to where it was.
        observation.state = subject.fields.in_train_from;
      else observation.state = pull.isDraft ? 'draft' : 'review';
      observations.push(observation);
    }

    cache.limits = Object.fromEntries(
      Object.entries(cache.limits ?? {}).slice(-LIMITS_KEPT),
    );
    cache.open = [...openNow];
    for (const number of Object.keys(cache.prs))
      if (!openNow.has(Number(number))) delete cache.prs[number];
    writeCache(context, cache);
    if (context.env.FACTORY_WRITE_FORK_SECURITY === '1') {
      for (const error of reportForkSecurity(
        run,
        REPO,
        PRODUCT.labels.needsG6,
        pulls,
      ))
        console.error(`private fork security: ${error}`);
    }
    return { observations };
  },
};
