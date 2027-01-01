import { commitIdentity } from './commit-identity.ts';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { LOCAL_PRODUCT_KEYS } from './local-settings.ts';
import { modelRouteOrder } from './model-routes.ts';
import { validateProjectConfig } from './project-file.ts';
import { effectiveReviewPolicy } from './review-policy.ts';
import { FACTORY_WATCH_KINDS, watchRoutesDisplay } from './watch-routes.ts';
import type {
  BuilderSeat,
  MainSafetySettings,
  NoticeSettings,
  ProjectFile,
  ReviewSessionSettings,
  RoutingSettings,
  WatchRepairMode,
  WatchRouteOverride,
} from './project-types.ts';

export const hostDefaults = {
  maxCpuLoadPct: 150,
  maxMemoryUsedPct: 99,
  minFreeDiskPct: 5,
  sweepFreeDiskPct: 12,
};

const taskKeys = [
  'maxCpuLoadPct',
  'maxMemoryUsedPct',
  'minFreeDiskPct',
  'sweepFreeDiskPct',
  'maxBuilderSessions',
  'maxSecondSessions',
  'startsPerTick',
  'waveOrder',
  'startWaves',
  'urgentFastStart',
  'modelRoutes',
] as const;

const legacyCap = 'maxBuilderSessionsWithoutAccount';
export const LEGACY_CAP_MESSAGE =
  'maxBuilderSessionsWithoutAccount is deprecated and ignored. Remove it from project.yml or set it to null in config apply. Builder starts follow account headroom.';

export type RoutingTargetSource =
  | 'operating.routingPolicy.targetPct'
  | 'project.usage.routingPolicy.targetPct'
  | 'project.usage.weeklyPct';

export interface RoutingTarget {
  targetPct: number;
  source: RoutingTargetSource;
}

export function routingSettings(usage: ProjectFile['usage']): RoutingSettings {
  return {
    preferred: ['claude', 'antigravity-claude'],
    bandPct: 10,
    dwellMinutes: 60,
    boostHours: 48,
    reserved: usage.reserved ?? {},
    builderLastResort: [],
    builderRanking: 'projected',
    builderFallbackOrder: [],
    ...usage.routingPolicy,
    targetPct: usage.routingPolicy?.targetPct ?? usage.weeklyPct,
    secondSessionMarginPct:
      usage.routingPolicy?.secondSessionMarginPct ??
      usage.secondSessionMarginPct ??
      10,
  };
}

export function routingTarget(
  usage: ProjectFile['usage'],
  overrides: Record<string, unknown> = {},
): RoutingTarget {
  const overridePolicy = Object.hasOwn(overrides, 'routingPolicy')
    ? overrides.routingPolicy
    : undefined;
  const patched =
    overridePolicy !== null && overridePolicy !== undefined
      ? policyPatch(overridePolicy)
      : undefined;
  const hasOverride =
    patched !== undefined &&
    Object.hasOwn(patched, 'targetPct') &&
    patched.targetPct !== null &&
    patched.targetPct !== undefined;
  const source: RoutingTargetSource = hasOverride
    ? 'operating.routingPolicy.targetPct'
    : usage.routingPolicy?.targetPct !== undefined
      ? 'project.usage.routingPolicy.targetPct'
      : 'project.usage.weeklyPct';
  return {
    targetPct: routingSettings(usage).targetPct,
    source,
  };
}

export const DEFAULT_QUEUE_WAIT_LIMIT_MINUTES = 15;
export const DEFAULT_MAX_CAPACITY_WAIT_MINUTES = 120;

export const DEFAULT_MAIN_SAFETY_DUE_MINUTES = 30;
export const DEFAULT_MAIN_SAFETY_DUE_LANDINGS = 5;
export const DEFAULT_MAIN_SAFETY_REVERT = true;

export const DEFAULT_RELEASE_RUNNER_WAIT_PER_RUN = true;
export const DEFAULT_RELEASE_RUNNER_WAIT_MIN = 30;
export const DEFAULT_RELEASE_RUNNER_WAIT_SKIP_OWN_HOLDERS = true;
export const DEFAULT_COLLECTOR_STALE_RESTART_HOLD_MIN = 15;
export const DEFAULT_TASK_DIGEST_MINUTES = 60;
export const DEFAULT_SKIP_BACKSTOP_ON_PROGRESS = true;
export const DEFAULT_MEASUREMENT_SELF_POST = true;
export const DEFAULT_REVIEW_QUEUED_MIN = 60;
export const DEFAULT_RUNNER_POOL_WAIT_MIN = 30;

export const DEFAULT_MAX_REVIEWS_PER_ROLE = 6;
export const DEFAULT_REVIEW_FOLDER_RETENTION_DAYS = 7;

/** Days after archive and last change before a finished review folder is removed without content checks (0 switches it off). */
export const reviewFolderRetentionDays = (config: ProjectFile): number =>
  config.review.folderRetentionDays ?? DEFAULT_REVIEW_FOLDER_RETENTION_DAYS;

/**
 * How many days an archived session of the project's team is kept before the
 * retention pass may delete it (session-retention.ts), and the fewest a
 * project may set: past a week, so the cost week report and every reader of
 * a recent session's record has read it.
 */
export const DEFAULT_SESSION_RETENTION_DAYS = 30;
export const MIN_SESSION_RETENTION_DAYS = 14;

/** The days an archived session is kept before the retention pass may delete it. */
export const sessionRetentionDays = (config: ProjectFile): number =>
  config.sessions?.retentionDays ?? DEFAULT_SESSION_RETENTION_DAYS;

export function mainSafetySettings(config: ProjectFile): MainSafetySettings {
  return {
    dueMinutes:
      config.mainSafety?.dueMinutes ?? DEFAULT_MAIN_SAFETY_DUE_MINUTES,
    dueLandings:
      config.mainSafety?.dueLandings ?? DEFAULT_MAIN_SAFETY_DUE_LANDINGS,
    revert: config.mainSafety?.revert ?? DEFAULT_MAIN_SAFETY_REVERT,
  };
}

/** The main-safety suite roots the project declares (none means the factory defaults). */
export function mainSafetySuiteRoots(
  config: ProjectFile,
): Record<string, string[]> {
  return { ...(config.mainSafety?.suiteRoots ?? {}) };
}

export function noticeSettings(config: ProjectFile): NoticeSettings {
  return {
    releaseRunnerWaitPerRun:
      config.notices?.releaseRunnerWaitPerRun ??
      DEFAULT_RELEASE_RUNNER_WAIT_PER_RUN,
    releaseRunnerWaitMin:
      config.notices?.releaseRunnerWaitMin ?? DEFAULT_RELEASE_RUNNER_WAIT_MIN,
    releaseRunnerWaitSkipOwnHolders:
      config.notices?.releaseRunnerWaitSkipOwnHolders ??
      DEFAULT_RELEASE_RUNNER_WAIT_SKIP_OWN_HOLDERS,
    collectorStaleRestartHoldMin:
      config.notices?.collectorStaleRestartHoldMin ??
      DEFAULT_COLLECTOR_STALE_RESTART_HOLD_MIN,
    taskDigestMinutes:
      config.notices?.taskDigestMinutes ?? DEFAULT_TASK_DIGEST_MINUTES,
    skipBackstopOnProgress:
      config.notices?.skipBackstopOnProgress ??
      DEFAULT_SKIP_BACKSTOP_ON_PROGRESS,
    measurementSelfPost:
      config.notices?.measurementSelfPost ?? DEFAULT_MEASUREMENT_SELF_POST,
    reviewQueuedMin:
      config.notices?.reviewQueuedMin ?? DEFAULT_REVIEW_QUEUED_MIN,
    runnerPoolWaitMin:
      config.notices?.runnerPoolWaitMin ?? DEFAULT_RUNNER_POOL_WAIT_MIN,
    runnerPoolWaitMinByLabel: Object.fromEntries(
      Object.entries(config.notices?.runnerPoolWaitMinByLabel ?? {}).map(
        ([label, min]) => [label.toLowerCase(), min],
      ),
    ),
  };
}

export function reviewSessionSettings(
  review: ProjectFile['review'],
): ReviewSessionSettings {
  const maxPerRole =
    review.sessions?.maxPerRole ?? DEFAULT_MAX_REVIEWS_PER_ROLE;
  return {
    maxPerRole,
    g5: review.sessions?.g5 ?? maxPerRole,
    g6: review.sessions?.g6 ?? maxPerRole,
  };
}

export const queueWaitLimitMinutes = (config: ProjectFile) =>
  config.queueGate?.waitLimitMinutes ?? DEFAULT_QUEUE_WAIT_LIMIT_MINUTES;

export const queueMaxCapacityWaitMinutes = (config: ProjectFile) =>
  config.queueGate?.maxCapacityWaitMinutes ?? DEFAULT_MAX_CAPACITY_WAIT_MINUTES;

export const OPERATIONS_SUBJECT = 'ref:operating-settings';

export function operationsPath(root: string, repo: string) {
  return join(
    root,
    'operations-' + encodeURIComponent(repo.toLowerCase()) + '.json',
  );
}

export function operationsPatch(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected an operating settings object');
  const entries = Object.entries(value);
  for (const [key] of entries)
    if (
      key !== 'addBuilderSeats' &&
      key !== 'routingPolicy' &&
      key !== 'reviewSessions' &&
      key !== 'reviewFolderRetentionDays' &&
      key !== 'commitIdentity' &&
      key !== 'reviewPolicy' &&
      key !== 'watchRoutes' &&
      key !== 'watchRepairs' &&
      key !== legacyCap &&
      key !== 'queueGate' &&
      key !== 'mainSafety' &&
      key !== 'notices' &&
      key !== 'sessions' &&
      key !== 'local' &&
      !taskKeys.some((allowed) => allowed === key)
    )
      throw new Error('Only installation operating settings may be overridden');
  return Object.fromEntries(entries);
}

type Operations = Record<string, unknown>;

export interface PendingOperations {
  id: string;
  offset: number;
  bytes: number;
  next: Operations;
}

/** A complete audit line commits the settings at the byte where it was appended. */
function hasAudit(log: string, pending: PendingOperations) {
  const { id, offset, bytes } = pending;
  if (
    typeof id !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(id) ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(bytes) ||
    bytes < 1 ||
    bytes > 1024 * 1024
  )
    throw new Error('Invalid operating settings receipt');
  let fd: number;
  try {
    fd = openSync(log, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  try {
    const buffer = Buffer.alloc(bytes);
    let count = 0;
    while (count < bytes) {
      const read = readSync(fd, buffer, count, bytes - count, offset + count);
      if (read === 0) break;
      count += read;
    }
    const lines = buffer.toString('utf8', 0, count).replace(/^\n/, '');
    const end = lines.indexOf('\n');
    if (end < 0) return false;
    try {
      const event = JSON.parse(lines.slice(0, end));
      return (
        event?.subject === OPERATIONS_SUBJECT &&
        event?.by === 'collector:config' &&
        event?.fields?.operationId === id
      );
    } catch {
      return false;
    }
  } finally {
    closeSync(fd);
  }
}

export function readOperations(file: string, log: string): Operations {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  try {
    const { version, current, pending } = JSON.parse(raw);
    if (version !== 1) throw new Error('Unknown operating settings format');
    return operationsPatch(
      pending && hasAudit(log, pending) ? pending.next : current,
    );
  } catch {
    throw new Error('Cannot read valid installation settings from ' + file);
  }
}

export function commitOperations(file: string, current: Operations) {
  const staged = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(
      staged,
      JSON.stringify({ version: 1, current }, null, 2) + '\n',
      {
        flag: 'wx',
        mode: 0o600,
      },
    );
    renameSync(staged, file);
  } finally {
    rmSync(staged, { force: true });
  }
}

export function stageOperations(
  file: string,
  current: Operations,
  pending: PendingOperations,
) {
  const staged = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(
      staged,
      JSON.stringify({ version: 1, current, pending }, null, 2) + '\n',
      {
        flag: 'wx',
        mode: 0o600,
      },
    );
    renameSync(staged, file);
  } finally {
    rmSync(staged, { force: true });
  }
}

function seatAdditions(value: unknown): BuilderSeat[] {
  if (
    !Array.isArray(value) ||
    value.some(
      (seat) => !seat || typeof seat !== 'object' || Array.isArray(seat),
    )
  )
    throw new Error('Expected a list of builder seats');
  return value as BuilderSeat[];
}

export function effectiveProjectConfig(
  defaults: ProjectFile,
  overrides: Record<string, unknown>,
): ProjectFile {
  const seats = defaults.builderSeats.slice();
  const additions = seatAdditions(overrides.addBuilderSeats ?? []);
  const roles = new Set<string>();
  for (const seat of additions) {
    if (roles.has(seat.role))
      throw new Error('Builder seat additions contain a duplicate role');
    roles.add(seat.role);
    // A new default can absorb an identical local addition.
    if (!seats.some((existing) => isDeepStrictEqual(existing, seat)))
      seats.push(seat);
  }
  const task = {
    ...defaults.task,
    ...Object.fromEntries(
      taskKeys.flatMap((key) =>
        Object.hasOwn(overrides, key) ? [[key, overrides[key]]] : [],
      ),
    ),
  };
  const usage = {
    ...defaults.usage,
    ...(Object.hasOwn(overrides, 'routingPolicy')
      ? {
          routingPolicy: mergeRoutingPolicy(
            defaults.usage.routingPolicy ?? {},
            overrides.routingPolicy,
          ),
        }
      : {}),
  };
  const review = {
    ...defaults.review,
    ...(Object.hasOwn(overrides, 'reviewSessions')
      ? {
          sessions: {
            ...defaults.review.sessions,
            ...reviewSessionsPatch(overrides.reviewSessions),
          },
        }
      : {}),
    ...(Object.hasOwn(overrides, 'reviewFolderRetentionDays')
      ? {
          folderRetentionDays: reviewFolderRetentionDaysPatch(
            overrides.reviewFolderRetentionDays,
          ),
        }
      : {}),
    ...(Object.hasOwn(overrides, 'reviewPolicy')
      ? {
          policy: {
            ...reviewPolicyPatch(overrides.reviewPolicy)!,
            ...(defaults.review.policy?.carryPaths
              ? { carryPaths: defaults.review.policy.carryPaths }
              : {}),
            ...(defaults.review.policy?.guardedPathsFloor !== undefined
              ? {
                  guardedPathsFloor: defaults.review.policy.guardedPathsFloor,
                }
              : {}),
          },
        }
      : {}),
  };
  const routed = Object.hasOwn(overrides, 'watchRoutes')
    ? {
        ...defaults.watch,
        routes: mergeWatchRouteOverrides(
          defaults.watch?.routes ?? {},
          watchRoutesPatch(overrides.watchRoutes),
        ),
      }
    : defaults.watch;
  const watch = Object.hasOwn(overrides, 'watchRepairs')
    ? { ...routed, repairs: watchRepairsPatch(overrides.watchRepairs) }
    : routed;
  return validateProjectConfig(
    {
      ...defaults,
      ...(Object.hasOwn(overrides, 'local')
        ? { product: { ...defaults.product, ...localPatch(overrides.local) } }
        : {}),
      builderSeats: seats,
      review,
      task,
      usage,
      ...(watch ? { watch } : {}),
      ...(Object.hasOwn(overrides, 'queueGate')
        ? {
            queueGate: {
              ...defaults.queueGate,
              ...queueGatePatch(overrides.queueGate),
            },
          }
        : {}),
      ...(Object.hasOwn(overrides, 'mainSafety')
        ? {
            mainSafety: {
              ...defaults.mainSafety,
              ...mainSafetyPatch(overrides.mainSafety),
            },
          }
        : {}),
      ...(Object.hasOwn(overrides, 'notices')
        ? {
            notices: {
              ...defaults.notices,
              ...noticesPatch(overrides.notices),
            },
          }
        : {}),
      ...(Object.hasOwn(overrides, 'sessions')
        ? {
            sessions: {
              ...defaults.sessions,
              ...sessionsPatch(overrides.sessions),
            },
          }
        : {}),
    },
    defaults.product.base,
  );
}

const localKeys = new Set<string>(LOCAL_PRODUCT_KEYS);

// The installation's own values for a project file's installation-local
// fields (local-settings.ts); the schema checks each one after the merge.
function localPatch(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected a local object');
  const entries = Object.entries(value);
  if (entries.some(([key]) => !localKeys.has(key)))
    throw new Error('The local settings contain an unknown field');
  return Object.fromEntries(entries);
}

const queueGateKeys = new Set(['waitLimitMinutes', 'maxCapacityWaitMinutes']);

function queueGatePatch(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected a queueGate object');
  const entries = Object.entries(value);
  if (entries.some(([key]) => !queueGateKeys.has(key)))
    throw new Error('project.queueGate contains an unknown field');
  return Object.fromEntries(entries);
}

const mainSafetyKeys = new Set(['dueMinutes', 'dueLandings', 'revert']);

function mainSafetyPatch(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected a mainSafety object');
  const entries = Object.entries(value);
  if (entries.some(([key]) => !mainSafetyKeys.has(key)))
    throw new Error('project.mainSafety contains an unknown field');
  return Object.fromEntries(entries);
}

const noticesKeys = new Set([
  'releaseRunnerWaitPerRun',
  'releaseRunnerWaitMin',
  'releaseRunnerWaitSkipOwnHolders',
  'collectorStaleRestartHoldMin',
  'taskDigestMinutes',
  'skipBackstopOnProgress',
  'measurementSelfPost',
  'reviewQueuedMin',
  'runnerPoolWaitMin',
  'runnerPoolWaitMinByLabel',
]);

function noticesPatch(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected a notices object');
  const entries = Object.entries(value);
  if (entries.some(([key]) => !noticesKeys.has(key)))
    throw new Error('project.notices contains an unknown field');
  return Object.fromEntries(entries);
}

const sessionsKeys = new Set(['retentionDays']);

function sessionsPatch(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected a sessions object');
  const entries = Object.entries(value);
  if (entries.some(([key]) => !sessionsKeys.has(key)))
    throw new Error('project.sessions contains an unknown field');
  return Object.fromEntries(entries);
}

// The mode can be promoted independently of the operator's share bounds.
// Null clears just that override, restoring the project-file value.
function mergeRoutingPolicy(base: unknown, patch: unknown) {
  const merged = { ...policyPatch(base), ...policyPatch(patch) };
  if (merged.outcomes != null) {
    const outcomes = Object.fromEntries(
      Object.entries({
        ...policyPatch(policyPatch(base).outcomes ?? {}),
        ...policyPatch(merged.outcomes),
      }).filter(([, value]) => value !== null),
    );
    if (Object.keys(outcomes).length) merged.outcomes = outcomes;
    else delete merged.outcomes;
  }
  return Object.fromEntries(
    Object.entries(merged).filter(([, value]) => value !== null),
  );
}

function policyPatch(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected a routingPolicy object');
  return value as Record<string, unknown>;
}

const reviewSessionKeys = new Set(['maxPerRole', 'g5', 'g6']);

function reviewSessionsPatch(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected a reviewSessions object');
  for (const key of Object.keys(value))
    if (!reviewSessionKeys.has(key))
      throw new Error('project.review.sessions contains an unknown field');
  return value as Record<string, unknown>;
}

function reviewFolderRetentionDaysPatch(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > 3650
  )
    throw new Error(
      'Expected reviewFolderRetentionDays to be an integer from 0 to 3650',
    );
  return value;
}

const reviewPolicyKeys = new Set([
  'maxRounds',
  'default',
  'classes',
  'delta',
  'needsG6Delta',
  'guardedDelta',
  'defaultRisk',
  'declarationPaths',
]);

function reviewPolicyPatch(value: unknown): ProjectFile['review']['policy'] {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected a reviewPolicy object');
  for (const key of Object.keys(value)) {
    if (!reviewPolicyKeys.has(key))
      throw new Error(
        key === 'guardedPathsFloor' || key === 'carryPaths'
          ? `review.policy.${key} can be set only in .factory/project.yml`
          : 'project.review.policy contains an unknown field',
      );
  }
  return value as ProjectFile['review']['policy'];
}

const watchRouteFields = new Set(['to', 'everyMin', 'once']);

function watchRouteEntryPatch(value: unknown): WatchRouteOverride {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected a watch route object');
  const entries = Object.entries(value);
  if (!entries.length)
    throw new Error('Expected at least one watch route field');
  for (const [field] of entries)
    if (!watchRouteFields.has(field))
      throw new Error('project.watch.routes contains an unknown field');
  return Object.fromEntries(entries) as WatchRouteOverride;
}

function watchRoutesPatch(
  value: unknown,
): Record<string, WatchRouteOverride | null> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected a watchRoutes object');
  const result: Record<string, WatchRouteOverride | null> = {};
  for (const [kind, route] of Object.entries(value)) {
    if (!FACTORY_WATCH_KINDS.has(kind))
      throw new Error(
        'project.watch.routes contains an unknown factory watch kind',
      );
    result[kind] = route === null ? null : watchRouteEntryPatch(route);
  }
  return result;
}

const WATCH_REPAIR_MODES: readonly WatchRepairMode[] = ['off', 'dry', 'on'];

/** The watch job's repair switch when neither the project nor the installation sets it. */
export const DEFAULT_WATCH_REPAIRS: WatchRepairMode = 'dry';

function watchRepairsPatch(value: unknown): WatchRepairMode {
  if (!WATCH_REPAIR_MODES.includes(value as WatchRepairMode))
    throw new Error('Expected watchRepairs to be off, dry or on');
  return value as WatchRepairMode;
}

/** Whether the watch job runs lead-safe doctor repairs (auto-repairs.ts). */
export const watchRepairMode = (config: ProjectFile): WatchRepairMode =>
  config.watch?.repairs ?? DEFAULT_WATCH_REPAIRS;

function mergeWatchRouteOverrides(
  base: Readonly<Record<string, WatchRouteOverride>>,
  patch: Readonly<Record<string, WatchRouteOverride | null>>,
): Record<string, WatchRouteOverride> {
  const merged: Record<string, WatchRouteOverride> = {};
  for (const [kind, route] of Object.entries(base)) merged[kind] = { ...route };
  for (const [kind, route] of Object.entries(patch)) {
    if (route === null) delete merged[kind];
    else merged[kind] = { ...merged[kind], ...route };
  }
  return merged;
}

export function mergeOperations(
  previous: Record<string, unknown>,
  patch: Record<string, unknown>,
) {
  const next = { ...previous };
  for (const [key, value] of Object.entries(operationsPatch(patch))) {
    if (key === 'addBuilderSeats') {
      // A retry after a successful write leaves existing additions in place.
      const seats = seatAdditions(previous.addBuilderSeats ?? []).slice();
      for (const seat of seatAdditions(value)) {
        if (!seats.some((existing) => isDeepStrictEqual(existing, seat)))
          seats.push(seat);
      }
      next.addBuilderSeats = seats;
    } else if (value === null) delete next[key];
    else if (key === legacyCap) throw new Error(LEGACY_CAP_MESSAGE);
    else if (key === 'routingPolicy') {
      const policy = mergeRoutingPolicy(previous[key] ?? {}, value);
      if (Object.keys(policy).length) next[key] = policy;
      else delete next[key];
    } else if (key === 'local') {
      const local = Object.fromEntries(
        Object.entries({
          ...localPatch(previous[key] ?? {}),
          ...localPatch(value),
        }).filter(([, override]) => override !== null),
      );
      if (Object.keys(local).length) next[key] = local;
      else delete next[key];
    } else if (key === 'queueGate') {
      const gate = Object.fromEntries(
        Object.entries({
          ...queueGatePatch(previous[key] ?? {}),
          ...queueGatePatch(value),
        }).filter(([, override]) => override !== null),
      );
      if (Object.keys(gate).length) next[key] = gate;
      else delete next[key];
    } else if (key === 'mainSafety') {
      const safety = Object.fromEntries(
        Object.entries({
          ...mainSafetyPatch(previous[key] ?? {}),
          ...mainSafetyPatch(value),
        }).filter(([, override]) => override !== null),
      );
      if (Object.keys(safety).length) next[key] = safety;
      else delete next[key];
    } else if (key === 'notices') {
      const notices = Object.fromEntries(
        Object.entries({
          ...noticesPatch(previous[key] ?? {}),
          ...noticesPatch(value),
        }).filter(([, override]) => override !== null),
      );
      if (Object.keys(notices).length) next[key] = notices;
      else delete next[key];
    } else if (key === 'sessions') {
      const sessions = Object.fromEntries(
        Object.entries({
          ...sessionsPatch(previous[key] ?? {}),
          ...sessionsPatch(value),
        }).filter(([, override]) => override !== null),
      );
      if (Object.keys(sessions).length) next[key] = sessions;
      else delete next[key];
    } else if (key === 'reviewSessions') {
      const sessions = Object.fromEntries(
        Object.entries({
          ...reviewSessionsPatch(previous[key] ?? {}),
          ...reviewSessionsPatch(value),
        }).filter(([, override]) => override !== null),
      );
      if (Object.keys(sessions).length) next[key] = sessions;
      else delete next[key];
    } else if (key === 'reviewFolderRetentionDays') {
      next[key] = reviewFolderRetentionDaysPatch(value);
    } else if (key === 'commitIdentity') {
      next[key] = commitIdentity(value);
    } else if (key === 'reviewPolicy') {
      next[key] = reviewPolicyPatch(value);
    } else if (key === 'watchRepairs') {
      next[key] = watchRepairsPatch(value);
    } else if (key === 'watchRoutes') {
      const previousRoutes =
        previous[key] !== undefined
          ? (watchRoutesPatch(previous[key]) as Record<
              string,
              WatchRouteOverride
            >)
          : {};
      const routes = mergeWatchRouteOverrides(
        previousRoutes,
        watchRoutesPatch(value),
      );
      if (Object.keys(routes).length) next[key] = routes;
      else delete next[key];
    } else next[key] = value;
  }
  return next;
}

export function operatingSettings(
  config: ProjectFile,
  overrides: Record<string, unknown> = {},
) {
  const task = { ...hostDefaults, ...config.task };
  return {
    commitIdentity: commitIdentity(overrides.commitIdentity) ?? null,
    builderSeats: config.builderSeats,
    queueGate: {
      waitLimitMinutes: queueWaitLimitMinutes(config),
      maxCapacityWaitMinutes: queueMaxCapacityWaitMinutes(config),
    },
    mainSafety: mainSafetySettings(config),
    notices: noticeSettings(config),
    sessions: { retentionDays: sessionRetentionDays(config) },
    ...Object.fromEntries(
      taskKeys.map((key) => [
        key,
        key === 'urgentFastStart'
          ? (config.task.urgentFastStart ?? true)
          : (task[key] ?? null),
      ]),
    ),
    modelRoutes: modelRouteOrder(config),
    reviewSessions: reviewSessionSettings(config.review),
    reviewFolderRetentionDays: reviewFolderRetentionDays(config),
    reviewPolicy: effectiveReviewPolicy(config.review),
    routingPolicy: routingSettings(config.usage),
    routingTarget: routingTarget(config.usage, overrides),
    watchRoutes: watchRoutesDisplay(config.watch?.routes),
    watchRepairs: watchRepairMode(config),
    local: Object.fromEntries(
      LOCAL_PRODUCT_KEYS.map((key) => [key, config.product[key] ?? null]),
    ),
  };
}
