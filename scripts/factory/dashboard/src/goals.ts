import { stringify } from 'yaml';
import { secretIn } from '../../schema.ts';
import {
  approvalAskSlug,
  designProblem,
  designPulls,
  readGoal,
  readRecords,
} from '../../goal/approve.ts';
import { filedIssues, filingSince } from '../../goal/file.ts';
import {
  GOAL_LABEL,
  normalizeOutcome,
  openGoal,
  outcomeProblem,
  readDesign,
  type DesignReadDeps,
} from '../../goal/goal.ts';
import { checkPlan, TASK_FENCE, type PlanCheck } from '../../goal/plan.ts';
import { factoryLogin } from '../../goal/records.ts';
import type { Task } from '../../task-store/store.ts';
import type { ApiResult } from './answers.ts';

export interface GoalDeps extends DesignReadDeps {
  askState: (slug: string) => string | null;
}

const issueNumber = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9]\d{0,6}$/.test(value);

function summary({ id, title, state }: Task) {
  return { id, title: secretIn(title) ? 'Private title' : title, state };
}

function checked(
  deps: DesignReadDeps,
  goal: string,
  pull: number,
  login: string,
  merged: boolean,
) {
  const design = readDesign(deps, deps.store.target, pull, {
    merged,
    login,
  });
  if (design.goal !== goal)
    throw new Error('Design no longer names this goal.');
  return design;
}

/** GET /api/goals, optionally with goal and pull numbers. Only read a plan on demand. */
export interface GoalQuery {
  goal: string | null;
  pull: string | null;
}

export function goals(deps: GoalDeps, { goal, pull }: GoalQuery): ApiResult {
  const { store, run, roles } = deps;
  const repo = store.target;
  const reply = (data: object): ApiResult => ({
    status: 200,
    body: { repo, roles, ...data, checkedAt: new Date().toISOString() },
  });
  if (goal == null && pull == null) {
    return reply({
      goals: store
        .list({ state: 'open', label: GOAL_LABEL, limit: 500 })
        .map(summary),
    });
  }
  if (!issueNumber(goal) || (pull != null && !issueNumber(pull)))
    return { status: 400, body: { error: 'Invalid goal or design.' } };
  const read = readGoal(store, goal);
  if ('problem' in read)
    return { status: 404, body: { error: 'Open goal not found.' } };
  const login = factoryLogin(run);
  const records = readRecords(store, goal, login);
  const choices = designPulls(run, repo, goal, login);
  const approval = records.approvals.at(-1);
  const info = { goal: summary(read.goal), choices, records };
  if (pull === null && choices.length !== 1) return reply(info);
  const selected = pull === null ? choices[0]! : Number(pull);
  if (!choices.includes(selected))
    return {
      status: 409,
      body: { ...info, error: 'Choose a current design.' },
    };
  let design: ReturnType<typeof readDesign>;
  try {
    design = checked(deps, goal, selected, login, true);
  } catch {
    return {
      status: 409,
      body: {
        ...info,
        error: 'Reload the design. Its head or availability may have changed.',
      },
    };
  }
  if (secretIn(JSON.stringify(design)))
    return {
      status: 422,
      body: { error: 'The design contains private data.' },
    };
  const valid = !designProblem(design, goal);
  const slug = approvalAskSlug(goal, design.head);
  const progress = approval
    ? filedIssues(store, read.goal, filingSince(records.approvals), login)
    : null;
  // A recorded filing follows plan order, even when dependencies changed creation order.
  // Keep the marker join for interrupted filing and for issues from an older head.
  const issues = new Map<
    string,
    { id: string; title: string; state: Task['state'] | null }
  >();
  if (progress)
    for (const [key, task] of progress.byKey) issues.set(key, summary(task));
  if (valid && records.filed?.head === design.head) {
    const ids = records.filed.issues;
    design.check?.tasks.forEach((task, index) => {
      const id = ids[index];
      if (id && !issues.has(task.key))
        issues.set(task.key, { id, title: task.title, state: null });
    });
  }
  return reply({
    ...info,
    pull: selected,
    design,
    approved:
      valid && approval?.pull === selected && approval.head === design.head,
    ask: valid ? { slug, state: deps.askState(slug) } : null,
    issues: Array.from(issues, ([key, issue]) => ({ key, ...issue })),
    duplicates: progress?.doubles.map(summary) ?? [],
  });
}

export type GoalAction =
  | { kind: 'create' }
  | {
      kind: 'revise' | 'request-approval';
      goal: string;
      pull: number;
      head: string;
    };

export function goalAction(raw: unknown): GoalAction | null {
  if (!raw || typeof raw !== 'object') return null;
  const { kind, goal, pull, head } = raw as Record<string, unknown>;
  const count = Object.keys(raw).length;
  if (kind === 'create' && count === 1) return { kind };
  if (
    count === 4 &&
    (kind === 'revise' || kind === 'request-approval') &&
    issueNumber(goal) &&
    typeof pull === 'number' &&
    issueNumber(String(pull)) &&
    typeof head === 'string' &&
    /^[a-f0-9]{40}$/.test(head)
  )
    return { kind, goal, pull, head };
  return null;
}

/** Preserve the plan labels and discard only source locations when comparing tasks. */
function block(check: PlanCheck) {
  return {
    version: 1,
    wave: check.wave,
    epic: check.epic,
    tasks: check.tasks.map(
      ({ key, title, role, size, acceptance, depends }) => ({
        key,
        title,
        role,
        size,
        acceptance,
        depends,
      }),
    ),
  };
}

/** The signed revision text is the entire proposed task array in JSON. */
function revision(base: PlanCheck, text: string, roles: readonly string[]) {
  const before = block(base);
  let tasks: unknown;
  try {
    tasks = JSON.parse(text);
  } catch {
    return {
      before,
      after: null,
      errors: [{ line: 1, message: 'Expected the tasks as JSON.' }],
    };
  }
  if (!Array.isArray(tasks))
    return {
      before,
      after: null,
      errors: [{ line: 1, message: 'Expected a task array.' }],
    };
  const yaml = stringify({ ...before, tasks }, { lineWidth: 0 });
  const draft = checkPlan(
    ['```' + TASK_FENCE, yaml.trimEnd(), '```'].join('\n'),
    { roles },
  );
  return { before, after: block(draft), errors: draft.errors };
}

/** With no delivery callback this is a preview. Submission repeats every mutable read. */
export function goalRequest(
  deps: GoalDeps,
  action: GoalAction,
  text: string,
  send?: (message: string) => { code: number },
): ApiResult {
  const invalid = (error: string): ApiResult => ({
    status: 400,
    body: { error },
  });
  const ok = { status: 200, body: { ok: true } };
  const { store, roles, run } = deps;
  if (secretIn(text)) return invalid('The goal request includes private data.');
  if (action.kind === 'create') {
    const outcome = normalizeOutcome(text);
    const problem = outcomeProblem(outcome);
    if (problem) return invalid(problem);
    if (!send)
      return {
        status: 200,
        body: { preview: { repo: store.target, outcome } },
      };
    let issue: string | undefined;
    const code = openGoal(
      {
        store,
        roles,
        send,
        out: () => {},
        opened: (task) => {
          issue = task.id;
        },
      },
      outcome,
    );
    if (code !== 0)
      return {
        status: 502,
        body: {
          issue,
          error: issue
            ? 'Goal open. Retry to notify the lead.'
            : 'Check open goals before retrying.',
        },
      };
    return { status: 200, body: { ok: true, issue } };
  }
  const { goal, pull, head } = action;
  const conflict = {
    status: 409,
    body: { error: 'Reload this goal and review its current design.' },
  };
  if ('problem' in readGoal(store, goal)) return conflict;
  const login = factoryLogin(run);
  let design: ReturnType<typeof readDesign>;
  try {
    design = checked(deps, goal, pull, login, action.kind !== 'revise');
  } catch {
    return conflict;
  }
  if (secretIn(JSON.stringify(design))) return conflict;
  if (design.head !== head || designProblem(design, goal) || !design.check)
    return {
      status: 409,
      body: { error: 'Review the current design.', design },
    };
  const target = `${store.target}#${pull} at ${head} for goal #${goal}`;
  let message: string;
  if (action.kind === 'request-approval') {
    const latest = readRecords(store, goal, login).approvals.at(-1);
    if (
      (latest?.head === head && latest.pull === pull) ||
      deps.askState(approvalAskSlug(goal, head)) !== null
    )
      return conflict;
    if (text !== 'Request approval')
      return invalid('Expected an approval request.');
    message = `Please open the owner approval ask for ${target} using crewmill goal approve ${goal} --design ${pull}.`;
  } else {
    const diff = revision(design.check, text, roles);
    // Escapes in the signed JSON can hide sensitive text until the tasks are decoded.
    if (secretIn(JSON.stringify(diff)))
      return invalid('The goal request includes private data.');
    if (diff.errors.length)
      return {
        status: 400,
        body: { error: 'Invalid task changes.', errors: diff.errors },
      };
    if (JSON.stringify(diff.before) === JSON.stringify(diff.after))
      return invalid('No task changes.');
    if (!send) return { status: 200, body: { preview: diff } };
    message = `Please revise ${target} and rerun crewmill goal check. Task blocks before and after:\n${JSON.stringify(diff)}`;
  }
  if (!send) return { status: 200, body: { preview: message } };
  return send(message).code === 0
    ? ok
    : { status: 502, body: { error: 'Check lead chat before retrying.' } };
}

/** Check the lead's standard approval question again after the passkey prompt. */
export function currentGoalAsk(deps: GoalDeps, slug: string, question: string) {
  const match =
    /^Approve goal #(\d+) ".*" as planned in pull request #(\d+) at ([a-f0-9]{8}), and file its (\d+) tasks?\?$/.exec(
      question,
    );
  if (!match || !issueNumber(match[1]) || !issueNumber(match[2])) return false;
  const goal = match[1];
  try {
    const design = checked(
      deps,
      goal,
      Number(match[2]),
      factoryLogin(deps.run),
      true,
    );
    return (
      !designProblem(design, goal) &&
      design.check?.tasks.length === Number(match[4]) &&
      design.head.startsWith(match[3]!) &&
      approvalAskSlug(goal, design.head) === slug
    );
  } catch {
    return false;
  }
}
