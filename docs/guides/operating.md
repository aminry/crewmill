# Operate an installation

This guide covers the day-to-day running of an installation: reading its state, the switches that pause a part of it, updates and rollback, and what to do when an alert fires.

## Read the state

| Command | Shows |
| --- | --- |
| `crewmill status` | The desk's report in under 60 lines: claims, pull requests and their review and queue state, landings, red items, incidents and capacity. From the owner shell it shows every project. |
| `crewmill roster` | The seat roster: which session holds each role. |
| `crewmill capacity` | Each provider account's usage limit, its burn and where each role would start now, and why. |
| `crewmill cost week` | Spend by provider and billing class for the last 7 days. |
| `crewmill watch --all` | Every alert the watcher would send now, or `OK`. |
| `crewmill doctor` | Every setup step's detection and checks, including the product checkout, runner exposure and owner passkeys; it changes nothing. |
| `crewmill setup --dry-run` | Every setup step's detection and the exact changes it would make, changing nothing. |
| `crewmill config show` | A project's effective operating settings. |
| `crewmill installations` | This Mac's installations, with their dashboards and commands. |

Each job writes its log in the installation home (`collect.log`, `watch.log`, `recycle.log` and so on); in an installation with several projects every line starts with `[<project id>]`.

## GitHub Actions retention

Setup and `crewmill doctor` warn when a project's **Settings > Actions > General > Artifact and log retention** is below 14 days or cannot be checked.
GitHub deletes workflow runs, checks and commit statuses (including `Review gates`) when they expire, so an open pull request can appear to have lost its checks.
Raise the setting to at least 14 days to keep future results longer.
Raising it cannot restore deleted results.
Private repository artifacts and logs count towards storage, so use `retention-days` in an artifact upload step to expire that artifact sooner.
The warning leaves the setting and merge decisions alone.

## Switches

The task runner, resets and sweep jobs install `off` and take `dry` before `on`, and a few files in a project's home pause or enable one part of the factory without touching the jobs.
Create a file with `touch` and remove it to undo.

| Switch | Effect |
| --- | --- |
| `recycle/install.sh off\|dry\|on` | The task runner and the review job: off, logging only, or starting sessions. |
| `resets/install.sh off\|dry\|on` | The staging reset job. |
| `main-health.off` | Resumes starts at once and stops main health's alert; issues and labels stay. |
| `main-safety.off` | Pauses the main CI safety net. |
| `queue-gate.off` | Queues without the queue gate; the factory also creates it when the gate's waits run too long. |
| `close-tasks.off` | Stops closing finished task issues. |
| `limit-resume.off` | Stops restarting sessions that stopped at a usage limit. |
| `nightly-dispatch.off` | Stops dispatching the nightly full run. |
| `factory-merge.on` | Lets the merge job write (the factory's own repository). |
| `contract-runs.on` | Enables the contract runs on the installation, and makes the merge job require them (the factory's own project). |

## Updates and rollback

Every installation installs `main` of the factory once its CI passed, within about ten minutes of a landing.
The updater prepares a separate `app-release.*` checkout, installs its dependencies from the lockfile, runs a startup check, and only then switches the `app` symlink; if any step fails the jobs keep running the previous release.
`app-previous` points at the previous release, for a rollback.
The updater moves the code but installs no new jobs: to get a job a newer release adds, run that job's installer.

## When an alert fires

Alerts are fixed-word `ACTION` and `INCIDENT` lines routed to the session that should act ([Monitoring and incidents](../concepts/monitoring.md)).

- **A red check or a dequeue** goes to the pull request's owner, who fixes it; a failure filed as flaky gets a merge of the base and a push.
- **A red base branch** goes to the landing's builder, and a reviewed revert follows after 15 minutes if nobody fixed it.
- **A failing job or a stale collector** goes to the desk: read the job's log in the home, fix the cause, and confirm the next run exits 0.
- **A repeated reminder the desk already knows about** can be acknowledged with `crewmill ack <kind> --until <utc> "<note>"` for at most 7 days; security and outage alerts cannot be.

## Go deeper

- [The factory reference](../../scripts/factory/README.md): every command and job.
- [Verification and maintenance](../notes/maintenance.md) and the other [operating notes](../notes/README.md).
