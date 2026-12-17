# Crewmill

Crewmill: an agent team that plans, builds, reviews, lands and deploys software for any project, with an owner's desk and a live dashboard.

You point it at a GitHub repository that declares how it wants to be run.
The factory then keeps a team of AI coding agents working on that repository's issues, one fresh session per task.
It reviews their pull requests, lands the approved ones, watches the result, and tells the owner only what needs a human.

The factory is a set of small jobs and commands that run on one Mac (launchd jobs, a `crewmill` command line and a local dashboard).
It uses GitHub for the project's issues, pull requests and CI, and Paseo to run the agent sessions.
It holds no project code of its own: everything it knows about a project comes from that project's `.factory/project.yml` and the commands the file declares.

## Try it on a fresh repository

On macOS, install Git, the GitHub CLI, the Node version in [`.nvmrc`](.nvmrc), the pnpm version in [`package.json`](package.json), and Paseo with a working Codex provider for onboarding.
Sign in with `gh auth login` using an account that can create branches and pull requests in your sample repository.
Start with a GitHub repository that has an initial commit and a working CI workflow.

From this checkout, install the pinned dependencies and start onboarding.
Replace `OWNER/REPOSITORY` with your sample repository.

```sh
pnpm install --frozen-lockfile
node scripts/factory/factory.ts init OWNER/REPOSITORY
```

The command opens a draft pull request with the project's factory settings and validates its configuration.
Inspect the draft, wait for the sample's hosted CI, and follow the administrator checklist in the pull request before merging it.
The project owns its CI commands, roles, review requirements, and merge settings.
See [the example configuration](scripts/factory/example-project/.factory/project.yml) and [onboard a GitHub repository](#onboard-a-github-repository) for details.

From an installed Crewmill checkout, the same command is `crewmill init OWNER/REPOSITORY`.
See [Install](#install) and the [onboarding guide](docs/onboarding.md) to run the background jobs against the configured project.

## What it does

### The owner's desk and the dashboard

The owner talks to one agent, the desk (the lead).
The desk reads the factory's status report, rules on the questions the team escalates, and runs the steps that need the owner's authority, such as a production deploy.
A decision the team cannot settle becomes an ask with options and a recommendation, and the owner answers it in the desk session or, for routine asks, with a passkey on the dashboard.

The dashboard is the owner's live view: what needs them, what is landing and when, what is in production, the plan, and what happened.
It reads the event log the collectors keep current and never changes it.
`crewmill status` prints the same picture as plain text in under 60 lines.

### The task runner and the builder seats

Work starts as a GitHub issue.
Each builder role in the project is a slot of the task runner (`crewmill recycle`).
When a slot is free and an issue is eligible, the runner opens a fresh Paseo workspace and branch, starts one builder session for that single issue and gives it the prompt, the project's rules and the area notes to read.
The builder claims the issue with `crewmill-task claim <issue>`, builds it, opens a pull request, answers review verdicts and queue failures, and ends when the pull request lands.

The runner picks the next issue by urgency, rank labels, the project's wave order and the slot's own label.
It honours `Depends on:` lines, per-slot capabilities, a cap on concurrent sessions and each provider account's usage limits, and it replaces a session that stalls or runs out of context from its handover file.

A builder whose pull requests are all with the checks, the reviewers or the merge queue has nothing to do until a notice arrives, so its seat may start the next issue in a second session.
The second session is its own role, `<seat>-2`, with its own roster row, claim, pull request and handover, so notices, owner markers and costs reach the right session, and the cost report counts it in its seat's row.
The runner starts it only after the first session has had no work of its own for two ticks in a row, never starts a third, and serves seats with no session first.
`task.maxSecondSessions` caps how many seats run two at once (by default every seat; `0` turns second sessions off), and `maxBuilderSessions` caps the seats that are occupied.
While the lower cap of `maxBuilderSessionsWithoutAccount` applies, every session counts against it, second ones too.
At that ceiling a task resumed after its hard stop also waits, when the seat's other session already runs.
No second session starts unless a route account has room to spare: `usage.secondSessionMarginPct` points (by default 10) below each limit that holds first sessions back.
`crewmill seat-hours <from> <to>` reports each seat's working, idle and gone hours and the pull requests that landed, for comparing two windows.

### Reviews

Two reviewer roles gate every pull request.
G5 reviews quality: the proof plan, the tests, the size budgets and any changed assertion.
G6 reviews security, and only on the guarded paths the project lists (auth, sessions, permissions, deploy guards and the like).
The factory starts a fresh reviewer session per request (`crewmill review`), and the reviewer posts a verdict comment for the exact head with `crewmill verdict`.
A verdict covers one head; the factory carries an approval to a later head only when the pull request's own change is identical and a trusted verifier reproduces the merge.

### Landing

A project lands its pull requests through a merge queue (Mergify).
The factory asks for the first queue entry when the project's review-gates check and pre-queue checks pass on the exact head, tracks the queue command, reports dequeues and red queue drafts to the owning builder, and starts a reviewed revert when a landing turns the base branch red and its builder has not fixed it.
A project can declare a queue gate (`ops.queueGate`), so that a failure the merge queue would find is found before queueing.
The automatic queue pass runs the hook for a head once its final G5 is requested, beside the reviews, or once it is approved; `crewmill queue` and `crewmill requeue` run it too.
The hook gets the pull request's number, head, branch and a state folder, starts what is missing and answers one JSON line, `{"state":"passed"|"pending"|"failed","runs":[<run ids>]}`.
It is asked about a head on every pass, so it must cost little once its runs have started.
A head the automatic pass ran the hook for, once pushed over or closed with its pull request, is passed again with a fifth argument, `stop`, and the hook cancels its runs; the factory repeats that call until it succeeds, also while the gate is off.
The factory makes one hook call at a time, stops one after 90 seconds, and calls no more in a pass once its calls have held it for three minutes.
When a call has failed in five automatic passes in a row, it tells the lead once, with the last error.
This alert, and the one about the gate being turned off, are sent again on every pass until the lead has them.
Only an approved head that answered `passed` is queued, the owning builder is told once about a `failed` head with links to those runs, and any other answer leaves the pull request out of the queue.
The factory records the minutes from a head's last approval to its queue request in `queue-waits.json`.
When the median of the last day, over at least 10 heads, is above 15 minutes, it creates `queue-gate.off` and tells the lead.
While that file is in the factory home, made by the factory or with `touch`, everything queues without the gate.
Removing the file turns the gate on again, and the waits from before the factory turned it off do not count against it.

The factory's own repository has no queue and lands through the merge job described in [Landing this repository](#landing-this-repository).

### Staging and release

The factory can reset a staging environment's budget counters under hard limits (recipes in the project file, a lock, a daily cap and an ask for the owner past the cap).
Releases to production run through `scripts/program/release.sh`: a plan that prints a digest, then a deploy that freezes merges, runs the project's staging gate, deploys, awaits the production smoke check and records rollback points.
Only the desk runs a release, and production changes need the owner.

### Watchers and incident routing

`crewmill watch` reads the folded state and a set of probes and prints fixed-word lines (`ACTION` and `INCIDENT`, with a kind, a subject and minutes, never free text).
A launchd job routes each kind to the live session that should act: a red check to the builder, a stalled review to the reviewer, a red base branch, a stale collector or a failed probe to the desk.
Agents record workflow state in an append-only event log (`crewmill-task`), and incidents, decisions and holds are events in it.

### Cost and usage limits

`crewmill cost` snapshots spend by provider and billing class and reports each day.
`crewmill capacity` shows each provider account's usage limit, its burn and projected use at the weekly reset from the usage history, and, in plain words, where each role would start now and why.
The headroom router skips an account that is limited until it resets, fills the preferred Claude accounts up to the weekly target, sends the rest by projected headroom, and keeps a role's account for an hour unless a hard rule fires; the usage poller keeps sessions inside configured session and weekly percentages, and a limit-resume job restarts sessions that stopped at a limit.
Each start it routes writes a `route:<role>` note to the event log with its reason.

### Measurement after landing

A landing sometimes leaves only a measurement to read once a window has passed.
When the project names a verification issue, the builder posts a `### Measurement for the lead` comment (what to measure, the window, the target and when to reopen), closes the task and ends, and the factory tells the desk, which copies it into the tracker.
Nothing holds a builder session open to wait for a number.

## How it is laid out

- **Code**: this repository.
  `scripts/factory/` holds the commands and jobs, `scripts/program/` the release, slot and helper scripts, and `docs/notes/` the operating notes.
- **Home**: `~/.local/share/crewmill` (override with `FACTORY_HOME`).
  It holds the event log (`events.jsonl`), the folded `state.json`, the private roster and handovers, per-job state files, backups and the scratch sweep's records.
- **`app/`** in the home is the live checkout of this repository, and **`product/`** beside it is a worktree of the project's repository.
  The jobs run the code in `app/` against `product/`.
  The updater installs a new release beside `app/` and switches a symlink only when the repository's CI passed, and `app-previous` keeps the last release for rollback.
- **Settings**: `~/.config/crewmill/` holds machine-local settings such as the dashboard's.
- **Commands**: `crewmill`, `crewmill-task` and `crewmill-slots` in `~/.local/bin`.
  `crewmill-slots` shows the shared heavy slots that keep local test runs from overloading the machine.
  `install-commands.sh` also keeps the command names of an earlier release, `factory`, `factory-task` and `factory-slots`, as aliases that forward arguments and exit status until the time in `legacy-cli-until` in the home.
  From then on they answer 127, and the next collect tick removes them.
  The tick removes every such alias of this home, so a project that forwards older names of its own starts each file with `#!/usr/bin/env bash`, `# Crewmill forwarding alias` and `# until: <home>/legacy-cli-until`.
  A home without that file gets no aliases.
- **Jobs**: launchd agents labelled `io.github.crewmill.<job>`: `collect`, `watch`, `recycle`, `dashboard`, `cost`, `resets`, `sweep`, `workspace-sweep`, `backup`, `fleet` and `truth`.
  The collect tick moves `app/` and `product/` to their latest commits first.

## Several installations on one Mac

A second installation is a separate factory with its own home, launchd agents, settings, commands and dashboard, for projects that must share nothing with the first.
Name it with `FACTORY_INSTALLATION=<name>` (lower-case letters, digits and single hyphens, at most 24 characters) while running the installers, and every name it owns carries the name:

| What                 | Default installation         | Installation `demo`                                  |
| -------------------- | ---------------------------- | ---------------------------------------------------- |
| Home                 | `~/.local/share/crewmill`    | `~/.local/share/crewmill-demo`                       |
| Settings and secrets | `~/.config/crewmill`         | `~/.config/crewmill-demo` (mode 700, files 600)      |
| launchd agents       | `io.github.crewmill.<job>`   | `io.github.crewmill-demo.<job>`                      |
| Commands             | `crewmill`, `crewmill-task`  | `crewmill-demo`, `crewmill-task-demo`                |
| Dashboard            | port 8796, tailnet port 8791 | the next free ports, written to its `dashboard.json` |

```sh
FACTORY_INSTALLATION=demo FACTORY_PRODUCT_REPO=<checkout> scripts/factory/install.sh
FACTORY_INSTALLATION=demo scripts/factory/dashboard/install.sh
FACTORY_INSTALLATION=demo scripts/factory/install.sh --uninstall   # keeps the home
```

- The installers write the name into each agent's environment and into the commands, so the installation's jobs, sessions and doctor all use its names.
  The default installation's agents and commands are not touched by a named install, and the other way round.
- `crewmill installations` lists this Mac's installations with their dashboard addresses and commands (`--json` for scripts).
  The list is `installations.json` in the default settings folder, which also hands each new installation the lowest free ports.
- An uninstall keeps the installation's ports reserved, because its settings still name them and installing again must find the same ones.
  `crewmill installations unregister <name>` frees them.
- `crewmill --installation <name> <command>...` runs a command through that installation's own `crewmill`, whatever home and settings the current session has (only who is asking and the shared scratch and heavy-slot settings pass through); `default` names the first installation.
- The heavy-test slots and the scratch folder are the Mac's and stay shared.
- Retired jobs belong to the default installation; a named one has none.
  A named installation that had `factory-<name>` and `factory-task-<name>` keeps them as forwarding aliases of `crewmill-<name>` and `crewmill-task-<name>` until its own home's deadline, and only the default installation publishes `crewmill-slots`.

## Several projects in one installation

By default an installation serves the one project whose checkout is `product/` in its home.
An installation can serve several, each as an instance of exactly that kind, so every job, command and test runs for one project at a time.
A registry file, `projects.json` in the installation's home, lists them in priority order.
Without the file nothing is different from what is described above.

```json
{
  "version": 1,
  "maxSessions": 6,
  "projects": [
    { "id": "shop", "repo": "acme/shop", "home": ".", "enabled": true },
    {
      "id": "blog",
      "repo": "acme/blog",
      "home": "projects/blog",
      "enabled": true,
      "maxSessions": 2
    }
  ]
}
```

- **A project's home** (`projects/<id>`, or `.` for the project that was there first) holds what a single-project home holds: `product/`, the event log, the roster, handovers, claims and the per-job state.
  One project never reads another's.
- **The installation's folder** holds what the projects share: `app/` and its updates, the launchd agents, the provider accounts' limits and the subscription usage, and the heavy test slots and scratch folder, which are machine-wide anyway.
- **The jobs** (`collect`, `watch` and `recycle`) run their script once for each enabled project, in priority order, one after another.
  Each run gets that project's `FACTORY_HOME`, `FACTORY_PRODUCT_DIR` and `FACTORY_PROJECT_ID`, and every output line in the job's log starts with `[<project id>]`.
  A project that fails does not stop the ones after it.
- **Priority** is that order.
  An earlier project takes free session capacity first.
  `maxSessions` caps a project's builder sessions, and the registry's `maxSessions` caps all the projects' together, counted by each project's own session team label and builder roles, so a project cannot starve the others and the Mac is not overloaded.
  Two projects of one installation need different `project.team` values, or their builders cannot be told apart; `crewmill project each` says so.
- **Commands** choose their project from `--project <id>`, then the job or session environment, then the repository of the current folder, then the home `FACTORY_HOME` names.
  `crewmill status` without `--project` shows every project, each line starting with its id, and a command that names no project is refused with the list.
  `crewmill-task` chooses the same way, so a builder session of one project writes to that project's log.
- **One desk** serves all the projects.
  A notice to the desk from a project starts with `[<project id>]`.
  Each project's roster has to name the same desk session as its Lead, which `crewmill seat assign` does for a project at a time.
- **One dashboard** serves all the projects: its page is the first project's, with a row of project pills (each with what waits for the owner) to switch, and `/?project=<id>` opens one.
  See [`scripts/factory/dashboard/README.md`](scripts/factory/dashboard/README.md).

```
crewmill project list [--json]
crewmill project add <id> <owner/repo> [--home <path>] [--max-sessions <n>] [--disabled]
crewmill project remove <id>
crewmill project order <id>...
crewmill project enable <id> | disable <id>
crewmill project cap [<id>] <n>|off
crewmill project each -- <command>...
```

The first `add` in an installation that already serves a project must be that project, with `--home .`, so it stays served.
`crewmill project each` is what the jobs use; it is also the way to run any command once per project.

## Change a project's operating settings

The project's default branch supplies the reviewed defaults.
The owner shell or current lead can apply installation-local overrides in one command:

```sh
crewmill config apply --file capacity.json --reason 'Add two builder slots'
```

```json
{
  "addBuilderSeats": [
    {
      "role": "builder-c",
      "row": "Builder C",
      "key": "builderC",
      "label": "web"
    },
    {
      "role": "builder-d",
      "row": "Builder D",
      "key": "builderD",
      "label": "platform"
    }
  ],
  "maxBuilderSessions": 4
}
```

Use `crewmill config show` to inspect the effective settings for the selected project.
With more than one project, use `crewmill --project <id> config show` or select the project by its checkout.
The patch also accepts `maxBuilderSessionsWithoutAccount`, `maxSecondSessions`, `startsPerTick`, `waveOrder`, `startWaves` and `modelRoutes`.
Set one of these task settings to `null` to resume using the repository default.
Model routes list the role's reviewed choices; the order is the tie-break when accounts are within the router's band of each other.
Builder roles can use `sol`, `neon` and `sonnet`.
The desk can use `antigravity-opus`, `opus` and `astra`.
G5 can use `neon`, `opus` and `astra`, and G6 can use `neon` and `opus`.
A project can supply model order defaults under `task.modelRoutes`.
Each application takes effect in the next tick and records the operator, previous and new values, and reason.
The installation's existing project and total session limits still apply.
Keep the settings file with its project's event log when backing up or restoring.
The log's completed audit entry determines whether the latest update took effect.

## How a project plugs in

The project owns one file on its default branch, `.factory/project.yml`, in the format of [`scripts/factory/project.schema.json`](scripts/factory/project.schema.json).
The factory resolves the project checkout's `origin/HEAD`, reads the file from that commit and validates it with the same schema on every start.
Anything missing or invalid stops the project's commands rather than guessing.

The file declares:

- **Repository and workflows**: the repository, base branch, labels, the CI workflows, the review-gates check name and the app that publishes it, and the merge queue bot.
- **Builder seats**: one entry per builder role, with its roster row, key and issue label.
  A new builder is one entry.
- **Reviews**: how G5 and G6 verdict comments look, which paths are exempt from G6 (docs, tests, report-only code) and which Markdown files a script reads and so needs G6.
- **Task rules**: the title prefix, the rules file and area-note index each builder prompt points at, the cap on sessions, wave order, an optional list of waves that can start new sessions, capabilities and the optional verification issue.
- **Usage limits and runner hosts**: the session and weekly percentages and account windows, and the CI hosts and pool labels the watchers know.
- **Staging reset recipes**: the database, the counters the factory may reset and the keys it must never touch.
- **Operations hooks**: the project's own commands, below.

### Project-declared hooks

The factory never imports project code.
It runs the entrypoints the project declares in `ops`, from the reviewed project checkout, passes arguments and reads JSON back.
The hook runner first checks that the checkout is on the reviewed history that supplied the declaration, that its tracked files are clean and that the entrypoint is a regular tracked file matching the reviewed revision.

- `ops.scheduled`: hooks that run on the collect tick, the watch tick or a fixed interval.
  They report landings, host state, nightly dispatch, staging resets and the like.
  The factory validates what they return and owns event storage, issue closing and notice routing.
- `ops.watchProbes`: probes the watch tick runs before it routes alerts.
- `ops.operatorCommands`: named commands an operator runs through the factory, such as `release`, executed in the operator's working directory with the original arguments and standard streams.
- `ops.queueGate`: an optional hook that runs, before queueing, the lanes that otherwise run only in the merge queue; see [Landing](#landing).

A change that needs a new project command or a new output lands in the project first, then in the factory.

### The review-gate check

The project publishes a required check (the review gates) that passes only when the exact head has the G5 verdict and, when its paths need it, the G6 verdict.
The factory reads the same rules from the project file, so its merge job, its status report and the project's check agree.
A product whose review gate distinguishes safe project YAML edits may implement `guarded-config <repo> <base> <head> <yaml-module>` in its existing input script.
The command must compare the exact head to its merge base and return JSON `false` only when the change does not need G6.
The factory retains the regular path rule if the comparison fails or the command is absent.
`crewmill status` shows `carried from <sha>` for an approval the gate confirmed on a later head.

### Example

A project `acme/shop` with builders `backend` and `frontend` would carry, on its default branch:

```yaml
version: 1
product:
  repo: acme/shop
  base: main
builderSeats:
  - { role: backend, row: Backend, key: backend, label: backend }
  - { role: frontend, row: Frontend, key: frontend, label: frontend }
ops:
  scheduled:
    - id: landings
      source: product
      entrypoint: scripts/ops/landings.mjs
      trigger: collect-tick
  watchProbes:
    - id: health
      source: product
      entrypoint: scripts/ops/health.mjs
  operatorCommands:
    release: scripts/ops/release.sh
```

The listing is abridged: the schema lists every required field, and the onboarding pull request below adds a complete file.

## Install

Use the prerequisites from [the quick start](#try-it-on-a-fresh-repository) and set `FACTORY_SOURCE_URL` to the clone URL of this repository.

```
git clone "$FACTORY_SOURCE_URL" crewmill
git clone <the project repository> project-checkout
FACTORY_PRODUCT_REPO="$PWD/project-checkout" crewmill/scripts/factory/install.sh
```

The installer creates the home, a worktree of the project repository as `product/`, the live `app/` link, the `crewmill`, `crewmill-task` and `crewmill-slots` commands and the collect job.
Then run the installer of each further job you want: `dashboard/`, `watch/`, `cost/`, `recycle/`, `resets/`, `sweep/`, `workspace-sweep/` and `backup/` under `scripts/factory/`.
The recycle and resets installers take `off`, `dry` or `on`.
Both install `off`, and `dry` prints what the job would do without starting or changing anything until you switch it on.
`install.sh --uninstall` removes the launchd agents and wrappers and keeps the event log.

### Upgrade

`main` is what runs.
The updater prepares a separate `app-release.*` checkout, installs its dependencies from the lockfile, runs a startup check, and only then switches the `app` symlink.
If preparation or the check fails, the jobs keep running the previous release, and `app-previous` is the rollback.

### Put a project under an installation

`crewmill onboard <owner/repo> --join <installation>` adds a project to an installation that already runs, and `--new --name <name>` gives it an installation of its own.
`crewmill onboard ... --check` says which parts are done, and `crewmill offboard` takes a project out again.
The step-by-step guide is [`docs/onboarding.md`](docs/onboarding.md).

### Onboard a GitHub repository

Run `crewmill init <owner/repo>` with GitHub CLI access to the repository, Git clone and push access, and Paseo with Codex available.
The repository needs an initial commit.
From a development checkout, run `node scripts/factory/factory.ts init <owner/repo>` after installing the factory's dependencies.

The command opens one isolated Paseo session in a scratch checkout and waits for its draft pull request on `factory/onboard`.
A fixed brief asks the session to use the repository's CI, add the project file and agent notes, and put the labels and the review and merge policy in the same pull request.
Review that pull request's CI changes and apply repository settings with the repository's own settings automation or the pull request's administrator checklist.
The pull request stays a draft for review.

The command fetches the pull request's exact commit and validates `.factory/project.yml` with the schema and checks of normal startup.
It reads Git objects and never checks out or runs the pull request's code.
Run it again to revalidate an open draft after edits, or to wait for a session that is still running.
If the session finishes without a pull request, inspect and resume it in Paseo, or archive it before starting a new attempt.

## Refresh product pull requests after a workflow lands

The collect tick tracks changes to `pull_request` workflows on the product's default branch.
Its first pass records the current base.
When a workflow changes, the factory checks which open pull requests into that branch still have an older test merge.
It defers queued pull requests and pending factory queue requests for the same head.
It skips forks and merge-queue drafts.
If a pull request conflicts with the current base, the factory tells its live owner to merge the base and resolve the conflicts.

The factory closes and reopens each clean, stale pull request without pushing to its branch.
GitHub builds a fresh test merge and starts Draft checks on the `reopened` event.
This requires Draft checks to subscribe to that event.
The factory records the close before sending it, so the collector preserves the task claim and the next pass can recover an interrupted reopen.
If a close receipt is lost, the factory verifies the close against the latest GitHub timeline event and its writer before reopening.
The queue lock protects only the local reservation, and the factory refuses new queue requests for the reserved pull request until it restores the open state.
A later ordinary close still releases the claim.

## Landing this repository

The factory's own pull requests land through the factory itself, with no merge queue.
A ruleset on `main` allows only a squash-merged pull request whose `Factory CI result` check from GitHub Actions passed, with no force push, deletion or bypass.
G5 must approve the head with a `### G5 review of #N at <full head sha>` (or `re-review`) comment whose verdict is **APPROVE**, and G5's latest verdict is the one that counts.
G6 must approve the head too, with a `g6-approved <full head sha>` comment, when the pull request changes a security-sensitive file.
That covers any file outside the project configuration’s G6 exemptions and any Markdown a script reads.
The exemptions hold docs and Markdown, the factory's tests, and code that only computes, ranks and reports from the state (`status.ts`, `landings.ts`, the dashboard's model, formats, stylesheet and PNG icons).
A path with a `..` segment always needs G6.
Everything else needs G6, including any new file, until a change to that list (itself G6's) exempts it.
The latest G6 verdict counts, and a `g6-changes <full head sha>` or `g6-withdrawn <full head sha>` comment supersedes an earlier approval.
Reviewers use [`crewmill verdict`](scripts/factory/README.md#post-a-review-verdict) to post these comments.
That covers `.github/`, `scripts/` (with `update.sh`, the release and deploy commands, the slot runner and `owner-keys.json`), the packages and the install and test settings, because `update.sh` runs `main` on the factory Mac with the owner's login.

`crewmill factory-merge` (`scripts/factory/factory-merge.ts`), run by the collect tick, squash-merges a pull request with `--match-head-commit` when all of these hold on its exact head:

- it is open, into `main`, from a branch of this repository, not a draft, and has no `hold` label;
- G5's latest verdict approves the head;
- where the change needs G6 (above), G6's latest verdict approves the head;
- the latest `Factory CI result` from GitHub Actions passed on the head;
- the head contains the current `main` (GitHub's comparison is not behind it).

An approval of an earlier head counts on the head when the pull request's own change is the same at both, each against its merge base with `main`: the same files, and the same patch of each with the hunks' line numbers left out.
A clean merge of `main` leaves it so.
The job refuses an approval when that comparison differs or is incomplete.
G6 carry also requires the trusted project verifier to reproduce each merge and confirm matching file modes.
A missing or failed proof requires a G6 verdict on the current head.
The project's review-gates check applies the same rules.
`crewmill status` shows `carried from <sha>` for approvals confirmed by the merge job or by the project's review-gates check on the current head.
When the gate shows a carried approval, the builder can use that verdict and the overdue review watcher skips that reviewer.
Only comments by the reviewers' login count, and only GitHub Actions' check run counts as CI.
What the job knows of this repository (the reviewers and their comment formats above, which paths need G6, the required check and the app that publishes it, the merge method, the hold label, the reviewers' login) is the project configuration in `.factory/project.yml`, not the job's code.
Anything the job cannot read or verify refuses that pull request, and the log says why.

A pass advances one pull request at a time, oldest first.
For an approved, green pull request behind the current base, it builds a merge commit in an isolated bare scratch repository.
It pushes only a clean merge with a readable local comparison.
When the candidate patch or modes change and the review session queue is enabled, the job records the fresh review requirement before pushing.
After CI passes on that head, the job requests both G5 and G6 itself and requires both to approve that exact head before squash-merging.
It does this even when the builder is closed or missing.
Without the review session queue, it only pushes a clean update whose patch and modes still match the approvals.
The push is a fast-forward to the pull request branch and requires the exact old branch head.
The owner session gets a one-line notice when its branch is updated.
The updated branch gets up to 30 minutes for Factory CI and any fresh reviews before a younger pull request can advance.
A later pass can squash it after checking approvals, CI and the base again on the new head.
It writes branch updates and merges only with `factory-merge.on` in the factory home.
`crewmill factory-merge` without `--write` is a dry pass that prints every open pull request's line and keeps nothing.
The tick's lines are in `collect.log` (`factory-merge:`), each printed when it changes, and `crewmill status` shows the latest.

A pass runs at most every 5 minutes and polls GitHub sparingly: one request for the list of open pull requests, then, for each candidate (at most 10 a pass), its comments, then its CI check runs, then its comparison with `main`, stopping at the first condition that fails.
A pull request waiting for G5 costs no request until it changes (its `updated_at`), or for 30 minutes; an approval is always read afresh.
An approval of an earlier head adds one comparison (two when G5 and G6 approved different earlier heads), and a merge adds a second read of the pull request and the `gh pr merge` itself.
So an hour costs 12 requests for the list, 2 for each pull request waiting for G5, and 2 to 4 a pass (24 to 48 an hour) for each approved one still waiting for CI or for a merge of `main`; a merge costs at most 7 requests and the merge, plus one read to confirm the landing and any issue follow-up requests.
A behind candidate can add a refreshed pull request read and Git requests to fetch its refs, check the base again and push a merge commit.
It skips the pass while less than 40% of the REST quota is left, as the collectors do.

When GitHub fails the merge on its own side (a 5xx, GraphQL's "Something went wrong", a timeout), the pass tries again up to 3 times in all, 15 and then 30 seconds apart.
Before each new try it reads the pull request again: if the failed call merged it after all, that is the merge; if its head moved or it stopped being a candidate, it is not merged.
A refusal of GitHub's own rules (a push since, a conflict, the ruleset) is not tried again in that pass.
When a merge still fails, the owner session named in the pull request is told once per head.
When a conflict, missing review proof, or refused push blocks the approved branch update, the live owner gets the reason, exact head and verified overlapping paths.
If the owner session is closed or missing, the desk gets that notice instead.
The pass reports each distinct refusal once per head.
A green head blocked by the base branch or required approval can also wake the named owner.
The pass skips a missing review when a final request is active or a verdict exists.
The recycle job verifies that a deferred refusal still matches the current pull request before waking its owner.
The replacement's prompt includes the pull request, head and action through the same path as other new pull request activity.
A transient GitHub error is retried by the pass without waking a closed session.

After a successful merge, a standalone `Fixes: <owner>/<project>#N` line (the pattern is the project file's `factory.landing.fixLine`) closes the named project issues with a comment linking the factory pull request and its merge commit.
The next pass retries unfinished follow-up work, and the factory sends the landing notice to the owner session named in the merged pull request.
The task runner keeps that session through the 15-minute revert window, since the factory updates itself from its main.

## Working on the factory

Both jobs in the factory's CI workflow use the runner label set in the repository variable `FACTORY_CI_RUNNER`.
Set it to `crewmill` to use the two dedicated slots described in the project’s runner operations guide under Factory CI slots.
The correctness of the factory CI verdict depends on those slots running one job per container lifetime with fresh writable mounts.
Whenever the variable is set, whatever label it names, each job first verifies that its slot started fresh and fails if not, and it reports the slot's resource use; so the check does not depend on the label's name, and a GitHub-hosted runner is used only with the variable unset.
Factory CI installs dependencies into a fresh pnpm store for each job and disables Actions cache restoration.
If both slots are offline, the required check remains queued until a slot returns.
The result job shares the pool with the test jobs and can wait for an available slot.
Unset the variable to return both jobs to GitHub-hosted `ubuntu-24.04` when hosted Actions budget is available.

The factory starts without importing code from a project checkout.
Its tests and typecheck need no project either: `pnpm test` runs against the example project in [`scripts/factory/example-project/`](scripts/factory/example-project/), a small project that declares every piece the factory reads (settings, a plan, an input command and an operator command).
Before a test run, `scripts/testing/example-project.ts` copies it into the run's temp folder as a Git checkout and names it with `FACTORY_PRODUCT_DIR`, as a real installation names its project checkout.
To change what a test sees of a project, change the example, not the test.

```
pnpm install --frozen-lockfile
pnpm typecheck && pnpm lint && pnpm test
```

The tests that run a real project's own hook code through the factory are the contract suite in [`scripts/factory/contract/`](scripts/factory/contract/README.md).
It needs a project checkout at `product/` (ignored by git), either a clone or a link to one, with its packages installed.
The project pins the files, commands and test dependencies the factory relies on in its own contract test.

```
git clone <the project repository> product
pnpm --dir product install --frozen-lockfile
pnpm test:contract && pnpm typecheck:contract
```

The loader resolves the project checkout's `origin/HEAD` and reads the config from that commit, including when the checkout is detached.
Run `git -C product remote set-head origin --auto` to repair a clone with a missing or stale default-branch pointer.
Factory CI runs the hermetic tests without a project checkout.
Project CI runs the contract suite against its own candidate tree and the factory's main branch.
The installer and collect tick provision the YAML parser and schema validator from the lockfile, and the update bootstrap can fetch the checkouts after a bad configuration lands, so a fix on the project's default branch recovers the installation.
The factory tests reject project literals outside the bootstrap and check that the workflow publishes the configured merge check.
Never make a `product` inside the factory home's `app`: the collect tick stops while one exists.

## Where to read next

- [`docs/onboarding.md`](docs/onboarding.md) is the guide to putting a project under the factory, into an installation that runs or into one of its own.
- [`docs/README.md`](docs/README.md) is the index of the factory's documentation.
- [`scripts/factory/README.md`](scripts/factory/README.md) is the reference: the event log and `crewmill-task`, collectors, reviews, the task runner, the watcher, staging resets, the release command and the sweeps.
- [`scripts/factory/dashboard/README.md`](scripts/factory/dashboard/README.md) covers the dashboard and its passkey access.
- [`docs/notes/README.md`](docs/notes/README.md) holds the operating notes: sessions and recycling, messaging and reviews, capacity and costs, verification, and seat state.

## License

Crewmill is available under the [Apache License, Version 2.0](LICENSE).
Copyright 2026 The Crewmill contributors
See [NOTICE](NOTICE).
See [Contributing](CONTRIBUTING.md) and the [security policy](SECURITY.md).
