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
Fresh sessions balance across the accounts their reviewed routes can use by projected headroom, subject to the session ceilings.
The router prices starts from usage history and accounts for live factory sessions and launches in the current tick when comparing headroom.
An account is refused only for an ended subscription, an active reservation, a real limit error, or current usage at 100% (less `secondSessionMarginPct` for a second session); projected quota never holds a builder back.
When every open account projects over target, the router still starts on the account with the most room and logs it.
For second sessions, `secondSessionMarginPct` (by default 10, overridable via `routingPolicy.secondSessionMarginPct`) lowers the current-usage ceiling below 100% and lowers the ranking target.
`crewmill seat-hours <from> <to>` reports each seat's working, idle and gone hours and the pull requests that landed, for comparing two windows.

### Reviews

Which gates a pull request needs and how many review rounds each gate gets are a project operating setting (`review.policy` in `.factory/project.yml`, overridable via `crewmill config apply` with `reviewPolicy`), not a fixed rule.
A project's policy maps ordered path classes (first match wins) to a list of gates from `review.roles` (from empty to `g5` and `g6`), with a strictest `default` set for unmatched paths and a floor (`review.scriptReadMarkdown` and any `..` path) that no class can lower.
Setting `review.policy.guardedPathsFloor: true` in `.factory/project.yml` also keeps the product's `guarded-paths` hook as a G6 floor on product pull requests, unioning G6 whenever the hook guards a path, errors, or sees an incomplete or 300+-file list, while leaving the factory repository unchanged.
A pull request requires the union of its changed paths' gates, and an empty set lands on green checks alone through the merge job.
When `review.policy` is absent, the default matches the legacy rule: G5 reviews every pull request in [one-review mode](scripts/factory/README.md#one-review-mode), and G6 reviews paths outside `review.exempt`.
The factory starts a fresh reviewer session per request (`crewmill review`), and the reviewer posts a verdict comment for the exact head with `crewmill verdict`.
A verdict covers one head; the factory carries an approval to a later head only when the pull request's own change is identical and a trusted verifier reproduces the merge.
When an approval does not carry, the gate's next review is a delta review of only the change since the head it approved, with the earlier verdict as context, and its verdict approves the new head as any other does ([delta reviews](scripts/factory/README.md#delta-reviews)).
The review is a full one when that change touches a path the policy puts in a risk tier for the gate (`risk` on a class, `defaultRisk` for paths no class matches), script-read Markdown or a `..` path, or when the approved head was rewritten or cannot be compared.
For a product's G6, a path its `guarded-paths` hook guards (under the legacy rule or `guardedPathsFloor`) and a G6 label also give a full review.
`review.policy.delta` turns delta reviews off per gate (for example `delta: { g6: false }`), and `crewmill status` shows each pending review as `delta from <sha>` or `full`.
Each review row records a review tier in shadow mode ([review tiers](scripts/factory/README.md#review-tiers-shadow-mode)): a full review's is judged on the whole pull request, and a delta review's on the delta's own files and lines, so a pull request that changed a limit once keeps no deep tier on every later delta.
A project whose pull requests each add their own declaration file (for example a per-change budget its own checks police) can name those paths with `review.policy.declarationPaths` (glob patterns such as `budgets/changes/*.json`): the tier's limit rule then counts a file there only by the lines it removes, so a new declaration is not a weakened limit, while editing or removing an existing limit line still is.
Without the setting the limit rule is unchanged.
A request that stays queued past `notices.reviewQueuedMin` minutes (default 60) is reported to the lead with why it waits (its gate's slots, the installation's session cap or no account with room) and how long it has waited, once per reason ([a review that stays queued](scripts/factory/README.md#a-review-that-stays-queued)).

### Landing

A project lands its pull requests through a merge queue (Mergify).
The factory asks for the first queue entry when the project's review-gates check and pre-queue checks pass on the exact head, tracks the queue command, reports dequeues and red queue drafts to the owning builder, and starts a reviewed revert when a landing turns the base branch red and its builder has not fixed it.
A project can declare a queue gate (`ops.queueGate`), so that a failure the merge queue would find is found before queueing.
The automatic queue pass runs the hook for a head once its final G5 is requested, beside the reviews, or once it is approved; `crewmill queue` and `crewmill requeue` run it too.
The hook gets the pull request's number, head, branch and a state folder, then its base branch as the last argument (`main`, or a release branch such as `release/25`), starts what is missing and answers one JSON line, `{"state":"passed"|"pending"|"failed","runs":[<run ids>]}`.
On a `pending` result, the hook may add `"waiting":"capacity"|"running"|"fault"` to say whether the head is queued for a free remote place, running proofs or hitting a gate fault; any other value, or `waiting` on a non-`pending` result, is refused as invalid.
When `"waiting":"fault"` is returned, the hook may also include `"reason"` as a lowercase slug of up to 64 characters (`[a-z][a-z0-9_-]{0,63}`, such as `"no-online-runner"`); any other value, or `reason` on any other state or wait kind, is refused as invalid.
It is asked about a head on every pass, so it must cost little once its runs have started.
A head the automatic pass ran the hook for, once pushed over or closed with its pull request, is passed again with a fifth argument, `stop`, before the base, and the hook cancels its runs; the factory repeats that call until it succeeds, also while the gate is off.
The factory makes one hook call at a time, stops one after 90 seconds, and calls no more in a pass once its calls have held it for three minutes.
When a call has failed in five automatic passes in a row, it tells the lead once, with the last error, which is a fixed text such as `exit 1`.
What the hook writes on stderr reaches no notice: the factory's log keeps only the HTTP statuses and quota errors in it, such as `HTTP 502` or `rate limit`, so a failing read of GitHub says what GitHub answered.
This alert, and the one about the gate being turned off, are sent again on every pass until the lead has them.
Only an approved head that answered `passed` is queued, the owning builder is told once about a `failed` head with links to those runs, and any other answer leaves the pull request out of the queue.
The factory records the minutes from a head's last approval to its queue request in `queue-waits.json`, along with any intervals spent running proofs (`excluded`) or waiting on capacity (`capacity`).
The median omits minutes that fall within a recorded Actions budget, artifact quota, or remote-test line outage, time a proof spent running (`waiting: "running"`), and time queued for capacity (`waiting: "capacity"`) up to `queueGate.maxCapacityWaitMinutes` (120 by default).
Once a head's capacity wait passes `queueGate.maxCapacityWaitMinutes`, further capacity wait counts against `queueGate.waitLimitMinutes` like any other wait.
Gate faults (hook errors, timeouts, invalid results, pass-budget skips, `waiting: "fault"` with an optional reason, or unclassified `pending` waits) count toward the trip at once.
`crewmill status` prints a `Queue gate:` line per project showing whether the gate is on or off and what pending heads are waiting on (gate fault with any reason, unclassified gate wait, capacity with head count and longest wait first plus any head past the capacity bound, or running proofs).
The gate reads both the project event log and the watch's open and recently resolved incidents in `actions-budget.json` (overlapping windows are clipped once), and the watch publishes and resolves automatic `incident:actions-budget-quota-*` records in the project event log as `collector:actions-budget`.
Manual outage records are project incidents with a slug starting with `actions-budget-quota` or `remote-test-line`, followed by a hyphen and a unique suffix for each occurrence.
The CLI and fold restrict manual queue-gate outage writes to the desk role matching the live roster session (guarding against accidental writes from other seats, under the same local-user boundary as `crewmill config`), while `collector:actions-budget` may publish or resolve `actions-budget-quota*` incidents only.
Record its start with `crewmill-task incident <slug> --severity ci --summary <summary> --detected <utc>` and its end with `crewmill-task incident <slug> --state resolved --resolved <utc>`.
Outage events from any other role or collector are refused on write and ignored on replay, while non-outage incidents remain open to roster agents and never affect queue wait accounting.
An open incident counts through the current pass.
When the median of the last day, over at least 10 heads, exceeds `queueGate.waitLimitMinutes` (15 by default), the factory creates `queue-gate.off` and alerts the lead with the affected heads and how to finish their proofs manually.
While that file is in the factory home, made by the factory or with `touch`, everything queues without the gate.
Removing the file turns the gate on again, and the waits from before the factory turned it off do not count against it.

The factory's own repository lands through its merge job, which admits pull requests to Mergify's queue itself, as [Landing this repository](#landing-this-repository) describes.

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
An installation can serve several, each as an instance of exactly that kind, so each job pass, command and test uses one project's settings and state.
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
- **The jobs** (`collect`, `watch` and `recycle`) run their script for each enabled project.
  Watch and recycle run one project after another, in priority order.
  Collect prepares each project and probes watch health in that order, runs the project-local work for up to two at a time, then runs factory merge and task closing in priority order.
  Heavy collection and its finish passes start at least 400 seconds apart across the installation, with a longer interval after a tick that exceeds the projected budget of 1,600 direct GitHub commands per hour.
  Preparation runs on every scheduled tick.
  Each run gets that project's `FACTORY_HOME`, `FACTORY_PRODUCT_DIR` and `FACTORY_PROJECT_ID`, and every output line in the job's log starts with `[<project id>]`.
  A project that fails does not stop the ones after it.
- **Priority** is that order.
  An earlier project takes free session capacity first.
  `maxSessions` caps a project's builder sessions, and the registry's `maxSessions` caps all the projects' builder and fresh review sessions together, counted by each project's own session team label, builder roles and review roles, so a project cannot starve the others and the Mac is not overloaded.
  Two projects of one installation need different `project.team` values, or their builders cannot be told apart; `crewmill project each` says so.
- **Commands** choose their project from `--project <id>`, then the job or session environment (`FACTORY_PROJECT_ID`), then the caller's seated session (`PASEO_AGENT_ID` in a single project's roster or active review sessions), then the repository of the current folder, then the home `FACTORY_HOME` names.
  From a seated session, `crewmill status` shows that seat's project; from the owner shell without `--project`, `crewmill status` shows every project, each line starting with its id, and any other command that names no project is refused with the list.
  `crewmill-task` chooses the same way, so a builder session of one project writes to that project's log.
- **Each project has its own desk.**
  From the owner shell, use `crewmill --project <id> seat assign lead <session>` to seat a Lead with that project's team label.
  For a new project with no legacy program, run `crewmill --project <id> seat init` once from the owner shell or that Lead session to initialize its private seat state before recycling runs; an existing `seat-state.json` is never overwritten.
  The project's desk receives its notices and owner answers, and its replacement starts in the same project.
  A desk notice in a shared installation starts with `[<project id>]`.
  If an older installation copied one Lead into several rosters, seat a Lead from each affected project's team to resume its desk delivery and replacement.
- **One dashboard** serves all the projects: its page is the first project's, with a row of project pills (each with what waits for the owner) to switch, and `/?project=<id>` opens one.
  See [`scripts/factory/dashboard/README.md`](scripts/factory/dashboard/README.md).

See the [command reference](scripts/factory/README.md#command-reference) for the project commands.

The first `add` in an installation that already serves a project must be that project, with `--home .`, so it stays served.
`crewmill project each` is what the watch and recycle jobs use; it is also the way to run any command once per project in priority order.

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
The patch also accepts `maxSecondSessions`, `startsPerTick`, `waveOrder`, `startWaves`, `urgentFastStart` and `modelRoutes`.
Set one of these task settings to `null` to resume using the repository default.
`urgentFastStart` (default `true`, also configurable under `task.urgentFastStart` in `.factory/project.yml`) controls whether a free builder seat starts a ready urgent (`train-priority` or `release-critical`) issue in one tick instead of waiting for two-tick agreement.
The patch also accepts `"watchRoutes"` to override the target (`to`: `lead`, `platform`, `log`, `owner`, `agent` or `reviewer`), repeat interval (`everyMin`: integer minutes from 1 to 525600, or `null` to never repeat while the state stays unchanged) and `once` flag for any of the factory's own watch kinds (also configurable under `watch.routes` in `.factory/project.yml`).
Set an individual kind under `watchRoutes` to `null` to restore its default, or set `"watchRoutes": null` to restore all watch route defaults.
The patch also accepts `"reviewPolicy"` to replace `review.policy` whole for the selected project: `maxRounds` (integer 1 to 99 rounds per gate on one PR, or `null` for no limit), `default` (strictest list of gate keys from `review.roles`), ordered `classes` (`name`, `paths`, `gates` and optional `risk`; first match wins), the optional `delta` switch per gate and `defaultRisk` list for delta reviews, and the optional `declarationPaths` globs for the review tier's limit rule.
`review.policy.guardedPathsFloor` can be set only in `.factory/project.yml`; `crewmill config apply` rejects it in `"reviewPolicy"` patches and preserves the repository setting when another `"reviewPolicy"` override is applied.
Set `"reviewPolicy": null` to restore the repository's `review.policy` (or the legacy `review.exempt` default when absent).
The patch also accepts `"queueGate": { "waitLimitMinutes": 60, "maxCapacityWaitMinutes": 90 }` to override the queue gate's wait limit or capacity-wait excuse bound for the selected project.
Set an individual `queueGate` field to `null` to restore its default, or set `"queueGate": null` to restore all queue gate defaults.
The patch also accepts `"mainSafety": { "dueMinutes": 30, "dueLandings": 5, "revert": true }` to override the post-merge main safety-net cadence and automatic revert switch for the selected project.
Set an individual `mainSafety` field to `null` to restore its default, or set `"mainSafety": null` to restore all main safety-net defaults.
A project can also supply defaults under `mainSafety` in `.factory/project.yml`.
The patch also accepts `"notices"` for the lead-notice settings a project can also supply under `notices` in `.factory/project.yml`, such as `"reviewQueuedMin"`, the minutes a review request may stay queued before the lead is told why (an integer from 0 to 1440, default 60, where 0 turns the notice off).
Set an individual `notices` field to `null` to restore its default, or set `"notices": null` to restore all notice defaults.
The patch also accepts `"reviewSessions"` to override the per-role review session limit (default 6 per role), with `"maxPerRole"` for the shared limit and optional `"g5"` and `"g6"` overrides (each an integer from 1 to 99, for example `{"reviewSessions":{"g5":10,"g6":8}}`).
A per-role limit (`g5` or `g6`) takes precedence over `maxPerRole`, whether it comes from `.factory/project.yml` or `crewmill config apply`.
Set an individual `reviewSessions` field to `null` to restore its default, or set `"reviewSessions": null` to restore all review session defaults.
A project can also supply defaults under `review.sessions` in `.factory/project.yml`.
The patch also accepts `"local"` for the details that tie a project to one installation, which its project file may leave out (`local-settings.ts`): `paseoProjectId`, `paseoWorktrees` (relative to the home folder) and `memoryDir` (relative to the home folder).
When neither sets one, the factory takes the one Paseo project whose folder is `product.checkout`, the one folder under `product.paseoWorktreeRoot` that Paseo lists the project's worktree workspaces in, and Claude Code's memory folder for the checkout; with no single Paseo match, no session starts and the workspace sweep removes no Paseo worktree.
Set an individual `local` field to `null` to restore the project file's value or the derived one.
The installation's total session cap (`maxSessions` in `projects.json`) counts fresh review sessions alongside builders and serializes capped fresh builder and review starts across jobs and sibling projects through `installation-launch.lock` and a short-lived `installation-launches.json` record in the installation root, so raising a per-role review limit or racing at the final slot cannot exceed the installation cap (in-place replacements of existing sessions start their successor before archiving the predecessor and are outside this lock).
Builders reserve room for queued reviews and at least one review slot when review sessions are enabled, and one review may still start if builders already fill the cap with no review running.
Model routes list the role's reviewed choices; the order is the tie-break when accounts are within the router's band of each other.
Builder roles can use `sol`, `neon` and `sonnet`.
The desk can use `antigravity-opus`, `opus` and `astra`.
G5 can use `neon`, `opus` and `astra`, and G6 can use `neon` and `opus`.
A project can supply model order defaults under `task.modelRoutes`.
The `routingPolicy` object accepts these operating settings:

| Field                    | Default                                           | Effect                                                                                                                                                                                                                                   |
| ------------------------ | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `targetPct`              | Project's `usage.weeklyPct` (90)                  | Weekly quota target used for ranking and balancing; overrides `usage.weeklyPct` when set without holding starts back on projected quota.                                                                                                 |
| `secondSessionMarginPct` | Project's `usage.secondSessionMarginPct`, or `10` | Percentage points kept below 100% current usage and below `targetPct` when routing a seat's second session. Set to `0` to match first sessions.                                                                                          |
| `preferred`              | `["claude", "antigravity-claude"]`                | Accounts picked first while within target.                                                                                                                                                                                               |
| `bandPct`                | 10                                                | Headroom difference in points that breaks ties or justifies a switch after dwell.                                                                                                                                                        |
| `dwellMinutes`           | 60                                                | Minimum time to hold a choice while it can still take the start.                                                                                                                                                                         |
| `boostHours`             | 48                                                | Time before reset or subscription expiry when the router prioritizes accounts with spare quota. Set to 0 to turn the boost off.                                                                                                          |
| `reserved`               | Project's `usage.reserved`, or `{}`               | Map of account IDs to project routing role labels, including gates. Set to `{}` to clear reservations.                                                                                                                                   |
| `builderLastResort`      | `[]`                                              | Accounts a builder starts on only when every other account in its route is ruled out by a hard rule (a limit error, 100% use, an ended subscription or a reservation); over target does not count. G5, G6 and the desk are not affected. |

`crewmill config show` also prints `routingTarget` with the effective `targetPct` and its `source` (`operating.routingPolicy.targetPct`, `project.usage.routingPolicy.targetPct`, or `project.usage.weeklyPct`).

Apply only the fields you need, such as `{"routingPolicy":{"targetPct":80}}`.
When supplied, the `reserved` map replaces the entire previous map.
An account reserved for a gate stays reserved while that gate is enabled.
The reviewed route rules continue to apply, including the restriction against G6 on Codex.
Set an individual policy field to `null` to restore its default, or set `routingPolicy` to `null` to restore all routing defaults.
Long dwell values can keep a gate or desk on an over-target account until a hard limit forces a change.
Before renaming a gate or removing an account, clear or update any local routing policy that names it while the old project configuration is still installed.
An invalid persisted override fails config loading, including for config apply. Restore the compatible project configuration before changing the override.

Remove the deprecated `task.maxBuilderSessionsWithoutAccount` from project configuration.
If a prior operating override still contains it, apply `{"maxBuilderSessionsWithoutAccount":null}` to clear it.
`config show` reports either deprecated setting in its JSON warnings.

Each application writes its audit record and promotes the new settings immediately (so back-to-back applies before a tick both hold while an aborted write without an audit record is never activated), takes effect in the next tick and records the operator, previous and new values, and reason.
The installation's existing project and total session limits still apply.
Keep the settings file with its project's event log when backing up or restoring.
The log's completed audit entry determines whether the latest update took effect.

## How a project plugs in

The project owns one file on its default branch, `.factory/project.yml`, in the format of [`scripts/factory/project.schema.json`](scripts/factory/project.schema.json).
The factory resolves the project checkout's `origin/HEAD`, reads the file from that commit and validates it with the same schema on every start.
Anything missing or invalid stops the project's commands rather than guessing.
A field the installed factory version does not know is left out with one warning line per job tick, since the project's default branch can carry a field before the installation runs the version that adds it; checking the file with `project-cli.ts validate` or `crewmill init` rejects one ([landing a new project field](docs/notes/maintenance.md#land-a-new-project-field-in-two-steps)).

The file declares:

- **Repository and workflows**: the repository, base branch, labels, the CI workflows, the review-gates check name and the app that publishes it, and the merge queue bot.
- **Builder seats**: one entry per builder role, with its roster row, key and issue label.
  A new builder is one entry.
- **Reviews**: how G5 and G6 verdict comments look, which paths are exempt from G6 (docs, tests, report-only code) and which Markdown files a script reads and so needs G6.
- **Task rules**: the title prefix, the rules file and area-note index each builder prompt points at, the cap on sessions, wave order, an optional list of waves that can start new sessions, capabilities and the optional verification issue.
- **Usage limits and runner hosts**: the session and weekly percentages and account windows, and the CI hosts and pool labels the watchers know.
- **Staging reset recipes**: the database, the counters the factory may reset and the keys it must never touch.
- **CI job and step names** (`product.ci`): the jobs that only report others, the jobs whose end says nothing, the steps of a cancelled merge-queue attempt that only propagate their producers, the jobs and steps the safety net reads a queue run's lanes from, the job and step whose log lists a full run's failing specs, and the extra inputs of its full-run dispatch.
  The factory's code names no job or step of a project's CI; each field is optional, and its description in the schema says what the factory does without it.
- **Operations hooks**: the project's own commands, below.

Projects without deployments can omit `product.health`, `product.databases`, `product.workflows.staging`, `product.workflows.productionSmoke` and `resetRecipes`.
Declare the health endpoints and deployment workflows the dashboard should check.

### Project-declared hooks

The factory never imports project code.
It runs the entrypoints the project declares in `ops`, from the reviewed project checkout, passes arguments and reads JSON back.
The hook runner first checks that the checkout is on the reviewed history that supplied the declaration, that its tracked files are clean and that the entrypoint is a regular tracked file matching the reviewed revision.

- `ops.scheduled`: hooks that run on the collect tick, the watch tick or a fixed interval.
  They report landings, host state, nightly dispatch, staging resets and the like.
  The factory validates what they return and owns event storage, issue closing and notice routing.
- `ops.watchProbes`: probes the watch tick runs before it routes alerts.
  An undeclared probe has nothing to observe and does not report a failure.
  Without `push-and-nightly`, the watch checks push runs of `product.workflows.ci` on the configured base branch and reports failures since the latest green run.
  The project can declare the hook for nightly checks and additional evidence.
  A probe may also declare its own alerts under `alerts`, each with a `kind` (not starting `hw-`, which the hardware probe uses), a route `to` (`lead`, `platform` or `log`), a repeat interval `everyMin` and optionally `once: true`.
  The probes the factory runs by name with arguments of their own (`actions`, `deploys-and-health`, `fleet-readiness`, `hardware`, `merge-freeze`, `mergify-bypass`, `mergify-queue`, `push-and-nightly`, `release-freeze`) cannot declare alerts.
  The `actions` probe runs on every collect tick and prints `{"calls": <n>, "observations": [...]}`; each observation's subject must be `gate:<run>`, `smoke:production` or `landing:health`, and any other subject discards the whole answer.
  `landing:health` reports the product's landing job: `{"subject": "landing:health", "state": "ok" | "failed", "fields": {"reason": "<token>", "run": "<run id>", "since": "<ISO time>"}}`, where the reason is a short lowercase token such as `history-unreadable` or `no-deploy-7h`, the run is digits and `since` is when the failure began.
  The factory keeps only fields that match those forms (a `since` must name a real calendar time), drops any other field, drops an observation whose state is neither `ok` nor `failed`, and counts only the last `landing:health` in one answer.
  It stores the reason as `landing_reason` and `since` as `failing_since`, fields only a collector may write, so no agent can change the notice or its age.
  While it is `failed`, the watch sends the lead `ACTION landing-health-red landing:health <reason> <minutes>`, once per reason, until the probe reports `ok`.
  A probe that cannot tell whether the landing job is healthy must leave `landing:health` out rather than guess, so the last report stands.
  The watch runs each declaring probe on every pass with the factory home and the time as arguments, at most 30 seconds each and 60 seconds for all of them together, and routes its lines like the factory's own.
  A `platform` alert goes to the Platform session, or to the lead as an INCIDENT line when no Platform session is live.
  Each line must read `ACTION <kind> <noun>:<id> <word> <count>`, optionally followed by `: ` and at most 12 comma-separated names, for a kind the probe declared.
  Any other line, a failed run or a nonzero exit discards the probe's whole output, keeps its alerts' send times and fails the watch with `Declared watch probe <id> failed: <reason>`.
  The grammar bounds the characters and the length of each part, not its meaning: a word or a name can still read as an instruction, so a probe must not copy outside text, such as an item's title or a branch name, into its lines.
  A kind declared twice refuses the project file.
  A declared kind that is one of the factory's own fails its probe on every pass, unrun, so a factory upgrade that adds a kind cannot stop the project file from loading and cannot silence the alert either.
- `ops.operatorCommands`: named commands an operator runs through the factory, such as `release`, executed in the operator's working directory with the original arguments and standard streams.
- `ops.queueGate`: an optional hook that runs, before queueing, the lanes that otherwise run only in the merge queue; see [Landing](#landing).
- `ops.testAreas`: an optional `test-areas` hook that maps failing test files, unread jobs and issue labels to areas for main-health start pauses.
  See the [test areas contract](scripts/factory/contract/README.md#test-areas-v1).
- `ops.fullRunReport`: an optional `full-run-report` hook that prints a full run's per-test report from the project's own storage, given the run ID; main health reads the run's artifact only when it fails, and says `report unreadable` when neither gives one.
  See the [full run report contract](scripts/factory/contract/README.md#full-run-report-v1) and [main health](scripts/factory/README.md#main-health-stop-the-line).

A change that requires a new project command or output lands in the project first, then in the factory.
An optional output can be introduced by the factory before a project starts publishing it.

### Project-published fleet spend

A project can declare `ops.fleetSpendReport: fleet/spend.json` in `.factory/project.yml` to report its AWS spot fleet spend.
The project's fleet controller owns the prices, accounting rules and cap, and atomically replaces the versioned JSON report under that project's `FACTORY_HOME`.
The factory reads the report for `crewmill status`, the daily cost snapshot, `crewmill cost day` and `crewmill cost week`, and shows the publisher's as-of time with each reported UTC day.
The file is optional, including for older project settings.
A missing declaration, file or day displays `not published`, and an invalid file displays `report unreadable`.
Both are ordinary report diagnostics and generate no alert.
See the [contract suite](scripts/factory/contract/README.md#published-fleet-spend-v1) for the file format and publishing rules.

### Requested checks

A project whose heavy pre-review checks should run only when the builder asks for them declares `checks.request` in `.factory/project.yml`.
Without it every check runs on every push, as before.

```yaml
checks:
  request:
    kind: label # or dispatch, with workflow: <file> in place of label
    label: run-heavy-checks
    checks: [Heavy suite] # the check runs a request starts
    alsoRequired: [Draft checks] # cheap-stage checks that must still run on the requested head
    graceSeconds: 120 # how long those may take to appear (default 120)
```

The session that owns the pull request (its builder, or a lead on its own pull request) runs `crewmill-task request-checks pr:<N>` once per review round, after its local checks, with everything committed and pushed.
With `kind: label` the command removes the label if it is on and adds it again, so each new head gets a `labeled` event; the project's workflow runs the heavy jobs only on that event for that label, and a `synchronize` runs only the cheap stage.
With `kind: dispatch` it dispatches the named workflow on the head branch with the inputs `sha` and `pr`.
The command records the head it asked for in the factory's state and refuses a head already requested, unless a check never ran on it past the grace, when it asks again.
It then waits up to `graceSeconds` for every `alsoRequired` and requested check to have a run on that head (a skipped or cancelled run does not count), and says which are missing if one never runs, or that it could not read them.
A requested check with no run yet counts as running while the run holding the `alsoRequired` check (its newest run that counts) is still pending: on GitHub Actions a final gate job with `needs:` gets its check run only once its upstream jobs finish, so the command confirms such a request by the `alsoRequired` check.
Once that run completed, a requested check that never appeared is missing, whatever other run on the head is still pending.

The factory reads how the requested checks stand from the check rollup it already reads for the pull request, with no extra request per tick: a requested head is read again with the existing batched refresh until its requested checks pass, and any head while they are pending, since a check run created or finished later moves no timestamp.

Until the head has a request and every check in `checks` passed, no review is queued for it: the factory queues none, and `crewmill review` refuses a builder's request, naming what the head waits on (the lead may still ask, and is told).
A head on which every check in `checks` passed and no `alsoRequired` check is missing needs no request of its own: a clean merge of the base branch that reuses a green result is not sent back for one.
A green ready head with no request is its owner's next step, not a wait on CI: `crewmill status` shows `checks not requested`, and the owner is nudged once per head after the hand-off wait for a CHANGES verdict (30 minutes, 15 for a priority pull request); a draft is not nudged while its builder works.
The check notice of a head waits for the same result: on a workflow whose push run and requested run report through one gate job, the push run's green is not the head's green ([factory reference](scripts/factory/README.md#wait-for-the-pull-request-checks)).
A requested head an `alsoRequired` or requested check never ran on past the grace is a stall: `crewmill status` shows `required checks missing on head` and the owner is told once.
Neither notice goes to the lead, and one whose owner is not live waits until it is.

### The review-gate check

The project publishes a required check (the review gates) that passes only when the exact head has the G5 verdict and, when its paths need it, the G6 verdict.
The factory reads the same rules from the project file, so its merge job, its status report and the project's check agree.
A product whose review gate distinguishes safe project YAML edits may implement `guarded-config <repo> <base> <head> <yaml-module>` in its existing input script.
The command must compare the exact head to its merge base and return JSON `false` only when the change does not need G6.
Under an explicit `review.policy`, a single-file `.factory/project.yml` edit targeting the default base branch that `guarded-config` returns `false` for drops G6 and requires G5 when `g5` is in `review.policy.default`.
When the product's review-gate App has completed on that exact pull request and head with a passing `review-free: <classes>` summary and neither G6 labels nor objecting verdicts apply, the factory treats the head as needing no review gates.
The factory retains the regular path rule if the comparison fails, the check run is absent or superseded, or the command is absent.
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
For a new installation with no legacy program, initialize its private seat state once with `crewmill seat init` before turning recycling on.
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

The factory's own pull requests land through the factory itself: its merge job decides which head may land, and either merges it or, while the merge queue is on, admits it to Mergify's queue ([The merge queue](#the-merge-queue)).
A ruleset on `main` allows only a squash-merged pull request whose `Factory CI result` check from GitHub Actions passed, with no force push, deletion or bypass.
Which review gates a pull request needs and how many consecutive `CHANGES` rounds each gate allows are governed by the project's review policy setting (`review.policy` in `.factory/project.yml`, overridable via `crewmill config apply` with `reviewPolicy`), not a fixed rule.
A pull request needs the union of the gates its changed paths match (first matching class wins, unmatched paths use `default`), and `review.scriptReadMarkdown` plus any path with a `..` segment always require `default`, which must include every gate used by any class.
Unknown gate names outside `review.roles` are a configuration error and stop the merge job from landing.
When `review.policy` is absent, it defaults to `review.exempt` as a class with `[g5]`, `default: [g5, g6]` and `maxRounds: null`.
When the policy requires G5, G5 approves the exact head with a `### G5 review of #N at <full head sha>` (or `re-review`) comment whose verdict is **APPROVE**, and G5's latest verdict counts.
When the policy requires G6, G6 approves the exact head with a `g6-approved <full head sha>` comment, and a `g6-changes <full head sha>` or `g6-withdrawn <full head sha>` comment supersedes an earlier approval.
When the policy requires no gates for a pull request's changed paths, it lands on green `Factory CI result` alone through the merge job and Mergify admission.
Reviewers use [`crewmill verdict`](scripts/factory/README.md#post-a-review-verdict) to post these comments.

`crewmill factory-merge` (`scripts/factory/factory-merge.ts`), run by the collect tick, admits a pull request when all of these hold on its exact head, and with the merge queue off squash-merges it with `--match-head-commit`:

- it is open, into `main`, from a branch of this repository, not a draft, and has no `hold` label;
- every gate the active review policy requires for its changed paths (or `default` if the file list is empty or truncated) has a latest verdict that approves the head;
- the latest `Factory CI result` from GitHub Actions passed on the head;
- with the merge queue off, the head contains the current `main` (GitHub's comparison is not behind it).

An approval of an earlier head counts on the head when the pull request's own change is the same at both, each against its merge base with `main`: the same files, and the same patch of each with the hunks' line numbers left out.
A clean merge of `main` leaves it so.
The job refuses an approval when that comparison differs or is incomplete.
G6 carry also requires the factory's clean-merge verifier (`scripts/factory/review-clean-merge.ts`) to reproduce each merge and confirm matching file modes.
A missing or failed proof requires a G6 verdict on the current head.
The project's review-gates check applies the same rules.
`crewmill status` shows `carried from <sha>` for approvals confirmed by the merge job or by the project's review-gates check on the current head.
When the gate shows a carried approval, the builder can use that verdict and the overdue review watcher skips that reviewer.
Only comments by the reviewers' login count, and only GitHub Actions' check run counts as CI.
What the job knows of this repository (the reviewers and their comment formats above, which paths need G6, the required check and the app that publishes it, the merge method, the hold label, the reviewers' login) is the project configuration in `.factory/project.yml`, not the job's code.
Anything the job cannot read or verify refuses that pull request, and the log says why.

A pass judges open pull requests oldest first and merges at most one per pass.
An approved, green pull request that already contains the current base merges even while another pull request's branch update is pending, so a pending branch update only blocks itself.
When no pull request merges in a pass, the job updates approved, green pull requests behind the current base, oldest first, keeping at most `factory.branchUpdatesInFlight` (default 2) branch updates in flight at once and never more than the online CI slots allow (from `FACTORY_CI_RUNNER` and `actions/runners`, or `factory.ciSlots`).
For each behind candidate, it builds a merge commit in an isolated bare scratch repository and never updates a pull request whose merge of the base conflicts.
It pushes only a clean merge with a readable local comparison.
When the candidate patch or modes change and the review session queue is enabled, the job records the fresh review requirement before pushing.
After CI passes on that head, the job requests both G5 and G6 itself and requires both to approve that exact head before squash-merging.
It does this even when the builder is closed or missing.
Without the review session queue, it only pushes a clean update whose patch and modes still match the approvals.
The push is a fast-forward to the pull request branch and requires the exact old branch head.
The owner session gets a one-line notice when its branch is updated.
Each updated branch holds its in-flight slot for up to 30 minutes while Factory CI is pending, and releases the slot as soon as CI completes, the head moves, or the pull request leaves eligibility.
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

### The merge queue

While the repository variable `FACTORY_MERGE_QUEUE` is `mergify` (`factory.mergeQueue` in `.factory/project.yml`), the merge job lands nothing itself and updates no branch.
It is not the product merge-queue variable `MERGE_QUEUE`, which would also start the product's Mergify passes, and this repository has none of the hooks they need.
Where it would have merged an admitted head, it posts a bare `@mergifyio queue` comment instead, in the same pass for every admitted pull request.
The head no longer has to contain the current `main`, so approvals stay valid while `main` moves, and only a real conflict needs the builder's merge of `main` and a review of it: the job reads GitHub's mergeability before admitting and tells the owner when the merge would conflict (or the desk when there is no live owner).
Mergify (`.mergify.yml`) tests the head on top of `main` and the pull requests ahead of it in a draft pull request, runs Factory CI there and squash-merges it.
A queue rule admits only a ready pull request into `main` without `hold` whose `Factory CI result` from GitHub Actions and `Review gates` from the review-gates app passed ([The review-gates check](#the-review-gates-check-of-this-repository)); it puts up to two pull requests in one draft, runs up to three drafts at once, gives a draft 60 minutes, and restarts the drafts when anything else lands on `main`.
A pull request that is first in the queue and already contains `main` merges on its own checks, with no second run.

Each later pass follows every head it admitted:

- Mergify labelling the pull request `queued` at or after the command (`issues/N/events`) is the answer; the owner is told once that the pull request is queued, and that a push or a description edit would take it out.
- A command that has no answer after 5 minutes tells the lead once and schedules one retry through full re-admission (so a `hold`, red CI or a moved head keeps it out).
- A dequeue (Mergify's status comment says the entry left) is told to the owner with Mergify's reason, or to the lead when the owner has no live session, and the lead gets an `INCIDENT` on a second dequeue of the same pull request.
  The job does not queue that head again: the owner pushes a fix, or for a conflict or a failure filed as flaky merges `main` and pushes, and the new head is admitted once its CI passes and its approvals carry or are given again.
  The lead can queue the same head again by hand for a flake (`@mergifyio requeue`), and the job then follows it as its own.
- A push takes the pull request out of the queue, and its new head starts afresh.
- A landing through Mergify (whether the job admitted it, adopted it or Mergify merged it before a pass saw it, with the switch on or off) gets the same follow-up as a merge of the job's own: the issues its `Fixes:` lines name are closed and the owner gets the landing notice.

Only the merge job queues this repository's pull requests.
A pull request in the queue that the job did not admit (or whose head moved after admission) is judged by the same rules: one that meets them on its admitted head is adopted, and one that does not (no approval of its head, a head pushed after admission, or a verdict withdrawn while queued) is taken out with `@mergifyio dequeue`.
For a head the job admitted whose verdict was withdrawn, the owner is told why; for one somebody else queued or whose head moved after admission, the lead gets an `INCIDENT`.
Each pass also reads the 20 most recently updated closed pull requests, and a landing on `main` since the queue was switched on whose head the job did not admit, by Mergify or by hand, is an `INCIDENT` for the lead.
Every session has the owner's login, so it could post the queue command or merge by hand, as it could post a verdict; the rules forbid all three.
A forged queue command waits outside the queue until `Review gates` passes, so it cannot land a head the gates, fold-in holds and fork rules refuse; merging by hand and forging a verdict stay detection only.

### The review-gates check of this repository

`Review gates` is a check that only the factory's review-gates app publishes (`factory.gateCheck` in `.factory/project.yml`), and Mergify's queue rules require it (design: [`docs/plans/review-gates-check.md`](docs/plans/review-gates-check.md), issue 5).
The workflow `.github/workflows/review-gates.yml` publishes it, and only from `main`: the app's key is the secret `REVIEW_GATES_APP_KEY` of the `review-gates` environment, whose deployment branches are `main` alone and which administrators may not bypass, so no branch's workflow reaches it.
The app has checks write and nothing else, no client secret, no device flow and no user authorization, so no user access token of it exists.

A pull request's new head, a new title, body or base, a comment of the reviewers' login (a verdict, a withdrawal, a fold-in release or a fork link) and a dispatch from the merge job each start a run.
Its `judge` job holds no secret and reads only: it checks out the tip of `main` (never the pull request's head and never the run's own commit, so a re-run judges with today's code), installs with no package scripts, and runs `scripts/factory/review-gates-check.ts`, which reads the pull request, its comments and its change afresh from the API.
The check passes when the merge job's own rules hold on the head: every gate the committed review policy needs approves it or carries to it (`judgeGates`, which the merge job calls too), no approval's fold-ins are pending, a fork meets the fork rules, and the queue is on and not frozen.
Its `publish` job holds the key, runs only the dependency-free `scripts/ci/review-gates-publish.ts` from a sparse checkout of `main`, refuses an answer judged by any commit but `main`'s tip, mints an installation token scoped to this repository and checks write, creates the check with the pull request's number as `external_id`, and revokes the token.
The queue's own drafts are not judged, and the check is in no `merge_conditions`, which Mergify reads on the draft.

While the queue is on, the merge job posts the queue command only on a head whose latest `Review gates` from the app passed, and dispatches the workflow for a head it would admit whose check is missing or failing, once per head every 15 minutes.
The first pass that sees a freeze, or the queue switched off, dispatches the workflow for every open pull request whose check passed, so it fails until the queue is open again.
Each pass with the queue on reads the `review-gates` environment and the rulesets of `main` (four requests), and queues nothing while the environment admits anything but exactly `main`, lets administrators bypass it, or no active ruleset on `main` keeps its pull-request rule and `Factory CI result` with no bypass actor; the lead gets an `INCIDENT` once per change, and the response is to put the setting back and rotate the app's key.

What the check does not judge stays with the audit above: a hand merge, a forged verdict, the installation's contract runs (`Contract runs` is a commit status in `merge_conditions`), and the at most one pass between a freeze and the refresh of the checks.

The `hold` label keeps a pull request out of the queue and takes a queued one out, also once its checks passed.
While the merge queue is on (`FACTORY_MERGE_QUEUE=mergify`) and `FACTORY_MERGE_QUEUE_FREEZE` has any value, the job admits nothing and puts `hold` on every pull request that is queued or admitted; once it is unset, the job lifts only the holds it put there and admits those heads again, and a freeze's dequeue counts as nobody's failure.
A freeze variable the job cannot read stops new admissions and hold lifts for that pass without holding already-queued pull requests on a transient read error, and a queue variable it cannot read stops both merging and queueing for that pass.
It needs no Mergify API, which can be down while the app keeps queueing.
An installation installs a landing as soon as `update.sh` sees that its tree passed: while `main`'s own Factory CI run on the squash commit is unfinished, a successful pull request run of the same workflow in this repository whose head has exactly the tree of the new `main` counts, which is the queue draft's run (or the pull request's own, for one merged in place).
The tree decides, never a branch name, and the head's history since its merge base with `main` must hold at least as many commits as `main` gained, so that the `main` the run merged brought nothing the head lacked; any doubt waits for `main`'s own run (falling back to the newest earlier commit whose push run passed), and a failed `main` run is never overridden.
With the queue on, a pass adds two reads of the variables and one of the closed pull requests, and each admitted head costs one or two reads a pass until Mergify answers and one whenever the pull request changed.
Unsetting `FACTORY_MERGE_QUEUE` rolls back to the merge job's own merges; it leaves alone what is still in Mergify's queue, still follows those heads to their landing, and lifts any freeze holds the job placed once the freeze variable is unset.

The queue rule also requires the `Public text` check (`.github/workflows/public-text.yml`), which reads the pull request's title, body and every commit message through the GitHub API and fails on a project name (`scripts/ci/check-public-text.ts`).
It shares its policy with the tracked-file check (`scripts/ci/check-project-names.py`) and the factory's own posts: `scripts/ci/project-names-policy.json`, which holds each project name only as a salted hash (`scripts/ci/project-names.ts` says how each kind of name is matched), and fails closed when the policy is missing or malformed.
It runs again on every edit of the title or body, so an edit after the merge job admitted a head cannot land a name that the job's own check would have refused.
It checks out the base commit's checker, never the pull request's own copy.

### Outside contributions

Pull requests from forks are off until `factory.forks: true` in `.factory/project.yml`.
The merge job takes them only while the repository is public, since a private one runs every job on the factory's own slots, with the projects' deploy keys.
In the public repository Factory CI and `Public text` run on GitHub-hosted runners with no secret, so a fork's CI never reaches an installation's runner.
With it on, the merge job takes a fork only in the factory's own repository and only while the merge queue is on, and it treats everything in it as untrusted.

- No session owns a fork: every reader of owner markers drops each line of a fork's body that mentions one, and a fork's branch names no role (`ownerReadable` in `scripts/factory/pr-owner-markers.ts`, and `sessionOwner` for every recorded owner), so its verdict notices go to the lead, its check and landing notices go to no session, and no builder adopts it.
- The merge job refuses a fork whose body has any line that mentions an owner marker, since the line it drops from its own reading would still land in `main`'s history.
- Which issues a fork closes is GitHub's own answer: the merge job reads the pull request's `closingIssuesReferences` at the head it admits and refuses the fork while any of them is not linked by the lead (`crewmill fork-link '<repo>#<pr>' <issue>`, a `fork-fixes N` comment by the factory's login), or when GitHub will not say.
  A fork's commit messages never reach `main`: Mergify's `fork` rule (`.mergify.yml`) takes only a fork (Mergify's `from-fork`) and squashes it to its title and number with no body or trailer (`commit_message_format`), and the merge job refuses a title that names an issue or pull request (`#` and a digit, `GH-` and a digit, or an issue URL) and a title and body over 65,536 characters together (`forkTextProblem`).
  Its `Fixes: issue N` lines close only linked issues, and after it lands any issue GitHub closed that nobody linked is reopened and the lead told.
- It needs every gate of the review policy's `default`, whatever paths it changes, and the clean-merge review where the policy asks for one (`forkNeeds`); no path class lowers that.
- An approval counts only on its exact head, never carried from an earlier one.
- The factory never asks a fork's reviews itself: the lead reads each head and asks for it (`crewmill review '<repo>#<pr>' --as g6 --head <sha>`, and the same for G5).
- A reviewer reads a fork's head through the GitHub API only, and never checks out, builds, installs or runs any of it (`review-prompt.ts`).
  A change to a workflow, `.mergify.yml` or `.factory/` in a fork is a blocking finding, since a fork's workflow can add a job of any name.
- No job on an installation runs a fork's code until G6 approved its exact head and the lead released that head (`crewmill fork-release`): only then do the installation's contract runs run it, and Factory CI's `Contract of ...` jobs never do.
  While the contract runs are on (`contract-runs.on`), the merge job waits on a fork's contract record as on any other, and an unreleased fork waits for its release.
- A fork's landing that turns `main` red gets the same automatic revert as any other, owned by the lead, who is told (`revertOwner` in `scripts/factory/main-revert.ts`).

## Working on the factory

Only `pull_request` and `push` start the factory's CI workflow, with a read-only token, and every action is pinned to a full commit.
Where `Typecheck, lint and tests`, `Contract projects` and `Factory CI result` run depends on the repository's visibility.
In a public repository they run on GitHub-hosted `ubuntu-24.04` runners, which cost a public repository nothing, with no secret.
In a private repository, which no outsider can fork and which pays for hosted minutes, they run on the label `crewmill`, the dedicated run-once factory slots.
On a slot each job first verifies that its slot started with fresh writable mounts and fails if not, and it reports the slot's resource use.
No job uploads an artifact; `scripts/factory/test/ci-workflow.test.ts` holds all of this.
Factory CI installs dependencies into a fresh pnpm store for each job and disables Actions cache restoration.
`Typecheck, lint and tests` stops after 30 minutes, and each `Contract of ...` job after 20.

The project contract suites (`Contract of ...`) always run on the factory slots, because each needs a project's deploy key.
Their listing fails for a merge-queue draft that holds a fork's pull request, or a member GitHub does not place in this repository, so no `Contract of ...` job runs a fork's code.
They run only for a pull request from a branch of this repository, since a fork's pull request gets no secret, and only while the repository variable `FACTORY_CONTRACT_CI` is not `off`; otherwise `Factory CI result` needs the checks alone.
Those conditions do not keep a fork off the slots: a fork's pull request runs the workflow file from its own branch, so it can drop them or name `crewmill` on any job.
What keeps forks off is that no factory slot is registered to a public repository, and that GitHub asks a person before it runs any outside contributor's workflow (the fork pull request approval policy `all_external_contributors`).
`crewmill doctor` reads both from GitHub for the factory's and the project's repository and alerts when a public one has a self-hosted runner or another approval policy.
So the contract suites must leave the workflow, or `FACTORY_CONTRACT_CI` be `off`, before the factory's repository is public.
If the factory slots are offline, a pull request's required check waits until a slot returns; setting `FACTORY_CONTRACT_CI` to `off` does not release a run whose `Contract of ...` job is already waiting, so cancel that run and start a new one.

The factory starts without importing code from a project checkout.
Its tests and typecheck need no project either: `pnpm test` runs against the example project in [`scripts/factory/example-project/`](scripts/factory/example-project/), a small project that declares every piece the factory reads (settings, a plan, an input command and an operator command).
Before a test run, `scripts/testing/example-project.ts` copies it into the run's temp folder as a Git checkout and names it with `FACTORY_PRODUCT_DIR`, as a real installation names its project checkout.
To change what a test sees of a project, change the example, not the test.

```
pnpm install --frozen-lockfile
pnpm typecheck && pnpm lint && pnpm test
```

The tests that run a real project's own hook code through the factory are the contract suite in [`scripts/factory/contract/`](scripts/factory/contract/README.md).
A project keeps its suite in its own `.factory/contract/`, and a run stages those TypeScript files into the factory checkout.
It needs a project checkout at `product/` (ignored by git), either a clone or a link to one, with its packages installed.
The project pins the files, commands and test dependencies the factory relies on in its own contract test.

```
git clone <the project repository> product
pnpm --dir product install --frozen-lockfile
bash scripts/ci/stage-contract.sh product
pnpm test:contract && pnpm typecheck:contract
```

The loader resolves the project checkout's `origin/HEAD` and reads the config from that commit, including when the checkout is detached.
Run `git -C product remote set-head origin --auto` to repair a clone with a missing or stale default-branch pointer.
Project CI runs the contract suite against its own candidate tree and the factory's main branch.

Factory CI runs the hermetic tests without a project checkout, and on a pull request it also runs each listed project's contract suite and contract typecheck against the pull request's merge tree.
So a factory change that breaks a project's suite fails `Factory CI result` before it merges, instead of failing every project pull request after it.
The repository variable `FACTORY_CONTRACT_PROJECTS` lists those projects as JSON, `[{"repo": "<owner>/<name>", "key": "<secret name>"}]`, since the factory's code names no project.
Each `key` names an Actions secret holding a read-only deploy key of that project's repository; only the project's checkout step receives it, keeps it only until it exits, and runs before any step that could run code from the factory's merge tree or the project.
That step uses SSH on GitHub's port 443 (`ssh.github.com`) with GitHub's host keys pinned, since the factory CI slots let out only HTTP, HTTPS and DNS; update the pinned keys if GitHub rotates them.
An unset or malformed variable fails the check, and exactly `[]` skips the contract jobs, so no project's suite runs; any other spelling of an empty list fails the check.
`main` does not run the suites: `update.sh` installs a commit of `main` once its CI passed, and a project's own change must not hold the factory's update.

When a factory change needs a matching project change on purpose, name the project's pull request on a line of its own in the factory pull request's body:

```
Contract pair: <owner>/<name>#<number>
```

That project's suite then runs at the paired pull request's merge tree (its head merged into the default branch, what would land) instead of the default branch.
A merge-queue draft runs with the pair lines of every pull request it holds, so a paired change passes the queue too: those its title checks and is stacked on, those its build order lists, and those under its "Queued ahead of this batch" heading.
Two of them pairing one project with different pull requests fail the check, and so does one closed without merging.
In this job, a member that has merged by the time it runs, a re-run included, is on main and pairs nothing, and a member it cannot read fails the job.
GitHub keeps that merge ref only while the pull request is open, so a closed or merged pull request fails the check.
GitHub refreshes the ref lazily: it can be merged onto an older commit of the default branch, and a conflicting pull request keeps its last one, so the job warns when the merge is not onto the current default branch.
The `Contract projects` job reads the body when it runs and hands each suite its revision, so after adding or changing the line, re-run all jobs (re-running only the failed ones reuses the old list).
Land the factory pull request first and the paired one right after it: until then, the project's own contract check runs against the new factory and fails.
A line that names an unlisted repository, pairs one project twice, or almost has this form fails the check rather than testing the default branch.
A pairing can only move where a break shows, not hide it: whatever the paired head holds, every later pull request of the project and its default branch run the project's own contract check against the factory's main.

To list a project, the owner runs `bash scripts/factory/contract-key-setup.sh <owner>/<project repository>`.
It adds a new read-only deploy key to the project's repository, stores its private half as the Actions secret `CONTRACT_KEY_<OWNER>_<NAME>` of this repository without printing it, and adds the project to the variable.
The variable refuses one secret for two projects.
Run it again to rotate the key: it removes the project's earlier key of the same title once the secret holds the new one.
The installer and collect tick provision the YAML parser and schema validator from the lockfile, and the update bootstrap can fetch the checkouts after a bad configuration lands, so a fix on the project's default branch recovers the installation.
The factory tests reject project literals outside the bootstrap and check that the workflow publishes the configured merge check.
Never make a `product` inside the factory home's `app`: the collect tick stops while one exists.

### Contract runs on the installation

A public factory repository cannot hand its CI a project's deploy key, and anyone can read its logs, so an installation can run the contract suites itself instead.
`crewmill contract-runs --write`, every minute from `scripts/factory/contract-runs/install.sh on`, does so for the factory's own project only, and only while `contract-runs.on` is in that project's home.
It works in two lanes, each a process with a lock and a state file of its own, so a queue draft never waits behind a pass of pull requests:

- the queue lane runs the merge queue's drafts, and runs in every tick, so a new draft starts within a minute;
- the pulls lane runs pull requests and the base branch, started apart at most every 5 minutes, for at most 3 heads and 20 minutes of new starts a pass, with the base branch first until it has a result, so steady pushes cannot hold off its incident.

The two lanes' runs take turns, one suite at a time on the installation (`takeTurn` in `scripts/factory/contract-runs.ts`), since two suites at once on a loaded host took a contract test past its time limit, and a failed run on a queue draft takes it out of the queue.
A queue run claims the next turn and waits for the run in flight to end, for up to 30 minutes; otherwise its pass ends and a later tick tries again.
So a run of a pull request in flight holds a draft for as long as it takes: a hung one could outlast the merge queue's 60-minute check timeout (`checks_timeout` in `.mergify.yml`), though measured runs take 2 to 5 minutes.
A pulls run starts only while no queue run waits or runs, and never waits itself: its pass stops, and the next pass goes on.
So a queue draft waits for at most the one run in flight, and the turn's locks live in the factory home, so a scratch installation takes turns only with itself.

Each lane runs each other enabled project of the installation, in the registry's order, once per head:

- in the queue lane, against each of the merge queue's draft pull requests (a draft from Mergify's bot on a `mergify/merge-queue/` branch: `isQueueDraft` in `scripts/ci/contract-projects.ts` for Factory CI and `workItems` in `scripts/factory/contract-runs.ts` here, kept in step), at the draft's own head, which already holds main and the rest of its batch, with the `Contract pair:` lines of every pull request it holds;
- in the pulls lane, against each open factory pull request from a branch of the factory repository, at its merge ref, ready ones first, and against the base branch.

A fork's pull request, whose code would run with the owner's login, runs only once G6 has approved its exact head and the lead has released that head with `crewmill fork-release <repo>#<pr> --head <sha>`, which posts a `fork-released <sha>` comment with the factory's reviewer login.
Until then, and again after a later `CHANGES` on that head, the head is held: its `Contract runs` status stays pending, nothing of it runs, and the merge job waits on it rather than skipping it.
A new head of a fork needs a release of its own.
A queue draft holds its members' commits, so it runs only when each fork among them is released at its current head; a member outside the open list is read by itself, and the draft is held while one is open and is, or may be, a fork's (a merged member is on the base branch already).
A draft holding a fork's open pull request that is not released runs nothing: the draft is held, and a second guard fails `Contract runs` with "the batch holds a fork's pull request".
Before a draft holding a released fork runs, its own commits are read: each fork's `Merge of PR <N>` commit must have the released head as its second parent, not a commit built on it, or the draft waits and runs nothing.
Each pass lists every open pull request, page by page, so no number of fork pull requests pushes the factory's own out of the list.
It tracks only the 20 newest forks by creation (`FORK_TRACK_LIMIT`), reading the comments of at most ten a pass and only of one that moved; the rest run nothing, are not read and get no status.
The queue lane keeps instead the forks a listed merge-queue draft holds, which are already in the queue, and reads no other fork; it lists nothing while `git ls-remote` finds no `mergify/merge-queue/` branch.
`crewmill status` shows how many forks are held for G6 and the lead's release and how many wait past the 20 newest.
Each run fetches the factory tree and the project into a fresh folder in the scratch root, stages the suite with `stage-contract.sh`, and runs `pnpm install`, `pnpm test:contract` and `pnpm typecheck:contract` with only `PATH`, the locale and a home and temp folder of their own.
Each step runs in a process group of its own, which is killed whole when the step exits or times out, so no test worker or install script outlives it.
That environment only stops the steps from using the owner's login or the live installation by accident; it is no sandbox.
The steps run as the owner's user and can read whatever the owner can by absolute path, such as SSH keys, `gh`'s login and every factory home.
So the trust boundary is who can push a branch to the factory repository, or to a project whose pull request a `Contract pair:` line names.
A paired pull request must be open and from a branch of the project's own repository, and its merge ref must hold the head GitHub reports for it.
A head that changes only `docs/`, `.github/`, `LICENSE`, `NOTICE`, `.mergify.yml` or Markdown that no script reads (not `AGENTS.md`, `CLAUDE.md`, `README.md` or Markdown under `scripts/`) is not affected and runs nothing, if GitHub lists all of its files.
A `Contract pair:` line works as above, and may name the project as `project-<n>` so a public body need not name it.
A paired pull request is held to the same checks wherever it is named: open, from the project's own repository, and its merge ref at its reported head.
A queue draft's member that merged while the draft is still open keeps its pair lines for the runs planned while it was open, so a finished draft does not run again against a project whose side has not landed yet; for a draft first seen after the member merged, it is on main and pairs nothing.
When GitHub cannot say what became of a member (a rate limit, the network, an answer that is no pull request), that draft gets no run and no status in that pass, the other heads run, and the pass exits non-zero as a failed list does, so a lasting failure shows as a failing job; one GitHub does not know fails the draft.
Land the project's side right after the factory pull request, as above: until then the project's own contract check runs against a factory without the change.

Each project gets a commit status `Contract: project <n>`, its place in the registry, with one word: running, passed, failed or not affected.
No status carries a project's name, its output or a link.
A further status, `Contract runs`, is passed once every project passed or was not affected (at once when the installation has no other project), failed once one failed, and running until then.
The merge queue requires it on the draft it tests (`.mergify.yml`), so a pull request lands only once the suites passed on top of main and its batch, as the CI job's run on a queue draft did.
Unlike `Factory CI result`, it is a bare commit status that no app pins, so anything that runs with the owner's login could post it: the same trust boundary as the runs themselves.
A red run on the base branch also sends the lead one `INCIDENT contract-red` line with the log's name, once per commit, since it means a landed factory change breaks a project.
The full output stays in `contract-runs/` in the factory project's home, readable only by the owner, with the results in `contract-runs.json` (pull requests and the base branch) and `contract-runs-queue.json` (queue drafts).
While `contract-runs.on` is there, the merge job also requires every project to have passed, or not been affected, on the exact head, so a failed run holds the pull request as a failed `Contract of ...` job does, and only for the installation's current projects and the pull request's current pair lines.
Until the CI job is switched off, the queue also accepts its `Contract projects` success in place of `Contract runs`, since `Factory CI result` then requires the CI's own suites.
Switch it off once the installation runs the suites, by setting `FACTORY_CONTRACT_CI` to `off` or `FACTORY_CONTRACT_PROJECTS` to exactly `[]`: either skips `Contract projects`, so only `Contract runs` lets a draft land.
The job sends the lead's incident with `paseo`, so `contract-runs/install.sh on` puts it on the job's `PATH`.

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
