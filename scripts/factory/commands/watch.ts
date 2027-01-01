import { join, resolve } from 'node:path';
import process from 'node:process';
import type { BudgetDeps } from '../actions-budget.ts';
import type { RateLimitDeps } from '../installation-rate-limit.ts';
import { homedir } from 'node:os';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['watch'],
  usage: [
    'crewmill watch --watch-job --notify  (the separate tick that checks the watcher itself)',
    'crewmill watch [--all]            (ACTION lines for the Haiku watcher; --all adds the probes and prints OK when clear)',
    "crewmill watch [--push] --only <kind,...|routed> [--notify]   (a job's: those kinds, `routed` = every kind in ROUTES, --push adds the staging and main push-run probes; --notify sends the routed ones to their agent, each kind at most once per its interval)",
  ],
  async run(rest) {
    const {
      MAIN_HEALTH,
      MAIN_SAFETY,
      NOTICE_SETTINGS,
      OPS_HOOKS,
      PRODUCT,
      PROJECT,
      installationJobPrefix,
    } = await import('../project.ts');
    const { readRoster, PRODUCT_DIR } = await import('../product.ts');
    const { opsHookFailure, runOpsHook } = await import('../ops-hook.ts');
    const { readReleaseFreezeAlerts } =
      await import('../release-freeze-hook.ts');
    const { readMergeFreeze, recordMergeFreeze } =
      await import('../merge-freeze.ts');
    const {
      hardwareCommand,
      hardwareHook,
      hardwareOutput,
      remindedBatteryHosts,
    } = await import('../hardware-hook.ts');
    const { jobLines, jobRestartHeld } = await import('../watch-jobs.ts');
    const { RUNTIME_DOWN_KIND, runtimeDownWatch } =
      await import('../watch-runtime.ts');
    const { HOST_UNANSWERED_KIND, hostWatch } =
      await import('../watch-hosts.ts');
    const { runtimeFor } = await import('../runtime/index.ts');
    const { localScheduler } = await import('../platform/index.ts');
    const { FLEET_READINESS_ALERT, fleetReadinessLines } =
      await import('../fleet-readiness-watch.ts');
    const { QUEUED_NO_RUNNER_KIND, queuedRunnerWatch } =
      await import('../queued-runner-watch.ts');
    const { RUNNER_POOL_WAIT_KIND, runnerPoolWatch } =
      await import('../runner-pools.ts');
    const { REVIEW_QUEUED_KIND } = await import('../review-queued.ts');
    const { reviewQueuedWatch } = await import('../review-dispatch.ts');
    const { sessionOwner, tellLiveBuilder, tellLiveSession } =
      await import('../mergify-landed.ts');
    const { queueDraftAlerts } = await import('../mergify-hook.ts');
    const { watchQueueCommands } = await import('../queue-command.ts');
    const { mainRevert, mainSafetyRevert } = await import('../main-revert.ts');
    const {
      headRunHold,
      heavyRunHold,
      mainCIRuns,
      releaseHoldRuns,
      releaseQueueLines,
      safetyNetReleaseHold,
    } = await import('../release-ci.ts');
    const { nightlyPriorityLines } = await import('../nightly-admission.ts');
    const { safetyGitHub } = await import('../main-safety-github.ts');
    const { mainSafetyTick, mainSafetyAlerts } =
      await import('../main-safety.ts');
    const { productQueueEngine } = await import('../merge-queue/index.ts');
    const { readTestAreas } = await import('../main-health-areas.ts');
    const { healthGitHub } = await import('../main-health-github.ts');
    const { fullRunReader } = await import('../main-health-report.ts');
    const { budgetIncidentLines, consequenceOf, holdRun, judgeRun } =
      await import('../actions-budget.ts');
    const { holdReviewGatesRateLimit, rateLimitIncidentLines } =
      await import('../installation-rate-limit.ts');
    const { acknowledged } = await import('../watch-acks.ts');
    const {
      MAIN_RED_LABEL,
      mainHealthAlerts,
      mainHealthDisabled,
      mainHealthTick,
    } = await import('../main-health.ts');
    const { resumeLimited } = await import('../limit-resume.ts');
    const { sharedRoot } = await import('../log.ts');
    const { realRunner } = await import('../runner.ts');
    const { readStoppedRoles } = await import('../seat-state.ts');
    const { watchOperations } = await import('../watch-operations.ts');
    const { readFactoryReleaseBlock } = await import('../watch-probes.ts');
    const {
      DECLARED_ROUTES,
      isJobFresh,
      notifyRoutes,
      ownerRolesOf,
      kindLines,
      onlyKinds,
      readJob,
      withoutRouted,
    } = await import('../watch-notify.ts');
    const { declaredAlertLines } = await import('../declared-alerts.ts');
    const { projectBackupDirectory } =
      await import('../installation-backup.ts');
    const { backupCheckoutLines } = await import('../backup.ts');
    const { SLOW_KIND, contractTimeAlerts } =
      await import('../contract-times.ts');
    const { sharedScratchRoot, scratchRootLines } =
      await import('../scratch.ts');
    const { sendBehavior } = await import('../send.ts');
    const { escalationLines } = await import('../escalate.ts');
    const {
      queueOverdueReviews,
      readAllReviews,
      requestReview,
      reviewsEnabled,
    } = await import('../review-request.ts');
    const { recordLeadMessage } = await import('../lead-messages.ts');
    const { prMoverPass, readMoverFile } = await import('../pr-mover.ts');
    const { recoverPull } = await import('../pr-recovery.ts');
    const { needsFix } = await import('../pr-failure.ts');
    const { silentSince } = await import('../check-in-diagnosis.ts');
    const { listedSessions } = await import('../task-adopt.ts');
    const { sendToRole } = await import('../send.ts');
    const { deliveredResult } = await import('../pr-check-notices.ts');
    const { readyPulls } = await import('../ready-pulls.ts');
    const { pressureWatchLines } = await import('../cpu-pressure.ts');
    const { current } = await import('../state.ts');
    const { decisionsSinceTurn } = await import('../decision-context.ts');
    const { opsCheckout } = await import('../command-operations.ts');
    const { stateWatchLines } = await import('../watch-state.ts');
    const paths = await commandPaths();
    const ciProject = {
      repo: PRODUCT.repo,
      base: PRODUCT.base,
      workflow: PRODUCT.workflows.ci,
    };
    const nightlyConfigured = OPS_HOOKS.scheduled.some(
      ({ id, trigger }) =>
        id === 'nightly-dispatch' && trigger === 'watch-tick',
    );
    const releasePriority = OPS_HOOKS.watchProbes.some(
      ({ id }) => id === 'merge-freeze',
    );
    const freeze = (now: Date) => readMergeFreeze(paths.root, now);
    // The Actions budget or artifact quota as one incident (actions-budget.ts).
    const budgetDeps = (now: Date): BudgetDeps => ({
      paths,
      run: realRunner,
      repo: PRODUCT.repo,
      now,
      consequence: consequenceOf(MAIN_HEALTH?.evidenceJob),
      out: (line) =>
        process.stdout.write(`${new Date().toISOString()} ${line}\n`),
    });
    const budgetWatch = (now: Date) => {
      const deps = budgetDeps(now);
      return {
        hold: (kind: string, id: number) => holdRun(deps, kind, id),
        lines: () => budgetIncidentLines(deps),
      };
    };
    const rateLimitWatch = (now: Date) => {
      const deps: RateLimitDeps = {
        paths,
        run: realRunner,
        repo: PRODUCT.repo,
        workflow: PRODUCT.workflows.reviewGates,
        now,
        out: (line) =>
          process.stdout.write(`${new Date().toISOString()} ${line}\n`),
      };
      return {
        hold: (id: number) => holdReviewGatesRateLimit(deps, id),
        lines: () => rateLimitIncidentLines(deps),
      };
    };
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
    let lines = watchJobOnly ? [] : stateWatchLines(paths, state, now, true);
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
      scratchRootLines(sharedScratchRoot(), {
        uid: process.getuid!(),
        home: homedir(),
      });
    let productWatchError: string | undefined;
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
    const backupCheckouts = () => {
      const dir = projectBackupDirectory(sharedRoot(paths), paths.root);
      return dir ? backupCheckoutLines(dir) : [];
    };
    const fleetReadinessHook = OPS_HOOKS.watchProbes.find(
      (probe) => probe.id === 'fleet-readiness',
    );
    if (
      fleetReadinessHook &&
      !watchJobOnly &&
      (all || rest.includes('--push')) &&
      (!onlySet || onlySet.has(FLEET_READINESS_ALERT))
    ) {
      lines.push(
        ...fleetReadinessLines({
          home: paths.root,
          hook: fleetReadinessHook,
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
        scheduler: localScheduler(realRunner),
        root: paths.root,
        scope,
      });
    // The runtime's daemon, which the jobs skip their ticks without
    // (watch-runtime.ts): only the routed job keeps what it finds.
    let runtimeProbeIncomplete = false;
    const runtimeDown = () => {
      const probe = runtimeDownWatch({
        runtime: runtimeFor(realRunner, {
          root: sharedRoot(paths),
          env: process.env,
        }),
        now,
        root: paths.root,
        persist: notify,
      });
      runtimeProbeIncomplete = probe.incomplete;
      return probe.lines;
    };
    // The remote hosts the supervisor has stopped hearing from
    // (watch-hosts.ts): only the routed job keeps what it finds.
    let hostProbeIncomplete = false;
    const hostsUnanswered = () => {
      const probe = hostWatch({
        home: sharedRoot(paths),
        root: paths.root,
        now,
        persist: notify,
        team: PROJECT.team,
        env: process.env,
      });
      hostProbeIncomplete = probe.incomplete;
      return probe.lines;
    };
    // The probes --all and --push add after the product's, each run only
    // when the pass keeps its kind.
    const { scheduleLines } = await import('../watch-schedules.ts');
    const { sweepLines } = await import('../sweep-report.ts');
    let sweepsUnread = false;
    const sweepAlerts = () => {
      try {
        return sweepLines(paths.root, now);
      } catch {
        sweepsUnread = true;
        process.stderr.write('watch: could not read sweep reports\n');
        return [
          'ACTION watch-history-unreadable factory:sweeps unreadable 0 could not read sweep history',
        ];
      }
    };
    let scheduleUnread = false;
    let runtimeFailed = false;
    const schedules = () => {
      try {
        return scheduleLines(
          paths.root,
          now,
          OPS_HOOKS.runtimeSchedules ?? {},
          () => {
            try {
              return runtimeFor(realRunner, {
                root: sharedRoot(paths),
                env: process.env,
              }).schedules();
            } catch (error) {
              runtimeFailed = true;
              throw error;
            }
          },
          notify,
        );
      } catch {
        scheduleUnread = true;
        process.stderr.write('watch: could not check runtime schedules\n');
        return runtimeFailed
          ? []
          : [
              'ACTION watch-history-unreadable factory:schedules unreadable 0 could not read schedule history',
            ];
      }
    };
    const { diskWarning } = await import('../host-pressure.ts');
    const { freeDiskPercent, processReading } =
      await import('../host-readings.ts');
    const { afterSweeps } = await import('../disk-sweep.ts');
    let memoryUnread = false;
    let diskUnread = false;
    const localProbes = (jobs: 'all' | 'other') => {
      const wanted = (kind: string) => !onlySet || onlySet.has(kind);
      const memory = wanted('host-memory') ? processReading() : undefined;
      memoryUnread = memory?.incomplete ?? false;
      const free = wanted('disk-low') ? freeDiskPercent(PRODUCT_DIR) : null;
      const warning = diskWarning(free);
      const disk =
        notify && wanted('disk-low')
          ? afterSweeps(
              sharedRoot(paths),
              free,
              now,
              paths.root,
              sharedScratchRoot(),
            )
          : warning;
      // A pending pass must not reset an already delivered disk-low notice.
      diskUnread =
        wanted('disk-low') &&
        (free === null ||
          !Number.isFinite(free) ||
          (warning.length > 0 && disk.length === 0));
      return [
        ...(wanted('queue-draft-no-ci') ? queueAlerts() : []),
        ...disk,
        ...(memory?.warnings ?? []),
        ...(wanted('schedule-missing') || wanted('watch-history-unreadable')
          ? schedules()
          : []),
        ...(wanted('disk-falling') ||
        wanted('sweep-week') ||
        wanted('watch-history-unreadable')
          ? sweepAlerts()
          : []),
        ...(wanted('scratch-root-refused') ? scratch() : []),
        ...(wanted('backup-checkout-skipped') ? backupCheckouts() : []),
        // Only the factory's own project home keeps contract test times.
        ...(wanted(SLOW_KIND) ? contractTimeAlerts(paths.root) : []),
        ...(wanted('job-failing') ? launchJobs(jobs) : []),
        ...(wanted(RUNTIME_DOWN_KIND) ? runtimeDown() : []),
        ...(wanted(HOST_UNANSWERED_KIND) ? hostsUnanswered() : []),
      ];
    };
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
        kinds: onlySet,
        budget: budgetWatch(now),
        rateLimit: rateLimitWatch(now),
        hardware: hardware(
          !notify &&
            !hwJobActive &&
            (!onlySet || onlySet.has('hw-battery-acked')),
        ),
      });
      productWatchError = productWatch.error;
      mergeWatchFailed ||= productWatch.bypassFailed;
      lines.push(...productWatch.lines, ...localProbes('all'));
    }
    // --push adds only the run probes, hardware probes and the scratch root
    // (a job's, every 2 minutes).
    else if (rest.includes('--push')) {
      const productWatch = watchOperations(
        realRunner,
        { ...nightly, cacheMergeProofs: notify },
        {
          kinds: onlySet,
          budget: budgetWatch(now),
          rateLimit: rateLimitWatch(now),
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
                    scratch: sharedScratchRoot(),
                    now,
                    failure,
                    run: realRunner,
                    owner: (number, pull) =>
                      sessionOwner(
                        state.subjects[`pr:${number}`],
                        roster,
                        pull,
                      ),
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
      productWatchError = productWatch.error;
      mergeWatchFailed ||= productWatch.bypassFailed;
      lines.push(...productWatch.lines, ...localProbes('other'));
    }
    if (releasePriority && !watchJobOnly && (all || rest.includes('--push'))) {
      if (!onlySet || onlySet.has('release-runner-wait'))
        lines.push(
          ...releaseQueueLines(
            realRunner,
            ciProject,
            mainCIRuns(realRunner, ciProject, 'workflow_dispatch'),
            now,
            {
              perRun: NOTICE_SETTINGS.releaseRunnerWaitPerRun,
              waitMin: NOTICE_SETTINGS.releaseRunnerWaitMin,
              skipOwnHolders: NOTICE_SETTINGS.releaseRunnerWaitSkipOwnHolders,
            },
          ),
        );
      if (nightlyConfigured)
        lines = nightlyPriorityLines(paths.root, now, lines);
    }
    const preserveKinds = new Set<string>();
    // A listing that failed for another reason keeps the outage's send marks.
    if (runtimeProbeIncomplete) preserveKinds.add(RUNTIME_DOWN_KIND);
    if (sweepsUnread) {
      preserveKinds.add('disk-falling');
      preserveKinds.add('sweep-week');
    }
    if (scheduleUnread) preserveKinds.add('schedule-missing');
    if (memoryUnread) preserveKinds.add('host-memory');
    if (diskUnread) preserveKinds.add('disk-low');
    if (hostProbeIncomplete) preserveKinds.add(HOST_UNANSWERED_KIND);
    if (
      !watchJobOnly &&
      (all || rest.includes('--push')) &&
      (!onlySet || onlySet.has(QUEUED_NO_RUNNER_KIND))
    ) {
      const queued = queuedRunnerWatch({
        run: realRunner,
        repo: PRODUCT.repo,
        now,
        checkoutDir: PRODUCT_DIR,
        stateDir: notify ? paths.root : undefined,
      });
      lines.push(...queued.lines);
      if (queued.incomplete) preserveKinds.add(QUEUED_NO_RUNNER_KIND);
    }
    // A pull request's job waiting on a full shared runner pool past the
    // pool's limit: a capacity line for its owner (runner-pools.ts). Only
    // heads the mover has seen long enough are read.
    if (
      !watchJobOnly &&
      (all || rest.includes('--push')) &&
      (!onlySet || onlySet.has(RUNNER_POOL_WAIT_KIND))
    ) {
      try {
        const { file: mover, damaged } = readMoverFile(paths);
        // A damaged file has no heads to read: keep the open lines.
        if (damaged) preserveKinds.add(RUNNER_POOL_WAIT_KIND);
        const pools = runnerPoolWatch({
          run: realRunner,
          repo: PRODUCT.repo,
          state,
          now,
          limits: {
            defaultMin: NOTICE_SETTINGS.runnerPoolWaitMin,
            byLabel: NOTICE_SETTINGS.runnerPoolWaitMinByLabel,
          },
          headSince: (number, head) =>
            mover.prs[number]?.head === head
              ? mover.prs[number]!.headSince
              : undefined,
          root: notify ? paths.root : undefined,
        });
        lines.push(...pools.lines);
        if (pools.incomplete) preserveKinds.add(RUNNER_POOL_WAIT_KIND);
      } catch (error) {
        // The other probes go on; open capacity lines are kept.
        preserveKinds.add(RUNNER_POOL_WAIT_KIND);
        process.stderr.write(
          `The runner pool probe failed: ${String(error).split('\n')[0]}\n`,
        );
      }
    }
    // Final reviews queued past the project's notice threshold, from the
    // review queue and its last dispatch pass: no GitHub call. Only the
    // routed job's pass keeps the readings it settles across passes.
    if (
      !watchJobOnly &&
      (all || rest.includes('--push')) &&
      (!onlySet || onlySet.has(REVIEW_QUEUED_KIND)) &&
      reviewsEnabled(paths)
    ) {
      const queued = reviewQueuedWatch(
        paths,
        now,
        NOTICE_SETTINGS.reviewQueuedMin,
        notify,
      );
      lines.push(...queued.lines);
      if (queued.incomplete) preserveKinds.add(REVIEW_QUEUED_KIND);
    }
    if (
      MAIN_HEALTH &&
      !watchJobOnly &&
      (all || rest.includes('--push')) &&
      (!onlySet ||
        onlySet.has('quarantine-pressure') ||
        onlySet.has('quarantine-streak') ||
        onlySet.has('main-green-overdue') ||
        onlySet.has('main-health-pause-lifted'))
    )
      lines.push(...mainHealthAlerts(paths.root, now, MAIN_HEALTH));
    if (
      !watchJobOnly &&
      (all || rest.includes('--push')) &&
      (!onlySet || onlySet.has('main-safety-replay-failed'))
    )
      lines.push(...mainSafetyAlerts(paths.root, now));
    // The project's own probes and the alerts it declares for them.
    let declaredFailed = false;
    if (!watchJobOnly && (all || rest.includes('--push'))) {
      const declared = declaredAlertLines({
        probes: OPS_HOOKS.watchProbes,
        routes: DECLARED_ROUTES,
        only: onlySet,
        run: (probe, args, timeoutMs) =>
          runOpsHook(probe, opsCheckout, args, {
            // Like the scheduled hooks: a probe reads the project's own systems.
            env: process.env,
            factoryHome: paths.root,
            // Its share of the pass's budget, well inside the 2-minute tick.
            timeoutMs,
          }),
        describe: (error) => opsHookFailure('could not start', error),
        root: resolve(paths.root),
        now,
      });
      lines.push(...declared.lines);
      for (const { id, kinds, reason } of declared.failed) {
        declaredFailed = true;
        // A failed read keeps the alerts' send times (no clear and resend).
        for (const kind of kinds) preserveKinds.add(kind);
        process.stderr.write(`Declared watch probe ${id} failed: ${reason}\n`);
      }
    }
    // Causes a pass raised for the lead (escalate.ts). Only the routed job
    // sends them, so each reaches the lead through one dedupe file; the
    // lead's diagnostic shows them, and the stale-job fallback hands them back.
    let escalationTexts = new Map<string, string>();
    if (!watchJobOnly && (!onlySet || onlySet.has('escalate'))) {
      const raised = escalationLines(paths, now);
      lines.push(...raised.lines);
      escalationTexts = raised.texts;
    }
    // The lead's diagnostic skips lines the regular watch has already routed.
    if (!watchJobOnly && all && !onlySet) {
      const watchJob = readJob(join(paths.root, 'watch-job.json'));
      const watchPrefix = installationJobPrefix(sharedRoot(paths));
      const holdWatchJobStale =
        !isJobFresh(watchJob, now) &&
        Boolean(watchPrefix) &&
        jobRestartHeld(
          {
            run: realRunner,
            scheduler: localScheduler(realRunner),
            root: paths.root,
            now,
          },
          `${watchPrefix}watch`,
          NOTICE_SETTINGS.collectorStaleRestartHoldMin,
          {
            kind: 'watch',
            lastActivityMs: watchJob ? Date.parse(watchJob.at) : undefined,
          },
        );
      lines = withoutRouted(lines, watchJob, now, holdWatchJobStale);
    }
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
        owner: (number, pull) =>
          sessionOwner(
            state.subjects[`pr:${number}`],
            (roster ??= readRoster()),
            pull,
          ),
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
    if (productWatchError) process.stderr.write(`${productWatchError}\n`);
    // --only <kind,...> is a job's: just those kinds (--notify sends the routed ones).
    const queuesReviews = notify && reviewsEnabled(paths);
    lines = kindLines(lines, onlySet, queuesReviews);
    lines = pressureWatchLines(paths.root, lines, now, notify, (line) =>
      process.stdout.write(`${line}\n`),
    );
    if (notify) {
      const state = current(paths);
      if (queuesReviews)
        lines = queueOverdueReviews(
          paths,
          state,
          lines,
          now,
          (text) => process.stderr.write(text),
          readyPulls(realRunner, paths.root),
        );
      // Build step 3 of the mover routes a fix to a seat: it reads Paseo
      // only when a fix is due, and records a hand-off as the recovery
      // passes do.
      const moverRoute = () => {
        const roster = readRoster();
        const out = (line: string) =>
          process.stdout.write(`${new Date().toISOString()} ${line}\n`);
        return {
          needsFix: needsFix.bind(null, paths, now),
          recover: recoverPull(
            paths,
            realRunner,
            () => new Date(),
            (message: string) =>
              sendToRole(
                { run: realRunner, roster, env: process.env, out },
                'lead',
                message,
              ).code === 0,
          ),
          // Into the owner's running turn: it must stop before it pushes.
          tellOwner: (session: string, message: string) =>
            tellLiveBuilder(realRunner, roster, session, message, 'steer') ===
            true,
          // The sessions the check-in found silent, and when.
          silent: () => silentSince(paths.root),
        };
      };
      if (!watchJobOnly && only === 'routed')
        try {
          const { remindLead } = await import('../inbox.ts');
          remindLead(
            paths,
            state,
            now,
            (message) =>
              sendToRole(
                {
                  run: realRunner,
                  roster: readRoster(),
                  env: process.env,
                  out: (line) => process.stdout.write(line + '\n'),
                },
                'lead',
                message,
              ).code === 0,
          );
        } catch (error) {
          process.stderr.write(
            `Owner reminders failed: ${String(error).split('\n')[0]}\n`,
          );
        }
      // The pull request mover (pr-mover.ts): the routed job's, once a tick.
      if (queuesReviews && !watchJobOnly && only === 'routed')
        try {
          lines.push(
            ...prMoverPass({
              paths,
              state,
              now,
              run: realRunner,
              pulls: (run) => readyPulls(run, paths.root),
              ask: (run, number, head) => {
                const out: string[] = [];
                const err: string[] = [];
                const code = requestReview(
                  [`${PRODUCT.repo}#${number}`, '--head', head],
                  {
                    paths,
                    run,
                    now: () => new Date(),
                    out: (line) => out.push(line),
                    err: (line) => err.push(line),
                    // The queue is on whenever this pass runs.
                    automatic: true,
                    legacy: () => 1,
                  },
                );
                return { code, out, err };
              },
              reviews: () => readAllReviews(paths),
              sessions: () => listedSessions(realRunner),
              lead: readRoster()?.lead,
              delivered: (number, head) =>
                deliveredResult(
                  join(paths.root, 'pr-check-notices.json'),
                  number,
                  head,
                ),
              out: (line) =>
                process.stdout.write(`${new Date().toISOString()} ${line}\n`),
              route: moverRoute(),
            }),
          );
        } catch (error) {
          process.stderr.write(
            `The pull request mover pass failed: ${String(error).split('\n')[0]}\n`,
          );
        }
      const sent = notifyRoutes(lines, {
        escalations: escalationTexts,
        labels: (subject) => {
          const labels = state.subjects[subject]?.fields.labels;
          return Array.isArray(labels)
            ? labels.filter((one): one is string => typeof one === 'string')
            : [];
        },
        ownerRoles: (subject) => ownerRolesOf(state, subject),
        acknowledged: acknowledged(paths.root, now),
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
        preserveKinds,
        leadMessage: (kinds) =>
          recordLeadMessage(paths.root, 'watch', kinds, new Date(), (line) =>
            process.stderr.write(`${line}\n`),
          ),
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
          // One read of the base's dispatches serves both holds in this pass.
          let dispatched: ReturnType<typeof mainCIRuns> | undefined;
          const baseDispatches = () =>
            (dispatched ??= mainCIRuns(
              realRunner,
              ciProject,
              'workflow_dispatch',
            ));
          const dispatchedRuns = baseDispatches();
          const scheduledRuns = mainCIRuns(realRunner, ciProject, 'schedule');
          const evidence =
            dispatchedRuns && scheduledRuns
              ? [...dispatchedRuns, ...scheduledRuns]
              : null;
          const { fullRunFixes, personCancelled } =
            await import('../full-run-fixes.ts');
          const now = new Date();
          mainSafetyTick({
            fixes: () =>
              fullRunFixes(
                paths.root,
                now.getTime(),
                realRunner,
                ciProject,
                evidence,
              ),
            personCancelled: (id) =>
              personCancelled(realRunner, PRODUCT.repo, id),
            paths,
            now,
            github: safetyGitHub(realRunner, PRODUCT_DIR),
            settings: MAIN_SAFETY,
            releaseHold: () =>
              safetyNetReleaseHold({
                root: paths.root,
                now: new Date(),
                releasePriority,
                freeze: () => freeze(new Date()),
                runs: () =>
                  releaseHoldRuns(realRunner, ciProject, baseDispatches()),
              }),
            fullRunHold: (head) => {
              const runs = [
                ...(dispatchedRuns ?? []),
                ...(scheduledRuns ?? []),
              ];
              return (
                heavyRunHold(runs, 'safety-net') ??
                headRunHold(
                  [
                    ...runs,
                    ...(mainCIRuns(realRunner, ciProject, 'push') ?? []),
                  ],
                  head,
                )
              );
            },
            owner: (number, pull) =>
              sessionOwner(state.subjects[`pr:${number}`], roster, pull),
            held: (id) => holdRun(budgetDeps(new Date()), 'safety-net', id),
            revert: (landing, passedLater) =>
              mainSafetyRevert({
                paths,
                scratch: sharedScratchRoot(),
                now: new Date(),
                landing,
                run: realRunner,
                passedLater,
                owner: (number, pull) =>
                  sessionOwner(state.subjects[`pr:${number}`], roster, pull),
                notify: (role, message, session) =>
                  tellLiveSession(realRunner, roster, role, message, behavior, {
                    session,
                    reloadUnarchived: true,
                  }),
              }),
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
                  queueEngine: productQueueEngine(realRunner),
                },
                MAIN_HEALTH,
                new Date(),
                (id) => judgeRun(budgetDeps(new Date()), id),
                OPS_HOOKS.fullRunReport
                  ? fullRunReader(OPS_HOOKS.fullRunReport, opsCheckout, {
                      // Like the probes: it reads the project's own storage.
                      env: process.env,
                      factoryHome: paths.root,
                    })
                  : undefined,
              ),
              labels: {
                mainRed: MAIN_RED_LABEL,
                trainPriority: PRODUCT.labels.trainPriority,
              },
              readAreas: OPS_HOOKS.testAreas
                ? () => readTestAreas(OPS_HOOKS.testAreas!, opsCheckout)
                : undefined,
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
        !productWatchError &&
        !mergeWatchFailed &&
        !queueWatchFailed &&
        !declaredFailed
      )
        lines.push('OK');
      for (const line of lines) process.stdout.write(`${line}\n`);
    }
    return hardwareFailed ||
      productWatchError ||
      mergeWatchFailed ||
      queueWatchFailed ||
      declaredFailed
      ? 1
      : 0;
  },
} satisfies Command;
