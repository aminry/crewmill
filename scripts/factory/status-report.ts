import {
  MAIN_HEALTH,
  NOTICE_SETTINGS,
  OPS_HOOKS,
  REVIEW_SESSION_LIMITS,
  installationJobPrefix,
} from './project.ts';
import process from 'node:process';
import { readQueueRuns } from './queue-runs.ts';
import { contractForksLine } from './contract-runs.ts';
import { contractTimesLines } from './contract-times.ts';
import { mergeFreezeSeen } from './merge-freeze.ts';
import { queueGateStatusLine } from './auto-queue.ts';
import { mainSafetyLine } from './main-safety.ts';
import { budgetStatusLine } from './actions-budget.ts';
import { fleetSpendStatusLine } from './fleet-spend.ts';
import { ackLines } from './watch-acks.ts';
import { mainHealthLine, quarantineLines } from './main-health.ts';
import { recordedLimits } from './limit-resume.ts';
import { capacityLines } from './router.ts';
import { readProviders } from './runtime-providers.ts';
import {
  inactiveCapacityRoles,
  mergeAccounts,
  readAccounts,
  readCleared,
} from './capacity.ts';
import { readUsage, readUsageHistory } from './usage.ts';
import { factoryPaths, sharedRoot } from './log.ts';
import { rosterRefusalLines } from './roster.ts';
import { readStoppedRoles } from './seat-state.ts';
import { dayReport, readSnapshots } from './cost.ts';
import { readFactoryMerge, statusLines } from './status.ts';
import { readTaskCosts } from './task-runner.ts';
import { autocompactRoles, watchLines } from './resets/watch.ts';
import { queuedWaitingLines } from './approved-waiting.ts';
import { appProductLines, readFactoryReleaseBlock } from './watch-probes.ts';
import { readWorkspaceSweepWaiting } from './workspace-sweep.ts';
import { ROUTES } from './recycle.ts';
import { readReviews, reviewsEnabled } from './review-request.ts';
import { readDispatch, reviewQueueLines } from './review-dispatch.ts';
import { roundGrantLines } from './review-grants.ts';
import { projectCapsOf } from './session-caps.ts';
import { current } from './state.ts';
import { readCollectSchedule } from './collect-schedule.ts';
import { localScheduler } from './platform/index.ts';
import { realRunner } from './runner.ts';
import { collectTickCeilingMs } from './watch-jobs.ts';

export function reportStatus(
  paths: ReturnType<typeof factoryPaths>,
  state: ReturnType<typeof current>,
  now: Date,
) {
  const today = now.toISOString().slice(0, 10);
  const snapshots = readSnapshots(paths);
  const taken = snapshots.filter((one) => one.ts.slice(0, 10) === today);
  const reviews = reviewsEnabled(paths)
    ? readReviews(paths).filter((one) => !one.archivedAt)
    : null;
  const installationCap = projectCapsOf(process.env).installation;
  const reviewSessions = reviews
    ? `${(['g5', 'g6'] as const)
        .map((reviewer) => {
          const role = reviews.filter((one) => one.reviewer === reviewer);
          const queued = role.filter((one) => one.status === 'queued').length;
          const active = role.filter(
            (one) => one.status === 'starting' || one.status === 'active',
          ).length;
          return `${reviewer.toUpperCase()} ${active}/${REVIEW_SESSION_LIMITS[reviewer]} active, ${queued} queued`;
        })
        .join(
          '; ',
        )}${installationCap ? ` (installation cap ${installationCap})` : ''}`
    : undefined;
  return statusLines({
    state,
    now,
    sessionCaps: projectCapsOf(process.env),
    projectId: process.env.FACTORY_PROJECT_ID,
    collectSchedule: readCollectSchedule(paths.root),
    watch: stateWatchLines(paths, state, now),
    capacity: capacityLines(
      ROUTES,
      mergeAccounts(
        readAccounts(sharedRoot(paths)),
        recordedLimits(process.env, now),
        now,
        readCleared(sharedRoot(paths)),
      ),
      now,
      readUsage(sharedRoot(paths), now),
      inactiveCapacityRoles(readStoppedRoles(paths.root), reviews !== null),
      readUsageHistory(sharedRoot(paths), now),
      state,
      readProviders(sharedRoot(paths), now),
    ),
    cost: taken.length ? dayReport(snapshots, state, today) : null,
    costAt: taken.at(-1)?.ts ?? null,
    taskCosts: Object.values(readTaskCosts(paths.root).finished),
    factoryMerge: readFactoryMerge(paths.root),
    workspaceSweep: readWorkspaceSweepWaiting(paths.root),
    factoryReleaseBlock: readFactoryReleaseBlock(sharedRoot(paths)),
    queueRuns: readQueueRuns(paths.root),
    queueGate: OPS_HOOKS.queueGate
      ? queueGateStatusLine(paths.root, now)
      : undefined,
    mainSafety: mainSafetyLine(paths.root),
    contractForks: contractForksLine(paths.root),
    contractTimes: contractTimesLines(paths.root),
    mainHealth: MAIN_HEALTH ? mainHealthLine(paths.root, now) : undefined,
    quarantine: MAIN_HEALTH?.quarantineFile
      ? quarantineLines(paths.root, now)
      : undefined,
    actionsBudget: budgetStatusLine(paths.root),
    fleetSpend: fleetSpendStatusLine(
      paths.root,
      now,
      OPS_HOOKS.fleetSpendReport,
    ),
    acks: ackLines(paths.root, now),
    reviewSessions,
    reviewQueue: reviews
      ? reviewQueueLines(
          reviews,
          readDispatch(paths),
          now,
          REVIEW_SESSION_LIMITS,
          state,
        )
      : undefined,
    roundGrants: reviews ? roundGrantLines(paths, now) : undefined,
  });
}

/** The watch's lines the state answers: nothing is read from GitHub or sent. */
export function stateWatchLines(
  paths: ReturnType<typeof factoryPaths>,
  state: ReturnType<typeof current>,
  now: Date,
  persistRestartHold = false,
) {
  const beats = Object.values(state.collectors)
    .map((beat) => Date.parse(beat.ts))
    .filter((ts) => Number.isFinite(ts));
  const oldestBeatMs = beats.length ? Math.min(...beats) : undefined;
  return [
    ...watchLines(
      state,
      now,
      autocompactRoles(paths.root),
      readStoppedRoles(paths.root),
      reviewsEnabled(paths),
      mergeFreezeSeen(paths.root, now),
      () =>
        collectTickCeilingMs(
          {
            run: realRunner,
            scheduler: localScheduler(realRunner),
            root: paths.root,
            now,
          },
          installationJobPrefix(sharedRoot(paths)),
          NOTICE_SETTINGS.collectorStaleRestartHoldMin,
          {
            kind: 'collect',
            lastActivityMs: oldestBeatMs,
            persist: persistRestartHold,
          },
        ),
      REVIEW_SESSION_LIMITS,
      readCollectSchedule(paths.root),
    ),
    ...queuedWaitingLines(paths.root, state, now),
    ...appProductLines(sharedRoot(paths)),
    ...rosterRefusalLines(paths.root, now),
  ];
}
