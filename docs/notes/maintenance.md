# Verification and maintenance

## Keep factory code project-configured

When adding a project-specific factory behavior, check the project config and keep the product's rules, conventions and task list in the product repository.
The owner wants the factory to remain a small conductor usable across projects.
The December harness cleanup moved a project's rules into its checkout's `AGENTS.md`, with area notes under `docs/agents/`, which `task.rules` and `task.areas` now name.

## Land a new project field in two steps

When adding a field to `scripts/factory/project.schema.json`, expect every installation to read a project file with that field before it runs the factory version that knows it.
An installation reads `.factory/project.yml` from its product checkout's default branch, which moves within minutes of a landing, but installs the factory's code only once main's CI passes on that commit, about 25 to 35 minutes later.
Until then its reader leaves the field out and prints one warning line per job tick that names the object holding it, so the field takes effect only from the install.
So make a new field optional, give its absence the earlier behaviour, and do not rely on it before the installations run the version that adds it.
A change to a field the installed version already knows still stops every job until the install, because that reader rejects a known field it finds invalid: a new enum value, a value of a type it did not accept, or a new kind of scheduled hook.
Land such a change as the reader first and the project file's change in a later pull request.
Checks of the file itself still reject a field they do not know (`project-cli.ts validate`, `crewmill init` and `.factory/crewmill-project.test.ts`), so a misspelt field fails its pull request rather than being ignored where the project's CI runs one of them (contract README).
Before issue 393, #368 and #375 each stopped this repository's collect, recycle and reviews jobs for about 30 minutes this way.

## Check repository scans after moving a path

When a product test walks its repository, check coverage for corresponding files that now live in the factory repository.
The scratch-directory scan silently lost its factory coverage after the split and the factory equivalent found raw temporary-directory calls.
Use the shared test helpers declared by the product's factory contract.

## Make a fake command with standIn

A test that needs a fake command (`gh`, `paseo`, `pnpm` and so on) calls `standIn(path, script)` from `scripts/testing/stand-in.ts`, not `writeFileSync` with an executable mode.
macOS inspects each new executable file before its first run, one file at a time for the whole machine, which took about 200 ms each on the factory Mac and several seconds once others were queued.
Tests with time limits failed on that wait while other sessions loaded the Mac.

## Pass HOME to a child whose environment a test builds

A test run has a fresh `HOME` in its temp folder, with none of this machine's session records and only the run's Git settings.
A child process given an environment without `HOME` finds the real home from the user database, so build it with `HOME: process.env.HOME`.
`crewmill status` read about 11,000 files and folders of the factory Mac's own session records from there, which CI never showed, and tests with time limits failed on the Mac.

## Keep Git's background maintenance out of test repositories

The run's `HOME` holds a `.gitconfig` with `maintenance.auto = false` and `gc.auto = 0` (`scripts/testing/temp-run.ts`).
Otherwise every commit and push starts `git maintenance run --auto`, which detaches and keeps working after the command returns.
With Git 2.54's default geometric strategy it repacks a repository past about 256 loose objects and deletes the loose object folders.
A contract fixture that commits a template and then copies it with `cpSync` raced that repack, and Node's native recursive copy aborted the whole worker with a `filesystem_error` from `directory_iterator` (issue 461).
The abort loses every result of the file, so it shows as `code=null signal=SIGABRT` rather than a failing test.
A child given a `HOME` of its own, or `GIT_CONFIG_GLOBAL=/dev/null`, does not read these settings, so pass `-c maintenance.auto=false` to a Git there that writes a repository a test later copies.

## Keep a subprocess test to one behaviour

Put one behaviour, and as few real process runs as it needs, in each test case that starts `update.sh` or `crewmill`.
Each run takes longer on a busy Mac and the case's time limit covers their sum: one scenario of fourteen runs took 16 to 54 seconds against its 30 second limit at a load average near 35.
To time such a case under load, run it on the Mac as it is and record the load average; `taskpolicy -b` slowed one test file so much that it printed nothing in ten minutes.
When a test repeatedly inspects a project's log, keep one child process under that project's environment and run the real readers on each request.
In issue #343, restarting Node for every inspection reloaded the same project configuration through Git and multiplied startup latency, while the event log and committed owner keys still needed to be read anew each time.

## Keep a start of the CLI to its own command's modules

When a module of one command or job needs a helper from another job's module, move the helper to a module of its own rather than import that job.
Jobs, hooks and contract tests start the CLI many times, and every module a start loads adds to each of those starts, several times over on a busy host.
In issue 255 the registry loaded all 57 command modules for every verb, and the watch loaded the recycle job, the collectors and the status report through four small helpers, about 440 modules for `watch --only`.
`test/cli-start.test.ts` records what a start loads through a `--import` hook, so a new import of another job's module fails it.
To see where a start's time goes, run it with `node --cpu-prof`: at a load near 30 on the factory Mac, Git runs for the project settings and Ajv's compile of the project schema took more of a start than module loading did.

## Take turns for whole suites rather than raise a time limit

When two jobs of one installation can run the same whole test suite at once, make them take turns rather than lengthen a test's time limit.
Two contract runs at once on a Mac at a load average near 55 took one contract test past its 30 second limit in both runs, while the same test took under 10 seconds alone (issue 21).
Give the turn first to the run that blocks a landing, and let a run that can wait give up its pass rather than queue behind it.
On a shared machine `testWorkers` keeps back as many free cores as the one-minute load average for the host's other work, takes at least half of them, and drops to one Vitest worker when the host is saturated; only dedicated single-job CI runners (`GITHUB_ACTIONS=true`) keep a four-worker floor (issue 148).

## Leave a busy host headroom rather than take every free core

When sizing a run of clock-bounded subprocess tests on a shared host, take part of the cores free at its start, not all of them.
A run that took every free core left none for the bursts of other work that the load average smooths over, and its own chains then waited on each other: on the factory Mac at a load of 12 to 20, eight workers ran a contract test of eleven CLI runs twice as long as two did, and the suite ran no faster than with five (issue 148).
Over the installation's contract runs, that test passed 25 of its 30 seconds in 17 of the 131 runs whose suite averaged three or more files at once, and in none of the 57 that averaged fewer, while one worker ran it at its idle pace even on a starved host.
Read the `contract tests:` line of a run's log for the workers and load it started with, beside its `host pace:` line.

## Judge a clock-bounded suite only on a host that ran it

When a suite of clock-bounded subprocess tests fails on the installation, read the run log's `host pace:` line before looking for the cause in the change.
On the factory Mac, bursts of other sessions' work ran a contract test's children five to twenty times slower for tens of seconds while the one-minute load average stayed near 30, and one Vitest worker in place of four did not help, since the slowdown came from outside the run (issue 148).
`crewmill contract-runs` measures that pace with `host-pace.ts` and runs again a suite that failed while the host ran work at a third of its speed or slower for ten seconds, up to twice, so the host's load does not take a queue draft out of the queue.
To judge another clock-bounded job, use the same sampler rather than the load average: it costs a tenth of one core, and a gap in its samples counts as a stall.
Keep its slices as long as a test child's own bursts of work: macOS runs a thread that mostly sleeps ahead of busy ones, and 20 ms slices read 1.0x while a busy loop ran 2.9x slower and the tests' own children 1.7x, where 300 ms slices read 2.2x.

## Separate a contract child's startup from the work it waits for

When a watch and a dry hook slow down together, measure each from the parent's call to the child's first instruction, through imports, then through dispatch and exit (issue 581).
The watch starts more commands of its own, so its elapsed time includes their waits.
The contract reporter sees only direct children.
Compare the host record's `processStarts` and `unfinishedStarts` with the slow tests, CPU pace and pressure counters.
Keep child launches in separate processes because a blocked spawn on the CPU sampler's clock looks like a missed slice and can trigger a retry.

On one Mac with Node 24.22.3, the same queue tree and project revision gave these wall times in milliseconds for one worker alone and the mean of six simultaneous one-worker runs.
Each run selected just these three cases and used the original deadlines and assertions.

| Case | Alone | Concurrent | Where the extra time went |
| --- | ---: | ---: | --- |
| Plain push watch | 1887 | 2958 | Synchronous commands inside the watch added 422 ms, including 281 ms in Git. |
| Routed check selection | 2907 | 4283 | Across three watches the commands added 995 ms, including 699 ms in Git. |
| First dry hook refusal | 559 | 830 | The direct child added 95 ms, including 73 ms importing the hook module graph. |

The direct children reached a CommonJS preload in 19 to 21 ms alone and 21 to 29 ms under contention.
The dry hook's remaining test time includes fixture setup outside the child.
All cases passed, so these measurements locate the slowdown under contention but leave the original timeout unresolved.

To repeat this in a scratch checkout, add a local `--require` probe to the tested Node argument lists, since a fixture can replace the environment.
Record the parent launch and preload entry with the same wall clock, then use elapsed time inside the child for the end of dynamic import and process exit.
Time synchronous child_process calls in the preload and call `syncBuiltinESMExports()` before the CLI imports them.
Count only the outer call when one API delegates to another, and log only durations and command categories.
Compare the same cases with the same compile cache state, keeping fixture setup outside the direct child measurement.

## Count the commands each watch starts

In issue 623 the queue draft routing case took 39.882 seconds against its 30 second limit.
Its three watch processes accounted for 33.670 seconds.
To repeat the comparison on the queue tree, run the staged case matching `watch --all` in `watch-quota.test.ts` six times in sequence and then start six copies together, each with one Vitest worker and a fresh compile cache shared by its three watches.
Use the preload above and mark entry to the watch command, the start and end of the project snapshot read, and the end of the watch imports.
For the settings interval, start just before `settingsRevision()` and stop when `loadProjectSnapshot` returns.
For dispatch, start before the watch parses its flags and stop on process exit.

These are mean milliseconds per start on one 18-core Mac with Node 24.22.3, with isolated and concurrent times in each cell.
The first column of timings includes process startup, CLI imports and routing through entry to the watch command.
The settings column covers revision selection and snapshot loading.
The remaining imports include the rest of project initialization.
Round each mean independently.

| Watch arguments | Start to command | Settings | Remaining imports | Dispatch through exit | Total |
| --- | ---: | ---: | ---: | ---: | ---: |
| `--all` | 92 / 102 | 243 / 319 | 170 / 216 | 1392 / 1587 | 1897 / 2224 |
| `--push --only routed` | 53 / 61 | 145 / 180 | 76 / 107 | 1241 / 1388 | 1515 / 1737 |
| `--push --only main-push-red` | 56 / 59 | 141 / 177 | 90 / 102 | 203 / 230 | 490 / 569 |

The three watches together spent 3901 ms alone and 4529 ms under contention, excluding fixture setup.
Synchronous Git calls across all phases accounted for 1742 and 2111 ms respectively, or 369 ms of the 628 ms increase.
Other synchronous commands added 89 ms to the increase.
In a separate trace, 80 of the 137 synchronous calls came from checking 20 operation launches.
Each launch resolves HEAD, reads the tree entry, hashes the deployed file and checks checkout status, since the preceding hook could have changed the checkout.
The excluded watch made just 13 synchronous calls, so use the actual mix of modes when estimating the cost of a case.
All twelve cases passed with the original assertions and deadline.
The failed run recorded only direct child durations, so attributing its delay to any one phase would require a trace during a comparable stall.

## Keep the reason a child command failed

Put the child's own last line of error output in the error a command reports, and remove scratch folders so that a failed removal cannot replace the body's error.
A test of `crewmill init` failed once on an unchanged tree and its cause could not be found: the fetch error carried no Git output, and a removal error in a `finally` block would have replaced the validation error (issue 376).
Node's `rmSync` reports a tree it cannot empty as `ENOTEMPTY`, so give it retries for a child that may still be writing as it exits.
Bound the request in such an error, not the child's reason, and log the reason where a pass catches the error.
The check-notice pass logged only that it could not verify checks for several pull requests, and its long runs query had cut GitHub's 404 off the message, so the cause stayed hidden for days (issue 75).

## Rehearse on a copy of factory data

When proving a state or collector change on realistic inputs, use a private scratch copy of the event log, fold and relevant caches, then compare the copied subjects.
Set both `FACTORY_HOME` and `FACTORY_DATA` when a dashboard reader participates.
The dashboard once wrote a generated file to the live data root because just the home was overridden.
Use explicit scoped commands, and rehearse installers separately from the scheduled tick, which runs write passes.

## Judge job and truth freshness on completed observations

The launchd run counter and log mtime can stand still during a healthy multi-project pass.
Use the running PID's elapsed time, with a bounded ceiling, to judge a periodic run while it is in progress.
Apply the same ceiling to stale collector-heartbeat alerts during a live multi-project collect tick and keep the separate collector-failure alarm.
Keep a deferred alert's send mark while its condition lasts: the notifier forgets the mark of any alert absent from a pass, so a deferral that comes and goes with the tick sent the lead one `INCIDENT` per lapse (issue 6).
Resolve the shared launchd label from the installation root's reviewed product settings, and bound both the tick age and each individual heartbeat age so closely scheduled passes cannot defer stale heartbeats indefinitely.
A truth comparison can race the collector even after requesting a refresh, because the source can change between the collect and the comparison.
Defer when the refresh cannot complete and confirm a discrepancy on a later successful refresh before raising a job-failing incident.
Confirm each subject of a grouped discrepancy separately and serialize report updates so overlapping manual and timer checks cannot erase newer evidence.

## Pass an environment object to factoryPaths

When building a test fixture, pass `factoryPaths({ FACTORY_HOME: testTempDir('factory-') })` and typecheck it.
An argument of the wrong type once bypassed test isolation and wrote into the live event log.
Daily backups of the two authoritative files were added after the incident.

## Make a fixture later tests reuse with fileTempDir

A folder from `testTempDir` goes when the test that made it ends, so a cache that keeps a folder for later tests of the file makes it with `fileTempDir`, which keeps it until the file ends.
One removal at the end of a file of many tests, each with its own clones, once passed the 10 s hook limit on a busy host with every test passing (issue 63).
A folder made outside a test, at module scope or in `beforeAll`, or in a concurrent test, also waits for the file's end.

## Verify the test merge a reopened run checked out

In the [archived scratch trial](https://github.com/crewmill-scratch/test-merge-refresh), each branch started with a known merge, then its base advanced.
A GET of `mergeable` first returned null and the old `merge_commit_sha`.
It still had the old SHA about 42 seconds later in all five read-only trials.
In five more trials with an actual workflow edit (pulls 7, 9, 11, 12 and 13), reads at 37-41, 102-106 and 197-201 seconds all kept the old SHA even when mergeable became true.
Waiting across ticks for that read to force a rebuild did not help.
An immediate reopen without a pre-read used the old merge in 1 of 5 trials (pulls 2, 6, 15, 24 and 28).
Reading first and reopening immediately used the old merge in 5 of 5 trials (3, 8, 16, 25 and 29).
Update-branch picked up the new base in all five trials but changed all five heads, invalidating head-bound approvals.

In the workflow-edit group all five first reopens still ran the old merge.
The second reopen used the new one in all five, after 240, 240, 239, 239 and 239 seconds respectively by GitHub's reopened events.
In three shorter trials (31-33) all three first reopens used the old merge and all three second reopens used the new one 48 seconds later.
Five additional pulls (18-21 and 23) that got a current merge on the first reopen still had one on the second.
The timing varied, so a second reopen needs the same verification.

Actions associates a pull request run with its branch head.
Even a historical run's `pull_requests[].base.sha` moved after the landing.
Compare the checkout fetch line naming `pull/N/merge` with the commit's two parents and the workflow diff from its first parent to the landing.
For example, [the initial checkout](https://github.com/crewmill-scratch/test-merge-refresh/actions/runs/52596075464) kept the old base while [the reopen](https://github.com/crewmill-scratch/test-merge-refresh/actions/runs/52596308847) used the new one at the same head.
An unfamiliar checkout, a head-only checkout or an unreadable log leaves the ordinary checks in charge.

## Check the rebuilt parents before relabelling

On [scratch pull 34](https://github.com/crewmill-scratch/test-merge-refresh/pull/34), each trial advanced an isolated base at a fixed head and reopened once.
Every four seconds for up to a minute we read the reported test merge and required its parents to be the new base and the fixed head before triggering the next run.
All five later runs checked out the verified merge.
In trial four, [the first reopen](https://github.com/crewmill-scratch/test-merge-refresh/actions/runs/52736108648) still used the old merge and [the next run](https://github.com/crewmill-scratch/test-merge-refresh/actions/runs/52736132446) used the new one.
The scratch workflow triggers on reopen, so the trial used a second reopen for the deciding event.
Requested checks use their usual label after the same parent check.
Read the checkout receipt of the deciding run even after seeing current parents.

## Use the latest Actions job per workflow and check

Order jobs on the same head by workflow run ID, then by job ID for attempts of that run.
GitHub can assign a higher job ID to a late attempt of an older run and leave the unresolved conditional job name on a cancellation.
Once, two such cancellations kept the collector red after Draft checks had passed on the same head.

## Match upstream path producers when counting cancelled queue attempts

When a workflow moves path preparation to a new job, check the producer display-name patterns in `queue-runs.ts` against the workflow's dependencies.
Issue #486 found that cancellation of `Prepare CI placement` could skip `Classify changed paths` and make the propagated `CI result` failure count as a root failure.
Keep both producer names recognized while workflows change, and check the attempt-specific jobs for independent failures and complete evidence.

## Keep infrastructure exemptions tied to a job attempt

A full-run report can outlive the attempt that produced it, and GitHub's latest-jobs listing may include a job carried from an earlier attempt.
Match the report's run identity to the current workflow attempt and match each infra entry to the unique latest job's own attempt before disregarding that failure.
The evidence log and a legacy artifact must also belong to the current attempt before they can explain red test jobs.
An unmarked missing shard, an ambiguous job name or an unread aggregate must still prevent quarantine alone from clearing a red streak.
A pending retry marker expires 60 minutes after attempt completion (`updated_at`) and is dropped once a newer eligible full run is judged, while an in-progress attempt 2 keeps waiting until it finishes and replaces the attempt-1 verdict.

## Check the collector before interpreting an empty backlog

When a task just landed and a dependent item is absent, check the prerequisite in the factory fold while the collector catches up.
A dependent task remained absent for several minutes after the prerequisite landed.
The current job and session's task rules still govern whether to run a claim command.

## Profile the collect tick from its log

`collect.log` includes `tick profile` lines with each pass's elapsed time and exit status, elapsed time per collector, and the total tick time.
Timing lines go to standard output so successful jobs keep the error stream quiet, and log rotation runs even when the product-checkout guard stops collection.
The command summary counts direct runner invocations of `gh`, API requests (one per `gh api` invocation or per successful JSON-slurped page), unexpanded GitHub commands, and lock acquisition time.
Collector lines distinguish direct GitHub commands from delegated calls reported by hooks.
One CLI invocation can make multiple requests, and hooks can call GitHub independently, so the counts do not measure total rate-limit consumption.
`update.sh` calls GitHub directly when the app target changes, and `app-release.py` acquires the shared app-update lock outside the Node runner and lock instrumentation.
Account for that release-check request and update-lock wait separately during installed measurement.
Use the same measurements before and after a change, and keep live profiling read-only.
Historical landed-body reads can return 404 for numbers inherited from older repository history.
The collector retries those after a day and uses its forty-read allowance for other history in the meantime, while retrying transient errors the next tick.
With several projects, preparation (including the shared app update and subscription poll) and factory merge/task closing stay in priority order.
The work between them runs for up to two projects at a time, with distinct project homes and checkouts.
Inside collection, the read-only collector lanes run in isolated child processes over IPC rather than concurrent `worker_threads`, avoiding macOS arm64 V8/Wasm `SIGILL` crashes under `--experimental-strip-types` while observing the same starting fold and reviewed settings; the parent retains the collect lock and appends observations in collector order.
As defense in depth, `tick.sh` logs and retries `collect` once serially (`FACTORY_TICK_PARALLEL=0`) if the parallel pass exits from `SIGILL` (132) or `SIGSEGV` (139), and still exits non-zero if the retry fails or on ordinary non-zero exit codes.
The installation reserves the start of heavy collection and factory merging at least 400 seconds apart in `collect-start`, including failed attempts, to preserve the old hourly GitHub command rate as ticks get shorter.
After a pass, the measured direct GitHub command count can extend the next start to project no more than 1,600 commands per hour at that cost, including when only one project is enabled or no registry exists.
Only a private inherited descriptor carries counts into the reservation; the numeric summaries in the log are for observation.
The completed reservation records each observed project's next eligible start in its `collect-schedule` file, and freshness readers allow one 120-second schedule interval and the 180-second full-tick target beyond that time.
Actual collector and snapshot timestamps stay as observed, errors still show, and an observation missing its due window goes stale even if another project runs or preparation succeeds.
Preparation and watch health still run on every scheduled tick; the backlog also checks the shared 40% quota floor before reading issues.
When changing the command order in `tick.sh`, run the shell-entrypoint fixtures as well as the collector tests, including `close-tasks.test.ts` and its exact pass-order and failure-continuation assertions.

## Keep a start's Git runs counted

Every command, wrapper and job start loads the project settings before it does anything, and on a busy host each Git run of that load costs tens of milliseconds.
`settings-git-runs.test.ts` lists every Git run of the load (`project-cli.ts shell`) through a stand-in `git`, for another project and for the factory's own one.
Read anything new at start from the one default-branch read the load already makes (`settingsBranch` in `project-bootstrap.ts`), so all of it comes from one commit, and add the run to that list.
A value that cannot change while a process runs, such as the app's origin or a commit's blob, is read once per process.
Starts compile the factory's modules into the checkout's `node_modules/.cache/crewmill-compile` (`compile-cache.ts`); deleting that folder only makes the next starts slower.
The tick, update, app-release and product-pin tests build an app from a list of the modules the settings load imports, so a new import of `project-bootstrap.ts` or `project-cli.ts` goes in those lists too.


## Verify private-fork security reporting from the base repository

The scheduled GitHub collection reports missing security CI for open private-fork PRs when the base repository's fork workflow policy is disabled.
It uses the configured G6 label and a failing `Private fork security scan` commit status, using the factory GitHub login's existing permissions.
It reads only GitHub metadata and starts no runner job.
Ordinary `crewmill collect` stays read-only on GitHub.
Check the live PR's label and current head status when verifying the rollout.
GitHub displays commit statuses by SHA, so another PR can show the same status if it shares the head commit.
The factory ignores this status on same-repository PRs when it reports their CI results.

## Keep main health separate from the task-start pause

A red full-CI streak still tracks its issues while contained failures leave product starts running.
Only a failed budget or coverage check, an unexplained job's coverage gap, or more than five distinct unquarantined failures plus active `main-red` quarantine identities may pause starts, and the task runner enforces the persisted deadline even when the watch cannot read new evidence.
The reviewed project hook supplies the area mapping, so a missing or incomplete map never establishes that work is disjoint from a failure.
The 60-minute safety revert deadline starts when attribution is verified, independently of delivery of the builder's notice.

## Read a red queue draft as GitHub keeps it once closed

A project's CI can cancel the rest of a queue draft once a job failed, so a red draft often ends `cancelled`, not `failure`: a reader of draft failures lists both.
Once the draft is closed, its run's `pull_requests` is empty and `commits/<sha>/pulls` lists nothing, while the run's title still carries the draft's title and `pulls?state=all&head=<owner>:<branch>` still finds the draft by its branch.
Main health's queue source relies on both (issue 19), and checks the found draft's head against the run's commit.

## Require declared test steps before using queue job logs

A whole-job Actions log can retain failing-test output from a step that passed on retry, even when Typecheck, Lint or Build is the only failed step.
Before classifying a stacked queue failure as test-only, check every failed own-job step against the reviewed `mainHealth.testSteps` prefixes and reject explicit `checkSteps` failures.
Missing, empty or incomplete test-step declarations keep the ordinary dequeue path, so new PR test lanes need specific prefixes in the project's reviewed settings before they become eligible for automatic requeue.

## Measure the file event service during file churn

On 2026-12-29 a Mac with 64 GiB of RAM ran the following workloads in sequence with separate scratch checkouts (issue 792).
We sampled the same `fseventsd` PID with `top -l 1 -pid <pid> -stats pid,command,mem,cpu` before and after each workload and about every three seconds while it ran.
The short install and removal each had one intermediate sample.
The table gives the process footprint in KiB.

| Workload | Before | Highest sampled | After |
| --- | ---: | ---: | ---: |
| Local contract run including checkout and cleanup, 259 seconds | 3952 | 4016 | 3888 |
| Frozen pnpm install in a fresh local clone | 3888 | 3904 | 3872 |
| Remove that clone with 13,206 entries | 3872 | 3872 | 3872 |

A second experiment created and unlinked 5,000 empty files four times in the same scratch directory per case.
We sampled after each batch and three seconds after closing our own recursive Node file watcher.
The service peaked at 3904 KiB with no watcher, 3920 KiB with the callback reading events and 4000 KiB with the watcher process suspended after registration.
In the suspended case it had already fallen to 3936 KiB before the reader resumed and ended at 3904 KiB.
Other host activity continued throughout both experiments.

Neither the file changes alone nor a briefly stalled reader reproduced the sustained growth.
The dashboard registers nonrecursive watches on project homes, reads changes to selected state files and closes the watches at shutdown (`dashboard/server.ts` and `dashboard/src/http.ts`).
The scheduled watch polls for work.
We found no factory watcher accumulating scratch events, so the evidence gives us no reason to change the scratch root.
The cause of the earlier multi-day rise remains open.
During another rise, compare the private contract log's footprint ranking with `crewmill status` before and after each workload and check whether growth continues through an idle interval.
If the daemon keeps growing, pause file-heavy work and coordinate a restart with the owner.

macOS `top` reports the footprint including compressed pages.
Linux uses `VmRSS` plus `VmSwap` from each readable process status file as an estimate that can count shared resident pages more than once.
System accounts here mean root and underscore-prefixed users on macOS and UIDs below 1000 on Linux.
The largest process during high swap is a starting point for investigation since the system swap total alone cannot identify the process that filled it.

## Inbox comparison downloads

Dispatch Dashboard capture on protected main with an open pull request into this repository's main.
GitHub can retain the pull request's recorded base after main advances.
The resolver and publisher independently check up to 50 first-parent steps from the dispatch revision using one commit-only fetch each.
The resolver reads 51 commits and the publisher reads 513 so later landings can move the dispatch revision down the list during retention.
A shallow boundary before a match, unavailable history or a commit reached only through a merged side branch stops the comparison.
If proof is lost during reconciliation the bot can withdraw links only from its own recorded comment for that capture and pair.
Only the base UI comes from that recorded revision.
The harness and sanitizer come from protected main.
The bot identifies the base and head, and shows the harness revision when the base is behind.
A failure on the older side withholds the pair and reports that the comparison is unavailable.
The comparison runs the offline Tonight fixture against two UI trees under the same harness.
Keep the Actions setting that allows GitHub Actions to create and approve pull requests disabled.
The publisher token cannot read this administration setting.
The protected Inbox downloads workflow checks the capture jobs, current pull request and artifact inventory before posting.
Its comment links to a capture attempt and two seven-day Actions downloads.
Each archive contains a fixed text result and, when available, a 1440 by 900 PNG.
A failed assertion can still have a useful image.
A failed capture can produce text alone.
The runner rebuilds pixels and withholds suspected sensitive text using OCR.
OCR can miss text and a hostile page can imitate the expected screen, so use synthetic inputs only.
Any signed-in user can read public repository artifacts.
Private downloads require repository read access.

Dispatch Inbox downloads on protected main with the capture run ID to reconcile deleted or expired artifacts.
Dispatch a new Dashboard capture after a push, a base change or a failed capture.
Re-running individual jobs can leave an incomplete pair and repeating the whole capture can mix attempts in the artifact list.
Retrying Inbox downloads reads comment receipts from all publisher attempts.
The bot checks the ID recorded in its earlier workflow jobs before editing a comment.
A missing receipt, unavailable storage or a failed publisher can leave old evidence on the thread.
All comparisons share one publication queue, so a third completion can displace another pull request's pending update.
Dispatch Inbox downloads with the displaced capture run ID to restore that update.
Check the printed revisions and run before using the comparison.
Capture and publication are optional and have no queue gate.
