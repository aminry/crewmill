// Goal mode (docs/plans/easy-setup-and-runtimes.md, "Goal mode"), its first
// half: `crewmill goal` opens one goal issue through the task store and tells
// the lead, and `crewmill goal check` checks the design pull request's task
// block at its exact head and posts the result, with the estimated cost, as a
// commit status on that head. A project's own CI cannot run this check: the
// median task cost is the installation's, so the factory posts it.
import { createHash } from 'node:crypto';
import { partialIssues } from '../closing-keywords.ts';
import { json, type Runner } from '../runner.ts';
import { isCurrentLeadSession } from '../send.ts';
import type { Task, TaskStore } from '../task-store/store.ts';
import {
  checkPlan,
  estimateLine,
  estimatePlan,
  isPlanPath,
  TASK_FENCE,
  type PlanCheck,
  type PlanEstimate,
} from './plan.ts';

/** The label a goal issue carries; it has no role label, so no builder takes it. */
export const GOAL_LABEL = 'goal';
/** The commit status `crewmill goal check` posts on a design pull request's head. */
export const GOAL_STATUS = 'Crewmill goal plan';
/** The longest outcome a goal issue holds, well inside GitHub's body limit. */
export const MAX_OUTCOME = 20_000;
const MAX_TITLE = 100;
/** How many open goals a run reads to find the one its outcome already opened. */
const OPEN_GOALS_READ = 500;
/** The most issues a design pull request's body may name on `Refs:` lines, each one read. */
const MAX_REFS = 10;
/** A commit status description's limit. */
const MAX_DESCRIPTION = 140;

const MARKER = /<!-- crewmill-goal: v1 ([0-9a-f]{16}) -->/;

/** The outcome as the goal keeps it: line endings and outer blank space normalized. */
export function normalizeOutcome(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .trim();
}

/** Why an outcome cannot open a goal, or null. */
export function outcomeProblem(outcome: string): string | null {
  if (!outcome) return 'the outcome is empty';
  if (outcome.length > MAX_OUTCOME)
    return `the outcome has ${outcome.length} characters; a goal holds at most ${MAX_OUTCOME}`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/.test(outcome))
    return 'the outcome holds a control character';
  return null;
}

/**
 * Why this caller may not open a goal, or null. A goal is the owner's: the
 * owner's shell (no session identity) or the roster's current lead session
 * opens one, and a builder or reviewer session asks the lead instead.
 */
export function goalCallerProblem(
  env: NodeJS.ProcessEnv,
  lead: string | undefined,
): string | null {
  if (!env.PASEO_AGENT_ID && !env.FACTORY_AGENT_ROLE) return null;
  if (isCurrentLeadSession(env, lead)) return null;
  return "a goal is opened from the owner's shell or by the current lead session; from another session, send the outcome to the lead";
}

/** The marker that lets a second run find the goal the first one opened. */
export function goalMarker(outcome: string): string {
  const digest = createHash('sha256').update(outcome).digest('hex');
  return `<!-- crewmill-goal: v1 ${digest.slice(0, 16)} -->`;
}

/** The goal issue's title: its outcome's first line, as a goal. */
export function goalTitle(outcome: string): string {
  const first = outcome
    .split('\n')
    .map((line) => line.replace(/^#+[ \t]*/, '').trim())
    .find(Boolean)!;
  const room = MAX_TITLE - 'Goal: '.length;
  if (first.length <= room) return `Goal: ${first}`;
  const cut = first.slice(0, room - 3);
  const word = cut.lastIndexOf(' ');
  return `Goal: ${(word > room / 2 ? cut.slice(0, word) : cut).trimEnd()}...`;
}

/**
 * The outcome as the body shows it under its own heading: a leading heading
 * line is the issue's title already, so it is left out when text follows it.
 */
function outcomeText(outcome: string): string {
  const [first, ...rest] = outcome.split('\n');
  const after = rest.join('\n').trim();
  return /^#{1,6}[ \t]/.test(first!) && after ? after : outcome;
}

/** The goal issue's body: the outcome, then how it is planned, with the task block's format. */
export function goalBody(
  outcome: string,
  repo: string,
  roles: readonly string[],
): string {
  const role = roles[0] ?? 'backend';
  return [
    goalMarker(outcome),
    '## Outcome',
    '',
    outcomeText(outcome),
    '',
    '## How this goal is planned',
    '',
    'The lead plans this goal in a design pull request, and no builder starts on it before the owner approves it.',
    '',
    "1. The plan is `docs/plans/<slug>.md`, and the pull request's body names this issue on a `Refs: issue <number>` line.",
    `2. The plan ends with one \`${TASK_FENCE}\` block: per task its key, title, builder role (${roles.join(', ') || 'none is configured yet'}), acceptance criteria, the keys of the tasks it depends on and a size (S, M or L).`,
    `3. \`crewmill goal check '${repo}#<pr>'\` checks the block at the pull request's head and posts the \`${GOAL_STATUS}\` status there, with the estimated cost from the median finished task.`,
    '4. The design pull request goes through review like any other change; the owner then approves the goal, and the lead files one issue per task.',
    '',
    'The task block:',
    '',
    '````markdown',
    `\`\`\`${TASK_FENCE}`,
    'version: 1',
    'tasks:',
    '  - key: read-model',
    '    title: Read the settings through one module',
    `    role: ${role}`,
    '    size: M',
    '    acceptance:',
    '      - Every settings read goes through the module.',
    '  - key: settings-page',
    '    title: Show the settings on one page',
    `    role: ${role}`,
    '    size: S',
    '    depends: [read-model]',
    '    acceptance:',
    '      - The page lists every setting with its source.',
    '```',
    '````',
    '',
  ].join('\n');
}

/** What the lead is told once a goal is open. */
export function goalMessage(repo: string, task: Task): string {
  return `GOAL: issue #${task.id} "${task.title}" is open (https://github.com/${repo}/issues/${task.id}). Plan it in a design pull request: write docs/plans/<slug>.md ending in a ${TASK_FENCE} block (the issue shows its format), put "Refs: issue ${task.id}" in the body, and run crewmill goal check '${repo}#<pr>' after each push, which posts the ${GOAL_STATUS} status with the estimated cost. Ask for review as for any change, and file no task issue before the owner approves the goal.`;
}

export interface OpenGoalDeps {
  store: TaskStore;
  roles: readonly string[];
  /** Tell the lead; null when the caller is the lead itself. */
  send: ((message: string) => { code: number; error?: string }) | null;
  out: (line: string) => void;
}

/** The open goal issue the marker names, if one is open. */
function openGoalWith(store: TaskStore, marker: string): Task | undefined {
  const digest = MARKER.exec(marker)![1];
  return store
    .list({
      state: 'open',
      label: GOAL_LABEL,
      limit: OPEN_GOALS_READ,
      direction: 'desc',
    })
    .find((task) => MARKER.exec(task.body ?? '')?.[1] === digest);
}

/**
 * Open one goal issue for an outcome and tell the lead. A goal already open
 * for the same outcome is told again rather than opened twice, so a run that
 * failed after opening it can be run again. 0 told, 1 not.
 */
export function openGoal(deps: OpenGoalDeps, text: string): number {
  const outcome = normalizeOutcome(text);
  const problem = outcomeProblem(outcome);
  if (problem) {
    deps.out(`crewmill goal: ${problem}`);
    return 1;
  }
  const { store } = deps;
  const marker = goalMarker(outcome);
  let goal: Task | undefined;
  try {
    goal = openGoalWith(store, marker);
    if (goal) deps.out(`goal already open: #${goal.id} ${goal.title}`);
    else {
      try {
        goal = store.create({
          title: goalTitle(outcome),
          body: goalBody(outcome, store.target, deps.roles),
          labels: [GOAL_LABEL],
        });
      } catch (error) {
        // A create that timed out may still have opened the issue.
        goal = openGoalWith(store, marker);
        if (!goal) throw error;
      }
      deps.out(`goal opened: #${goal.id} ${goal.title}`);
    }
  } catch (error) {
    deps.out(
      `crewmill goal: the goal issue could not be opened in ${store.target}: ${(error as Error).message.split('\n')[0]}`,
    );
    return 1;
  }
  deps.out(`https://github.com/${store.target}/issues/${goal.id}`);
  if (!deps.send) {
    deps.out(
      `this is the lead's session: plan the goal as its issue says (${GOAL_STATUS} comes from crewmill goal check)`,
    );
    return 0;
  }
  const sent = deps.send(goalMessage(store.target, goal));
  if (sent.code !== 0) {
    deps.out(
      `crewmill goal: #${goal.id} is open but the lead was not told${sent.error ? ` (${sent.error})` : ''}; run the same command again to tell it`,
    );
    return 1;
  }
  return 0;
}

/** `owner/repo#123` as its parts, or null. */
export function parsePullRef(
  ref: string,
): { repo: string; number: number } | null {
  const match =
    /^([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100})#([1-9]\d{0,6})$/.exec(
      ref,
    );
  if (!match || match[1]!.includes('..')) return null;
  return { repo: match[1]!, number: Number(match[2]) };
}

export interface DesignCheckDeps {
  run: Runner;
  store: TaskStore;
  roles: readonly string[];
  /** The median finished task's cost, or null while under the sample count. */
  median: { median: number; count: number } | null;
  /** How many finished tasks with a known cost the median needs. */
  samples: number;
  /** Print only: post no status. */
  dryRun: boolean;
  out: (line: string) => void;
}

/** What `crewmill goal check` found on one design pull request head. */
export interface DesignCheck {
  head: string;
  /** The plan file the task block is in, or null when none was found. */
  plan: string | null;
  goal: string | null;
  check: PlanCheck | null;
  /** Problems with the pull request itself (no plan, no goal), each with no line. */
  problems: string[];
  estimate: PlanEstimate | null;
}

interface RestPull {
  state?: string;
  body?: string | null;
  head?: { sha?: string };
}

/** Read a design pull request at its head and check its plan and goal. */
export function readDesign(
  deps: DesignCheckDeps,
  repo: string,
  number: number,
): DesignCheck {
  const pull = json<RestPull>(deps.run, 'gh', [
    'api',
    `repos/${repo}/pulls/${number}`,
  ]);
  const head = pull.head?.sha ?? '';
  if (!/^[0-9a-f]{40}$/.test(head))
    throw new Error(`${repo}#${number} has no readable head`);
  if (pull.state !== 'open')
    throw new Error(`${repo}#${number} is ${pull.state ?? 'not open'}`);
  const result: DesignCheck = {
    head,
    plan: null,
    goal: null,
    check: null,
    problems: [],
    estimate: null,
  };

  const goals: string[] = [];
  const unread: number[] = [];
  const named = [...partialIssues(pull.body)].sort((a, b) => a - b);
  if (named.length > MAX_REFS)
    result.problems.push(
      `the body names ${named.length} issues on Refs lines; a design pull request names its goal and at most ${MAX_REFS} in all`,
    );
  for (const id of named.slice(0, MAX_REFS)) {
    const task = deps.store.get(String(id));
    if (!task) unread.push(id);
    else if (task.labels.includes(GOAL_LABEL)) {
      if (task.state === 'open') goals.push(task.id);
      else result.problems.push(`goal #${task.id} is closed`);
    }
  }
  if (goals.length === 1) result.goal = goals[0]!;
  else if (goals.length > 1)
    result.problems.push(
      `the body names ${goals.length} goals (${goals.map((id) => `#${id}`).join(', ')}): a design pull request plans one`,
    );
  else if (!result.problems.length)
    result.problems.push(
      unread.length
        ? `the body names no goal issue that could be read (${unread.map((id) => `#${id}`).join(', ')} could not be)`
        : `the body names no open goal issue: add "Refs: issue <goal>" for the issue labelled ${GOAL_LABEL}`,
    );

  const listed = deps.run('gh', [
    'api',
    '--paginate',
    `repos/${repo}/pulls/${number}/files?per_page=100`,
    '--jq',
    '.[] | select(.status != "removed") | .filename',
  ]);
  if (listed.code !== 0)
    throw new Error(
      `the files of ${repo}#${number} could not be read: ${listed.stderr.trim().split('\n')[0] ?? ''}`,
    );
  const plans: { path: string; text: string }[] = [];
  for (const path of listed.stdout.split('\n').filter(isPlanPath)) {
    const read = deps.run('gh', [
      'api',
      '-H',
      'Accept: application/vnd.github.raw+json',
      `repos/${repo}/contents/${path}?ref=${head}`,
    ]);
    if (read.code !== 0)
      throw new Error(
        `${path} could not be read at ${head.slice(0, 8)}: ${read.stderr.trim().split('\n')[0] ?? ''}`,
      );
    // A plan too large to read may hold a block, so it counts as one.
    const check = checkPlan(read.stdout);
    if (check.block || check.oversized) plans.push({ path, text: read.stdout });
  }
  // The files were listed from the pull request as it is now: a push since the
  // head was read could have listed another head's plans.
  const again = json<RestPull>(deps.run, 'gh', [
    'api',
    `repos/${repo}/pulls/${number}`,
  ]);
  if (again.head?.sha !== head)
    throw new Error(
      `${repo}#${number} moved from ${head.slice(0, 8)} while it was read; run the check again`,
    );
  if (plans.length > 1)
    result.problems.push(
      `${plans.length} plans carry a ${TASK_FENCE} block (${plans.map((one) => one.path).join(', ')}): a design pull request has one`,
    );
  else if (!plans.length)
    result.problems.push(
      `no docs/plans/<slug>.md the pull request changes carries a ${TASK_FENCE} block`,
    );
  else {
    const [plan] = plans;
    result.plan = plan!.path;
    result.check = checkPlan(plan!.text, { roles: deps.roles });
    if (!result.check.errors.length)
      result.estimate = estimatePlan(result.check.tasks.length, deps.median);
  }
  return result;
}

function clip(text: string, most: number) {
  return text.length <= most ? text : `${text.slice(0, most - 3)}...`;
}

/** The commit status a design check posts: its state, description and link. */
export function designStatus(
  repo: string,
  design: DesignCheck,
  samples: number,
): { state: 'success' | 'failure'; description: string; url: string } {
  const files = `https://github.com/${repo}/blob/${design.head}/`;
  const error = design.check?.errors[0];
  if (design.problems.length || error || !design.estimate)
    return {
      state: 'failure',
      description: clip(
        error
          ? `line ${error.line}: ${error.message}`
          : (design.problems[0] ?? 'the plan could not be checked'),
        MAX_DESCRIPTION,
      ),
      url: design.plan
        ? `${files}${design.plan}${error ? `#L${error.line}` : ''}`
        : `https://github.com/${repo}/commit/${design.head}`,
    };
  return {
    state: 'success',
    description: clip(
      `goal #${design.goal}: ${estimateLine(design.estimate, samples)}`,
      MAX_DESCRIPTION,
    ),
    url: `${files}${design.plan}#L${design.check!.block!.start}`,
  };
}

/** The report `crewmill goal check` prints for a plan: its errors, or its tasks and estimate. */
export function planReport(
  path: string,
  check: PlanCheck,
  estimate: PlanEstimate | null,
  samples: number,
): string[] {
  if (check.errors.length)
    return check.errors.map(
      (error) => `${path}:${error.line}: ${error.message}`,
    );
  const width = Math.max(...check.tasks.map((task) => task.key.length));
  const roleWidth = Math.max(...check.tasks.map((task) => task.role.length));
  return [
    `${path}: ${check.tasks.length} task${check.tasks.length === 1 ? '' : 's'} in the ${TASK_FENCE} block on line ${check.block!.start}`,
    ...check.tasks.map(
      (task) =>
        `  ${task.key.padEnd(width)}  ${task.size}  ${task.role.padEnd(roleWidth)}  ${task.title}${task.depends.length ? `  (after ${task.depends.join(', ')})` : ''}`,
    ),
    ...(estimate ? [estimateLine(estimate, samples)] : []),
  ];
}

/** Check a design pull request at its head and post the result on that head. 0 valid, 1 not. */
export function checkDesignPull(
  deps: DesignCheckDeps,
  repo: string,
  number: number,
): number {
  let design: DesignCheck;
  try {
    design = readDesign(deps, repo, number);
  } catch (error) {
    deps.out(`crewmill goal check: ${(error as Error).message.split('\n')[0]}`);
    return 1;
  }
  deps.out(
    `${repo}#${number} at ${design.head.slice(0, 8)}${design.goal ? `, goal #${design.goal}` : ''}`,
  );
  for (const problem of design.problems) deps.out(`  ${problem}`);
  if (design.plan && design.check)
    for (const line of planReport(
      design.plan,
      design.check,
      design.estimate,
      deps.samples,
    ))
      deps.out(line);
  const status = designStatus(repo, design, deps.samples);
  if (deps.dryRun)
    deps.out(
      `would post ${GOAL_STATUS}: ${status.state}, ${status.description}`,
    );
  else {
    const posted = deps.run('gh', [
      'api',
      '--method',
      'POST',
      `repos/${repo}/statuses/${design.head}`,
      '-f',
      `state=${status.state}`,
      '-f',
      `context=${GOAL_STATUS}`,
      '-f',
      `description=${status.description}`,
      '-f',
      `target_url=${status.url}`,
    ]);
    if (posted.code !== 0) {
      deps.out(
        `crewmill goal check: ${GOAL_STATUS} could not be posted on ${design.head.slice(0, 8)}: ${posted.stderr.trim().split('\n')[0] ?? ''}`,
      );
      return 1;
    }
    deps.out(
      `posted ${GOAL_STATUS} on ${design.head.slice(0, 8)}: ${status.state}, ${status.description}`,
    );
  }
  return status.state === 'success' ? 0 : 1;
}
