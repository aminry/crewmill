// The lead's grants of one extra review round (issue 264). Past a gate's round
// limit (review-cap.ts) a builder sends the lead a DECISION:; the lead grants
// the round with `crewmill-task grant-round` (grant-round.ts) for one gate at
// one exact head, and the pull request's owner session spends it with its own
// `crewmill review --head <sha>`, self-check and all, so the lead need not run
// the request itself. A grant is spent by the one request that makes its row,
// under the review queue's lock, so a second request finds it spent.
//
// Grants live beside the review queue, in `review-round-grants.json`, and are
// read and written only while `review-sessions.lock` is held (withReviews);
// `crewmill review` also reads them without it, to decide a cap, and checks
// again under the lock before it spends one.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repositoryRows } from './repository-name.ts';
import type { Paths } from './log.ts';
import type { Reviewer } from './review-request.ts';
import { writePrivate } from './seat-state.ts';

const SHA = /^[0-9a-f]{40}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** The crewmill-task writer that granted it: `<role>:<first 8 hex of the session>`. */
const WRITER = /^[a-z][a-z0-9-]{0,31}:[0-9a-f]{8}$/;
const MAX_REASON_BYTES = 500;

/** A grant left unspent this long lapses, and any grant is dropped from the file after it. */
export const ROUND_GRANT_TTL_MS = 7 * 24 * 60 * 60_000;

export const GRANTS_FILE = 'review-round-grants.json';

export interface RoundGrant {
  id: string;
  repo: string;
  number: number;
  reviewer: Reviewer;
  head: string;
  /** Why the lead allowed the round: one line. */
  reason: string;
  /** The lead's crewmill-task writer, `lead:<8 hex>`. */
  by: string;
  grantedAt: string;
  /** The review request whose row spent it, and when. */
  spent?: { review: string; at: string };
}

/** What a review row records of the grant it spent. */
export type GrantUse = Pick<RoundGrant, 'id' | 'by' | 'reason'>;

/** A one-line, nonblank reason of at most 500 bytes. */
export const validGrantReason = (reason: unknown): reason is string =>
  typeof reason === 'string' &&
  reason.trim().length > 0 &&
  !/[\r\n]/.test(reason) &&
  Buffer.byteLength(reason) <= MAX_REASON_BYTES;

export const validGrantUse = (use: unknown): use is GrantUse => {
  if (!use || typeof use !== 'object' || Array.isArray(use)) return false;
  const { id, by, reason } = use as Record<string, unknown>;
  return (
    typeof id === 'string' &&
    UUID.test(id) &&
    typeof by === 'string' &&
    WRITER.test(by) &&
    validGrantReason(reason)
  );
};

const validTime = (time: unknown): time is string =>
  typeof time === 'string' && Number.isFinite(Date.parse(time));

function parseGrant(raw: unknown): RoundGrant | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const grant = raw as RoundGrant;
  if (
    !validGrantUse(grant) ||
    typeof grant.repo !== 'string' ||
    !/^[\w.-]+\/[\w.-]+$/.test(grant.repo) ||
    !Number.isSafeInteger(grant.number) ||
    grant.number < 1 ||
    (grant.reviewer !== 'g5' && grant.reviewer !== 'g6') ||
    typeof grant.head !== 'string' ||
    !SHA.test(grant.head) ||
    !validTime(grant.grantedAt) ||
    (grant.spent !== undefined &&
      (typeof grant.spent !== 'object' ||
        grant.spent === null ||
        typeof grant.spent.review !== 'string' ||
        !UUID.test(grant.spent.review) ||
        !validTime(grant.spent.at)))
  )
    return undefined;
  return grant;
}

const grantsFile = (paths: Pick<Paths, 'root'>) =>
  join(paths.root, GRANTS_FILE);

/** Every recorded grant; none when the file is absent. An unreadable file throws. */
export function readRoundGrants(paths: Pick<Paths, 'root'>): RoundGrant[] {
  const { rows, stored } = repositoryRows(
    paths,
    storedGrants(paths),
    (grant) => grant.grantedAt,
  );
  saveGrants.set(rows, stored);
  return rows;
}

// The lock holder must restore the names it read even if a boundary was
// collected while it was deciding a grant. The array carries no extra field.
const saveGrants = new WeakMap<
  readonly RoundGrant[],
  (grants: readonly RoundGrant[]) => RoundGrant[]
>();

function storedGrants(paths: Pick<Paths, 'root'>): RoundGrant[] {
  let contents: string;
  try {
    contents = readFileSync(grantsFile(paths), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const raw = JSON.parse(contents) as unknown;
  if (!Array.isArray(raw)) throw new Error('Unreadable review round grants');
  return raw.map((item) => {
    const grant = parseGrant(item);
    if (!grant) throw new Error('Unreadable review round grants');
    return grant;
  });
}

/** Write the grants, dropping those older than the lapse. Hold the review queue lock. */
export function writeRoundGrants(
  paths: Pick<Paths, 'root'>,
  grants: readonly RoundGrant[],
  now: Date,
): void {
  const restore = saveGrants.get(grants);
  const kept = (restore ? restore(grants) : grants).filter(
    (grant) => now.getTime() - Date.parse(grant.grantedAt) < ROUND_GRANT_TTL_MS,
  );
  writePrivate(grantsFile(paths), JSON.stringify(kept) + '\n');
}

export interface GrantTarget {
  repo: string;
  number: number;
  reviewer: Reviewer;
  head: string;
}

const grantFor = (grant: RoundGrant, target: GrantTarget) =>
  grant.repo.toLowerCase() === target.repo.toLowerCase() &&
  grant.number === target.number &&
  grant.reviewer === target.reviewer &&
  grant.head === target.head;

/** Whether a grant is neither spent nor lapsed. */
export const grantOpen = (grant: RoundGrant, now: Date) =>
  grant.spent === undefined &&
  now.getTime() - Date.parse(grant.grantedAt) < ROUND_GRANT_TTL_MS;

/** The open grant of one extra round for exactly this gate and head, the oldest first. */
export const openGrant = (
  grants: readonly RoundGrant[],
  target: GrantTarget,
  now: Date,
): RoundGrant | undefined =>
  grants.find((grant) => grantFor(grant, target) && grantOpen(grant, now));

/** A grant a request meant to spend was spent, or lapsed, before its row was made. */
export class RoundGrantGone extends Error {}

/**
 * Spend the grant for a new review row, with the review queue lock held: it
 * throws RoundGrantGone when the grant is no longer open, and the caller
 * makes no row.
 */
export function spendGrant(
  paths: Pick<Paths, 'root'>,
  id: string,
  review: string,
  now: Date,
): void {
  const grants = readRoundGrants(paths);
  const grant = grants.find((one) => one.id === id);
  if (!grant || !grantOpen(grant, now)) throw new RoundGrantGone(id);
  grant.spent = { review, at: now.toISOString() };
  writeRoundGrants(paths, grants, now);
}

/** How long `crewmill status` lists a spent grant. */
export const SPENT_GRANT_SHOWN_MS = 24 * 60 * 60_000;

const stamp = (time: string) => `${time.slice(0, 16)}Z`;

/**
 * The `crewmill status` lines: the open grants, and those spent in the last
 * day, oldest first. A file that does not read says so in one line.
 */
export function roundGrantLines(
  paths: Pick<Paths, 'root'>,
  now: Date,
): string[] {
  let grants: RoundGrant[];
  try {
    grants = readRoundGrants(paths);
  } catch {
    return [`Review round grants: ${GRANTS_FILE} does not read`];
  }
  const shown = grants.filter(
    (grant) =>
      grantOpen(grant, now) ||
      (grant.spent !== undefined &&
        now.getTime() - Date.parse(grant.spent.at) < SPENT_GRANT_SHOWN_MS),
  );
  if (!shown.length) return [];
  return [
    'Review round grants:',
    ...shown.map(
      (grant) =>
        `  ${grant.reviewer.toUpperCase()} ${grant.repo.slice(grant.repo.indexOf('/') + 1)}#${grant.number} at ${grant.head.slice(0, 12)}: granted by ${grant.by} ${stamp(grant.grantedAt)}, ${grant.spent ? `spent ${stamp(grant.spent.at)} by request ${grant.spent.review.slice(0, 8)}` : 'open for the owner session'}`,
    ),
  ];
}
