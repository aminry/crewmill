// What goal mode records on GitHub, and how it reads it back
// (docs/plans/easy-setup-and-runtimes.md, "Goal mode"): the owner's approval
// of a design head and the filed record, each a comment on the goal issue,
// and the marker each filed task issue carries. Every record ends with one
// HTML comment line that names exactly what it records, so a reader takes
// nothing else from the comment's text.
//
// It imports nothing heavy, so the backlog collector and close-tasks can read
// the records without loading the plan checker.
import { json, type Runner } from '../runner.ts';

/** The label a goal issue carries; it has no role label, so no builder takes it. */
export const GOAL_LABEL = 'goal';

const SHA = '[0-9a-f]{40}';
const NUMBER = '[1-9]\\d{0,6}';
const ASK = '[a-z0-9][a-z0-9-]{0,63}';
const ISSUE_ID = new RegExp(`^${NUMBER}$`);
export function isFiledTaskId(value: unknown): value is string {
  return typeof value === 'string' && ISSUE_ID.test(value);
}

const KEY = '[a-z][a-z0-9-]{0,39}';

/** Who approved: the owner's shell, or the owner's passkey answer to an ask on the dashboard. */
export type ApprovalVia = { kind: 'shell' } | { kind: 'ask'; ask: string };

/** An approval of a design pull request's exact head, as the goal issue records it. */
export interface Approval {
  pull: number;
  head: string;
  via: ApprovalVia;
}

/** The filed record: the design head the tasks were filed from, and their issues. */
export interface FiledRecord {
  head: string;
  issues: string[];
}

const APPROVAL = new RegExp(
  `^<!-- crewmill-goal-approval: v1 pr=(${NUMBER}) head=(${SHA}) via=(shell|ask:${ASK}) -->$`,
  'm',
);
const FILED = new RegExp(
  `^<!-- crewmill-goal-filed: v1 head=(${SHA}) issues=(${NUMBER}(?:,${NUMBER}){0,99}) -->$`,
  'm',
);
const TASK = new RegExp(
  `^<!-- crewmill-goal-task: v1 goal=(${NUMBER}) key=(${KEY}) -->$`,
);

export function approvalMarker(approval: Approval): string {
  const via =
    approval.via.kind === 'shell' ? 'shell' : `ask:${approval.via.ask}`;
  return `<!-- crewmill-goal-approval: v1 pr=${approval.pull} head=${approval.head} via=${via} -->`;
}

/** The approval a comment records, or null. */
export function readApproval(body: string): Approval | null {
  const match = APPROVAL.exec(body.replace(/\r\n?/g, '\n'));
  if (!match) return null;
  const via = match[3]!;
  return {
    pull: Number(match[1]),
    head: match[2]!,
    via:
      via === 'shell'
        ? { kind: 'shell' }
        : { kind: 'ask', ask: via.slice('ask:'.length) },
  };
}

export function filedMarker(record: FiledRecord): string {
  return `<!-- crewmill-goal-filed: v1 head=${record.head} issues=${record.issues.join(',')} -->`;
}

/** The filed record a comment holds, or null. */
export function readFiled(body: string): FiledRecord | null {
  const match = FILED.exec(body.replace(/\r\n?/g, '\n'));
  return match ? { head: match[1]!, issues: match[2]!.split(',') } : null;
}

/** The marker a filed task issue's body starts with. */
export function taskMarker(goal: string, key: string): string {
  return `<!-- crewmill-goal-task: v1 goal=${goal} key=${key} -->`;
}

/**
 * The goal and key a task issue's body names on its first line, or null: a
 * body that quotes another task's marker further down is not that task.
 */
export function readTaskMarker(
  body: string | null | undefined,
): { goal: string; key: string } | null {
  const match = TASK.exec((body ?? '').split(/\r?\n/, 1)[0]!);
  return match ? { goal: match[1]!, key: match[2]! } : null;
}

/** A comment on a goal issue, in order, as a reader of the records sees it. */
export interface RecordComment {
  body: string;
  authorLogin?: string;
  createdAt?: string;
}

/** What a goal issue's comments record: its approvals, newest last, and its newest filed record. */
export interface GoalRecords {
  approvals: (Approval & { at: string | null })[];
  filed: FiledRecord | null;
}

/**
 * The records on a goal issue. Only comments posted with the factory's own
 * login count, since the factory posts them with it: GitHub's author
 * association cannot say so, as the owner's login is a `MEMBER`, not the
 * `OWNER`, of a repository an organization owns.
 */
export function goalRecords(
  comments: readonly RecordComment[],
  login: string,
): GoalRecords {
  const records: GoalRecords = { approvals: [], filed: null };
  for (const comment of comments) {
    if (comment.authorLogin?.toLowerCase() !== login.toLowerCase()) continue;
    const approval = readApproval(comment.body);
    if (approval)
      records.approvals.push({ ...approval, at: comment.createdAt ?? null });
    const filed = readFiled(comment.body);
    if (filed) records.filed = filed;
  }
  return records;
}

/** The GitHub login the factory posts with: the one `gh` is signed in as. */
export function factoryLogin(run: Runner): string {
  const { login } = json<{ login?: unknown }>(run, 'gh', ['api', 'user']);
  if (typeof login !== 'string' || !/^[A-Za-z0-9-]{1,39}$/.test(login))
    throw new Error('the GitHub login gh is signed in as could not be read');
  return login;
}
