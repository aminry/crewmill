// The GitHub reads that the collector shares with the passes acting on pull
// requests: the rate check, open pull requests and comments over paginated
// REST, and the batched check rollups. They live apart from the collector
// (collectors/github.ts) so a command that reads a pull request loads none of
// the collector's code.
import { FACTORY, PRODUCT, REVIEW_POLICY, reviewGateFor } from './project.ts';
import { ownerReadable } from './pr-owner-markers.ts';
import {
  carryDecisionOf,
  carrySummary,
  reviewFreeOf,
  type CarryDecision,
  type ReviewCarry,
  type ReviewComment,
} from './review-facts.ts';
import { json, type Runner } from './runner.ts';

/** Below this share of either limit left, a run is skipped. */
export const RATE_FLOOR = 0.4;

const REPO = PRODUCT.repo;
// The repository's own owner and name, not `product.name`, which is the
// product's display name and need not be the repository's.
const [REPO_OWNER, REPO_NAME] = REPO.split('/') as [string, string];
/** The most pages of 100 an open pull request list is read in before it fails closed. */
export const MAX_OPEN_PAGES = 10;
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

export interface RollupItem {
  databaseId?: number;
  suiteId?: number;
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
  /** The status of the check run's suite (its workflow run, for Actions). */
  runStatus?: string;
  startedAt?: string;
  completedAt?: string;
}

export interface RestPullItem {
  number: number;
  title: string;
  state?: string;
  merged?: boolean;
  merged_at?: string | null;
  closed_at?: string | null;
  draft?: boolean;
  updated_at: string;
  head: { sha: string; ref: string; repo?: { full_name?: string } | null };
  base?: {
    ref?: string;
    repo?: { full_name?: string; private?: boolean };
  };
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
    databaseId?: number | null;
    status?: string | null;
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
  requestSuites?: RequestSuites | null;
  oid?: string | null;
  statusCheckRollup?: { contexts?: GraphqlContexts | null } | null;
  checkSuites?: GateConnection<{
    checkRuns: GateConnection<GateRun>;
    /** The App's carry check, where the project names one. */
    carryRuns?: { nodes?: (GateRun | null)[] | null } | null;
  }> | null;
}

interface GraphqlPullRollup {
  baseRef?: { target?: { oid?: string } | null } | null;
  mergeable?: string | null;
  closingIssuesReferences?: {
    totalCount?: number;
    nodes?: ({ number?: number } | null)[] | null;
  } | null;
  commits?: {
    nodes?: ({ commit?: GraphqlCommit | null } | null)[] | null;
  } | null;
}

// A suite exists even while every job is waiting on needs:.
export const REQUEST_SUITES = `requestSuites: checkSuites(last: 50) {
  pageInfo { hasPreviousPage }
  nodes { databaseId status conclusion app { slug } workflowRun { databaseId createdAt event file { path } } }
}`;

export interface RequestSuites {
  pageInfo?: { hasPreviousPage: boolean };
  nodes: ({
    databaseId: number;
    status: string;
    conclusion: string | null;
    app?: { slug: string } | null;
    workflowRun: {
      databaseId: number;
      createdAt: string;
      event: string;
      file: { path: string } | null;
    } | null;
  } | null)[];
}

export interface PullChecks {
  baseTip?: string;
  requestSuites?: RequestSuites | null;
  items: RollupItem[];
  /** Before collapsing reruns for the current CI verdict. */
  attempts?: RollupItem[];
  head?: string;
  mergeable?: string | null;
  gatePassed?: true;
  gateMissing?: true;
  reviewFree?: string;
  reviewCarry?: ReviewCarry;
  carryDecision?: CarryDecision;
  /** The issues GitHub closes when this pull request lands (keywords and manual links). */
  closingIssues?: number[];
}

/**
 * GitHub's closing references of a pull request, when the response carries
 * them all. A list cut short by the page (more than it returns) is unreadable,
 * like an absent one: the reference left out may be the partial one.
 */
function closingOf(pull: GraphqlPullRollup | null | undefined) {
  const references = pull?.closingIssuesReferences;
  const nodes = references?.nodes;
  if (
    !Array.isArray(nodes) ||
    !Number.isSafeInteger(references?.totalCount) ||
    references!.totalCount! > nodes.length
  )
    return {};
  const closingIssues = nodes
    .map((node) => node?.number)
    .filter(
      (number): number is number => Number.isSafeInteger(number) && number! > 0,
    );
  return { closingIssues };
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
  'pageInfo { hasNextPage endCursor } nodes { __typename ... on CheckRun { databaseId name status conclusion detailsUrl startedAt completedAt checkSuite { databaseId status app { slug } workflowRun { databaseId workflow { databaseId name } } } } ... on StatusContext { context state targetUrl } }';

const GATE_RUN_FIELDS = 'databaseId externalId conclusion status summary';
const CARRY_FIELDS = PRODUCT.reviewGates.carryName
  ? ` carryRuns: checkRuns(last: 5, filterBy: { checkName: ${JSON.stringify(PRODUCT.reviewGates.carryName)}, checkType: ALL }) { nodes { ${GATE_RUN_FIELDS} } }`
  : '';
const gateIdentity = reviewGateFor(PRODUCT.repo, FACTORY, PRODUCT)!;
const GATE_FIELDS = `checkSuites(last: 5, filterBy: { appId: ${gateIdentity.appId} }) { pageInfo { hasPreviousPage } nodes { checkRuns(last: 25, filterBy: { checkName: ${JSON.stringify(gateIdentity.name)}, checkType: ALL }) { pageInfo { hasPreviousPage } nodes { ${GATE_RUN_FIELDS} } }${CARRY_FIELDS} } }`;

export const restPullState = (pull: {
  state?: string;
  merged?: boolean;
  merged_at?: string | null;
}) =>
  pull.merged || Boolean(pull.merged_at)
    ? 'MERGED'
    : (pull.state ?? '').toUpperCase();

export function baseRefPath(branch: string) {
  if (
    !/^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,199}$/.test(branch) ||
    branch.split('/').some((part) => !part || part === '.' || part === '..')
  )
    return null;
  return `git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`;
}

/** A pull list can retain its old base SHA. Share one live read per target
 * within a pass, including a failed read. Each new pass gets its own cache. */
export function liveBaseTips(run: Runner, repo = REPO) {
  const tips = new Map<string, string | null>();
  return (branch: string) => {
    if (tips.has(branch)) return tips.get(branch)!;
    const path = baseRefPath(branch);
    let tip: string | null = null;
    if (path) {
      try {
        const value = json<{ object?: { sha?: unknown } }>(run, 'gh', [
          'api',
          `repos/${repo}/${path}`,
        ]).object?.sha;
        if (typeof value === 'string' && /^[a-f0-9]{40}$/.test(value))
          tip = value;
      } catch {
        // No stale verdict can stand in for an unavailable ref.
      }
    }
    tips.set(branch, tip);
    return tip;
  };
}

export function assertPullNumber(number: number) {
  if (!Number.isInteger(number) || number <= 0)
    throw new Error(`invalid pull request number: ${String(number)}`);
}

/**
 * List every open pull request over paginated REST (zero GraphQL cost).
 * Fails closed if the list exceeds MAX_OPEN_PAGES so a truncated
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
        // A fork names no owner: anyone can write its body (ownerReadable).
        body: ownerReadable(item, repo).body ?? '',
      });
    }
    if (listed.length < 100) return [...byNumber.values()];
  }
  throw new Error(
    `open pull requests did not fit in ${MAX_OPEN_PAGES} REST pages`,
  );
}

/**
 * Read a pull request's issue comments over paginated REST (zero GraphQL cost).
 * Fails closed if a thread exceeds MAX_COMMENT_PAGES so a newer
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
  if (node.checkSuite?.databaseId) item.suiteId = node.checkSuite.databaseId;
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
  if (node.checkSuite?.status) item.runStatus = node.checkSuite.status;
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

export class LiveReadError extends Error {}

function validatePage(contexts: {
  nodes?: unknown;
  pageInfo?: { hasNextPage?: boolean } | null;
}) {
  if (
    typeof contexts.pageInfo?.hasNextPage !== 'boolean' ||
    !Array.isArray(contexts.nodes) ||
    contexts.nodes.includes(null)
  )
    throw new LiveReadError('request failed');
}

function appendRollupContexts(
  run: Runner,
  number: number,
  initialCursor: string | null | undefined,
  head: string | null | undefined,
  items: RollupItem[],
  interactive: boolean,
) {
  const limit = interactive ? 3 : MAX_ROLLUP_PAGES;
  let cursor = initialCursor ?? '';
  for (let page = 2; page <= limit; page += 1) {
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
    if (interactive && commit?.oid && commit.oid !== head)
      throw new LiveReadError('head changed while reading');
    if (head && commit?.oid !== head) return false;
    const contexts = commit?.statusCheckRollup?.contexts;
    if (!contexts)
      throw new Error(
        `GraphQL rollup page ${page} for #${number} missing contexts`,
      );
    if (interactive) validatePage(contexts);
    for (const node of contexts.nodes ?? [])
      if (node) items.push(normalizeRollupNode(node));
    if (!contexts.pageInfo?.hasNextPage) return true;
    cursor = contexts.pageInfo.endCursor ?? '';
  }
  if (interactive)
    throw new LiveReadError(
      `more than ${limit * 100} results (${limit} page limit)`,
    );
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
      if (!Number.isSafeInteger(run.databaseId) || run.databaseId! <= 0)
        return undefined;
      if (!latest || run.databaseId! > latest.databaseId!) latest = run;
    }
  }
  return latest;
}

/**
 * What the gate App's newest carry check for this PR says of the head, if it
 * says anything. It only reports, so a partial read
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
 * in one batched GraphQL query (chunked by ROLLUP_BATCH_SIZE).
 * Makes zero calls when `numbers` is empty.
 */
export function batchRollups(
  run: Runner,
  numbers: number[],
  {
    includeContexts = true,
    includeRequestSuites = false,
    expectedHead = '',
  } = {},
): Map<number, PullChecks | null> {
  const interactive = Boolean(expectedHead);
  const result = new Map<number, PullChecks | null>();
  const unique = [...new Set(numbers)];
  for (const number of unique) assertPullNumber(number);
  for (let start = 0; start < unique.length; start += ROLLUP_BATCH_SIZE) {
    const chunk = unique.slice(start, start + ROLLUP_BATCH_SIZE);
    // Queue admission uses the Review gates App result and checks the exact
    // workflow separately. It needs the rollup's presence, but not its jobs.
    const contextFields = includeContexts
      ? `contexts(first: 100) { ${ROLLUP_CONTEXT_FIELDS} }`
      : 'contexts(first: 1) { __typename }';
    const fields = chunk
      .map(
        (number) =>
          `p${number}: pullRequest(number: ${number}) { mergeable baseRef { target { oid } } closingIssuesReferences(first: 25) { totalCount nodes { number } } commits(last: 1) { nodes { commit { oid ${GATE_FIELDS} ${includeRequestSuites ? REQUEST_SUITES : ''} statusCheckRollup { ${contextFields} } } } } }`,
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
      if (interactive) {
        if (typeof commit?.oid !== 'string' || !commit.oid)
          throw new LiveReadError('request failed');
        if (commit.oid !== expectedHead)
          throw new LiveReadError('head changed while reading');
      }
      if (!commit || !contexts) {
        result.set(
          number,
          commit?.oid &&
            commit.statusCheckRollup === null &&
            latestGateOf(commit, number) === null
            ? {
                items: [],
                requestSuites: commit.requestSuites,
                head: commit.oid,
                gateMissing: true,
                ...(pull?.mergeable ? { mergeable: pull.mergeable } : {}),
                ...(pull?.baseRef?.target?.oid
                  ? { baseTip: pull.baseRef.target.oid }
                  : {}),
                ...carryOf(commit, number),
                ...closingOf(pull),
              }
            : null,
        );
        continue;
      }
      if (interactive) validatePage(contexts);
      const items: RollupItem[] = [];
      if (includeContexts)
        for (const node of contexts.nodes ?? [])
          if (node) items.push(normalizeRollupNode(node));
      if (
        includeContexts &&
        contexts.pageInfo?.hasNextPage &&
        !appendRollupContexts(
          run,
          number,
          contexts.pageInfo.endCursor,
          commit.oid,
          items,
          interactive,
        )
      ) {
        result.set(number, null);
        continue;
      }
      const latestGate = latestGateOf(commit, number);
      const gatePassed =
        latestGate?.status === 'COMPLETED' &&
        latestGate.conclusion === 'SUCCESS';
      const reviewFree =
        gatePassed && latestGate.summary
          ? reviewFreeOf(latestGate.summary)
          : undefined;
      const reviewCarry =
        gatePassed && commit.oid
          ? carrySummary(
              number,
              commit.oid,
              latestGate.summary,
              !REVIEW_POLICY.policy.carryPaths?.length &&
                REPO.toLowerCase() !== FACTORY.repo.toLowerCase(),
            )
          : undefined;
      result.set(number, {
        items: latestWorkflowChecks(items),
        attempts: items,
        requestSuites: commit.requestSuites,
        ...(commit.oid ? { head: commit.oid } : {}),
        ...(pull?.mergeable ? { mergeable: pull.mergeable } : {}),
        ...(pull?.baseRef?.target?.oid
          ? { baseTip: pull.baseRef.target.oid }
          : {}),
        ...(gatePassed ? { gatePassed } : {}),
        ...(latestGate === null ? { gateMissing: true } : {}),
        ...(reviewFree ? { reviewFree } : {}),
        ...(reviewCarry ? { reviewCarry } : {}),
        ...carryOf(commit, number),
        ...closingOf(pull),
      });
    }
  }
  return result;
}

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
