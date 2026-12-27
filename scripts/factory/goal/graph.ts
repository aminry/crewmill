import type { PlanTask } from './plan.ts';

export type Status =
  'done' | 'blocked' | 'running' | 'next' | 'waiting' | 'planned';

export type TaskNode = Pick<
  PlanTask,
  'key' | 'title' | 'role' | 'size' | 'depends'
> & {
  issue: string | null;
  pr: string | null;
  // An older snapshot can name a status the current dashboard does not know.
  state: string;
};
export interface GoalGraph {
  pull: number;
  head: string;
  filed: boolean;
  critical: string[];
  steps: TaskNode[][];
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

function isNode(task: unknown): task is TaskNode {
  return (
    record(task) &&
    typeof task.key === 'string' &&
    typeof task.title === 'string' &&
    typeof task.role === 'string' &&
    typeof task.size === 'string' &&
    typeof task.state === 'string' &&
    strings(task.depends) &&
    (task.pr === null || typeof task.pr === 'string') &&
    (task.issue === null || typeof task.issue === 'string')
  );
}

// An older or partial fold can contain a goal field without a usable graph.
export function isGoalGraph(value: unknown): value is GoalGraph {
  return (
    record(value) &&
    typeof value.head === 'string' &&
    typeof value.pull === 'number' &&
    typeof value.filed === 'boolean' &&
    strings(value.critical) &&
    Array.isArray(value.steps) &&
    value.steps.length === value.critical.length &&
    value.steps.length > 0 &&
    value.steps.every(
      (layer) =>
        Array.isArray(layer) && layer.length > 0 && layer.every(isNode),
    )
  );
}

export function filedGraph(value: unknown) {
  return isGoalGraph(value) && value.filed ? value : undefined;
}
