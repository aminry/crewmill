// A main-red or train-priority issue that fresh dispatch
// still skips after 15 minutes reaches the lead once as `ESCALATE:`, naming
// why (issue 505). It reads collected state only: no GitHub call.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { escalate } from './escalate.ts';
import type { FactoryState } from './fold.ts';
import type { Paths } from './log.ts';
import { writePrivate } from './seat-state.ts';
import { priorityContext, priorityStartProblem } from './task-runner.ts';

/** How long dispatch may skip a priority issue before the lead hears. */
export const PRIORITY_SKIP_MS = 15 * 60_000;

const ISSUE = /^[1-9]\d{0,6}$/;
const CAUSE = /^[a-z][a-z-]{0,15}$/;

interface Skip {
  cause: string;
  since: string;
}

const file = (paths: Paths) => join(paths.root, 'priority-skips.json');

function load(paths: Paths): Record<string, Skip> {
  if (!existsSync(file(paths))) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file(paths), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return {};
    // A bad entry is dropped; the next pass sees its issue again.
    return Object.fromEntries(
      Object.entries(parsed as Record<string, Partial<Skip>>).filter(
        ([id, skip]) =>
          ISSUE.test(id) &&
          typeof skip?.cause === 'string' &&
          CAUSE.test(skip.cause) &&
          typeof skip.since === 'string' &&
          Number.isFinite(Date.parse(skip.since)),
      ),
    ) as Record<string, Skip>;
  } catch {
    return {};
  }
}

const kinds = (fields: FactoryState['subjects'][string]['fields']) =>
  [
    fields.main_red === true ? 'main-red' : null,
    fields.train_priority === true ? 'train-priority' : null,
  ]
    .filter(Boolean)
    .join(', ');

const DECIDE: Record<string, string> = {
  role: 'relabel it with a builder role or close it',
  'no-role': 'add a builder role label or close it',
  backlog: 'put it back on the backlog or close it',
  bundle: 'free the bundle member or split the issue',
  depends: 'finish or drop its plan dependencies',
  waits: 'land or drop what it waits for, or remove the wait',
  waves: 'set task.startWaves to allow starts again',
  paused: 'wait for main to go green or clear the main health pause',
  slot: 'check its role, area and needs labels against the builder seats',
};

/**
 * Track the priority issues dispatch skips and raise one escalation per issue
 * and cause once it has been skipped for PRIORITY_SKIP_MS. Returns the issues
 * raised this pass.
 */
export function raisePrioritySkips(
  paths: Paths,
  state: FactoryState,
  now: Date,
): string[] {
  const before = load(paths);
  const next: Record<string, Skip> = {};
  const raised: string[] = [];
  const context = priorityContext(state, now);
  for (const issue of Object.values(state.subjects)) {
    if (issue.kind !== 'issue' || !ISSUE.test(issue.id)) continue;
    const problem = priorityStartProblem(state, issue, now, context);
    if (!problem || !CAUSE.test(problem.cause)) continue;
    const prior = before[issue.id];
    const since =
      prior?.cause === problem.cause && Date.parse(prior.since) <= now.getTime()
        ? prior.since
        : now.toISOString();
    next[issue.id] = { cause: problem.cause, since };
    const minutes = Math.floor((now.getTime() - Date.parse(since)) / 60_000);
    if (now.getTime() - Date.parse(since) < PRIORITY_SKIP_MS) continue;
    if (
      escalate(
        paths,
        `priority-issue:${issue.id}:${problem.cause}`,
        {
          what: `priority issue #${issue.id} (${kinds(issue.fields)}) is not dispatched`,
          evidence: `${problem.why}, for ${minutes} min`,
          tried:
            'dispatch starts a priority issue whatever its wave, and every other gate still applies',
          decide: DECIDE[problem.cause] ?? 'unblock it or close it',
        },
        now,
      )
    )
      raised.push(issue.id);
  }
  if (JSON.stringify(next) !== JSON.stringify(before))
    writePrivate(file(paths), JSON.stringify(next));
  return raised;
}
