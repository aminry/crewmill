// The `github-settings` setup step (docs/plans/easy-setup-and-runtimes.md,
// "The steps", Step A5): creates the project file's GitHub labels, updates the
// repository's merge method settings, writes or merges the default branch
// ruleset (required checks, squash only, no direct push, no force push, no
// deletion) and sets the repository variables.
//
// Existing labels, rules and variables are preserved and never removed; a
// ruleset conflict stops the step naming the exact rule to resolve. Lack of
// repository admin permission stops before any write, and a write-time 401/403
// (for example, a fine-grained token missing administration scope) stops with
// an admin-permission diagnostic.
import { ownProjectRevision } from '../../project-bootstrap.ts';
import {
  factoryLandingQueue,
  GITHUB_ACTIONS_APP_ID,
  productLandingQueue,
} from '../../project-defaults.ts';
import { loadProjectFile } from '../../project-file.ts';
import type { Project, ProjectFile } from '../../project-types.ts';
import type { Runner } from '../../runner.ts';
import { FORK_APPROVAL } from '../../runner-exposure.ts';
import {
  checkProjectText,
  isPlainObject,
  isValidRepo,
  PROJECT_FILE_PATH,
  readJson,
  readRepoFile,
  validRepo,
} from '../github-read.ts';
import { resolveProductCheckout } from '../product-checkout.ts';
import {
  isAnswerValue,
  type Answers,
  type AnswerValue,
  type Change,
  type Check,
  type SetupContext,
  type SetupStep,
} from '../step.ts';

const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface DesiredLabel {
  name: string;
  color: string;
  description: string;
}

export interface DesiredCheck {
  context: string;
  integration_id: number;
}

export interface DesiredVariable {
  name: string;
  value: string;
}

export interface MergeMethodSettings {
  allow_squash_merge: boolean;
  allow_merge_commit: boolean;
  allow_rebase_merge: boolean;
}

export interface RulesetRule {
  type: string;
  parameters?: Record<string, AnswerValue>;
}

export interface GitHubRuleset {
  id: number;
  name: string;
  target: string;
  source_type?: string;
  enforcement: string;
  conditions: {
    ref_name?: {
      include?: string[];
      exclude?: string[];
    };
  };
  rules: RulesetRule[];
  bypass_actors?: AnswerValue[];
}

export interface RulesetConflict {
  ruleset: string;
  rule: string;
  reason: string;
  resolve: string;
}

export interface RulesetMergeResult {
  action: 'none' | 'create' | 'update' | 'conflict';
  existingId: number | null;
  existingName: string | null;
  mergedBody: Record<string, AnswerValue> | null;
  conflicts: RulesetConflict[];
  missingRules: string[];
}

export interface VariableSource {
  factoryMergeQueue: { variable: string; value: string } | null;
  productMergeQueue: { variable: string; value: string } | null;
  extra?: Record<string, string>;
}

export interface GithubSettingsFacts {
  repo: string | null;
  base: string | null;
  projectSource: 'injected' | 'checkout' | 'github' | null;
  projectError: string | null;
  repoError: string | null;
  admin: boolean | null;
  labels: {
    desired: DesiredLabel[];
    existing: string[];
    missing: DesiredLabel[];
    error: string | null;
  };
  mergeSettings: {
    mergeMethod: Project['mergeMethod'];
    desired: MergeMethodSettings;
    current: MergeMethodSettings | null;
    needsUpdate: boolean;
  };
  ruleset: {
    targetName: string;
    desiredChecks: DesiredCheck[];
    existingId: number | null;
    existingName: string | null;
    action: 'none' | 'create' | 'update' | 'conflict' | 'unreadable';
    mergedBody: Record<string, AnswerValue> | null;
    conflicts: RulesetConflict[];
    missingRules: string[];
    classicProtectionLocked: boolean;
    error: string | null;
  };
  variables: {
    source: VariableSource | null;
    desired: DesiredVariable[];
    existing: Record<string, string>;
    missing: DesiredVariable[];
    differing: DesiredVariable[];
    error: string | null;
  };
  /**
   * The approval GitHub asks for before it runs a fork's pull request
   * workflows. A public repository needs it for every outside contributor, as
   * the `state` step's runner exposure check requires (runner-exposure.ts).
   */
  forkApproval: {
    /** Whether the repository is public; null when unknown. */
    public: boolean | null;
    current: string | null;
    needsUpdate: boolean;
    error: string | null;
  };
}

export interface GithubSettingsStepOptions {
  /** Overrides the checkout used to read `.factory/project.yml`. */
  checkout?: string;
  /** Directly injects a validated project file (for tests). */
  projectFile?: ProjectFile;
  /** Additional repository variables to ensure alongside project-derived ones. */
  variables?: Readonly<Record<string, string>>;
}

/** Flatten either a single JSON array or a `--paginate --slurp` array of pages. */
export function flattenPages(data: unknown): unknown[] | null {
  if (!Array.isArray(data)) return null;
  if (data.length === 0) return [];
  if (data.every((item) => Array.isArray(item))) return data.flat();
  return data;
}

/** Extract all `{ name, value }` variables from a single page or slurped pages. */
function extractVariables(data: unknown): Record<string, string> | null {
  const pages = Array.isArray(data) ? data : [data];
  const result: Record<string, string> = {};
  for (const page of pages) {
    if (!isPlainObject(page) || !Array.isArray(page.variables)) return null;
    for (const entry of page.variables) {
      if (
        isPlainObject(entry) &&
        typeof entry.name === 'string' &&
        VAR_NAME.test(entry.name) &&
        typeof entry.value === 'string'
      )
        result[entry.name] = entry.value;
    }
  }
  return result;
}

/** Label definitions derived from a validated project file, deduplicated case-insensitively. */
export function desiredLabels(config: ProjectFile): DesiredLabel[] {
  const labels = config.product.labels;
  const entries: DesiredLabel[] = [];
  const seen = new Set<string>();
  const add = (
    name: string | undefined,
    color: string,
    description: string,
  ) => {
    if (!name) return;
    const key = name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({ name, color, description });
  };

  add(labels.task, '1D76DB', 'Work item tracked as a task');
  add(labels.epicType, '5319E7', 'Grouping issue for an epic');
  for (const name of labels.deferred)
    add(name, 'CFD3D7', 'Deferred work item not ready for dispatch');
  add(
    labels.blocked,
    'F9D0C4',
    'Work item blocked on a decision or dependency',
  );
  add(labels.trainPriority, 'FEF2C0', 'Priority pull request or task');
  add(
    labels.queuePriority,
    'FBCA04',
    'Priority pull request for the merge queue',
  );
  add(
    labels.releaseCritical,
    'B60205',
    'Release-critical issue or pull request',
  );
  add(labels.flaky, '006B75', 'Flaky test or check');
  add(labels.bug, 'D73A4A', 'Defect report');
  add(labels.ready, '0E8A16', 'Pull request ready for landing');
  add(labels.noTask, 'EDEDED', 'Pull request with no linked task issue');
  add(labels.needsG6, 'D93F0B', 'Pull request requiring G6 security review');

  add(config.review.g6Approval, '0E8A16', 'Approved by G6 security review');
  add(
    config.factory.holdLabel,
    '0E8A16',
    'Keep this pull request out of automatic landing',
  );

  for (const seat of config.builderSeats)
    add(
      `${labels.role}${seat.label}`,
      'BFDADC',
      `Work assigned to the ${seat.label} builder role`,
    );

  for (const wave of [
    ...(config.task.waveOrder ?? []),
    ...(config.task.startWaves ?? []),
  ])
    add(`${labels.wave}${wave}`, 'BFD4F2', `Work in the ${wave} wave`);

  for (const capability of config.task.capabilities ?? [])
    add(capability.label, 'FBCA04', `Requires capability: ${capability.name}`);

  if (config.checks?.request?.kind === 'label' && config.checks.request.label)
    add(
      config.checks.request.label,
      '1D76DB',
      'Request heavy pre-review checks on the current head',
    );

  if (config.mainHealth) {
    add('main-red', 'B60205', 'Main branch is red');
    for (const standing of config.mainHealth.standingLabels ?? [])
      add(standing, 'B60205', 'Standing main-branch health issue');
  }

  return entries;
}

/** Merge method settings matching the project's single allowed merge method. */
export function desiredMergeSettings(
  mergeMethod: Project['mergeMethod'],
): MergeMethodSettings {
  return {
    allow_squash_merge: mergeMethod === 'squash',
    allow_merge_commit: mergeMethod === 'merge',
    allow_rebase_merge: mergeMethod === 'rebase',
  };
}

/** Required checks for the project repository's default branch ruleset. */
export function desiredRequiredChecks(config: ProjectFile): DesiredCheck[] {
  const sameRepo =
    config.factory.repo.toLowerCase() === config.product.repo.toLowerCase();
  const appByName = new Map<string, number>();
  if (sameRepo) {
    for (const check of config.factory.requiredChecks)
      appByName.set(check.name, check.app.id);
  }
  const seen = new Set<string>();
  const checks: DesiredCheck[] = [];
  for (const name of config.product.queueChecks) {
    if (seen.has(name)) continue;
    seen.add(name);
    checks.push({
      context: name,
      integration_id: appByName.get(name) ?? GITHUB_ACTIONS_APP_ID,
    });
  }
  return checks;
}

function variableSourceFor(
  config: ProjectFile,
  extra?: Readonly<Record<string, string>>,
): VariableSource {
  const sameRepo =
    config.factory.repo.toLowerCase() === config.product.repo.toLowerCase();
  const factoryQueue = factoryLandingQueue(config);
  const productQueue = productLandingQueue(config);
  return {
    factoryMergeQueue:
      sameRepo && factoryQueue.engine === 'mergify'
        ? {
            variable: factoryQueue.variable,
            value: factoryQueue.value,
          }
        : null,
    productMergeQueue:
      productQueue.engine === 'mergify'
        ? {
            variable: productQueue.variable,
            value: productQueue.value,
          }
        : null,
    ...(extra ? { extra: { ...extra } } : {}),
  };
}

/** Compute desired repository variables from project settings, answers and options. */
export function resolveDesiredVariables(
  source: VariableSource,
  answers?: Answers,
): { desired: DesiredVariable[]; error: string | null } {
  const byUpper = new Map<string, DesiredVariable>();
  const put = (name: string, value: string): string | null => {
    if (!VAR_NAME.test(name))
      return `repository variable name "${name.slice(0, 40)}" is not valid`;
    byUpper.set(name.toUpperCase(), { name, value });
    return null;
  };

  const mergeQueueAnswer =
    typeof answers?.mergeQueue === 'string' ? answers.mergeQueue : undefined;
  if (source.factoryMergeQueue) {
    const err = put(
      source.factoryMergeQueue.variable,
      source.factoryMergeQueue.value,
    );
    if (err) return { desired: [], error: err };
  } else if (mergeQueueAnswer === 'mergify' && source.productMergeQueue) {
    const err = put(
      source.productMergeQueue.variable,
      source.productMergeQueue.value,
    );
    if (err) return { desired: [], error: err };
  }

  for (const [name, value] of Object.entries(source.extra ?? {})) {
    const err = put(name, value);
    if (err) return { desired: [], error: err };
  }

  if (answers && Object.hasOwn(answers, 'variables')) {
    const raw = answers.variables;
    if (!isPlainObject(raw))
      return {
        desired: [],
        error:
          'answers.variables must be a mapping of variable names to strings',
      };
    for (const [name, value] of Object.entries(raw)) {
      if (typeof value !== 'string')
        return {
          desired: [],
          error: `answers.variables.${name.slice(0, 40)} must be a string`,
        };
      const err = put(name, value);
      if (err) return { desired: [], error: err };
    }
  }

  return { desired: [...byUpper.values()], error: null };
}

/** Convenience wrapper computing desired repository variables directly from a ProjectFile. */
export function desiredVariables(
  config: ProjectFile,
  answers?: Answers,
  extra?: Readonly<Record<string, string>>,
): DesiredVariable[] {
  const { desired, error } = resolveDesiredVariables(
    variableSourceFor(config, extra),
    answers,
  );
  if (error) throw new Error(error);
  return desired;
}

function diffVariables(
  desired: readonly DesiredVariable[],
  existing: Readonly<Record<string, string>>,
): { missing: DesiredVariable[]; differing: DesiredVariable[] } {
  const existingByUpper = new Map<string, { name: string; value: string }>();
  for (const [name, value] of Object.entries(existing))
    existingByUpper.set(name.toUpperCase(), { name, value });
  const missing: DesiredVariable[] = [];
  const differing: DesiredVariable[] = [];
  for (const item of desired) {
    const current = existingByUpper.get(item.name.toUpperCase());
    if (!current) missing.push(item);
    else if (current.value !== item.value)
      differing.push({ name: current.name, value: item.value });
  }
  return { missing, differing };
}

// Iterative (O(n*m), ReDoS-free) fnmatch matcher for GitHub ref_name patterns,
// following Ruby `File.fnmatch` with `FNM_PATHNAME` semantics:
// - `*`, `?`, `[...]` and `**` (when not followed by `/`) do not match `/`.
// - `**/` at the start or after `/` matches zero or more path segments (`seg/`).
// - `~DEFAULT_BRANCH` matches `refs/heads/<defaultBranch>`, and `~ALL` matches any ref.
export function matchesRefPattern(
  pattern: string,
  ref: string,
  defaultBranch: string,
): boolean {
  if (pattern === '~DEFAULT_BRANCH')
    return ref === `refs/heads/${defaultBranch}`;
  if (pattern === '~ALL') return true;

  type Token =
    | { kind: 'globstarDir' }
    | { kind: 'star' }
    | { kind: 'any' }
    | { kind: 'char'; value: string }
    | {
        kind: 'class';
        negated: boolean;
        chars: Set<string>;
        ranges: [number, number][];
      };

  const tokens: Token[] = [];
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '*') {
      const atSegmentStart = i === 0 || pattern[i - 1] === '/';
      let end = i;
      while (pattern[end + 1] === '*') end++;
      const isDouble = end > i;
      if (isDouble && atSegmentStart && pattern[end + 1] === '/') {
        tokens.push({ kind: 'globstarDir' });
        i = end + 1;
      } else {
        tokens.push({ kind: 'star' });
        i = end;
      }
    } else if (ch === '?') {
      tokens.push({ kind: 'any' });
    } else if (ch === '\\' && i + 1 < pattern.length) {
      tokens.push({ kind: 'char', value: pattern[++i]! });
    } else if (ch === '[') {
      let j = i + 1;
      let negated = false;
      if (j < pattern.length && (pattern[j] === '!' || pattern[j] === '^')) {
        negated = true;
        j++;
      }
      const chars = new Set<string>();
      const ranges: [number, number][] = [];
      let closed = false;
      // A leading `]` inside `[...]` is treated as a literal member.
      if (j < pattern.length && pattern[j] === ']') {
        chars.add(']');
        j++;
      }
      while (j < pattern.length) {
        if (pattern[j] === ']') {
          closed = true;
          break;
        }
        const start = pattern[j]!;
        if (
          j + 2 < pattern.length &&
          pattern[j + 1] === '-' &&
          pattern[j + 2] !== ']'
        ) {
          const end = pattern[j + 2]!;
          const lo = Math.min(start.charCodeAt(0), end.charCodeAt(0));
          const hi = Math.max(start.charCodeAt(0), end.charCodeAt(0));
          ranges.push([lo, hi]);
          j += 3;
        } else {
          chars.add(start);
          j++;
        }
      }
      if (closed) {
        tokens.push({ kind: 'class', negated, chars, ranges });
        i = j;
      } else {
        tokens.push({ kind: 'char', value: '[' });
      }
    } else {
      tokens.push({ kind: 'char', value: ch });
    }
  }

  const m = tokens.length;
  const n = ref.length;
  let prev = new Uint8Array(n + 1);
  let curr = new Uint8Array(n + 1);
  prev[0] = 1;

  const charMatches = (token: Token, value: string): boolean => {
    if (token.kind === 'any') return value !== '/';
    if (token.kind === 'char') return token.value === value;
    if (token.kind === 'class') {
      if (value === '/') return false;
      const code = value.charCodeAt(0);
      const hit =
        token.chars.has(value) ||
        token.ranges.some(([lo, hi]) => code >= lo && code <= hi);
      return token.negated ? !hit : hit;
    }
    return false;
  };

  for (let i = 0; i < m; i++) {
    const token = tokens[i]!;
    curr.fill(0);
    if (token.kind === 'globstarDir') {
      let seen = false;
      for (let j = 0; j <= n; j++) {
        if (prev[j]) {
          seen = true;
          curr[j] = 1;
        }
        if (seen && j > 0 && ref[j - 1] === '/') {
          curr[j] = 1;
        }
      }
    } else if (token.kind === 'star') {
      let active = false;
      for (let j = 0; j <= n; j++) {
        if (j > 0 && ref[j - 1] === '/') active = false;
        if (prev[j]) active = true;
        if (active) curr[j] = 1;
      }
    } else {
      for (let j = 1; j <= n; j++) {
        if (prev[j - 1] && charMatches(token, ref[j - 1]!)) curr[j] = 1;
      }
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n] === 1;
}

export function targetsDefaultBranch(
  ruleset: GitHubRuleset,
  base: string,
): boolean {
  const include = ruleset.conditions?.ref_name?.include ?? [];
  const exclude = ruleset.conditions?.ref_name?.exclude ?? [];
  const fullRef = `refs/heads/${base}`;
  const included = include.some((pattern) =>
    matchesRefPattern(pattern, fullRef, base),
  );
  const excluded = exclude.some((pattern) =>
    matchesRefPattern(pattern, fullRef, base),
  );
  return included && !excluded;
}

export function isRepoLevelRuleset(ruleset: GitHubRuleset): boolean {
  return (
    ruleset.source_type === undefined || ruleset.source_type === 'Repository'
  );
}

export function isDedicatedDefaultBranch(
  ruleset: GitHubRuleset,
  base: string,
): boolean {
  const include = ruleset.conditions?.ref_name?.include ?? [];
  const exclude = ruleset.conditions?.ref_name?.exclude ?? [];
  const fullRef = `refs/heads/${base}`;
  return (
    include.length === 1 &&
    (include[0] === '~DEFAULT_BRANCH' || include[0] === fullRef) &&
    exclude.length === 0
  );
}

function parseAllowedMergeMethods(
  parameters: Record<string, AnswerValue> | undefined,
): string[] | undefined {
  if (!parameters || !Object.hasOwn(parameters, 'allowed_merge_methods'))
    return undefined;
  const raw = parameters.allowed_merge_methods;
  if (raw === null || raw === undefined) return undefined;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string');
}

function matchesOnlyMergeMethod(
  allowed: readonly string[] | undefined,
  mergeMethod: Project['mergeMethod'],
): boolean {
  return (
    allowed !== undefined && allowed.length === 1 && allowed[0] === mergeMethod
  );
}

function parseStatusChecks(
  parameters: Record<string, AnswerValue> | undefined,
): { context: string; integration_id?: number | null }[] {
  const raw = parameters?.required_status_checks;
  if (!Array.isArray(raw)) return [];
  const checks: { context: string; integration_id?: number | null }[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry) || typeof entry.context !== 'string') continue;
    const integrationId =
      typeof entry.integration_id === 'number'
        ? entry.integration_id
        : entry.integration_id === null
          ? null
          : undefined;
    checks.push({ context: entry.context, integration_id: integrationId });
  }
  return checks;
}

function defaultPullRequestRule(
  mergeMethod: Project['mergeMethod'],
): RulesetRule {
  return {
    type: 'pull_request',
    parameters: {
      required_approving_review_count: 0,
      dismiss_stale_reviews_on_push: false,
      require_code_owner_review: false,
      require_last_push_approval: false,
      required_review_thread_resolution: false,
      allowed_merge_methods: [mergeMethod],
    },
  };
}

function defaultStatusChecksRule(checks: readonly DesiredCheck[]): RulesetRule {
  return {
    type: 'required_status_checks',
    parameters: {
      strict_required_status_checks_policy: false,
      do_not_enforce_on_create: false,
      required_status_checks: checks.map((check) => ({
        context: check.context,
        integration_id: check.integration_id,
      })),
    },
  };
}

export function rulesetBody(
  name: string,
  conditions: GitHubRuleset['conditions'],
  rules: RulesetRule[],
  bypassActors: AnswerValue[],
): Record<string, AnswerValue> {
  return {
    name,
    target: 'branch',
    enforcement: 'active',
    conditions: conditions as unknown as AnswerValue,
    rules: rules as unknown as AnswerValue,
    bypass_actors: bypassActors,
  };
}

/**
 * Merge required default-branch rules into existing rulesets without removing
 * any existing rule. Any conflicting rule stops the step with the exact rule
 * and ruleset to resolve.
 */
export function planRulesetMerge(
  rulesets: readonly GitHubRuleset[],
  options: {
    base: string;
    mergeMethod: Project['mergeMethod'];
    desiredChecks: readonly DesiredCheck[];
    classicProtectionLocked?: boolean;
  },
): RulesetMergeResult {
  const { base, mergeMethod, desiredChecks } = options;
  const targetName = `protect-${base}`;
  const branchRulesets = rulesets.filter(
    (ruleset) => ruleset.target === 'branch',
  );
  const targeting = branchRulesets.filter((ruleset) =>
    targetsDefaultBranch(ruleset, base),
  );
  const activeTargeting = targeting.filter(
    (ruleset) => ruleset.enforcement === 'active',
  );
  const inactiveTargeting = targeting.filter(
    (ruleset) => ruleset.enforcement !== 'active',
  );

  const conflicts: RulesetConflict[] = [];

  if (options.classicProtectionLocked) {
    conflicts.push({
      ruleset: `branch protection (${base})`,
      rule: 'lock_branch',
      reason: `classic branch protection locks ${base} as read-only`,
      resolve: `disable lock_branch on branch protection for ${base}`,
    });
  }

  for (const ruleset of branchRulesets) {
    if (
      isRepoLevelRuleset(ruleset) &&
      ruleset.name === targetName &&
      !targetsDefaultBranch(ruleset, base)
    ) {
      conflicts.push({
        ruleset: ruleset.name,
        rule: 'conditions.ref_name',
        reason: `existing ruleset "${ruleset.name}" does not target ${base}`,
        resolve: `rename ruleset "${ruleset.name}" or include "~DEFAULT_BRANCH" in its ref_name conditions`,
      });
    }
  }

  for (const ruleset of inactiveTargeting) {
    if (!isRepoLevelRuleset(ruleset)) continue;
    const dedicated = isDedicatedDefaultBranch(ruleset, base);
    if (
      ruleset.name === targetName ||
      (activeTargeting.length === 0 && dedicated)
    ) {
      conflicts.push({
        ruleset: ruleset.name,
        rule: 'enforcement',
        reason: `ruleset "${ruleset.name}" has enforcement "${ruleset.enforcement}", expected "active"`,
        resolve: `set enforcement to "active" or remove ruleset "${ruleset.name}"`,
      });
    }
  }

  for (const ruleset of activeTargeting) {
    for (const rule of ruleset.rules) {
      if (rule.type === 'update') {
        conflicts.push({
          ruleset: ruleset.name,
          rule: 'update',
          reason: `rule "update" blocks all updates to ${base}`,
          resolve: `remove or narrow the "update" rule in ruleset "${ruleset.name}"`,
        });
      }
      if (rule.type === 'pull_request') {
        const allowed = parseAllowedMergeMethods(rule.parameters);
        if (
          allowed !== undefined &&
          !matchesOnlyMergeMethod(allowed, mergeMethod)
        ) {
          conflicts.push({
            ruleset: ruleset.name,
            rule: 'pull_request',
            reason: `rule "pull_request" sets allowed_merge_methods to ${JSON.stringify(allowed)} (expected ${JSON.stringify([mergeMethod])})`,
            resolve: `set allowed_merge_methods to ${JSON.stringify([mergeMethod])} in ruleset "${ruleset.name}"`,
          });
        }
      }
      if (rule.type === 'required_status_checks') {
        const existingChecks = parseStatusChecks(rule.parameters);
        for (const desired of desiredChecks) {
          const match = existingChecks.find(
            (entry) => entry.context === desired.context,
          );
          if (match && match.integration_id !== desired.integration_id) {
            conflicts.push({
              ruleset: ruleset.name,
              rule: 'required_status_checks',
              reason: `check "${desired.context}" is bound to integration_id ${String(match.integration_id ?? 'any')} (expected ${desired.integration_id})`,
              resolve: `bind check "${desired.context}" to integration_id ${desired.integration_id} in ruleset "${ruleset.name}"`,
            });
          }
        }
      }
    }
  }

  if (conflicts.length > 0) {
    return {
      action: 'conflict',
      existingId: null,
      existingName: null,
      mergedBody: null,
      conflicts,
      missingRules: [],
    };
  }

  const hasDeletion = activeTargeting.some((ruleset) =>
    ruleset.rules.some((rule) => rule.type === 'deletion'),
  );
  const hasNonFastForward = activeTargeting.some((ruleset) =>
    ruleset.rules.some((rule) => rule.type === 'non_fast_forward'),
  );
  const hasPullRequest = activeTargeting.some((ruleset) =>
    ruleset.rules.some(
      (rule) =>
        rule.type === 'pull_request' &&
        matchesOnlyMergeMethod(
          parseAllowedMergeMethods(rule.parameters),
          mergeMethod,
        ),
    ),
  );
  const satisfiedChecks = new Set<string>();
  for (const ruleset of activeTargeting) {
    for (const rule of ruleset.rules) {
      if (rule.type !== 'required_status_checks') continue;
      for (const entry of parseStatusChecks(rule.parameters)) {
        const desired = desiredChecks.find(
          (check) =>
            check.context === entry.context &&
            check.integration_id === entry.integration_id,
        );
        if (desired) satisfiedChecks.add(desired.context);
      }
    }
  }
  const missingChecks = desiredChecks.filter(
    (check) => !satisfiedChecks.has(check.context),
  );

  const missingRules: string[] = [];
  if (!hasDeletion) missingRules.push('deletion');
  if (!hasNonFastForward) missingRules.push('non_fast_forward');
  if (!hasPullRequest) missingRules.push(`pull_request (${mergeMethod} only)`);
  if (missingChecks.length > 0)
    missingRules.push(
      `required_status_checks (${missingChecks.map((check) => check.context).join(', ')})`,
    );

  const editable = activeTargeting
    .filter(
      (ruleset) =>
        isRepoLevelRuleset(ruleset) &&
        (isDedicatedDefaultBranch(ruleset, base) ||
          ruleset.name === targetName),
    )
    .sort((a, b) => a.id - b.id);
  const primary =
    editable.find((ruleset) => ruleset.name === targetName) ??
    editable.find((ruleset) =>
      ruleset.rules.some(
        (rule) =>
          rule.type === 'pull_request' ||
          rule.type === 'required_status_checks',
      ),
    ) ??
    editable[0];

  if (missingRules.length === 0) {
    return {
      action: 'none',
      existingId: primary?.id ?? null,
      existingName: primary?.name ?? null,
      mergedBody: null,
      conflicts: [],
      missingRules: [],
    };
  }

  if (!primary) {
    const nonBranchCollision = rulesets.find(
      (ruleset) =>
        isRepoLevelRuleset(ruleset) &&
        ruleset.target !== 'branch' &&
        ruleset.name === targetName,
    );
    if (nonBranchCollision) {
      return {
        action: 'conflict',
        existingId: null,
        existingName: null,
        mergedBody: null,
        conflicts: [
          {
            ruleset: nonBranchCollision.name,
            rule: 'target',
            reason: `existing ${nonBranchCollision.target} ruleset "${nonBranchCollision.name}" already uses the name "${targetName}"`,
            resolve: `rename ${nonBranchCollision.target} ruleset "${nonBranchCollision.name}" so "${targetName}" can be created for ${base}`,
          },
        ],
        missingRules: [],
      };
    }
    const newRules: RulesetRule[] = [
      { type: 'deletion' },
      { type: 'non_fast_forward' },
      ...(desiredChecks.length > 0
        ? [defaultStatusChecksRule(desiredChecks)]
        : []),
      defaultPullRequestRule(mergeMethod),
    ];
    return {
      action: 'create',
      existingId: null,
      existingName: null,
      mergedBody: rulesetBody(
        targetName,
        { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
        newRules,
        [],
      ),
      conflicts: [],
      missingRules,
    };
  }

  // Merge into the existing dedicated default-branch ruleset, preserving every
  // existing rule, status check, parameter and bypass actor.
  const mergedRules: RulesetRule[] = structuredClone(primary.rules);
  if (!hasDeletion && !mergedRules.some((rule) => rule.type === 'deletion'))
    mergedRules.push({ type: 'deletion' });
  if (
    !hasNonFastForward &&
    !mergedRules.some((rule) => rule.type === 'non_fast_forward')
  )
    mergedRules.push({ type: 'non_fast_forward' });

  if (missingChecks.length > 0) {
    const existingRule = mergedRules.find(
      (rule) => rule.type === 'required_status_checks',
    );
    if (existingRule) {
      const params: Record<string, AnswerValue> = existingRule.parameters
        ? { ...existingRule.parameters }
        : {
            strict_required_status_checks_policy: false,
            do_not_enforce_on_create: false,
          };
      const existingList = Array.isArray(params.required_status_checks)
        ? [...params.required_status_checks]
        : [];
      for (const check of missingChecks) {
        existingList.push({
          context: check.context,
          integration_id: check.integration_id,
        });
      }
      params.required_status_checks = existingList;
      existingRule.parameters = params;
    } else {
      mergedRules.push(defaultStatusChecksRule(missingChecks));
    }
  }

  if (!hasPullRequest) {
    const existingRule = mergedRules.find(
      (rule) => rule.type === 'pull_request',
    );
    if (existingRule) {
      existingRule.parameters = {
        ...(existingRule.parameters ?? {}),
        allowed_merge_methods: [mergeMethod],
      };
    } else {
      mergedRules.push(defaultPullRequestRule(mergeMethod));
    }
  }

  return {
    action: 'update',
    existingId: primary.id,
    existingName: primary.name,
    mergedBody: rulesetBody(
      primary.name,
      primary.conditions,
      mergedRules,
      primary.bypass_actors ?? [],
    ),
    conflicts: [],
    missingRules,
  };
}

export function parseRuleset(raw: unknown): GitHubRuleset | null {
  if (!isPlainObject(raw)) return null;
  if (
    typeof raw.id !== 'number' ||
    !Number.isSafeInteger(raw.id) ||
    raw.id <= 0 ||
    typeof raw.name !== 'string' ||
    typeof raw.target !== 'string' ||
    typeof raw.enforcement !== 'string'
  )
    return null;
  const conditions = isPlainObject(raw.conditions) ? raw.conditions : {};
  const refName = isPlainObject(conditions.ref_name) ? conditions.ref_name : {};
  const include = Array.isArray(refName.include)
    ? refName.include.filter((item): item is string => typeof item === 'string')
    : [];
  const exclude = Array.isArray(refName.exclude)
    ? refName.exclude.filter((item): item is string => typeof item === 'string')
    : [];
  const rules: RulesetRule[] = [];
  if (Array.isArray(raw.rules)) {
    for (const item of raw.rules) {
      if (!isPlainObject(item) || typeof item.type !== 'string') continue;
      if (isPlainObject(item.parameters) && isAnswerValue(item.parameters)) {
        rules.push({
          type: item.type,
          parameters: item.parameters,
        });
      } else {
        rules.push({ type: item.type });
      }
    }
  }
  const bypassActors =
    Array.isArray(raw.bypass_actors) && isAnswerValue(raw.bypass_actors)
      ? raw.bypass_actors
      : [];
  return {
    id: raw.id,
    name: raw.name,
    target: raw.target,
    ...(typeof raw.source_type === 'string'
      ? { source_type: raw.source_type }
      : {}),
    enforcement: raw.enforcement,
    conditions: { ref_name: { include, exclude } },
    rules,
    bypass_actors: bypassActors,
  };
}

function readProjectFileFromGitHub(
  run: Runner,
  repo: string,
  base: string,
): { config: ProjectFile; error: null } | { config: null; error: string } {
  const read = readRepoFile(run, repo, base, PROJECT_FILE_PATH);
  if (read.state === 'missing')
    return {
      config: null,
      error: `.factory/project.yml is missing on ${repo}:${base}`,
    };
  if (read.state === 'unreadable')
    return {
      config: null,
      error: `could not read .factory/project.yml from ${repo}:${base}: ${read.error}`,
    };
  const checked = checkProjectText(read.text, repo, base);
  if (checked.error !== null)
    return {
      config: null,
      error: `.factory/project.yml on ${repo}:${base}: ${checked.error}`,
    };
  return checked;
}

interface RepoMetadata {
  fullName: string;
  defaultBranch: string;
  admin: boolean;
  /** Whether the repository is public; null when GitHub did not say. */
  public: boolean | null;
  mergeSettings: MergeMethodSettings;
}

function readRepoMetadata(
  run: Runner,
  repo: string,
): { meta: RepoMetadata; error: null } | { meta: null; error: string } {
  const read = readJson(run, ['api', `repos/${repo}`]);
  if (!read.ok) return { meta: null, error: read.error };
  if (
    !isPlainObject(read.data) ||
    typeof read.data.full_name !== 'string' ||
    !validRepo(read.data.full_name) ||
    typeof read.data.default_branch !== 'string' ||
    !read.data.default_branch ||
    /[\r\n]/.test(read.data.default_branch)
  )
    return { meta: null, error: 'unexpected repository response' };
  const permissions = isPlainObject(read.data.permissions)
    ? read.data.permissions
    : null;
  return {
    meta: {
      fullName: read.data.full_name,
      defaultBranch: read.data.default_branch,
      admin: permissions?.admin === true,
      public:
        read.data.private === false
          ? true
          : read.data.private === true
            ? false
            : null,
      mergeSettings: {
        allow_squash_merge: read.data.allow_squash_merge === true,
        allow_merge_commit: read.data.allow_merge_commit === true,
        allow_rebase_merge: read.data.allow_rebase_merge === true,
      },
    },
    error: null,
  };
}

function emptyFacts(
  overrides: Partial<GithubSettingsFacts> = {},
): GithubSettingsFacts {
  return {
    repo: null,
    base: null,
    projectSource: null,
    projectError: null,
    repoError: null,
    admin: null,
    labels: { desired: [], existing: [], missing: [], error: null },
    mergeSettings: {
      mergeMethod: 'squash',
      desired: desiredMergeSettings('squash'),
      current: null,
      needsUpdate: false,
    },
    ruleset: {
      targetName: 'protect-main',
      desiredChecks: [],
      existingId: null,
      existingName: null,
      action: 'unreadable',
      mergedBody: null,
      conflicts: [],
      missingRules: [],
      classicProtectionLocked: false,
      error: null,
    },
    variables: {
      source: null,
      desired: [],
      existing: {},
      missing: [],
      differing: [],
      error: null,
    },
    forkApproval: {
      public: null,
      current: null,
      needsUpdate: false,
      error: null,
    },
    ...overrides,
  };
}

/** The fork pull request approval of a public repository: read only when it is public. */
function inspectForkApproval(
  run: Runner,
  repo: string,
  isPublic: boolean | null,
): GithubSettingsFacts['forkApproval'] & { line: string } {
  if (isPublic === false)
    return {
      public: false,
      current: null,
      needsUpdate: false,
      error: null,
      line: 'fork pull request approval: not needed (private repository)',
    };
  if (isPublic === null)
    return {
      public: null,
      current: null,
      needsUpdate: false,
      error: 'visibility unknown',
      line: 'fork pull request approval: unreadable (visibility unknown)',
    };
  const read = readJson(run, [
    'api',
    `repos/${repo}/actions/permissions/fork-pr-contributor-approval`,
  ]);
  const policy =
    read.ok && isPlainObject(read.data) ? read.data.approval_policy : undefined;
  if (typeof policy !== 'string') {
    const error = read.ok ? 'unexpected approval response' : read.error;
    return {
      public: true,
      current: null,
      needsUpdate: false,
      error,
      line: `fork pull request approval: unreadable (${error})`,
    };
  }
  const needsUpdate = policy !== FORK_APPROVAL;
  return {
    public: true,
    current: policy,
    needsUpdate,
    error: null,
    line: needsUpdate
      ? `fork pull request approval: ${policy}, needs update to ${FORK_APPROVAL} (public repository)`
      : `fork pull request approval: ${FORK_APPROVAL} (ok)`,
  };
}

function inspectGithubSettings(
  context: SetupContext,
  options: GithubSettingsStepOptions,
): { facts: GithubSettingsFacts; lines: string[] } {
  const requestedRepoRaw = context.answers?.repo;
  if (requestedRepoRaw !== undefined && !validRepo(requestedRepoRaw)) {
    const error = `invalid repository "${String(requestedRepoRaw).slice(0, 60)}"`;
    return {
      facts: emptyFacts({ projectError: error }),
      lines: [`repository: ${error}`],
    };
  }
  const requestedRepo = requestedRepoRaw;

  // Locate the project file: injected (tests), local checkout, or GitHub.
  let config: ProjectFile | null = null;
  let projectSource: GithubSettingsFacts['projectSource'] = null;
  let localError: string | null = null;

  if (options.projectFile) {
    config = options.projectFile;
    projectSource = 'injected';
  } else {
    const checkout = resolveProductCheckout(context, options.checkout);
    if (checkout) {
      try {
        const loaded = loadProjectFile(checkout, ownProjectRevision(checkout));
        if (
          requestedRepo &&
          loaded.product.repo.toLowerCase() !== requestedRepo.toLowerCase()
        ) {
          const error = `requested repository (${requestedRepo}) does not match local product checkout (${loaded.product.repo})`;
          return {
            facts: emptyFacts({
              repo: requestedRepo,
              projectError: error,
            }),
            lines: [`repository mismatch: ${error}`],
          };
        }
        config = loaded;
        projectSource = 'checkout';
      } catch (error) {
        localError = (error as Error).message;
      }
    }
  }

  const targetRepo = config?.product.repo ?? requestedRepo ?? null;
  if (!targetRepo) {
    const error = localError ?? 'no product checkout or repository specified';
    return {
      facts: emptyFacts({ projectError: error }),
      lines: [`project file: missing (${error})`],
    };
  }
  if (!isValidRepo(targetRepo)) {
    const error = `invalid repository "${targetRepo.slice(0, 60)}"`;
    return {
      facts: emptyFacts({ projectError: error }),
      lines: [`project file: ${error}`],
    };
  }

  const repoRead = readRepoMetadata(context.run, targetRepo);
  if (repoRead.error !== null) {
    return {
      facts: emptyFacts({
        repo: targetRepo,
        base: config?.product.base ?? null,
        projectSource,
        repoError: repoRead.error,
      }),
      lines: [`repository ${targetRepo}: unreadable (${repoRead.error})`],
    };
  }
  const meta = repoRead.meta;

  if (!config) {
    const remote = readProjectFileFromGitHub(
      context.run,
      meta.fullName,
      meta.defaultBranch,
    );
    if (remote.error !== null) {
      return {
        facts: emptyFacts({
          repo: meta.fullName,
          base: meta.defaultBranch,
          admin: meta.admin,
          projectError: remote.error,
        }),
        lines: [
          `repository: ${meta.fullName} (default branch: ${meta.defaultBranch}, admin: ${meta.admin ? 'yes' : 'no'})`,
          `project file: ${remote.error}`,
        ],
      };
    }
    config = remote.config;
    projectSource = 'github';
  }

  const repo = config.product.repo;
  const base = config.product.base;
  if (base !== meta.defaultBranch) {
    const error = `project.product.base (${base}) does not match repository default branch (${meta.defaultBranch})`;
    return {
      facts: emptyFacts({
        repo,
        base,
        projectSource,
        admin: meta.admin,
        projectError: error,
      }),
      lines: [
        `repository: ${repo} (default branch: ${meta.defaultBranch}, admin: ${meta.admin ? 'yes' : 'no'})`,
        `branch mismatch: ${error}`,
      ],
    };
  }
  const mergeMethod = config.factory.mergeMethod;
  const mergeDesired = desiredMergeSettings(mergeMethod);
  const mergeNeedsUpdate =
    meta.mergeSettings.allow_squash_merge !== mergeDesired.allow_squash_merge ||
    meta.mergeSettings.allow_merge_commit !== mergeDesired.allow_merge_commit ||
    meta.mergeSettings.allow_rebase_merge !== mergeDesired.allow_rebase_merge;
  const labelsDesired = desiredLabels(config);
  const checksDesired = desiredRequiredChecks(config);
  const varSource = variableSourceFor(config, options.variables);
  const resolvedVars = resolveDesiredVariables(varSource, context.answers);

  const lines: string[] = [
    `repository: ${repo} (default branch: ${base}, admin: ${meta.admin ? 'yes' : 'no'})`,
  ];

  if (!meta.admin) {
    lines.push(
      `admin permission: missing on ${repo} (admin permission is required to manage GitHub settings)`,
    );
    return {
      facts: emptyFacts({
        repo,
        base,
        projectSource,
        admin: false,
        labels: {
          desired: labelsDesired,
          existing: [],
          missing: [],
          error: null,
        },
        mergeSettings: {
          mergeMethod,
          desired: mergeDesired,
          current: meta.mergeSettings,
          needsUpdate: mergeNeedsUpdate,
        },
        ruleset: {
          targetName: `protect-${base}`,
          desiredChecks: checksDesired,
          existingId: null,
          existingName: null,
          action: 'unreadable',
          mergedBody: null,
          conflicts: [],
          missingRules: [],
          classicProtectionLocked: false,
          error: null,
        },
        variables: {
          source: varSource,
          desired: resolvedVars.desired,
          existing: {},
          missing: [],
          differing: [],
          error: resolvedVars.error,
        },
      }),
      lines,
    };
  }

  // 1. Labels
  const labelsRead = readJson(context.run, [
    'api',
    '--paginate',
    '--slurp',
    `repos/${repo}/labels?per_page=100`,
  ]);
  let existingLabels: string[] = [];
  let missingLabels: DesiredLabel[] = [];
  let labelsError: string | null = null;
  if (!labelsRead.ok) {
    labelsError = labelsRead.error;
    lines.push(`labels: unreadable (${labelsError})`);
  } else {
    const items = flattenPages(labelsRead.data);
    if (!items) {
      labelsError = 'unexpected labels response';
      lines.push(`labels: unreadable (${labelsError})`);
    } else {
      existingLabels = items
        .filter(
          (item): item is { name: string } =>
            isPlainObject(item) && typeof item.name === 'string',
        )
        .map((item) => item.name);
      const existingLower = new Set(
        existingLabels.map((name) => name.toLowerCase()),
      );
      missingLabels = labelsDesired.filter(
        (label) => !existingLower.has(label.name.toLowerCase()),
      );
      lines.push(
        missingLabels.length === 0
          ? `labels: ${labelsDesired.length}/${labelsDesired.length} present`
          : `labels: ${labelsDesired.length - missingLabels.length}/${labelsDesired.length} present (${missingLabels.length} missing: ${missingLabels.map((label) => label.name).join(', ')})`,
      );
    }
  }

  // 2. Repository merge method settings
  lines.push(
    mergeNeedsUpdate
      ? `merge settings: needs update to ${mergeMethod} only`
      : `merge settings: ${mergeMethod} only (ok)`,
  );

  // 3. Default branch rulesets + classic branch protection lock check
  const rulesetsRead = readJson(context.run, [
    'api',
    '--paginate',
    '--slurp',
    `repos/${repo}/rulesets?per_page=100`,
  ]);
  let rulesetError: string | null = null;
  let rulesetResult: RulesetMergeResult | null = null;
  let classicProtectionLocked = false;

  if (!rulesetsRead.ok) {
    rulesetError = rulesetsRead.error;
    lines.push(`branch ruleset: unreadable (${rulesetError})`);
  } else {
    const summaries = flattenPages(rulesetsRead.data);
    if (!summaries) {
      rulesetError = 'unexpected rulesets response';
      lines.push(`branch ruleset: unreadable (${rulesetError})`);
    } else {
      const fullRulesets: GitHubRuleset[] = [];
      for (const summary of summaries) {
        if (!isPlainObject(summary) || typeof summary.target !== 'string')
          continue;
        if (summary.target !== 'branch') {
          if (
            typeof summary.name === 'string' &&
            summary.name === `protect-${base}` &&
            (summary.source_type === undefined ||
              summary.source_type === 'Repository') &&
            typeof summary.id === 'number' &&
            Number.isSafeInteger(summary.id) &&
            summary.id > 0
          ) {
            fullRulesets.push({
              id: summary.id,
              name: summary.name,
              target: summary.target,
              source_type: 'Repository',
              enforcement:
                typeof summary.enforcement === 'string'
                  ? summary.enforcement
                  : 'active',
              conditions: {},
              rules: [],
            });
          }
          continue;
        }
        if (
          typeof summary.id !== 'number' ||
          !Number.isSafeInteger(summary.id) ||
          summary.id <= 0
        ) {
          rulesetError = 'rulesets response contained an invalid ruleset ID';
          break;
        }
        const detail = readJson(context.run, [
          'api',
          `repos/${repo}/rulesets/${summary.id}`,
        ]);
        if (!detail.ok) {
          rulesetError = `could not read ruleset ${summary.id}: ${detail.error}`;
          break;
        }
        const parsed = parseRuleset(detail.data);
        if (!parsed) {
          rulesetError = `unexpected detail response for ruleset ${summary.id}`;
          break;
        }
        fullRulesets.push(parsed);
      }

      if (!rulesetError) {
        const protectionRead = readJson(context.run, [
          'api',
          `repos/${repo}/branches/${encodeURIComponent(base)}/protection`,
        ]);
        if (protectionRead.ok && isPlainObject(protectionRead.data)) {
          const lockBranch = protectionRead.data.lock_branch;
          if (isPlainObject(lockBranch) && lockBranch.enabled === true)
            classicProtectionLocked = true;
        } else if (
          !protectionRead.ok &&
          protectionRead.status !== 404 &&
          !(
            protectionRead.status === 403 &&
            /Upgrade to GitHub Pro/i.test(protectionRead.error)
          )
        ) {
          rulesetError = `could not read branch protection for ${base}: ${protectionRead.error}`;
        }
      }
      if (!rulesetError) {
        rulesetResult = planRulesetMerge(fullRulesets, {
          base,
          mergeMethod,
          desiredChecks: checksDesired,
          classicProtectionLocked,
        });
        if (rulesetResult.action === 'conflict') {
          for (const conflict of rulesetResult.conflicts) {
            lines.push(
              `conflict (${conflict.ruleset} / ${conflict.rule}): ${conflict.reason}; ${conflict.resolve}`,
            );
          }
          lines.push(
            'branch ruleset: stopped on conflict; resolve the rule(s) above before applying',
          );
        } else if (rulesetResult.action === 'none') {
          lines.push(
            `branch ruleset: ${rulesetResult.existingName ?? `protect-${base}`} covers ${base} (ok)`,
          );
        } else if (rulesetResult.action === 'create') {
          lines.push(
            `branch ruleset: missing on ${base} (will create protect-${base}: ${rulesetResult.missingRules.join(', ')})`,
          );
        } else {
          lines.push(
            `branch ruleset: ${rulesetResult.existingName} missing ${rulesetResult.missingRules.join(', ')} (will merge, keeping existing rules)`,
          );
        }
      } else {
        lines.push(`branch ruleset: unreadable (${rulesetError})`);
      }
    }
  }

  // 4. Repository variables
  let existingVariables: Record<string, string> = {};
  let missingVariables: DesiredVariable[] = [];
  let differingVariables: DesiredVariable[] = [];
  let variablesError: string | null = resolvedVars.error;

  if (!variablesError) {
    const varsRead = readJson(context.run, [
      'api',
      '--paginate',
      '--slurp',
      `repos/${repo}/actions/variables?per_page=100`,
    ]);
    if (!varsRead.ok) {
      variablesError = varsRead.error;
      lines.push(`repository variables: unreadable (${variablesError})`);
    } else {
      const extracted = extractVariables(varsRead.data);
      if (!extracted) {
        variablesError = 'unexpected repository variables response';
        lines.push(`repository variables: unreadable (${variablesError})`);
      } else {
        existingVariables = extracted;
        const diff = diffVariables(resolvedVars.desired, existingVariables);
        missingVariables = diff.missing;
        differingVariables = diff.differing;
        if (resolvedVars.desired.length === 0) {
          lines.push('repository variables: none required');
        } else if (
          missingVariables.length === 0 &&
          differingVariables.length === 0
        ) {
          lines.push(
            `repository variables: ${resolvedVars.desired.length}/${resolvedVars.desired.length} set`,
          );
        } else {
          const parts: string[] = [];
          if (missingVariables.length > 0)
            parts.push(
              `missing: ${missingVariables.map((v) => v.name).join(', ')}`,
            );
          if (differingVariables.length > 0)
            parts.push(
              `update: ${differingVariables.map((v) => v.name).join(', ')}`,
            );
          lines.push(`repository variables: ${parts.join('; ')}`);
        }
      }
    }
  } else {
    lines.push(`repository variables: ${variablesError}`);
  }

  const { line: forkLine, ...forkApproval } = inspectForkApproval(
    context.run,
    repo,
    meta.public,
  );
  lines.push(forkLine);

  return {
    facts: {
      forkApproval,
      repo,
      base,
      projectSource,
      projectError: null,
      repoError: null,
      admin: true,
      labels: {
        desired: labelsDesired,
        existing: existingLabels,
        missing: missingLabels,
        error: labelsError,
      },
      mergeSettings: {
        mergeMethod,
        desired: mergeDesired,
        current: meta.mergeSettings,
        needsUpdate: mergeNeedsUpdate,
      },
      ruleset: {
        targetName: `protect-${base}`,
        desiredChecks: checksDesired,
        existingId: rulesetResult?.existingId ?? null,
        existingName: rulesetResult?.existingName ?? null,
        action: rulesetResult?.action ?? 'unreadable',
        mergedBody: rulesetResult?.mergedBody ?? null,
        conflicts: rulesetResult?.conflicts ?? [],
        missingRules: rulesetResult?.missingRules ?? [],
        classicProtectionLocked,
        error: rulesetError,
      },
      variables: {
        source: varSource,
        desired: resolvedVars.desired,
        existing: existingVariables,
        missing: missingVariables,
        differing: differingVariables,
        error: variablesError,
      },
    },
    lines,
  };
}

function checkActionsRetention(run: Runner, repo: string): Check {
  const name = 'Actions retention';
  const subject = `${repo} ${name}`;
  const read = readJson(run, [
    'api',
    `repos/${repo}/actions/permissions/artifact-and-log-retention`,
  ]);
  const days = read.ok && isPlainObject(read.data) ? read.data.days : undefined;
  if (typeof days !== 'number' || !Number.isSafeInteger(days) || days < 1) {
    const reason = read.ok ? 'unexpected retention response' : read.error;
    return {
      name,
      ok: true,
      lines: [`warning: ${subject} not checked (${reason})`],
    };
  }
  const value = `${subject} is ${days} day${days === 1 ? '' : 's'}`;
  if (days >= 14) return { name, ok: true, lines: [value] };
  return {
    name,
    ok: true,
    lines: [
      `warning: ${value}. GitHub deletes workflow runs, checks and commit statuses (including Review gates) after that time, so older pull requests can appear to have no results.`,
      'Set Settings > Actions > General > Artifact and log retention to at least 14 days. Raising it does not restore deleted results.',
      'Private repository artifacts and logs count towards storage. Use retention-days to expire individual artifacts sooner.',
    ],
  };
}

export function createGithubSettingsStep(
  options: GithubSettingsStepOptions = {},
): SetupStep<GithubSettingsFacts> {
  return {
    id: 'github-settings',
    title:
      "GitHub labels, merge settings, default branch ruleset, repository variables and a public repository's fork pull request approval",
    approval: 'changes GitHub repository settings',

    async detect(context) {
      return inspectGithubSettings(context, options);
    },

    questions: () => [],

    plan(detected, answers) {
      const facts = detected.facts;
      if (
        !facts.repo ||
        !facts.base ||
        facts.projectError ||
        facts.repoError ||
        facts.admin !== true ||
        facts.labels.error ||
        facts.ruleset.error ||
        facts.ruleset.action === 'unreadable' ||
        facts.ruleset.action === 'conflict' ||
        facts.ruleset.conflicts.length > 0 ||
        facts.variables.error ||
        facts.forkApproval.error
      ) {
        return [];
      }

      const repo = facts.repo;
      const changes: Change[] = [];

      // Plan admin-scoped writes (merge settings, ruleset, variables) before
      // labels so a fine-grained token missing administration write scope fails
      // immediately before creating labels.

      // 1. Repository merge method settings
      if (facts.mergeSettings.needsUpdate) {
        changes.push({
          kind: 'github',
          summary: `allow ${facts.mergeSettings.mergeMethod} merges only`,
          method: 'PATCH',
          path: `repos/${repo}`,
          body: {
            allow_squash_merge: facts.mergeSettings.desired.allow_squash_merge,
            allow_merge_commit: facts.mergeSettings.desired.allow_merge_commit,
            allow_rebase_merge: facts.mergeSettings.desired.allow_rebase_merge,
          },
        });
      }

      // Who GitHub asks before it runs a fork's workflows (a public repository).
      if (facts.forkApproval.needsUpdate) {
        changes.push({
          kind: 'github',
          summary: `ask before running the workflows of every outside contributor's fork pull request (was ${facts.forkApproval.current})`,
          method: 'PUT',
          path: `repos/${repo}/actions/permissions/fork-pr-contributor-approval`,
          body: { approval_policy: FORK_APPROVAL },
        });
      }

      // 2. Default branch ruleset (create or merge)
      if (facts.ruleset.action === 'create' && facts.ruleset.mergedBody) {
        changes.push({
          kind: 'github',
          summary: `create default branch ruleset ${facts.ruleset.targetName}`,
          method: 'POST',
          path: `repos/${repo}/rulesets`,
          body: facts.ruleset.mergedBody,
        });
      } else if (
        facts.ruleset.action === 'update' &&
        facts.ruleset.existingId !== null &&
        facts.ruleset.mergedBody
      ) {
        changes.push({
          kind: 'github',
          summary: `merge required rules into ruleset ${facts.ruleset.existingName ?? facts.ruleset.existingId}`,
          method: 'PUT',
          path: `repos/${repo}/rulesets/${facts.ruleset.existingId}`,
          body: facts.ruleset.mergedBody,
        });
      }

      // 3. Repository variables (recomputed with answers in case answers were
      // supplied after detect)
      const resolvedVars = facts.variables.source
        ? resolveDesiredVariables(facts.variables.source, answers)
        : { desired: facts.variables.desired, error: null };
      if (resolvedVars.error) return [];
      const { missing, differing } = diffVariables(
        resolvedVars.desired,
        facts.variables.existing,
      );
      for (const variable of missing) {
        changes.push({
          kind: 'github',
          summary: `create repository variable ${variable.name}`,
          method: 'POST',
          path: `repos/${repo}/actions/variables`,
          body: { name: variable.name, value: variable.value },
        });
      }
      for (const variable of differing) {
        changes.push({
          kind: 'github',
          summary: `update repository variable ${variable.name}`,
          method: 'PATCH',
          path: `repos/${repo}/actions/variables/${variable.name}`,
          body: { name: variable.name, value: variable.value },
        });
      }

      // 4. Missing labels
      for (const label of facts.labels.missing) {
        changes.push({
          kind: 'github',
          summary: `create label ${label.name}`,
          method: 'POST',
          path: `repos/${repo}/labels`,
          body: {
            name: label.name,
            color: label.color,
            description: label.description,
          },
        });
      }

      return changes;
    },

    async apply(changes, context) {
      for (const change of changes) {
        try {
          await context.perform(change);
        } catch (error) {
          const message = (error as Error).message;
          const isRateLimit = /rate limit|abuse detection/i.test(message);
          if (
            change.kind === 'github' &&
            !isRateLimit &&
            (/\bHTTP (?:401|403)\b/.test(message) ||
              /Must have admin rights|Resource not accessible/i.test(message))
          ) {
            throw new Error(
              `setup: GitHub ${change.method} ${change.path} requires admin permission (${message}); sign in with a token that has repository administration write access (gh auth status) and run crewmill setup again`,
              { cause: error },
            );
          }
          throw error;
        }
      }
      return { changes };
    },

    async verify(context) {
      const { facts } = inspectGithubSettings(context, options);
      if (facts.projectError) {
        return [
          {
            name: 'project file',
            ok: false,
            lines: [`project file: ${facts.projectError}`],
            fix: 'Ensure .factory/project.yml is present on the default branch and run crewmill setup again',
          },
        ];
      }
      if (facts.repoError || !facts.repo || !facts.base) {
        return [
          {
            name: 'repository access',
            ok: false,
            lines: [
              `repository ${facts.repo ?? '(unknown)'}: unreadable (${facts.repoError ?? 'unknown error'})`,
            ],
            fix: 'Check gh auth status and access to the repository, then run crewmill setup again',
          },
        ];
      }
      const checks: Check[] = [];
      if (!context.automaticRepair)
        checks.push(checkActionsRetention(context.run, facts.repo));
      if (facts.admin !== true) {
        return [
          ...checks,
          {
            name: 'admin permission',
            ok: false,
            lines: [
              `admin permission: account lacks admin permission on ${facts.repo}`,
            ],
            fix: `Sign in with a GitHub account that has admin permission on ${facts.repo} (gh auth status) and run crewmill setup again`,
          },
        ];
      }

      // 1. Labels check
      if (facts.labels.error) {
        checks.push({
          name: 'labels',
          ok: false,
          lines: [`labels: unreadable (${facts.labels.error})`],
          fix: `Check GitHub API access to labels on ${facts.repo} and run again`,
        });
      } else if (facts.labels.missing.length > 0) {
        const names = facts.labels.missing
          .map((label) => label.name)
          .join(', ');
        checks.push({
          name: 'labels',
          ok: false,
          lines: [`labels: missing ${names}`],
          fix: 'Run crewmill setup --only github-settings to create the missing labels',
        });
      } else {
        checks.push({
          name: 'labels',
          ok: true,
          lines: [
            `labels: all ${facts.labels.desired.length} project labels present`,
          ],
        });
      }

      // 2. Merge settings check
      checks.push(
        facts.mergeSettings.needsUpdate
          ? {
              name: 'merge settings',
              ok: false,
              lines: [
                `merge settings: expected ${facts.mergeSettings.mergeMethod} only`,
              ],
              fix: 'Run crewmill setup --only github-settings to update merge method settings',
            }
          : {
              name: 'merge settings',
              ok: true,
              lines: [
                `merge settings: ${facts.mergeSettings.mergeMethod} only`,
              ],
            },
      );

      // 3. Branch ruleset check
      if (facts.ruleset.error) {
        checks.push({
          name: 'branch ruleset',
          ok: false,
          lines: [`branch ruleset: unreadable (${facts.ruleset.error})`],
          fix: `Check admin access to rulesets on ${facts.repo} and run again`,
        });
      } else if (facts.ruleset.conflicts.length > 0) {
        checks.push({
          name: 'branch ruleset',
          ok: false,
          lines: facts.ruleset.conflicts.map(
            (conflict) =>
              `conflict in ${conflict.ruleset} (${conflict.rule}): ${conflict.reason}`,
          ),
          fix: facts.ruleset.conflicts
            .map((conflict) => conflict.resolve)
            .join('; '),
        });
      } else if (facts.ruleset.action !== 'none') {
        checks.push({
          name: 'branch ruleset',
          ok: false,
          lines: [
            `branch ruleset on ${facts.base}: missing ${facts.ruleset.missingRules.join(', ')}`,
          ],
          fix: 'Run crewmill setup --only github-settings to configure the default branch ruleset',
        });
      } else {
        checks.push({
          name: 'branch ruleset',
          ok: true,
          lines: [
            `branch ruleset: ${facts.ruleset.existingName ?? facts.ruleset.targetName} protects ${facts.base}`,
          ],
        });
      }

      // 4. Repository variables check
      if (facts.variables.error) {
        checks.push({
          name: 'repository variables',
          ok: false,
          lines: [`repository variables: ${facts.variables.error}`],
          fix: `Check admin access to Actions variables on ${facts.repo} and run again`,
        });
      } else if (
        facts.variables.missing.length > 0 ||
        facts.variables.differing.length > 0
      ) {
        const problems = [
          ...facts.variables.missing.map((v) => `${v.name} (missing)`),
          ...facts.variables.differing.map((v) => `${v.name} (differs)`),
        ];
        checks.push({
          name: 'repository variables',
          ok: false,
          lines: [`repository variables: ${problems.join(', ')}`],
          fix: 'Run crewmill setup --only github-settings to set repository variables',
        });
      } else {
        checks.push({
          name: 'repository variables',
          ok: true,
          lines: [
            facts.variables.desired.length === 0
              ? 'repository variables: none required'
              : `repository variables: all ${facts.variables.desired.length} set`,
          ],
        });
      }

      // 5. Fork pull request approval (a public repository)
      if (facts.forkApproval.error)
        checks.push({
          name: 'fork approval',
          ok: false,
          lines: [
            `fork pull request approval: unreadable (${facts.forkApproval.error})`,
          ],
          fix: `Check admin access to the Actions settings of ${facts.repo} and run again`,
        });
      else if (facts.forkApproval.public)
        checks.push({
          name: 'fork approval',
          ok: !facts.forkApproval.needsUpdate,
          lines: [
            `fork pull request approval: ${facts.forkApproval.current}${facts.forkApproval.needsUpdate ? `, expected ${FORK_APPROVAL}` : ''}`,
          ],
          ...(facts.forkApproval.needsUpdate
            ? {
                fix: 'Run crewmill setup --only github-settings so every outside contributor fork pull request waits for approval',
              }
            : {}),
        });

      return checks;
    },
  };
}

export const githubSettingsStep = createGithubSettingsStep();
