// What the `merge-queue` setup step reads, read-only: the engine the project
// file names and whether its queue is on, frozen and empty; the last 14 days
// of landings and the CI minutes on their heads; whether GitHub's merge queue
// is available to the repository; the base's rules and the ruleset setup
// edits; the workflows whose checks a landing needs; Mergify's configuration
// and whether it has reported a check; and the step's own pull requests.
import { DEFAULT_GITHUB_QUEUE_PREFIX } from '../../project-defaults.ts';
import type { LandingQueue, ProjectFile } from '../../project-types.ts';
import type { Runner } from '../../runner.ts';
import { createGitHubEngine } from '../../merge-queue/github.ts';
import { QUEUED_LABEL } from '../../merge-queue/mergify.ts';
import {
  isSetupTestBranch,
  SETUP_TEST_BRANCH_PREFIX,
} from '../../merge-queue/setup-test.ts';
import { readVariable, type Variable } from '../../merge-queue/variables.ts';
import {
  checkProjectText,
  contentsPath,
  isPlainObject,
  PROJECT_FILE_PATH,
  readJson,
  readRepoFile,
  refPath,
} from '../github-read.ts';
import type { AnswerValue, SetupContext } from '../step.ts';
import {
  flattenPages,
  isDedicatedDefaultBranch,
  isRepoLevelRuleset,
  parseRuleset,
  rulesetBody,
  targetsDefaultBranch,
  type GitHubRuleset,
} from './github-settings.ts';
import {
  ACTIVITY_DAYS,
  addMergeGroupTrigger,
  checkTimeoutMinutes,
  FREEZE_VARIABLE,
  githubQueueAvailability,
  median,
  suggestEngine,
  TEST_MARKER_PATH,
  withLandingQueue,
  engineInUse,
  workflowEvents,
  type Activity,
  type EngineKind,
  type GitHubQueueAvailability,
  type Suggestion,
} from './merge-queue-edits.ts';
import { inspectRepository, type RepositoryFacts } from './project.ts';

export const GITHUB_ACTIONS_APP_ID = 15368;
export const SHA = /^[0-9a-f]{40}$/;
export const DAY_MS = 24 * 60 * 60_000;
/** Closed pull requests read for landings: pages of 100, newest update first. */
const LANDING_PAGES = 5;
/** Landings whose heads are read for their CI minutes. */
const CI_SAMPLES = 10;
/** Landings read to tell whether GitHub's queue landed them. */
const PROOF_SAMPLES = 3;

/** Branches the step opens its pull requests from, each named by the base's head. */
export const ENGINE_BRANCH_PREFIX = 'factory/merge-queue-';
export const TEST_BRANCH_PREFIX = SETUP_TEST_BRANCH_PREFIX;
export const ENGINE_PULL_TITLE = 'Set up the merge queue';
export const TEST_PULL_TITLE = "Test GitHub's merge queue";
/** Where Mergify reads its configuration, in its own order. */
export const MERGIFY_CONFIG_PATHS = [
  '.mergify.yml',
  '.mergify/config.yml',
  '.github/mergify.yml',
] as const;
export const MERGIFY_APP_URL =
  'https://github.com/apps/mergify/installations/new';

export const short = (sha: string) => sha.slice(0, 12);
export const engineBranch = (head: string) =>
  `${ENGINE_BRANCH_PREFIX}${short(head)}`;
export const testBranch = (head: string) =>
  `${TEST_BRANCH_PREFIX}${short(head)}`;
export const isEngineBranch = (ref: string) =>
  ref.startsWith(ENGINE_BRANCH_PREFIX) && !ref.startsWith(TEST_BRANCH_PREFIX);
export const isTestBranch = isSetupTestBranch;

export interface PullFacts {
  number: number;
  url: string;
  head: string;
  ref: string;
  createdAt: string | null;
}

export interface WorkflowFacts {
  path: string;
  /** Which required checks it reports, or `[]` when found by its `pull_request` trigger. */
  checks: string[];
  hasMergeGroup: boolean;
  /** The workflow on the base and with `merge_group` added, when it lacks one and can be edited. */
  edited: { sha: string; before: string; text: string } | null;
  error: string | null;
}

export interface QueueFacts {
  /** The engine the project file on the default branch names. */
  engine: LandingQueue;
  /** Whether the project file names it in `landing.queue`, not a deprecated block. */
  explicit: boolean;
  /** Whether that engine's queue lands pull requests now. */
  mode: 'on' | 'off' | 'unreadable';
  modeError: string | null;
  freeze: { variable: string; exists: boolean; on: boolean } | null;
  /** Pull requests in that engine's queue, when it is on; null: unreadable. */
  queued: number | null;
  queueError: string | null;
}

export interface MergeQueueFacts {
  repository: RepositoryFacts | null;
  /** Why the step cannot set anything up: printed, and the plan is empty. */
  error: string | null;
  project: {
    sha: string;
    text: string;
    queueChecks: string[];
    mergeMethod: 'squash' | 'merge' | 'rebase';
    holdLabel: string;
    /** The project file with `landing.queue` set for each engine, or why it cannot be. */
    edits: Record<EngineKind, { text: string } | { error: string }>;
  } | null;
  queue: QueueFacts | null;
  github: GitHubQueueAvailability;
  activity: Activity | null;
  activityError: string | null;
  suggestion: Suggestion;
  rules: {
    error: string | null;
    mergeQueue: { rulesetId: number } | null;
    mergeMethods: string[];
    requiredChecks: string[];
    /** The default branch ruleset setup edits, as a full PUT body. */
    primary: {
      id: number;
      name: string;
      body: Record<string, AnswerValue>;
    } | null;
    /** The ruleset with the merge queue rule, without it, when the repository owns it. */
    withoutQueue: {
      id: number;
      name: string;
      body: Record<string, AnswerValue>;
    } | null;
  };
  workflows: {
    list: WorkflowFacts[];
    source: string;
    external: string[];
    error: string | null;
  };
  mergify: {
    /** The configuration path on the default branch, or null. */
    config: string | null;
    variable: string;
    value: string;
    current: string | null;
    exists: boolean;
    /** A pull request or landing head where Mergify reported a check. */
    seen: string | null;
    error: string | null;
  };
  enginePull: PullFacts | null;
  engineBranchFiles: Record<
    string,
    { sha: string; content: string } | null
  > | null;
  testPull:
    | (PullFacts & { status: string; checks: 'passed' | 'pending' | string })
    | null;
  testBranchFile: { sha: string; content: string } | null | undefined;
  /** A landing GitHub's queue landed, as proof the queue works. */
  proof: { number: number; url: string } | null;
  proofError: string | null;
  checkTimeoutMinutes: number;
  pullsError: string | null;
}

export interface MergeQueueStepOptions {
  checkout?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Milliseconds between reads while apply waits on GitHub. */
  pollMs?: number;
}

export const isEngine = (value: unknown): value is EngineKind =>
  value === 'none' || value === 'github' || value === 'mergify';

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];

/** A GitHub time, or null. */
export const time = (value: unknown) => {
  const parsed = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

interface CheckRun {
  name: string;
  appId: number | null;
  appSlug: string | null;
  suite: number | null;
  started: number | null;
  completed: number | null;
  status: string;
  conclusion: string | null;
}

export function readCheckRuns(
  run: Runner,
  repo: string,
  sha: string,
): CheckRun[] | string {
  const read = readJson(run, [
    'api',
    `repos/${repo}/commits/${sha}/check-runs?per_page=100`,
  ]);
  if (
    !read.ok ||
    !isPlainObject(read.data) ||
    !Array.isArray(read.data.check_runs)
  )
    return `the checks of ${short(sha)} are unreadable (${read.ok ? 'unexpected response' : read.error})`;
  return read.data.check_runs.flatMap((row): CheckRun[] => {
    if (!isPlainObject(row) || typeof row.name !== 'string') return [];
    const app = isPlainObject(row.app) ? row.app : {};
    const suite = isPlainObject(row.check_suite) ? row.check_suite.id : null;
    return [
      {
        name: row.name,
        appId: typeof app.id === 'number' ? app.id : null,
        appSlug: typeof app.slug === 'string' ? app.slug : null,
        suite: typeof suite === 'number' ? suite : null,
        started: time(row.started_at),
        completed: time(row.completed_at),
        status: typeof row.status === 'string' ? row.status : '',
        conclusion: typeof row.conclusion === 'string' ? row.conclusion : null,
      },
    ];
  });
}

/** The newest run of each required check on a head. */
function requiredRuns(runs: readonly CheckRun[], checks: readonly string[]) {
  const latest = new Map<string, CheckRun>();
  for (const one of runs) {
    if (!checks.includes(one.name)) continue;
    const seen = latest.get(one.name);
    if (!seen || (one.started ?? 0) > (seen.started ?? 0))
      latest.set(one.name, one);
  }
  return latest;
}

/** Minutes from the first job of the required checks' suites to the last required check. */
function ciMinutes(runs: readonly CheckRun[], checks: readonly string[]) {
  const required = requiredRuns(runs, checks);
  if (required.size !== checks.length) return null;
  const done = [...required.values()];
  if (done.some((one) => one.completed === null)) return null;
  const suites = new Set(done.map((one) => one.suite));
  const end = Math.max(...done.map((one) => one.completed!));
  const starts = runs
    .filter(
      (one) =>
        suites.has(one.suite) && one.started !== null && one.started <= end,
    )
    .map((one) => one.started!);
  if (!starts.length) return null;
  const span = (end - Math.min(...starts)) / 60_000;
  return span > 0 ? span : null;
}

/** Whether the required checks passed, failed (naming which) or are still running on a head. */
export function checksOutcome(
  runs: readonly CheckRun[],
  checks: readonly string[],
): 'passed' | 'pending' | string {
  const required = requiredRuns(runs, checks);
  const failed = [...required.values()].filter(
    (one) =>
      one.status === 'completed' &&
      !['success', 'neutral', 'skipped'].includes(one.conclusion ?? ''),
  );
  if (failed.length)
    return `failed: ${failed.map((one) => `${one.name} (${one.conclusion ?? 'no conclusion'})`).join(', ')}`;
  if (
    required.size === checks.length &&
    [...required.values()].every((one) => one.status === 'completed')
  )
    return 'passed';
  return 'pending';
}

interface PullRow {
  number: number;
  head: string;
  ref: string;
  sameRepo: boolean;
  createdAt: string | null;
  mergedAt: number | null;
  updatedAt: number | null;
}

function pullRows(data: unknown, repo: string): PullRow[] {
  const rows = flattenPages(data) ?? [];
  return rows.flatMap((row): PullRow[] => {
    if (!isPlainObject(row) || !isPlainObject(row.head)) return [];
    const { sha, ref } = row.head;
    const from = isPlainObject(row.head.repo) ? row.head.repo.full_name : null;
    if (
      typeof row.number !== 'number' ||
      !Number.isSafeInteger(row.number) ||
      row.number < 1 ||
      typeof sha !== 'string' ||
      !SHA.test(sha) ||
      typeof ref !== 'string'
    )
      return [];
    return [
      {
        number: row.number,
        head: sha,
        ref,
        sameRepo:
          typeof from === 'string' && from.toLowerCase() === repo.toLowerCase(),
        createdAt: typeof row.created_at === 'string' ? row.created_at : null,
        mergedAt: time(row.merged_at),
        updatedAt: time(row.updated_at),
      },
    ];
  });
}

const pullFacts = (repo: string, row: PullRow): PullFacts => ({
  number: row.number,
  url: `https://github.com/${repo}/pull/${row.number}`,
  head: row.head,
  ref: row.ref,
  createdAt: row.createdAt,
});

/** Pull requests merged into the base, newest first, from the closed ones updated since `since`. */
export function readClosedPulls(
  run: Runner,
  repo: string,
  base: string,
  since: number,
): { rows: PullRow[]; error: string | null } {
  const rows: PullRow[] = [];
  for (let page = 1; page <= LANDING_PAGES; page++) {
    const read = readJson(run, [
      'api',
      `repos/${repo}/pulls?state=closed&base=${encodeURIComponent(base)}&sort=updated&direction=desc&per_page=100&page=${page}`,
    ]);
    if (!read.ok || !Array.isArray(read.data))
      return {
        rows,
        error: `closed pull requests are unreadable (${read.ok ? 'unexpected response' : read.error})`,
      };
    const pageRows = pullRows(read.data, repo);
    rows.push(...pageRows);
    const last = pageRows.at(-1);
    if (read.data.length < 100 || !last || (last.updatedAt ?? 0) < since) break;
  }
  return {
    rows: rows
      .filter((row) => row.mergedAt !== null)
      .sort((a, b) => b.mergedAt! - a.mergedAt!),
    error: null,
  };
}

export function readOpenPulls(
  run: Runner,
  repo: string,
  base: string,
): { rows: PullRow[]; error: string | null } {
  const read = readJson(run, [
    'api',
    '--paginate',
    '--slurp',
    `repos/${repo}/pulls?state=open&base=${encodeURIComponent(base)}&per_page=100`,
  ]);
  if (!read.ok || !Array.isArray(read.data))
    return {
      rows: [],
      error: `open pull requests are unreadable (${read.ok ? 'unexpected response' : read.error})`,
    };
  return { rows: pullRows(read.data, repo), error: null };
}

/** How many pull requests an engine's queue holds now, or why it cannot be read. */
export function readQueueSize(
  run: Runner,
  repo: string,
  base: string,
  queue: LandingQueue,
): number | string {
  if (queue.engine === 'none') return 0;
  if (queue.engine === 'github') {
    const read = createGitHubEngine({
      repo,
      base,
      config: queue,
      requiredChecks: [],
      run,
    }).readQueue!();
    return read.ok ? read.entries.size : read.error;
  }
  // Mergify labels a queued pull request and opens a draft per group it tests.
  const labelled = readJson(run, [
    'api',
    '--paginate',
    '--slurp',
    `repos/${repo}/issues?state=open&labels=${QUEUED_LABEL}&per_page=100`,
  ]);
  if (!labelled.ok || !Array.isArray(labelled.data))
    return `queued pull requests are unreadable (${labelled.ok ? 'unexpected response' : labelled.error})`;
  const queued = (flattenPages(labelled.data) ?? []).filter(
    (row) => isPlainObject(row) && isPlainObject(row.pull_request),
  ).length;
  const open = readOpenPulls(run, repo, base);
  if (open.error) return open.error;
  const drafts = open.rows.filter((row) =>
    row.ref.startsWith(queue.branchPrefix),
  ).length;
  return queued + drafts;
}

function variableFacts(run: Runner, repo: string, name: string) {
  const read: Variable | string = readVariable(run, repo, name);
  if (typeof read === 'string')
    return { exists: false, value: null, updated: null, error: read };
  return read.set
    ? {
        exists: true,
        value: read.value,
        updated: Number.isFinite(read.updated) ? read.updated : null,
        error: null,
      }
    : { exists: false, value: null, updated: null, error: null };
}

function readRules(
  run: Runner,
  repo: string,
  base: string,
): MergeQueueFacts['rules'] {
  const empty: MergeQueueFacts['rules'] = {
    error: null,
    mergeQueue: null,
    mergeMethods: [],
    requiredChecks: [],
    primary: null,
    withoutQueue: null,
  };
  const read = readJson(run, [
    'api',
    `repos/${repo}/rules/branches/${refPath(base)}?per_page=100`,
  ]);
  if (!read.ok || !Array.isArray(read.data))
    return {
      ...empty,
      error: `the rules of ${base} are unreadable (${read.ok ? 'unexpected response' : read.error})`,
    };
  const rules = read.data.filter(isPlainObject);
  const queueRule = rules.find((rule) => rule.type === 'merge_queue');
  const mergeMethods = new Set<string>();
  const requiredChecks = new Set<string>();
  for (const rule of rules) {
    const parameters = isPlainObject(rule.parameters) ? rule.parameters : {};
    if (rule.type === 'pull_request')
      for (const method of strings(parameters.allowed_merge_methods))
        mergeMethods.add(method);
    if (
      rule.type === 'required_status_checks' &&
      Array.isArray(parameters.required_status_checks)
    )
      for (const check of parameters.required_status_checks)
        if (isPlainObject(check) && typeof check.context === 'string')
          requiredChecks.add(check.context);
  }
  const facts: MergeQueueFacts['rules'] = {
    ...empty,
    mergeQueue:
      queueRule && Number.isSafeInteger(queueRule.ruleset_id)
        ? { rulesetId: queueRule.ruleset_id as number }
        : null,
    mergeMethods: [...mergeMethods].sort(),
    requiredChecks: [...requiredChecks].sort(),
  };
  if (queueRule && !facts.mergeQueue)
    return { ...facts, error: 'the merge queue rule names no ruleset' };

  const listed = readJson(run, [
    'api',
    '--paginate',
    '--slurp',
    `repos/${repo}/rulesets?per_page=100`,
  ]);
  const summaries = listed.ok ? flattenPages(listed.data) : null;
  if (!summaries)
    return {
      ...facts,
      error: `the rulesets are unreadable (${listed.ok ? 'unexpected response' : listed.error})`,
    };
  const rulesets: GitHubRuleset[] = [];
  for (const summary of summaries) {
    if (
      !isPlainObject(summary) ||
      summary.target !== 'branch' ||
      !Number.isSafeInteger(summary.id) ||
      (summary.source_type !== undefined &&
        summary.source_type !== 'Repository')
    )
      continue;
    const detail = readJson(run, [
      'api',
      `repos/${repo}/rulesets/${String(summary.id)}`,
    ]);
    const parsed = detail.ok ? parseRuleset(detail.data) : null;
    if (!parsed)
      return {
        ...facts,
        error: `ruleset ${String(summary.id)} is unreadable (${detail.ok ? 'unexpected response' : detail.error})`,
      };
    rulesets.push(parsed);
  }
  const body = (ruleset: GitHubRuleset, rules: GitHubRuleset['rules']) =>
    rulesetBody(
      ruleset.name,
      ruleset.conditions,
      rules,
      ruleset.bypass_actors ?? [],
    );
  // The ruleset the GitHub settings step writes or merged into.
  const editable = rulesets
    .filter(
      (ruleset) =>
        isRepoLevelRuleset(ruleset) &&
        ruleset.enforcement === 'active' &&
        targetsDefaultBranch(ruleset, base) &&
        (ruleset.name === `protect-${base}` ||
          isDedicatedDefaultBranch(ruleset, base)),
    )
    .sort((a, b) => a.id - b.id);
  const primary =
    editable.find((ruleset) => ruleset.name === `protect-${base}`) ??
    editable[0];
  if (primary)
    facts.primary = {
      id: primary.id,
      name: primary.name,
      body: body(primary, primary.rules),
    };
  const holder = facts.mergeQueue
    ? rulesets.find((ruleset) => ruleset.id === facts.mergeQueue!.rulesetId)
    : undefined;
  if (holder)
    facts.withoutQueue = {
      id: holder.id,
      name: holder.name,
      body: body(
        holder,
        holder.rules.filter((rule) => rule.type !== 'merge_queue'),
      ),
    };
  return facts;
}

/** The workflow files that report the required checks, read from one landing's head. */
function workflowPaths(
  run: Runner,
  repo: string,
  sha: string,
  runs: readonly CheckRun[],
  checks: readonly string[],
): { paths: Map<string, string[]>; external: string[] } | string {
  const required = requiredRuns(runs, checks);
  const external = [...required.values()]
    .filter((one) => one.appId !== GITHUB_ACTIONS_APP_ID)
    .map((one) => one.name);
  const read = readJson(run, [
    'api',
    `repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`,
  ]);
  if (
    !read.ok ||
    !isPlainObject(read.data) ||
    !Array.isArray(read.data.workflow_runs)
  )
    return `the workflow runs of ${short(sha)} are unreadable (${read.ok ? 'unexpected response' : read.error})`;
  const bySuite = new Map<number, string>();
  for (const row of read.data.workflow_runs)
    if (
      isPlainObject(row) &&
      typeof row.check_suite_id === 'number' &&
      typeof row.path === 'string'
    ) {
      const path = row.path.replace(/@.*$/, '');
      if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(path))
        bySuite.set(row.check_suite_id, path);
    }
  const paths = new Map<string, string[]>();
  for (const one of required.values()) {
    if (one.appId !== GITHUB_ACTIONS_APP_ID) continue;
    const path = one.suite === null ? undefined : bySuite.get(one.suite);
    if (!path) return `the workflow of check ${one.name} could not be found`;
    paths.set(path, [...(paths.get(path) ?? []), one.name]);
  }
  return { paths, external };
}

/** Workflows with a `pull_request` trigger, when no landing shows which ones report the checks. */
function pullRequestWorkflows(
  run: Runner,
  repo: string,
  head: string,
): string[] | string {
  const read = readJson(run, [
    'api',
    `${contentsPath(repo, '.github/workflows')}?ref=${head}`,
  ]);
  if (!read.ok)
    return read.status === 404
      ? []
      : `.github/workflows is unreadable (${read.error})`;
  if (!Array.isArray(read.data)) return '.github/workflows is not a folder';
  const names = read.data.flatMap((entry) =>
    isPlainObject(entry) &&
    entry.type === 'file' &&
    typeof entry.name === 'string' &&
    /^[^/]+\.ya?ml$/.test(entry.name)
      ? [`.github/workflows/${entry.name}`]
      : [],
  );
  const paths: string[] = [];
  for (const path of names.sort()) {
    const file = readRepoFile(run, repo, head, path);
    if (file.state !== 'file') continue;
    const events = workflowEvents(file.text);
    if ('events' in events && events.events.includes('pull_request'))
      paths.push(path);
  }
  return paths;
}

function emptyFacts(
  repository: RepositoryFacts | null,
  error: string,
): MergeQueueFacts {
  return {
    repository,
    error,
    project: null,
    queue: null,
    github: { state: 'no', reason: error },
    activity: null,
    activityError: null,
    suggestion: suggestEngine(null, { state: 'no', reason: error }),
    rules: {
      error: null,
      mergeQueue: null,
      mergeMethods: [],
      requiredChecks: [],
      primary: null,
      withoutQueue: null,
    },
    workflows: { list: [], source: '', external: [], error: null },
    mergify: {
      config: null,
      variable: 'MERGE_QUEUE',
      value: 'mergify',
      current: null,
      exists: false,
      seen: null,
      error: null,
    },
    enginePull: null,
    engineBranchFiles: null,
    testPull: null,
    testBranchFile: undefined,
    proof: null,
    proofError: null,
    checkTimeoutMinutes: 60,
    pullsError: null,
  };
}

/** The settings each engine runs with: the project file's, else the ones the step writes. */
export function queueSettings(
  facts: MergeQueueFacts,
  engine: EngineKind,
): LandingQueue {
  if (facts.queue?.engine.engine === engine) return facts.queue.engine;
  if (engine === 'none') return { engine: 'none' };
  if (engine === 'github')
    return {
      engine: 'github',
      branchPrefix: DEFAULT_GITHUB_QUEUE_PREFIX,
      freezeVariable: FREEZE_VARIABLE,
    };
  return {
    engine: 'mergify',
    bot: 'mergify[bot]',
    branchPrefix: 'mergify/merge-queue/',
    variable: facts.mergify.variable,
    value: facts.mergify.value,
    freezeVariable: FREEZE_VARIABLE,
  };
}

/** Everything the step reads; read-only. */
export function inspectMergeQueue(
  context: SetupContext,
  options: MergeQueueStepOptions = {},
): MergeQueueFacts {
  const run = context.run;
  const project = inspectRepository(context, options.checkout);
  const repository = project.repository;
  if (!repository) return emptyFacts(null, project.error);
  const { repo, defaultBranch: base, head } = repository;
  if (!head) return emptyFacts(repository, `${base} has no commits`);
  if (!repository.admin)
    return emptyFacts(
      repository,
      `admin permission on ${repo} is needed to set up its merge queue (its rulesets and variables)`,
    );
  const file = readRepoFile(run, repo, head, PROJECT_FILE_PATH, {
    regular: true,
  });
  if (file.state !== 'file')
    return emptyFacts(
      repository,
      file.state === 'missing'
        ? `${PROJECT_FILE_PATH} is missing on ${base}: merge the onboarding pull request first`
        : `${PROJECT_FILE_PATH} on ${base} is unreadable (${file.error})`,
    );
  const checked = checkProjectText(file.text, repo, base, 'ignore');
  if (checked.error !== null)
    return emptyFacts(
      repository,
      `${PROJECT_FILE_PATH} on ${base} does not load: ${checked.error}`,
    );
  const config: ProjectFile = checked.config;
  const facts = emptyFacts(repository, '');
  facts.error = null;
  const checks = [...new Set(config.product.queueChecks)];
  facts.project = {
    sha: file.sha,
    text: file.text,
    queueChecks: checks,
    mergeMethod: config.factory.mergeMethod,
    holdLabel: config.factory.holdLabel,
    edits: {
      none: withLandingQueue(file.text, 'none', config),
      github: withLandingQueue(file.text, 'github', config),
      mergify: withLandingQueue(file.text, 'mergify', config),
    },
  };
  const engine = engineInUse(config);
  if (engine.engine === 'mergify') {
    facts.mergify.variable = engine.variable;
    facts.mergify.value = engine.value;
  }

  // GitHub's merge queue: an organization's public repository, or a private one on Enterprise Cloud.
  let plan: string | null = null;
  const [owner] = repo.split('/');
  if (
    repository.ownerType === 'Organization' &&
    repository.visibility !== 'public' &&
    repository.visibility !== 'internal'
  ) {
    const org = readJson(run, ['api', `orgs/${owner}`]);
    if (
      org.ok &&
      isPlainObject(org.data) &&
      isPlainObject(org.data.plan) &&
      typeof org.data.plan.name === 'string'
    )
      plan = org.data.plan.name;
  }
  facts.github = githubQueueAvailability({
    ownerType: repository.ownerType,
    visibility: repository.visibility,
    plan,
  });

  // The last 14 days: landings and the CI minutes on their heads.
  const now = (options.now ?? Date.now)();
  const since = now - ACTIVITY_DAYS * DAY_MS;
  const closed = readClosedPulls(run, repo, base, since);
  const landings = closed.rows.filter((row) => row.mergedAt! >= since);
  const samples: number[] = [];
  let mapped: { paths: Map<string, string[]>; external: string[] } | null =
    null;
  let mappingError: string | null = null;
  let sampleError: string | null = null;
  for (const landing of landings
    .filter((row) => row.sameRepo)
    .slice(0, CI_SAMPLES)) {
    const runs = readCheckRuns(run, repo, landing.head);
    if (typeof runs === 'string') {
      sampleError = runs;
      continue;
    }
    if (!facts.mergify.seen && runs.some((one) => one.appSlug === 'mergify'))
      facts.mergify.seen = `#${landing.number}`;
    const minutes = ciMinutes(runs, checks);
    if (minutes !== null) samples.push(minutes);
    if (
      !mapped &&
      !mappingError &&
      requiredRuns(runs, checks).size === checks.length
    ) {
      const found = workflowPaths(run, repo, landing.head, runs, checks);
      if (typeof found === 'string') mappingError = found;
      else mapped = found;
    }
  }
  if (closed.error) facts.activityError = closed.error;
  else {
    facts.activity = {
      landings: landings.length,
      medianMinutes: median(samples),
      maxMinutes: samples.length ? Math.max(...samples) : null,
      sampled: samples.length,
    };
    if (!samples.length && sampleError) facts.activityError = sampleError;
  }
  facts.checkTimeoutMinutes = checkTimeoutMinutes(facts.activity);

  // The rules on the base, and the rulesets setup edits.
  facts.rules = readRules(run, repo, base);

  // The engine in use, and whether its queue is on, frozen and empty.
  const queue: QueueFacts = {
    engine,
    explicit: config.landing !== undefined,
    mode: 'off',
    modeError: null,
    freeze: null,
    queued: 0,
    queueError: null,
  };
  if (engine.engine === 'github') {
    if (facts.rules.error) {
      queue.mode = 'unreadable';
      queue.modeError = facts.rules.error;
    } else queue.mode = facts.rules.mergeQueue ? 'on' : 'off';
  } else if (engine.engine === 'mergify') {
    const mode = variableFacts(run, repo, engine.variable);
    facts.mergify.current = mode.value;
    facts.mergify.exists = mode.exists;
    if (mode.error) {
      queue.mode = 'unreadable';
      queue.modeError = mode.error;
      facts.mergify.error = mode.error;
    } else queue.mode = mode.value === engine.value ? 'on' : 'off';
  }
  if (engine.engine === 'none' || engine.engine === 'github') {
    const mode = variableFacts(run, repo, facts.mergify.variable);
    facts.mergify.current = mode.value;
    facts.mergify.exists = mode.exists;
    facts.mergify.error = mode.error;
  }
  if (engine.engine !== 'none' && engine.freezeVariable) {
    const freeze = variableFacts(run, repo, engine.freezeVariable);
    queue.freeze = {
      variable: engine.freezeVariable,
      exists: freeze.exists,
      on: freeze.value !== null && freeze.value !== '',
    };
    if (freeze.error) {
      queue.mode = 'unreadable';
      queue.modeError = freeze.error;
    }
  }
  if (queue.mode === 'on') {
    const size = readQueueSize(run, repo, base, engine);
    if (typeof size === 'string') {
      queue.queued = null;
      queue.queueError = size;
    } else queue.queued = size;
  }
  facts.queue = queue;

  // The workflows whose checks a landing needs, for GitHub's queue.
  if (mapped) {
    facts.workflows.source = 'the checks of a recent landing';
    facts.workflows.external = mapped.external;
  } else {
    const fallback = pullRequestWorkflows(run, repo, head);
    if (typeof fallback === 'string') facts.workflows.error = fallback;
    else {
      mapped = {
        paths: new Map(fallback.map((path) => [path, []])),
        external: [],
      };
      facts.workflows.source = mappingError
        ? `the workflows with a pull_request trigger (${mappingError})`
        : 'the workflows with a pull_request trigger (no recent landing shows which report the checks)';
    }
  }
  for (const [path, names] of mapped?.paths ?? []) {
    const read = readRepoFile(run, repo, head, path);
    if (read.state !== 'file') {
      facts.workflows.list.push({
        path,
        checks: names,
        hasMergeGroup: false,
        edited: null,
        error: read.state === 'missing' ? `missing on ${base}` : read.error,
      });
      continue;
    }
    const events = workflowEvents(read.text);
    const has = 'events' in events && events.events.includes('merge_group');
    const edit = has ? null : addMergeGroupTrigger(read.text);
    facts.workflows.list.push({
      path,
      checks: names,
      hasMergeGroup: has,
      edited:
        edit && 'text' in edit
          ? { sha: read.sha, before: read.text, text: edit.text }
          : null,
      error: edit && 'error' in edit ? edit.error : null,
    });
  }

  // Mergify's configuration on the base.
  for (const path of MERGIFY_CONFIG_PATHS) {
    const read = readRepoFile(run, repo, head, path);
    if (read.state === 'file') {
      facts.mergify.config = path;
      break;
    }
    if (read.state === 'unreadable') {
      facts.mergify.error = `${path} is unreadable (${read.error})`;
      break;
    }
  }

  // The step's own pull requests and branches.
  const open = readOpenPulls(run, repo, base);
  facts.pullsError = open.error ?? closed.error;
  const ours = open.rows.filter((row) => row.sameRepo);
  const enginePull = ours.find((row) => isEngineBranch(row.ref));
  if (enginePull) facts.enginePull = pullFacts(repo, enginePull);
  else {
    const branch = engineBranch(head);
    const ref = readJson(run, [
      'api',
      `repos/${repo}/git/ref/heads/${refPath(branch)}`,
    ]);
    if (
      ref.ok &&
      isPlainObject(ref.data) &&
      ref.data.ref === `refs/heads/${branch}`
    ) {
      const object = isPlainObject(ref.data.object) ? ref.data.object : {};
      const branchHead = typeof object.sha === 'string' ? object.sha : null;
      facts.engineBranchFiles = {};
      if (branchHead)
        for (const path of [
          PROJECT_FILE_PATH,
          MERGIFY_CONFIG_PATHS[0],
          ...facts.workflows.list.map((one) => one.path),
        ]) {
          const read = readRepoFile(run, repo, branchHead, path);
          facts.engineBranchFiles[path] =
            read.state === 'file'
              ? { sha: read.sha, content: read.text }
              : null;
        }
    }
  }
  // Mergify answers on the step's own pull request first.
  if (!facts.mergify.seen) {
    const engineHeads = [
      ...(enginePull ? [enginePull] : []),
      ...closed.rows.filter((row) => row.sameRepo && isEngineBranch(row.ref)),
    ].slice(0, 2);
    for (const row of engineHeads) {
      const runs = readCheckRuns(run, repo, row.head);
      if (
        typeof runs !== 'string' &&
        runs.some((one) => one.appSlug === 'mergify')
      ) {
        facts.mergify.seen = `#${row.number}`;
        break;
      }
    }
  }

  // GitHub's queue: has it landed anything, and the test pull request's state.
  if (facts.rules.mergeQueue || engine.engine === 'github') {
    const github = createGitHubEngine({
      repo,
      base,
      config: queueSettings(facts, 'github') as Extract<
        LandingQueue,
        { engine: 'github' }
      >,
      requiredChecks: checks,
      run,
    });
    for (const row of closed.rows
      .filter((one) => one.sameRepo)
      .slice(0, PROOF_SAMPLES)) {
      const status = github.status(
        { repo, number: row.number, merged: true },
        { inspect: true, since: 0 },
      );
      if (status.kind === 'unreadable') {
        facts.proofError = status.error;
        break;
      }
      if (status.kind === 'landed' && status.byEngine) {
        facts.proof = {
          number: row.number,
          url: `https://github.com/${repo}/pull/${row.number}`,
        };
        break;
      }
    }
    const testPull = ours.find((row) => isTestBranch(row.ref));
    if (testPull) {
      const status = github.status(
        { repo, number: testPull.number },
        { inspect: true, since: time(testPull.createdAt) ?? 0 },
      );
      const runs = readCheckRuns(run, repo, testPull.head);
      facts.testPull = {
        ...pullFacts(repo, testPull),
        status:
          status.kind === 'unreadable'
            ? `unreadable (${status.error})`
            : status.kind === 'left'
              ? `left the queue (${status.reason ?? 'no reason given'})`
              : status.kind,
        checks:
          typeof runs === 'string' ? 'pending' : checksOutcome(runs, checks),
      };
    } else {
      const branch = testBranch(head);
      const ref = readJson(run, [
        'api',
        `repos/${repo}/git/ref/heads/${refPath(branch)}`,
      ]);
      if (
        ref.ok &&
        isPlainObject(ref.data) &&
        ref.data.ref === `refs/heads/${branch}`
      ) {
        const object = isPlainObject(ref.data.object) ? ref.data.object : {};
        const read =
          typeof object.sha === 'string'
            ? readRepoFile(run, repo, object.sha, TEST_MARKER_PATH)
            : null;
        facts.testBranchFile =
          read?.state === 'file' ? { sha: read.sha, content: read.text } : null;
      }
    }
  }

  // The question's suggestion: a queue already on stays, else the last 14 days say.
  facts.suggestion =
    queue.mode === 'on' && queue.engine.engine !== 'none'
      ? {
          engine: queue.engine.engine,
          reason: `${queue.engine.engine === 'github' ? "GitHub's merge queue" : 'Mergify'} already lands this repository's pull requests; switching freezes and drains its queue first`,
        }
      : suggestEngine(facts.activity, facts.github);
  return facts;
}
