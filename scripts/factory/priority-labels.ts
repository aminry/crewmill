// The labels that make a product pull request priority wherever the factory
// chooses an order or a deadline (issue 505, items 7 and 8): the train-priority
// label, and the project's merge queue priority label when it declares one
// (`labels.queuePriority`), which a person or pr-priority.ts sets.
import { PRODUCT } from './project.ts';

/** Whether a pull request's labels make it priority. */
export function priorityLabelled(labels: readonly unknown[]): boolean {
  const queue = PRODUCT.labels.queuePriority;
  return (
    labels.includes(PRODUCT.labels.trainPriority) ||
    (queue !== undefined && labels.includes(queue))
  );
}

/** Priority, or release-critical, which ranks above it. */
export const priorityPull = (labels: readonly unknown[]) =>
  priorityLabelled(labels) || labels.includes(PRODUCT.labels.releaseCritical);

/**
 * The longest any state of a priority pull request waits before the factory
 * acts on it (issue 505, item 8).
 */
export const PRIORITY_CEILING_MIN = 20;

/** A state's limit in minutes for a pull request with these labels. */
export const limitFor = (labels: readonly unknown[], normalMin: number) =>
  priorityPull(labels) ? Math.min(normalMin, PRIORITY_CEILING_MIN) : normalMin;
