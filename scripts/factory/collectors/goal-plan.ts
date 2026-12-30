import type { FactoryState, SubjectState } from '../fold.ts';
import { liveClaim, namesIssue } from '../claims.ts';
import { designPulls } from '../goal/approve.ts';
import { readDesign, planLayers, type DesignReadDeps } from '../goal/goal.ts';
import { readTaskMarker, type GoalRecords } from '../goal/records.ts';
import type { Observation } from '../collect.ts';
import type { Task } from '../task-store/store.ts';
import {
  filedGraph,
  type GoalGraph,
  type Status,
  type TaskNode,
} from '../goal/graph.ts';
import { secretIn } from '../schema.ts';

function taskStatus(
  issue: Observation | SubjectState | undefined,
  pr: SubjectState | undefined,
  claimed: boolean,
): Status {
  if (issue?.state === 'closed') return 'done';
  if (pr?.state === 'blocked' || issue?.fields?.blocked_label) return 'blocked';
  if (pr) return pr.state === 'landed' ? 'done' : 'running';
  if (claimed) return 'running';
  const waiting = issue?.fields?.waiting_for_issues;
  if (Array.isArray(waiting) && waiting.length) return 'waiting';
  return 'next';
}

// The file command records issue IDs in plan order, which can differ from
// dependency order. Join them before arranging tasks by earliest start.
export function goalPlan(
  deps: DesignReadDeps,
  goal: string,
  {
    repo,
    state,
    open,
    login,
    records,
    issues,
    now,
  }: {
    repo: string;
    state: FactoryState;
    open: readonly Task[];
    login: string;
    records: GoalRecords;
    issues: ReadonlyMap<string, Observation>;
    now: Date;
  },
): GoalGraph | { error: string } | null {
  const { approvals, filed } = records;
  const approval = filed
    ? approvals.find((a) => a.head === filed.head)
    : approvals.at(-1);
  const members = new Map<string, string>();
  for (const task of [...open].sort((a, b) => Number(a.id) - Number(b.id))) {
    if (task.authorLogin?.toLowerCase() !== login.toLowerCase()) continue;
    const marker = readTaskMarker(task.body);
    if (marker?.goal === goal && !members.has(marker.key))
      members.set(marker.key, task.id);
  }
  const prs = Object.values(state.subjects)
    .filter(
      (s) =>
        s.kind === 'pr' &&
        s.state !== 'closed' &&
        s.fields.foreign_head !== true,
    )
    .sort(
      (a, b) =>
        Number(a.state === 'landed') - Number(b.state === 'landed') ||
        Number(b.id) - Number(a.id),
    );
  function current(
    task: Pick<TaskNode, 'key' | 'title' | 'role' | 'size' | 'depends'>,
    issue = members.get(task.key),
  ): TaskNode {
    const previous = issue ? state.subjects['issue:' + issue] : undefined;
    const member = issue
      ? (issues.get('issue:' + issue) ?? previous)
      : undefined;
    const pr = issue
      ? prs.find((subject) => namesIssue(subject, issue, null))
      : undefined;
    return {
      ...task,
      issue: issue ?? null,
      pr: pr?.id ?? null,
      state: issue
        ? taskStatus(member, pr, liveClaim(previous, now, state) !== null)
        : 'planned',
    };
  }

  // A filed head is immutable. Keep its validated graph, refreshing just
  // the task status and PR links as issues close and pulls land.
  const saved = filedGraph(state.subjects['issue:' + goal]?.fields.goal_plan);
  if (
    filed &&
    saved &&
    saved.head === filed.head &&
    saved.steps.every((layer) =>
      layer.every((task) => task.issue && filed.issues.includes(task.issue)),
    )
  ) {
    return {
      ...saved,
      steps: saved.steps.map((layer) =>
        layer.map((task) => current(task, task.issue!)),
      ),
    };
  }
  const pulls = approval
    ? [approval.pull]
    : designPulls(deps.run, repo, goal, login).reverse();
  for (const pull of pulls) {
    const design = readDesign(deps, repo, pull, { merged: true, login });
    if (design.goal !== goal || !design.check) continue;
    if (filed && filed.head !== design.head)
      return {
        error: 'The design head has changed since the tasks were filed.',
      };
    const { tasks, errors } = design.check;
    if (errors.length) {
      const error = errors
        .slice(0, 10)
        .map((e) => `${design.plan}:${e.line}: ${e.message}`)
        .join('\n')
        .slice(0, 500);
      return { error: secretIn(error) ? 'Invalid plan' : error };
    }
    if (!tasks.length) continue;
    if (filed?.head === design.head)
      tasks.forEach((task, index) => {
        const id = filed.issues[index];
        if (id) members.set(task.key, id);
      });
    if (
      tasks.some(
        (t) => secretIn(t.title) || secretIn(t.key) || secretIn(t.role),
      )
    )
      return { error: 'A task title contains sensitive text.' };
    const { critical, layers } = planLayers(tasks);
    const steps = layers.map((layer) =>
      layer.map(({ key, title, role, size, depends }) =>
        current({ key, title, role, size, depends }),
      ),
    );
    return {
      pull,
      head: design.head,
      filed: filed?.head === design.head,
      critical,
      steps,
    };
  }
  return null;
}
