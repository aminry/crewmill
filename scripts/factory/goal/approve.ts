// `crewmill goal approve <goal>` (docs/plans/easy-setup-and-runtimes.md,
// "Goal mode", step 4): the owner approves a goal's design pull request at its
// exact head, and the approval is recorded on the goal issue with that head.
//
// The owner approves in one of two ways. From the owner's own shell the
// command is the approval. From the lead's session it opens an ask for the
// owner on the dashboard, naming the head, and records the approval once the
// owner has answered it with their passkey; an answer the desk relayed is not
// the owner's own, so it does not approve. Every session runs with the
// owner's login, so the record is the guard, not a permission: an owner who
// wants a hard guard approves from their own shell.
import { ownerDashboardUrl } from '../dashboard/src/config.ts';
import { partialIssues } from '../closing-keywords.ts';
import { json, type Runner } from '../runner.ts';
import type { Task, TaskStore } from '../task-store/store.ts';
import {
  planReport,
  readDesign,
  type DesignCheck,
  type DesignReadDeps,
} from './goal.ts';
import { estimateLine, type PlanEstimate } from './plan.ts';
import {
  approvalMarker,
  factoryLogin,
  goalRecords,
  GOAL_LABEL,
  type Approval,
  type GoalRecords,
} from './records.ts';

/** How many of the most recently updated pull requests are read to find a goal's design. */
export const DESIGN_PAGES = 3;

/** Who runs a goal approval or filing: the owner's shell or the current lead session. */
export type GoalCaller = 'owner' | 'lead';

/** An ask for the owner as the factory's state holds it. */
export interface AskView {
  state: 'open' | 'resolved' | 'withdrawn';
  answer?: string;
  /** `passkey` when the owner answered it on the dashboard with a verified passkey. */
  via?: string;
}

/** The ask the lead's approval opens for the owner. */
export interface OwnerAsk {
  slug: string;
  question: string;
  summary: string;
  options: string[];
  links: string[];
}

export interface ApproveDeps extends DesignReadDeps {
  caller: GoalCaller;
  /** The median finished task's cost, or null while under the sample count. */
  median: { median: number; count: number } | null;
  samples: number;
  /** The factory's record of an ask, for the lead's path. */
  readAsk: (slug: string) => AskView | undefined;
  /** Open an ask for the owner (the lead's path); 0 when it was recorded. */
  openAsk: (ask: OwnerAsk) => { code: number; error?: string };
  /** Print only: record nothing and open no ask. */
  dryRun: boolean;
  out: (line: string) => void;
}

/** The goal issue with this number, or why it is not one that can be approved or filed. */
export function readGoal(
  store: TaskStore,
  id: string,
): { goal: Task } | { problem: string } {
  const goal = store.get(id);
  if (!goal) return { problem: `#${id} could not be read in ${store.target}` };
  if (!goal.labels.includes(GOAL_LABEL))
    return { problem: `#${id} is not a goal: it has no ${GOAL_LABEL} label` };
  if (goal.state !== 'open') return { problem: `goal #${id} is closed` };
  return { goal };
}

/** A goal's records, read from every comment on its issue that the factory's login posted. */
export function readRecords(
  store: TaskStore,
  goal: string,
  login: string,
): GoalRecords {
  return goalRecords(store.comments(goal, { all: true }), login);
}

interface RestPullItem {
  number?: number;
  state?: string;
  body?: string | null;
  merged_at?: string | null;
  user?: { login?: unknown } | null;
  head?: { repo?: { full_name?: unknown } | null } | null;
}

/**
 * Whether a pull request is the factory's own: opened by its login from a
 * branch of the repository itself. A fork's, or another account's, could
 * carry a plan an outsider wrote into the work builders do.
 */
export function factoryPull(
  pull: Pick<RestPullItem, 'user' | 'head'>,
  repo: string,
  login: string,
): boolean {
  const author = pull.user?.login;
  const from = pull.head?.repo?.full_name;
  return (
    typeof author === 'string' &&
    author.toLowerCase() === login.toLowerCase() &&
    typeof from === 'string' &&
    from.toLowerCase() === repo.toLowerCase()
  );
}

/**
 * The factory's open or merged pull requests whose body names the goal on a
 * `Refs:` line, among the most recently updated: the goal's design
 * candidates.
 */
export function designPulls(
  run: Runner,
  repo: string,
  goal: string,
  login: string,
): number[] {
  const found: number[] = [];
  for (let page = 1; page <= DESIGN_PAGES; page += 1) {
    const listed = json<RestPullItem[]>(run, 'gh', [
      'api',
      `repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100&page=${page}`,
    ]);
    if (!Array.isArray(listed))
      throw new Error('the pull request list is not a list');
    for (const pull of listed)
      if (
        Number.isSafeInteger(pull?.number) &&
        (pull.state === 'open' || Boolean(pull.merged_at)) &&
        factoryPull(pull, repo, login) &&
        partialIssues(pull.body).has(Number(goal))
      )
        found.push(pull.number!);
    if (listed.length < 100) break;
  }
  return found.sort((a, b) => a - b);
}

/** Why a design cannot be approved or filed from, or null. */
export function designProblem(
  design: DesignCheck,
  goal: string,
): string | null {
  if (design.goal !== null && design.goal !== goal)
    return `it plans goal #${design.goal}, not #${goal}`;
  if (design.problems.length) return design.problems[0]!;
  if (!design.check || design.check.errors.length)
    return `its plan has ${design.check?.errors.length ?? 'an'} error${design.check?.errors.length === 1 ? '' : 's'}: fix it and run crewmill goal check`;
  return null;
}

/** The lines that show what a design plans: its tasks and, when known, the estimate. */
function designLines(
  design: DesignCheck,
  estimate: PlanEstimate | null,
  samples: number,
): string[] {
  return design.plan && design.check
    ? planReport(design.plan, design.check, estimate, samples, false).map(
        (line) => `  ${line}`,
      )
    : [];
}

/** The slug of the ask that approves one design head of one goal. */
export function approvalAskSlug(goal: string, head: string): string {
  return `goal-${goal}-${head.slice(0, 12)}`;
}

function clip(text: string, most: number) {
  return text.length <= most ? text : `${text.slice(0, most - 3)}...`;
}

/** The ask the lead opens so the owner approves one design head on the dashboard. */
export function approvalAsk(
  goal: Task,
  pull: number,
  design: DesignCheck,
  estimate: PlanEstimate,
  samples: number,
): OwnerAsk {
  const tasks = design.check!.tasks.length;
  const count = `${tasks} task${tasks === 1 ? '' : 's'}`;
  const head = design.head.slice(0, 8);
  return {
    slug: approvalAskSlug(goal.id, design.head),
    question: `Approve goal #${goal.id} "${clip(goal.title, 120)}" as planned in pull request #${pull} at ${head}, and file its ${count}?`,
    summary: clip(
      `The lead planned goal #${goal.id} in pull request #${pull} (${design.plan}): ${estimateLine(estimate, samples)}. Approving lets the lead file one issue per task from head ${head}, and builders then start on them. A later push to the plan needs a new approval.`,
      500,
    ),
    options: [
      `1: Approve: file the ${count}`,
      '2: Not yet: the plan needs changes',
    ],
    links: [`issue:${goal.id}`, `pr:${pull}`],
  };
}

/** The comment that records an approval on the goal issue. */
export function approvalComment(
  repo: string,
  goal: string,
  approval: Approval,
  design: DesignCheck,
): string {
  const tasks = design.check!.tasks.length;
  return [
    '### Owner approval',
    '',
    `The owner approved this goal as planned in https://github.com/${repo}/pull/${approval.pull} at \`${approval.head}\`: \`${design.plan}\`, ${tasks} task${tasks === 1 ? '' : 's'}.`,
    approval.via.kind === 'shell'
      ? "It was approved from the owner's own shell."
      : `It was approved by the owner's passkey answer to \`ask:${approval.via.ask}\` on the dashboard.`,
    `\`crewmill goal file ${goal}\` files one issue per task from that head; a later push to the plan needs a new approval.`,
    '',
    approvalMarker(approval),
  ].join('\n');
}

/**
 * Approve a goal's design at its current head, or (from the lead's session)
 * ask the owner to. 0 when the approval is recorded, already was, or the ask
 * is open for the owner; 1 when nothing was approved.
 */
export function approveGoal(
  deps: ApproveDeps,
  id: string,
  named: number | null,
): number {
  const fail = (line: string) => {
    deps.out(`crewmill goal approve: ${line}`);
    return 1;
  };
  const repo = deps.store.target;
  let read;
  let pull: number;
  let design: DesignCheck;
  let records: GoalRecords;
  try {
    read = readGoal(deps.store, id);
    if ('problem' in read) return fail(read.problem);
    const login = factoryLogin(deps.run);
    if (named !== null) pull = named;
    else {
      const found = designPulls(deps.run, repo, id, login);
      if (!found.length)
        return fail(
          `no open or merged pull request of the factory's login among the ${DESIGN_PAGES * 100} most recently updated names goal #${id} on a Refs line: name its design with --design <number>`,
        );
      if (found.length > 1)
        return fail(
          `${found.length} pull requests name goal #${id} on a Refs line (${found.map((one) => `#${one}`).join(', ')}): name its design with --design <number>`,
        );
      pull = found[0]!;
    }
    design = readDesign(deps, repo, pull, { merged: true, login });
    records = readRecords(deps.store, id, login);
  } catch (error) {
    return fail((error as Error).message.split('\n')[0]!);
  }
  const { goal } = read;
  const { estimate } = design;
  deps.out(
    `goal #${id} "${goal.title}" planned in ${repo}#${pull} at ${design.head.slice(0, 8)}`,
  );
  for (const line of designLines(design, estimate, deps.samples))
    deps.out(line);
  const problem = designProblem(design, id);
  if (problem) return fail(`${repo}#${pull} cannot be approved: ${problem}`);

  const latest = records.approvals.at(-1);
  if (latest?.pull === pull && latest.head === design.head) {
    deps.out(
      `already approved at ${design.head.slice(0, 8)}; file its tasks with crewmill goal file ${id}`,
    );
    return 0;
  }

  let approval: Approval;
  if (deps.caller === 'owner')
    approval = { pull, head: design.head, via: { kind: 'shell' } };
  else {
    const ask = approvalAsk(goal, pull, design, estimate!, deps.samples);
    const answered = deps.readAsk(ask.slug);
    const address = ownerDashboardUrl(process.env, undefined, repo, ask.slug);
    const dashboard = address ? 'dashboard ' + address : 'dashboard';
    if (!answered) {
      if (deps.dryRun) {
        deps.out(
          `would ask the owner to approve ${design.head.slice(0, 8)} on the ${dashboard} (ask:${ask.slug})`,
        );
        return 0;
      }
      const opened = deps.openAsk(ask);
      if (opened.code !== 0)
        return fail(
          `the ask for the owner could not be opened${opened.error ? `: ${opened.error}` : ''}`,
        );
      deps.out(
        `asked the owner to approve ${design.head.slice(0, 8)} on the ${dashboard} (ask:${ask.slug}); run crewmill goal approve ${id} again once they answer`,
      );
      return 0;
    }
    if (answered.state === 'open')
      return fail(
        `ask:${ask.slug} waits for the owner's answer on the ${dashboard}`,
      );
    if (answered.state === 'withdrawn')
      return fail(
        `ask:${ask.slug} was withdrawn: the owner approves this head from their own shell, or a new head gets a new ask`,
      );
    if (answered.via !== 'passkey')
      return fail(
        `ask:${ask.slug} was answered by the desk, not with the owner's passkey: the owner answers it on the dashboard, or runs crewmill goal approve ${id} in their own shell`,
      );
    if (answered.answer !== '1')
      return fail(
        `the owner answered ask:${ask.slug} with ${JSON.stringify(answered.answer ?? '')}: not approved`,
      );
    approval = {
      pull,
      head: design.head,
      via: { kind: 'ask', ask: ask.slug },
    };
  }
  if (deps.dryRun) {
    deps.out(
      `would record the owner's approval of ${design.head.slice(0, 8)} on goal #${id}`,
    );
    return 0;
  }
  try {
    deps.store.comment(id, approvalComment(repo, id, approval, design));
  } catch (error) {
    return fail(
      `the approval could not be recorded on goal #${id}: ${(error as Error).message.split('\n')[0]}`,
    );
  }
  deps.out(
    `recorded the owner's approval of ${repo}#${pull} at ${design.head.slice(0, 8)} on goal #${id}; file its tasks with crewmill goal file ${id}`,
  );
  return 0;
}
