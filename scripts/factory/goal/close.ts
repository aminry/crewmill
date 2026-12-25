// A goal closes when its last task closes (docs/plans/easy-setup-and-runtimes.md,
// "Goal mode", step 6). `crewmill close-tasks` closes it: the backlog
// collector's state names the open goals whose tasks it has seen all closed,
// so a pass with none costs no GitHub call, and each such goal is read again
// from GitHub before it is closed.
import type { FactoryState, SubjectState } from '../fold.ts';
import type { TaskStore } from '../task-store/store.ts';
import { goalRecords, GOAL_LABEL } from './records.ts';

/** The most sub-issues of a goal read in one request (GitHub's page size). */
export const MAX_GOAL_MEMBERS = 100;

/**
 * The open goals the collector saw whose every known task (an issue with the
 * goal as its parent) is closed, lowest first.
 */
export function closableGoals(state: FactoryState): SubjectState[] {
  const subjects = Object.values(state.subjects);
  const members = new Map<string, SubjectState[]>();
  for (const subject of subjects) {
    const parent = subject.fields.issue_parent;
    if (subject.kind !== 'issue' || typeof parent !== 'string') continue;
    members.set(parent, [...(members.get(parent) ?? []), subject]);
  }
  return subjects
    .filter(
      (subject) =>
        subject.kind === 'issue' &&
        subject.state === 'open' &&
        subject.fields.goal === true &&
        (members.get(subject.id)?.length ?? 0) > 0 &&
        members.get(subject.id)!.every((member) => member.state === 'closed'),
    )
    .sort((a, b) => Number(a.id) - Number(b.id));
}

/** Whether a goal, read from the store now, is done: every task it filed and every sub-issue closed. */
export type GoalClosing =
  | { close: true; issues: string[] }
  | { close: false; why: string; failed?: true };

export function goalClosing(
  store: TaskStore,
  id: string,
  login: string,
): GoalClosing {
  const goal = store.get(id);
  if (!goal) return { close: false, why: 'it could not be read', failed: true };
  if (goal.state !== 'open' || !goal.labels.includes(GOAL_LABEL))
    return { close: false, why: 'it is no open goal' };
  let records;
  try {
    records = goalRecords(store.comments(id, { all: true }), login);
  } catch {
    return {
      close: false,
      why: 'its comments could not be read',
      failed: true,
    };
  }
  const approval = records.approvals.at(-1);
  if (!approval || records.filed?.head !== approval.head)
    return {
      close: false,
      why: 'the tasks of its approved design are not all filed',
    };
  const states = new Map<string, string>();
  if (goal.subTasks?.total) {
    const members = store.subTasks(goal, MAX_GOAL_MEMBERS);
    if (!members)
      return {
        close: false,
        why: 'its sub-issues could not be read',
        failed: true,
      };
    for (const member of members) states.set(member.id, member.state);
  }
  for (const issue of records.filed.issues)
    if (!states.has(issue)) {
      const task = store.get(issue);
      if (!task)
        return {
          close: false,
          why: `its task #${issue} could not be read`,
          failed: true,
        };
      states.set(issue, task.state);
    }
  const open = [...states].filter(([, state]) => state !== 'closed');
  if (open.length)
    return {
      close: false,
      why: `${open.map(([issue]) => `#${issue}`).join(', ')} still open`,
    };
  return {
    close: true,
    issues: [...states.keys()].sort((a, b) => Number(a) - Number(b)),
  };
}

export function goalClosingComment(issues: readonly string[]): string {
  return `The factory closed this goal because all its tasks are closed (${issues.map((issue) => `#${issue}`).join(', ')}).`;
}
