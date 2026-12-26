// What the `merge-queue` setup step writes and suggests, as pure functions of
// what it read: the engine suggestion from the last 14 days, a workflow's
// `on:` with a `merge_group` trigger, a starter `.mergify.yml`, a project
// file with `landing.queue` switched, the ruleset's merge queue rule and the
// test pull request's marker file. Each one is the same text for the same
// input, so a plan read twice is the same plan.
import { isMap, parseDocument, stringify, type Document } from 'yaml';
import {
  DEFAULT_GITHUB_QUEUE_PREFIX,
  DEFAULT_MERGIFY_QUEUE,
  factoryLandingQueue,
  productLandingQueue,
} from '../../project-defaults.ts';
import { SETUP_TEST_MARKER_PATH } from '../../merge-queue/setup-test.ts';
import type { LandingQueue, ProjectFile } from '../../project-types.ts';
import type { AnswerValue } from '../step.ts';

export type EngineKind = LandingQueue['engine'];

/** The repository variable the step's own engine settings freeze admission with. */
export const FREEZE_VARIABLE = 'MERGE_QUEUE_FREEZE';

/** How many days of landings and CI the suggestion reads. */
export const ACTIVITY_DAYS = 14;

/** Below this much CI a day across landings, a queue is not worth its setup. */
export const QUEUE_WORTH_MINUTES_PER_DAY = 120;

export interface Activity {
  /** Pull requests merged into the base in the window. */
  landings: number;
  /** The median minutes of CI on a landing's head, or null when none was read. */
  medianMinutes: number | null;
  /** The longest CI read on a landing's head, or null. */
  maxMinutes: number | null;
  /** How many landings the CI minutes were read from. */
  sampled: number;
}

export type GitHubQueueAvailability = {
  state: 'yes' | 'no' | 'unknown';
  reason: string;
};

export interface Suggestion {
  engine: EngineKind;
  reason: string;
}

const minutes = (value: number) =>
  value < 10 ? value.toFixed(1).replace(/\.0$/, '') : String(Math.round(value));

/** A count with its noun: `1 landing`, `3 landings`. */
export const count = (n: number, noun: string) =>
  `${n} ${noun}${n === 1 ? '' : 's'}`;

/** Minutes for a reason line, `under a minute` below a tenth of one. */
const aboutMinutes = (value: number) =>
  value < 0.05 ? 'under a minute' : `about ${minutes(value)} minutes`;

/**
 * The engine to suggest and why (docs/plans/easy-setup-and-runtimes.md,
 * "Choosing an engine"): `none` under about two hours of CI a day across
 * landings, since each behind head then costs one more CI run at most;
 * otherwise `github` where GitHub's merge queue is available, as it needs no
 * outside app or account, and `mergify` where it is not.
 */
export function suggestEngine(
  activity: Activity | null,
  github: GitHubQueueAvailability,
): Suggestion {
  if (!activity)
    return {
      engine: 'none',
      reason: `the last ${ACTIVITY_DAYS} days could not be read, so start with no queue and run this step again once they can`,
    };
  if (activity.landings === 0)
    return {
      engine: 'none',
      reason: `no pull request landed in the last ${ACTIVITY_DAYS} days, so a queue would have nothing to order`,
    };
  if (activity.medianMinutes === null)
    return {
      engine: 'none',
      reason: `${count(activity.landings, 'landing')} in ${ACTIVITY_DAYS} days, but no CI was read on their heads, so start with no queue`,
    };
  const perDay = (activity.landings / ACTIVITY_DAYS) * activity.medianMinutes;
  const usage = `${count(activity.landings, 'landing')} in ${ACTIVITY_DAYS} days at a median ${minutes(activity.medianMinutes)} minutes of CI is ${aboutMinutes(perDay)} of CI a day`;
  if (perDay < QUEUE_WORTH_MINUTES_PER_DAY)
    return {
      engine: 'none',
      reason: `${usage}, under two hours, so a head behind the base costs at most one more CI run`,
    };
  if (github.state === 'yes')
    return {
      engine: 'github',
      reason: `${usage}, over two hours, and GitHub's merge queue is available here with no outside app or account`,
    };
  return {
    engine: 'mergify',
    reason: `${usage}, over two hours, and GitHub's merge queue is ${github.state === 'no' ? 'not available here' : 'not known to be available here'} (${github.reason})`,
  };
}

/** The median of a list of numbers, or null for none. */
export function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/**
 * Whether GitHub's merge queue is available to a repository: in a public
 * repository owned by an organization, or a private or internal one of an
 * organization on GitHub Enterprise Cloud. A personal account's repository
 * never has it.
 */
export function githubQueueAvailability(input: {
  ownerType: 'User' | 'Organization' | null;
  visibility: string | null;
  /** The organization's plan name, when it could be read. */
  plan: string | null;
}): GitHubQueueAvailability {
  if (input.ownerType === 'User')
    return {
      state: 'no',
      reason:
        "a personal account's repositories cannot use GitHub's merge queue",
    };
  if (input.ownerType !== 'Organization')
    return {
      state: 'no',
      reason: "the repository's owner could not be read as an organization",
    };
  if (input.visibility === 'public')
    return {
      state: 'yes',
      reason:
        "a public repository of an organization can use GitHub's merge queue",
    };
  if (input.visibility === 'internal' || input.plan === 'enterprise')
    return {
      state: 'yes',
      reason:
        "the organization is on GitHub Enterprise Cloud, whose private repositories can use GitHub's merge queue",
    };
  if (input.plan !== null)
    return {
      state: 'no',
      reason: `a private repository can use GitHub's merge queue only on GitHub Enterprise Cloud, and the organization's plan is ${input.plan.slice(0, 40)}`,
    };
  return {
    state: 'unknown',
    reason:
      "a private repository can use GitHub's merge queue only on GitHub Enterprise Cloud, and the organization's plan could not be read",
  };
}

/**
 * The engine that lands the base's pull requests. `landing.queue` when the file
 * names one; else, when the merge job runs on this repository and the file has
 * a deprecated `factory.mergeQueue` block, that block, since the merge job's
 * admission reads it; else the product's deprecated block or its default.
 */
export function engineInUse(config: ProjectFile): LandingQueue {
  if (
    !config.landing &&
    config.factory.mergeQueue &&
    config.factory.repo.toLowerCase() === config.product.repo.toLowerCase()
  )
    return factoryLandingQueue(config);
  return productLandingQueue(config);
}

/**
 * The `landing.queue` the step writes for an engine. Keeping the engine in use
 * keeps its settings, so its switch and freeze variables stay the ones already
 * set; a new engine gets the defaults and the step's freeze variable.
 */
export function landingQueueFor(
  engine: EngineKind,
  current: LandingQueue,
): Record<string, string> {
  if (engine === 'none') return { engine: 'none' };
  const kept: Record<string, string> = { engine };
  if (current.engine === 'mergify' && engine === 'mergify') {
    for (const key of ['bot', 'branchPrefix', 'variable', 'value'] as const)
      if (current[key] !== DEFAULT_MERGIFY_QUEUE[key]) kept[key] = current[key];
  }
  if (
    current.engine === 'github' &&
    engine === 'github' &&
    current.branchPrefix !== DEFAULT_GITHUB_QUEUE_PREFIX
  )
    kept.branchPrefix = current.branchPrefix;
  kept.freezeVariable =
    current.engine === engine && current.freezeVariable
      ? current.freezeVariable
      : FREEZE_VARIABLE;
  return kept;
}

export type Edit = { text: string } | { error: string };

/**
 * A project file with `landing.queue` set to the engine's settings, and the
 * deprecated `product.mergeQueue` (and `factory.mergeQueue` of the same
 * repository) left out, since the loader refuses them beside `landing`. The
 * file's comments and every other field stay as they are.
 */
export function withLandingQueue(
  text: string,
  engine: EngineKind,
  config: ProjectFile,
): Edit {
  const document = parseDocument(text, { schema: 'core', uniqueKeys: true });
  if (document.errors.length || !isMap(document.contents))
    return { error: 'the project file is not a YAML mapping' };
  const sameRepo =
    config.factory.repo.toLowerCase() === config.product.repo.toLowerCase();
  if (document.hasIn(['factory', 'mergeQueue'])) {
    if (!sameRepo)
      return {
        error: `the deprecated factory.mergeQueue names the queue of ${config.factory.repo}, which landing.queue would turn off: move it to that repository's own project file first`,
      };
    document.deleteIn(['factory', 'mergeQueue']);
  }
  document.deleteIn(['product', 'mergeQueue']);
  document.setIn(
    ['landing', 'queue'],
    document.createNode(landingQueueFor(engine, engineInUse(config))),
  );
  return { text: renderLike(document, text) };
}

/**
 * A document rendered in the flow style of the text it was read from: with or
 * without spaces inside `[ ]` and `{ }`, whichever leaves more of its lines as
 * they were, so an edit shows only the lines it changes.
 */
function renderLike(document: Document, text: string): string {
  const before = new Set(text.split('\n'));
  const kept = (out: string) =>
    out.split('\n').filter((line) => before.has(line)).length;
  const [padded, tight] = [true, false].map((flowCollectionPadding) =>
    document.toString({ lineWidth: 0, flowCollectionPadding }),
  ) as [string, string];
  return kept(tight) >= kept(padded) ? tight : padded;
}

/** The events a workflow's `on:` names, or null when it has none it can read. */
function eventsOf(on: unknown): string[] | null {
  if (typeof on === 'string') return [on];
  if (Array.isArray(on))
    return on.every((item) => typeof item === 'string') ? on : null;
  if (on !== null && typeof on === 'object') return Object.keys(on);
  return null;
}

/** The parsed `on:` of a workflow, or why it cannot be read. */
export function workflowEvents(
  text: string,
): { events: string[]; on: unknown } | { error: string } {
  const document = parseDocument(text, { schema: 'core' });
  if (document.errors.length)
    return { error: 'the workflow is not valid YAML' };
  let parsed: unknown;
  try {
    parsed = document.toJS({ maxAliasCount: 0 });
  } catch {
    return { error: 'the workflow uses YAML aliases' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
    return { error: 'the workflow is not a YAML mapping' };
  const on = (parsed as Record<string, unknown>).on;
  const events = eventsOf(on);
  if (!events) return { error: 'the workflow has no `on:` it can read' };
  return { events, on };
}

const sameValue = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * A workflow with `merge_group` added to its `on:`, written into the text as
 * a person would (one new line under a block mapping, one more name in a
 * list), so the diff shows only the trigger. The result is parsed again: its
 * `on:` must be the old one plus `merge_group` and every other key the same,
 * or the edit is refused and the workflow is left for a person.
 */
export function addMergeGroupTrigger(text: string): Edit {
  const before = workflowEvents(text);
  if ('error' in before) return before;
  if (before.events.includes('merge_group')) return { text };
  const lines = text.split('\n');
  const index = lines.findIndex((line) => /^(?:on|"on"|'on')\s*:/.test(line));
  if (index < 0) return { error: 'the workflow has no top-level `on:` line' };
  const line = lines[index]!;
  const value = line
    .replace(/^(?:on|"on"|'on')\s*:/, '')
    .replace(/\s+#.*$/, '')
    .trim();
  let edited: string[];
  if (value === '') {
    // A block mapping or list under `on:`: the next line with content says which.
    const next = lines
      .slice(index + 1)
      .find((one) => one.trim() !== '' && !one.trim().startsWith('#'));
    const indent = /^(\s+)/.exec(next ?? '')?.[1];
    if (!next || !indent) return { error: 'the workflow has an empty `on:`' };
    const entry = next.trimStart().startsWith('- ')
      ? `${indent}- merge_group`
      : `${indent}merge_group:`;
    edited = [...lines.slice(0, index + 1), entry, ...lines.slice(index + 1)];
  } else if (/^\[.*\]$/.test(value)) {
    const inner = value.slice(1, -1).trim();
    edited = [...lines];
    edited[index] = line.replace(
      value,
      `[${inner ? `${inner}, ` : ''}merge_group]`,
    );
  } else if (/^[A-Za-z_]+$/.test(value)) {
    edited = [...lines];
    edited[index] = line.replace(value, `[${value}, merge_group]`);
  } else
    return {
      error: 'the workflow names its events in a form setup does not edit',
    };
  const result = edited.join('\n');
  const after = workflowEvents(result);
  if ('error' in after)
    return { error: `the edit would break it: ${after.error}` };
  const plain = (on: unknown) => {
    if (typeof on === 'string') return { [on]: null };
    if (Array.isArray(on))
      return Object.fromEntries(on.map((name) => [name, null]));
    return on;
  };
  const was = plain(before.on) as Record<string, unknown>;
  const now = { ...(plain(after.on) as Record<string, unknown>) };
  const added = Object.hasOwn(now, 'merge_group') && now.merge_group === null;
  delete now.merge_group;
  const rest = (source: string) => {
    const parsed = parseDocument(source, { schema: 'core' }).toJS({
      maxAliasCount: 0,
    }) as Record<string, unknown>;
    const copy = { ...parsed };
    delete copy.on;
    return copy;
  };
  if (!added || !sameValue(was, now) || !sameValue(rest(text), rest(result)))
    return { error: 'the edit would change more than its `on:` events' };
  return { text: result };
}

/**
 * A starter `.mergify.yml` with the factory's queue rules: one queue, a pull
 * request at a time, which takes only a ready pull request without the hold
 * label whose required checks passed, and lands it with the project's merge
 * method once the checks pass again on top of the base.
 */
export function starterMergifyConfig(input: {
  base: string;
  checks: readonly string[];
  holdLabel: string;
  mergeMethod: 'squash' | 'merge' | 'rebase';
  /** Minutes Mergify waits for the checks on its draft. */
  timeoutMinutes: number;
  variable: string;
  value: string;
}): string {
  const checks = input.checks.map((check) => `check-success = ${check}`);
  const hold = `-label = ${input.holdLabel}`;
  const config = {
    queue_rules: [
      {
        name: 'default',
        batch_size: 1,
        queue_conditions: [`base = ${input.base}`, '-draft', hold, ...checks],
        merge_conditions: [hold, ...checks],
        merge_method: input.mergeMethod,
        checks_timeout: `${input.timeoutMinutes} min`,
      },
    ],
  };
  return [
    '# Mergify merge queue, written by crewmill setup.',
    '#',
    "# Admission is the factory merge job's: while the repository variable",
    `# ${input.variable} is \`${input.value}\`, it posts \`@mergifyio queue\` on a pull request`,
    '# once its review gates approved its head and its checks passed there.',
    '# Nobody else queues. Mergify tests it on top of the base and lands it.',
    stringify(config, { lineWidth: 0 }),
  ].join('\n');
}

/** Minutes the queue waits for a check: twice the longest CI read, rounded up to ten, within 30 to 360. */
export function checkTimeoutMinutes(activity: Activity | null): number {
  const longest = activity?.maxMinutes;
  if (longest === null || longest === undefined) return 60;
  return Math.min(360, Math.max(30, Math.ceil((longest * 2) / 10) * 10));
}

/** The ruleset rule that puts GitHub's merge queue on the base. */
export function mergeQueueRule(input: {
  mergeMethod: 'squash' | 'merge' | 'rebase';
  timeoutMinutes: number;
}): { type: 'merge_queue'; parameters: Record<string, AnswerValue> } {
  return {
    type: 'merge_queue',
    parameters: {
      check_response_timeout_minutes: input.timeoutMinutes,
      grouping_strategy: 'ALLGREEN',
      max_entries_to_build: 5,
      max_entries_to_merge: 5,
      merge_method: input.mergeMethod.toUpperCase(),
      min_entries_to_merge: 1,
      min_entries_to_merge_wait_minutes: 5,
    },
  };
}

/** The file the test pull request lands: nothing reads it. */
export const TEST_MARKER_PATH = SETUP_TEST_MARKER_PATH;

export function testMarker(base: string, head: string): string {
  return [
    '# Merge queue test',
    '',
    `\`crewmill setup\` landed this file through GitHub's merge queue to test the queue, from ${base} at ${head}.`,
    'Nothing reads it, and it can be deleted.',
    '',
  ].join('\n');
}
