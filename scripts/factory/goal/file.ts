// `crewmill goal file <goal>` (docs/plans/easy-setup-and-runtimes.md, "Goal
// mode", step 5): file one issue per task of an approved design through the
// task store, each a sub-issue of the goal with the project's role, size, wave
// and epic labels and a `Depends on:` line for the tasks it waits for.
//
// It files only from the design head the owner's latest approval names, and
// only while the design pull request is still at that head. It shows what it
// would file first and files only with `--yes`. Each filed issue's body starts
// with a marker naming the goal and the task key, so a second run finds what
// the first filed (also an issue whose create answer was lost, or that was not
// attached to the goal) and files only what is missing.
import {
  TaskAttachError,
  type Task,
  type TaskStore,
} from '../task-store/store.ts';
import { designProblem, readGoal, readRecords } from './approve.ts';
import { readDesign, type DesignCheck, type DesignReadDeps } from './goal.ts';
import { MAX_GOAL_MEMBERS } from './close.ts';
import type { PlanTask } from './plan.ts';
import {
  factoryLogin,
  filedMarker,
  readTaskMarker,
  taskMarker,
  type FiledRecord,
} from './records.ts';

/** The most REST pages of issues read to find the ones a goal already filed. */
export const FILED_PAGES = 20;
/** How far before the first approval the read of filed issues starts, for clock skew. */
const SINCE_MARGIN_MS = 10 * 60_000;

/** The project's label prefixes and wave settings the filed issues follow. */
export interface FilingLabels {
  role: string;
  size: string;
  wave: string;
  epic: string;
  /** `task.startWaves`; undefined when every wave starts. */
  startWaves: readonly string[] | undefined;
  /** `task.waveOrder`. */
  waveOrder: readonly string[];
}

export interface FileDeps extends DesignReadDeps {
  labels: FilingLabels;
  /** File the issues; without it the run only shows them. */
  yes: boolean;
  out: (line: string) => void;
}

/** The tasks in an order where each comes after every task it depends on, else in the plan's order. */
export function filingOrder(tasks: readonly PlanTask[]): PlanTask[] {
  const placed = new Set<string>();
  const order: PlanTask[] = [];
  while (order.length < tasks.length) {
    const next = tasks.find(
      (task) =>
        !placed.has(task.key) && task.depends.every((key) => placed.has(key)),
    );
    // The plan check refuses a cycle; this keeps a bad input from looping.
    if (!next) throw new Error('the tasks depend on each other in a cycle');
    placed.add(next.key);
    order.push(next);
  }
  return order;
}

/** The wave the filed issues carry: the plan's, else the first wave that starts, else the first in order. */
export function filingWave(
  plan: string | undefined,
  labels: FilingLabels,
): string | undefined {
  return plan ?? labels.startWaves?.[0] ?? labels.waveOrder[0];
}

/** The labels one filed issue carries. */
export function taskLabels(
  task: PlanTask,
  labels: FilingLabels,
  wave: string | undefined,
  epic: string | undefined,
): string[] {
  return [
    `${labels.role}${task.role}`,
    `${labels.size}${task.size}`,
    ...(wave !== undefined ? [`${labels.wave}${wave}`] : []),
    ...(epic !== undefined ? [`${labels.epic}${epic}`] : []),
  ];
}

/** A filed issue's body: its marker, where it comes from, its criteria and what it waits for. */
export function taskBody(
  goal: string,
  pull: number,
  design: DesignCheck,
  task: PlanTask,
  depends: readonly string[],
): string {
  return [
    taskMarker(goal, task.key),
    `A task of goal #${goal}, planned in pull request #${pull} (\`${design.plan}\` at \`${design.head.slice(0, 8)}\`, task \`${task.key}\`).`,
    '',
    '## Acceptance criteria',
    '',
    ...task.acceptance.map((line) => `- ${line}`),
    ...(depends.length
      ? ['', `Depends on: ${depends.map((id) => `#${id}`).join(', ')}`]
      : []),
    '',
  ].join('\n');
}

/** The comment that records which issues a design head was filed as. */
export function filedComment(
  goal: string,
  design: DesignCheck,
  tasks: readonly PlanTask[],
  ids: ReadonlyMap<string, string>,
): string {
  const record: FiledRecord = {
    head: design.head,
    issues: tasks.map((task) => ids.get(task.key)!),
  };
  return [
    '### Tasks filed',
    '',
    `The ${tasks.length} task${tasks.length === 1 ? '' : 's'} of \`${design.plan}\` at \`${design.head.slice(0, 8)}\` are filed under this goal:`,
    '',
    ...tasks.map((task) => `- #${ids.get(task.key)} \`${task.key}\``),
    '',
    `Goal #${goal} closes when its last task closes.`,
    '',
    filedMarker(record),
  ].join('\n');
}

/**
 * The issues that carry this goal's task marker, by key. The goal's
 * sub-issues are read first, since GitHub answers them as they are now; then
 * every issue changed since the goal's first approval, since none was filed
 * before it, for one that was filed but not put under the goal (a create whose
 * answer was lost, or whose link failed). That list can lag a few seconds
 * behind GitHub's writes, so it is not the only read. Two issues for one key
 * keep the lower number.
 */
export function filedIssues(
  store: TaskStore,
  goal: Task,
  since: string | null,
  login: string,
): { byKey: Map<string, Task>; doubles: Task[] } {
  const members = goal.subTasks?.total
    ? store.subTasks(goal, MAX_GOAL_MEMBERS)
    : [];
  if (!members)
    throw new Error(
      `the sub-issues of goal #${goal.id} could not be read; run the same command again`,
    );
  const listed = store.list({
    state: 'all',
    sort: 'created',
    direction: 'asc',
    maxPages: FILED_PAGES,
    ...(since ? { since } : {}),
  });
  const issues = new Map<string, Task>();
  for (const task of [...listed, ...members]) issues.set(task.id, task);
  const byKey = new Map<string, Task>();
  const doubles: Task[] = [];
  for (const task of [...issues.values()].sort(
    (a, b) => Number(a.id) - Number(b.id),
  )) {
    // Only the factory's login files a task: anyone may open an issue that
    // carries a marker.
    if (task.authorLogin?.toLowerCase() !== login.toLowerCase()) continue;
    const marker = readTaskMarker(task.body);
    if (marker?.goal !== goal.id) continue;
    if (byKey.has(marker.key)) doubles.push(task);
    else byKey.set(marker.key, task);
  }
  return { byKey, doubles };
}

export function filingSince(
  approvals: readonly { at: string | null }[],
): string | null {
  const first = approvals
    .map((one) => Date.parse(one.at ?? ''))
    .reduce((a, b) => Math.min(a, b), Infinity);
  return Number.isFinite(first)
    ? new Date(first - SINCE_MARGIN_MS).toISOString()
    : null;
}

/** File a goal's approved tasks, or show what would be filed. 0 when nothing is left to file, or the preview. */
export function fileGoal(deps: FileDeps, id: string): number {
  const fail = (line: string) => {
    deps.out(`crewmill goal file: ${line}`);
    return 1;
  };
  const { store } = deps;
  const repo = store.target;
  let goal: Task;
  let design: DesignCheck;
  let approval;
  let records;
  let filed;
  try {
    const read = readGoal(store, id);
    if ('problem' in read) return fail(read.problem);
    goal = read.goal;
    const login = factoryLogin(deps.run);
    records = readRecords(store, id, login);
    approval = records.approvals.at(-1);
    if (!approval)
      return fail(
        `goal #${id} has no owner approval: the owner approves its design with crewmill goal approve ${id}`,
      );
    design = readDesign(deps, repo, approval.pull, { merged: true, login });
    if (design.head !== approval.head)
      return fail(
        `${repo}#${approval.pull} is at ${design.head.slice(0, 8)}, not the ${approval.head.slice(0, 8)} the owner approved: the owner approves the new head with crewmill goal approve ${id}`,
      );
    const problem = designProblem(design, id);
    if (problem)
      return fail(`${repo}#${approval.pull} cannot be filed: ${problem}`);
    filed = filedIssues(store, goal, filingSince(records.approvals), login);
  } catch (error) {
    return fail((error as Error).message.split('\n')[0]!);
  }
  const check = design.check!;
  const wave = filingWave(check.wave, deps.labels);
  const labels = (task: PlanTask) =>
    taskLabels(task, deps.labels, wave, check.epic);
  const ids = new Map(
    [...filed.byKey].map(([key, task]) => [key, task.id] as const),
  );
  const keys = new Set(check.tasks.map((task) => task.key));

  deps.out(
    `goal #${id}: ${repo}#${approval.pull} at ${design.head.slice(0, 8)} (${design.plan}), approved ${approval.via.kind === 'shell' ? "from the owner's shell" : `by the owner's passkey answer to ask:${approval.via.ask}`}`,
  );
  if (
    deps.labels.startWaves !== undefined &&
    (wave === undefined || !deps.labels.startWaves.includes(wave))
  )
    deps.out(
      `  note: ${wave === undefined ? 'the issues carry no wave' : `wave ${wave} is not`} in task.startWaves (${deps.labels.startWaves.join(', ') || 'none'}), so no builder starts on them until it is`,
    );
  const order = filingOrder(check.tasks);
  const missing = order.filter((task) => !ids.has(task.key));
  const detached = order.filter(
    (task) => ids.has(task.key) && filed.byKey.get(task.key)!.parentId !== id,
  );
  const width = Math.max(
    ...[...order.map((task) => task.key), ...filed.byKey.keys()].map(
      (key) => key.length,
    ),
  );
  const labelWidth = Math.max(
    ...order.map((task) => labels(task).join(' ').length),
  );
  for (const task of order) {
    const issue = filed.byKey.get(task.key);
    const after = task.depends.length
      ? `  (after ${task.depends.join(', ')})`
      : '';
    deps.out(
      issue
        ? `  #${issue.id.padEnd(5)} ${task.key.padEnd(width)}  filed${issue.parentId === id ? '' : ', not under the goal yet'}`
        : `  new    ${task.key.padEnd(width)}  ${labels(task).join(' ').padEnd(labelWidth)}  ${task.title}${after}`,
    );
  }
  for (const [key, issue] of filed.byKey)
    if (!keys.has(key))
      deps.out(
        `  #${issue.id.padEnd(5)} ${key.padEnd(width)}  filed from an earlier head and not in this plan; left as it is`,
      );
  // A second issue for a task (two runs at once, or a rerun the list had not
  // caught up with) would start a second builder on it, so it is closed.
  const doubles = filed.doubles.filter((issue) => issue.state === 'open');
  const firstOf = (issue: Task) =>
    filed.byKey.get(readTaskMarker(issue.body)!.key)!;
  for (const issue of doubles)
    deps.out(
      `  #${issue.id.padEnd(5)} ${readTaskMarker(issue.body)!.key.padEnd(width)}  a second issue for the task, to close; #${firstOf(issue).id} is the one filed`,
    );

  const recorded =
    records.filed?.head === design.head &&
    records.filed.issues.join(',') ===
      check.tasks.map((task) => ids.get(task.key)).join(',');
  if (!missing.length && !detached.length && !doubles.length && recorded) {
    deps.out(`nothing to file: every task of goal #${id} is filed`);
    return 0;
  }
  if (!deps.yes) {
    const work = [
      ...(missing.length
        ? [`file ${missing.length} issue${missing.length === 1 ? '' : 's'}`]
        : []),
      ...(detached.length
        ? [
            `put ${detached.length} filed issue${detached.length === 1 ? '' : 's'} under the goal`,
          ]
        : []),
      ...(doubles.length
        ? [
            `close ${doubles.length} second issue${doubles.length === 1 ? '' : 's'}`,
          ]
        : []),
      ...(!missing.length && !detached.length && !doubles.length
        ? ['record the filed tasks']
        : []),
    ];
    deps.out(`run crewmill goal file ${id} --yes to ${work.join(' and ')}`);
    return 0;
  }

  for (const issue of doubles) {
    const first = firstOf(issue);
    try {
      store.close(
        issue.id,
        'not_planned',
        `A second issue for task \`${readTaskMarker(issue.body)!.key}\` of goal #${id}; #${first.id} is the one filed.`,
      );
    } catch (error) {
      return fail(
        `#${issue.id}, a second issue for #${first.id}, could not be closed: ${(error as Error).message.split('\n')[0]}; run the same command again`,
      );
    }
    deps.out(`#${issue.id}: closed, a second issue for #${first.id}`);
  }
  for (const task of detached) {
    const issue = filed.byKey.get(task.key)!;
    if (!store.attachSubTask(id, issue.id))
      return fail(
        `#${issue.id} (${task.key}) could not be put under goal #${id}; run the same command again`,
      );
    deps.out(`#${issue.id} ${task.key}: put under goal #${id}`);
  }
  // Filed issues the store could not put under the goal: each is the task
  // (its dependents name it), so it is linked by its number, never filed again.
  const unlinked: { task: PlanTask; issue: Task }[] = [];
  for (const task of missing) {
    let created: Task;
    try {
      created = store.create({
        title: task.title,
        body: taskBody(
          id,
          approval.pull,
          design,
          task,
          task.depends.map((key) => ids.get(key)!),
        ),
        labels: labels(task),
        parentId: id,
      });
    } catch (error) {
      if (error instanceof TaskAttachError) {
        ids.set(task.key, error.task.id);
        unlinked.push({ task, issue: error.task });
        deps.out(
          `filed #${error.task.id} ${task.key}: ${task.title} (not under goal #${id} yet: ${error.message.split('\n')[0]})`,
        );
        continue;
      }
      // A create whose answer was lost left an issue with the marker: the
      // next run finds it rather than filing it again.
      return fail(
        `${task.key} could not be filed: ${(error as Error).message.split('\n')[0]}; run the same command again, which files only what is missing`,
      );
    }
    ids.set(task.key, created.id);
    deps.out(`filed #${created.id} ${task.key}: ${task.title}`);
  }
  const stillUnlinked = unlinked.filter(({ task, issue }) => {
    if (!store.attachSubTask(id, issue.id)) return true;
    deps.out(`#${issue.id} ${task.key}: put under goal #${id}`);
    return false;
  });
  if (stillUnlinked.length) {
    const named = stillUnlinked.map(
      ({ task, issue }) => `#${issue.id} (${task.key})`,
    );
    const list =
      named.length === 1
        ? named[0]
        : `${named.slice(0, -1).join(', ')} and ${named.at(-1)}`;
    // No record yet: it says every task is under the goal.
    return fail(
      `${list} ${named.length === 1 ? 'is' : 'are'} filed but could not be put under goal #${id}; run the same command again, which puts ${named.length === 1 ? 'it' : 'them'} under the goal`,
    );
  }
  try {
    store.comment(id, filedComment(id, design, check.tasks, ids));
  } catch (error) {
    return fail(
      `the tasks are filed but the record on goal #${id} could not be posted: ${(error as Error).message.split('\n')[0]}; run the same command again`,
    );
  }
  deps.out(
    `goal #${id}: ${check.tasks.length === 1 ? 'its task is' : `its ${check.tasks.length} tasks are`} filed; it closes when its last task closes`,
  );
  return 0;
}
