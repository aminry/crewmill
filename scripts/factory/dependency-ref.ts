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

export function dependencyWait(issue: SubjectState | undefined) {
  if (issue?.kind !== 'issue' || issue.state !== 'open') return;
  const { waiting_on, waiting_role, waiting_resume_pr, claimed_by } =
    issue.fields;
  if (
    typeof waiting_role !== 'string' ||
    !isBuilderRole(waiting_role) ||
    typeof claimed_by !== 'string' ||
    !claimed_by.startsWith(`${waiting_role}:`) ||
    typeof waiting_on !== 'string' ||
    waiting_on === `issue:${issue.id}`
  )
    return;
  const dependency = dependencyRef(waiting_on);
  const resume = dependencyRef(waiting_resume_pr);
  if (
    !dependency ||
    (waiting_resume_pr !== undefined && (!resume || resume.kind === 'issue'))
  )
    return;
  return { role: waiting_role, key: waiting_on, dependency, resume };
}

export const clearWait = {
  waiting_on: null,
  waiting_role: null,
  waiting_resume_pr: null,
};
