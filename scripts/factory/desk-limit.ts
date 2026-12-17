import { TASK_PROJECT } from './project.ts';

export const DESK_SUBJECT = `agent:${TASK_PROJECT.desk}`;

export interface DeskLimit {
  session: string;
  account: string;
  until: string;
  observedAt: string;
  movedTo?: string;
  movedAt?: string;
}

const isoTime = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value));

const accountName = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value);

/** A desk incident from the fold, with only bounded fields for status and alerts. */
export function deskLimit(state: {
  subjects?: Record<string, { fields?: Record<string, unknown> }>;
}): DeskLimit | null {
  const value = state.subjects?.[DESK_SUBJECT]?.fields?.desk_limit;
  if (typeof value !== 'object' || value === null) return null;
  const { session, account, until, observedAt, movedTo, movedAt } =
    value as Record<string, unknown>;
  if (
    typeof session !== 'string' ||
    !/^[0-9a-f]{8}$/.test(session) ||
    !accountName(account) ||
    !isoTime(until) ||
    !isoTime(observedAt)
  )
    return null;
  return accountName(movedTo) && isoTime(movedAt)
    ? { session, account, until, observedAt, movedTo, movedAt }
    : { session, account, until, observedAt };
}

export const deskLimitKey = (incident: DeskLimit) =>
  `desk-limit-${incident.session}-${incident.observedAt}`;

export function deskLimitStatus(incident: DeskLimit, now: Date): string | null {
  if (incident.movedAt && incident.movedTo) {
    if (now.getTime() - Date.parse(incident.movedAt) >= 24 * 60 * 60_000)
      return null;
    return `Desk: switched from ${incident.account} to ${incident.movedTo} at ${incident.movedAt} after a usage limit.`;
  }
  if (Date.parse(incident.until) <= now.getTime()) return null;
  return `Desk: stopped at the ${incident.account} usage limit until ${incident.until}.`;
}
