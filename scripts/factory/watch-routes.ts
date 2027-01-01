// The factory's own watch alert routes and their project-level overrides.
// Kept free of project.ts imports so project schema validation, operating
// settings and watch-notify.ts can all read the same canonical kind table.
import type { WatchRouteOverride, WatchRouteTarget } from './project-types.ts';

export type { WatchRouteOverride, WatchRouteTarget };

/**
 * Which kinds go straight to whom, and how long before a line still present is
 * sent again: `owner`, the builder role that owns the pull request (or the
 * members of the train); `agent`, the agent the line is about; `platform`, the
 * Platform role, and the lead as an INCIDENT line when it has no live session;
 * `lead`. A line stops when its state changes. A `once` line is sent one time
 * for its subject and state, even if it goes and comes back (a re-run).
 */
export type WatchRoute = {
  to: WatchRouteTarget;
  prefix?: 'INCIDENT' | 'DECISION';
  everyMin: number;
  once?: true;
  /** Include the 4th value token (fault/event/supply count) in the dedup key so count changes re-alert immediately. */
  includeCount?: true;
};

export const WATCH_ROUTE_TARGETS: readonly WatchRouteTarget[] = [
  'owner',
  'agent',
  'platform',
  'lead',
  'reviewer',
  'log',
];

export const DEFAULT_FACTORY_ROUTES: Readonly<Record<string, WatchRoute>> = {
  'smoke-red': { to: 'lead', everyMin: Infinity, prefix: 'INCIDENT' },
  // The product's landing job cannot read its history or has not deployed
  // (the actions hook's landing:health): once per reason while it lasts.
  'landing-health-red': { to: 'lead', everyMin: Infinity },
  'health-not-ok': { to: 'lead', everyMin: Infinity },
  'release-runner-wait': { to: 'lead', everyMin: Infinity, once: true },
  // A workflow run queued over an hour whose runs-on labels no online runner
  // carries (issue 306): once per run, cleared when the run starts or ends.
  'queued-no-runner': { to: 'lead', everyMin: Infinity },
  'nightly-overdue': { to: 'lead', everyMin: Infinity },
  // No green full run on main for 12 h (main-health.ts): again every 24 h
  // while it lasts.
  'quarantine-pressure': { to: 'lead', everyMin: 24 * 60 },
  'quarantine-streak': { to: 'lead', everyMin: 24 * 60 },
  'main-green-overdue': { to: 'lead', everyMin: 24 * 60 },
  'main-health-pause-lifted': { to: 'lead', everyMin: Infinity, once: true },
  'main-safety-replay-failed': {
    to: 'lead',
    everyMin: Infinity,
    once: true,
    prefix: 'INCIDENT',
  },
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
  // A queued head Mergify waits on for good: a required queue check ended
  // without success or never ran (approved-waiting.ts). Once per head and
  // set of conditions, to its owner or, with no live builder owner, the lead.
  'approved-waiting': { to: 'owner', everyMin: Infinity, once: true },
  // Under a check request (check-request.ts): a green head nobody asked
  // checks for past the hand-off wait, and a requested head a required check
  // never ran on. Once per head to its live owner, then to the desk if the owner closes.
  'checks-not-requested': { to: 'owner', everyMin: Infinity, once: true },
  'checks-missing': { to: 'owner', everyMin: Infinity, once: true },
  // A pull request's CI job queued past its pool's limit while every runner
  // of the shared self-hosted pool is busy (runner-pools.ts, issue 3 rule 7):
  // once per head and pool, to its live owner, so a wait that is the pool's
  // is not taken for a broken change. The lead is not told.
  'runner-pool-wait': { to: 'owner', everyMin: Infinity, once: true },
  'gate-budget': { to: 'log', everyMin: Infinity },
  'reset-over-cap': { to: 'log', everyMin: Infinity },
  'train-red-unclassified': { to: 'log', everyMin: Infinity },
  'rm-recycle-due': { to: 'log', everyMin: Infinity },
  'ask-open': { to: 'lead', everyMin: Infinity, prefix: 'DECISION' },
  // An open issue no builder seat can start (a retired or unserved role label,
  // or a capability no builder slot has): once for each issue and label.
  'issue-no-seat': {
    to: 'lead',
    everyMin: Infinity,
    once: true,
    includeCount: true,
  },
  // Any other open issue dispatch skips for a lasting cause (a missing role
  // or wave label, a landing that left it open, a dependency that can no
  // longer end): once for each issue and cause.
  'issue-never-starts': { to: 'lead', everyMin: Infinity, once: true },
  // An open issue with a `Depends on:` line that names nothing dispatch
  // reads, so it starts without waiting (issue 362): once for each issue.
  'issue-depends-unread': { to: 'lead', everyMin: Infinity, once: true },
  // A contract test whose slowest of the installation's last contract runs
  // used over 80% of its time limit (contract-times.ts): once for each test.
  'contract-test-slow': { to: 'lead', everyMin: Infinity, once: true },
  'job-failing': { to: 'lead', everyMin: Infinity },
  // The runtime's daemon down past its limit, which the jobs skip their
  // ticks without (watch-runtime.ts): once while it is down, and once in the
  // half hour after it is back, which a lead that runs on it can take.
  'runtime-down': { to: 'lead', everyMin: Infinity },
  // A remote host with this project's turns that has not answered the
  // supervisor for 5 minutes (watch-hosts.ts): again every hour while it
  // lasts, and once when it answers again. The probe holds a new outage
  // within the hour after the last one told, so a host that comes and goes
  // is told at most once an hour.
  'host-unanswered': { to: 'lead', everyMin: 60 },
  'review-waiting': { to: 'reviewer', everyMin: Infinity },
  // A final review request queued past `notices.reviewQueuedMin` (review-queued.ts):
  // to the lead, since a review backlog is the factory's to clear, once per
  // request and reason, and again when the reason changes.
  'review-queued': { to: 'lead', everyMin: Infinity },
  // A cause a factory pass cannot handle (escalate.ts): to the lead once per
  // key, again only while it stays raised for four more hours.
  escalate: { to: 'lead', everyMin: 240 },
  // A green head's owed review the factory cannot ask (the review-ready pass
  // of a ready pull request, pr-mover.ts of a draft): its Self-check lacks
  // more than the head line. Once per head and gate, to its owner.
  'review-self-check': { to: 'owner', everyMin: Infinity, once: true },
  // A pull request state the mover has no action left on, past twice its
  // limit (pr-mover.ts): once per head and state, to the lead to decide.
  'pr-stalled': {
    to: 'lead',
    everyMin: Infinity,
    once: true,
    prefix: 'DECISION',
  },
  // The pull request mover's routing of a fix (a CHANGES verdict, a stale
  // Self-check head; pr-mover.ts build step 3): its live owner's deadline,
  // once per deadline, and a fix no seat could take, to the lead once per
  // head, cause and reason.
  'pr-deadline': {
    to: 'owner',
    everyMin: Infinity,
    once: true,
    includeCount: true,
  },
  'pr-unrouted': {
    to: 'lead',
    everyMin: Infinity,
    once: true,
    includeCount: true,
  },
  // An approved pull request still conflicting with the base past its limit
  // (pr-mover.ts, `approved-dirty`): once per head, to its live builder owner
  // only, with the conflicting paths. A gone owner's goes to a seat instead.
  'merge-base': { to: 'owner', everyMin: Infinity, once: true },
  // Tell the builder when a landing stalled, went red or sits green.
  'train-green-unmerged': { to: 'owner', everyMin: 10 },
  'train-red': { to: 'owner', everyMin: 30 },
  'train-stalled': { to: 'owner', everyMin: 30 },
  'main-push-red': { to: 'lead', everyMin: 60 },
  'main-revert': { to: 'lead', everyMin: Infinity, once: true },
  'review-gates-red': { to: 'lead', everyMin: Infinity, once: true },
  // GitHub installation HTTP 403 rate limits failing multiple Review gates runs
  // at once: one grouped alert holding per-run review-gates-red alerts until a
  // subsequent Review gates run succeeds (installation-rate-limit.ts).
  'review-gates-rate-limit': { to: 'lead', everyMin: 24 * 60 },
  // The account's Actions budget or artifact quota stops runs:
  // one incident for every run it fails, which holds their own alerts
  // (actions-budget.ts); again daily while it lasts.
  'actions-budget': { to: 'lead', everyMin: 24 * 60, prefix: 'INCIDENT' },
  // An open Mergify queue draft whose ci.yml ended startup_failure or never
  // started after 10 minutes: dequeue from stack top and requeue.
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
  'host-memory': { to: 'lead', everyMin: 24 * 60, once: true },
  'disk-low': { to: 'lead', everyMin: Infinity },
  'schedule-missing': { to: 'lead', everyMin: Infinity },
  'watch-history-unreadable': { to: 'lead', everyMin: Infinity },
  'disk-falling': { to: 'lead', everyMin: Infinity },
  'sweep-week': { to: 'lead', everyMin: Infinity, once: true },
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
  // An engine's spec or a budget job red for the first time, once per
  // class, however many nights it stays red (nightly-classes.ts).
  'nightly-new-failure': { to: 'platform', everyMin: Infinity, once: true },
  'nightly-missing': { to: 'platform', everyMin: 24 * 60 },
  'nightly-unreadable': { to: 'platform', everyMin: 24 * 60 },
  // Hardware health alerts: deduplicated across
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
  // The hook decides when to alert. Changing readings share one hourly key.
  'hw-cpu-pressure': { to: 'lead', everyMin: 60 },
};

export const FACTORY_WATCH_KINDS: ReadonlySet<string> = new Set(
  Object.keys(DEFAULT_FACTORY_ROUTES),
);

/** Merge project/operating overrides onto the factory's own watch routes. */
export function effectiveWatchRoutes(
  overrides: Readonly<Record<string, WatchRouteOverride>> = {},
): Record<string, WatchRoute> {
  const routes: Record<string, WatchRoute> = {};
  for (const [kind, base] of Object.entries(DEFAULT_FACTORY_ROUTES)) {
    const override = Object.hasOwn(overrides, kind)
      ? overrides[kind]
      : undefined;
    if (!override) {
      routes[kind] = base;
      continue;
    }
    const route: WatchRoute = {
      ...base,
      ...(override.to !== undefined ? { to: override.to } : {}),
      ...(override.everyMin !== undefined
        ? {
            everyMin: override.everyMin === null ? Infinity : override.everyMin,
          }
        : {}),
    };
    if (override.once === true) route.once = true;
    else if (override.once === false) delete route.once;
    routes[kind] = route;
  }
  return routes;
}

export interface WatchRouteDisplay {
  to: WatchRouteTarget;
  everyMin: number | null;
  once?: true;
}

/** JSON-serializable effective routes for `crewmill config show` and audit events. */
export function watchRoutesDisplay(
  overrides: Readonly<Record<string, WatchRouteOverride>> = {},
): Record<string, WatchRouteDisplay> {
  const effective = effectiveWatchRoutes(overrides);
  return Object.fromEntries(
    Object.entries(effective).map(([kind, route]) => [
      kind,
      {
        to: route.to,
        everyMin: Number.isFinite(route.everyMin) ? route.everyMin : null,
        ...(route.once ? { once: true as const } : {}),
      },
    ]),
  );
}
