// The watch's probe of the standalone runtime's remote hosts
// (docs/plans/remote-runtime.md, "Setup and the doctor"): a host with this
// project's turns on it that has not answered the supervisor for 5 minutes is
// told to the lead, at most once an hour, and so is its first answer after.
//
// The supervisor keeps when it last called each listed host and since when
// every call failed (runtime/standalone/host-answers.ts); a turn counts while
// it runs or starts there, or while a lost one's stop still waits for the
// host. An unanswered reading the supervisor has not refreshed for 5 minutes
// is not current (the supervisor itself is down, which `runtime-down` tells),
// so it raises nothing and ends nothing.
//
// The probe keeps, per host, the outage it saw and when it last told one
// (its first send, then each hourly resend) in `watch-hosts.json`, so an
// outage that starts within the hour after the last tell waits out that hour
// before it is told, and the line of a host that answers again goes only for
// an outage that was told. A file that cannot be parsed reads as none, which
// errs toward telling. A host that answered stays answered whether or not the
// supervisor still calls it (an idle host's reading goes stale by design); an
// unanswered reading that the supervisor has stopped refreshing is held, and
// while a told outage that is not over raises no line the probe reports itself
// incomplete, so the route keeps the lines' send marks across the gap.
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  readHostAnswers,
  type HostAnswers,
} from './runtime/standalone/host-answers.ts';
import {
  createSessionStore,
  isHostName,
  writeWhole,
  type SessionRecord,
} from './runtime/standalone/store.ts';
import { hostOf, LOCAL_HOST } from './runtime/runtime.ts';

export const HOST_UNANSWERED_KIND = 'host-unanswered';
/** How long a host with turns goes without an answer before the lead is told. */
export const HOST_UNANSWERED_LIMIT_MIN = 5;
/** The least time between two outages told for one host. */
export const HOST_TOLD_EVERY_MIN = 60;
/** How long the line of a host that answers again stays raised. */
export const HOST_BACK_KEPT_MIN = 30;
/** An unanswered reading older than this is not current: the supervisor has stopped calling. */
export const HOST_READING_CURRENT_MIN = 5;
/** What the turns wait before they are held (supervisor.ts `offline`). */
const GRACE_MIN = 10;
const MINUTE = 60_000;
const FILE = 'watch-hosts.json';

interface Outage {
  /** The supervisor's first unanswered tick. */
  since: string;
  /** When this outage was last told: its first send, then each hourly resend. */
  told?: string;
  /** When the host was found answering again. */
  back?: string;
}

interface HostMark {
  outage?: Outage;
  /** When the lead was last told of an outage on this host. */
  lastTold?: string;
}

type Marks = Record<string, HostMark>;

const time = (value: unknown): value is string =>
  typeof value === 'string' && Number.isFinite(Date.parse(value));

function readMarks(file: string): Marks {
  let body: unknown;
  try {
    body = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    return {};
  const marks: Marks = {};
  for (const [name, value] of Object.entries(body)) {
    if (!isHostName(name) || typeof value !== 'object' || value === null)
      continue;
    const { outage, lastTold } = value as Record<string, unknown>;
    const mark: HostMark = time(lastTold) ? { lastTold } : {};
    if (typeof outage === 'object' && outage !== null) {
      const { since, told, back } = outage as Record<string, unknown>;
      if (time(since))
        mark.outage = {
          since,
          ...(time(told) ? { told } : {}),
          ...(time(back) ? { back } : {}),
        };
    }
    marks[name] = mark;
  }
  return marks;
}

function writeMarks(file: string, marks: Marks) {
  if (!Object.keys(marks).length) rmSync(file, { force: true });
  else writeWhole(file, `${JSON.stringify(marks)}\n`);
}

/** Whether a session's turn waits on its host: one running or starting there, or a lost one's stop. */
const waitsOnHost = (record: SessionRecord) =>
  !!record.turn || !!record.pendingStop;

/**
 * This project's turns on each remote host. A session without a `team`
 * label is counted for every project, since no one else would be told; a
 * record that cannot be read counts for none.
 */
export function remoteTurns(
  home: string,
  team: string | undefined,
  env: NodeJS.ProcessEnv,
): Map<string, number> {
  const store = createSessionStore({ home, env });
  const counts = new Map<string, number>();
  for (const id of store.ids()) {
    let record: SessionRecord;
    try {
      record = store.read(id);
    } catch {
      // One record that cannot be read leaves the others' count; the doctor names it.
      continue;
    }
    const host = hostOf(record);
    if (host === LOCAL_HOST || !waitsOnHost(record)) continue;
    if (team && record.labels?.team && record.labels.team !== team) continue;
    counts.set(host, (counts.get(host) ?? 0) + 1);
  }
  return counts;
}

export interface HostWatchDeps {
  /** The installation home: the supervisor's readings and the session records. */
  home: string;
  /** The project's watch state folder. */
  root: string;
  now: Date;
  /** Whether this pass keeps what it found (the routed job's); a manual read only reads. */
  persist: boolean;
  /** The project's team label, whose sessions' turns count. */
  team?: string;
  env?: NodeJS.ProcessEnv;
}

const minutes = (from: string, to: number) =>
  Math.max(0, Math.floor((to - Date.parse(from)) / MINUTE));

/**
 * The `host-unanswered` lines for the lead:
 * `ACTION host-unanswered host:<name> down <minutes> since <time> turns <n>`
 * while a host with turns stays unanswered past the limit, and
 * `ACTION host-unanswered host:<name> back <minutes it was down> since <time>`
 * for a while after it answers again. `incomplete` when the readings or the
 * records could not be read, or a told outage that is not over raises no line
 * this pass (its reading is stale, or its turns are gone for a pass), so the
 * notice keeps its send marks.
 */
export function hostWatch(deps: HostWatchDeps): {
  lines: string[];
  incomplete: boolean;
} {
  const file = join(deps.root, FILE);
  const prior = readMarks(file);
  let answers: HostAnswers;
  try {
    answers = readHostAnswers(deps.home);
  } catch {
    return { lines: [], incomplete: true };
  }
  const names = [
    ...new Set([...Object.keys(answers), ...Object.keys(prior)]),
  ].sort();
  if (!names.length) return { lines: [], incomplete: false };
  let turns: Map<string, number>;
  try {
    turns = remoteTurns(deps.home, deps.team, deps.env ?? process.env);
  } catch {
    return { lines: [], incomplete: true };
  }
  const now = deps.now.getTime();
  const at = deps.now.toISOString();
  const lines: string[] = [];
  const next: Marks = {};
  let keepSent = false;
  const recent = (value: string | undefined, limitMin: number) =>
    value !== undefined && now - Date.parse(value) < limitMin * MINUTE;
  for (const name of names) {
    const reading = answers[name];
    const was = prior[name] ?? {};
    const current =
      reading !== undefined &&
      recent(reading.checkedAt, HOST_READING_CURRENT_MIN);
    const count = turns.get(name) ?? 0;
    let mark: HostMark = was;
    // A told outage that is not over, whose line is not raised this pass.
    const holdSent = () => {
      if (was.outage?.told && !was.outage.back) keepSent = true;
    };
    if (reading === undefined) {
      // A host no longer listed: the doctor names its sessions.
      mark = was.lastTold ? { lastTold: was.lastTold } : {};
    } else if (!reading.unansweredSince) {
      // It answered, current or not: a host the supervisor stopped calling
      // because its turns ended is still a host that answered.
      const outage = was.outage;
      if (outage?.told) {
        const back = outage.back ?? at;
        if (recent(back, HOST_BACK_KEPT_MIN)) {
          mark = { ...was, outage: { ...outage, back } };
          lines.push(
            `ACTION ${HOST_UNANSWERED_KIND} host:${name} back ${minutes(outage.since, Date.parse(back))} since ${outage.since}`,
          );
        } else mark = was.lastTold ? { lastTold: was.lastTold } : {};
      } else mark = was.lastTold ? { lastTold: was.lastTold } : {};
    } else if (!current) {
      // Unanswered when the supervisor last called, and it has not called
      // since (it stopped): the mark stays, to go on once it is current, and
      // the told line's send mark with it, or the route would send the line
      // again as soon as it is back.
      holdSent();
    } else {
      const since = reading.unansweredSince;
      // The same outage while it is not over; another one starts afresh.
      const outage: Outage =
        was.outage && !was.outage.back && was.outage.since === since
          ? was.outage
          : { since };
      const down = minutes(since, now);
      if (count > 0 && down >= HOST_UNANSWERED_LIMIT_MIN) {
        const mayTell =
          outage.told !== undefined ||
          !recent(was.lastTold, HOST_TOLD_EVERY_MIN);
        if (mayTell) {
          // The route sends the line again an hour after its last send, so
          // the time told moves to that pass too.
          const told =
            outage.told && recent(outage.told, HOST_TOLD_EVERY_MIN)
              ? outage.told
              : at;
          mark = { outage: { ...outage, told }, lastTold: told };
          lines.push(
            `ACTION ${HOST_UNANSWERED_KIND} host:${name} down ${down} since ${since} turns ${count}`,
          );
        } else mark = { ...was, outage };
      } else {
        // A told outage whose turns are gone for a pass (a record being
        // rewritten) keeps its send mark, so it is not sent again early.
        if (outage === was.outage) holdSent();
        mark = { ...was, outage };
      }
    }
    if (!mark.outage && !recent(mark.lastTold, HOST_TOLD_EVERY_MIN)) continue;
    next[name] = {
      ...(mark.outage ? { outage: mark.outage } : {}),
      ...(mark.lastTold ? { lastTold: mark.lastTold } : {}),
    };
  }
  if (deps.persist && JSON.stringify(next) !== JSON.stringify(prior))
    writeMarks(file, next);
  return { lines, incomplete: keepSent };
}

const DOWN =
  /^(?:ACTION|INCIDENT) host-unanswered host:([a-z][a-z0-9-]{0,39}) down (\d+) since (\S+) turns (\d+)$/;
const BACK =
  /^(?:ACTION|INCIDENT) host-unanswered host:([a-z][a-z0-9-]{0,39}) back (\d+) since (\S+)$/;

/** `2026-12-26T23:40:00.000Z` as `2026-12-26 23:40 UTC`. */
const shown = (iso: string) =>
  time(iso) ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : iso;

/** The text the lead reads beside a `host-unanswered` line, or undefined for one that is not. */
export function hostUnansweredHint(line: string): string | undefined {
  const down = DOWN.exec(line);
  if (down) {
    const [, name, , since, count] = down;
    const turns = Number(count) === 1 ? '1 turn' : `${count} turns`;
    return `HOST ACTION: ${name} has not answered since ${shown(since!)}, with ${turns} of this project on it. Check that the machine is up and reachable over SSH (crewmill hosts names its destination). Each turn there stays running until its deadline and a ${GRACE_MIN}-minute grace, then its session is held as host-unreachable with its messages back in its inbox.`;
  }
  const back = BACK.exec(line);
  if (back) {
    const [, name, down] = back;
    return `${name} answers again after ${down} min without an answer. crewmill doctor names the sessions it holds as lost; resume each one that should go on.`;
  }
  return undefined;
}
