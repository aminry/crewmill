// `crewmill collect` (step1-design.md section 4): every collector observes
// what its source says, and only the difference from the folded state is
// written, so a pass with nothing new writes nothing (G5 change 1). Each
// collector's health is a `collect` heartbeat, written when it changes and at
// least every 5 minutes (HEARTBEAT_MS), so a view can say "GitHub: 9 min old".
import { withLock } from './lock.ts';
import { inventoryKind, type FactoryState, type SubjectState } from './fold.ts';
import { type Paths, writeLocked } from './log.ts';
import { type Runner } from './runner.ts';
import {
  eventProblem,
  type FactoryEvent,
  numberedSubject,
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
  items?: { subject: string; createdAt?: string }[];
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
    (stateAllowed(
      writer,
      parsed.kind,
      state,
      name === 'github' &&
        now === 'landed' &&
        observation.fields?.github_open === true
        ? null
        : now,
      parsed.id,
    ) ||
      // A train that closed unmerged hands its members back.
      (now === 'in-train' && state === subject?.fields.in_train_from))
  ) {
    if (
      (now === 'landed' || now === 'closed') &&
      ((name === 'github' && parsed.kind === 'pr') ||
        (name === 'backlog' && parsed.kind === 'issue' && state === 'open'))
    )
      draft.note = `GitHub reports open: corrected ${now} to ${state}`;
    draft.state = state;
    changed = true;
  }
  // An open pull could never have merged. Rebuild it from the complete
  // observation, including values equal to the bad record, on this same pass.
  if (
    now === 'landed' &&
    name === 'github' &&
    observation.fields?.github_open === true
  ) {
    subject = undefined;
    draft.note = `GitHub reports open: corrected landed to ${state}`;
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
 * Readers normally call a collector stale past 10 minutes. Repeated
 * interactive passes need only write a quiet collector's heartbeat every
 * five minutes. A paced scheduled pass records every observation so its
 * completed reservation can establish when the next observation is due.
 */
export const HEARTBEAT_MS = 5 * 60_000;

export interface RunReport {
  name: string;
  ok: boolean;
  error?: string;
  events: number;
  calls: number;
  elapsedMs: number;
  githubCommands: number;
  delegatedCalls: number;
}

export interface CollectOptions {
  paths: Paths;
  run: Runner;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  /** A paced pass records every actual observation before setting its next due date. */
  forceHeartbeat?: boolean;
}

export interface Collected {
  name: string;
  result?: CollectorResult;
  report: RunReport;
}

/** All collectors start with the same fold and timestamp. */
export function collectContext(options: CollectOptions, now: Date): Context {
  return {
    state: current(options.paths),
    run: options.run,
    paths: options.paths,
    env: options.env ?? process.env,
    now,
  };
}

export function observeCollector(
  collector: Collector,
  context: Context,
): Collected {
  const started = performance.now();
  let calls = 0;
  let githubCommands = 0;
  const run: Runner = (command, args, opts) => {
    calls++;
    if (command === 'gh') githubCommands++;
    return context.run(command, args, opts);
  };
  let result: CollectorResult | undefined;
  let error: string | undefined;
  try {
    result = collector.collect({ ...context, run });
  } catch (caught) {
    error = String((caught as Error).message ?? caught).slice(0, 300);
  }
  const delegatedCalls = result?.calls ?? 0;
  return {
    name: collector.name,
    result,
    report: {
      name: collector.name,
      ok: !error && !result?.skipped,
      error: error ?? result?.skipped,
      events: 0,
      calls: calls + delegatedCalls,
      elapsedMs: Math.round(performance.now() - started),
      githubCommands,
      delegatedCalls,
    },
  };
}

/** Run the collectors serially for interactive collection and injected runners. */
export function collect(
  collectors: Collector[],
  options: CollectOptions,
): RunReport[] {
  const clock = options.now ?? (() => new Date());
  const context = collectContext(options, clock());
  return appendCollected(
    collectors.map((collector) => observeCollector(collector, context)),
    options.paths,
    clock,
    options.forceHeartbeat,
  );
}

/** Append in collector order, under the log lock, and refresh the snapshot. */
export function appendCollected(
  seen: Collected[],
  paths: Paths,
  clock: () => Date,
  forceHeartbeat = false,
): RunReport[] {
  const reports = seen.map(({ report }) => report);
  withLock(paths.lock, () => {
    let state = current(paths);
    const lines: string[] = [];
    const listed = new Set<string>();
    const appended = clock();
    const ts = stamp(appended);
    // Fold the verified legacy records before comparing observations. Record only
    // new identities, so a quiet pass stays quiet and a rebuild needs no network.
    for (const { name, result, report } of seen) {
      const kind = inventoryKind('collector:' + name);
      if (!kind || !report.ok || !result?.items) continue;
      const before = state.inventory?.[kind];
      const inventory: Record<string, string> = {};
      const complete = result.items.every(({ subject, createdAt }) => {
        if (!createdAt || !Number.isFinite(Date.parse(createdAt))) return false;
        if (before?.[subject] !== createdAt) inventory[subject] = createdAt;
        return true;
      });
      if (!complete || (before && !Object.keys(inventory).length)) continue;
      const repaired = result.observations.flatMap(
        ({ subject, state: next, fields }) => {
          const previous = state.subjects[subject];
          if (
            !previous ||
            !(fields?.github_open || next === 'open') ||
            (previous.state !== 'closed' && previous.state !== 'landed')
          )
            return [];
          return [subject + ' was ' + previous.state];
        },
      );
      const listing: FactoryEvent = {
        v: SCHEMA_VERSION,
        ts,
        by: 'collector:' + name,
        op: 'collect',
        subject: 'collector:' + name,
        ...(state.repositoryId ? { repository: state.repositoryId } : {}),
        inventory,
        ...(repaired.length
          ? {
              note: (
                'GitHub reports open: rebuilding ' + repaired.join(', ')
              ).slice(0, 200),
            }
          : {}),
        fields: { ok: true, calls: report.calls },
      };
      const problem = eventProblem(listing);
      if (problem) throw new Error(problem);
      lines.push(JSON.stringify(listing));
      listed.add(name);
    }
    if (lines.length) state = current(paths, { listings: lines });
    // A commit title on main may name a number from an inherited history.
    // Use the fresh open list even when history ran first or in another lane.
    const open = new Set(
      seen
        .find(({ name }) => name === 'github')
        ?.result?.observations.filter((row) => row.fields?.github_open === true)
        .map((row) => row.subject),
    );
    for (const [index, { name, result }] of seen.entries()) {
      const report = reports[index];
      for (const observation of result?.observations ?? []) {
        if (
          name === 'history' &&
          (open.has(observation.subject) ||
            state.subjects[observation.subject]?.fields.github_open === true)
        )
          continue;
        const draft = difference(
          observation,
          state.subjects[observation.subject],
          name,
        );
        if (!draft) continue;
        const event: FactoryEvent = { v: SCHEMA_VERSION, ts, ...draft };
        if (numberedSubject(event.subject) && state.repositoryId)
          event.repository = state.repositoryId;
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
      if (listed.has(name) && report.ok) continue;
      if (
        forceHeartbeat ||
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
    if (lines.length) writeLocked(paths, lines);
  });
  writeSnapshot(paths, clock());
  return reports;
}
