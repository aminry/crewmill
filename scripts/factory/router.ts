// The headroom router: which account a new
// session of a builder, G5, G6 or the desk starts on, and where a session
// stuck at its usage limit is replaced. It replaced pickEntry and
// replacementFor, which took the first account of a fixed list that passed a
// yes/no test: on 2026-12-16 from 14:00 to 18:00Z that put 36 starts on Codex,
// 14 of them in the 18Z hour, flapping back to it each time it dipped under its
// pace line, while it was heading for 165% of its week.
//
// For each role it works in four steps.
// 1. Hard rules: an entry the agent runtime cannot start (runtime-providers.ts),
//    G6 never on Codex (entriesOf), ended subscriptions and
//    reserved accounts (accountExclusion), limits seen in real errors
//    (capacity.json), and current usage at 100% (less `margin` for second
//    sessions) on either the 5-hour or weekly window. Projected quota never
//    blocks a start.
// For builder starts and replacements, builderFallbackOrder opens one group
// at a time after hard exclusions. Fresh starts may use weeklyRemaining
// instead of steps 2-4, keeping a held account inside the remaining-share band.
//
// 2. The target: an account whose projected use at its weekly reset (B1,
//    usage-projection.ts), with one more session of the role, passes the
//    target is ruled out, unless it is the last option. With no fresh
//    projection the reading against its pace line stands in for it.
// 3. The rank: the policy's preferred accounts while they stay within target,
//    then the others within target, then accounts with no reading, then the
//    ones over target. Inside a tier, by headroom, with the role's own order as
//    the tie-break inside the band. For a builder, an account in the
//    policy's `builderLastResort` is a candidate only when a hard rule rules
//    out every other account (being over target does not). Starts already
//    placed in the same tick
//    divide an account's headroom, so the starts of one tick spread across
//    accounts in proportion to headroom.
// 4. No flapping: a role keeps its choice for the dwell unless a hard rule
//    fires on it, and after that switches only to a better tier or to an
//    account better by more than the band. The choice is the latest `route:`
//    event of the role (every start writes one), so it survives restarts.
//
// A working session is never moved: only a new session, or one stuck at its
// limit, takes a route.
import type { FactoryState } from './fold.ts';
import { GATES, isBuilderRole, seatOf, USAGE_POLICY } from './project.ts';
import { GEMINI_CLI, KNOWN_ACCOUNTS } from './model-routes.ts';
import { routingSettings } from './project-operations.ts';
import type { RoutingSettings } from './project-types.ts';
import type { Draft } from './state.ts';
import {
  accountExclusion,
  accountOf,
  entriesOf,
  expiredAt,
  limitedUntil,
  REPLACE_GAP_MS,
  type Accounts,
  type Entry,
  type Routes,
} from './capacity.ts';
import {
  accountEndsAt,
  routingReadings,
  usageExhausted,
  usageText,
  type FactorySessions,
  type HistoryEntry,
  type UsageReadings,
} from './usage.ts';
import {
  projectionLines,
  resetErrors,
  projectUsage,
  staleAfterMs,
  type AccountProjection,
} from './usage-projection.ts';
import { cannotStart, type ProvidersReading } from './runtime-providers.ts';

const HOUR = 60 * 60_000;
const WEEK = 7 * 24 * HOUR;

export type RoutePolicy = RoutingSettings;

export const routePolicy = (): RoutePolicy => routingSettings(USAGE_POLICY);

// Before enough history exists to price a start, reserve one weekly
// percentage point so repeated launches cannot consume the same headroom.
const DEFAULT_START_COST_PCT = 1;

/** A role's current choice: the account and since when it has held it. */
export interface Choice {
  account: string;
  since: string;
}

/** Where an account's weekly figure comes from. */
type Basis =
  /** B1's projection at reset, with one more session of the role when its cost is known. */
  | 'projection'
  /** No fresh projection: the latest reading against its pace line. */
  | 'pace'
  /** A subscription that ends before its week does: not paced. */
  | 'unpaced'
  /** No weekly reading at all: never taken as zero. */
  | 'unknown';

/** One account a role may start on, as the router sees it. */
export interface Candidate {
  account: string;
  /** The role's first entry on the account. */
  entry: Entry;
  /** The entry's place in the role's list. */
  index: number;
  /** Why a hard rule rules it out, when one does. */
  hard: string | null;
  /** The hard rule came from a reading or an exclusion, not only a limit error (so the start waits). */
  defers: boolean;
  /** The limit's reset, when a limit rules it out. */
  until: string | null;
  basis: Basis;
  /** The weekly use the target is judged on: projected at reset, or used now. */
  pct: number | null;
  /** The line `pct` is judged against: the target, or the pace line. */
  linePct: number | null;
  /** `linePct - pct`: the room left; null when unknown. */
  headroom: number | null;
  over: boolean;
  preferred: boolean;
  /** A builder's last resort: open only when every other account is ruled out by a hard rule. */
  lastResort: boolean;
  fallbackIndex?: number;
  remainingPct?: number;
  afterPlannedPct?: number;
  /** Starts this tick has already placed on the account. */
  planned: number;
  /** -1 end-of-window boost, 0 preferred, 1 other within target, 2 unknown, 3 over target. */
  tier: number;
  /** The ranking key: headroom shared among this tick's starts. */
  share: number;
}

function creditReason(
  candidates: Candidate[],
  weekly: boolean,
  ordered: boolean,
): string {
  const mode = weekly ? 'weeklyRemaining' : 'projected';
  const shares = candidates.map((one) => {
    const remaining =
      one.account === GEMINI_CLI
        ? 'per use'
        : one.remainingPct === undefined
          ? 'unknown'
          : pct(one.remainingPct);
    const rule =
      one.hard ??
      (one.fallbackIndex !== undefined
        ? 'fallback ' + (one.fallbackIndex + 1)
        : '');
    return one.account + ' ' + remaining + (rule ? ' (' + rule + ')' : '');
  });
  return (
    mode +
    (ordered ? ' ordered fallback' : '') +
    ' weekly left: ' +
    shares.join(', ')
  );
}

function byRemaining(
  open: Candidate[],
  held: Choice | null,
  bandPct: number,
): Candidate {
  const best = Math.max(...open.map((one) => one.afterPlannedPct ?? -Infinity));
  const current = open.find((one) => one.account === held?.account);
  if (
    current?.afterPlannedPct !== undefined &&
    best - current.afterPlannedPct <= bandPct
  )
    return current;
  return open.find((one) => one.afterPlannedPct === best) ?? open[0]!;
}

export function openCandidates(candidates: Candidate[], builderStart: boolean) {
  const unruled = candidates.filter((one) => !one.hard);
  const ordinary = unruled.filter((one) => one.fallbackIndex === undefined);
  if (!ordinary.length && unruled.length) {
    const first = Math.min(...unruled.map((one) => one.fallbackIndex!));
    return unruled.filter((one) => one.fallbackIndex === first);
  }
  // A builder's last resort opens only when a hard rule rules out every
  // other account (owner, 2026-12-22: Claude last for builders).
  const allOpen = ordinary.some((one) => !one.lastResort)
    ? ordinary.filter((one) => !one.lastResort)
    : ordinary;
  // For builders, prefer accounts within target so an over-target held choice
  // switches immediately when another account has room, but never hold a
  // builder back when every open account projects over target.
  return builderStart && allOpen.some((one) => !one.over)
    ? allOpen.filter((one) => !one.over)
    : allOpen;
}

export type Route =
  | {
      entry: Entry;
      account: string;
      /** False only when every entry is limited by errors alone: the first entry, as before the router. */
      room: boolean;
      builderPolicyApplied?: boolean;
      /** The account the role held before, when this route switches away from it. */
      switchedFrom: string | null;
      /** Since when the role has held this account. */
      since: string;
      /** Why, in plain words. */
      reason: string;
      candidates: Candidate[];
    }
  | { entry: null; reason: string; candidates: Candidate[] };

export function nextReset(candidates: readonly Candidate[]) {
  return candidates
    .flatMap((one) => (one.until ? [one.until] : []))
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
}

const pct = (value: number) => `${Math.round(value)}%`;
const clock = (at: string | number) =>
  new Date(at).toISOString().slice(11, 16) + 'Z';

/** The ranking key: an account's headroom shared with the starts already placed on it this tick. */
function shareOf(headroom: number | null, planned: number): number {
  if (headroom === null) return 0;
  return headroom >= 0 ? headroom / (1 + planned) : headroom * (1 + planned);
}

export interface RouterInput {
  routes: Routes;
  accounts: Accounts;
  usage: UsageReadings;
  history: readonly HistoryEntry[];
  /** Live account usage from the task runner listing, or from the latest poll when displaying status. */
  sessions?: FactorySessions | null;
  now: Date;
  inactiveRoles?: ReadonlySet<string>;
  /** The fold, for each role's latest `route:` event; none means no choice is held. */
  state?: FactoryState | null;
  policy?: RoutePolicy;
  /**
   * The providers the agent runtime can start, read when a role is first
   * routed (runtime-providers.ts); none, or null, skips no entry.
   */
  providers?: () => ProvidersReading | null;
}

/** The latest choice a `route:` event recorded for a role, if any. */
export function heldChoice(
  state: FactoryState | null | undefined,
  role: string,
): Choice | null {
  const fields = state?.subjects[`route:${role}`]?.fields;
  const account = fields?.account;
  const since = fields?.since;
  return typeof account === 'string' &&
    typeof since === 'string' &&
    Number.isFinite(Date.parse(since))
    ? { account, since }
    : null;
}

/**
 * One tick's router: the accounts' projections are taken once, and each start
 * the tick makes (`started`) counts against its account for the next.
 */
export class Router {
  readonly policy: RoutePolicy;
  private readonly projections = new Map<string, AccountProjection>();
  private readonly committed = new Map<string, number>();
  private readonly planned = new Map<string, { starts: number; pct: number }>();
  private readonly chosen = new Map<string, Choice>();
  private readonly input: RouterInput;
  private readonly hardUsage: UsageReadings;
  private providersRead: ProvidersReading | null | undefined;

  constructor(input: RouterInput) {
    // A projection can see a poll missing from the snapshot. Use its actual
    // reading for the hard stop too, even when too old to rank starts.
    this.hardUsage = routingReadings(input.history, input.usage, input.now);
    this.input = input;
    this.policy = input.policy ?? routePolicy();
    const { routes, now } = input;
    const accounts = [
      ...new Set(
        Object.values(routes).flatMap((list) =>
          list.map((entry) => accountOf(entry.provider, entry.model)),
        ),
      ),
    ];
    const projections = projectUsage(
      input.history,
      input.usage,
      now,
      accounts.map((account) => ({
        account,
        roles: Object.keys(routes).filter((label) =>
          entriesOf(label, routes).some(
            (entry) => accountOf(entry.provider, entry.model) === account,
          ),
        ),
        paced: this.paced(account),
      })),
    );
    for (const projection of projections) {
      this.projections.set(projection.account, projection);
      const sessions = input.sessions
        ? Object.entries(input.sessions[projection.account] ?? {}).map(
            ([role, ids]) => [role, ids.length] as const,
          )
        : Object.entries(projection.sessions ?? {});
      // The smoothed burn includes past consumption. Reserve a whole session
      // estimate for live work because that burn cannot tell us its remaining
      // cost, especially just after a launch.
      const reserved = sessions.reduce(
        (sum, [role, count]) =>
          sum +
          count *
            (this.measuredCost(projection.account, role) ||
              DEFAULT_START_COST_PCT),
        0,
      );
      this.committed.set(projection.account, reserved);
    }
  }

  private paced(account: string): boolean {
    const endsAt = accountEndsAt(account);
    return !endsAt || Date.parse(endsAt) <= this.input.now.getTime();
  }

  /** Why the runtime cannot start an entry; its providers are read once a tick. */
  private cannotStart(entry: Entry): string | null {
    if (this.providersRead === undefined)
      this.providersRead = this.input.providers?.() ?? null;
    return cannotStart(this.providersRead, entry);
  }

  /** The role's current choice: this tick's, else its latest `route:` event. */
  choice(role: string): Choice | null {
    return this.chosen.get(role) ?? heldChoice(this.input.state, role);
  }

  /** The latest active weekly reading of an account. */
  private weekly(account: string) {
    const at = this.input.now.toISOString();
    return this.input.usage
      .filter(
        (one) =>
          one.account === account &&
          one.window === 'weekly' &&
          one.observedAt <= at &&
          one.resetsAt > at,
      )
      .sort((a, b) => a.observedAt.localeCompare(b.observedAt))
      .at(-1);
  }

  private measuredCost(account: string, role: string): number {
    return (
      this.projections
        .get(account)
        ?.roles.find((one) => one.role === seatOf(role) || one.role === role)
        ?.pct ?? 0
    );
  }

  /** Every account the role may start on, in its own order, with the rules applied. */
  candidates(
    role: string,
    margin = 0,
    avoid?: string,
    builderStart = false,
    placement?: (entry: Entry) => boolean,
  ): Candidate[] {
    const { accounts, now, inactiveRoles } = this.input;
    const target = this.policy.targetPct - margin;
    const seen = new Set<string>();
    const list: Candidate[] = [];
    for (const [index, entry] of entriesOf(role, this.input.routes).entries()) {
      const account = accountOf(entry.provider, entry.model);
      if (seen.has(account)) continue;
      seen.add(account);
      // An account's entries share its provider: one the runtime cannot start rules it out.
      const blocked = placement
        ? placement(entry)
          ? null
          : 'no eligible host has a free slot'
        : this.cannotStart(entry);
      let hard: string | null = null;
      let defers = false;
      let until: string | null = null;
      const excluded = accountExclusion(
        account,
        role,
        now,
        inactiveRoles,
        this.policy.reserved,
      );
      if (account === avoid) hard = 'its sessions are stuck at their limit';
      else if (blocked) {
        // The start would fail: the role waits for another entry or a fix.
        hard = blocked;
        defers = true;
      } else if (excluded) {
        hard = excluded;
        defers = true;
      } else {
        const error = limitedUntil(accounts, account, now);
        const reading = usageExhausted(this.hardUsage, account, now, margin);
        until =
          reading && (!error || Date.parse(reading) > Date.parse(error))
            ? reading
            : error;
        if (until) {
          hard = `limited until ${until}`;
          defers = !!reading;
        }
      }
      const planned = this.planned.get(account) ?? { starts: 0, pct: 0 };
      const projection = this.projections.get(account);
      const order = isBuilderRole(role)
        ? this.policy.builderFallbackOrder
        : undefined;
      const fallbackIndex =
        order?.findIndex(
          (name) => name === account || name === entry.provider,
        ) ?? -1;
      const reading = this.weekly(account);
      let basis: Basis = 'unknown';
      let used: number | null = null;
      let line: number | null = null;
      if (!this.paced(account) && reading) {
        basis = 'unpaced';
        used = reading.usedPct;
        line = target;
      } else if (projection?.projectedPct != null) {
        basis = 'projection';
        used = projection.projectedPct;
        line = target;
      } else if (reading) {
        basis = 'pace';
        used = reading.usedPct;
        const elapsed = Math.min(
          100,
          Math.max(
            0,
            100 * (1 - (Date.parse(reading.resetsAt) - now.getTime()) / WEEK),
          ),
        );
        line = Math.min(
          target,
          elapsed + USAGE_POLICY.weeklyPaceMarginPct - margin,
        );
      }
      if (used !== null && (basis === 'projection' || builderStart)) {
        const cost = this.measuredCost(account, role);
        used +=
          planned.pct +
          (builderStart
            ? (this.committed.get(account) ?? 0) +
              (cost || DEFAULT_START_COST_PCT)
            : cost);
      }
      const headroom = used === null || line === null ? null : line - used;
      const over = headroom !== null && headroom < 0;
      const preferred = this.policy.preferred.includes(account);
      const lastResort =
        isBuilderRole(role) &&
        (this.policy.builderLastResort ?? []).includes(account);
      const reset = reading
        ? Math.min(
            Date.parse(reading.resetsAt),
            Date.parse(accountEndsAt(account) ?? reading.resetsAt),
          )
        : Infinity;
      const boosted =
        headroom !== null &&
        headroom > 0 &&
        reset > now.getTime() &&
        reset - now.getTime() <= this.policy.boostHours * HOUR;
      list.push({
        account,
        entry,
        index,
        hard,
        defers,
        until,
        basis,
        pct: used,
        linePct: line,
        headroom,
        over,
        preferred,
        lastResort,
        ...(fallbackIndex >= 0 ? { fallbackIndex } : {}),
        ...((builderStart || order?.length) &&
        reading &&
        account !== GEMINI_CLI &&
        now.getTime() - Date.parse(reading.observedAt) <= staleAfterMs()
          ? {
              remainingPct: 100 - reading.usedPct,
              afterPlannedPct: 100 - reading.usedPct - planned.pct,
            }
          : {}),
        planned: planned.starts,
        tier:
          headroom === null ? 2 : over ? 3 : boosted ? -1 : preferred ? 0 : 1,
        share: shareOf(headroom, planned.starts),
      });
    }
    return list;
  }

  /** The best of the candidates: the lowest tier, then the most headroom, the role's order inside the band. */
  private best(candidates: readonly Candidate[]): Candidate | undefined {
    const tier = Math.min(...candidates.map((one) => one.tier));
    const inTier = candidates.filter((one) => one.tier === tier);
    const top = Math.max(...inTier.map((one) => one.share));
    return inTier
      .filter((one) => top - one.share <= this.band(one))
      .sort((a, b) => a.index - b.index)[0];
  }

  /**
   * The band in an account's share: its headroom points shared like its
   * headroom, so a tick's starts still divide in proportion to headroom.
   */
  private band(one: Candidate): number {
    return this.policy.bandPct / (1 + one.planned);
  }

  /**
   * The route of a new session of the role, or why it waits. `margin` keeps
   * that much current-usage room under 100% and lowers the ranking target
   * (a seat's second session). Projected quota never holds a start back: when
   * every open account projects over target, the one with the most room is
   * picked and logged. `avoid` is the account a stuck session is on.
   */
  route(
    role: string,
    margin = 0,
    avoid?: string,
    placement?: (entry: Entry) => boolean,
  ): Route | null {
    return this.pick(role, margin, avoid, false, placement);
  }

  /**
   * Balance a fresh builder across accounts by projected headroom without ever
   * holding it back for projected quota. Every accepted start debits its
   * account for the tick, so starts spread across accounts in proportion to
   * room. An account is refused only for exclusions, real limit errors, or
   * current usage at 100% (less `margin` for second sessions).
   */
  builderRoute(
    role: string,
    margin = 0,
    placement?: (entry: Entry) => boolean,
  ): Route | null {
    return this.pick(role, margin, undefined, true, placement);
  }

  private pick(
    role: string,
    margin: number,
    avoid?: string,
    builderStart = false,
    placement?: (entry: Entry) => boolean,
  ): Route | null {
    const candidates = this.candidates(
      role,
      margin,
      avoid,
      builderStart,
      placement,
    );
    if (!candidates.length) return null;
    const weekly =
      builderStart && this.policy.builderRanking === 'weeklyRemaining';
    const open = openCandidates(candidates, builderStart && !weekly);
    const { now } = this.input;
    const held = this.choice(role);
    if (!open.length) {
      const detail =
        weekly || candidates.some((one) => one.fallbackIndex !== undefined)
          ? creditReason(candidates, weekly, false)
          : comparison(candidates, null);
      const reason = `no account has room: ${detail}`;
      if (
        builderStart ||
        margin > 0 ||
        avoid ||
        candidates.some((one) => one.defers)
      )
        return { entry: null, reason, candidates };
      // Only limit errors are known: the first entry, as before the router.
      const first = candidates.find((one) => !one.lastResort) ?? candidates[0]!;
      return {
        entry: first.entry,
        account: first.account,
        room: false,
        switchedFrom:
          held && held.account !== first.account ? held.account : null,
        since: held?.account === first.account ? held.since : now.toISOString(),
        reason: `every entry is limited, so the first one: ${comparison(candidates, null)}`,
        candidates,
      };
    }
    const ordered = open[0]?.fallbackIndex !== undefined;
    const explicitChoice = weekly || ordered;
    const top = weekly
      ? byRemaining(open, held, this.policy.bandPct)
      : this.best(open)!;
    let pick = top;
    let why: string;
    if (explicitChoice) {
      why = creditReason(candidates, weekly, ordered);
    } else {
      // The most headroom in the best tier: the band is measured from it, not
      // from the account the role's order picked inside the band.
      const most = Math.max(
        ...open.filter((one) => one.tier === top.tier).map((one) => one.share),
      );
      const current = held && open.find((one) => one.account === held.account);

      if (current) {
        const holds =
          Date.parse(held.since) + this.policy.dwellMinutes * 60_000;
        if (current === top) why = whyBest(top, open, this.policy);
        else if (holds > now.getTime()) {
          pick = current;
          why = `held since ${clock(held.since)} until at least ${clock(holds)}`;
        } else if (
          top.tier < current.tier ||
          most - current.share > this.band(current)
        )
          why = `${whyBest(top, open, this.policy)}; switched from ${current.account}, ${current.tier === 3 ? 'over target' : `held since ${clock(held.since)}`}`;
        else {
          pick = current;
          why = `held since ${clock(held.since)}: no account is better by more than ${this.policy.bandPct} points`;
        }
      } else {
        why = whyBest(top, open, this.policy);
        if (held) {
          const was = candidates.find((one) => one.account === held.account);
          why += `; switched from ${held.account}${was?.hard ? `, ${was.hard}` : ''}`;
        }
      }
    }
    return {
      entry: pick.entry,
      account: pick.account,
      room: true,
      switchedFrom: held && held.account !== pick.account ? held.account : null,
      since: held?.account === pick.account ? held.since : now.toISOString(),
      ...(explicitChoice ? { builderPolicyApplied: true } : {}),
      reason: explicitChoice ? why : `${comparison(candidates, pick)} (${why})`,
      candidates,
    };
  }

  /**
   * Count a start on its route: its account's share of headroom falls for the
   * rest of the tick, and the role holds the account. The `route:` event to
   * write for it.
   */
  started(role: string, route: Route & { entry: Entry }, by: string): Draft {
    const cost =
      this.measuredCost(route.account, role) || DEFAULT_START_COST_PCT;
    const planned = this.planned.get(route.account) ?? { starts: 0, pct: 0 };
    this.planned.set(route.account, {
      starts: planned.starts + 1,
      pct: planned.pct + cost,
    });
    this.chosen.set(role, { account: route.account, since: route.since });
    return routeEvent(role, route, by);
  }

  /**
   * The entry a session stuck at its usage limit is replaced on, or why it is
   * not. It is replaced only when its limit resets more than `gapMs` away, its
   * role has more than one entry (with one there is nowhere else to go), and
   * the router finds another account with room. `account` is the stuck
   * session's account, when known.
   */
  replacement(
    role: string,
    reset: Date,
    account?: string,
    gapMs = REPLACE_GAP_MS,
    placement?: (entry: Entry) => boolean,
  ): { entry: Entry; route: Route & { entry: Entry } } | { why: string } {
    const now = this.input.now;
    const gap = reset.getTime() - now.getTime();
    if (gap <= gapMs)
      return {
        why: `its usage limit resets in ${Math.max(0, Math.round(gap / 60_000))} minutes (at ${reset.toISOString()}): the watch job resumes it`,
      };
    if (entriesOf(role, this.input.routes).length < 2)
      return {
        why: `its usage limit resets at ${reset.toISOString()}, and its role has no other entry to move to: the watch job resumes it`,
      };
    const route = this.route(role, 0, account, placement);
    return route?.entry && route.room
      ? { entry: route.entry, route }
      : {
          why: `its usage limit resets at ${reset.toISOString()}, and no other entry of its role has room: the watch job resumes it`,
        };
  }

  /** What `crewmill capacity` prints for each role: where a new session would start now, and why. */
  lines(): string[] {
    return Object.keys(this.input.routes).map((role) => {
      const route = isBuilderRole(role)
        ? this.builderRoute(role)
        : this.route(role);
      if (!route) return `  ${role}: no entry`;
      if (
        !route.entry ||
        (!route.room && GATES.some((gate) => gate === role))
      ) {
        const reset = nextReset(route.candidates);
        const why = route.entry ? 'no account has room' : route.reason;
        return `  ${role} would wait: ${why}${reset ? ', next reset ' + reset : ''}`;
      }
      return `  ${role} would start on ${route.entry.provider}/${route.entry.model}: ${route.reason}`;
    });
  }
}

/** Why the best candidate is the best, in plain words. */
function whyBest(
  top: Candidate,
  open: readonly Candidate[],
  policy: RoutePolicy,
): string {
  if (top.tier === 3) return 'every account with room projects over target';
  if (top.tier === 2) return "no reading: the role's own order";
  const peers = open.filter((one) => one.tier === top.tier && one !== top);
  const rank = peers.some((one) => one.share > top.share)
    ? `within ${policy.bandPct} points of the most headroom, first in the role's order`
    : 'most headroom';
  if (top.tier === -1) return `unused quota before reset, ${rank}`;
  if (top.tier === 1) return rank;
  return peers.length
    ? `preferred and within target, ${rank}`
    : 'preferred and within target';
}

/**
 * One account's figure: what it projects at reset, or its reading against its
 * pace line. The short form is for the accounts set against the one picked.
 */
function figure(one: Candidate, short: boolean): string {
  switch (one.basis) {
    case 'projection':
      return short
        ? `${one.account} ${pct(one.pct!)}`
        : `${one.account} projects ${pct(one.pct!)} at reset`;
    case 'pace':
      return `${one.account} is ${pct(one.pct!)} used against its pace line ${pct(one.linePct!)}${short ? '' : ' (no projection yet)'}`;
    case 'unpaced':
      return `${one.account} is ${pct(one.pct!)} used (subscription ending, not paced)`;
    default:
      return short
        ? `${one.account} unknown`
        : `${one.account} has no weekly reading`;
  }
}

/** The picked account's figure against the others', each with what rules it out. */
function comparison(
  candidates: readonly Candidate[],
  pick: Candidate | null,
): string {
  if (candidates.every((one) => one.basis === 'unknown' && !one.hard))
    return 'no account has a weekly reading';
  const text = (one: Candidate, short: boolean) => {
    const notes = [
      ...(one.hard ? [one.hard] : []),
      ...(one.over ? ['over target'] : []),
      ...(one.lastResort ? ['last resort'] : []),
    ];
    return `${figure(one, short)}${notes.length ? ` (${notes.join(', ')})` : ''}`;
  };
  if (!pick) return candidates.map((one) => text(one, false)).join(', ');
  const others = candidates
    .filter((one) => one !== pick)
    .map((one) => text(one, true));
  return `${text(pick, false)}${others.length ? ` vs ${others.join(', ')}` : ''}`;
}

const MAX_NOTE = 500;

/** The `route:` event a start writes: where it went and why, and the choice it holds. */
export function routeEvent(
  role: string,
  route: Route & { entry: Entry },
  by: string,
): Draft {
  const note = `${role} starts on ${route.entry.provider}/${route.entry.model}: ${route.reason}`;
  return {
    by,
    op: 'note',
    subject: `route:${role}`,
    note: note.length > MAX_NOTE ? `${note.slice(0, MAX_NOTE - 3)}...` : note,
    fields: {
      account: route.account,
      since: route.since,
      entry: `${route.entry.provider}/${route.entry.model}`,
      switched_from: route.switchedFrom,
      started_role: role,
    },
  };
}

/**
 * What `crewmill capacity` prints: each account, limited until when or free,
 * with its readings and projection, then where a new session of each role
 * would start now and why.
 */
export function capacityLines(
  routes: Routes,
  accounts: Accounts,
  now: Date,
  usage: UsageReadings = [],
  inactiveRoles?: ReadonlySet<string>,
  /** The usage polls kept in the factory home (usage.ts), for each account's projection. */
  history: readonly HistoryEntry[] = [],
  /** The fold, for the choice each role holds. */
  state?: FactoryState | null,
  /** The providers the agent runtime can start (runtime-providers.ts), for the entries it cannot. */
  providers?: ProvidersReading | null,
): string[] {
  const names = [
    ...new Set([
      ...KNOWN_ACCOUNTS,
      ...Object.values(routes).flatMap((list) =>
        list.map((entry) => accountOf(entry.provider, entry.model)),
      ),
      ...Object.keys(accounts),
    ]),
  ];
  const hardUsage = routingReadings(history, usage, now);
  const projections = projectUsage(
    history,
    usage,
    now,
    names.map((account) => ({
      account,
      roles: Object.keys(routes).filter((label) =>
        entriesOf(label, routes).some(
          (entry) => accountOf(entry.provider, entry.model) === account,
        ),
      ),
      paced: !accountEndsAt(account) || !!expiredAt(account, now),
    })),
  );
  const lines = ['accounts:'];
  for (const [index, name] of names.entries()) {
    const until = limitedUntil(accounts, name, now);
    const limit = accounts[name];
    const forecast = usageExhausted(hardUsage, name, now);
    const readings = usageText(hardUsage, name, now);
    const ended = expiredAt(name, now);
    const capacity = ended
      ? 'subscription ended at ' + ended
      : until && limit
        ? `limited until ${until} (seen ${limit.seen}, session ${limit.session})`
        : forecast
          ? `at a usage limit (reset ${forecast})`
          : 'free';
    lines.push(`  ${name}: ${capacity}${readings ? ` | ${readings}` : ''}`);
    lines.push(...projectionLines(projections[index]!));
    lines.push(...resetErrors(history, usage, name, now));
  }
  lines.push('roles:');
  lines.push(
    ...new Router({
      routes,
      accounts,
      usage,
      history,
      now,
      inactiveRoles,
      state,
      providers: () => providers ?? null,
    }).lines(),
  );
  return lines;
}
