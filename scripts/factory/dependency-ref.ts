import { isBuilderRole } from './builders.ts';
import type { SubjectState } from './fold.ts';
import { FACTORY, PRODUCT } from './project.ts';

/** Only these repositories and identifiers can reach the watcher's GitHub calls. */
export function dependencyRef(value: unknown) {
  const match =
    typeof value === 'string'
      ? /^(issue|pr|factory-pr):([1-9]\d{0,6})$/.exec(value)
      : null;
  if (!match) return;
  const kind = match[1]!;
  const number = match[2]!;
  const repo = kind === 'factory-pr' ? FACTORY.repo : PRODUCT.repo;
  return { kind, number, repo };
}

/**
 * The refs an issue's wait names: one string (the single-wait form a wait
 * always had before) or a list, each a valid ref, none the issue itself and
 * none twice. Anything else is no wait.
 */
export function waitKeys(value: unknown, issue: string): string[] | undefined {
  const keys =
    typeof value === 'string'
      ? [value]
      : Array.isArray(value) && value.length > 0
        ? value
        : undefined;
  if (
    !keys ||
    keys.some(
      (key) =>
        typeof key !== 'string' ||
        !dependencyRef(key) ||
        key === `issue:${issue}`,
    ) ||
    new Set(keys).size !== keys.length
  )
    return;
  return keys as string[];
}

export function dependencyWait(issue: SubjectState | undefined) {
  if (issue?.kind !== 'issue' || issue.state !== 'open') return;
  const { waiting_on, waiting_role, waiting_resume_pr, claimed_by } =
    issue.fields;
  // A released wait (no claim) holds the issue until its dependencies end; a
  // claim by another role ends the wait (fold.ts).
  if (
    typeof waiting_role !== 'string' ||
    !isBuilderRole(waiting_role) ||
    (claimed_by !== undefined &&
      (typeof claimed_by !== 'string' ||
        !claimed_by.startsWith(`${waiting_role}:`)))
  )
    return;
  const keys = waitKeys(waiting_on, issue.id);
  const resume = dependencyRef(waiting_resume_pr);
  if (
    !keys ||
    (waiting_resume_pr !== undefined && (!resume || resume.kind === 'issue'))
  )
    return;
  return {
    role: waiting_role,
    /** Every ref the issue waits on, in the order they were registered. */
    refs: keys.map((key) => ({ key, dependency: dependencyRef(key)! })),
    /** The refs as one label, for log lines and change checks. */
    key: keys.join(', '),
    resume,
    released: claimed_by === undefined,
  };
}

/** The line `next`, a refused `claim` and the recycle `waiting:` log show for an issue held by a dependency wait. */
export function dependencyWaitLine(issue: SubjectState): string | null {
  const wait = dependencyWait(issue);
  return wait
    ? `issue ${issue.id} waits for ${wait.key} (a dependency wait of ${wait.role}${wait.released ? ', released' : ''}: ${wait.role} can claim it with \`crewmill-task claim ${issue.id}\` and cancel it with \`crewmill-task wait clear\`)`
    : null;
}

/** How a wait's refs are stored: one ref as the single-wait string, more as a list. */
export const storedWait = (keys: readonly string[]) =>
  keys.length === 1 ? keys[0]! : [...keys];

/** Whether `next` keeps some, not all, of the refs of the wait `held`. */
export function narrowsWait(held: unknown, next: unknown, issue: string) {
  const before = waitKeys(held, issue);
  const after = waitKeys(next, issue);
  return (
    !!before &&
    !!after &&
    after.length < before.length &&
    after.every((key) => before.includes(key))
  );
}

export const clearWait = {
  waiting_on: null,
  waiting_role: null,
  waiting_resume_pr: null,
};
