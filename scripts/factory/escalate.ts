// One way for any factory pass to tell the lead about something it cannot
// handle itself (owner, 2026-12-22, issue 505): `ESCALATE: <what>, <evidence>,
// <what was tried>, <what the lead should decide>`. A pass raises a cause by
// key each time it still sees it; the watch tick turns the raised causes into
// `escalate` lines, which the notifier sends to the lead once per key and
// again only while the cause stays raised past the route's long limit. A
// cause not raised again for STALE_MS is dropped, so it stops.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withLock } from './lock.ts';
import type { Paths } from './log.ts';
import { secretIn } from './schema.ts';
import { writePrivate } from './seat-state.ts';

export interface Escalation {
  /** What the factory could not handle. */
  what: string;
  /** What it saw. */
  evidence: string;
  /** What it already tried. */
  tried: string;
  /** What the lead should decide. */
  decide: string;
}

interface Raised extends Escalation {
  /** When the cause was first raised, ISO. */
  since: string;
  /** When a pass last raised it, ISO. */
  seen: string;
}

/** A cause no pass has raised for this long is gone. */
export const STALE_MS = 30 * 60_000;
const KEY = /^[a-z0-9][a-z0-9:._-]{0,79}$/;
const MAX_FIELD = 300;
const MAX_CAUSES = 100;

const file = (paths: Paths) => join(paths.root, 'escalations.json');

function load(paths: Paths): Record<string, Raised> {
  if (!existsSync(file(paths))) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file(paths), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, Raised>)
      : {};
  } catch {
    // A damaged file loses only the raised causes; the passes raise them again.
    return {};
  }
}

/** A field as one safe line: no line breaks, no secret-shaped text, bounded. */
function clean(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const flat = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  if (secretIn(flat)) return '(withheld: it looked like a secret)';
  const points = Array.from(flat);
  return points.length > MAX_FIELD
    ? `${points.slice(0, MAX_FIELD - 1).join('')}…`
    : flat;
}

const FIELDS = ['what', 'evidence', 'tried', 'decide'] as const;

/**
 * Raise (or keep raised) a cause the lead must look at. `key` names the cause,
 * so the same cause is one escalation however many passes raise it. Returns
 * false for an invalid key.
 */
export function escalate(
  paths: Paths,
  key: string,
  escalation: Escalation,
  now: Date,
): boolean {
  if (!KEY.test(key)) return false;
  const at = now.toISOString();
  withLock(join(paths.root, 'escalations.lock'), () => {
    const raised = load(paths);
    const fresh = (cause: Raised | undefined) =>
      cause !== undefined && now.getTime() - Date.parse(cause.seen) <= STALE_MS;
    const [what, evidence, tried, decide] = FIELDS.map(
      (field) => clean(escalation[field]) ?? '',
    ) as [string, string, string, string];
    raised[key] = {
      what,
      evidence,
      tried,
      decide,
      // A cause raised again after it went stale is a new one.
      since: fresh(raised[key]) ? raised[key]!.since : at,
      seen: at,
    };
    const kept = Object.entries(raised)
      .filter(([, cause]) => fresh(cause))
      .sort(([, a], [, b]) => b.seen.localeCompare(a.seen))
      .slice(0, MAX_CAUSES);
    writePrivate(file(paths), JSON.stringify(Object.fromEntries(kept)));
  });
  return true;
}

/** The causes still raised, as `escalate` watch lines, with their texts by subject. */
export function escalationLines(
  paths: Paths,
  now: Date,
): { lines: string[]; texts: Map<string, string> } {
  const lines: string[] = [];
  const texts = new Map<string, string>();
  for (const [key, cause] of Object.entries(load(paths))) {
    if (!cause || typeof cause !== 'object') continue;
    const seen = Date.parse(typeof cause.seen === 'string' ? cause.seen : '');
    const since = Date.parse(
      typeof cause.since === 'string' ? cause.since : '',
    );
    if (
      !KEY.test(key) ||
      !Number.isFinite(seen) ||
      !Number.isFinite(since) ||
      now.getTime() - seen > STALE_MS
    )
      continue;
    // The file is the factory's own, but an older or hand-edited entry is
    // cleaned again, and one missing a part is skipped.
    const [what, evidence, tried, decide] = FIELDS.map((field) =>
      clean(cause[field]),
    );
    if (what == null || evidence == null || tried == null || decide == null)
      continue;
    const subject = `esc:${key}`;
    const minutes = Math.max(0, Math.round((now.getTime() - since) / 60_000));
    lines.push(`ACTION escalate ${subject} raised ${minutes}`);
    texts.set(
      subject,
      `${what}, ${evidence}, tried: ${tried}, decide: ${decide}`,
    );
  }
  return { lines, texts };
}
