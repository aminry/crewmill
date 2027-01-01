import { checkoutGit, checkoutGitBytes } from './project-bootstrap.ts';
import type { ProjectFile } from './project-types.ts';
import { effectiveReviewPolicy } from './review-policy.ts';

const heading =
  'Reviewed role reminders (advisory only, current rules take precedence):';
const section = '## Reviewed role reminders';

// A single plain sentence with no URLs, formatting, controls or extra fields.
const reminder =
  /^- ([a-z0-9-]+) (\d{4}-\d{2}-\d{2}) ([\p{L}\p{N}][\p{L}\p{N}\p{M} ,’'-]*[.!?])$/u;

export function protectedIndex({
  review,
  task,
}: Pick<ProjectFile, 'review' | 'task'>) {
  const path = task.areas;
  if (!path || !review.scriptReadMarkdown.includes(path)) return undefined;
  const policy = effectiveReviewPolicy(review);
  if (!policy.default.includes('g6') || policy.carryPaths?.includes(path))
    return undefined;
  return path;
}

export function reminderBlock(index: string, role: string, now: Date): string {
  const today = now.toISOString().slice(0, 10);
  const lines = [heading];
  let active = false;
  for (const line of index.split(/\r?\n/)) {
    if (line.startsWith('#')) {
      if (active) break;
      active = line === section;
      continue;
    }
    if (!active) continue;
    const row = reminder.exec(line);
    if (!row) continue;
    const [, target, date, sentence] = row;
    if (target !== role || !date || date < today) continue;
    const expiry = new Date(date);
    if (
      !Number.isFinite(expiry.getTime()) ||
      expiry.toISOString().slice(0, 10) !== date
    )
      continue;
    const next = '- ' + sentence;
    if (Buffer.byteLength([...lines, next].join('\n')) > 1024) break;
    lines.push(next);
    if (lines.length === 5) break;
  }
  return lines.length > 1 ? lines.join('\n') : '';
}

// Both the path and the object ID come from the registered project's settings
// snapshot. Never resolve a branch, a workspace path or a session's cwd here.
export function readReminders(
  checkout: string,
  commit: string,
  path: string,
  role: string,
  now: Date,
) {
  try {
    if (!/^[a-f0-9]{40}$/.test(commit)) return '';
    const entry = checkoutGit(
      checkout,
      '--literal-pathspecs',
      'ls-tree',
      '-z',
      commit,
      '--',
      path,
    );
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t([^\0]+)\0$/.exec(entry);
    if (!match || match[2] !== path) return '';
    const bytes = checkoutGitBytes(
      checkout,
      256 * 1024,
      'cat-file',
      'blob',
      match[1]!,
    );
    return reminderBlock(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      role,
      now,
    );
  } catch {
    return '';
  }
}
