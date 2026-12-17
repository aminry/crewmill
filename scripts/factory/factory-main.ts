// factory: commands for the factory and its agents.
//
//   crewmill collect [--only github,review-tier,actions,deploys,paseo,slots,plan]
//   crewmill close-tasks [--write]    close the issues of proven tasks (dry by default; the tick passes --write)
//   crewmill landed [--write]         process landings from Mergify (dry by default; the tick passes --write)
//   crewmill factory-merge [--write]  merge this repository's approved, green pull requests (merges only with --write and factory-merge.on in the factory home; the tick passes --write)
//   crewmill slots                    show the live shared heavy slots
//   crewmill review-tier replay <first UTC day> <last UTC day> [--write <file>]   the review tiers over merged pull requests, to check the rules (shadow mode)
//   crewmill status                   how things are going, for the owner's desk: claims, pull requests, landings, red items, incidents, capacity, cost (reads local state only, sends nothing)
//   crewmill fleet                 the spot fleet's controller, a minute of passes (FACTORY_FLEET=off|dry|on; fleet/install.sh)
//   crewmill host-offline [--write]   tell CI placement which hosts have no runner online (writes TRAIN_HOSTS_OFFLINE only with --write and host-offline.on in the factory home)
//   crewmill snapshot
//   crewmill sweep                    delete unused folders in the scratch root (sweep.ts; FACTORY_SWEEP)
//   crewmill sweep legacy-list        read-only count, size and groups of the old agent folders in /private/tmp
//   crewmill sweep legacy-pass --delete  the one-time deletion of those folders that pass every guard (the owner's OK, 2026-12-06); runs once
//   crewmill workspace-sweep          archive finished product Paseo workspaces and remove unused product git worktrees (workspace-sweep.ts; FACTORY_WORKSPACE_SWEEP)
//   crewmill backup                   once a day, a dated snapshot of the program folder into the factory home's backup/ (backup.ts; backup.off stops it)
//   crewmill roster [--write]         show the private roster and stop intent; --write refreshes the generated table
//   crewmill config show|apply       read or update project operating settings
//   crewmill seat <action>           maintain private seat assignments, intent and migration
//   crewmill memory-check [dir]       report memory files that break the role-prefix rule (changes nothing)
//   crewmill cost rounds <first> <last>        CHANGES rate, verdicts per pull request and new/repeat/miss findings, beside the days before one-round reviews
//   crewmill cost [tick|week|day <YYYY-MM-DD>]  the daily cost report: snapshot, write yesterday's; or print the last 7 days, or one day (dollars, and tokens by billing class)
//   crewmill seat-hours <from> <to> [--seats a,b]  the builder seats' working, idle and gone hours and the landed pull requests between two times (seat-hours.ts)
//   crewmill staging-reset [--dry]    (the launchd resets job; FACTORY_RESETS=off|dry|on)
//   crewmill queue|requeue <pr> [--reason <text>]  (post a standalone Mergify command)
//   crewmill watch [--all]            (ACTION lines for the Haiku watcher; --all adds the probes and prints OK when clear)
//   crewmill ack hw-battery host:<name> --until <utc> "<note>" | list | clear hw-battery host:<name>  (acknowledge a standing battery fault, with expiry)
//   crewmill nightly                  (the watch job's: dispatch the nightly full run when none has started by 03:05Z; `nightly-dispatch.off` in the factory home stops it)
//   crewmill watch [--push] --only <kind,...|routed> [--notify]   (a job's: those kinds, `routed` = every kind in ROUTES, --push adds the staging and main push-run probes; --notify sends the routed ones to their agent, each kind at most once per its interval)
//   crewmill lock -- <command>        (run a command holding the resets lock: the lead's manual reset)
//   crewmill reset-end <gate>-<recipe> --reason <why>   (the lead only: end an unfinished reset as failed)
//   crewmill send <role> "<message>"  a message to the live session of a role (rm, g5, g6, lead, backend-a ...): refuses an archived or closed one
//   crewmill review <repo>#<pr> --as g5|g6 [--head <sha>] [--proof-plan] [--again <reason>]
//   crewmill verdict <repo>#<pr> --as g5|g6 APPROVE|CHANGES|WITHDRAWN --body-file <file> [--head <sha>]
//   crewmill recycle [--dry]          replace a handed-over standing seat; run the builder slots' tasks (FACTORY_RECYCLE=off|dry|on)
//   crewmill reviews                  the review job's pass: start queued reviews in free slots (recycle/reviews-tick.sh; FACTORY_RECYCLE=on)
//   crewmill capacity                 each provider account's usage limit (limited until when, or free) and the entry each role would start on now (changes nothing)
//   crewmill doctor                   list registered owner passkey fingerprints from origin/main and report unverified owner resolves in events.jsonl
//
// `collect` takes its own single-instance lock: a run that finds another
// running exits at once, so a slow GitHub never stacks runs up.
import {
  MAIN_HEALTH,
  FACTORY_JOB_PREFIX,
  FACTORY_PATHS,
  REVIEW_ROLES,
  OPS_HOOKS,
  PRODUCT,
  PROJECT,
  PRODUCT_CONFIG_COMMIT,
  ownerOf,
  RESET_RECIPES_TEXT,
  RUNNER_CONFIG,
  FACTORY,
  SEATS,
  pairedRole,
} from './project.ts';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { seatHoursReport } from './seat-hours.ts';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { readRoster } from './product.ts';
import { collect, type Collector } from './collect.ts';
import { actions } from './collectors/actions.ts';
import { queueRuns, readQueueRuns } from './queue-runs.ts';
import { backlog } from './collectors/backlog.ts';
import { deskIssues } from './desk-issues.ts';
import { deploys } from './collectors/deploys.ts';
import { github } from './collectors/github.ts';
import { reviewTier } from './collectors/review-tier.ts';
import { paseo, slots } from './collectors/local.ts';
import { history } from './collectors/history.ts';
import { rosterRole } from './collectors/roster.ts';
import { opsHookFailure, runOpsHook } from './ops-hook.ts';
import {
  readReleaseFreezeAlerts,
  releaseFreezeCommand,
} from './release-freeze-hook.ts';
import {
  mergeFreezeSeen,
  readMergeFreeze,
  recordMergeFreeze,
} from './merge-freeze.ts';
import type { ScheduledHook } from './project-types.ts';
import { plan } from './collectors/plan.ts';
import { closeTasks } from './close-tasks.ts';
import { factoryMerge } from './factory-merge.ts';
import { autoQueue } from './auto-queue.ts';
import { prCheckNotices } from './pr-check-notices.ts';
import { refreshWorkflows } from './workflow-refresh.ts';
import { dependencyNotices } from './dependency-notices.ts';
import {
  hardwareCommand,
  hardwareHook,
  hardwareOutput,
  remindedBatteryHosts,
} from './hardware-hook.ts';
import { jobLines } from './watch-jobs.ts';
import {
  FLEET_READINESS_ALERT,
  fleetReadinessLines,
} from './fleet-readiness-watch.ts';
import {
  mergifyLanded,
  landingOwner,
  tellLiveBuilder,
  tellLiveSession,
  TRAIN_LOG_ISSUE,
} from './mergify-landed.ts';
import { mergifyLeft, openPulls } from './mergify-left.ts';
import {
  describeLanding,
  queueDraftAlerts,
  readRedReport,
} from './mergify-hook.ts';
import { queueCommand, watchQueueCommands } from './queue-command.ts';
import { projectQueueGate } from './queue-gate.ts';
import { mainRevert } from './main-revert.ts';
import { mainCIRuns, releaseHold, releaseQueueLines } from './release-ci.ts';
import { nightlyAdmission, nightlyPriorityLines } from './nightly-admission.ts';
import { safetyGitHub } from './main-safety-github.ts';
import { mainSafetyLine, mainSafetyTick } from './main-safety.ts';
import { healthGitHub } from './main-health-github.ts';
import {
  MAIN_RED_LABEL,
  mainHealthAlerts,
  mainHealthDisabled,
  mainHealthLine,
  mainHealthTick,
} from './main-health.ts';
import { LockBusyError, withAsyncLock, withLock } from './lock.ts';
import { limitOf, recordedLimits, resumeLimited } from './limit-resume.ts';
import { capacityLines } from './router.ts';
import {
  factorySessions,
  inactiveCapacityRoles,
  mergeAccounts,
  readAccounts,
} from './capacity.ts';
import { collectUsage, readUsage, readUsageHistory } from './usage.ts';
import {
  ensureRoot,
  factoryHomeDirectories,
  factoryPaths,
  realHomes,
  sameFolder,
  sharedRoot,
} from './log.ts';
import { json, realRunner } from './runner.ts';
import {
  KEY,
  run as roster,
  rosterRefusalLines,
  type PaseoAgent,
} from './roster.ts';
import { configCommand } from './config-command.ts';
import { seatCommand } from './seat-command.ts';
import { rosterLockPath, readStoppedRoles, rosterPath } from './seat-state.ts';
import { defaultMemoryDir, memoryFindings, readMemory } from './memory.ts';
import {
  dayReport,
  isCalendarDay,
  oneDayReport,
  reviewCostReport,
  readSnapshots,
  tick as costTick,
  weekReport,
} from './cost.ts';
import { readFactoryMerge, statusLines } from './status.ts';
import { readTaskCosts, taskOf } from './task-runner.ts';
import { runResetHook } from './reset-command.ts';
import { autocompactRoles, watchLines } from './resets/watch.ts';
import { watchOperations } from './watch-operations.ts';
import { appProductLines, readFactoryReleaseBlock } from './watch-probes.ts';
import {
  isJobFresh,
  notifyRoutes,
  ownerRolesOf,
  onlyKinds,
  readJob,
  withoutRouted,
} from './watch-notify.ts';
import { defaultContextDirs, transcriptContext } from './context.ts';
import { backup, backupCheckoutLines } from './backup.ts';
import { legacyList, legacyPass, sweep, type SweepDeps } from './sweep.ts';
import {
  DEFAULT_PASEO_WORKTREES_REL,
  DEFAULT_PRODUCT_CHECKOUT_REL,
  DEFAULT_REPO_SLUG,
  readWorkspaceSweepWaiting,
  workspaceSweep,
  type WorkspaceSweepDeps,
} from './workspace-sweep.ts';
import {
  defaultScratchRoot,
  scratchRootLines,
  scratchRoots,
} from './scratch.ts';
import { recycle, ROUTES, type Deps as RecycleDeps } from './recycle.ts';
import {
  BUILDER_ROLES,
  ROLE_LABEL,
  commandRole,
  sendBehavior,
  sendToRole,
} from './send.ts';
import {
  queueOverdueReviews,
  readReviews,
  requestReview,
  reviewTarget,
  reviewsEnabled,
  withReviews,
} from './review-request.ts';
import { lostReviewNotice, postVerdict } from './verdict.ts';
import { reviewRounds } from './review-rounds.ts';
import { replayCommand } from './review-tier-replay.ts';
import { readDispatch, reviewQueueLines } from './review-dispatch.ts';
import { dispatchReviews } from './review-runner.ts';
import { runDoctor } from './doctor.ts';
import { escapes } from './collectors/escapes.ts';
import { ESCAPE_FIRST_DAY, escapeReport } from './escapes.ts';
import { current, record, writeSnapshot } from './state.ts';
import type { FactoryState } from './fold.ts';
import { decisionsSinceTurn } from './decision-context.ts';
import { homedir } from 'node:os';
import { programDirectory, PRODUCT_DIR } from './product.ts';
import { stagingBudget } from './project-input.ts';

export const COLLECTORS: Collector[] = [
  github,
  // Shadow review tiers of the pull requests github observed on earlier passes (issue 4879).
  reviewTier,
  actions,
  queueRuns,
  deploys,
  paseo,
  slots,
  plan,
  // After plan: in one pass the plan seeds `next`, then history's `done` lands.
  history,
  backlog,
  deskIssues,
  escapes,
];

function reportStatus(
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
  const reviewSessions = reviews
    ? (['g5', 'g6'] as const)
        .map((reviewer) => {
          const role = reviews.filter((one) => one.reviewer === reviewer);
          const queued = role.filter((one) => one.status === 'queued').length;
          const active = role.filter(
            (one) => one.status === 'starting' || one.status === 'active',
          ).length;
          return `${reviewer.toUpperCase()} ${active} active, ${queued} queued`;
        })
        .join('; ')
    : undefined;
  return statusLines({
    state,
    now,
    watch: stateWatchLines(paths, state, now),
    capacity: capacityLines(
      ROUTES,
      mergeAccounts(
        readAccounts(sharedRoot(paths)),
        recordedLimits(process.env, now),
        now,
      ),
      now,
      readUsage(sharedRoot(paths), now),
      inactiveCapacityRoles(readStoppedRoles(paths.root), reviews !== null),
      readUsageHistory(sharedRoot(paths), now),
      state,
    ),
    cost: taken.length ? dayReport(snapshots, state, today) : null,
    costAt: taken.at(-1)?.ts ?? null,
    taskCosts: Object.values(readTaskCosts(paths.root).finished),
    factoryMerge: readFactoryMerge(paths.root),
    workspaceSweep: readWorkspaceSweepWaiting(paths.root),
    factoryReleaseBlock: readFactoryReleaseBlock(sharedRoot(paths)),
    queueRuns: readQueueRuns(paths.root),
    mainSafety: mainSafetyLine(paths.root),
    mainHealth: MAIN_HEALTH ? mainHealthLine(paths.root, now) : undefined,
    reviewSessions,
    reviewQueue: reviews
      ? reviewQueueLines(reviews, readDispatch(paths), now)
      : undefined,
  });
}

/** The watch's lines the state answers: nothing is read from GitHub or sent. */
function stateWatchLines(
  paths: ReturnType<typeof factoryPaths>,
  state: ReturnType<typeof current>,
  now: Date,
) {
  return [
    ...watchLines(
      state,
      now,
      autocompactRoles(paths.root),
      readStoppedRoles(paths.root),
      reviewsEnabled(paths),
      mergeFreezeSeen(paths.root, now),
    ),
    ...appProductLines(sharedRoot(paths)),
    ...rosterRefusalLines(paths.root, now),
  ];
}

const opsCheckout = {
  product: PRODUCT_DIR,
  productCommit: PRODUCT_CONFIG_COMMIT,
};
const factoryEntrypoint = join(import.meta.dirname, 'factory.ts');

function runFleetHook(
  id: string,
  hook: ScheduledHook | undefined,
  factoryHome: string,
  args: readonly string[],
): number {
  if (!hook) {
    process.stderr.write(
      `${id} product hook is missing from project settings\n`,
    );
    return 1;
  }
  try {
    return runOpsHook(hook, opsCheckout, args, {
      inheritOutput: true,
      factoryHome,
    }).code;
  } catch (error) {
    process.stderr.write(
      `${opsHookFailure(`${id} hook could not start`, error)}\n`,
    );
    return 1;
  }
}

export function main(argv: string[]): number | Promise<number> {
  const [verb, ...rest] = argv;
  const legacyDelete =
    verb === 'sweep' &&
    rest.length === 2 &&
    rest[0] === 'legacy-pass' &&
    rest[1] === '--delete';
  // Before any path is read or made. The pass deletes in the real /private/tmp
  // and has no other target to point at (the incident of 2026-12-06). Two
  // independent refusals: a test never runs it (VITEST), and neither does
  // anything outside an agent session (PASEO_AGENT_ID), which is what a child
  // spawned with a thin environment lacks.
  if (legacyDelete && process.env.VITEST) {
    process.stderr.write(
      'factory: the legacy pass is never run from a test (VITEST is set)\n',
    );
    return 2;
  }
  if (legacyDelete && !process.env.PASEO_AGENT_ID) {
    process.stderr.write(
      'factory: the legacy pass runs only from an agent session (PASEO_AGENT_ID is not set)\n',
    );
    return 2;
  }
  const paths = factoryPaths();
  if (verb === 'slots') {
    if (rest.length) {
      process.stderr.write('usage: crewmill slots\n');
      return 2;
    }
    const { observations } = slots.collect({
      env: process.env,
      run: realRunner,
      paths,
      state: current(paths),
      now: new Date(),
    });
    for (const slot of observations) {
      const pid = slot.fields?.pid;
      process.stdout.write(
        `${slot.subject} ${slot.state}${pid ? ` (pid ${pid})` : ''}\n`,
      );
    }
    return 0;
  }
  if (verb === 'queue' || verb === 'requeue') {
    const out = (line: string) => process.stdout.write(`${line}\n`);
    return queueCommand(verb, rest, {
      paths,
      run: realRunner,
      out,
      err: (line) => process.stderr.write(`${line}\n`),
      gate: projectQueueGate(paths, out),
    });
  }
  if (verb === 'verdict') {
    const deps = {
      run: realRunner,
      roster: readRoster(),
      env: process.env,
      out: (line: string) => process.stdout.write(`${line}\n`),
      err: (line: string) => process.stderr.write(`${line}\n`),
    };
    if (!reviewsEnabled(paths)) return postVerdict(rest, deps);
    try {
      return withReviews(paths, (rows, save) => {
        const request = rows.find(
          (row) => row.agent && row.agent === process.env.PASEO_AGENT_ID,
        );
        return postVerdict(rest, {
          ...deps,
          standingDisabled: true,
          ...(request
            ? { session: { request, rows, save, now: () => new Date() } }
            : {}),
        });
      });
    } catch {
      process.stderr.write(
        'crewmill verdict: could not access review session state\n',
      );
      return 1;
    }
  }
  if (verb === 'review') {
    return requestReview(rest, {
      paths,
      run: realRunner,
      now: () => new Date(),
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
      legacy: (target) =>
        sendToRole(
          {
            run: realRunner,
            roster: readRoster(),
            env: process.env,
            out: (line) => process.stdout.write(`${line}\n`),
          },
          target.reviewer,
          `Please review ${reviewTarget(target)} at ${target.head}${target.proofPlan ? ' (proof plan only)' : ''}.`,
        ).code,
    });
  }
  ensureRoot(paths);
  if (verb === 'staging-reset' || verb === 'reset-end' || verb === 'lock')
    return runResetHook(
      OPS_HOOKS.scheduled.find(({ id }) => id === 'staging-resets'),
      opsCheckout,
      verb,
      rest,
      {
        project: {
          repo: PRODUCT.repo,
          base: PRODUCT.base,
          stagingWorkflow: PRODUCT.workflows.staging,
          stagingDatabase: PRODUCT.databases.staging,
          workerPackage: PRODUCT.workerPackage,
          recipesText: RESET_RECIPES_TEXT,
        },
        store: {
          root: paths.root,
          current: () => current(paths),
          record: (decide, now) => record(paths, decide, { now }),
          withLock,
        },
        run: realRunner,
        budget: stagingBudget,
        now: () => new Date(),
        env: process.env,
        leadSession: () => readRoster()?.lead,
        runCommand: (command, args) =>
          spawnSync(command, args, { stdio: 'inherit' }).status ?? 1,
        out: (line) => process.stdout.write(`${line}\n`),
        err: (line) => process.stderr.write(`${line}\n`),
      },
      { installation: sharedRoot(paths) },
    );
  if (verb === 'release-freeze')
    return releaseFreezeCommand(
      rest,
      OPS_HOOKS.operatorCommands?.release,
      opsCheckout,
      paths.root,
    );
  const ciProject = {
    repo: PRODUCT.repo,
    base: PRODUCT.base,
    workflow: PRODUCT.workflows.ci,
  };
  const nightlyConfigured = OPS_HOOKS.scheduled.some(
    ({ id, trigger }) => id === 'nightly-dispatch' && trigger === 'watch-tick',
  );
  const releasePriority = OPS_HOOKS.watchProbes.some(
    ({ id }) => id === 'merge-freeze',
  );
  const freeze = (now: Date) => readMergeFreeze(paths.root, now);
  if (verb === 'nightly' && !releasePriority) {
    const hook = OPS_HOOKS.scheduled.find(
      (operation) =>
        operation.id === 'nightly-dispatch' &&
        operation.trigger === 'watch-tick',
    );
    if (!hook) {
      process.stderr.write(
        'Nightly dispatch hook is missing from project settings\n',
      );
      return 1;
    }
    let failure = 'Nightly dispatch hook failed';
    try {
      const result = runOpsHook(
        hook,
        opsCheckout,
        [
          resolve(paths.root),
          PRODUCT.repo,
          PRODUCT.base,
          PRODUCT.workflows.ci,
          RUNNER_CONFIG.nightlyPool,
        ],
        { factoryHome: paths.root },
      );
      process.stdout.write(result.stdout);
      if (result.code === 0) return 0;
    } catch (error) {
      failure = opsHookFailure(failure, error);
    }
    process.stderr.write(`${failure}\n`);
    return 1;
  }
  if (verb === 'nightly') {
    if (!nightlyConfigured) {
      process.stderr.write(
        'Nightly dispatch hook is missing from project settings\n',
      );
      return 1;
    }
    const now = new Date();
    withLock(join(paths.root, 'nightly-admission.lock'), () =>
      nightlyAdmission({
        root: paths.root,
        now,
        run: realRunner,
        project: { ...ciProject, pool: RUNNER_CONFIG.nightlyPool },
        freeze: () => freeze(now),
        out: (line) => process.stdout.write(`${now.toISOString()} ${line}\n`),
      }),
    );
    return 0;
  }
  if (verb === 'watch') {
    const all = rest.includes('--all');
    const only = rest[rest.indexOf('--only') + 1];
    const now = new Date();
    const state = current(paths);
    const watchJobOnly = rest.includes('--watch-job');
    const notify = rest.includes('--notify');
    const onlySet =
      rest.includes('--only') && only ? onlyKinds(only) : undefined;
    let mergeWatchFailed = false;
    // Asked before the state lines are built, and only while a train is green.
    if (
      !watchJobOnly &&
      (all || rest.includes('--push')) &&
      (!onlySet || onlySet.has('train-green-unmerged')) &&
      OPS_HOOKS.watchProbes.some(({ id }) => id === 'merge-freeze') &&
      Object.values(state.subjects).some(
        (subject) => subject.kind === 'train' && subject.state === 'green',
      ) &&
      !recordMergeFreeze(paths.root, now)
    ) {
      mergeWatchFailed = true;
      process.stderr.write('Merge freeze watch hook failed\n');
    }
    let lines = watchJobOnly ? [] : stateWatchLines(paths, state, now);
    const factoryReleaseBlock = watchJobOnly
      ? null
      : readFactoryReleaseBlock(sharedRoot(paths));
    if (factoryReleaseBlock) {
      const { installed, target, conclusion } = factoryReleaseBlock;
      lines.push(
        `INCIDENT factory-release-ci factory:${target} ${conclusion}-from-${installed.slice(0, 9)} 0`,
      );
    }
    const nightly = {
      now,
      stateFile: join(paths.root, 'watch-nightly'),
    };
    // The root recycle gives its sessions, named as the recycle verb names it.
    const scratch = () =>
      scratchRootLines(process.env.FACTORY_SCRATCH ?? defaultScratchRoot(), {
        uid: process.getuid!(),
        home: homedir(),
      });
    let productWatchFailed = false;
    const queueAlerts = () => {
      const alerts = queueDraftAlerts(paths.root, now, state);
      if (alerts === null) mergeWatchFailed = true;
      return alerts ?? [];
    };
    let hardwareFailed = false;
    const hardware = (recordReminder: boolean) =>
      hardwareHook &&
      ((externalAnswered: boolean, healthUrls: readonly string[] = []) => {
        const result = hardwareCommand(paths.root, now, [
          'watch',
          String(recordReminder),
          String(externalAnswered),
          ...healthUrls,
        ]);
        const alerts = hardwareOutput(result);
        if (alerts) return alerts;
        hardwareFailed = true;
        process.stderr.write(
          `${opsHookFailure('Hardware watch hook failed', result.refusal)}\n`,
        );
        return [];
      });
    const backupCheckouts = () =>
      backupCheckoutLines(join(paths.root, 'backup'));
    if (
      !watchJobOnly &&
      (all || rest.includes('--push')) &&
      (!onlySet || onlySet.has(FLEET_READINESS_ALERT))
    ) {
      lines.push(
        ...fleetReadinessLines({
          hook: OPS_HOOKS.watchProbes.find(
            (probe) => probe.id === 'fleet-readiness',
          ),
          repo: PRODUCT.repo,
          now,
          run: realRunner,
          invoke: (hook, args) =>
            runOpsHook(hook, opsCheckout, args, {
              env: {},
              timeoutMs: 5_000,
              factoryHome: paths.root,
            }),
          note: (line) => process.stderr.write(`${line}\n`),
        }),
      );
    }
    if (
      !watchJobOnly &&
      (all || rest.includes('--push')) &&
      (!onlySet || onlySet.has('release-freeze-stale')) &&
      OPS_HOOKS.watchProbes.some(({ id }) => id === 'release-freeze')
    ) {
      const alerts = readReleaseFreezeAlerts(paths.root, now);
      if (alerts) lines.push(...alerts);
      else {
        mergeWatchFailed = true;
        process.stderr.write('Release freeze watch hook failed\n');
      }
    }
    const launchJobs = (scope: 'watch' | 'other' | 'all') =>
      jobLines({
        run: realRunner,
        now,
        uid: process.getuid!(),
        agents: join(homedir(), 'Library/LaunchAgents'),
        root: paths.root,
        scope,
      });
    // --all is the manual diagnostic. The collector checks the watch job
    // separately so a dead watch job cannot silence its own alert.
    if (watchJobOnly) {
      lines.push(...launchJobs('watch'));
    } else if (all) {
      const watchJob = readJob(join(paths.root, 'watch-job.json'));
      const hwJobActive =
        !onlySet &&
        isJobFresh(watchJob, now) &&
        !watchJob!.refused.some((key) => key.startsWith('hw-battery-acked '));
      const productWatch = watchOperations(realRunner, nightly, {
        all: true,
        hardware: hardware(
          !notify &&
            !hwJobActive &&
            (!onlySet || onlySet.has('hw-battery-acked')),
        ),
      });
      productWatchFailed = productWatch.failed;
      mergeWatchFailed ||= productWatch.bypassFailed;
      lines.push(
        ...productWatch.lines,
        ...queueAlerts(),
        ...scratch(),
        ...backupCheckouts(),
        ...launchJobs('all'),
      );
    }
    // --push adds only the run probes, hardware probes and the scratch root
    // (a job's, every 2 minutes).
    else if (rest.includes('--push')) {
      const productWatch = watchOperations(
        realRunner,
        { ...nightly, cacheMergeProofs: notify },
        {
          kinds: onlySet,
          hardware: hardware(
            !notify && (!onlySet || onlySet.has('hw-battery-acked')),
          ),
          fallback:
            notify && (!onlySet || onlySet.has('main-revert'))
              ? (failure) => {
                  const roster = readRoster();
                  const behavior = sendBehavior(process.env);
                  return mainRevert({
                    paths,
                    scratch:
                      process.env.FACTORY_SCRATCH ?? defaultScratchRoot(),
                    now,
                    failure,
                    run: realRunner,
                    owner: (number) =>
                      ownerRolesOf(state, `pr:${number}`)[0] ?? null,
                    notify: (role, message, session) =>
                      tellLiveSession(
                        realRunner,
                        roster,
                        role,
                        message,
                        behavior,
                        { session, reloadUnarchived: true },
                      ),
                  });
                }
              : undefined,
        },
      );
      productWatchFailed = productWatch.failed;
      mergeWatchFailed ||= productWatch.bypassFailed;
      lines.push(
        ...productWatch.lines,
        ...(!onlySet || onlySet.has('queue-draft-no-ci') ? queueAlerts() : []),
        ...scratch(),
        ...(!onlySet || onlySet.has('job-failing') ? launchJobs('other') : []),
        ...(!onlySet || onlySet.has('backup-checkout-skipped')
          ? backupCheckouts()
          : []),
      );
    }
    if (releasePriority && !watchJobOnly && (all || rest.includes('--push'))) {
      if (!onlySet || onlySet.has('release-runner-wait'))
        lines.push(
          ...releaseQueueLines(
            realRunner,
            ciProject,
            mainCIRuns(realRunner, ciProject, 'workflow_dispatch'),
            now,
          ),
        );
      if (nightlyConfigured)
        lines = nightlyPriorityLines(paths.root, now, lines);
    }
    if (
      MAIN_HEALTH &&
      !watchJobOnly &&
      (all || rest.includes('--push')) &&
      (!onlySet || onlySet.has('main-green-overdue'))
    )
      lines.push(...mainHealthAlerts(paths.root, now));
    // The lead's diagnostic skips lines the regular watch has already routed.
    if (!watchJobOnly && all && !onlySet)
      lines = withoutRouted(
        lines,
        readJob(join(paths.root, 'watch-job.json')),
        now,
      );
    let queueWatchFailed = false;
    if (
      !watchJobOnly &&
      notify &&
      (only === 'routed' || !onlySet || onlySet.has('queue-command'))
    ) {
      // The regular watch tick owns acknowledgement retries. Manual reads never post.
      let roster: ReturnType<typeof readRoster> | undefined;
      queueWatchFailed = !watchQueueCommands({
        paths,
        run: realRunner,
        now,
        write: true,
        owner: (number) => ownerRolesOf(state, `pr:${number}`)[0] ?? null,
        notify: (role, message) =>
          tellLiveSession(
            realRunner,
            (roster ??= readRoster()),
            role,
            message,
            sendBehavior(process.env),
          ),
        notifyBuilder: (owner, message) =>
          tellLiveBuilder(
            realRunner,
            (roster ??= readRoster()),
            owner,
            message,
            sendBehavior(process.env),
            { reloadUnarchived: true },
          ),
        out: (line) =>
          process.stdout.write(`${new Date().toISOString()} ${line}\n`),
      });
    }
    if (productWatchFailed)
      process.stderr.write('Push and nightly hook failed\n');
    // --only <kind,...> is a job's: just those kinds (--notify sends the routed ones).
    if (onlySet) {
      lines = lines.filter((line) => onlySet.has(line.split(' ')[1] ?? ''));
    }
    if (notify) {
      const state = current(paths);
      if (reviewsEnabled(paths))
        lines = queueOverdueReviews(paths, state, lines, now, (text) =>
          process.stderr.write(text),
        );
      const sent = notifyRoutes(lines, {
        ownerRoles: (subject) => ownerRolesOf(state, subject),
        deskContext: (id) =>
          decisionsSinceTurn(realRunner, id, () => current(paths)),
        run: realRunner,
        now: new Date(),
        stateFile: join(
          paths.root,
          watchJobOnly ? 'watch-self-notified.json' : 'watch-notified.json',
        ),
        jobFile: join(
          paths.root,
          watchJobOnly ? 'watch-self-job.json' : 'watch-job.json',
        ),
        roster: readRoster(),
        stopped: readStoppedRoles(paths.root),
        out: (line) =>
          process.stdout.write(`${new Date().toISOString()} ${line}\n`),
      });
      const remindedHosts = remindedBatteryHosts(sent);
      if (remindedHosts.length) {
        const result = hardwareCommand(paths.root, now, [
          'remind',
          ...remindedHosts,
        ]);
        if (result.code !== 0) {
          hardwareFailed = true;
          process.stderr.write(
            `${opsHookFailure('Hardware reminder hook failed', result.refusal)}\n`,
          );
        }
      }
      if (!watchJobOnly)
        resumeLimited({
          run: realRunner,
          now: new Date(),
          root: paths.root,
          env: process.env,
          out: (line) =>
            process.stdout.write(`${new Date().toISOString()} ${line}\n`),
        });
      if (!watchJobOnly && rest.includes('--push') && only === 'routed') {
        const roster = readRoster();
        const behavior = sendBehavior(process.env);
        try {
          mainSafetyTick({
            paths,
            now: new Date(),
            github: safetyGitHub(realRunner, PRODUCT_DIR),
            releaseHold: () => {
              if (!releasePriority) return null;
              const frozen = freeze(new Date());
              return releaseHold(
                frozen === true
                  ? null
                  : mainCIRuns(realRunner, ciProject, 'workflow_dispatch'),
                frozen,
              );
            },
            owner: (number) => ownerRolesOf(state, `pr:${number}`)[0] ?? null,
            notify: (role, message, session) =>
              tellLiveSession(realRunner, roster, role, message, behavior, {
                session,
                reloadUnarchived: true,
              }),
            out: (line) =>
              process.stdout.write(`${new Date().toISOString()} ${line}\n`),
          });
        } catch (error) {
          process.stderr.write(
            `Main CI safety-net tick failed: ${String(error).split('\n')[0]}\n`,
          );
        }
        if (MAIN_HEALTH) {
          try {
            mainHealthTick({
              paths,
              now: new Date(),
              github: healthGitHub(
                realRunner,
                {
                  ...ciProject,
                  checkout: PRODUCT_DIR,
                  flakyLabels: [PRODUCT.labels.flaky],
                  bugLabel: PRODUCT.labels.bug,
                  mainRedLabel: MAIN_RED_LABEL,
                  standingLabels: MAIN_HEALTH.standingLabels ?? [],
                },
                MAIN_HEALTH,
                new Date(),
              ),
              labels: {
                mainRed: MAIN_RED_LABEL,
                trainPriority: PRODUCT.labels.trainPriority,
              },
              out: (line) =>
                process.stdout.write(`${new Date().toISOString()} ${line}\n`),
            });
          } catch (error) {
            process.stderr.write(
              `Main health tick failed: ${String(error).split('\n')[0]}\n`,
            );
          }
        } else {
          try {
            mainHealthDisabled(paths, new Date());
          } catch (error) {
            process.stderr.write(
              `Main health resume failed: ${String(error).split('\n')[0]}\n`,
            );
          }
        }
      }
    } else {
      // A NOTE says why a line is absent: it must not wake the schedule.
      if (all) lines = lines.filter((line) => !line.startsWith('NOTE '));
      if (
        all &&
        !lines.length &&
        !hardwareFailed &&
        !productWatchFailed &&
        !mergeWatchFailed &&
        !queueWatchFailed
      )
        lines.push('OK');
      for (const line of lines) process.stdout.write(`${line}\n`);
    }
    return hardwareFailed ||
      productWatchFailed ||
      mergeWatchFailed ||
      queueWatchFailed
      ? 1
      : 0;
  }
  if (verb === 'ack') {
    const result = hardwareCommand(paths.root, new Date(), ['ack', ...rest]);
    if (result.code === 0) process.stdout.write(result.stdout);
    else
      process.stderr.write(
        result.stdout ||
          `${opsHookFailure('Hardware acknowledgement hook failed', result.refusal)}\n`,
      );
    return result.code;
  }
  if (verb === 'snapshot') {
    const state = writeSnapshot(paths);
    process.stdout.write(
      `state.json: ${Object.keys(state.subjects).length} subjects to byte ${state.log_offset}\n`,
    );
    return 0;
  }
  if (verb === 'config') {
    return configCommand(paths, rest, process.env, (line) =>
      process.stdout.write(line + '\n'),
    );
  }
  if (verb === 'seat') {
    return seatCommand(
      paths,
      rest,
      process.env,
      realRunner,
      new Date(),
      (line) => process.stdout.write(`${line}\n`),
    );
  }
  if (verb === 'roster') {
    if (rest.length > 1 || (rest[0] && rest[0] !== '--write')) {
      process.stderr.write('usage: crewmill roster [--write]\n');
      return 2;
    }
    return withLock(rosterLockPath(paths.root), () => {
      const agents = json<PaseoAgent[]>(realRunner, 'paseo', [
        'ls',
        '--json',
        '--background',
      ]);
      const folded = current(paths);
      const observed = Object.fromEntries(
        Object.values(KEY).flatMap((role) => {
          const name = rosterRole(role);
          const id = name && folded.subjects[`agent:${name}`]?.fields.agent;
          return typeof id === 'string' ? [[role, id]] : [];
        }),
      );
      return roster(
        agents,
        {
          write: rest[0] === '--write',
          path: rosterPath(paths.root),
          observed,
        },
        (line) => process.stdout.write(`${line}\n`),
      );
    });
  }
  if (verb === 'memory-check') {
    const findings = memoryFindings(readMemory(rest[0] ?? defaultMemoryDir()));
    for (const finding of findings) process.stdout.write(`${finding}\n`);
    process.stdout.write(
      `memory-check: ${findings.length} finding${findings.length === 1 ? '' : 's'} (report only)\n`,
    );
    return 0;
  }
  if (verb === 'seat-hours') {
    const [first, last, flag, list] = rest;
    const from = Date.parse(first ?? '');
    const to = Date.parse(last ?? '');
    const named = flag === '--seats' ? list?.split(',') : undefined;
    const seats = SEATS.map(({ role }) => role);
    if (
      !(from < to) ||
      rest.length !== (named ? 4 : 2) ||
      named?.some((seat) => !seats.includes(seat))
    ) {
      process.stderr.write(
        'usage: crewmill seat-hours <from ISO time> <to ISO time> [--seats <seat,seat>]\n',
      );
      return 2;
    }
    const merged = realRunner('gh', [
      'api',
      `search/issues?q=repo:${FACTORY.repo}+is:pr+is:merged+merged:${new Date(from).toISOString()}..${new Date(to).toISOString()}&per_page=1`,
      '--jq',
      '.total_count',
    ]);
    process.stdout.write(
      seatHoursReport({
        lines: readFileSync(paths.log, 'utf8').split('\n'),
        state: current(paths),
        seats: (named ?? seats).map((seat) => ({
          seat,
          second: pairedRole(seat) ?? null,
        })),
        from,
        to,
        factoryMerged:
          merged.code === 0 && /^\d+$/.test(merged.stdout.trim())
            ? Number(merged.stdout)
            : null,
      }),
    );
    return 0;
  }
  if (verb === 'review-tier' && rest[0] === 'replay') {
    try {
      return replayCommand(realRunner, PRODUCT_DIR, rest.slice(1), (text) =>
        process.stdout.write(text),
      );
    } catch (error) {
      process.stderr.write(
        `crewmill review-tier replay: ${(error as Error).message}\n`,
      );
      return 1;
    }
  }
  if (verb === 'cost' && rest[0] === 'rounds') {
    try {
      if (rest.length !== 3) throw new Error('name two days');
      process.stdout.write(reviewRounds(realRunner, rest[1]!, rest[2]!));
      return 0;
    } catch (error) {
      process.stderr.write(
        `crewmill cost rounds: ${(error as Error).message}; usage: crewmill cost rounds <first UTC day> <last UTC day> (up to 14 days)\n`,
      );
      return 2;
    }
  }
  if (verb === 'cost') {
    const state = current(paths);
    const dirs = defaultContextDirs();
    if (rest[0] === 'reviews') {
      try {
        if (rest.length !== 3) throw new Error();
        process.stdout.write(
          reviewCostReport(paths, state, rest[1]!, rest[2]!, dirs),
        );
        return 0;
      } catch {
        process.stderr.write(
          'Usage: crewmill cost reviews <first UTC day> <last UTC day> (up to seven days after 2026-12-11)\n',
        );
        return 2;
      }
    }
    if (rest[0] === 'escapes') {
      const today = new Date().toISOString().slice(0, 10);
      const [first = ESCAPE_FIRST_DAY, last = today] = rest.slice(1);
      if (
        rest.length > 3 ||
        !isCalendarDay(first) ||
        !isCalendarDay(last) ||
        first > last
      ) {
        process.stderr.write(
          `Usage: crewmill cost escapes [<first UTC day> [<last UTC day>]] (default ${ESCAPE_FIRST_DAY} to today)\n`,
        );
        return 2;
      }
      process.stdout.write(escapeReport(state, first, last));
      return 0;
    }
    if (rest[0] === 'week') {
      process.stdout.write(
        weekReport(paths, state, new Date().toISOString().slice(0, 10), dirs),
      );
      return 0;
    }
    if (rest[0] === 'day') {
      const day = rest[1] ?? '';
      if (!isCalendarDay(day)) {
        process.stderr.write(
          day
            ? `crewmill cost day: invalid date ${JSON.stringify(day)} (expected YYYY-MM-DD)\n`
            : 'usage: crewmill cost day <YYYY-MM-DD>\n',
        );
        return 2;
      }
      process.stdout.write(oneDayReport(paths, state, day, dirs));
      return 0;
    }
    costTick(
      { paths, run: realRunner, now: () => new Date(), dirs },
      state,
      (line) => process.stdout.write(`${new Date().toISOString()} ${line}\n`),
    );
    return 0;
  }
  if (verb === 'ops-notify') {
    const [role, message] = rest;
    if (
      (role !== 'lead' && role !== 'platform') ||
      !message ||
      rest.length !== 2
    )
      return 2;
    return sendToRole(
      {
        run: realRunner,
        roster: readRoster(),
        env: process.env,
        out: () => undefined,
      },
      role,
      message,
    ).code;
  }
  if (verb === 'send') {
    // `--interrupt` (before the role or right after it) replaces the session's
    // running turn: for a stop order, which would else wait for the turn's end.
    // One flag only: a second is a usage error, not a silent repeat.
    const flags = rest.slice(0, 2).filter((word) => word === '--interrupt');
    const interrupt = flags.length === 1;
    const [role, ...words] = interrupt
      ? [
          ...rest.slice(0, 2).filter((word) => word !== '--interrupt'),
          ...rest.slice(2),
        ]
      : rest;
    if (flags.length > 1 || !role || words.length === 0) {
      process.stderr.write(
        'usage: crewmill send [--interrupt] <role> "<message>"\n',
      );
      return 2;
    }
    if (
      reviewsEnabled(paths) &&
      Object.values(REVIEW_ROLES).some(
        (entry) => entry.role === commandRole(role),
      )
    ) {
      process.stderr.write(
        'Review requests use crewmill review <owner/repo>#<pr> --as g5|g6; add --proof-plan for the pre-code G5 review.\n',
      );
      return 2;
    }
    const sent = sendToRole(
      {
        run: realRunner,
        roster: readRoster(),
        env: process.env,
        out: (line) => process.stdout.write(`${line}\n`),
        deskContext: (id) =>
          decisionsSinceTurn(realRunner, id, () => current(paths)),
        interrupt,
      },
      role,
      words.join(' '),
    );
    return sent.code;
  }
  if (verb === 'sweep') {
    if (
      rest.length &&
      !legacyDelete &&
      !(rest.length === 1 && rest[0] === 'legacy-list')
    ) {
      process.stderr.write(
        'usage: crewmill sweep [legacy-list | legacy-pass --delete]\n(legacy-pass deletes the old agent folders in /private/tmp once; it needs --delete)\n',
      );
      return 2;
    }
    // A test never acts in the real scratch root either (G6 N2, #2190).
    const scratch = process.env.FACTORY_SCRATCH ?? defaultScratchRoot();
    if (
      process.env.VITEST &&
      realHomes()
        .flatMap(scratchRoots)
        .some((root) => sameFolder(scratch, root))
    ) {
      process.stderr.write(
        `factory: refusing the real scratch root (${scratch}) because VITEST is set\n`,
      );
      return 2;
    }
    const program = programDirectory();
    const mode = process.env.FACTORY_SWEEP ?? 'off';
    if (!program || !['off', 'dry', 'on'].includes(mode)) {
      process.stderr.write(
        'factory: FACTORY_SWEEP is off, dry or on, and the product program directory must be found\n',
      );
      return 2;
    }
    const deps: SweepDeps = {
      paths,
      run: realRunner,
      now: () => new Date(),
      mode: mode as SweepDeps['mode'],
      root: scratch,
      home: homedir(),
      repo: PRODUCT_DIR,
      program: program,
      roster: () => readRoster(),
      agentsDir: defaultContextDirs().agentsDir,
      cwd: realpathSync(process.cwd()),
      uid: process.getuid!(),
      lstat: (path) => lstatSync(path),
      out: (line) =>
        process.stdout.write(`${new Date().toISOString()} ${line}\n`),
    };
    // Read-only: the old agent folders in /private/tmp, for a person to decide on.
    if (rest[0] === 'legacy-list')
      return legacyList(deps, '/private/tmp') === 'refused' ? 1 : 0;
    // The owner's one-time OK (2026-12-06), only with the explicit flag.
    if (legacyDelete)
      return legacyPass(deps, '/private/tmp') === 'refused' ? 1 : 0;
    const result = sweep(deps);
    return result === 'refused' ? 1 : 0;
  }
  if (verb === 'workspace-sweep') {
    if (rest.length) {
      process.stderr.write('usage: crewmill workspace-sweep\n');
      return 2;
    }
    const home = homedir();
    const scratch = process.env.FACTORY_SCRATCH ?? defaultScratchRoot();
    const paseoWorktrees =
      process.env.FACTORY_PASEO_WORKTREES ??
      join(home, DEFAULT_PASEO_WORKTREES_REL);
    const productCheckout =
      process.env.FACTORY_PRODUCT_CHECKOUT ??
      join(home, DEFAULT_PRODUCT_CHECKOUT_REL);
    const repo = process.env.FACTORY_WORKSPACE_SWEEP_REPO ?? PRODUCT_DIR;
    if (process.env.VITEST) {
      for (const realHome of realHomes()) {
        if (scratchRoots(realHome).some((root) => sameFolder(scratch, root))) {
          process.stderr.write(
            `factory: refusing the real scratch root (${scratch}) because VITEST is set\n`,
          );
          return 2;
        }
        if (
          sameFolder(
            paseoWorktrees,
            join(realHome, DEFAULT_PASEO_WORKTREES_REL),
          )
        ) {
          process.stderr.write(
            `factory: refusing the real Paseo worktrees root (${paseoWorktrees}) because VITEST is set\n`,
          );
          return 2;
        }
        if (
          sameFolder(
            productCheckout,
            join(realHome, DEFAULT_PRODUCT_CHECKOUT_REL),
          )
        ) {
          process.stderr.write(
            `factory: refusing the real product checkout (${productCheckout}) because VITEST is set\n`,
          );
          return 2;
        }
        if (
          sameFolder(repo, join(realHome, DEFAULT_PRODUCT_CHECKOUT_REL)) ||
          factoryHomeDirectories(realHome).some((root) =>
            sameFolder(repo, join(root, 'product')),
          )
        ) {
          process.stderr.write(
            `factory: refusing the real product repository (${repo}) because VITEST is set\n`,
          );
          return 2;
        }
      }
    }
    const program = programDirectory();
    const mode = process.env.FACTORY_WORKSPACE_SWEEP ?? 'off';
    if (!program || !['off', 'dry', 'on'].includes(mode)) {
      process.stderr.write(
        'factory: FACTORY_WORKSPACE_SWEEP is off, dry or on, and the product program directory must be found\n',
      );
      return 2;
    }
    const deps: WorkspaceSweepDeps = {
      paths,
      run: realRunner,
      now: () => new Date(),
      mode: mode as WorkspaceSweepDeps['mode'],
      scratchRoot: scratch,
      paseoWorktrees,
      productCheckout,
      home,
      repo,
      repoSlug: process.env.FACTORY_REPO_SLUG ?? DEFAULT_REPO_SLUG,
      roster: () => readRoster(),
      cwd: realpathSync(process.cwd()),
      uid: process.getuid!(),
      lstat: (path) => lstatSync(path),
      out: (line) =>
        process.stdout.write(`${new Date().toISOString()} ${line}\n`),
      tell: (message) =>
        sendToRole(
          {
            run: realRunner,
            roster: readRoster(),
            env: process.env,
            out: () => undefined,
          },
          'lead',
          message,
        ).code === 0,
    };
    // One pass at a time: a manual run and the hourly tick never overlap.
    ensureRoot(paths);
    try {
      const result = withLock(
        join(paths.root, 'workspace-sweep.lock'),
        () => workspaceSweep(deps),
        { timeoutMs: 1_000 },
      );
      return result === 'refused' ? 1 : 0;
    } catch (error) {
      if (!(error instanceof LockBusyError)) throw error;
      deps.out('busy: another workspace sweep pass is running; skipped');
      return 0;
    }
  }
  if (verb === 'backup') {
    if (rest.length) {
      process.stderr.write('usage: crewmill backup\n');
      return 2;
    }
    const program = programDirectory();
    if (!program) {
      process.stderr.write(
        'factory: the product program directory must be found\n',
      );
      return 2;
    }
    ensureRoot(paths);
    if (existsSync(join(paths.root, 'backup.off'))) {
      process.stdout.write(
        `${new Date().toISOString()} backup: off: backup.off is there\n`,
      );
      return 0;
    }
    const result = backup({
      source: program,
      backupDir: join(paths.root, 'backup'),
      factoryHome: paths.root,
      day: new Date().toISOString().slice(0, 10),
      out: (line) =>
        process.stdout.write(`${new Date().toISOString()} ${line}\n`),
    });
    return result.kind === 'refused' ? 1 : 0;
  }
  if (verb === 'reviews') {
    const env = process.env.FACTORY_RECYCLE ?? 'off';
    if (rest.length > 0 || env !== 'on') {
      process.stderr.write(
        'factory: reviews takes no argument and runs only with FACTORY_RECYCLE=on\n',
      );
      return 2;
    }
    dispatchReviews({
      paths,
      run: realRunner,
      now: () => new Date(),
      scratch: process.env.FACTORY_SCRATCH ?? defaultScratchRoot(),
      routes: ROUTES,
      seenLimits: () => recordedLimits(process.env, new Date()),
      out: (line) =>
        process.stdout.write(`${new Date().toISOString()} ${line}\n`),
      lost: (review) =>
        lostReviewNotice(
          {
            run: realRunner,
            roster: readRoster(),
            env: process.env,
            out: (line) =>
              process.stdout.write(`${new Date().toISOString()} ${line}\n`),
          },
          review,
        ),
    });
    return 0;
  }
  if (verb === 'recycle') {
    const program = programDirectory();
    const env = process.env.FACTORY_RECYCLE ?? 'off';
    if (!program || !['off', 'dry', 'on'].includes(env)) {
      process.stderr.write(
        'factory: FACTORY_RECYCLE is off, dry or on, and the product program directory must be found\n',
      );
      return 2;
    }
    const mode = (
      rest.includes('--dry') && env === 'on' ? 'dry' : env
    ) as RecycleDeps['mode'];
    const checkout = join(program, PRODUCT.checkoutFromProgram);
    const result = recycle(
      {
        paths,
        run: realRunner,
        now: () => new Date(),
        mode,
        program,
        context: (id) => transcriptContext(id),
        deskStatus: (state, now) => reportStatus(paths, state, now).join('\n'),
        roster: {
          command: process.execPath,
          args: [
            '--disable-warning=ExperimentalWarning',
            '--experimental-strip-types',
            fileURLToPath(new URL('./factory.ts', import.meta.url)),
            'roster',
            '--write',
          ],
        },
        tokenNotice: process.env.FACTORY_RECYCLE_TOKENS
          ? Number(process.env.FACTORY_RECYCLE_TOKENS)
          : undefined,
        roots: [join(homedir(), PRODUCT.paseoWorktreeRoot), checkout],
        checkout,
        scratch: process.env.FACTORY_SCRATCH ?? defaultScratchRoot(),
        limit: (id) => limitOf(id, process.env),
        seenLimits: () => recordedLimits(process.env, new Date()),
        out: (line) =>
          process.stdout.write(`${new Date().toISOString()} ${line}\n`),
      },
      current(paths),
    );
    return result === 'failed' ? 1 : 0;
  }
  if (verb === 'status') {
    if (rest.length > 0) {
      process.stderr.write('usage: crewmill status\n');
      return 2;
    }
    // Local state only: nothing is read from GitHub, and nothing is sent.
    const now = new Date();
    const state = current(paths);
    for (const line of reportStatus(paths, state, now))
      process.stdout.write(`${line}\n`);
    return 0;
  }
  if (verb === 'capacity') {
    if (rest.length === 1 && rest[0] === '--collect') {
      ensureRoot(paths);
      ensureRoot({ ...paths, root: sharedRoot(paths) });
      const out = (line: string) => process.stdout.write(`${line}\n`);
      collectUsage(
        sharedRoot(paths),
        realRunner,
        () => new Date(),
        (line) =>
          sendToRole(
            {
              run: realRunner,
              roster: readRoster(rosterPath(paths.root)),
              env: process.env,
              out,
            },
            'lead',
            line,
          ).code === 0,
        out,
        () => {
          // Inside the usage lock: as short a wait as the usage poll's.
          const listed = realRunner('paseo', ['ls', '--json', '--background'], {
            timeoutMs: 15_000,
          });
          return listed.code === 0
            ? factorySessions(JSON.parse(listed.stdout))
            : null;
        },
      );
      return 0;
    }
    if (rest.length > 0) return 2;
    // Read-only view of the quota snapshot and Paseo's reported limit errors.
    const now = new Date();
    const accounts = mergeAccounts(
      readAccounts(sharedRoot(paths)),
      recordedLimits(process.env, now),
      now,
    );
    for (const line of capacityLines(
      ROUTES,
      accounts,
      now,
      readUsage(sharedRoot(paths), now),
      inactiveCapacityRoles(
        readStoppedRoles(paths.root),
        reviewsEnabled(paths),
      ),
      readUsageHistory(sharedRoot(paths), now),
      current(paths),
    ))
      process.stdout.write(`${line}\n`);
    return 0;
  }
  if (verb === 'host-offline') {
    if (rest.length > 1 || (rest[0] !== undefined && rest[0] !== '--write')) {
      process.stderr.write(`usage: crewmill ${verb} [--write]\n`);
      return 2;
    }
    const hook = OPS_HOOKS.scheduled.find(
      (operation) =>
        operation.id === verb && operation.trigger === 'collect-tick',
    );
    ensureRoot(paths);
    return runFleetHook(verb, hook, paths.root, [resolve(paths.root), ...rest]);
  }
  if (verb === 'fleet' || verb === 'fleet-tick' || verb === 'fleet-install') {
    const id = 'runner-fleet';
    const hook = OPS_HOOKS.scheduled.find(
      (operation) => operation.id === id && operation.trigger === 'interval',
    );
    if (verb === 'fleet-install') {
      return runFleetHook(id, hook, paths.root, [
        'install',
        resolve(paths.root),
        FACTORY_JOB_PREFIX,
        String(hook?.trigger === 'interval' ? hook.intervalSeconds : ''),
        ...rest,
      ]);
    }
    const mode = process.env.FACTORY_FLEET ?? 'off';
    if (rest.length || !['off', 'dry', 'on'].includes(mode)) {
      process.stderr.write('usage: FACTORY_FLEET=off|dry|on crewmill fleet\n');
      return 2;
    }
    if (mode !== 'off') ensureRoot(paths);
    const config =
      process.env.FACTORY_FLEET_CONFIG ??
      join(process.env.HOME ?? '', FACTORY_PATHS.configDir);
    return runFleetHook(id, hook, paths.root, [
      verb === 'fleet-tick' ? 'tick' : 'run',
      resolve(paths.root),
      config ? resolve(config) : config,
      factoryEntrypoint,
    ]);
  }
  if (verb === 'landed') {
    if (rest.length > 1 || (rest[0] && rest[0] !== '--write')) {
      process.stderr.write('usage: crewmill landed [--write]\n');
      return 2;
    }
    ensureRoot(paths);
    const program = programDirectory();
    const write = rest[0] === '--write';
    const rawTrainLog = process.env.TRAIN_LOG_ISSUE;
    const trainLogIssue =
      rawTrainLog === undefined
        ? TRAIN_LOG_ISSUE
        : /^[1-9]\d*$/.test(rawTrainLog)
          ? Number(rawTrainLog)
          : null;
    return withAsyncLock(join(paths.root, 'mergify-landed.lock'), async () => {
      const state = current(paths);
      const roster = readRoster();
      const notify = (role: string, message: string) =>
        tellLiveSession(
          realRunner,
          roster,
          role,
          message,
          sendBehavior(process.env),
        );
      const landed = mergifyLanded({
        paths,
        run: realRunner,
        now: new Date(),
        write,
        releaseLog:
          process.env.FACTORY_RELEASE_LOG ??
          (program ? join(program, PRODUCT.releaseLog) : null),
        trainLogIssue,
        // Only the owning builder's live session; never the lead (product #3501).
        notify: (role, message) =>
          tellLiveSession(
            realRunner,
            roster,
            role,
            message,
            sendBehavior(process.env),
          ),
        recordedOwner: (number) =>
          ownerRolesOf(state, `pr:${number}`)[0] ?? null,
        describe: (input) => describeLanding(paths.root, input),
      });
      const red = await readRedReport(paths, new Date(), write, state, notify);
      // After the red report, so a drop it told of this pass is seen as told.
      const left = mergifyLeft({
        paths,
        run: realRunner,
        now: new Date(),
        write,
        pulls: openPulls(state, (subject) => ownerRolesOf(state, subject)),
        notify,
      });
      for (const line of [...landed.lines, ...red.lines, ...left.lines])
        process.stdout.write(`${new Date().toISOString()} ${line}\n`);
      return landed.failed || red.failed || left.failed ? 1 : 0;
    });
  }
  if (verb === 'dependency-notices') {
    if (rest.length > 0) return 2;
    return dependencyNotices({
      paths,
      run: realRunner,
      roster: readRoster,
      env: process.env,
      out: (line) => process.stdout.write(`${line}\n`),
    })
      ? 0
      : 1;
  }
  if (verb === 'refresh-workflows') {
    if (rest.length !== 1 || rest[0] !== '--write') {
      process.stderr.write('usage: crewmill refresh-workflows --write\n');
      return 2;
    }
    ensureRoot(paths);
    const ok = withLock(join(paths.root, 'workflow-refresh.lock'), () => {
      const roster = readRoster();
      return refreshWorkflows({
        root: paths.root,
        checkout: PRODUCT_DIR,
        base: PRODUCT_CONFIG_COMMIT,
        run: realRunner,
        now: () => new Date(),
        notify: (pull, message) => {
          const role = landingOwner(pull);
          return role
            ? tellLiveSession(
                realRunner,
                roster,
                role,
                message,
                sendBehavior(process.env),
                {
                  session: ownerOf(pull.body) ?? undefined,
                },
              )
            : 'absent';
        },
        out: (line) => process.stdout.write(`${line}\n`),
      });
    });
    return ok ? 0 : 1;
  }
  if (verb === 'pr-check-notices') {
    if (rest.length > 0) return 2;
    ensureRoot(paths);
    const ok = withLock(join(paths.root, 'pr-check-notices.lock'), () => {
      const roster = readRoster();
      const stopped = readStoppedRoles(paths.root);
      const owners = new Set(
        [...BUILDER_ROLES].flatMap((role) => {
          const id = roster?.[role];
          const label = ROLE_LABEL[role];
          return id && label && !stopped.has(label) ? [id] : [];
        }),
      );
      const sleepers = new Map<string, { role: string; issue: string }>();
      const wakeIssue = (
        state: FactoryState,
        role: string,
        agent: Pick<PaseoAgent, 'id' | 'labels'>,
        now: Date,
      ) => {
        const { issue, claimed } = taskOf(state, role, agent, now);
        const linked = state.subjects[`issue:${issue}`];
        return claimed &&
          linked?.state === 'open' &&
          !linked.fields.desk_handoff
          ? issue
          : null;
      };
      try {
        const agents = json<PaseoAgent[]>(realRunner, 'paseo', [
          'ls',
          '--json',
          '--background',
        ]);
        let state: FactoryState | undefined;
        const now = new Date();
        for (const agent of agents) {
          if (agent.status !== 'closed' || !owners.has(agent.id)) continue;
          const key = [...BUILDER_ROLES].find(
            (role) => roster?.[role] === agent.id,
          );
          const role = key && ROLE_LABEL[key];
          if (
            !role ||
            agent.labels?.role !== role ||
            agent.labels.team !== PROJECT.team
          )
            continue;
          state ??= current(paths);
          const issue = wakeIssue(state, role, agent, now);
          if (issue) sleepers.set(agent.id, { role, issue });
        }
      } catch {
        sleepers.clear();
        // Keep the existing live-owner check notices when sleep state is unreadable.
      }
      return prCheckNotices({
        run: realRunner,
        stateFile: join(paths.root, 'pr-check-notices.json'),
        owners,
        sleepers,
        reviews: () => readReviews(paths),
        notify: (owner, message, reload) => {
          const freshRoster = readRoster();
          const role = [...BUILDER_ROLES].find(
            (key) => freshRoster?.[key] === owner,
          );
          const label = role && ROLE_LABEL[role];
          if (!label || readStoppedRoles(paths.root).has(label))
            return 'absent';
          const sleeper = sleepers.get(owner);
          const canReload =
            reload &&
            sleeper?.role === label &&
            wakeIssue(current(paths), label, { id: owner }, new Date()) ===
              sleeper.issue;
          return tellLiveBuilder(
            realRunner,
            freshRoster,
            owner,
            message,
            sendBehavior(process.env),
            { reloadUnarchived: canReload },
          );
        },
        out: (line) => process.stdout.write(`${line}\n`),
      });
    });
    return ok ? 0 : 1;
  }
  if (verb === 'auto-queue') {
    if (rest.length > 1 || (rest[0] && rest[0] !== '--write')) {
      process.stderr.write('usage: crewmill auto-queue [--write]\n');
      return 2;
    }
    ensureRoot(paths);
    const out = (line: string) =>
      process.stdout.write(`${new Date().toISOString()} ${line}\n`);
    const ok = withLock(join(paths.root, 'auto-queue.lock'), () =>
      autoQueue({
        paths,
        run: realRunner,
        write: rest[0] === '--write',
        out,
        gate: projectQueueGate(paths, out),
        // The owning session, or the lead when it is gone.
        notify: (owner, message) => {
          const told = owner
            ? tellLiveBuilder(
                realRunner,
                readRoster(),
                owner,
                message,
                sendBehavior(process.env),
              )
            : 'absent';
          return told === 'absent'
            ? sendToRole(
                {
                  run: realRunner,
                  roster: readRoster(),
                  env: process.env,
                  out: () => undefined,
                },
                'lead',
                message,
              ).code === 0
            : told;
        },
      }),
    );
    return ok ? 0 : 1;
  }
  if (verb === 'factory-merge') {
    if (rest.length > 1 || (rest[0] && rest[0] !== '--write')) {
      process.stderr.write('usage: crewmill factory-merge [--write]\n');
      return 2;
    }
    ensureRoot(paths);
    const result = withLock(join(paths.root, 'factory-merge.lock'), () =>
      factoryMerge({
        paths,
        run: realRunner,
        now: new Date(),
        write: rest[0] === '--write',
        notify: (owner, message) =>
          tellLiveBuilder(
            realRunner,
            readRoster(),
            owner,
            message,
            sendBehavior(process.env),
          ),
        notifyDesk: (message) =>
          sendToRole(
            {
              run: realRunner,
              roster: readRoster(),
              env: process.env,
              out: () => undefined,
            },
            'lead',
            message,
          ).code === 0,
      }),
    );
    for (const line of result.lines)
      process.stdout.write(`${new Date().toISOString()} ${line}\n`);
    return result.failed ? 1 : 0;
  }
  if (verb === 'doctor') {
    if (rest.length > 0) {
      process.stderr.write('usage: crewmill doctor\n');
      return 2;
    }
    const report = runDoctor({ paths });
    for (const line of report.lines) process.stdout.write(`${line}\n`);
    return report.ok ? 0 : 1;
  }
  if (verb === 'close-tasks') {
    if (rest.length > 1 || (rest[0] && rest[0] !== '--write')) {
      process.stderr.write('usage: crewmill close-tasks [--write]\n');
      return 2;
    }
    ensureRoot(paths);
    const result = withLock(join(paths.root, 'close-tasks.lock'), () =>
      closeTasks({
        paths,
        run: realRunner,
        now: new Date(),
        write: rest[0] === '--write',
      }),
    );
    for (const line of result.lines)
      process.stdout.write(`${new Date().toISOString()} ${line}\n`);
    return result.failed ? 1 : 0;
  }
  if (verb !== 'collect') {
    process.stderr.write(
      'usage: crewmill init <owner/repo> | collect [--only a,b] | close-tasks [--write] | landed [--write] | factory-merge [--write] | auto-queue [--write] | refresh-workflows --write | release-freeze off | queue <pr> | requeue <pr> | status | host-offline [--write] | fleet | snapshot | doctor | roster [--write] | seat <action> | config show|apply | memory-check [dir] | cost [tick|week|day <YYYY-MM-DD>] | staging-reset [--dry] | watch [--all] | ack [list|clear|hw-battery] | lock -- <command> | reset-end <id> --reason <why> | send <role> <message> | verdict --help | recycle [--dry] | reviews | capacity | sweep [legacy-list | legacy-pass --delete] | workspace-sweep | backup\n',
    );
    return 2;
  }
  let chosen = COLLECTORS;
  if (rest[0] === '--only' && rest[1]) {
    const names = new Set(rest[1].split(','));
    chosen = COLLECTORS.filter((collector) => names.has(collector.name));
    if (chosen.length !== names.size) {
      process.stderr.write(
        `factory: collectors are ${COLLECTORS.map((c) => c.name).join(', ')}\n`,
      );
      return 2;
    }
  }
  try {
    withLock(
      join(paths.root, 'collect.lock'),
      () => {
        const started = Date.now();
        for (const report of collect(chosen, { paths, run: realRunner }))
          process.stdout.write(
            `${new Date().toISOString()} ${report.name}: ${report.ok ? 'ok' : `NOT OK (${report.error})`}, ${report.events} events, ${report.calls} calls\n`,
          );
        process.stdout.write(`collect took ${Date.now() - started} ms\n`);
      },
      { timeoutMs: 0 },
    );
  } catch (error) {
    if (String((error as Error).message).includes('is held by')) {
      process.stdout.write('another collect run is in progress; skipped\n');
      return 0;
    }
    throw error;
  }
  return 0;
}
