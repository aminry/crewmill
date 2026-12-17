// The launchd watch routes each alert by kind to its owner, the review seat,
// the desk or the local log. Messages carry fixed words and validated IDs.
import { PRODUCT, PROJECT } from './project.ts';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { BUILDER_SEATS } from './builders.ts';
import type { Roster } from './product.ts';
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

/**
 * Which kinds go straight to whom, and how long before a line still present is
 * sent again: `owner`, the builder role that owns the pull request (or the
 * members of the train); `agent`, the agent the line is about; `platform`, the
 * Platform role, and the lead as an INCIDENT line when it has no live session;
 * `lead`. A line stops when its state changes. A `once` line is sent one time
 * for its subject and state, even if it goes and comes back (a re-run).
 */
export const ROUTES: Readonly<
  Record<
    string,
    {
      to: 'owner' | 'agent' | 'platform' | 'lead' | 'reviewer' | 'log';
      prefix?: 'INCIDENT' | 'DECISION';
      everyMin: number;
      once?: true;
      /** Include the 4th value token (fault/event/supply count) in the dedup key so count changes re-alert immediately. */
      includeCount?: true;
    }
  >
> = {
  'smoke-red': { to: 'lead', everyMin: Infinity, prefix: 'INCIDENT' },
  'health-not-ok': { to: 'lead', everyMin: Infinity },
  'release-runner-wait': { to: 'lead', everyMin: Infinity, once: true },
  'nightly-overdue': { to: 'lead', everyMin: Infinity },
  // No green full run on main for 12 h (main-health.ts): again every 24 h
  // while it lasts.
  'main-green-overdue': { to: 'lead', everyMin: 24 * 60 },
  'release-freeze-stale': { to: 'lead', everyMin: Infinity, once: true },
  'merge-bypass': { to: 'lead', everyMin: Infinity, once: true },
  'merge-bypass-unreadable': {
    to: 'lead',
    everyMin: Infinity,
    prefix: 'INCIDENT',
  },
  'app-product-checkout': { to: 'lead', everyMin: Infinity },
  'factory-release-ci': { to: 'lead', everyMin: Infinity, once: true },
  'collector-failing': { to: 'lead', everyMin: Infinity, prefix: 'INCIDENT' },
  'collector-stale': { to: 'lead', everyMin: Infinity, prefix: 'INCIDENT' },
  'agent-error': { to: 'lead', everyMin: Infinity, prefix: 'INCIDENT' },
  'ci-host-unreachable': { to: 'lead', everyMin: Infinity },
  'fleet-readiness-stale': { to: 'lead', everyMin: 60 },
  'factory-idle': { to: 'log', everyMin: Infinity },
  'pr-waiting': { to: 'owner', everyMin: Infinity },
  'pr-conflict': { to: 'owner', everyMin: Infinity, once: true },
  'gate-budget': { to: 'log', everyMin: Infinity },
  'reset-over-cap': { to: 'log', everyMin: Infinity },
  'train-red-unclassified': { to: 'log', everyMin: Infinity },
  'rm-recycle-due': { to: 'log', everyMin: Infinity },
  'ask-open': { to: 'lead', everyMin: Infinity, prefix: 'DECISION' },
  // An open issue no builder seat can start (a retired or unserved role label,
  // or a capability no builder slot has): once for each issue and label
  // (issue 4155).
  'issue-no-seat': {
    to: 'lead',
    everyMin: Infinity,
    once: true,
    includeCount: true,
  },
  'job-failing': { to: 'lead', everyMin: Infinity },
  'review-waiting': { to: 'reviewer', everyMin: Infinity },
  // Tell the builder when a landing stalled, went red or sits green.
  'train-green-unmerged': { to: 'owner', everyMin: 10 },
  'train-red': { to: 'owner', everyMin: 30 },
  'train-stalled': { to: 'owner', everyMin: 30 },
  'main-push-red': { to: 'lead', everyMin: 60 },
  'main-revert': { to: 'lead', everyMin: Infinity, once: true },
  'review-gates-red': { to: 'lead', everyMin: Infinity, once: true },
  // An open Mergify queue draft whose ci.yml ended startup_failure or never
  // started after 10 minutes (issue 2673): dequeue from stack top and requeue.
  'queue-draft-no-ci': { to: 'lead', everyMin: 30 },
  'staging-push-red': { to: 'lead', everyMin: 60 },
  // A GitHub limit all agents share is running out (watch-probes.ts): once a
  // limit window.
  'quota-low': { to: 'lead', everyMin: Infinity, once: true },
  // Two live sessions of a role, or two builders in one worktree.
  'duplicate-session': { to: 'lead', everyMin: 30 },
  'roster-refused': { to: 'lead', everyMin: Infinity },
  // An older session of the lead or a gate reviewer beside a
  // newer one: the recycle job only reports it. Once for each older session.
  'duplicate-seat': { to: 'lead', everyMin: Infinity, once: true },
  // An unloaded standing role holding work, or a builder with a heartbeat
  // still pending. An unloaded builder waiting on a claim or PR is normal.
  'agent-closed': { to: 'lead', everyMin: 30 },
  // A gate whose handover asks for its successor and that the recycle job has
  // not replaced: the lead looks.
  'gate-recycle-ready': { to: 'lead', everyMin: 60 },
  // The recycle job would start sessions without FACTORY_SCRATCH (scratch.ts): said
  // at once and hourly while the root stays refused (the lead, 2026-12-07).
  'scratch-root-refused': { to: 'lead', everyMin: 60 },
  // The latest program-folder backup left one or more git checkouts out (issue
  // 2455): once per snapshot day, repeating daily while still the latest backup.
  'backup-checkout-skipped': { to: 'lead', everyMin: 24 * 60 },
  // A failure class on the first train to carry it, and again on the second:
  // each line once (the lead, 2026-12-05).
  'failure-class-new': { to: 'lead', everyMin: Infinity, once: true },
  // A session over the context notice, told itself.
  'recycle-due': { to: 'agent', everyMin: 60 },
  // The scheduler blocked a ready pull request (its body, a moved head, a red
  // check, a crash): its owner reads `crewmill-task show` and acts. The line goes
  // once per block (it is gone when the state changes), and again after 2 hours.
  'pr-blocked': { to: 'owner', everyMin: 120 },
  // The nightly full run, which the Platform role reads (docs/OPERATIONS.md):
  // a red run once, and a daily reminder while none finishes or can be read.
  'nightly-red': { to: 'platform', everyMin: Infinity, once: true },
  // An engine's spec or a Lighthouse job red for the first time, once per
  // class, however many nights it stays red (nightly-classes.ts).
  'nightly-new-failure': { to: 'platform', everyMin: Infinity, once: true },
  'nightly-missing': { to: 'platform', everyMin: 24 * 60 },
  'nightly-unreadable': { to: 'platform', everyMin: 24 * 60 },
  // Hardware health alerts (issue 2582): deduplicated across
  // watch restarts in watch-notified.json; count-bearing lines re-alert as soon
  // as the count changes, and all repeat daily while still open.
  'hw-psu-ac': { to: 'lead', everyMin: 24 * 60, includeCount: true },
  'hw-psu-state': { to: 'lead', everyMin: 24 * 60, includeCount: true },
  'hw-psu-redundancy': { to: 'lead', everyMin: 24 * 60, includeCount: true },
  'hw-sel-ac-lost': { to: 'lead', everyMin: 24 * 60, includeCount: true },
  'hw-battery': { to: 'lead', everyMin: 24 * 60, includeCount: true },
  'hw-battery-acked': { to: 'lead', everyMin: 24 * 60, includeCount: true },
  'hw-sensors-stale': { to: 'lead', everyMin: 24 * 60 },
  'hw-collector-stale': { to: 'lead', everyMin: 24 * 60 },
  'hw-collector-failed': { to: 'lead', everyMin: 24 * 60 },
  'hw-exporter-down': { to: 'lead', everyMin: 24 * 60 },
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
 * The lines the lead's Haiku watcher is left with: a routed kind goes straight
 * to its agent, so the lead is not woken for it as well (the lead's own
 * escalation, train-red-unclassified, is not routed).
 * That holds only while the job is alive and delivering: a job that has not
 * run for JOB_STALE_MIN minutes (or never ran) hands every routed line back,
 * and says so, and a line the job could not deliver (no live session for it,
 * the lead's included, or a failed send) stays too (G5 and G6 on #1507).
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
): string[] {
  const routed = (line: string) =>
    (line.startsWith('ACTION ') || line.startsWith('INCIDENT ')) &&
    Object.hasOwn(ROUTES, line.split(' ')[1] ?? '');
  const age = job ? (now.getTime() - Date.parse(job.at)) / 60_000 : Infinity;
  if (!isJobFresh(job, now))
    return [
      ...lines,
      ...(job && lines.some(routed)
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
 * What `paseo ls` lists (archived sessions are left out), or null when it
 * cannot be read. A message to a retired session revives it (G6 on #1493): a
 * brief that lags a recycle must wake nobody. The identity check is send.ts's;
 * unlike `crewmill send`, this timed job never reloads an unloaded session.
 */
function listedSessions(run: Runner): unknown {
  const listed = run('paseo', ['ls', '--json', '--background']);
  if (listed.code !== 0) return null;
  try {
    return JSON.parse(listed.stdout);
  } catch {
    return null;
  }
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
   * is usually archived by the time a line is read (G6, #1587).
   */
  ownerRoles?: (subject: string) => (keyof Roster)[];
  out: (line: string) => void;
}

/** Kind, subject, state word, and value token: a new state (or new count when includeCount) is a new message. */
const CONFLICT = /^ACTION pr-conflict pr:([1-9]\d{0,9}) [0-9a-f]{40} 0$/;
const LINE = /^(?:ACTION|INCIDENT|DECISION) ([a-z][a-z-]*) (\S+) (\S+) (\S+)/;

/** A line's identity across ticks: kind, subject and state word, plus count when the route opts in, never elapsed minutes/seconds. */
export function lineKey(line: string): string | null {
  const match = LINE.exec(line);
  if (!match) return null;
  const [, kind, subject, state, count] = match;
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
  if (to === 'lead')
    return [
      kind === 'queue-draft-no-ci'
        ? {
            role: 'lead',
            hint: 'dequeue from the top of that stack (@mergifyio dequeue) and queue them again in order',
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
            hint: 'your nightly duty (docs/OPERATIONS.md): file one flaky or bug issue, naming the spec file, for each failing test that has none',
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
          ? `your pull request is in Mergify's queue (draft #${queueDraft}): its page shows the queue state, and a dequeue after a failed draft is reported there`
          : 'check the pull request and its queue state';
  const owners = (deps.ownerRoles?.(subject) ?? []).filter((role) =>
    BUILDER_ROLES.has(role),
  );
  if (kind === 'pr-waiting')
    return owners.filter(live).map((role) => ({ role, hint }));
  if (kind === 'pr-conflict') {
    const number = CONFLICT.exec(line)?.[1];
    if (!number) return [];
    return owners.filter(live).map((role) => ({
      role,
      hint: `#${number} conflicts with ${PRODUCT.base}. Merge ${PRODUCT.base}, push, request any re-review that ${PRODUCT.reviewGates.name} requires, then queue.`,
    }));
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
      ROUTES[kind]?.once &&
      (kind === 'pr-conflict' ||
        (deps.now.getTime() - Date.parse(at)) / 60_000 <= ONCE_KEPT_MIN)
    )
      next[key] = at;
  }
  let sessions: unknown;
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
    if (sessions === undefined) sessions = listedSessions(deps.run);
    const why = recipientProblem(
      sessions,
      id,
      role,
      DEFER_ROLES.has(role)
        ? (closed) => {
            const refusal = reloadProblem(deps.run, closed);
            if (!refusal) sleeping.set(role, closed);
            return refusal;
          }
        : undefined,
    );
    const reason =
      why === null
        ? null
        : `${id.slice(0, 8)} is not a listed ${PROJECT.team} ${ROLE_LABEL[role] ?? role} session (archived, or the brief lags a recycle)`;
    problems.set(role, reason);
    return reason;
  };
  const live = (role: keyof Roster) => problem(role) === null;
  const due = new Map<keyof Roster, Due[]>();
  for (const line of lines) {
    const match = LINE.exec(line);
    const route =
      match && Object.hasOwn(ROUTES, match[1]!) ? ROUTES[match[1]!] : undefined;
    if (!match || !route) continue;
    if (match[1] === 'pr-conflict' && !CONFLICT.test(line)) continue;
    const key = lineKey(line)!;
    const last = route.once ? next[key] : before[key];
    // A line still present keeps its last send, so it is not repeated early.
    if (last) next[key] = last;
    const waited = last
      ? (deps.now.getTime() - Date.parse(last)) / 60_000
      : Infinity;
    if (last && (route.everyMin === Infinity || waited < route.everyMin))
      continue;
    const addresseesForLine =
      route.to === 'log'
        ? []
        : addressees(match[1]!, match[2]!, line, deps, live);
    if (!addresseesForLine.length) {
      deps.out(`logged: ${line}`);
      if (match[1] !== 'pr-conflict') next[key] = deps.now.toISOString();
      continue;
    }
    for (const to of addresseesForLine)
      due.set(to.role, [
        ...(due.get(to.role) ?? []),
        {
          key,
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
    if (why && !stoppedRole && sessions !== null) continue;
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
  const refused = new Set<string>();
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
        next[item.key] = deps.now.toISOString();
      }
      continue;
    }
    // Never the default from outside an agent, which interrupts the turn.
    const id = deps.roster![role]!;
    const message = `${deskTag(role, deps.env ?? process.env)}WATCH: ${batch.map((item) => [item.line, item.hint].filter(Boolean).join(' | ')).join(' | ')}`;
    const context = role === 'lead' ? (deps.deskContext?.(id) ?? '') : '';
    const result = deps.run('paseo', [
      'send',
      id,
      message + context,
      '--behavior',
      deps.behavior ?? sendBehavior(process.env),
      '--no-wait',
    ]);
    if (result.code !== 0) {
      deps.out(
        `not sent to ${role}: paseo send failed: ${
          context
            ? 'desk notice was not delivered'
            : result.stderr.trim().split('\n')[0]?.slice(0, 120) || 'no message'
        }`,
      );
      refuse(batch);
      continue;
    }
    for (const item of batch) {
      for (const key of item.deferredKeys ?? []) deferred.delete(key);
      if (!item.deferredKeys || lineKey(item.line))
        next[item.key] = deps.now.toISOString();
      sent.add(item.line);
      deps.out(`sent to ${role}: ${item.line}`);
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
