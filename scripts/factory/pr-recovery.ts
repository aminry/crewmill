import { admittedDrop } from './factory-merge.ts';
// Record actionable ownerless work before acknowledging its notice.
// The successor stamps the owner markers during adoption.
import { builderBranch, adoptableState, liveClaim, namedBy } from './claims.ts';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { BUILDER_SEATS } from './builders.ts';
import { taskStore } from './task-store/index.ts';
import { readTail, type Paths } from './log.ts';
import { LockBusyError, withLock } from './lock.ts';
import { receiptBook } from './repository-name.ts';
import type { FactoryState } from './fold.ts';
import { readOwnerMarkers, readOwnerPull } from './pr-owner-markers.ts';
import {
  FACTORY,
  OPS_HOOKS,
  PRODUCT,
  PROJECT,
  pullOfProject,
  sharedRepository,
} from './project.ts';
import {
  approvedConflict,
  handoffBranch,
  readRecovery,
  recoveryMessage,
  recoveryMatches,
  issueRecovery,
  liveOwnerHolds,
  pullRecovery,
  sessionGone,
  type PullRecovery,
  type RecoveryNotice,
} from './pr-recovery-state.ts';
import type { Runner } from './runner.ts';
import { current, recordBatch, type Draft } from './state.ts';
import { factoryNamesIssues, listedSessions } from './task-adopt.ts';
import {
  isHeldPull,
  pullHeldByDecision,
  pullLinkedIssues,
} from './task-idle.ts';
import { checksWait } from './check-request.ts';
import { checkNotice } from './resets/watch.ts';
import { queueRequested } from './queue-command.ts';
import { CHECK_REQUEST } from './project.ts';
import { currentHeadReviews, gatesApproved } from './review-facts.ts';
import { pendingFoldIns } from './fold-in-hold.ts';
import { draftReserved, runnerLossDrops } from './queue-requeue.ts';
import { readTestedMembers } from './mergify-hook.ts';
import { QueueRuleError } from './queue-members.ts';
import { writePrivate } from './seat-state.ts';
import { issueComments, ANNOUNCE_WITHIN_MIN } from './mergify-landed.ts';
import { areaRequeueReported, latestEntry } from './mergify-left.ts';
import { hasPendingQueueCommand } from './queue-command.ts';
import { issuesNamedBy } from './task-runner.ts';
import { eventProblem } from './schema.ts';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export interface RecoveryTarget {
  repo: string;
  number: number;
  head: string;
  notice: RecoveryNotice;
  /** Only the factory merge pass has a recorded admission of the exact head. */
  factoryAdmission?: true;
  /** A mover's longer wait, with fresh proof at recovery. Grants no owner privileges. */
  moverDequeue?: true;
  /** A hand-off from an owner that is not a builder (`PullRecovery.handoff`). */
  handoff?: true;
  /**
   * A hand-off from this live builder owner past its deadline
   * (`PullRecovery.takeover`): only with `handoff`, and only while the owner
   * marker still names `owner`.
   */
  takeover?: { owner: string };
}

/** null keeps normal delivery, true acknowledges recovery and false retries. */
export type RecoverPull = (target: RecoveryTarget) => boolean | null;

/** null is a failed read. undefined is a pull that cannot authorize recovery. */
function readTarget(
  run: Runner,
  {
    repo,
    number,
    head,
    handoff,
    notice,
    moverDequeue,
  }: Pick<
    RecoveryTarget,
    'repo' | 'number' | 'head' | 'handoff' | 'notice' | 'moverDequeue'
  >,
) {
  const pull = readOwnerPull(run, `repos/${repo}/pulls/${number}`);
  if (!pull) return null;
  const body = pull.body ?? '';
  if (
    (notice.kind === 'draft-red' && pull.draft !== true) ||
    (notice.kind === 'dequeue' &&
      moverDequeue &&
      (!pull.labels?.some((label) => label.name === 'dequeued') ||
        pull.draft !== false)) ||
    pull.number !== number ||
    pull.state !== 'open' ||
    pull.head?.sha !== head ||
    pull.head.repo?.full_name !== repo ||
    pull.base?.ref !== (repo === PRODUCT.repo ? PRODUCT.base : FACTORY.base) ||
    !(
      builderBranch(pull.head.ref) ||
      (handoff && handoffBranch(pull.head.ref))
    ) ||
    typeof body !== 'string' ||
    !Array.isArray(pull.labels) ||
    !pullOfProject(
      body,
      PROJECT.team,
      repo !== PRODUCT.repo || sharedRepository(),
    )
  )
    return;
  const markers = readOwnerMarkers(body);
  if (
    markers.malformed ||
    (markers.role !== undefined &&
      !BUILDER_SEATS.some(({ role }) => role === markers.role) &&
      !(handoff && markers.role === 'lead'))
  )
    return;
  return { pull: { ...pull, body, labels: pull.labels }, markers };
}

function alertsBook(paths: Paths, state: FactoryState) {
  return receiptBook(paths.root, state, 'unowned-pr-alerts');
}

function alerted(
  alerts: Record<string, string[]>,
  book: ReturnType<typeof alertsBook>,
  repo: string,
  number: number,
  head: string,
) {
  return Object.entries(alerts).some(([key, heads]) => {
    const [saved, id] = key.split('#');
    return (
      saved &&
      book.resolve(saved) === repo &&
      id === String(number) &&
      heads.includes(head)
    );
  });
}

function readAlerts(
  book: ReturnType<typeof alertsBook>,
): Record<string, string[]> | undefined {
  try {
    const saved = JSON.parse(readFileSync(book.source, 'utf8')) as Record<
      string,
      unknown
    >;
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    const entries = Object.entries(saved);
    if (
      !entries.every(
        ([, heads]) =>
          Array.isArray(heads) &&
          heads.every(
            (head) => typeof head === 'string' && /^[a-f0-9]{40}$/.test(head),
          ),
      )
    )
      return;
    if (book.seed)
      for (const [key] of entries) {
        const [repo] = key.split('#');
        if (!repo || !book.resolve(repo)) delete saved[key];
      }
    return saved as Record<string, string[]>;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : undefined;
  }
}

function requeueInFlight(
  paths: Paths,
  target: RecoveryTarget,
  comments: NonNullable<ReturnType<typeof issueComments>>,
  left: number,
) {
  // The stacked-draft pass may already have requeued this exact head while
  // Mergify's latest bot entry and collector still show the preceding drop.
  if (areaRequeueReported(comments, left, target.head)) return true;
  return hasPendingQueueCommand(paths.root, target.number, target.head, {
    since: left,
  });
}

/**
 * Rebuild the admission proof before warning and again before releasing the claim.
 * An unreadable source (undefined) leaves the claim for a retry.
 * Missing or disproved admission (null) refuses this hand-off.
 */
export function moverDrop(
  paths: Paths,
  run: Runner,
  target: RecoveryTarget,
  now: Date,
) {
  if (target.repo !== PRODUCT.repo || target.notice.kind !== 'dequeue')
    return null;
  const comments = issueComments(run, target.number);
  if (!comments) return;
  const latest = latestEntry(comments);
  if (latest && latest.state !== 'dequeued') return null;
  const receipt = admittedDrop(paths, target.number, target.head);
  if (receipt) {
    const left = Date.parse(receipt.at);
    const since = Date.parse(receipt.admittedAt);
    if (
      !Number.isFinite(since) ||
      !Number.isFinite(left) ||
      since > left ||
      left > now.getTime() ||
      requeueInFlight(paths, target, comments, since)
    )
      return null;
    return { since, reason: receipt.reason, comments };
  }
  if (!latest) return null;
  const verified = verifiedProductDequeue(paths, run, target, now, comments);
  if (verified === undefined) return;
  if (!verified) return null;
  return {
    since: Date.parse(latest.queued_at ?? ''),
    reason: latest.dequeue_reason?.code,
    comments,
  };
}

/**
 * The product's Mergify status has no head SHA. Match its latest dequeue
 * to a collector observation of this exact head before admission and of the
 * same head queued during that entry. A new head resets the proof, even if
 * its labels still name an older queue entry.
 */
function verifiedProductDequeue(
  paths: Paths,
  run: Runner,
  target: RecoveryTarget,
  now: Date,
  comments = issueComments(run, target.number),
): boolean | undefined {
  if (!comments) return;
  const entry = latestEntry(comments);
  if (entry?.state !== 'dequeued') return false;
  const since = Date.parse(entry.queued_at ?? '');
  const left = Date.parse(entry.left_at ?? '');
  if (
    !Number.isFinite(since) ||
    !Number.isFinite(left) ||
    since > left ||
    left > now.getTime() ||
    // A mover deadline can outlast the original announcement window.
    // It still requires the latest entry and the exact head on both sides.
    (!target.moverDequeue &&
      now.getTime() - left > ANNOUNCE_WITHIN_MIN * 60_000)
  )
    return false;
  try {
    if (
      runnerLossDrops(
        paths.root,
        target.number,
        target.head,
        current(paths).boundary?.recorded,
      ).has(String(entry.queued_at)) ||
      requeueInFlight(paths, target, comments, left)
    )
      return false;
  } catch {
    return;
  }
  let head: string | undefined;
  let seenAt = Infinity;
  let queued = false;
  try {
    // A bounded recent log tail is sufficient to prove a recent queue entry.
    // If its admission is older than the retained tail, leave normal delivery in place.
    const size = statSync(paths.log).size;
    for (const { text } of readTail(paths, Math.max(0, size - 8 * 1024 * 1024))
      .lines) {
      if (!text.includes(`"subject":"pr:${target.number}"`)) continue;
      let event;
      try {
        event = JSON.parse(text);
      } catch {
        continue;
      }
      if (
        event.subject !== `pr:${target.number}` ||
        event.by !== 'collector:github' ||
        event.op !== 'set' ||
        eventProblem(event, true)
      )
        continue;
      const at = Date.parse(event.ts);
      if (!Number.isFinite(at)) continue;
      if (typeof event.sha === 'string' && event.sha !== head) {
        head = event.sha;
        seenAt = at;
        queued = false;
      }
      if (
        head === target.head &&
        seenAt <= since &&
        at >= since &&
        at <= left &&
        Array.isArray(event.fields?.labels) &&
        event.fields.labels.includes('queued')
      )
        queued = true;
    }
  } catch {
    return;
  }
  return head === target.head && queued;
}

/** Recover missed notices from the collector's current-head observations. */
export function recoverObservedPulls(
  paths: Paths,
  state: FactoryState,
  sessions: readonly { id: string; status: string }[],
  recover: RecoverPull,
  now = new Date(),
  settings = CHECK_REQUEST,
): boolean {
  const book = alertsBook(paths, state);
  const alerts = readAlerts(book);
  let wrote = false;
  let attempts = 0;
  const pulls = Object.values(state.subjects)
    .filter((pr) => adoptableState(pr) && builderBranch(pr.fields.branch))
    .map((pr) => ({
      pr,
      changes:
        currentHeadReviews(pr).find(({ word }) => word === 'CHANGES') ??
        pendingFoldIns(currentHeadReviews(pr), pr.sha ?? '')[0],
    }))
    // Current-head verdicts already have provenance. Stale dequeue labels
    // cannot consume the bounded scan ahead of them on every tick.
    .sort(
      (a, b) =>
        Number(!!b.changes) - Number(!!a.changes) ||
        (b.pr.prActivity?.at ?? b.pr.updated ?? '').localeCompare(
          a.pr.prActivity?.at ?? a.pr.updated ?? '',
        ),
    );
  for (const { pr, changes } of pulls) {
    if (
      !pr.sha ||
      typeof pr.fields.owner !== 'string' ||
      (sharedRepository() && typeof pr.fields.owner_role !== 'string') ||
      sessions.some(
        ({ id, status }) => id === pr.fields.owner && !sessionGone(status),
      ) ||
      pullRecovery(pr) ||
      (alerts && alerted(alerts, book, PRODUCT.repo, Number(pr.id), pr.sha))
    )
      continue;
    const dequeued =
      Array.isArray(pr.fields.labels) && pr.fields.labels.includes('dequeued');
    let notice: RecoveryNotice | undefined = changes
      ? {
          kind: 'changes',
          reviewer: changes.reviewer,
          comment: changes.id,
          ...(changes.word === 'APPROVE' ? { foldIns: true as const } : {}),
        }
      : dequeued
        ? { kind: 'dequeue' }
        : approvedConflict(pr)
          ? { kind: 'conflict' }
          : undefined;
    if (!notice) {
      const at = now.getTime();
      const checks = checkNotice(pr, at, checksWait(pr, at, settings));
      if (!checks) continue;
      if (!gatesApproved(pr)) {
        try {
          if (!queueRequested(paths.root, Number(pr.id), pr.sha, at)) continue;
        } catch {
          // Unreadable command state proves nothing about this head. Leave
          // it for the next scan and keep recycling other seats.
          continue;
        }
      }
      notice = {
        kind:
          checks.kind === 'missing' ? 'checks-missing' : 'checks-not-requested',
      };
    }
    const linked = new Set(issuesNamedBy(pr));
    const names = namedBy(pr);
    for (const issue of Object.values(state.subjects))
      if (
        issue.kind === 'issue' &&
        names.has(`task:${String(issue.fields.plan_id)}`)
      )
        linked.add(issue.id);
    if (pullHeldByDecision(PRODUCT.repo, Number(pr.id), linked, state))
      continue;
    // This is a repair for missed notices. The notice producers normally
    // handle them first, so a backlog of old observations is bounded.
    if (attempts++ >= 5) break;
    if (
      recover({
        repo: PRODUCT.repo,
        number: Number(pr.id),
        head: pr.sha,
        notice,
      }) === true
    )
      wrote = true;
  }
  return wrote;
}

/** Check a recorded recovery against the live pull and all of its issue claims. */
export function recoveryStartable(
  state: FactoryState,
  issue: string,
  recovery: PullRecovery,
  run: Runner,
  now: Date,
): 'ready' | 'wait' | 'stale' {
  const subject = state.subjects[`issue:${issue}`];
  if (!subject || subject.state !== 'open' || liveClaim(subject, now, state))
    return 'wait';
  const recorded = issueRecovery(state, subject);
  if (!recorded || JSON.stringify(recorded) !== JSON.stringify(recovery))
    return 'stale';
  const { repo, number } = recovery;
  const read = readTarget(run, recovery);
  if (read === null) return 'wait';
  if (!read) return 'stale';
  const { pull, markers } = read;
  if (isHeldPull(repo, pull.labels)) return 'wait';
  if (markers.owner !== undefined && markers.owner !== recovery.owner)
    return 'stale';
  const issues = pullLinkedIssues(repo, pull.body, pull.head.ref, state);
  if (!issues.has(issue)) return 'stale';
  if (pullHeldByDecision(repo, number, issues, state)) return 'wait';
  const sessions = listedSessions(run);
  if (!sessions) return 'wait';
  const live = sessions.filter(({ status }) => !sessionGone(status));
  // A hand-off's owner may be live only when it is the lead, or a builder
  // whose deadline passed (a takeover): the deadline was its consent. Any
  // other live owner keeps its pull request (G6 round 1).
  if (
    liveOwnerHolds(recovery, markers.role) &&
    live.some(({ id }) => id === recovery.owner)
  )
    return 'stale';
  return live.some(({ id }) =>
    [...issues].some((linked) => {
      const claim = state.subjects[`issue:${linked}`]?.fields.claimed_by;
      return typeof claim === 'string' && id.startsWith(claim.split(':')[1]!);
    }),
  )
    ? 'wait'
    : 'ready';
}

/** Drop a superseded recovery only, preserving all claims. */
export function forgetRecovery(
  paths: Paths,
  issue: string,
  recovery: PullRecovery,
  now: () => Date,
) {
  try {
    return recordBatch(
      paths,
      (state) => {
        const drafts: Draft[] = [];
        for (const subject of [
          `issue:${issue}`,
          ...(recovery.repo === PRODUCT.repo ? [`pr:${recovery.number}`] : []),
        ]) {
          const saved = readRecovery(
            state.subjects[subject]?.fields.pr_recovery,
          );
          if (saved && JSON.stringify(saved) === JSON.stringify(recovery))
            drafts.push({
              by: 'collector:recycle',
              op: 'set',
              subject,
              fields: { pr_recovery: null },
            });
        }
        return { drafts };
      },
      { now },
    );
  } catch (error) {
    if (!(error instanceof LockBusyError)) throw error;
    return undefined;
  }
}

export function recoverPull(
  paths: Paths,
  run: Runner,
  now: () => Date,
  lead: (message: string) => boolean,
): RecoverPull {
  return (target) => {
    const { repo, number, head, notice } = target;
    // Area projects keep their existing verified dequeue recovery. A project
    // without areas can still have a lost-job receipt for this exact draft.
    if (notice.kind === 'red' && OPS_HOOKS.testAreas) return null;
    const { takeover, ...rest } = target;
    if (
      !readRecovery({
        ...rest,
        owner: null,
        ...(takeover ? { takeover: true } : {}),
      }) ||
      (takeover && !UUID.test(takeover.owner)) ||
      (repo !== PRODUCT.repo && !factoryNamesIssues())
    )
      return null;
    if (
      notice.kind === 'red' &&
      repo === PRODUCT.repo &&
      draftReserved(
        paths.root,
        number,
        head,
        notice.draft,
        current(paths).boundary?.recorded,
      )
    )
      return null;
    const product = repo === PRODUCT.repo;
    const prSubject = `pr:${number}`;
    const alertKey = `${repo}#${number}`;
    // Do the potentially slow reads before taking the event lock.
    const read = readTarget(run, target);
    if (read === null) return false;
    if (!read) return null;
    const { pull, markers } = read;
    // A takeover is of the owner its deadline was given to, and of no other.
    if (takeover && markers.owner !== takeover.owner) return null;
    const sessions = listedSessions(run);
    if (!sessions) return false;
    const live = sessions.filter(({ status }) => !sessionGone(status));
    // A hand-off from the lead's own pull request is not held by the lead
    // being live, nor a takeover by its builder owner; any other live owner
    // still holds it.
    const liveOwner = (active: typeof live) =>
      liveOwnerHolds(
        { handoff: target.handoff, ...(takeover ? { takeover: true } : {}) },
        markers.role,
      ) &&
      active.some(({ id, labels }) =>
        markers.owner
          ? id.startsWith(markers.owner.slice(0, 8))
          : markers.role &&
            labels?.team === PROJECT.team &&
            labels.role === markers.role,
      );
    if (liveOwner(live)) return null;
    if (target.moverDequeue) {
      try {
        const proof = moverDrop(paths, run, target, now());
        if (proof === undefined) return false;
        if (proof === null) return null;
      } catch {
        return false;
      }
    } else if (
      notice.kind === 'dequeue' &&
      !(repo === FACTORY.repo && target.factoryAdmission === true)
    ) {
      if (!product) return null;
      const verified = verifiedProductDequeue(paths, run, target, now());
      if (verified === undefined) return false;
      if (!verified) return null;
    }
    if (notice.kind === 'red') {
      try {
        if (!readTestedMembers(run, notice.draft).includes(number)) return null;
      } catch (error) {
        return error instanceof QueueRuleError ? null : false;
      }
    }
    const recovery: PullRecovery = {
      repo,
      number,
      head,
      notice,
      owner: markers.owner ?? null,
      ...(target.handoff ? { handoff: true as const } : {}),
      ...(takeover ? { takeover: true as const } : {}),
    };
    const initial = current(paths);
    const issues = pullLinkedIssues(repo, pull.body, pull.head.ref, initial);
    if (
      pullHeldByDecision(repo, number, issues, initial) ||
      isHeldPull(
        repo,
        pull.labels.filter(({ name }) => name !== 'queued'),
      )
    )
      return null;
    if (pull.labels.some(({ name }) => name === 'queued')) return false;
    const store = taskStore(run);
    const open: string[] = [];
    for (const issue of issues) {
      const fresh = store.get(issue);
      if (!fresh) return false;
      if (fresh.state === 'open') open.push(issue);
    }
    const sameIssues = (state: FactoryState) => {
      const latest = pullLinkedIssues(repo, pull.body, pull.head.ref, state);
      return (
        latest.size === issues.size && [...latest].every((id) => issues.has(id))
      );
    };
    // Under the event lock, a single short deadline covers both rechecks.
    // A busy API defers recovery so other task and collector writers can proceed.
    const stillGone = (): string | undefined => {
      const deadline = Date.now() + 3_000;
      const bounded: Runner = (command, args, options) => {
        const timeoutMs = Math.min(
          options?.timeoutMs ?? 3_000,
          deadline - Date.now(),
        );
        return timeoutMs > 0
          ? run(command, args, { ...options, timeoutMs })
          : { code: 1, stdout: '', stderr: '' };
      };
      const fresh = readTarget(bounded, target)?.pull;
      const listed = listedSessions(bounded);
      if (
        !fresh ||
        fresh.body !== pull.body ||
        fresh.head.ref !== pull.head.ref ||
        fresh.updated_at !== pull.updated_at ||
        JSON.stringify(fresh.labels) !== JSON.stringify(pull.labels) ||
        !listed
      )
        return 'pull request or sessions changed during recovery';
      if (liveOwner(listed.filter(({ status }) => !sessionGone(status))))
        return 'owner or a possible claimant became live during recovery';
    };
    try {
      if (!open.length) {
        // Receipt serialization is independent of the event-log lock. A slow
        // lead delivery cannot block claims or collectors.
        return withLock(join(paths.root, 'unowned-pr-alerts.lock'), () => {
          const state = current(paths);
          if (
            product &&
            state.boundary &&
            state.boundary.slug.toLowerCase() !== repo.toLowerCase()
          )
            return false;
          const book = alertsBook(paths, state);
          const alerts = readAlerts(book);
          if (!alerts) return false;
          const told = alerts[alertKey] ?? [];
          if (alerted(alerts, book, repo, number, head)) return true;
          if (
            !sameIssues(state) ||
            pullHeldByDecision(repo, number, issues, state) ||
            stillGone()
          )
            return false;
          if (
            !lead(
              `ACTION unowned-pr ${repo}#${number} at ${head}: ${issues.size ? 'all linked issues are closed' : 'no issue reference'}. ${recoveryMessage(recovery)}`,
            )
          )
            return false;
          alerts[alertKey] = [...told, head];
          writePrivate(book.file, JSON.stringify(alerts));
          return true;
        });
      }
      let result: boolean | null = false;
      const outcome = recordBatch(
        paths,
        (state) => {
          if (!sameIssues(state))
            return { skip: 'linked issues changed during recovery' };
          if (pullHeldByDecision(repo, number, issues, state)) {
            result = null;
            return { skip: 'pull request is held' };
          }
          const collected = state.subjects[prSubject];
          if (
            (product &&
              (!collected ||
                !adoptableState(collected) ||
                !recoveryMatches(
                  recovery,
                  repo,
                  number,
                  collected.sha,
                  collected.fields.owner,
                ))) ||
            open.some(
              (issue) => state.subjects[`issue:${issue}`]?.state !== 'open',
            )
          )
            return {
              skip: 'waiting for collection of the current open pull request and issues',
            };
          const drafts: Draft[] = [];
          for (const issue of open) {
            const subject = `issue:${issue}`;
            const claim = state.subjects[subject]!.fields.claimed_by;
            // Never clear a claim if a live session could be its holder,
            // but for a takeover's owner, told to stop before this was
            // recorded.
            const short =
              typeof claim === 'string' ? claim.split(':')[1] : undefined;
            const release =
              !!markers.owner &&
              short === markers.owner.slice(0, 8) &&
              (!!takeover || !live.some(({ id }) => id.startsWith(short)));
            drafts.push({
              by: 'collector:recycle',
              op: 'set',
              subject,
              fields: {
                pr_recovery: recovery,
                ...(release
                  ? {
                      released_claim: claim,
                      claimed_by: null,
                      claimed_at: null,
                      claim_until: null,
                      quiet_retry: null,
                    }
                  : {}),
              },
            });
          }
          // Write the PR's completion marker after the issue records so a torn append is retried.
          if (product)
            drafts.push({
              by: 'collector:recycle',
              op: 'set',
              subject: prSubject,
              fields: { pr_recovery: recovery },
            });
          result = true;
          return { drafts, beforeWrite: stillGone };
        },
        { now },
      );
      return !outcome.written && outcome.refused ? false : result;
    } catch (error) {
      if (error instanceof LockBusyError) return false;
      throw error;
    }
  };
}
