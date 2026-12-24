# Architecture

An installation is one factory on one Mac.
It is a set of small launchd jobs and commands around a home folder, with GitHub and Paseo as its only outside services.

```mermaid
flowchart LR
  subgraph mac["The Mac"]
    direction TB
    subgraph home["Installation home (~/.local/share/crewmill)"]
      app["app/<br/>live factory release"]
      reg["projects.json<br/>project registry"]
      subgraph proj["Per project"]
        product["product/<br/>project checkout"]
        log["events.jsonl<br/>and state.json"]
        roster["roster, handovers,<br/>claims, job state"]
      end
    end
    jobs["launchd jobs<br/>collect, watch, recycle, reviews,<br/>dashboard, cost, resets, sweeps,<br/>backup, fleet, truth, contract-runs"]
    cli["crewmill, crewmill-task,<br/>crewmill-slots"]
    dash["Dashboard"]
    jobs --> app
    cli --> app
    app --> product
    app --> log
    dash --> log
  end
  paseo["Paseo<br/>agent sessions"]
  gh["GitHub<br/>issues, pull requests,<br/>CI, merge queue"]
  jobs <--> gh
  jobs <--> paseo
  paseo <--> gh
```

## Layout

- **Code**: this repository.
  `scripts/factory/` holds the commands and jobs, `scripts/program/` the release, slot and helper scripts, and `docs/notes/` the operating notes.
- **Home**: `~/.local/share/crewmill` (override with `FACTORY_HOME`).
  It holds the event log (`events.jsonl`), the folded `state.json`, the private roster and handovers, per-job state files, backups and the scratch sweep's records.
- **`app/`** in the home is the live checkout of this repository, and **`product/`** beside it is a separate clone of the project's repository.
  The jobs run the code in `app/` against `product/`.
  The updater installs a new release beside `app/` and switches a symlink only when the repository's CI passed, and `app-previous` keeps the last release for rollback.
- **Settings**: `~/.config/crewmill/` holds machine-local settings such as the dashboard's.
- **Commands**: `crewmill`, `crewmill-task` and `crewmill-slots` in `~/.local/bin`.
  `crewmill-slots` shows the shared heavy slots that keep local test runs from overloading the machine.
- **Jobs**: launchd agents labelled with the installation's job prefix and the job's name (for example `io.github.crewmill.collect`), listed under [Jobs](#jobs).
  The collect tick moves `app/` and `product/` to their latest commits first.

## Jobs

Each job is a launchd agent labelled with the installation's job prefix and the job's name, and each has its own installer under `scripts/factory/` (the collect job comes with `install.sh`).

| Job | Runs | Does |
| --- | --- | --- |
| `collect` | Every few minutes | Updates `app/` and `product/`, collects GitHub and CI state into the event log, runs the merge job and closes finished tasks. |
| `watch` | Every few minutes | Runs the probes and routes fixed-word alerts to the session that should act. |
| `recycle` | Every 10 minutes | The task runner: starts a fresh builder session per eligible issue and replaces stalled ones. |
| `reviews` | Every 20 seconds, with `recycle on` | Starts queued review sessions in free review slots. |
| `contract-runs` | Every minute | Runs each other project's contract suite on the factory's own pull requests and queue drafts (factory installations only). |
| `dashboard` and `truth` | Always on, and every 15 minutes | Serve the owner's live view, and check what it shows against GitHub. |
| `cost` | Daily | Snapshots spend by provider and billing class. |
| `resets` | On demand under limits | Resets a staging environment's budget counters. |
| `sweep`, `workspace-sweep` | Periodically | Remove stale scratch folders and finished agent worktrees. |
| `backup` | Periodically | Backs up the program folder. |
| `fleet` | Every minute, when switched on | Runs the spot runner fleet controller for a project that has one. |

The [factory reference](../../scripts/factory/README.md) describes each job and command in depth, and `crewmill doctor` checks an installation's health.

## Updates

`main` is what runs.
The updater prepares a separate `app-release.*` checkout, installs its dependencies from the lockfile, runs a startup check, and only then switches the `app` symlink.
If preparation or the check fails, the jobs keep running the previous release, and `app-previous` is the rollback.

## One project or several

By default an installation serves the one project whose checkout is `product/` in its home.
A registry, `projects.json`, lets one installation serve several projects, each with its own home, desk, event log and caps, and the jobs run once per project in priority order.
A second, fully separate installation on the same Mac shares nothing with the first.
See [Run several installations or projects](../guides/installations.md).
