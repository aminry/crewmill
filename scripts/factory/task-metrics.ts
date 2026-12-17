import type { FactoryState } from './fold.ts';
import { elapsedTime, type TaskCost } from './task-runner.ts';

/** Work finished in the window divided by distinct product issues closed in it. */
export function perClosedIssueLines(
  tasks: readonly TaskCost[],
  state: FactoryState,
  from: number,
  until: number,
): string[] {
  const recent = tasks.filter(
    ({ issue, at }) =>
      issue !== null && Date.parse(at) >= from && Date.parse(at) < until,
  );
  return [true, false].map((bundled) => {
    const cohort = recent.filter(
      (task) => (task.bundleMembers !== undefined) === bundled,
    );
    const closed = new Set<string>();
    let priced = 0;
    let partial = 0;
    let timed = 0;
    let cost = 0;
    let elapsed = 0;
    for (const task of cohort) {
      const started =
        task.elapsedMs === undefined
          ? from
          : Date.parse(task.at) - task.elapsedMs;
      for (const id of task.bundleMembers ?? [task.issue!]) {
        const issue = state.subjects[`issue:${id}`];
        if (
          issue?.state !== 'closed' ||
          (bundled && issue.fields.issue_parent !== task.issue) ||
          (!bundled &&
            (issue.fields.bundle === true ||
              state.subjects[`issue:${String(issue.fields.issue_parent)}`]
                ?.fields.bundle === true))
        )
          continue;
        const when = Date.parse(
          String(issue.fields.issue_closed_at ?? issue.since ?? ''),
        );
        if (when >= Math.max(from, started) && when < until) closed.add(id);
      }
      if (task.cost !== null && task.cost > 0) {
        priced++;
        if (task.unpricedRequests) partial++;
        cost += task.cost;
      }
      if (task.elapsedMs !== undefined) {
        timed++;
        elapsed += task.elapsedMs;
      }
    }
    const count = closed.size;
    const dollars =
      count && priced ? `$${(cost / count).toFixed(2)}` : 'unknown';
    const wallTime =
      count && timed ? elapsedTime(Math.round(elapsed / count)) : 'unknown';
    const coverage = partial ? `, ${partial} partially priced` : '';
    return `${bundled ? 'Bundled' : 'Unbundled'}: ${count} closed issue${count === 1 ? '' : 's'}, ${dollars} cost and ${wallTime} session wall time per closed issue (${cohort.length} finished sessions, ${priced} priced${coverage}, ${timed} timed)`;
  });
}
