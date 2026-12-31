// The launchd watch routes each alert by kind to its owner, the review seat,
// the desk or the local log. Messages carry fixed words and validated IDs.
import { priorityLabelled } from './priority-labels.ts';
import { startDecision } from './start-causes.ts';
import {
  OPS_HOOKS,
  PRODUCT,
  PROJECT,
  WATCH_ROUTE_OVERRIDES,
} from './project.ts';
import { declaredRoutes } from './declared-alerts.ts';
import {
  effectiveWatchRoutes,
  FACTORY_WATCH_KINDS,
  type WatchRoute as Route,
} from './watch-routes.ts';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { INCIDENT_KIND, OWNER_STEP } from './actions-budget.ts';
import { RATE_LIMIT_HINT, RATE_LIMIT_KIND } from './installation-rate-limit.ts';
import { BUILDER_SEATS } from './builders.ts';
import { conditionText } from './approved-waiting.ts';
import {
  DEADLINE_LINE,
  STALLED_LINE,
  UNROUTED_LINE,
  type LeadReason,
} from './pr-mover-lines.ts';
import { REVIEW_QUEUED_KIND, reviewQueuedHint } from './review-queued.ts';
import { HOST_UNANSWERED_KIND, hostUnansweredHint } from './watch-hosts.ts';
import { productQueueEngine } from './merge-queue/index.ts';
import type { Roster } from './product.ts';
import { runtimeFor, type AgentRuntime } from './runtime/index.ts';
import type { Runner } from './runner.ts';
import {
  BUILDER_ROLES,
  recipientProblem,
  reloadProblem,
  ROLE_LABEL,
  ROLE_NAMES,
  deskTag,
  sendBehavior,
} from './send.ts';

export { sendBehavior };

/** Most lines in one message (message hygiene: at most 8 lines). */
const MAX_LINES = 8;

const FACTORY_ROUTES: Readonly<Record<string, Route>> = effectiveWatchRoutes(
  WATCH_ROUTE_OVERRIDES,
);

/**
 * The alerts the project declares for its watch probes (declared-alerts.ts),
 * beside the factory's own; a declared kind that is one of the factory's is
 * left out, and its probe fails each watch pass.
 */
const declared = declaredRoutes(OPS_HOOKS.watchProbes, FACTORY_WATCH_KINDS);
export const DECLARED_ROUTES: Readonly<Record<string, Route>> = declared.routes;
export const ROUTES: Readonly<Record<string, Route>> = {
  ...FACTORY_ROUTES,
  ...DECLARED_ROUTES,
};

/** How long a `once` send is remembered: long after its run stops being the latest. */
const ONCE_KEPT_MIN = 90 * 24 * 60;

/** What the direct-send job leaves each tick: when it ran, and the keys (lineKey) of the due lines it could not deliver. */
export interface JobRecord {
  at: string;
  refused: string[];
  deferred?: DeferredNotice[];
}

/** Only fixed route names and validated subject identifiers may enter a new session's prompt. */
interface DeferredNotice {
  agent: string;
  role: keyof Roster;
  kind: string;
  subject: string;
  at: string;
}

const DEFER_ROLES = new Set<keyof Roster>(
  BUILDER_SEATS.map((seat) => seat.key),
);
const DEFER_TTL_MS = 24 * 60 * 60_000;
const AGENT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function validDeferred(notice: unknown): notice is DeferredNotice {
  if (!notice || typeof notice !== 'object') return false;
  const { agent, role, kind, subject, at } = notice as Partial<DeferredNotice>;
  return (
    typeof agent === 'string' &&
    AGENT_ID.test(agent) &&
    role !== undefined &&
    DEFER_ROLES.has(role) &&
    typeof kind === 'string' &&
    Object.hasOwn(ROUTES, kind) &&
    ['owner', 'platform', 'agent'].includes(ROUTES[kind]!.to) &&
    typeof subject === 'string' &&
    /^[a-z][a-z-]{0,30}:[a-zA-Z0-9][a-zA-Z0-9.-]{0,109}$/.test(subject) &&
    typeof at === 'string' &&
    Number.isFinite(Date.parse(at))
  );
}

const timely = (notice: DeferredNotice, now: Date) => {
  const age = now.getTime() - Date.parse(notice.at);
  return age >= 0 && age <= DEFER_TTL_MS;
};

const noticeText = (notice: DeferredNotice) =>
  `Watch notice for this seat: ${notice.kind} ${notice.subject}. Read the current watch or pull request state before acting.`;

export function deferredPrompts(
  job: JobRecord | null,
  agent: string,
  role: string,
  lastActivity: number,
  now: Date,
): string[] {
  return (job?.deferred ?? [])
    .filter(
      (notice) =>
        notice.agent === agent &&
        ROLE_LABEL[notice.role] === role &&
        timely(notice, now) &&
        Date.parse(notice.at) > lastActivity,
    )
    .map(noticeText);
}

/** A job that has not run for this long is dead: the lead's watcher takes its lines back. */
export const JOB_STALE_MIN = 10;

export function readJob(file: string): JobRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<JobRecord>;
    return typeof parsed.at === 'string' && Array.isArray(parsed.refused)
      ? {
          at: parsed.at,
          refused: parsed.refused.map(String),
          ...(Array.isArray(parsed.deferred)
            ? { deferred: parsed.deferred.filter(validDeferred) }
            : {}),
        }
      : null;
  } catch {
    return null;
  }
}

/**
 * The kinds a `--only` list names: `routed` is every kind in ROUTES (the
 * launchd job's list, so a route added later reaches its agent without anyone
 * editing the job's arguments), else a comma list.
 */
export function onlyKinds(only: string): Set<string> {
  return new Set(only === 'routed' ? Object.keys(ROUTES) : only.split(','));
}

/**
 * The lines a watch pass goes on with. With `--only`, just those kinds; a
 * `review-ready` line is the review queue's own input (review-request.ts) and
 * routes nowhere, so it stays exactly when the pass queues reviews (`--notify`,
 * reviews on, and `review-waiting` among the kinds) and is dropped otherwise,
 * so a diagnostic read never prints it (issue 505, item 1).
 */
export function kindLines(
  lines: readonly string[],
  only: ReadonlySet<string> | undefined,
  queuesReviews: boolean,
): string[] {
  const queues = queuesReviews && (!only || only.has('review-waiting'));
  return lines.filter((line) => {
    const kind = line.split(' ')[1] ?? '';
    if (kind === 'review-ready' && line.startsWith('ACTION ')) return queues;
    return !only || only.has(kind);
  });
}

/**
 * The lines the lead's Haiku watcher is left with: a routed kind goes straight
 * to its agent, so the lead is not woken for it as well (the lead's own
 * escalation, train-red-unclassified, is not routed).
 * That holds only while the job is alive and delivering: a job that has not
 * run for JOB_STALE_MIN minutes (or never ran) hands every routed line back,
 * and says so, and a line the job could not deliver (no live session for it,
 * the lead's included, or a failed send) stays too.
 */
/** Whether the direct-send job ran recently (within JOB_STALE_MIN, not in the future). */
export function isJobFresh(job: JobRecord | null, now: Date): boolean {
  if (!job) return false;
  const age = (now.getTime() - Date.parse(job.at)) / 60_000;
  return Number.isFinite(age) && age >= 0 && age <= JOB_STALE_MIN;
}

export function withoutRouted(
  lines: string[],
  job: JobRecord | null,
  now: Date,
  holdWatchJobStale = false,
): string[] {
  const routed = (line: string) =>
    (line.startsWith('ACTION ') || line.startsWith('INCIDENT ')) &&
    Object.hasOwn(ROUTES, line.split(' ')[1] ?? '');
  const age = job ? (now.getTime() - Date.parse(job.at)) / 60_000 : Infinity;
  if (!isJobFresh(job, now))
    return [
      ...lines,
      ...(!holdWatchJobStale && job && lines.some(routed)
        ? [
            `ACTION collector-stale collector:watch-job stale ${Math.max(0, Number.isFinite(age) ? Math.floor(age) : 0)}`,
          ]
        : []),
    ];
  const refused = new Set(job?.refused);
  return lines.filter(
    (line) => !routed(line) || refused.has(lineKey(line) ?? ''),
  );
}

type Sent = Record<string, string>;

/**
 * What `paseo ls` lists (archived sessions are left out), or why it could not
 * be read. A message to a retired session revives it (G6): a
 * brief that lags a recycle must wake nobody. The identity check is send.ts's;
 * only the lead can be woken here, after the same reload check as a direct send.
 * An unreadable list is no answer about any session: a runtime's daemon that
 * is still starting after a host restart fails the listing (issue 274).
 */
type Listing = { sessions: unknown[] } | { unreadable: string };

function listedSessions(run: Runner, runtime?: AgentRuntime): Listing {
  let sessions: unknown;
  try {
    sessions = runtimeFor(run, { runtime }).list();
  } catch (error) {
    // One bounded printable line: the log is read by the lead's watcher.
    const text = error instanceof Error ? error.message : String(error);
    const line = text
      .split('\n')[0]!
      .replace(/[^\x20-\x7e]/g, '?')
      .slice(0, 120);
    return { unreadable: line || 'no message' };
  }
  return Array.isArray(sessions)
    ? { sessions }
    : { unreadable: 'the runtime did not return a session list' };
}

/**
 * The builder roles that own a subject: its pull request's, or those of the
 * members of its train; of a queue draft, only those it checks.
 */
export function ownerRolesOf(
  state: {
    subjects: Record<
      string,
      { role?: string | null; fields: Record<string, unknown> } | undefined
    >;
  },
  subject: string,
): (keyof Roster)[] {
  const fields = state.subjects[subject]?.fields;
  const members = fields?.checking ?? fields?.members;
  const requests = subject.startsWith('train:')
    ? (Array.isArray(members) ? members : []).map(
        (member) => state.subjects[`pr:${Number(member)}`],
      )
    : [state.subjects[subject]];
  const roles = requests.flatMap((request) => {
    // The owner ID's role, else the one the body or the branch names.
    const name = request?.role ?? request?.fields.owner_role;
    return typeof name === 'string' && Object.hasOwn(ROLE_NAMES, name)
      ? [ROLE_NAMES[name]!]
      : [];
  });
  return [...new Set(roles)];
}

export interface NotifyDeps {
  run: Runner;
  runtime?: AgentRuntime;
  /** The texts of the raised escalations by subject (escalate.ts). */
  escalations?: ReadonlyMap<string, string>;
  /** A subject's labels in the ledger, for priority wording. */
  labels?: (subject: string) => readonly string[];
  /** `--behavior` of the send; defaults to sendBehavior(process.env). */
  behavior?: 'queue' | 'steer';
  deskContext?: (id: string) => string;
  /** The environment the project's run was started with; process.env when absent. */
  env?: NodeJS.ProcessEnv;
  now: Date;
  /** Where each line's last send is kept. */
  stateFile: string;
  /** Where the job records each tick (JobRecord); the lead's watcher reads it. */
  jobFile: string;
  roster: Roster | null;
  /** Roles the lead stopped in the team brief. */
  stopped?: ReadonlySet<string>;
  /**
   * The roles that own a subject (ownerRolesOf: the collector maps a body's
   * factory-owner marker to a role through the roster's history), for the routes sent
   * to `owner`. A message goes to the role's live session, never to the marker's
   * id: the marker is editable text, and a builder recycles at READY, so its id
   * is usually archived by the time a line is read (G6).
   */
  ownerRoles?: (subject: string) => (keyof Roster)[];
  /**
   * Kinds the lead acknowledged (watch-acks.ts): their due lines are recorded
   * as delivered and logged, not sent.
   */
  acknowledged?: (kind: string) => boolean;
  /**
   * Kinds whose probe read was incomplete this pass: keep existing sent keys so
   * a transient API failure does not clear and duplicate an active alert.
   */
  preserveKinds?: ReadonlySet<string>;
  /** Count a message delivered to the lead, with its lines' kinds (lead-messages.ts). */
  leadMessage?: (kinds: string[]) => void;
  out: (line: string) => void;
}

/** Kind, subject, state word, and value token: a new state (or new count when includeCount) is a new message. */
const CONFLICT = /^ACTION pr-conflict pr:([1-9]\d{0,9}) [0-9a-f]{40} 0$/;
const WAITING =
  /^ACTION approved-waiting pr:([1-9]\d{0,9}) ([0-9a-f]{40}):([\w.=,-]{1,300}) (\d+)$/;
/** Owner kinds whose line, with no live owner, waits for one instead of being spent. */
const UNTIL_TOLD = new Set(['pr-conflict']);
const CHECKS =
  /^ACTION checks-(?:not-requested|missing) pr:([1-9]\d{0,9}) ([0-9a-f]{40}) (\d+)$/;
const POOL_WAIT =
  /^ACTION runner-pool-wait pr:([1-9]\d{0,9}) ([0-9a-f]{40}):(\S+) (\d+) free:(\d+)\/(\d+) job:(\d+)( org-runners:unreadable)?$/;
const SELF_CHECK =
  /^ACTION review-self-check pr:([1-9]\d{0,9}) (g5|g6):([0-9a-f]{40}) ([a-z0-9,-]+)$/;
/** What a routed fix is for, in a `pr-deadline` or `pr-unrouted` hint. */
const fixText = (cause: string, number: string, head: string) =>
  cause === 'draft-red'
    ? `draft checks failed on #${number} at ${head.slice(0, 9)}`
    : cause === 'dequeue'
      ? `#${number} left the queue at ${head.slice(0, 9)} and needs a fix`
      : cause === 'self-check'
        ? `the Self-check of #${number} names another head than ${head.slice(0, 9)}`
        : `${cause.toUpperCase()} asked for changes on #${number} at ${head.slice(0, 9)} and no fix is pushed`;
const UNROUTED_HINT: Readonly<Record<LeadReason, string>> = {
  'no-seat':
    'its owner let the deadline pass and no builder seat is free to take it: fix it, free a seat, or hold it',
  'no-room':
    'its owner let the deadline pass and a builder seat is free, but the task runner cannot start it now (a session cap or a hold on fresh starts): the factory hands the fix over once a seat can start, unless you fix it or hold it first',
  'not-taken':
    'it was handed to a builder seat and no seat took it in time: free a seat, fix it, or hold it',
  missed:
    'the seat that took it over let its own deadline pass too: decide who fixes it, or hold it',
  refused:
    'the factory could not hand it to a seat (its owner markers, a decision, its owner or the session list changed): fix its markers, fix it, or hold it',
  'round-limit':
    'its review round limit is spent, so no seat gets it: decide whether a further round is allowed (crewmill review --extra-round) or hold it',
  'no-issue':
    'it links no open issue of a builder area, so no seat can take it: link one, fix it, or close it',
};
const MERGE_BASE =
  /^ACTION merge-base pr:([1-9]\d{0,9}) ([0-9a-f]{40}):([\w./,-]*) (\d+)$/;
const LINE = /^(?:ACTION|INCIDENT|DECISION) ([a-z][a-z-]*) (\S+) (\S+) (\S+)/;
/**
 * An alert the watch observed but held back this pass (a stale collector
 * during a live collect tick): it sends nothing and keeps the send marks of
 * its kind and subject, so the alert does not repeat when the hold lapses.
 */
const HELD = /^NOTE ([a-z][a-z-]*) (\S+) held \d+$/;

/** A line's identity across ticks: kind, subject and state word, plus count when the route opts in, never elapsed minutes/seconds. */
export function lineKey(line: string): string | null {
  const match = LINE.exec(line);
  if (!match) return null;
  const [, kind, subject, state, count] = match;
  if (kind === 'sweep-week') return `${kind} ${subject} ${count}`;
  if (kind === 'job-failing') return `${kind} ${subject}`;
  if (kind === 'merge-bypass-unreadable') return kind;
  return Object.hasOwn(ROUTES, kind!) && ROUTES[kind!]?.includeCount
    ? `${kind} ${subject} ${state} ${count}`
    : `${kind} ${subject} ${state}`;
}

function readSent(file: string): Sent {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Sent) : {};
  } catch {
    return {};
  }
}

/** A routed line on its way: what follows it in the message. */
interface Due {
  key: string;
  receipt?: string;
  line: string;
  hint?: string;
  deferredKeys?: string[];
}

/** Where a due line goes before the lead is the fallback, and what it says there. */
function addressees(
  kind: string,
  subject: string,
  line: string,
  deps: NotifyDeps,
  live: (role: keyof Roster) => boolean,
): { role: keyof Roster; hint?: string; line?: string }[] {
  const to = ROUTES[kind]!.to;
  if (kind === 'escalate') {
    const text = deps.escalations?.get(subject);
    return text ? [{ role: 'lead', line: `ESCALATE: ${text}` }] : [];
  }
  if (to === 'lead' && kind === REVIEW_QUEUED_KIND) {
    const hint = reviewQueuedHint(line);
    return hint ? [{ role: 'lead', hint }] : [];
  }
  if (to === 'lead' && kind === HOST_UNANSWERED_KIND) {
    const hint = hostUnansweredHint(line);
    return hint ? [{ role: 'lead', hint }] : [];
  }
  if (kind === 'pr-stalled') {
    const parsed = STALLED_LINE.exec(line);
    if (!parsed) return [];
    const [, number, state, head, minutes, tried] = parsed;
    return [
      {
        role: 'lead',
        hint: `https://github.com/${PRODUCT.repo}/pull/${number} has been ${state} for ${minutes} min at ${head!.slice(0, 9)}, and the factory has no action left on it (tried ${tried!.split(',').join(', ')}): hand it to a seat, rule on it, or hold it.`,
      },
    ];
  }
  if (to === 'lead' && kind === 'pr-unrouted') {
    const parsed = UNROUTED_LINE.exec(line);
    if (!parsed) return [];
    const [, number, cause, head, reason] = parsed;
    return [
      {
        role: 'lead',
        hint: `${fixText(cause!, number!, head!)}; ${UNROUTED_HINT[reason as LeadReason]}.`,
      },
    ];
  }
  if (to === 'lead')
    return [
      kind === 'queue-draft-no-ci'
        ? {
            role: 'lead',
            hint: productQueueEngine().notices.stackDequeueHint,
          }
        : kind === INCIDENT_KIND
          ? { role: 'lead', hint: OWNER_STEP }
          : kind === RATE_LIMIT_KIND
            ? { role: 'lead', hint: RATE_LIMIT_HINT }
            : kind === 'issue-never-starts'
              ? {
                  role: 'lead',
                  hint: `dispatch never starts it: ${startDecision(line.split(' ')[3] ?? '')}`,
                }
              : kind === 'issue-depends-unread'
                ? {
                    role: 'lead',
                    hint: 'its Depends on line names nothing dispatch reads, so it starts without waiting: write Depends on: #N or Depends on: issue N (comma separated) on a line of its own, or Depends on: none (crewmill status lists the line)',
                  }
                : kind === 'issue-no-seat'
                  ? {
                      role: 'lead',
                      hint: / capability /.test(line)
                        ? 'no builder slot has a capability it needs: change its needs label or close it'
                        : 'no builder can start it: relabel it with a builder role or close it',
                    }
                  : { role: 'lead' },
    ];
  if (to === 'reviewer') {
    const reviewer =
      /^ACTION review-waiting pr:[1-9]\d* (g5|g6):[0-9a-f]{40} \d+$/.exec(
        line,
      )?.[1];
    if (!reviewer) return [];
    return [
      { role: reviewer === 'g5' ? 'qualityReviewer' : 'securityReviewer' },
    ];
  }
  if (to === 'platform')
    return live('platform')
      ? [
          {
            role: 'platform',
            // Only the nightly's own kinds: a project's declared platform
            // alert is not a nightly duty.
            ...(kind.startsWith('nightly-') &&
            Object.hasOwn(FACTORY_ROUTES, kind)
              ? {
                  hint: 'your nightly duty (docs/OPERATIONS.md): file one flaky or bug issue, naming the spec file, for each failing test that has none',
                }
              : {}),
          },
        ]
      : [
          {
            role: 'lead',
            line: line.replace(/^ACTION /, 'INCIDENT '),
            hint: 'no live Platform session',
          },
        ];
  const queueDraft = /^train:q(\d+)$/.exec(subject)?.[1];
  const noOwner = {
    role: 'lead' as const,
    hint: `no live owner session: ${subject}`,
    ...(queueDraft && kind === 'train-red'
      ? { line: line.replace(/^ACTION /, 'INCIDENT ') }
      : {}),
  };
  if (to === 'agent') {
    const name = subject.slice('agent:'.length);
    const role = Object.hasOwn(ROLE_NAMES, name) ? ROLE_NAMES[name] : undefined;
    // The notice names the session over it: another one in the roster is not it.
    const over = / id:([0-9a-f]{8})\b/.exec(line)?.[1];
    if (
      !role ||
      !live(role) ||
      (over && !deps.roster?.[role]?.startsWith(over))
    )
      return [noOwner];
    return [
      {
        role,
        hint: 'at your next safe boundary, write RECYCLE-OK <item> <UTC time> as the first line of your handover and stop',
      },
    ];
  }
  const hint =
    kind === 'pr-blocked'
      ? `your pull request: crewmill-task show ${subject} says why`
      : kind === 'pr-waiting'
        ? 'check the pull request and its current workflow state'
        : queueDraft
          ? productQueueEngine().notices.draftWait(queueDraft)
          : 'check the pull request and its queue state';
  const owners = (deps.ownerRoles?.(subject) ?? []).filter((role) =>
    BUILDER_ROLES.has(role),
  );
  if (kind === 'pr-waiting')
    return owners.filter(live).map((role) => ({ role, hint }));
  if (kind === 'checks-not-requested' || kind === 'checks-missing') {
    const parsed = CHECKS.exec(line);
    if (!parsed) return [];
    const [, number, head, minutes] = parsed;
    const hint =
      kind === 'checks-not-requested'
        ? `#${number} is green at ${head!.slice(0, 9)} for ${minutes} min with no checks requested, so no review is asked. When this head is ready for review, run crewmill-task request-checks pr:${number} (once per review round).`
        : `required checks missing on head ${head!.slice(0, 9)} of #${number}, ${minutes} min after its checks were requested: a stall, not a wait. Rerun a cancelled cheap-stage job; for a requested check that was skipped or never created, run crewmill-task request-checks pr:${number} again.`;
    const builders = owners.filter(live);
    return builders.length
      ? builders.map((role) => ({ role, hint }))
      : [{ ...noOwner, hint }];
  }
  if (kind === 'runner-pool-wait') {
    const parsed = POOL_WAIT.exec(line);
    if (!parsed) return [];
    const [, number, head, pool, minutes, free, total, job, orgUnreadable] =
      parsed;
    const hint = `#${number}'s CI job ${job} at ${head!.slice(0, 9)} has waited ${minutes} min for a runner of the shared pool ${pool}: ${free} of ${total} runner${total === '1' ? '' : 's'} free${orgUnreadable ? " (the organisation's runners could not be read)" : ''}. The wait is the pool's, not your change's: do not re-run or push to restart it; keep working, and the checks start when a runner frees.`;
    return owners.filter(live).map((role) => ({ role, hint }));
  }
  if (kind === 'review-self-check') {
    const parsed = SELF_CHECK.exec(line);
    if (!parsed) return [];
    const [, number, gate, head, missing] = parsed;
    const ask = `crewmill review '${PRODUCT.repo}#${number}'`;
    const hint = `#${number} is green at ${head!.slice(0, 9)}, but its ${gate!.toUpperCase()} review cannot be asked: its Self-check is missing ${missing!.split(',').join(', ')}. Run ${ask} --checklist, add them to the body, then ${ask} --head ${head}.`;
    const live_ = owners.filter(live);
    return live_.length
      ? live_.map((role) => ({ role, hint }))
      : [{ ...noOwner, hint }];
  }
  if (kind === 'pr-deadline') {
    const parsed = DEADLINE_LINE.exec(line);
    if (!parsed) return [];
    const [, number, cause, head, due] = parsed;
    const step =
      cause === 'self-check'
        ? `run crewmill review '${PRODUCT.repo}#${number}' --checklist, update the Self-check for its head, then ask with --head ${head}`
        : 'push the fix';
    const hint = `${fixText(cause!, number!, head!)}: ${step} by ${due!.slice(11, 16)} UTC, or the factory hands it to another builder seat.`;
    return owners.filter(live).map((role) => ({ role, hint }));
  }
  if (kind === 'merge-base') {
    const parsed = MERGE_BASE.exec(line);
    if (!parsed) return [];
    const [, number, head, files, minutes] = parsed;
    const paths = files ? files.split(',') : [];
    const hint = `#${number} was approved at ${head!.slice(0, 9)} and has conflicted with ${PRODUCT.base} for ${minutes} min. Merge ${PRODUCT.base} into its branch, resolve the conflicts without other changes, and push: a clean merge keeps the approvals, and otherwise the factory asks the re-review of the merge once its checks pass.${paths.length ? ` Conflicting files include ${paths.join(', ')}.` : ' Could not list the conflicting files.'}`;
    // Only a live owner: a gone one's goes to a builder seat (seat-handoff.ts).
    return owners.filter(live).map((role) => ({ role, hint }));
  }
  if (kind === 'approved-waiting') {
    const parsed = WAITING.exec(line);
    if (!parsed) return [];
    const [, number, head, conditions, minutes] = parsed;
    const hint = `approved-waiting stall: #${number} has waited ${minutes} min in Mergify at ${head!.slice(0, 9)} on ${conditionText(conditions!)}. Rerun that check's job, or push; a check that keeps failing needs a fix.`;
    const live_ = owners.filter(live);
    return live_.length
      ? live_.map((role) => ({ role, hint }))
      : [{ ...noOwner, hint: `no live builder owns it. ${hint}` }];
  }
  if (kind === 'pr-conflict') {
    const number = CONFLICT.exec(line)?.[1];
    if (!number) return [];
    const hint = `#${number} conflicts with ${PRODUCT.base}. Merge ${PRODUCT.base}, push, request any re-review that ${PRODUCT.reviewGates.name} requires, then queue.`;
    // An owning builder that is not live is told once it is live again, so
    // nobody else pushes to its branch meanwhile.
    if (owners.length)
      return owners.filter(live).map((role) => ({ role, hint }));
    // An approved pull request no builder owns (the lead's own, or one with
    // no owner markers) was told to nobody: a priority revert sat
    // conflicted after both approvals (issue 505, item 3).
    const priority = priorityLabelled(deps.labels?.(subject) ?? []);
    return [
      {
        role: 'lead',
        hint: `${priority ? 'priority: ' : ''}no builder owns it. ${hint}`,
      },
    ];
  }
  const found = owners.map((role) => (live(role) ? { role, hint } : noOwner));
  if (!found.length)
    return [{ ...noOwner, hint: `no owner role named for ${subject}` }];
  // Two members without a live owner tell the lead once.
  return found.filter(
    (one, index) =>
      found.findIndex((other) => other.role === one.role) === index,
  );
}

/** Send the routed lines that are due; returns the lines sent. */
export function notifyRoutes(lines: string[], deps: NotifyDeps): string[] {
  const before = readSent(deps.stateFile);
  const next: Sent = {};
  for (const [key, at] of Object.entries(before)) {
    const kind = key.split(' ')[0]!;
    if (
      Object.hasOwn(ROUTES, kind) &&
      (deps.preserveKinds?.has(kind) ||
        (ROUTES[kind]?.once &&
          (kind === 'pr-conflict' ||
            (deps.now.getTime() - Date.parse(at)) / 60_000 <= ONCE_KEPT_MIN)))
    )
      next[key] = at;
  }
  for (const line of lines) {
    const [, kind, subject] = HELD.exec(line) ?? [];
    if (!kind || !Object.hasOwn(ROUTES, kind)) continue;
    const held = `${kind} ${subject}`;
    for (const [key, at] of Object.entries(before))
      if (key === held || key.startsWith(`${held} `)) next[key] = at;
  }
  let listing: Listing | undefined;
  const list = () =>
    (listing ??= listedSessions(
      deps.run,
      runtimeFor(deps.run, { runtime: deps.runtime, env: deps.env }),
    ));
  /** Why the session list could not be read this tick, or null. */
  const unreadable = () => {
    const read = list();
    return 'unreadable' in read ? read.unreadable : null;
  };
  let wakeLead = false;
  const sleeping = new Map<keyof Roster, string>();
  const problems = new Map<keyof Roster, string | null>();
  const stopped = (role: keyof Roster) => {
    const label = ROLE_LABEL[role];
    return label !== undefined && deps.stopped?.has(label);
  };
  const problem = (role: keyof Roster): string | null => {
    if (stopped(role)) return `the ${ROLE_LABEL[role]} role is stopped`;
    if (problems.has(role)) return problems.get(role) ?? null;
    const id = deps.roster?.[role];
    if (!id) return `the roster has no ${role}`;
    const read = list();
    if ('unreadable' in read) {
      const reason = `session list unreadable: ${read.unreadable}`;
      problems.set(role, reason);
      return reason;
    }
    const runtime = runtimeFor(deps.run, {
      runtime: deps.runtime,
      env: deps.env,
    });
    let checkedUnload = false;
    const why = recipientProblem(
      read.sessions,
      id,
      role,
      role === 'lead' || DEFER_ROLES.has(role)
        ? (closed) => {
            checkedUnload = true;
            const refusal = reloadProblem(deps.run, closed, runtime);
            if (!refusal) {
              if (role === 'lead') wakeLead = true;
              else sleeping.set(role, closed);
            }
            return refusal;
          }
        : undefined,
      deps.env,
    );
    const reason =
      why === null || checkedUnload
        ? why
        : `${id.slice(0, 8)} is not a listed ${PROJECT.team} ${ROLE_LABEL[role] ?? role} session: ${why}`;
    problems.set(role, reason);
    return reason;
  };
  const live = (role: keyof Roster) => problem(role) === null;
  const due = new Map<keyof Roster, Due[]>();
  /** Due lines kept for the next tick: no session could be checked for them. */
  const kept: string[] = [];
  for (const line of lines) {
    const match = LINE.exec(line);
    const route =
      match && Object.hasOwn(ROUTES, match[1]!) ? ROUTES[match[1]!] : undefined;
    if (!match || !route) continue;
    if (match[1] === 'pr-conflict' && !CONFLICT.test(line)) continue;
    // Resolve checks before deduplication. An owner receipt must not hide
    // the desk's first notice if that session has since closed.
    const key = lineKey(line)!;
    const checks = route.to !== 'log' && CHECKS.test(line);
    const unknown = checks && unreadable();
    const recipients =
      checks && !unknown
        ? addressees(match[1]!, match[2]!, line, deps, live)
        : undefined;
    const desk = `${key} desk`;
    // During an outage keep both destinations' receipts, including timed
    // routes. A fresh desk delivery already covers the lead's watcher.
    if (checks && !route.once && before[key]) next[key] = before[key];
    const receipts = route.once ? next : before;
    const useDesk =
      recipients?.[0]?.role === 'lead' || (unknown && receipts[desk]);
    const receipt = useDesk ? desk : key;
    const last = receipts[receipt];
    // A line still present keeps its last send, so it is not repeated early.
    if (last) next[receipt] = last;
    const waited = last
      ? (deps.now.getTime() - Date.parse(last)) / 60_000
      : Infinity;
    if (last && (route.everyMin === Infinity || waited < route.everyMin))
      continue;
    if (deps.acknowledged?.(match[1]!)) {
      deps.out(`acknowledged, not sent: ${line}`);
      next[receipt] = deps.now.toISOString();
      continue;
    }
    // Whose session is live is unknown, not "none": the line waits, with
    // its last send kept, for a tick that can read the list.
    if (route.to !== 'log') {
      const why = unreadable();
      if (why) {
        if (!kept.length) deps.out(`not sent: session list unreadable: ${why}`);
        deps.out(`kept for the next tick: ${line}`);
        kept.push(key);
        continue;
      }
    }
    const addresseesForLine =
      route.to === 'log'
        ? []
        : (recipients ?? addressees(match[1]!, match[2]!, line, deps, live));
    if (!addresseesForLine.length) {
      deps.out(`logged: ${line}`);
      // An owner that is not live now is told once it is: no receipt.
      if (!UNTIL_TOLD.has(match[1]!)) next[key] = deps.now.toISOString();
      continue;
    }
    for (const to of addresseesForLine)
      due.set(to.role, [
        ...(due.get(to.role) ?? []),
        {
          key,
          receipt,
          line: route.prefix
            ? line.replace(/^(ACTION|INCIDENT)/, route.prefix)
            : (to.line ?? line),
          hint: to.hint,
        },
      ]);
  }
  const deferred = new Map<string, DeferredNotice>();
  const deferredKey = (notice: DeferredNotice) =>
    `${notice.agent} ${notice.kind} ${notice.subject}`;
  for (const notice of readJob(deps.jobFile)?.deferred ?? []) {
    const stoppedRole = stopped(notice.role);
    if (
      !timely(notice, deps.now) ||
      (!stoppedRole && notice.agent !== deps.roster?.[notice.role])
    )
      continue;
    const why = problem(notice.role);
    const key = deferredKey(notice);
    if (why && !stoppedRole && !unreadable()) continue;
    deferred.set(key, notice);
    if (stoppedRole && notice.kind === 'pr-waiting') {
      deps.out(`logged: ${noticeText(notice)}`);
      deferred.delete(key);
      continue;
    }
    // A direct message may already have woken the session. A stopped seat
    // cannot take its notice, so transfer it to the lead's usual route.
    if (stoppedRole || (!why && !sleeping.has(notice.role))) {
      const recipient = stoppedRole ? 'lead' : notice.role;
      const items = due.get(recipient) ?? [];
      const prefix = `${notice.kind} ${notice.subject} `;
      const existing = items.find((item) => item.key.startsWith(prefix));
      if (existing) (existing.deferredKeys ??= []).push(key);
      else {
        const current = lines.find((line) => lineKey(line)?.startsWith(prefix));
        due.set(recipient, [
          {
            key: current ? lineKey(current)! : prefix.trimEnd(),
            line: current ?? noticeText(notice),
            hint: stoppedRole
              ? `the ${ROLE_LABEL[notice.role]} role is stopped`
              : undefined,
            deferredKeys: [key],
          },
          ...items,
        ]);
      }
    }
  }
  const sent = new Set<string>();
  // The lead's watcher keeps what the job could not deliver.
  const refused = new Set<string>(kept);
  const refuse = (items: Due[]) => {
    for (const item of items) refused.add(item.key);
  };
  for (const [role, items] of due) {
    const why = problem(role);
    if (why) {
      deps.out(`not sent: ${why}`);
      refuse(items);
      continue;
    }
    const batch = items.slice(0, MAX_LINES);
    const agent = sleeping.get(role);
    if (agent) {
      for (const item of items) {
        const [, kind, subject] = LINE.exec(item.line) ?? [];
        const notice = {
          agent,
          role,
          kind,
          subject,
          at: deps.now.toISOString(),
        };
        if (!validDeferred(notice)) {
          refuse([item]);
          continue;
        }
        const key = deferredKey(notice);
        if (!deferred.has(key)) {
          deferred.set(key, notice);
          deps.out(`deferred for ${role}: ${notice.kind} ${notice.subject}`);
        }
        next[item.receipt ?? item.key] = deps.now.toISOString();
      }
      continue;
    }
    // Never the default from outside an agent, which interrupts the turn.
    const id = deps.roster![role]!;
    const wake = role === 'lead' && wakeLead ? ' (waking unloaded lead)' : '';
    const message = `${deskTag(role, deps.env ?? process.env)}WATCH:${wake} ${batch.map((item) => [item.line, item.hint].filter(Boolean).join(' | ')).join(' | ')}`;
    const context = role === 'lead' ? (deps.deskContext?.(id) ?? '') : '';
    const result = runtimeFor(deps.run, {
      runtime: deps.runtime,
      env: deps.env,
    }).send(id, message + context, deps.behavior ?? sendBehavior(process.env));
    if (!result.delivered) {
      deps.out(
        `not sent to ${role}${wake}: paseo send failed: ${
          context
            ? 'desk notice was not delivered'
            : (result.error ?? '').split('\n')[0]?.slice(0, 120) || 'no message'
        }`,
      );
      refuse(batch);
      continue;
    }
    if (role === 'lead')
      deps.leadMessage?.(batch.map((item) => item.key.split(' ')[0]!));
    for (const item of batch) {
      for (const key of item.deferredKeys ?? []) deferred.delete(key);
      if (!item.deferredKeys || lineKey(item.line))
        next[item.receipt ?? item.key] = deps.now.toISOString();
      sent.add(item.line);
      deps.out(`sent to ${role}${wake}: ${item.line}`);
    }
  }
  const record: JobRecord = {
    at: deps.now.toISOString(),
    refused: [...refused],
    ...(deferred.size ? { deferred: [...deferred.values()] } : {}),
  };
  const jobTemp = `${deps.jobFile}.${process.pid}.tmp`;
  writeFileSync(jobTemp, JSON.stringify(record), { mode: 0o600 });
  renameSync(jobTemp, deps.jobFile);
  const temp = `${deps.stateFile}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(next, null, 2), { mode: 0o600 });
  renameSync(temp, deps.stateFile);
  return [...sent];
}
