import { leadExitStatus } from './provider-exit.ts';
import { cloudStatus } from './cloud-ledger.ts';
import { builderWaitLine } from './contract-priority.ts';
import { signalWarnings } from './main-health-state.ts';
import {
  PROJECT_WARNINGS,
  MAIN_HEALTH,
  OPS_HOOKS,
  REVIEW_SESSION_LIMITS,
} from './project.ts';
import { retiredReviewLines } from './retired-reviews.ts';
import { runtimeFor } from './runtime/index.ts';
import { realRunner } from './runner.ts';
import process from 'node:process';
import { readQueueRuns } from './queue-runs.ts';
import { contractForksLine, contractWaitLine } from './contract-runs.ts';
import { contractTimesLines } from './contract-times.ts';
import { queueGateStatusLine } from './auto-queue.ts';
import { mainSafetyLine } from './main-safety.ts';
import { budgetStatusLine } from './actions-budget.ts';
import { fleetSpendStatusLine } from './fleet-spend.ts';
import { cpuPressureStatus } from './cpu-pressure.ts';
import { ackLines } from './watch-acks.ts';
import { mainHealthLine, quarantineLines } from './main-health.ts';
import { PaseoStoreError } from './paseo-records.ts';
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
import { readStoppedRoles } from './seat-state.ts';
import { dayReport, readSnapshots } from './cost.ts';
import { readFactoryMerge, statusLines } from './status.ts';
import { readTaskCosts } from './task-runner.ts';
import { readFactoryReleaseBlock } from './watch-probes.ts';
import { readWorkspaceSweepWaiting } from './workspace-sweep.ts';
import { ROUTES } from './recycle.ts';
import { readReviews, reviewsEnabled } from './review-request.ts';
import { readDispatch, reviewQueueLines } from './review-dispatch.ts';
import { roundGrantLines } from './review-grants.ts';
import { projectCapsOf } from './session-caps.ts';
import { current } from './state.ts';
import { readCollectSchedule } from './collect-schedule.ts';
import { stateWatchLines } from './watch-state.ts';
import { waitingLines } from './pending-requests.ts';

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
  // A failed limit read must not publish an optimistic route. Keep the
  // remainder of the status report available to diagnose the outage.
  let capacity: string[] = [];
  let issue: string | undefined;
  try {
    capacity = capacityLines(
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
    );
  } catch (error) {
    if (!(error instanceof PaseoStoreError)) throw error;
    issue = 'Capacity unavailable: ' + error.message;
  }
  const lines = statusLines({
    state,
    now,
    sessionCaps: projectCapsOf(process.env),
    projectId: process.env.FACTORY_PROJECT_ID,
    collectSchedule: readCollectSchedule(paths.root),
    watch: stateWatchLines(paths, state, now),
    capacity,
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
    contractWait:
      [
        contractWaitLine(paths.root, now),
        builderWaitLine(sharedRoot(paths), paths.root, now),
      ]
        .filter(Boolean)
        .join('\n') || null,
    contractForks: contractForksLine(paths.root),
    contractTimes: contractTimesLines(paths.root),
    mainHealth: MAIN_HEALTH
      ? [
          mainHealthLine(paths.root, now),
          ...[
            ...PROJECT_WARNINGS,
            ...signalWarnings(paths.root, now, MAIN_HEALTH.sources),
          ].map((line) => 'warning: ' + line),
        ].join('\n')
      : undefined,
    quarantine: MAIN_HEALTH?.quarantineFile
      ? quarantineLines(paths.root, now, MAIN_HEALTH)
      : undefined,
    actionsBudget: budgetStatusLine(paths.root),
    fleetSpend: fleetSpendStatusLine(
      paths.root,
      now,
      OPS_HOOKS.fleetSpendReport,
    ),
    cpuPressure: cpuPressureStatus(paths.root, now),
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
  if (issue) lines.push(issue);
  return lines.concat(
    leadExitStatus(paths, now),
    waitingLines(paths.root, now),
    cloudStatus(sharedRoot(paths), now),
    retiredReviewLines(
      paths,
      () => runtimeFor(realRunner, { root: sharedRoot(paths) }).list(),
      state,
    ),
  );
}
