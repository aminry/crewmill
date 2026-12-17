// `crewmill collect` (step1-design.md section 4): every collector observes
// what its source says, and only the difference from the folded state is
// written, so a pass with nothing new writes nothing (G5 change 1). Each
// collector's health is a `collect` heartbeat, written when it changes and at
// least every 5 minutes (HEARTBEAT_MS), so a view can say "GitHub: 9 min old".
import { withLock } from './lock.ts';
import { type FactoryState, type SubjectState } from './fold.ts';
import { type Paths, writeLocked } from './log.ts';
import { type Runner } from './runner.ts';
import {
  eventProblem,
  type FactoryEvent,
  parseSubject,
  SCHEMA_VERSION,
  stamp,
  stateAllowed,
} from './schema.ts';
import { current, writeSnapshot } from './state.ts';

/** What a collector saw of one subject. Fields set to null are removed. */
export interface Observation {
  subject: string;
  state?: string;
  /**
   * Set the state only when the subject has none yet: a seed that must never
   * undo an agent's later state (the plan's `next`).
   */
  initialOnly?: boolean;
  title?: string;
  sha?: string;
  role?: string;
  eta?: string | null;
  fields?: Record<string, unknown>;
  links?: string[];
}

export interface CollectorResult {
  observations: Observation[];
  /** Commands counted in the delegated collector process. */
  calls?: number;
  /** Why the collector skipped this run, if it did (the rate limit, say). */
  skipped?: string;
}

export interface Context {
  /** The state as the run began, read without the lock. */
  state: FactoryState;
  run: Runner;
  paths: Paths;
  env: NodeJS.ProcessEnv;
  now: Date;
}

export interface Collector {
  name: string;
  collect(context: Context): CollectorResult;
}

/** JSON with sorted keys, so equal values compare equal. */
export function stable(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : item,
  );
}

/**
 * The event that brings a subject from what the fold says to what the
 * collector saw, or null when they agree. A state the collector does not own
 * is left out silently: it is not news, and the agent's state stands.
 */
export function difference(
  observation: Observation,
  subject: SubjectState | undefined,
  name: string,
): Omit<FactoryEvent, 'v' | 'ts'> | null {
  const writer = { type: 'collector', name } as const;
  const parsed = parseSubject(observation.subject);
  if (typeof parsed === 'string') return null;
  const draft: Omit<FactoryEvent, 'v' | 'ts'> = {
    by: `collector:${name}`,
    op: 'set',
    subject: observation.subject,
  };
  let changed = false;
  const now = subject?.state ?? null;
  const { state } = observation;
  if (
    state !== undefined &&
    state !== now &&
    !(observation.initialOnly && now !== null) &&
    (stateAllowed(writer, parsed.kind, state, now) ||
      // A train that closed unmerged hands its members back.
      (now === 'in-train' && state === subject?.fields.in_train_from))
  ) {
    draft.state = state;
    changed = true;
  }
  for (const key of ['title', 'sha', 'role'] as const) {
    const value = observation[key];
    if (value !== undefined && value !== (subject?.[key] ?? undefined)) {
      draft[key] = value;
      changed = true;
    }
  }
  if (
    observation.eta !== undefined &&
    observation.eta !== (subject?.eta ?? null) &&
    (!subject?.eta_by || subject.eta_by.startsWith('collector:'))
  ) {
    draft.eta = observation.eta;
    changed = true;
  }
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(observation.fields ?? {})) {
    const had = subject?.fields[key];
    if (value === null ? had !== undefined : stable(value) !== stable(had))
      fields[key] = value;
  }
  if (Object.keys(fields).length) {
    draft.fields = fields;
    changed = true;
  }
  const links = (observation.links ?? []).filter(
    (link) => !subject?.links.includes(link),
  );
  if (links.length) {
    draft.links = links;
    changed = true;
  }
  return changed ? draft : null;
}

/**
 * Both readers call a collector stale past 10 minutes (the watcher's
 * HEARTBEAT_MAX_MIN, the dashboard's STALE_AFTER). A pass every 2 minutes
 * writes a quiet collector's heartbeat once the last is HEARTBEAT_MS old, so
 * the interval must leave room for those passes: at 10 minutes the heartbeat
 * landed up to 12 minutes after the last, and a healthy collector read stale
 * for the 2 minutes between.
 */
export const HEARTBEAT_MS = 5 * 60_000;

export interface RunReport {
  name: string;
  ok: boolean;
  error?: string;
  events: number;
  calls: number;
}

/**
 * Run the collectors and append what changed, all under the log's lock, then
 * write state.json. A collector that throws is reported in its heartbeat and
 * the others still run.
 */
export function collect(
  collectors: Collector[],
  options: {
    paths: Paths;
    run: Runner;
    env?: NodeJS.ProcessEnv;
    now?: () => Date;
  },
): RunReport[] {
  // One time for the whole run: its events, heartbeats and snapshot agree.
  const clock = options.now ?? (() => new Date());
  // Collectors all see the run's start; events are stamped when appended,
  // under the lock, so the log's times only move forward (G5, #1413).
  const at = clock();
  const now = () => at;
  const reports: RunReport[] = [];
  const seen: { name: string; result?: CollectorResult; error?: string }[] = [];
  const start = current(options.paths);
  for (const collector of collectors) {
    const calls: string[] = [];
    const run: Runner = (command, args, opts) => {
      calls.push(command);
      return options.run(command, args, opts);
    };
    try {
      const result = collector.collect({
        state: start,
        run,
        paths: options.paths,
        env: options.env ?? process.env,
        now: now(),
      });
      seen.push({ name: collector.name, result });
    } catch (error) {
      seen.push({
        name: collector.name,
        error: String((error as Error).message ?? error).slice(0, 300),
      });
    }
    reports.push({
      name: collector.name,
      ok: !seen.at(-1)!.error && !seen.at(-1)!.result?.skipped,
      error: seen.at(-1)!.error ?? seen.at(-1)!.result?.skipped,
      events: 0,
      calls: calls.length + (seen.at(-1)!.result?.calls ?? 0),
    });
  }

  withLock(options.paths.lock, () => {
    const state = current(options.paths);
    const lines: string[] = [];
    const appended = clock();
    const ts = stamp(appended);
    for (const [index, { name, result }] of seen.entries()) {
      const report = reports[index];
      for (const observation of result?.observations ?? []) {
        const draft = difference(
          observation,
          state.subjects[observation.subject],
          name,
        );
        if (!draft) continue;
        const event: FactoryEvent = { v: SCHEMA_VERSION, ts, ...draft };
        const problem = eventProblem(event);
        if (problem) {
          // One bad observation must not stop the rest; it shows in the
          // heartbeat instead.
          report.ok = false;
          report.error = `${observation.subject}: ${problem}`.slice(0, 300);
          continue;
        }
        lines.push(JSON.stringify(event));
        report.events += 1;
      }
      const last = state.collectors[name];
      const error = report.error ?? null;
      if (
        !last ||
        last.ok !== report.ok ||
        last.error !== error ||
        appended.getTime() - Date.parse(last.ts) >= HEARTBEAT_MS
      ) {
        const heartbeat: FactoryEvent = {
          v: SCHEMA_VERSION,
          ts,
          by: `collector:${name}`,
          op: 'collect',
          subject: `collector:${name}`,
          fields: {
            ok: report.ok,
            calls: report.calls,
            ...(error ? { error } : {}),
          },
        };
        if (!eventProblem(heartbeat)) lines.push(JSON.stringify(heartbeat));
      }
    }
    if (lines.length) writeLocked(options.paths, lines);
  });
  writeSnapshot(options.paths, clock());
  return reports;
}
