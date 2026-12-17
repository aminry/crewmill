# Verification and maintenance

## Keep factory code project-configured

When adding a project-specific factory behavior, check the project config and keep the product's rules, conventions and task list in the product repository.
The owner wants the factory to remain a small conductor usable across projects.
The December harness cleanup moved the first project's rules into its checkout's `AGENTS.md`, with area notes under `docs/agents/`, which `task.rules` and `task.areas` now name.

## Check repository scans after moving a path

When a product test walks its repository, check coverage for corresponding files that now live in the factory repository.
The scratch-directory scan silently lost its factory coverage after the split and the factory equivalent found raw temporary-directory calls.
Use the shared test helpers declared by the product's factory contract.

## Make a fake command with standIn

A test that needs a fake command (`gh`, `paseo`, `pnpm` and so on) calls `standIn(path, script)` from `scripts/testing/stand-in.ts`, not `writeFileSync` with an executable mode.
macOS inspects each new executable file before its first run, one file at a time for the whole machine, which took about 200 ms each on the factory Mac and several seconds once others were queued.
Tests with time limits failed on that wait while other sessions loaded the Mac (product issue #4848).

## Pass HOME to a child whose environment a test builds

A test run has a fresh, empty `HOME` in its temp folder, with none of this machine's session records.
A child process given an environment without `HOME` finds the real home from the user database, so build it with `HOME: process.env.HOME`.
`crewmill status` read about 11,000 files and folders of the factory Mac's own session records from there, which CI never showed, and tests with time limits failed on the Mac (product issue #4848).

## Keep a subprocess test to one behaviour

Put one behaviour, and as few real process runs as it needs, in each test case that starts `update.sh` or `crewmill`.
Each run takes longer on a busy Mac and the case's time limit covers their sum: one scenario of fourteen runs took 16 to 54 seconds against its 30 second limit at a load average near 35 (product #4852).
To time such a case under load, run it on the Mac as it is and record the load average; `taskpolicy -b` slowed one test file so much that it printed nothing in ten minutes.

## Rehearse on a copy of factory data

When proving a state or collector change on realistic inputs, use a private scratch copy of the event log, fold and relevant caches, then compare the copied subjects.
Set both `FACTORY_HOME` and `FACTORY_DATA` when a dashboard reader participates.
The dashboard once wrote a generated file to the live data root because just the home was overridden.
Use explicit scoped commands, and rehearse installers separately from the scheduled tick, which runs write passes.

## Pass an environment object to factoryPaths

When building a test fixture, pass `factoryPaths({ FACTORY_HOME: testTempDir('factory-') })` and typecheck it.
An argument of the wrong type once bypassed test isolation and wrote into the live event log.
Daily backups of the two authoritative files were added after the incident.

## Use the latest Actions job per workflow and check

Order jobs on the same head by workflow run ID, then by job ID for attempts of that run.
GitHub can assign a higher job ID to a late attempt of an older run and leave the unresolved conditional job name on a cancellation.
In issue #4509, two such cancellations kept the collector red after Draft checks had passed on the same head.

## Check the collector before interpreting an empty backlog

When a task just landed and a dependent item is absent, check the prerequisite in the factory fold while the collector catches up.
A dependent task remained absent for several minutes after the prerequisite landed.
The current job and session's task rules still govern whether to run a claim command.


## Verify private-fork security reporting from the base repository

The scheduled GitHub collection reports missing security CI for open private-fork PRs when the base repository's fork workflow policy is disabled.
It uses the configured G6 label and a failing `Private fork security scan` commit status, using the factory GitHub login's existing permissions.
It reads only GitHub metadata and starts no runner job.
Ordinary `crewmill collect` stays read-only on GitHub.
Check the live PR's label and current head status when verifying the rollout.
GitHub displays commit statuses by SHA, so another PR can show the same status if it shares the head commit.
The factory ignores this status on same-repository PRs when it reports their CI results.
