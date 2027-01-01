import { projectHome, readRegistry } from './projects.ts';
// Reading and writing through the fold. state.json is the single written fold
// (the collect run writes it); every reader loads it and folds only the log's
// tail after its offset, so a read is always current (G5 change 3), and a
// writer decides under the same lock it appends with, so two writers cannot
// both pass a check that only one should (an ask resolved twice, say).
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { readAskBodies } from './ask-bodies.ts';
import { DEPLOYMENT_SETTINGS, PRODUCT_REPO } from './project.ts';
import {
  applyEvent,
  type CheckedRevocation,
  emptyState,
  type FactoryState,
  type FoldOptions,
  foldLines,
  cuts,
} from './fold.ts';
import {
  loadOwnerKeysFromGit,
  ownerRegistryDigest,
  type LoadedOwnerKeys,
  type RevokedOwnerKey,
} from './passkey.ts';
import type { LockOptions } from './lock.ts';
import { withLock } from './lock.ts';
import {
  ensureRoot,
  logId,
  type Paths,
  readTail,
  refuseRealFactoryHome,
  sharedRoot,
  writeLocked,
} from './log.ts';
import {
  type FactoryEvent,
  eventProblem,
  isQueueOutageIncident,
  mayWriteQueueOutageIncident,
  parseWriter,
  SCHEMA_VERSION,
  stamp,
} from './schema.ts';

/** The snapshot, if it still describes this log; else an empty fold. */
function loadSnapshot(paths: Paths): FactoryState {
  let snapshot: FactoryState;
  try {
    snapshot = JSON.parse(readFileSync(paths.state, 'utf8')) as FactoryState;
  } catch {
    return emptyState();
  }
  const id = logId(paths);
  // A snapshot of another file (the log was replaced) or of more bytes than
  // the log holds (it was truncated) is void: fold from the start.
  if (
    snapshot.v !== SCHEMA_VERSION ||
    (snapshot.boundary && !snapshot.repositoryHistory) ||
    !id ||
    snapshot.log_id !== id ||
    !Number.isInteger(snapshot.log_offset)
  )
    return emptyState();
  return snapshot;
}

function needsAskBackfill(state: FactoryState): boolean {
  for (const key of state.asks_open ?? []) {
    const subject = state.subjects[key];
    if (
      subject &&
      subject.state === 'open' &&
      (subject.askIssue === undefined ||
        (subject.fields.for === 'owner' &&
          (typeof subject.fields.ask_instance !== 'number' ||
            typeof subject.fields.asked_by !== 'string')))
    )
      return true;
  }
  return false;
}

// The previous snapshot dated only holds shown to the owner. Preserve that
// evidence for the lead's migration notice without interpreting the reason.
function holdsNeedBackfill(state: FactoryState) {
  let missing = false;
  for (const subject of Object.values(state.subjects)) {
    const f = subject.fields;
    if (subject.kind !== 'issue' || !f.desk_handoff) continue;
    if (f.desk_handoff_for === 'owner' && !f.desk_handoff_since) missing = true;
    if (f.desk_handoff_for) continue;
    f.desk_handoff_for = 'lead';
    if (typeof f.desk_handoff_since === 'string') f.legacy_owner_hold = true;
    else f.desk_handoff_since = subject.updated;
  }
  return missing;
}

function needsOutageBackfill(state: FactoryState): boolean {
  return Object.entries(state.subjects).some(([key, subject]) => {
    if (!isQueueOutageIncident(key)) return false;
    const by = subject.fields.outage_by;
    if (typeof by !== 'string') return true;
    const writer = parseWriter(by, true);
    return (
      typeof writer === 'string' ||
      !mayWriteQueueOutageIncident(writer, subject.id)
    );
  });
}

type OwnerOptions = Pick<
  FoldOptions,
  'ownerKeys' | 'ownerOrigin' | 'ownerProject'
> & {
  ownerRegistry?: LoadedOwnerKeys;
};

export function allowsLegacyOwnerProof(paths: Paths): boolean {
  return resolve(paths.root) === resolve(sharedRoot(paths));
}

export function loadRevocationTail(
  paths: Paths,
  offset: number,
  revoked: readonly RevokedOwnerKey[],
) {
  const repository = PRODUCT_REPO.toLowerCase();
  const legacy = allowsLegacyOwnerProof(paths);
  const prefixes = revoked.map((entry) =>
    'log_prefixes' in entry
      ? entry.log_prefixes[repository]
      : legacy
        ? entry.log_prefix
        : undefined,
  );
  const tail = readTail(
    paths,
    offset,
    prefixes.filter((prefix) => prefix !== undefined),
  );
  let nextCheckpoint = 0;
  const ownerRevocations: CheckedRevocation[] = revoked.map(
    ({ key, reason }, index) => ({
      key,
      reason,
      // A missing checkpoint cannot preserve any historical signatures in this log.
      throughLine: prefixes[index]
        ? tail.checkpointLines![nextCheckpoint++]!
        : 0,
    }),
  );
  return { tail, ownerRevocations };
}

// The installer launches its collector without a project selector. Resolve
// the log's registered home even there, including disabled historical logs.
export function deskProjectFor(paths: Paths, installation = sharedRoot(paths)) {
  const registry = readRegistry(installation);
  if (!registry) return undefined;
  const entry = registry.projects.find(
    (p) => projectHome(installation, p) === resolve(paths.root),
  );
  if (!entry) throw new Error('This log has no registered project home.');
  return entry;
}

export function ownerProjectFor(
  paths: Paths,
  installation = sharedRoot(paths),
) {
  return deskProjectFor(paths, installation)?.id ?? '';
}

/** The current state: the snapshot plus every complete line after it. */
export function current(
  paths: Paths,
  options: OwnerOptions = {},
): FactoryState {
  let state = loadSnapshot(paths);
  // The factory updater refreshes this ref. Live dashboard writes supply the
  // registry they just fetched, and foldLines still fetches keys for owner events.
  const loaded =
    options.ownerRegistry ??
    (options.ownerKeys === undefined
      ? loadOwnerKeysFromGit({ skipFetch: true })
      : undefined);
  if (loaded?.error && state.owner_key_revocations)
    throw new Error('Cannot verify the signed owner key revocations.');
  const revoked = loaded?.revoked ?? [];
  const revision = revoked.length ? ownerRegistryDigest(revoked) : undefined;
  const allowLegacyOwnerProof = allowsLegacyOwnerProof(paths);
  const project = options.ownerProject ?? ownerProjectFor(paths);
  const scope =
    `${PRODUCT_REPO.toLowerCase()}:${allowLegacyOwnerProof}` +
    (project ? ':' + project : '');
  if (
    state.owner_log_scope !== scope ||
    state.owner_key_revocations !== revision ||
    needsAskBackfill(state) ||
    needsOutageBackfill(state) ||
    holdsNeedBackfill(state)
  )
    state = emptyState();

  let history = loadRevocationTail(paths, state.log_offset, revoked);
  if (
    (state.log_offset > 0 &&
      cuts(history.tail.lines.map((line) => line.text)).length) ||
    history.tail.size < state.log_offset ||
    (state.log_offset > 0 && history.tail.id !== state.log_id)
  ) {
    state = emptyState();
    history = loadRevocationTail(paths, 0, revoked);
  }
  state.owner_log_scope = scope;
  if (revision) state.owner_key_revocations = revision;
  return foldTail(state, history.tail, {
    ownerKeys: options.ownerKeys ?? options.ownerRegistry?.keys,
    ownerOrigin: options.ownerOrigin,
    ownerProject: project,
    ownerRevocations: history.ownerRevocations,
    allowLegacyOwnerProof,
  });
}

function foldTail(
  state: FactoryState,
  tail: ReturnType<typeof readTail>,
  options: Pick<
    FoldOptions,
    | 'ownerKeys'
    | 'ownerOrigin'
    | 'ownerProject'
    | 'ownerRevocations'
    | 'allowLegacyOwnerProof'
  >,
) {
  foldLines(
    state,
    tail.lines.map((line) => line.text),
    options,
  );
  state.log_offset = tail.offset;
  state.log_id = tail.id;
  return state;
}

/** Write state.json whole: a temporary file renamed into place. */
export function writeSnapshot(
  paths: Paths,
  now: Date = new Date(),
  options: OwnerOptions = {},
) {
  refuseRealFactoryHome(paths.state);
  ensureRoot(paths);
  const state = current(paths, options);
  state.generated_at = stamp(now);
  state.deploymentSettings = DEPLOYMENT_SETTINGS;
  state.repository = PRODUCT_REPO;
  // Distinguish a single boundary from snapshots predating the name history.
  if (state.boundary) state.repositoryHistory ??= [state.boundary];
  const askBodies = readAskBodies(paths.root, state.asks_open);
  if (Object.keys(askBodies).length) state.ask_bodies = askBodies;
  else delete state.ask_bodies;
  const temp = `${paths.state}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  renameSync(temp, paths.state);
  return state;
}

export type Draft = Omit<FactoryEvent, 'v' | 'ts'>;

type NoWrite = { written: false; reason: string; refused: boolean };
type SkippedDraft = { skip: string } | { refuse: string };
type WriteOptions = LockOptions & OwnerOptions & { now?: () => Date };

export type Outcome = { written: true; event: FactoryEvent } | NoWrite;

interface Batch {
  drafts: Draft[];
  /** An external write to confirm after validation but before appending events. */
  beforeWrite?: () => string | undefined;
}

/** Validate all drafts against the same fold, then append them under one lock. */
export function recordBatch(
  paths: Paths,
  decide: (state: FactoryState) => Batch | SkippedDraft,
  options: WriteOptions = {},
): { written: true; events: FactoryEvent[] } | NoWrite {
  refuseRealFactoryHome(paths.lock);
  ensureRoot(paths);
  return withLock(
    paths.lock,
    () => {
      const project = options.ownerProject ?? ownerProjectFor(paths);
      const state = current(paths, {
        ownerRegistry: options.ownerRegistry,
        ownerKeys: options.ownerKeys ?? options.ownerRegistry?.keys,
        ownerOrigin: options.ownerOrigin,
        ownerProject: project,
      });
      const batch = decide(state);
      if ('skip' in batch)
        return { written: false, reason: batch.skip, refused: false };
      if ('refuse' in batch)
        return { written: false, reason: batch.refuse, refused: true };

      // The stamp goes last, so it wins even over a caller-supplied timestamp.
      const ts = stamp(options.now?.() ?? new Date());
      const events = batch.drafts.map((draft): FactoryEvent => ({
        v: SCHEMA_VERSION,
        ...draft,
        ts,
      }));
      const trial: FactoryState = {
        ...emptyState(),
        log_lines: state.log_lines,
        subjects: structuredClone(
          Object.fromEntries(
            events.flatMap(({ subject }) =>
              state.subjects[subject]
                ? [[subject, state.subjects[subject]]]
                : [],
            ),
          ),
        ),
      };
      for (const [index, event] of events.entries()) {
        const invalid = eventProblem(event);
        if (invalid) return { written: false, reason: invalid, refused: true };
        const ignored = applyEvent(trial, event, {
          line: state.log_lines + index + 1,
          ownerKeys: options.ownerKeys ?? options.ownerRegistry?.keys,
          ownerOrigin: options.ownerOrigin,
          ownerProject: project,
          allowLegacyOwnerProof: allowsLegacyOwnerProof(paths),
        });
        if (ignored.length)
          return { written: false, reason: ignored.join('; '), refused: true };
      }

      const problem = batch.beforeWrite?.();
      if (problem) return { written: false, reason: problem, refused: true };
      if (events.length)
        writeLocked(
          paths,
          events.map((event) => JSON.stringify(event)),
        );
      return { written: true, events };
    },
    options,
  );
}

/** A single event, or a reason to write nothing. */
export function record(
  paths: Paths,
  decide: (state: FactoryState) => Draft | SkippedDraft,
  options: WriteOptions = {},
): Outcome {
  const result = recordBatch(
    paths,
    (state) => {
      const draft = decide(state);
      return 'skip' in draft || 'refuse' in draft ? draft : { drafts: [draft] };
    },
    options,
  );
  return result.written ? { written: true, event: result.events[0]! } : result;
}
