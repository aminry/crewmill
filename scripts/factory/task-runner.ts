// The task runner: the builder roles of builders.ts are
// slots, and each slot runs at most one session, which works one task. The
// recycle job (recycle.ts) starts a fresh session for a slot that has none
// beside a ready issue, and archives a slot's session once its task is
// finished. A fresh session starts near 30k tokens of context where a
// long-lived seat carried 300-400k, and 99% of input tokens are cache reads.
//
// This module handles task decisions and the shared cost-book reader.
// Recycle owns the writes, messages and session lifecycle. What is
// the project's (its slots, their labels, its rules, area notes and
// desk, and the session limits) is read from project.ts, never named here.
import { QUESTION_RULE, CHECK_RULE } from './brief-guidance.ts';
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { isBuilderRole, seatOf, type BuilderRole } from './builders.ts';
import { checkoutGit, PRODUCT_DIR } from './project-bootstrap.ts';
import type { CheckRequestSettings } from './project-types.ts';
import {
  LOCAL_PATHS,
  type HostPaths,
  type RuntimeKind,
  type SharedFile,
} from './runtime/runtime.ts';
import {
  CHECK_REQUEST,
  MAIN_HEALTH,
  BUILDER_SEATS,
  FACTORY,
  NOTICE_SETTINGS,
  PRODUCT,
  PRODUCT_CONFIG_COMMIT,
  TASK_PROJECT,
} from './project.ts';
import {
  candidates,
  claimAlive,
  claimProblem,
  claimReads,
  fixesIssue,
  namedBy,
  priorityIssue,
  hasUnownedPull,
  seatProblems,
  type ClaimReads,
  type StartProblem,
} from './claims.ts';
import { HEALTH_SUBJECT, PAUSE_MS } from './main-health.ts';
import { checkedPauseScope, disjointFromPause } from './main-health-areas.ts';
import type { FactoryState, SubjectState } from './fold.ts';
import { fixedIssueLines } from '../train/fixed-issues.ts';
import { bundleMembers, openBundleMembers } from './bundles.ts';
import {
  issueRecovery,
  recoveryMessage,
  type PullRecovery,
} from './pr-recovery-state.ts';

/** The most sessions one tick starts, whatever the backlog. */
export const STARTS_PER_TICK: number = TASK_PROJECT.startsPerTick;
/** A landing may be reverted for this long (mergify-landed.ts tells its owner so): its session stays. */
export const REVERT_WINDOW_MS = 15 * 60_000;
/** A session younger than this that holds no claim is still claiming its task. */
export const CLAIM_GRACE_MS = 15 * 60_000;
export const IDLE_WAKE_MS = 30 * 60_000;
/** How long a closed session that holds no claim stays before recycle archives it. */
export const CLOSED_GRACE_MS = 15 * 60_000;

/** The Paseo label that names the issue a slot's session was started for. */
export const TASK_LABEL = PRODUCT.labels.taskSession;

const ISSUE = /^[1-9]\d{0,6}$/;
const DONE_PR = new Set(['landed', 'closed']);
export const isIssueNumber = (value: string): boolean => ISSUE.test(value);

/** The name a builder session writes under in `crewmill-task` (FACTORY_AGENT_ROLE and its ID's first 8 digits). */
export const writer = (role: string, agentId: string) =>
  `${role}:${agentId.replace(/-/g, '').slice(0, 8)}`;

/** A Paseo session as the runner reads it: its ID and labels. */
export interface SlotSession {
  id: string;
  labels?: Record<string, string>;
}

/** The first observation of this exact session's current closed status. */
export function closedSince(
  state: FactoryState,
  slot: string,
  sessionId: string,
): string | undefined {
  const agent = state.subjects[`agent:${slot}`];
  if (agent?.fields.agent !== sessionId || agent.fields.status !== 'closed')
    return;
  const since = agent.fields.closed_since ?? agent.since;
  if (typeof since === 'string' && Number.isFinite(Date.parse(since)))
    return since;
}

/** The issue number a session's task label names, or null (Paseo data: only digits count). */
export function labelledTask(session: SlotSession): string | null {
  const value = session.labels?.[TASK_LABEL];
  return typeof value === 'string' && ISSUE.test(value) ? value : null;
}

/**
 * The issue a session has claimed through `crewmill-task`: its `claimed_by` names the
 * session, live or not. An open one first, then the latest.
 */
export function claimedIssue(
  state: FactoryState,
  slot: string,
  agentId: string,
): SubjectState | undefined {
  const by = writer(slot, agentId);
  const held = Object.values(state.subjects).filter(
    (subject) => subject.kind === 'issue' && subject.fields.claimed_by === by,
  );
  return (
    held.find((subject) => subject.state === 'open') ??
    held.sort((a, b) => b.updated.localeCompare(a.updated))[0]
  );
}

/**
 * A session's task: the issue it claimed, else the one it was started for; and
 * whether it still holds that claim, by the TTL rule every reader of a claim
 * applies (claims.ts claimAlive). A claim past its TTL whose claimant is not
 * working is no longer held, so a session idle on it is finished, never wedged.
 */
export function taskOf(
  state: FactoryState,
  slot: string,
  session: SlotSession,
  now: Date,
): { issue: string | null; claimed: boolean } {
  const held = claimedIssue(state, slot, session.id);
  return held
    ? {
        issue: held.id,
        claimed: claimAlive(held, now, state) === writer(slot, session.id),
      }
    : { issue: labelledTask(session), claimed: false };
}

/**
 * Whether a slot's session has left its task behind: Paseo lists
 * it closed (unloaded), it holds no claim (it released it, or the claim passed
 * its TTL, which a closed session does not renew: claims.ts claimantHolds), and
 * it has been quiet for `CLOSED_GRACE_MS` since `updatedAt` (Paseo's last
 * update of it, or the factory's last wake of it if later) and since the
 * collector first saw it closed (the roster session's `closed_since`, or its
 * `closed_sessions` entry). One the collector has not seen closed yet is not
 * left behind. An open pull request then no longer keeps it: recycle archives
 * it so its slot frees, and the pull request waits for whoever takes it over.
 * A closed session that still holds a claim ("closed, holding") is not left
 * behind: the replacement loop revives it when its work needs it, or once
 * when the runtime's daemon started after its last activity (issue 267).
 */
export function leftBehind(
  state: FactoryState,
  slot: string,
  session: SlotSession & { status: string },
  updatedAt: number,
  now: Date,
): boolean {
  if (session.status !== 'closed') return false;
  if (taskOf(state, slot, session, now).claimed) return false;
  const listed = state.subjects[`agent:${slot}`]?.fields.closed_sessions;
  const entry = Array.isArray(listed)
    ? (listed as { id?: unknown; since?: unknown }[]).find(
        (one) => one?.id === session.id,
      )
    : undefined;
  const seen = [
    closedSince(state, slot, session.id),
    typeof entry?.since === 'string' ? entry.since : undefined,
  ]
    .map((at) => Date.parse(at ?? ''))
    .filter(Number.isFinite);
  if (!seen.length) return false;
  const quietSince = Math.max(updatedAt, ...seen);
  // An unreadable time is never taken for an old one.
  return (
    Number.isFinite(quietSince) && now.getTime() - quietSince >= CLOSED_GRACE_MS
  );
}

const landedAt = (pr: SubjectState) => {
  const at = pr.fields.landed_at;
  return Date.parse(typeof at === 'string' ? at : (pr.since ?? ''));
};

/** An explicit handoff reference in the product's PR format. */
export function handoffRefs(body: string, repo?: string): string[] {
  if (!repo)
    return fixedIssueLines(
      body,
      /^Refs?:[ \t]*issue #?([1-9]\d{0,6})[ \t]*$/i,
    ).map(String);
  // The configured repository can contain dots, the only regexp
  // metacharacter allowed in a GitHub owner/repository name.
  const qualified = repo.replaceAll('.', '\\.');
  const name = qualified.split('/').at(-1);
  const line = new RegExp(
    `^Refs?:[ \\t]*(?:${qualified}|${name})#([1-9]\\d{0,6})[ \\t]*$`,
    'i',
  );
  return fixedIssueLines(body, line).map(String);
}

/** A PR of this session that explicitly leaves an open issue to hand off. */
export function handoffLanding(
  pulls: SubjectState[],
  session: SlotSession,
  issue: string,
  created: number,
  bundle?: FactoryState,
): SubjectState | undefined {
  const isBundle = bundle?.subjects[`issue:${issue}`]?.fields.bundle === true;
  const members = isBundle && bundle ? bundleMembers(bundle, issue) : [];
  return pulls.find(
    (pr) =>
      pr.state === 'landed' &&
      ISSUE.test(pr.id) &&
      landedAt(pr) >= created &&
      (pr.fields.owner === session.id ||
        (pr.fields.owner == null &&
          typeof pr.fields.branch === 'string' &&
          pr.fields.branch.startsWith(
            `${session.labels?.role}/issue-${issue}-`,
          ))) &&
      (fixesIssue(pr, issue) ||
        members.some((member) => fixesIssue(pr, member.id)) ||
        (Array.isArray(pr.fields.handoff_refs) &&
          pr.fields.handoff_refs.includes(issue))),
  );
}

/** What decides whether an open pull request keeps a slot's session working. */
export interface PullFacts {
  /** Issue numbers the pull request names (its refs and the issues it closes). */
  issues: string[];
  /** The session its body names as owner, or null. */
  owner: string | null;
}

/**
 * Whether an open pull request of the slot (or naming the session's task) keeps
 * the session working. Two kinds do not:
 * - One the desk holds: every issue it names carries an accepted lead handoff,
 *   so the desk owns it, and the session's slot is free.
 * - One of an earlier task: the pull request names issues, none of them the
 *   session's task (or its bundle's members), and another session, or none,
 *   owns it. The slot runs one session at a time, so a pull request its
 *   previous session left behind must not hold the next one, whether or not
 *   the next one's own task is closed: a fresh session on an open issue was
 *   held for two hours by the slot's earlier task's draft, woken about it, and
 *   then archived as having left it open (product model trial, 2026-12-21).
 */
export function pinsSession(
  state: FactoryState,
  facts: PullFacts,
  issue: string | null,
  sessionId: string | undefined,
): boolean {
  const { issues, owner } = facts;
  if (
    issues.length > 0 &&
    issues.every((id) => state.subjects[`issue:${id}`]?.fields.desk_handoff)
  )
    return false;
  if (issue === null || issues.includes(issue)) return true;
  const own = state.subjects[`issue:${issue}`];
  if (issues.length === 0) return true;
  // Without the session's ID, its ownership cannot be told: the pull request pins.
  if (sessionId === undefined || owner === sessionId) return true;
  if (own?.fields.bundle !== true) return false;
  const members = bundleMembers(state, issue).map(({ id }) => id);
  return issues.some((id) => members.includes(id));
}

/** The issue numbers a pull request subject names. */
export function issuesNamedBy(subject: SubjectState): string[] {
  const named = new Set<string>();
  for (const name of namedBy(subject))
    if (name.startsWith('issue:')) named.add(name.slice('issue:'.length));
  const { fixedIssues, closes } = subject.fields;
  for (const list of [fixedIssues, closes])
    if (Array.isArray(list)) for (const id of list) named.add(String(id));
  return [...named];
}

/**
 * The pull requests a slot's session answers for: every one of its slot (the
 * owner the collector found, or the `factory-owner-role` line or branch), since a
 * slot runs one session at a time, and every one that names its task, less
 * those that do not pin the session (`pinsSession`). Pass the session's ID so
 * a pull request it owns itself is never taken for an earlier task's.
 */
export function pullsOf(
  state: FactoryState,
  slot: string,
  issue: string | null,
  sessionId?: string,
): SubjectState[] {
  return Object.values(state.subjects).filter(
    (subject) =>
      subject.kind === 'pr' &&
      subject.fields.foreign_head !== true &&
      (subject.role === slot ||
        subject.fields.owner_role === slot ||
        (issue !== null &&
          (namedBy(subject).has(`issue:${issue}`) ||
            fixesIssue(subject, issue)))) &&
      (DONE_PR.has(subject.state ?? '') ||
        pinsSession(
          state,
          {
            issues: issuesNamedBy(subject),
            owner:
              typeof subject.fields.owner === 'string'
                ? subject.fields.owner
                : null,
          },
          issue,
          sessionId,
        )),
  );
}

/**
 * Whether a session's task has landed: its issue is closed, a pull request
 * of its slot or task that fixes the issue landed at or after the session
 * started (an earlier landing is another session's work on the issue), or a
 * factory pull request it owns landed since then without leaving the issue to
 * hand off (the factory fold has no factory pull request, and the issue's
 * close may still be a fold away). Recycle owns such a session's end, so the
 * elapsed-time check-in neither asks it nor reports it to the desk (issue
 * 200), even while `finished` still keeps it for a revert window, a
 * heartbeat or a handoff.
 */
export function taskLanded(
  state: FactoryState,
  slot: string,
  issue: string,
  sessionId: string,
  created: number,
  factoryLanding?: FactoryLanding,
): boolean {
  if (state.subjects[`issue:${issue}`]?.state === 'closed') return true;
  if (
    factoryLanding &&
    factoryLanding.at >= created &&
    !factoryLanding.handoffIssues?.includes(issue)
  )
    return true;
  return pullsOf(state, slot, issue, sessionId).some(
    (pr) =>
      pr.state === 'landed' && fixesIssue(pr, issue) && landedAt(pr) >= created,
  );
}

/** Whether a slot's session is finished with its task, and why, in fixed words and numbers. */
export interface FactoryLanding {
  number: number;
  at: number;
  handoffIssues?: string[];
}

export type Finish = {
  done: boolean;
  why: string;
  waiting?: 'claim' | 'draft' | 'handoff';
  /** The open pull request a session left behind (`leftBehind`) holds. */
  leftPull?: string;
};

/**
 * Whether a slot's idle session has finished its task: its issue is closed, a
 * pull request that fixes it landed after the session started (an earlier
 * landing is another session's work on the issue), or it holds no claim (it
 * released it, never took one, or let it pass its TTL) past the first 15
 * minutes. Never while a pull request of its slot or its task is open, in
 * review or in the queue, nor in the revert window of a factory landing (the
 * factory updates itself from its main, so the author stays to fix it), nor
 * while a Paseo heartbeat aimed at it is pending. A product landing frees the
 * slot at once: a red main after it reaches the landing's role and gets a
 * reviewed revert after 15 minutes (main-revert.ts), whoever is there.
 * A session `left` behind (`leftBehind`) is finished despite an open pull
 * request: it holds no claim and is closed, so nothing answers for it there.
 * A current-head recovery checked by the caller also establishes left-behind
 * work, even for a factory PR absent from the product fold.
 */
export function finished(
  state: FactoryState,
  slot: string,
  session: SlotSession,
  created: number,
  now: Date,
  factoryLanding?: FactoryLanding,
  left = false,
  recoveredPull?: PullRecovery,
): Finish {
  const { issue, claimed } = taskOf(state, slot, session, now);
  // A pending Paseo heartbeat aimed at this session is work it still has.
  const agent = state.subjects[`agent:${slot}`];
  const beats = agent?.fields.heartbeats;
  if (
    agent?.fields.agent === session.id &&
    typeof beats === 'number' &&
    Number.isSafeInteger(beats) &&
    beats > 0
  )
    return { done: false, why: `it has ${beats} pending heartbeats` };
  const pulls = pullsOf(state, slot, issue, session.id);
  const openPulls = pulls.filter((pr) => !DONE_PR.has(pr.state ?? ''));
  const review = openPulls.find((pr) => pr.state !== 'draft');
  const open = review ?? openPulls[0];
  if (
    factoryLanding &&
    factoryLanding.at >= created &&
    now.getTime() - factoryLanding.at < REVERT_WINDOW_MS
  )
    return {
      done: false,
      why: `factory PR #${factoryLanding.number} landed under 15 minutes ago: its revert window is open`,
    };
  const task = state.subjects[`issue:${issue}`];
  if (left && recoveredPull)
    return {
      done: true,
      why: `it left pull request ${recoveredPull.repo}#${recoveredPull.number} open for adoption`,
    };
  if (open && left)
    return {
      done: true,
      why: `it closed holding no claim on ${issue === null ? 'its task' : `issue ${issue}`} and left its pull request #${open.id} (${open.state ?? 'no state'}) open`,
      leftPull: open.id,
    };
  if (open) {
    // A builder who explicitly blocked and released the issue can leave a
    // draft for whoever takes up the handoff.
    if (!review && task?.fields.blocked_label && task.fields.claimed_by == null)
      return { done: true, why: `issue ${issue} was blocked and handed back` };
    return {
      done: false,
      why: `its pull request #${open.id} is still open (${open.state ?? 'no state'})`,
      ...(!review ? { waiting: 'draft' as const } : {}),
    };
  }
  if (issue !== null) {
    const bundleLanding =
      task?.fields.bundle === true &&
      openBundleMembers(state, issue).length > 0 &&
      handoffLanding(pulls, session, issue, created, state);
    const partialBundle =
      bundleLanding &&
      (task.state === 'open' ||
        (task.fields.issue_closed_as === 'completed' &&
          fixesIssue(bundleLanding, issue)));
    if (task?.state === 'closed' && !partialBundle)
      return { done: true, why: `issue ${issue} is closed` };
    if (
      claimed &&
      (partialBundle ||
        (task?.fields.bundle !== true &&
          handoffLanding(pulls, session, issue, created)) ||
        (factoryLanding &&
          factoryLanding.at >= created &&
          factoryLanding.handoffIssues?.includes(issue)))
    )
      return {
        done: false,
        waiting: 'handoff',
        why: `its landed pull request needs a handoff on issue ${issue}`,
      };
    // Only a landing at or after the session's start: not one of an
    // earlier pull request on the same issue, or before it was reopened.
    const landed = pulls.find(
      (pr) =>
        pr.state === 'landed' &&
        fixesIssue(pr, issue) &&
        landedAt(pr) >= created,
    );
    if (landed)
      return {
        done: true,
        why: `#${landed.id} for issue ${issue} landed`,
      };
    if (claimed)
      return {
        done: false,
        waiting: 'claim',
        why: `it holds the claim on issue ${issue}`,
      };
  }
  if (!(now.getTime() - created >= CLAIM_GRACE_MS))
    return {
      done: false,
      why: 'it started under 15 minutes ago and holds no claim yet',
    };
  return {
    done: true,
    why:
      issue !== null
        ? `it holds no claim on issue ${issue} (handed back, never taken, or past its TTL)`
        : 'it holds no claim and was started for no issue',
  };
}

/** Whether a wave can start a new task session. */
export function waveAllowsTaskStart(
  wave: unknown,
  waves: readonly string[] | undefined = TASK_PROJECT.startWaves,
): boolean {
  return (
    waves === undefined || (typeof wave === 'string' && waves.includes(wave))
  );
}

/**
 * Whether the wave gate lets a builder start or resume work. A main-red
 * or train-priority issue starts whatever its wave, even with none (issue
 * 505); an empty `startWaves` still pauses every fresh start.
 */
export function issueAllowsTaskStart(
  state: FactoryState,
  issue: SubjectState,
): boolean {
  const waves = TASK_PROJECT.startWaves;
  return (
    waveAllowsTaskStart(issue.fields.wave, waves) ||
    (waves !== undefined && waves.length > 0 && priorityIssue(issue.fields)) ||
    hasOpenPullWork(state, issue)
  );
}

/** Whether main health has paused new product task starts (main-health.ts). */
export function startsPaused(state: FactoryState, now = new Date()): boolean {
  const health = state.subjects[HEALTH_SUBJECT];
  if (health?.fields.paused !== true) return false;
  const until = health.fields.pause_until;
  // The old boolean-only event also expires, even if the watch is down.
  const deadline =
    typeof until === 'number' ? until : Date.parse(health.updated) + PAUSE_MS;
  return !Number.isFinite(deadline) || now.getTime() < deadline;
}

function hasOpenPullWork(state: FactoryState, issue: SubjectState) {
  return hasUnownedPull(state, issue) || !!issueRecovery(state, issue);
}

/**
 * What still starts while main is red: fixes, flakes, the issues behind the
 * red, the waves the project exempts (its test and CI work), and an open pull
 * request no session owns, which is work already under way.
 */
export function startsWhileRed(
  state: FactoryState,
  issue: SubjectState,
  exemptWaves: readonly string[] = MAIN_HEALTH?.exemptWaves ?? [],
) {
  const { fields } = issue;
  return (
    fields.bug === true ||
    fields.flaky === true ||
    fields.main_red === true ||
    (typeof fields.wave === 'string' && exemptWaves.includes(fields.wave)) ||
    hasOpenPullWork(state, issue)
  );
}

/**
 * What holds a fresh start on an issue now, read once for every issue it is
 * asked of: why the task runner starts no session on it (not an issue id,
 * its waves, or main health's pause), or null. `recovery` asks of the issue
 * as a pull request's recovery would have it (a takeover the mover is about
 * to record), which both pauses let through as work under way.
 */
export function freshStartHolds(state: FactoryState, now: Date) {
  const paused = startsPaused(state, now);
  const scope = paused
    ? checkedPauseScope(state.subjects[HEALTH_SUBJECT]?.fields.pause_scope)
    : null;
  return (subject: SubjectState, recovery = false): string | null => {
    if (!ISSUE.test(subject.id)) return 'its id is not an issue number';
    if (recovery) return null;
    if (!issueAllowsTaskStart(state, subject))
      return TASK_PROJECT.startWaves?.length
        ? 'its wave is not in task.startWaves'
        : 'task.startWaves is empty, so no fresh task session starts';
    if (
      paused &&
      !startsWhileRed(state, subject) &&
      !(
        disjointFromPause(scope, subject.fields.labels) &&
        (subject.fields.bundle !== true ||
          openBundleMembers(state, subject.id).every((member) =>
            disjointFromPause(scope, member.fields.labels),
          ))
      )
    )
      return 'main health paused fresh starts and it is outside what still starts';
    return null;
  };
}

/**
 * Fresh starts follow claim order, restricted to allowed waves and safe issue
 * IDs, and while main is red to what still starts then.
 */
export function slotIssues(state: FactoryState, slot: string, now: Date) {
  const held = freshStartHolds(state, now);
  return candidates(state, slot, now).filter(
    (subject) => held(subject) === null,
  );
}

/** What `startProblem` reads once per pass, so its cost does not grow with seats or issues. */
export interface PriorityContext {
  /** The issue ids some builder slot can start now (a slot free or not). */
  startable: ReadonlySet<string>;
  /** The issue ids the `issue-no-seat` notice already reports (`seatProblems`). */
  noSeat: ReadonlySet<string>;
  paused: boolean;
  /** What `claimProblem` reads once per state. */
  reads: ClaimReads;
}

export function priorityContext(
  state: FactoryState,
  now: Date,
): PriorityContext {
  return {
    startable: new Set(
      BUILDER_SEATS.flatMap(({ role }) =>
        slotIssues(state, role, now).map(({ id }) => id),
      ),
    ),
    noSeat: new Set(seatProblems(state, now).map(({ issue }) => issue.id)),
    paused: startsPaused(state, now),
    reads: claimReads(state),
  };
}

/**
 * Why fresh dispatch skips an open issue nobody works on, or null when a
 * builder slot can start it now (a slot free or not), its state is a known
 * one (claimed, under way, held, blocked or deferred), or the `issue-no-seat`
 * notice already tells the lead (a retired or unserved role, a capability no
 * slot has). It reads the conditions dispatch filters on (`claimProblem` and
 * `slotIssues`), never a copy of them.
 */
export function startProblem(
  state: FactoryState,
  issue: SubjectState,
  now: Date,
  context: PriorityContext = priorityContext(state, now),
): StartProblem | null {
  const claim = claimProblem(state, issue, now, context.reads);
  if (claim === 'known' || context.noSeat.has(issue.id)) return null;
  if (claim) return claim;
  if (!issueAllowsTaskStart(state, issue)) {
    const waves = TASK_PROJECT.startWaves;
    if (!waves?.length)
      return {
        cause: 'waves',
        why: 'task.startWaves is empty, so no fresh task session starts',
        lasting: false,
      };
    // A wave left out of task.startWaves is held on purpose (the status
    // report's task start wave hold); no wave at all never starts.
    return typeof issue.fields.wave === 'string' && issue.fields.wave
      ? {
          cause: 'waves',
          why: 'its wave is not in task.startWaves',
          lasting: false,
        }
      : {
          cause: 'no-wave',
          why: 'it has no wave label, and task.startWaves starts only the waves it lists',
          lasting: true,
        };
  }
  if (context.startable.has(issue.id)) return null;
  if (context.paused)
    return {
      cause: 'paused',
      why: 'main health paused fresh starts and it is outside what still starts',
      lasting: false,
    };
  return {
    cause: 'slot',
    why: 'no builder slot can take it now (its role, area or a capability it needs)',
    lasting: true,
  };
}

/** `startProblem` for a main-red or train-priority issue; null for any other. */
export function priorityStartProblem(
  state: FactoryState,
  issue: SubjectState,
  now: Date,
  context: PriorityContext = priorityContext(state, now),
): StartProblem | null {
  return priorityIssue(issue.fields)
    ? startProblem(state, issue, now, context)
    : null;
}

/** An open issue dispatch never starts until someone acts, and why. */
export interface NeverStart {
  issue: SubjectState;
  problem: StartProblem;
}

/**
 * The open issues, other than main-red and train-priority ones, that fresh
 * dispatch skips for a lasting cause (`StartProblem.lasting`): it starts none
 * of them, however long the builders wait, until someone relabels, closes or
 * unblocks it (issue 131). A held, claimed or worked-on issue, one waiting for
 * an open dependency or a free start, and one in a wave held on purpose are
 * not here. A priority issue is the urgent list's and its escalation's
 * (priority-skips.ts), and one no seat serves is the `issue-no-seat` notice's.
 */
export function neverStarts(
  state: FactoryState,
  now: Date,
  context: PriorityContext = priorityContext(state, now),
): NeverStart[] {
  return Object.values(state.subjects)
    .filter(
      (issue) =>
        issue.kind === 'issue' &&
        issue.state === 'open' &&
        ISSUE.test(issue.id) &&
        !priorityIssue(issue.fields),
    )
    .flatMap((issue) => {
      const problem = startProblem(state, issue, now, context);
      return problem?.lasting ? [{ issue, problem }] : [];
    })
    .sort((a, b) => Number(a.issue.id) - Number(b.issue.id));
}

export interface SlotPrompt {
  slot: string;
  program: string;
  /** The issue number the session takes, or null when its predecessor named none. */
  issue: string | null;
  /** The session replaces one that stopped at its usage limit, closed mid-task, or was stopped at the eight-hour limit with its pull request open. */
  predecessor?: 'limited' | 'closed' | 'asleep' | 'hard-stop';
  /** For `hard-stop`: the saved copy of the stopped session's handover (a path the factory computed), when one exists. */
  savedHandover?: string;
  /** For `hard-stop`: the open pull request the session adopts, `pr:N` (the product's) or `factory-pr:N`. */
  adoptPull?: string;
  /** For `hard-stop`: the stopped session closed holding no claim and was archived, not stopped at its eight-hour limit. */
  leftBehind?: boolean;
  stopSummary?: string;
  /** For a fresh session: an open pull request that names the issue and no live session owns, `pr:N` (the product's) or `factory-pr:N`; the session adopts it. */
  unownedPull?: string;
  /** An open pull request that names the issue and a session of another builder role owns, `pr:N` (issue 505): the session adopts it, or asks the lead to hand it over, instead of opening a second. */
  otherPull?: string;
  recovery?: PullRecovery;
  /** Lines that come before the reading list (landings a predecessor left in the queue). */
  first?: string[];
  decisionContext?: string;
  bundleContext?: string;
  /** A bundle's member issues as a file the factory wrote (a path on the installation), when too long for the prompt. */
  bundleFile?: string;
  /** Where the files the prompt names are, as the session opens them on its host; the installation's own when absent. */
  paths?: HostPaths;
  /** The verification tracker issue; null for none, absent for the project's setting. */
  verificationIssue?: number | null;
  /** Whether builders self-post measurements to the tracker; NOTICE_SETTINGS.measurementSelfPost when absent. */
  measurementSelfPost?: boolean;
  /** The project's check request; CHECK_REQUEST when absent. */
  checkRequest?: CheckRequestSettings | null;
  /** The runtime the session runs on; Paseo when absent. */
  runtime?: RuntimeKind;
}

/** Resolve the slot's notebook from the same reviewed tree as the project settings. */
function roleNotebook(slot: string): string | undefined {
  const seat = BUILDER_SEATS.find(({ role }) => role === slot);
  if (!seat) return;
  const directory =
    TASK_PROJECT.notebookDir ??
    posix.join(posix.dirname(TASK_PROJECT.areas), 'notebooks');
  const path = posix.join(directory, `${seat.label}.md`);
  try {
    const entry = checkoutGit(
      PRODUCT_DIR,
      'ls-tree',
      PRODUCT_CONFIG_COMMIT,
      '--',
      path,
    );
    const [record, entryPath] = entry.trimEnd().split('\t');
    if (
      entryPath === path &&
      /^100(?:644|755) blob [a-f0-9]+$/.test(record ?? '')
    ) {
      return path;
    }
  } catch {
    // A repository read failure omits the optional notebook.
  }
}

/**
 * The pull request a resumed or fresh session adopts, from its reference: the
 * `crewmill-task adopt` argument and the name the prompt gives it (`#N` for the
 * product's, `<factory repository>#N` for the factory's). Anything else, none.
 */
function adoptTarget(ref: string | undefined) {
  const match = /^(pr|factory-pr):([1-9]\d{0,6})$/.exec(ref ?? '');
  if (!match) return undefined;
  const [, kind, number] = match;
  return {
    ref: `${kind}:${number}`,
    name: kind === 'pr' ? `#${number}` : `${FACTORY.repo}#${number}`,
  };
}

/** A slot's handover, where its sessions keep their current state. */
const slotHandover = (program: string, slot: string) =>
  `${program}/handover/${slot}.md`;

/**
 * The files outside its worktree that a slot session's prompt names and the
 * factory shares with it (SessionSpec.files): the slot's handover, which it
 * writes, and what it only reads: a stopped session's saved handover and a
 * bundle's member issues. A seat's second session is not given the other
 * session's handover: a host keeps one copy per installation path, so its
 * starts would overwrite the copy that session is editing there.
 */
export function slotFiles(
  options: Pick<
    SlotPrompt,
    'slot' | 'program' | 'savedHandover' | 'bundleFile'
  >,
): SharedFile[] {
  return [
    { path: slotHandover(options.program, options.slot), direction: 'both' },
    ...[options.savedHandover, options.bundleFile]
      .filter((path): path is string => !!path)
      .map((path) => ({ path, direction: 'in' as const })),
  ];
}

/**
 * A slot session's prompt: fixed text, the paths computed from the slot, and
 * an issue number (digits only) and any recorded owner decisions as JSON data.
 * Every path outside the checkout is named as the session opens it on its
 * host (`paths`).
 */
export function slotPrompt(options: SlotPrompt): string {
  const { slot, program, issue, predecessor } = options;
  const at = (path: string) => (options.paths ?? LOCAL_PATHS).file(path);
  const unowned = adoptTarget(options.unownedPull);
  const other = adoptTarget(options.otherPull);
  const secondPull =
    issue && other
      ? [
          `Issue #${issue} already has an open pull request, ${other.name}, owned by a session of another builder role. Do not open a second pull request for it. Run \`crewmill-task adopt ${other.ref}\` first; if it refuses because that pull request has another live owner or role, ask the lead to hand it to you (\`crewmill-task adopt ${other.ref} --to ${slot}\`) and wait. Then continue that pull request: read its branch, its review comments and its checks, base your work on its branch and push to it.`,
        ]
      : [];
  const notebook = roleNotebook(slot);
  const reading = `Read ${TASK_PROJECT.rules} at the root of your checkout, then ${TASK_PROJECT.areas}.${
    notebook ? ` Read your role notebook at ${notebook}.` : ''
  }`;
  const factoryNotes = `For factory operations, see ${at(TASK_PROJECT.factoryNotes)}.`;
  const who = `You are a ${TASK_PROJECT.name} builder in the ${slot} slot`;
  const handover = at(slotHandover(program, slot));
  const end = issue
    ? `Your session ends when the pull request for issue ${issue} has landed, when the issue is closed, or when you hand it back with \`crewmill-task release ${issue}\`: then stop, and take no other task (never a second \`crewmill-task next\`). The task runner archives this session once it sees the landing (15 minutes after a factory landing, its revert window) and starts a fresh one for the next issue.`
    : 'Your session ends when that work is done or handed back: then stop, and take no other task (never `crewmill-task next`). The task runner archives this session and starts a fresh one for the next issue.';
  const keep = `Keep ${handover} current for this task at each milestone (push, review verdict, queue change): if you stop at a usage limit, a fresh session continues your task from it.`;
  const work =
    (options.recovery
      ? 'Continue the adopted pull request and answer the review verdicts, queue failures and landing notice that come to you as messages. '
      : 'Build it, open its pull request, and answer the review verdicts, queue failures and landing notice that come to you as messages. ' +
        'Open builder drafts with `crewmill-task pr-open <branch> --title <title>` (add `--repo factory` for a factory PR). ') +
    `Edit descriptions with \`crewmill-task pr-edit <pr:N|factory-pr:N>\`. Both read your description from $FACTORY_SCRATCH/pr-body-$${options.runtime === 'standalone' ? 'CREWMILL_SESSION_ID' : 'PASEO_AGENT_ID'}.md outside the worktree. Both commands stamp the owner markers from your ${options.runtime === 'standalone' ? '' : 'Paseo '}session.`;
  const checkRequest =
    options.checkRequest === undefined ? CHECK_REQUEST : options.checkRequest;
  // Under a check request the heavy checks run only when asked (check-request.ts).
  const requestChecks = checkRequest
    ? "This project's heavy checks run only when you ask for them, not on every push. Run the checks you can locally first, then, once your head is ready for review, run `crewmill-task request-checks pr:<N>` once per review round, not after every push: it asks for them on the exact pushed head. Ask for your review once they have passed: `crewmill review` refuses a head whose requested checks have not. "
    : '';
  const reviews =
    requestChecks +
    "Before you ask for a final review, run `crewmill review '<owner/repo>#<pr>' --checklist`, check your diff against every item and record the result in the pull request body. Then ask once with `crewmill review '<owner/repo>#<pr>' --head <sha>`, which asks every gate the change needs, and wait for each of them to answer before you push a fix.";
  const resources =
    "Work to the issue's completion criteria and take the time to finish properly. There is no token limit to plan around. The factory checks in after three hours with your elapsed time. After seven and a half hours of active work or 23 hours in all, save your work. At eight active hours or 24 hours in all, push first, then finish your handover within ten minutes.";
  const wait =
    'After pushing, wait for the factory notice with the check result for your current head, including while the PR is a draft. Do not ask the lead for the result. ' +
    'Once your pull request is approved and green, take your own landing step as the rules say (mark a draft ready; queue it where its repository has a merge queue), then end your turn and wait for the message that comes to you (the landing, a queue failure, or why GitHub refused the merge).';
  const shell =
    options.runtime === 'standalone'
      ? 'Run `crewmill-task` and `crewmill` commands outside the sandbox (use escalated execution when available).'
      : 'Run `crewmill-task` and `paseo` commands outside the sandbox (use escalated execution when available).';
  const seat = seatOf(slot);
  const second =
    seat === slot
      ? []
      : [
          `${slot} is the second session of the ${seat} seat, which runs while that seat's other session waits. The other session has its own issue, pull request and handover (the ${seat} slot's): leave those to it.`,
        ];
  const tracker =
    options.verificationIssue === undefined
      ? TASK_PROJECT.verificationIssue
      : options.verificationIssue;
  const selfPost =
    options.measurementSelfPost === undefined
      ? NOTICE_SETTINGS.measurementSelfPost
      : options.measurementSelfPost;
  const lead = tracker
    ? selfPost
      ? `If your pull request lands and the only work left is a measurement after landing (a number to read once a window has passed), do not ask the desk for a hold or message the lead: post the measurement comment directly on the verification tracker #${tracker} (referencing issue #${issue}, what to measure, the window, the target and when to reopen #${issue}), close issue #${issue} if the landing did not, and end your session. If the remaining work is not a measurement (a deploy, a live check, an owner step) and belongs to the lead, post a \`### Handoff to the lead\` comment with a \`Blocked reason:\` line and ask the desk to accept it.`
      : `If your pull request lands and the only work left is a measurement after landing (a number to read once a window has passed), do not ask the desk for a hold: post a \`### Measurement for the lead\` comment on issue #${issue} that says what to measure, the window, the target and when to reopen the issue, close the issue if the landing did not, and end your session. The factory tells the lead, who copies it into the verification tracker #${tracker}. If the remaining work is not a measurement (a deploy, a live check, an owner step) and belongs to the lead, post a \`### Handoff to the lead\` comment with a \`Blocked reason:\` line and ask the desk to accept it.`
    : 'If your pull request lands and the remaining work belongs to the lead, post a `### Handoff to the lead` comment with a `Blocked reason:` line and ask the desk to accept it.';
  const handoff = issue
    ? `If the task ends waiting for an owner decision, post the question and options on issue #${issue} and ask the desk to record the decision with \`--link issue:${issue}\` so the factory holds it. ${lead} For other handoffs, post the reason and add the blocked label. After the hold is recorded, run \`crewmill-task release ${issue}\`, and end. For one dependency, use \`crewmill-task wait issue:123\`, \`pr:456\`, or \`factory-pr:456\`. For multiple dependencies, put a line like "Depends on: #123, PR #456" in the current section of your handover or your last reply.`
    : '';
  if (!predecessor)
    return [
      `${who}: a fresh session the task runner started for one task.`,
      ...second,
      ...(options.first ?? []),
      shell,
      QUESTION_RULE,
      CHECK_RULE,
      options.recovery && unowned
        ? `Your task is issue #${issue}, and its open pull request is ${unowned.name}: continue it. First run \`crewmill-task adopt ${unowned.ref}\`, which moves the pull request's owner marker and the issue's claim to you. It is refused until the roster names you: if that is the reason, wait a minute and run it again. If another session holds the claim, end your session. For any other refusal, report the reason to the lead and wait. Do not claim another issue. Read the pull request's branch, reviews and checks, base your work on its branch and push to it.`
        : `Your task is issue #${issue}. Claim it first with \`crewmill-task claim ${issue}\`. If it says another session has already claimed the issue, end your session. For any other refusal, report the reason to the lead and wait. Do not claim another issue.`,
      ...(options.recovery ? [recoveryMessage(options.recovery)] : []),
      ...(issue && unowned && !options.recovery
        ? [
            `Issue #${issue} already has an open pull request, ${unowned.name}, that no live session owns. After you claim the issue, run \`crewmill-task adopt ${unowned.ref}\`, which moves the pull request's owner marker and the issue's claim to you, so review verdicts, queue failures and the landing notice reach you. It is refused until the roster names you: if that is the reason, wait a minute and run it again. Then continue that pull request instead of opening another: read its branch, its review comments and its checks, base your work on its branch and push to it. If adopt refuses, report the reason to the lead and wait.`,
          ]
        : []),
      ...secondPull,
      `${reading} Read the issue next. ${factoryNotes}`,
      ...(options.decisionContext ? [options.decisionContext] : []),
      ...(options.bundleContext ? [options.bundleContext] : []),
      ...(options.bundleFile
        ? [
            `Read the member issue JSON at ${JSON.stringify(at(options.bundleFile))}. It contains the full bodies and completion criteria.`,
          ]
        : []),
      keep,
      resources,
      work,
      reviews,
      wait,
      handoff,
      end,
    ].join('\n');
  const adopt = adoptTarget(options.adoptPull);
  const opening =
    predecessor === 'asleep'
      ? `${who}: a fresh session continuing the task of an unloaded session because new work arrived.`
      : predecessor === 'hard-stop'
        ? options.leftBehind
          ? `${who}: a fresh session continuing a task whose previous session closed without its claim while its pull request was still open, and was archived.`
          : `${who}: a fresh session continuing a task whose previous session was stopped at its eight-hour limit while its pull request was still open.`
        : `${who}: a fresh session replacing one that ${predecessor === 'limited' ? 'stopped at its usage limit' : 'closed mid-task'} before it could hand over.`;
  const readHandover =
    predecessor === 'hard-stop'
      ? options.savedHandover
        ? `${reading} Read ${at(options.savedHandover)}, the copy of the stopped session's handover (${handover} may already hold another task's), copy its current section into ${handover}, then check the worktree (git status) and the live state of the pull request and the reviews before you act: it may be behind. ${factoryNotes}`
        : `${reading} No copy of the stopped session's handover was saved: read ${handover}, but it may hold another task's, so trust it only where it names issue #${issue}. Check the worktree (git status) and the live state of the pull request and the reviews before you act. ${factoryNotes}`
      : `${reading} Read ${handover}, then check the worktree (git status) and the live state of what the handover names before you act: it may be behind. ${factoryNotes}`;
  return [
    opening,
    ...second,
    ...(options.first ?? []),
    shell,
    QUESTION_RULE,
    CHECK_RULE,
    ...(options.recovery ? [recoveryMessage(options.recovery)] : []),
    predecessor === 'hard-stop' && issue && adopt
      ? `Your task is issue #${issue}, and its open pull request is ${adopt.name}: continue it. First run \`crewmill-task adopt ${adopt.ref}\`, which moves the pull request's owner marker and the issue's claim to you, so review verdicts, queue failures and the landing notice reach you. It is refused until the roster names you: if that is the reason, wait a minute and run it again; for any other refusal, report the reason to the lead and wait. Do not run \`crewmill-task next\`.`
      : issue
        ? `Your task is issue #${issue}, and its claim is yours now: continue it. Do not run \`crewmill-task next\`.`
        : 'It named no task: if its handover names unfinished work, finish that; if it names none, end your session there. Do not run `crewmill-task next`.',
    ...secondPull,
    readHandover,
    ...(predecessor === 'hard-stop'
      ? [
          options.stopSummary ??
            'Check the previous session’s worktree before continuing.',
          'Keep your claim until the pull request lands, or hand the task back. Commit and push progress before the next stop. A resume without a new commit goes to the lead.',
        ]
      : []),
    keep,
    resources,
    reviews,
    wait,
    ...(handoff ? [handoff] : []),
    end,
  ].join('\n');
}

/** What a finished task session cost, kept for the median. */
export interface TaskCost {
  routing?: {
    account: string | null;
    effort: string | null;
    startedAt: string;
    role: string;
    size: string;
    paths: string[];
    landedAt: string | null;
    rounds: { g5: number; g6: number };
    ciFailures: number;
  };
  slot: string;
  issue: string | null;
  /** The provider and model Paseo lists for the session (`claude`, `claude-sonnet-5-6`), or null. */
  provider: string | null;
  model: string | null;
  /** Paseo dollars or the priced Codex subtotal at archive time. Null when unknown. */
  cost: number | null;
  /** Codex requests whose tokens were counted but whose cost is unknown. */
  unpricedRequests?: number;
  /** Product members still linked to this bundle at archive time. */
  bundleMembers?: string[];
  /** Session wall-clock time from creation to the archive pass. Absent in older records. */
  elapsedMs?: number;
  /** Total input (including cached input), cache reads and output. Null if unmeasured. */
  tokens?: { input: number; cached: number; output: number } | null;
  at: string;
}

export interface TaskBackstop {
  slot: BuilderRole;
  issue: string;
  startedAt: string;
  checkedAt: string;
  deskAt?: string;
  /**
   * The heads of the session's open pull requests (`<repo>#<number>`) when the
   * desk notice last looked, so a push since then shows the work is moving.
   */
  heads?: Record<string, string>;
  /** When the desk notice last saw one of those heads change. */
  movedAt?: string;
  /**
   * When an idle session that had not answered was woken with its pull
   * requests' diagnosis in place of a desk notice (issue 3, rule 6): once
   * per check-in, and the desk hears only if it stays silent after it.
   */
  wokeAt?: string;
  /**
   * When the check-in found the session silent: woken with no answer after
   * another reply wait, or closed or gone with none. The seat routing reads
   * it (`silentSessions`) to treat the session as no live owner.
   */
  silentAt?: string;
  /** When a wake was first not delivered: past two reply waits the desk is told instead. */
  wakeTriedAt?: string;
  /** When the diagnosis last read the heads' runs: once before the wake and once after it. */
  runsReadAt?: string;
  /**
   * The longest capacity wait that read found per pull request
   * (`<repo>#<number>`), so a retried wake or desk line keeps it.
   */
  pools?: Record<string, BackstopPool>;
}

/** A head's capacity wait as the check-in last read it: since when, on which pool, how full. */
export interface BackstopPool {
  head: string;
  /** When the job was queued, so its wait is counted to the time of the line. */
  since: string;
  labels: string[];
  total: number;
  free: number;
  orgUnreadable?: true;
}

export interface StopWork {
  branch?: string;
  head?: string;
  clean?: boolean;
  pushed?: boolean;
}

export interface TaskHardStop extends TaskBackstop {
  /**
   * `left`: the session closed holding no claim and recycle archived it with
   * its pull request open, recorded like a hard stop so the
   * task goes on in a fresh session of its slot. Absent: the eight-hour stop.
   */
  kind?: 'left';
  /** For `left`: the pull request it left open, `pr:N` or `factory-pr:N`. */
  pull?: string;
  /** For `left`: when recycle cleared the pull request's owner markers itself (issue 314). */
  clearedAt?: string;
  archivedAt?: string;
  lastStatus?: string;
  /** When a fresh session was started to continue the task, and its ID. */
  resumedAt?: string;
  resumedBy?: string;
  /** Why the task is not resumed (the worktree is gone, say); the desk is told. */
  resumeSkipped?: string;
  work?: StopWork;
  resumes?: number;
}

export interface TaskDigestItem {
  key: string;
  line: string;
  at: string;
}

export interface TaskDigest {
  lastSentAt?: string;
  pending: TaskDigestItem[];
}

/** The task runner's cost record: finished sessions by ID, and when the desk was told of a live one. */
export interface CostBook {
  finished: Record<string, TaskCost>;
  told: Record<string, string>;
  backstops?: Record<string, TaskBackstop>;
  hardStops?: Record<string, TaskHardStop>;
  digest?: TaskDigest;
  /**
   * Each listed builder session's active turn time so far, which its task
   * hard stop counts: recycle adds the time since its last pass whenever it
   * finds the session running a turn (`TaskActive`).
   */
  active?: Record<string, TaskActive>;
}

/** A session's sampled active turn time (`ms`) and the pass that last saw it (`seenAt`). */
export interface TaskActive {
  ms: number;
  seenAt: string;
  activeWarnedAt?: string;
  wallWarnedAt?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const stringOrNull = (value: unknown) =>
  value === null || typeof value === 'string';
const time = (value: unknown) =>
  typeof value === 'string' && Number.isFinite(Date.parse(value));
const count = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function validRouting(value: unknown, at: string) {
  if (!isRecord(value)) return false;
  const label = (v: unknown) =>
    typeof v === 'string' && v.length > 0 && v.length <= 500;
  return (
    Object.keys(value).length === 9 &&
    (value.account === null || label(value.account)) &&
    (value.effort === null || label(value.effort)) &&
    label(value.role) &&
    label(value.size) &&
    Array.isArray(value.paths) &&
    value.paths.length <= 100 &&
    value.paths.every(
      (path) => label(path) && path.length <= 120 && !path.includes('/'),
    ) &&
    time(value.startedAt) &&
    Date.parse(String(value.startedAt)) <= Date.parse(at) &&
    (value.landedAt === null ||
      (time(value.landedAt) &&
        Date.parse(String(value.landedAt)) >=
          Date.parse(String(value.startedAt)) &&
        Date.parse(String(value.landedAt)) <= Date.parse(at))) &&
    isRecord(value.rounds) &&
    Object.keys(value.rounds).length === 2 &&
    count(value.rounds.g5) &&
    count(value.rounds.g6) &&
    count(value.ciFailures)
  );
}

export const DIGEST_KEY =
  /^(?:cost|backstop):[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * A cost record as read from disk, or null when it is not one: anything but
 * an object of finished sessions, cost notice timestamps and optional
 * check-ins. A record with one bad entry is not one.
 */
export function parseCostBook(body: unknown): CostBook | null {
  if (!isRecord(body) || !isRecord(body.finished) || !isRecord(body.told))
    return null;
  for (const one of Object.values(body.finished))
    if (
      !isRecord(one) ||
      typeof one.slot !== 'string' ||
      !stringOrNull(one.issue) ||
      !stringOrNull(one.provider) ||
      !stringOrNull(one.model) ||
      !(
        one.cost === null ||
        (typeof one.cost === 'number' && Number.isFinite(one.cost))
      ) ||
      !time(one.at) ||
      (one.routing !== undefined &&
        !validRouting(one.routing, String(one.at))) ||
      (one.unpricedRequests !== undefined && !count(one.unpricedRequests)) ||
      (one.bundleMembers !== undefined &&
        (!Array.isArray(one.bundleMembers) ||
          one.bundleMembers.length > 100 ||
          one.bundleMembers.some(
            (id) => typeof id !== 'string' || !ISSUE.test(id),
          ))) ||
      (one.elapsedMs !== undefined && !count(one.elapsedMs)) ||
      (one.tokens != null &&
        (!isRecord(one.tokens) ||
          !count(one.tokens.input) ||
          !count(one.tokens.cached) ||
          !count(one.tokens.output)))
    )
      return null;
  for (const at of Object.values(body.told)) if (!time(at)) return null;
  for (const notices of [body.backstops, body.hardStops]) {
    if (notices === undefined) continue;
    if (!isRecord(notices)) return null;
    for (const [id, notice] of Object.entries(notices))
      if (
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ||
        !isRecord(notice) ||
        typeof notice.slot !== 'string' ||
        !isBuilderRole(notice.slot) ||
        typeof notice.issue !== 'string' ||
        !ISSUE.test(notice.issue) ||
        !time(notice.startedAt) ||
        !time(notice.checkedAt) ||
        (notice.deskAt !== undefined && !time(notice.deskAt)) ||
        (notice.heads !== undefined && !backstopHeads(notice.heads)) ||
        (notice.movedAt !== undefined && !time(notice.movedAt)) ||
        (notice.wokeAt !== undefined && !time(notice.wokeAt)) ||
        (notice.silentAt !== undefined && !time(notice.silentAt)) ||
        (notice.wakeTriedAt !== undefined && !time(notice.wakeTriedAt)) ||
        (notice.runsReadAt !== undefined && !time(notice.runsReadAt)) ||
        (notice.pools !== undefined && !backstopPools(notice.pools)) ||
        (notice.archivedAt !== undefined && !time(notice.archivedAt)) ||
        (notice.kind !== undefined && notice.kind !== 'left') ||
        (notice.pull !== undefined &&
          (typeof notice.pull !== 'string' ||
            !/^(?:pr|factory-pr):[1-9]\d{0,6}$/.test(notice.pull))) ||
        (notice.kind === 'left') !== (notice.pull !== undefined) ||
        (notice.clearedAt !== undefined &&
          (notice.kind !== 'left' || !time(notice.clearedAt))) ||
        (notice.resumes !== undefined && !count(notice.resumes)) ||
        (notice.work !== undefined &&
          (!isRecord(notice.work) ||
            (notice.work.head !== undefined &&
              (typeof notice.work.head !== 'string' ||
                !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(notice.work.head))) ||
            (notice.work.branch !== undefined &&
              typeof notice.work.branch !== 'string') ||
            (notice.work.clean !== undefined &&
              typeof notice.work.clean !== 'boolean') ||
            (notice.work.pushed !== undefined &&
              typeof notice.work.pushed !== 'boolean'))) ||
        (notice.resumedAt !== undefined && !time(notice.resumedAt)) ||
        (notice.resumedBy !== undefined &&
          (typeof notice.resumedBy !== 'string' ||
            !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(
              notice.resumedBy,
            ))) ||
        (notice.resumeSkipped !== undefined &&
          (typeof notice.resumeSkipped !== 'string' ||
            notice.resumeSkipped.length > 200)) ||
        (notice.lastStatus !== undefined &&
          (typeof notice.lastStatus !== 'string' ||
            notice.lastStatus.length > 500))
      )
        return null;
  }
  if (body.active !== undefined) {
    if (!isRecord(body.active)) return null;
    for (const [id, one] of Object.entries(body.active))
      if (
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ||
        !isRecord(one) ||
        !count(one.ms) ||
        (one.activeWarnedAt !== undefined && !time(one.activeWarnedAt)) ||
        (one.wallWarnedAt !== undefined && !time(one.wallWarnedAt)) ||
        !time(one.seenAt)
      )
        return null;
  }
  if (body.digest !== undefined) {
    if (
      !isRecord(body.digest) ||
      (body.digest.lastSentAt !== undefined && !time(body.digest.lastSentAt)) ||
      !Array.isArray(body.digest.pending) ||
      body.digest.pending.length > 200 ||
      body.digest.pending.some(
        (item) =>
          !isRecord(item) ||
          typeof item.key !== 'string' ||
          !DIGEST_KEY.test(item.key) ||
          typeof item.line !== 'string' ||
          item.line.length === 0 ||
          item.line.length > 600 ||
          !time(item.at),
      )
    )
      return null;
  }
  return body as unknown as CostBook;
}

export const taskCostsPath = (root: string) => join(root, 'task-costs.json');

export function readTaskCosts(
  root: string,
  out?: (line: string) => void,
): CostBook {
  let text: string;
  try {
    text = readFileSync(taskCostsPath(root), 'utf8');
  } catch {
    return { finished: {}, told: {} };
  }
  try {
    const book = parseCostBook(JSON.parse(text));
    if (book) return book;
  } catch {
    // A malformed JSON file gets the same treatment as an invalid record.
  }
  out?.(
    'task-costs.json is not a cost record: it is read as empty, and the next write replaces it',
  );
  return { finished: {}, told: {} };
}

/** Keep at least this many finished sessions for the soft cost limit. */
export const COST_KEEP = 100;
export const TASK_COST_WEEK_MS = 7 * 24 * 60 * 60_000;

/** The providers whose sessions Paseo's `LastUsage.CostUsd` measures. */
const MEASURED = new Set(['claude']);

/**
 * A session's cost in US dollars, or null when it is not known. Paseo's
 * cumulative `LastUsage.CostUsd` measures Claude sessions only: it reports $0
 * for every Codex and Antigravity session (and, for any session, while it runs
 * a turn), so that $0 is unknown, never a cost.
 */
export function costOf(provider: string | null, value: unknown): number | null {
  if (!provider || !MEASURED.has(provider)) return null;
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : null;
}

/** `vendor/model` as Paseo lists it, split; nulls when it has no such shape. */
export function providerModel(listed: string | undefined): {
  provider: string | null;
  model: string | null;
} {
  const match =
    /^([a-z][a-z0-9-]{0,31})\/([A-Za-z0-9][A-Za-z0-9.-]{0,63})$/.exec(
      listed ?? '',
    );
  return match
    ? { provider: match[1]!, model: match[2]! }
    : { provider: null, model: null };
}

/** The median known cost of the finished tasks, or null under the project's sample count of known costs. */
export function medianCost(
  book: CostBook,
): { median: number; count: number } | null {
  const costs = Object.values(book.finished)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, COST_KEEP)
    .map((one) => one.cost)
    .filter(
      (cost): cost is number =>
        typeof cost === 'number' && Number.isFinite(cost) && cost > 0,
    )
    .sort((a, b) => a - b);
  if (costs.length < TASK_PROJECT.costSamples) return null;
  return { median: medianOfSorted(costs), count: costs.length };
}

/** Middle of a nonempty, sorted sample. */
export function medianOfSorted(values: number[]): number {
  const mid = Math.floor(values.length / 2);
  return values.length % 2
    ? values[mid]!
    : (values[mid - 1]! + values[mid]!) / 2;
}

/** A backstop's recorded pull request heads: at most 20 `<repo>#<number>` keys, each a full commit sha. */
/** A `<owner>/<repo>#<number>` key a backstop may record a head under. */
export const backstopHeadKey = (key: string) =>
  /^[A-Za-z0-9][\w.-]{0,99}\/[A-Za-z0-9][\w.-]{0,99}#[1-9]\d{0,6}$/.test(key) &&
  !key.includes('..');

function backstopPools(pools: unknown): boolean {
  if (!isRecord(pools)) return false;
  const entries = Object.entries(pools);
  return (
    entries.length <= 20 &&
    entries.every(
      ([key, pool]) =>
        backstopHeadKey(key) &&
        isRecord(pool) &&
        typeof pool.head === 'string' &&
        /^[0-9a-f]{40}$/.test(pool.head) &&
        time(pool.since) &&
        Array.isArray(pool.labels) &&
        pool.labels.length <= 20 &&
        pool.labels.every(
          (label) => typeof label === 'string' && label.length <= 64,
        ) &&
        count(pool.total) &&
        count(pool.free) &&
        (pool.orgUnreadable === undefined || pool.orgUnreadable === true),
    )
  );
}

function backstopHeads(heads: unknown): boolean {
  if (!isRecord(heads)) return false;
  const entries = Object.entries(heads);
  return (
    entries.length <= 20 &&
    entries.every(
      ([key, sha]) =>
        backstopHeadKey(key) &&
        typeof sha === 'string' &&
        /^[0-9a-f]{40}$/.test(sha),
    )
  );
}

export function elapsedTime(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

/**
 * The one note the desk gets when a live task session has cost more than the
 * project's factor times the median finished task (the owner, 2026-12-10): fixed
 * words, the slot, the session's first 8 characters, the issue number and two
 * amounts. Null when it is under, the median is not known yet, or the desk was
 * told of this session already. The session keeps working either way.
 */
export function costNote(
  book: CostBook,
  slot: string,
  agentId: string,
  issue: string | null,
  cost: number | null,
  estimate: 'list-price' | 'partial' | null = null,
): string | null {
  if (cost === null || book.told[agentId]) return null;
  const known = medianCost(book);
  if (!known || !(cost > TASK_PROJECT.costFactor * known.median)) return null;
  const dollars = (amount: number) => `$${amount.toFixed(2)}`;
  const spending = estimate
    ? `has a ${dollars(cost)} ${estimate === 'partial' ? 'partial ' : ''}list-price estimate`
    : `has spent ${dollars(cost)}`;
  return `TASK COST: the ${slot} session ${agentId.slice(0, 8)} ${issue ? `on issue ${issue}` : 'on no named issue'} ${spending}, over ${TASK_PROJECT.costFactor}x the median finished task (${dollars(known.median)} over ${known.count} tasks). It keeps working; this note comes once.`;
}
