// Seat hand-off (issue 505, item 3 and item 2): an approved pull request that
// now conflicts with the base, or one with a current-head CHANGES verdict,
// whose owner is the lead's own session or which sits on a branch no builder
// slot names and no live session owns, goes to a builder seat of its issue's
// area after a deadline with no push. The seat adopts it through the recovery
// path (`recoverPull` records the hand-off, the task runner starts a session
// for the issue, `crewmill-task adopt` moves the owner markers), merges the
// base or fixes the findings, and asks the re-review; auto-queue lands it.
// The lead hears once when a seat takes it, and once per head when no seat
// does in time. One writer per branch: the hand-off is recorded only while
// the head is unchanged, and a push resets the clock.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { adoptableState, builderBranch } from './claims.ts';
import {
  belongsToProduct,
  type FactoryState,
  type SubjectState,
} from './fold.ts';
import type { Paths } from './log.ts';
import type { RecoverPull } from './pr-recovery.ts';
import {
  approvedConflict,
  handoffBranch,
  pullRecovery,
  sessionGone,
  type RecoveryNotice,
} from './pr-recovery-state.ts';
import { priorityPull } from './priority-labels.ts';
import { BUILDER_SEATS, PRODUCT, REVIEW_POLICY } from './project.ts';
import { spentRereview, sessionVerdicts } from './review-cap.ts';
import { currentHeadReviews } from './review-facts.ts';
import { pendingFoldIns } from './fold-in-hold.ts';
import { pendingFinalReviews, readAllReviews } from './review-request.ts';
import { writePrivate } from './seat-state.ts';
import { recordBatch } from './state.ts';
import { pullHeldByDecision } from './task-idle.ts';
import { issuesNamedBy } from './task-runner.ts';

/**
 * How long a case waits for a push before a seat gets it (issue 505's table).
 * The lead does not fix pull requests, so the lead's own wait only 10 minutes
 * whatever their priority. Ownerless ones wait by kind, shorter for a priority
 * or release-critical pull request.
 */
export const HANDOFF_WAIT_MS = {
  lead: 10 * 60_000,
  changes: { priority: 15 * 60_000, normal: 30 * 60_000 },
  conflict: { priority: 10 * 60_000, normal: 15 * 60_000 },
} as const;

const SHA = /^[0-9a-f]{40}$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

interface Handed {
  head: string;
  kind: 'conflict' | 'changes';
  /** The owner the pull request was handed from, null for none. */
  from: string | null;
  at: string;
  /** Whether the lead, as the owner, was told not to push (fold-in 2). */
  told?: boolean;
}

interface HandoffRecord {
  repository?: string;
  /** When each `<number>@<head>@<kind>` case was first seen. */
  seen: Record<string, string>;
  /** The recorded hand-offs, by pull request number. */
  handed: Record<string, Handed>;
  /** The `<number>@<head>` cases already escalated to the lead. */
  escalated: Record<string, string>;
}

const file = (paths: Paths) => join(paths.root, 'seat-handoff.json');

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const isMap = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** The entries of `value` whose key and time are valid; a bad entry is dropped, not the file. */
function times(value: unknown, key: RegExp): Record<string, string> {
  if (!isMap(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] =>
        key.test(entry[0]) &&
        typeof entry[1] === 'string' &&
        TIME.test(entry[1]),
    ),
  );
}

const validHanded = (number: string, one: unknown): one is Handed => {
  if (!/^[1-9]\d{0,6}$/.test(number) || !isMap(one)) return false;
  return (
    typeof one.head === 'string' &&
    SHA.test(one.head) &&
    (one.kind === 'conflict' || one.kind === 'changes') &&
    (one.from === null ||
      (typeof one.from === 'string' && UUID.test(one.from))) &&
    typeof one.at === 'string' &&
    TIME.test(one.at) &&
    (one.told === undefined || typeof one.told === 'boolean')
  );
};

/** null only for a file that is not JSON or not an object; a bad entry is dropped (G6 round 1). */
function readRecord(paths: Paths): HandoffRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file(paths), 'utf8'));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { seen: {}, handed: {}, escalated: {} }
      : null;
  }
  if (!isMap(raw)) return null;
  if (raw.repository && raw.repository !== PRODUCT.repo)
    return { seen: {}, handed: {}, escalated: {} };
  return {
    seen: times(raw.seen, /^[1-9]\d{0,6}@[0-9a-f]{40}@(?:conflict|changes)$/),
    escalated: times(raw.escalated, /^[1-9]\d{0,6}@[0-9a-f]{40}$/),
    handed: Object.fromEntries(
      Object.entries(isMap(raw.handed) ? raw.handed : {}).filter(
        (entry): entry is [string, Handed] => validHanded(entry[0], entry[1]),
      ),
    ),
  };
}

export interface HandoffDeps {
  paths: Paths;
  state: FactoryState;
  /** The roster's lead session. */
  lead: string | undefined;
  /** Paseo's listing this pass. */
  sessions: readonly { id: string; status: string }[];
  recover: RecoverPull;
  tellLead: (message: string) => boolean;
  now: Date;
  out: (line: string) => void;
  /** The review sessions' records, for the round limit (default: the project's files). */
  reviews?: () => ReturnType<typeof readAllReviews>;
}

const url = (number: string) =>
  `https://github.com/${PRODUCT.repo}/pull/${number}`;

const priority = (pr: SubjectState) =>
  priorityPull(Array.isArray(pr.fields.labels) ? pr.fields.labels : []);

/** The wait for a case of `kind` on `pr`, whose owner is `owner`. */
export function handoffWait(
  pr: SubjectState,
  kind: Handed['kind'],
  owner: string | null,
  lead: string | undefined,
): number {
  if (lead && owner === lead) return HANDOFF_WAIT_MS.lead;
  return HANDOFF_WAIT_MS[kind][priority(pr) ? 'priority' : 'normal'];
}

const action = (kind: Handed['kind']) =>
  kind === 'conflict' ? `merge ${PRODUCT.base}` : 'fix CHANGES';

interface Case {
  notice: RecoveryNotice;
  kind: Handed['kind'];
  /**
   * Issues whose lead handoff is the only thing holding an approved pull
   * request that needs no more than a base merge: the pass releases them.
   */
  release?: string[];
}

/** `state` with the desk's handoff holds of `issues` taken away. */
function withoutDeskHolds(
  state: FactoryState,
  issues: readonly string[],
): FactoryState {
  const subjects = { ...state.subjects };
  for (const id of issues) {
    const issue = subjects[`issue:${id}`];
    if (!issue) continue;
    const fields = { ...issue.fields };
    delete fields.desk_handoff;
    delete fields.desk_label_owned;
    subjects[`issue:${id}`] = { ...issue, fields };
  }
  return { ...state, subjects };
}

/**
 * The hand-off a pull request is due, if any: its notice, and why it is the
 * factory's to hand (the lead's own, or a branch no builder slot names). A
 * CHANGES verdict past the review policy's round limit is the lead's decision
 * (fold-in 3), as is a pull request held by a label or a recorded decision.
 * A CHANGES verdict waits while another gate still reviews the same head, so
 * the seat's push does not void a review in progress (G6 round 1). An
 * approved pull request that only needs the base merged is not held by a
 * lead handoff alone: the lead does not merge the base by hand, so the pass
 * releases that handoff for the merge (`release`); a recorded decision or an
 * open ask still holds it.
 */
function caseOf(
  deps: HandoffDeps,
  pr: SubjectState,
  rows: ReturnType<typeof readAllReviews>,
): Case | undefined {
  const { state, lead, sessions } = deps;
  if (!adoptableState(pr) || !pr.sha || !SHA.test(pr.sha)) return;
  const owner = typeof pr.fields.owner === 'string' ? pr.fields.owner : null;
  const branch = pr.fields.branch;
  const leadOwned = !!lead && owner === lead;
  const ownerLive =
    owner !== null &&
    sessions.some(({ id, status }) => id === owner && !sessionGone(status));
  const offBranch =
    !leadOwned && !builderBranch(branch) && handoffBranch(branch) && !ownerLive;
  if (!leadOwned && !offBranch) return;
  const issues = issuesNamedBy(pr).filter((id) => {
    const issue = state.subjects[`issue:${id}`];
    return (
      issue?.state === 'open' && typeof issue.fields.task_role === 'string'
    );
  });
  if (!issues.length) return;
  const reviews = currentHeadReviews(pr);
  const changes =
    reviews
      .filter(({ word }) => word === 'CHANGES')
      .filter(
        (one) =>
          !reviews.some(
            (later) =>
              later.reviewer === one.reviewer &&
              later.id > one.id &&
              later.word !== 'CHANGES',
          ),
      )
      .at(-1) ??
    // An approval that lists fold-in items waits for the owner's push
    // like a CHANGES verdict (fold-in-hold.ts).
    pendingFoldIns(reviews, pr.sha).at(-1);
  const number = Number(pr.id);
  if (pullHeldByDecision(PRODUCT.repo, number, new Set(issues), state)) {
    if (changes || !approvedConflict(pr)) return;
    const release = issues.filter(
      (id) =>
        typeof state.subjects[`issue:${id}`]?.fields.desk_handoff === 'string',
    );
    if (
      !release.length ||
      pullHeldByDecision(
        PRODUCT.repo,
        number,
        new Set(issues),
        withoutDeskHolds(state, issues),
      )
    )
      return;
    return { kind: 'conflict', notice: { kind: 'conflict' }, release };
  }
  if (changes) {
    const gate = changes.reviewer === 'G5' ? 'g5' : 'g6';
    if (
      spentRereview(
        sessionVerdicts(rows, PRODUCT.repo, number, gate),
        REVIEW_POLICY.maxRoundsFor(gate),
      ) ||
      pendingFinalReviews(rows, PRODUCT.repo, number, pr.sha).size > 0
    )
      return;
    return {
      kind: 'changes',
      notice: {
        kind: 'changes',
        reviewer: changes.reviewer,
        comment: changes.id,
        ...(changes.word === 'APPROVE' ? { foldIns: true as const } : {}),
      },
    };
  }
  if (approvedConflict(pr))
    return { kind: 'conflict', notice: { kind: 'conflict' } };
}

/**
 * Release the lead handoff on `issues` for a base merge of `pr`, only while
 * each still carries it. Returns the issues released, or null when the write
 * was refused or the lock was busy.
 */
function releaseHandoffs(
  deps: HandoffDeps,
  issues: readonly string[],
): string[] | null {
  try {
    const outcome = recordBatch(
      deps.paths,
      (state) => {
        const drafts = issues
          .filter(
            (id) =>
              state.subjects[`issue:${id}`]?.state === 'open' &&
              typeof state.subjects[`issue:${id}`]?.fields.desk_handoff ===
                'string',
          )
          .map((id) => ({
            by: 'collector:recycle',
            op: 'set' as const,
            subject: `issue:${id}`,
            fields: { desk_handoff: null },
          }));
        return drafts.length
          ? { drafts }
          : { skip: 'no lead handoff left to release' };
      },
      { now: () => deps.now },
    );
    return outcome.written
      ? outcome.events.map((event) => event.subject.slice('issue:'.length))
      : null;
  } catch {
    return null;
  }
}

const branchOf = (pr: SubjectState) =>
  typeof pr.fields.branch === 'string' ? pr.fields.branch : 'its branch';

/** One pass: record due hand-offs, tell the lead of taken and overdue ones. Returns whether the event log was written. */
export function handOffPulls(deps: HandoffDeps): boolean {
  const { paths, state, now, out } = deps;
  const record = readRecord(paths);
  if (!record) {
    out('seat-handoff: unreadable seat-handoff.json; nothing handed off');
    return false;
  }
  const before = JSON.stringify(record);
  // The pre-upgrade clocks have no slug. Keep a clock only if it can
  // belong to the current pull request, even when the head SHA was reused.
  if (!record.repository && state.inventory?.pr) {
    const local = (key: string, at: string) =>
      belongsToProduct(
        { subject: 'pr:' + key.split('@')[0], ts: at },
        state.inventory,
      );
    for (const [key, at] of Object.entries(record.seen))
      if (!local(key, at)) delete record.seen[key];
    for (const [key, at] of Object.entries(record.escalated))
      if (!local(key, at)) delete record.escalated[key];
    for (const [key, row] of Object.entries(record.handed))
      if (!local(key, row.at)) delete record.handed[key];
  }
  if (
    state.inventory?.pr ||
    (!Object.keys(record.handed).length &&
      !Object.keys(record.seen).length &&
      !Object.keys(record.escalated).length)
  )
    record.repository = PRODUCT.repo;
  const at = now.toISOString();
  const nowMs = now.getTime();
  let wrote = false;
  let rows: ReturnType<typeof readAllReviews> | undefined;
  // Only pull requests a seat may take are looked at, so only their history
  // is read: from the oldest of them on.
  const reviews = () =>
    (rows ??= deps.reviews
      ? deps.reviews()
      : readAllReviews(paths, {
          pulls: {
            repo: PRODUCT.repo,
            from: Math.min(
              ...Object.values(state.subjects)
                .filter(adoptableState)
                .map(({ id }) => Number(id))
                .filter(Number.isSafeInteger),
            ),
          },
        }));

  // The lead, as the owner, hears before the seat starts that a push takes
  // the pull request back (fold-in 2); retried until delivered.
  const tellOwner = (number: string, pr: SubjectState, handed: Handed) => {
    if (!deps.lead || handed.from !== deps.lead || handed.told) return;
    if (
      deps.tellLead(
        `${url(number)} at ${handed.head} goes to a builder seat of its area to ${action(handed.kind)}; do not push to ${branchOf(pr)}, a push takes it back.`,
      )
    )
      handed.told = true;
  };

  // Hand-offs already recorded: taken, dropped or overdue.
  for (const [number, handed] of Object.entries(record.handed)) {
    const pr = state.subjects[`pr:${number}`];
    if (!pr || pr.state === 'landed' || pr.state === 'closed') {
      delete record.handed[number];
      continue;
    }
    const owner = typeof pr.fields.owner === 'string' ? pr.fields.owner : null;
    const role = pr.fields.owner_role;
    if (
      owner !== handed.from &&
      typeof role === 'string' &&
      BUILDER_SEATS.some((seat) => seat.role === role)
    ) {
      if (
        deps.tellLead(
          `${url(number)} handed to ${role} to ${action(handed.kind)}; do not push to ${branchOf(pr)}.`,
        )
      )
        delete record.handed[number];
      continue;
    }
    // The owner pushed (a new head): the hand-off is void.
    if (pr.sha !== handed.head) {
      delete record.handed[number];
      continue;
    }
    tellOwner(number, pr, handed);
    const limit = handoffWait(pr, handed.kind, handed.from, deps.lead);
    const key = `${number}@${handed.head}`;
    if (nowMs - Date.parse(handed.at) < limit || record.escalated[key])
      continue;
    const issues = issuesNamedBy(pr).join(', #');
    if (
      deps.tellLead(
        `ESCALATE: ${url(number)} at ${handed.head} is still not taken, ${handed.kind === 'conflict' ? `approved and conflicting with ${PRODUCT.base}` : 'a CHANGES verdict is open'}, recorded for a builder seat on issue #${issues} ${Math.round((nowMs - Date.parse(handed.at)) / 60_000)} min ago and no seat of its area started, decide whether to ${action(handed.kind)} yourself, free a seat, or hold it.`,
      )
    )
      record.escalated[key] = at;
  }

  // New cases.
  const open = new Set<string>();
  for (const pr of Object.values(state.subjects)) {
    if (pr.kind !== 'pr' || record.handed[pr.id]) continue;
    const found = caseOf(deps, pr, reviews());
    if (!found) continue;
    const key = `${pr.id}@${pr.sha}@${found.kind}`;
    open.add(key);
    record.seen[key] ??= at;
    const owner = typeof pr.fields.owner === 'string' ? pr.fields.owner : null;
    const limit = handoffWait(pr, found.kind, owner, deps.lead);
    const waited = nowMs - Date.parse(record.seen[key]);
    if (waited < limit) continue;
    if (found.release) {
      // The lead handoff held it only for a base merge: release it, and the
      // next pass hands the pull request off once the desk's label is gone.
      const released = releaseHandoffs(deps, found.release);
      if (!released) {
        out(
          `seat-handoff: ${url(pr.id)} at ${pr.sha}: the lead handoff on issue #${found.release.join(', #')} could not be released`,
        );
        continue;
      }
      wrote = true;
      out(
        `seat-handoff: ${url(pr.id)} at ${pr.sha}: released the lead handoff on issue #${released.join(', #')} for a ${PRODUCT.base} merge`,
      );
      deps.tellLead(
        `Released the lead handoff on issue #${released.join(', #')}: ${url(pr.id)} was approved at ${pr.sha} and now only conflicts with ${PRODUCT.base}, so a builder seat merges ${PRODUCT.base} into it; the override covers that merge only, and the review gates re-check the new head. Record a DECISION on the issue if it must wait.`,
      );
      continue;
    }
    const recorded = pullRecovery(pr);
    const result = recorded?.handoff
      ? true
      : deps.recover({
          repo: PRODUCT.repo,
          number: Number(pr.id),
          head: pr.sha!,
          notice: found.notice,
          handoff: true,
        });
    if (result === null) {
      // The fresh read refused it (its markers, a decision on GitHub, a live
      // owner): no seat will take it, so the lead hears once per head
      // (G6 round 1).
      const escalation = `${pr.id}@${pr.sha}`;
      if (
        !record.escalated[escalation] &&
        deps.tellLead(
          `ESCALATE: ${url(pr.id)} at ${pr.sha}, ${found.kind === 'conflict' ? `approved and conflicting with ${PRODUCT.base}` : 'a CHANGES verdict is open'}, was due for a builder seat ${Math.round(waited / 60_000)} min ago but the factory cannot hand it over (its owner markers, a decision on GitHub or a live owner refuse it), decide whether to ${action(found.kind)} yourself, fix its markers, or hold it.`,
        )
      )
        record.escalated[escalation] = at;
      continue;
    }
    if (result !== true) continue;
    if (!recorded) wrote = true;
    const handed: Handed = { head: pr.sha!, kind: found.kind, from: owner, at };
    record.handed[pr.id] = handed;
    out(
      `seat-handoff: ${url(pr.id)} at ${pr.sha} recorded for a builder seat to ${action(found.kind)}`,
    );
    tellOwner(pr.id, pr, handed);
  }
  for (const key of Object.keys(record.seen))
    if (!open.has(key)) delete record.seen[key];
  for (const [key, when] of Object.entries(record.escalated))
    if (nowMs - Date.parse(when) > 7 * 24 * 60 * 60_000)
      delete record.escalated[key];
  if (JSON.stringify(record) !== before)
    writePrivate(file(paths), JSON.stringify(record));
  return wrote;
}
