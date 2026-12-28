// The red and non-CI reports both use the PR's validated live owning seat.
// A failed send is retried. An absent seat or repeated dequeue goes to the desk.
import {
  MERGE_BOT,
  queueEntryOf,
  type IssueComment,
} from './mergify-landed.ts';
import { BUILDER_ROLES, ROLE_NAMES } from './send.ts';
import type { Role } from './product.ts';

export type QueueNotify = (role: string, message: string) => boolean | 'absent';

export function repeatedlyDequeued(
  comments: IssueComment[],
  factoryDrops?: ReadonlySet<string>,
): boolean {
  const drops = new Set<number>();
  for (const comment of comments) {
    if (comment.author !== MERGE_BOT) continue;
    const entry = queueEntryOf(comment.body);
    if (
      entry?.state !== 'dequeued' ||
      factoryDrops?.has(String(entry.queued_at))
    )
      continue;
    const left = Date.parse(String(entry.left_at));
    if (Number.isFinite(left)) drops.add(left);
  }
  return drops.size >= 2;
}

export function queueOwners(owners: readonly string[]): string[] {
  return [...new Set(owners)].filter((role) =>
    BUILDER_ROLES.has(
      Object.hasOwn(ROLE_NAMES, role) ? ROLE_NAMES[role]! : (role as Role),
    ),
  );
}

/** Receipts are per pull request and role so a retry never wakes a successful recipient again. */
export function notifyDequeue(
  notify: QueueNotify,
  owners: readonly string[],
  repeated: boolean,
  message: string,
  receipts: string[],
): string[] {
  const builders = queueOwners(owners);
  let absent = !builders.length;
  const failed: string[] = [];
  for (const role of builders) {
    if (receipts.includes(role)) continue;
    const result = notify(role, message);
    if (result === true) receipts.push(role);
    else if (result === 'absent') absent = true;
    else failed.push(role);
  }
  if ((absent || repeated) && !receipts.includes('lead')) {
    const reason = repeated ? 'Repeated dequeue' : 'No live PR owner';
    if (notify('lead', `INCIDENT ${reason}: ${message}`) === true)
      receipts.push('lead');
    else failed.push('lead');
  }
  return failed;
}
