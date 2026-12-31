# Project file defaults

A project file states only what is its own: every field it leaves out takes the default listed here.
A part that serves only some products (a runner fleet, staging, resets, databases, a train log) defaults to none, so that part of the factory stays off and the file needs no placeholders for it.
The defaults live in the factory ([`project-defaults.ts`](../../scripts/factory/project-defaults.ts)), so a short file still fails loudly on a typo: the schema rejects a field it does not know, with its path.
A file that states every field loads exactly as written.

The loader checks the file against [`project.schema.json`](../../scripts/factory/project.schema.json) first and fills in the defaults after, then checks the result against the schema again, so a derived value holds to its field's pattern and the checks that compare fields (roles, rows and keys distinct, the review policy's gates) see the settings the factory runs with.
An installation reads a field only once it runs a factory version that knows it, so leave a section out only once every installation that reads the file runs a version with its default ([landing a new project field](../notes/maintenance.md#land-a-new-project-field-in-two-steps)).

## Presets

`preset` says how the project is run and picks the review policy it takes when it sets none.

| Preset | For | Review policy when the file sets none |
| --- | --- | --- |
| `solo` | One person, one repository | G5 on every change, and none on documentation (`docs/` and Markdown) but agent configuration (a path with a part that starts with a dot, such as `.claude/` or `.github/`, and `AGENTS.md`, `CLAUDE.md` or `GEMINI.md` in any folder); at most 2 rounds per gate. |
| `team` | A busy repository | G5 on every change, and G6 too on workflows (`.github/`), the project's factory and merge queue settings (`.factory/`, `.mergify.yml`), `CODEOWNERS`, package manifests and lockfiles, and paths with an `auth` (`authn`, `authz`, `authentication`, `authorization`, `oauth`), `crypto`, `security`, `secrets` or `credentials` part; at most 2 rounds per gate. |
| `custom` | A product with a fleet, staging or resets, or any project with a policy of its own | None of its own: without `review.policy` the factory's rule with no policy applies (G5 on every change, and G6 on every path `review.exempt` does not match). |

No preset is `custom`.
A file that sets `review.policy` but leaves out `classes` or `maxRounds` takes them from its preset (`custom`: no classes and 2 rounds), so its `default` must cover every gate of the preset's classes.
Whatever the policy, a path with a `..` part and every `review.scriptReadMarkdown` file need the policy's `default` gates, which no class lowers.

## A starter file

A one-person repository with one CI result check and two builders needs no more than this:

```yaml
version: 1
preset: solo
product:
  repo: acme/shop
  base: main
  queueChecks: [CI result]
builderSeats:
  - role: platform
    slots: 2
review:
  policy:
    default: [g5]
```

It has seats `platform-a` and `platform-b` (rows `Platform A` and `Platform B`, keys `platformA` and `platformB`, both taking `role:platform` issues), and its pull requests land through the factory merge job once G5 approved the head and `CI result` passed on it.

## Defaults by section

`version`, `product.repo`, `product.base`, `product.queueChecks` and `builderSeats` have no default.

### Top level

| Field | Default |
| --- | --- |
| `version` | Required: `1`. |
| `preset` | `custom`. |
| `landing` | See below (omitting `landing.queue` keeps the legacy variable-gated Mergify default for `product.repo` for one release, with a deprecation line; declare `landing.queue` explicitly). |
| `product` | Required: see below. |
| `builderSeats` | Required: at least one seat. |
| `project` | See below. |
| `planId` | Plan IDs such as `p1-AUTH-01` (wave `p1`, epic `AUTH`, task 01), which name nothing in a project without plans. A file that sets `planId` sets all of its patterns. |
| `ownerMarker` | Deprecated and unread: the factory uses its standard owner markers. |
| `factoryPaths` | See below. |
| `factoryJobPrefix` | `io.github.crewmill.` |
| `retiredJobs` | None. |
| `dashboardName` | `Crewmill` |
| `runner` | None: no self-hosted CI fleet, so the fleet watchdog, the hardware probe and the fleet hooks have no hosts, and a nightly dispatch names no pool. |
| `review` | See below. |
| `standing` | See below. |
| `reportOnlyRoles` | `lead` and the G5 and G6 role labels (`reviewer` and `security`). |
| `retiredRoles` | None. |
| `factory` | The project's own repository: its pull requests land through the factory merge job, as the factory's own do. See below. |
| `task` | See below. |
| `usage` | See below. |
| `ops` | See below. |
| `queueGate` | `waitLimitMinutes` 15 and `maxCapacityWaitMinutes` 120 ([Landing](../concepts/landing.md#the-queue-gate)). |
| `mainSafety` | `dueMinutes` 30, `dueLandings` 5 and `revert` on, over the factory's own suite roots ([main safety net](../../scripts/factory/README.md)). |
| `sessions` | `retentionDays` 30: the days an archived session is kept before the opt-in session retention pass may delete it ([Session retention](../../scripts/factory/README.md#session-retention)). |
| `notices` | Every lead-notice reduction on: `releaseRunnerWaitMin` 30, `collectorStaleRestartHoldMin` 15, `taskDigestMinutes` 60, `reviewQueuedMin` 60 and `runnerPoolWaitMin` 30, with no per-label limits. |
| `resetRecipes` | None: no staging reset. |
| `mainHealth` | None: a red main stops no task starts. |
| `checks` | None: every check runs on every push. |
| `workKinds` | `flaky` and `bug` by their labels, anything else `feature`. |
| `watch` | The factory's own routes and repeat intervals for its watch alerts. |

### `scratchSweep`

Omit this section to keep the standard scratch sweep rules.
Declare only temporary folders whose loose files can all be discarded, including files beside nested Git checkouts.
For example, with `task.prefix: shop`:

```yaml
scratchSweep:
  patterns: ['shop-export-*', 'shop-preview-*']
  minAgeHours: 72
```

Each pattern starts with the task prefix and a hyphen, then one or more lowercase letter or digit groups separated by hyphens, then `-*`.
The star matches the rest of one direct child's name under `FACTORY_SCRATCH`.
Factory names such as `review-*` and `contract-local-*` are reserved.
Set `minAgeHours` to a whole number of at least 24.
The newest change anywhere inside must be older than that limit.
A pattern that overlaps another registered project's task prefix stops the sweep, even when that project is disabled.
Every checkout in a matching folder must belong to the declaring repository.
The sweep remembers the repositories that declared rules on the last successful read.
If settings become unreadable for one of them, or another enabled project currently declares rules while a sibling cannot be checked, the sweep stops and logs the reason.
When a longer minimum age makes an unchanged folder too young, it waits for a fresh listing after that age.
The sweep still lists first, waits at least a day and checks for activity and unsaved Git work again before deletion.

### `product`

| Field | Default |
| --- | --- |
| `product.repo` | Required: `owner/name` on GitHub. |
| `product.owner` | The owner part of `product.repo`, which it must match. |
| `product.name` | The name part of `product.repo`. |
| `product.base` | Required: the default branch. |
| `product.queueChecks` | Required: the checks a pull request needs to land. |
| `product.paseoProject` | The name part of `product.repo`. |
| `product.paseoProjectId` | Derived on the installation from Paseo's own listing. |
| `product.paseoWorktreeRoot` | `.paseo/worktrees` |
| `product.paseoWorktrees` | Derived on the installation from Paseo's own listing. |
| `product.worktreeKeep` | Empty list. An installation can protect individual worktrees and folders under `local.worktreeKeep` with absolute paths. |
| `product.checkout` | `repo/<name>`, with the name part of `product.repo`. |
| `product.programDir` | `.superpowers/program` |
| `product.checkoutFromProgram` | One `..` per part of `product.programDir` (`../..` for the default). |
| `product.plansDir` | `docs/plans` |
| `product.inputScript` | None: no plans, no staging budget, and every path counts as guarded wherever the factory would ask the command (the legacy G6 rule and `review.policy.guardedPathsFloor`). |
| `product.teamDoc` | `docs/program/team.md` |
| `product.ledger` | `ledger.md` |
| `product.releaseLog` | `release-log.md` |
| `product.memoryDir` | Derived on the installation from the checkout. |
| `product.health` | None: no health endpoint is checked. |
| `product.workerPackage` | None: no staging reset. |
| `product.databases` | None: no staging reset. |
| `product.labels` | Each label its own default: `role:`, `size:`, `wave:`, `epic:` and `type:` prefixes, `type:task`, `type:epic`, `parked` (deferred), `blocked`, `train-priority`, `release-critical`, `flaky`, `bug`, `ready`, `no-task`, `needs-g6`, `risk:` and `task`; no `queuePriority`. |
| `product.workflows` | `ci.yml` for CI and `review-gates.yml` for the review gates; no staging or production smoke workflow. |
| `product.reviewGates` | None: the check `Review gates` of an app ID no GitHub App has, so the factory reads no review-gates check. |
| `product.nightlyDeferredJobs` | None: close-tasks closes no task. |
| `product.browserReportJobs` | None. |
| `product.ci` | No CI job or step names; the schema says what each reader then does. |
| `product.prCheck` | `=== pr:check v1 ===` and `=== end pr:check ===`. |
| `product.mergeQueue` | Deprecated: use `landing.queue`. Kept for one release with a deprecation warning; cannot be combined with `landing.queue`. |
| `product.trainLogIssue` | None: a Mergify landing logs to no issue. |

### `landing`

`landing.queue` picks the merge-queue engine (`none`, `github` or `mergify`) and its settings, replacing the deprecated `product.mergeQueue` and `factory.mergeQueue` blocks.
It applies to `product.repo`, and also to `factory.repo` when both name the same repository; when `factory.repo` is a separate repository, `landing.queue` applies only to `product.repo` and the separate factory repository stays on `none` (configure it in its own project file).
A project file that declares both `landing.queue` and either deprecated `mergeQueue` block is rejected.
Migrate a project file from `product.mergeQueue` or `factory.mergeQueue` to `landing.queue` only after every installation reading it runs a factory version that knows `landing.queue` ([landing a new project field](../notes/maintenance.md#land-a-new-project-field-in-two-steps)).

| Field | Default |
| --- | --- |
| `landing.queue` | Omitted: keeps the legacy variable-gated Mergify default (`MERGE_QUEUE=mergify`) for `product.repo` and `none` for `factory.repo` for one release, with a deprecation line asking to declare `landing.queue` explicitly; set `{ engine: none }` for direct squash-merges. |

Engine-specific defaults under `landing.queue`:

- `engine: none`: no additional fields; the merge job squash-merges an admitted head itself.
- `engine: github`: `branchPrefix` defaults to `gh-readonly-queue/`; optional `freezeVariable` (none by default).
  The merge job admits a head to GitHub's merge queue while a ruleset's merge queue rule applies to the base, and merges directly, as with `engine: none`, while none does.
  GitHub's merge queue needs a repository owned by an organization and a `merge_group` trigger on every workflow whose result is required.
- `engine: mergify`: `bot` defaults to `mergify[bot]`, `branchPrefix` defaults to `mergify/merge-queue/`, `variable` defaults to `MERGE_QUEUE`, `value` defaults to `mergify`; optional `freezeVariable` (none by default).

### `builderSeats`

Each entry is one role, with `slots` seats of it (default 1).
One slot is the role itself; more are `<role>-a`, `<role>-b` and so on.
A seat's `row` defaults to the role's words capitalized (`platform-a`: `Platform A`), its `key` to the role in camel case (`platformA`), and its `label` to the role.

### `project`

| Field | Default |
| --- | --- |
| `project.team` | A slug of the name part of `product.repo` (`Web.App`: `web-app`). It must differ from every other project of the installation: of two projects with one team, the one later in the registry is not run, and says why. |
| `project.ownerBranches` | `owner` |
| `project.costNoteMultiple` | `3` |

### `factoryPaths`

| Field | Default |
| --- | --- |
| `factoryPaths.home` | `.local/share/crewmill` |
| `factoryPaths.configDir` | `.config/crewmill` |
| `factoryPaths.dashboardConfig` | `dashboard.json` in `factoryPaths.configDir`. |
| `factoryPaths.heavySlots` | `crewmill-heavy` |
| `factoryPaths.scratch` | `.cache/crewmill` |

### `review`

| Field | Default |
| --- | --- |
| `review.g6Approval` | `g6-approved` |
| `review.roles` | G5 as `reviewer` with the header `### G5 review of #{number} at {head}`, and G6 as `security` with the header `g6-{verdict} {head}` and the verdicts `approved`, `changes` and `withdrawn`. |
| `review.exempt` | Documentation as the `solo` preset counts it: `docs/` and Markdown, but agent configuration. |
| `review.scriptReadMarkdown` | `AGENTS.md`, `CLAUDE.md`, `task.rules` and `task.areas`, which every session loads as its rules. |
| `review.largePullRequest` | Off. Set `lines` to a positive integer and optionally list files or directories under `exclude`. |
| `review.sessions` | 6 review sessions per role. |
| `review.folderRetentionDays` | `7`: days after archive and last change before the armed hourly sweep removes a finished review folder with a posted verdict without content checks (`0` switches the limit off; overridable with `reviewFolderRetentionDays` in `crewmill config apply`). |
| `review.policy` | The preset's (see [Presets](#presets)); none for `custom`. |

### `standing`

| Field | Default |
| --- | --- |
| `standing.reviewer` | Role `g5`, title `G5 quality reviewer`, handover `g5.md`. |
| `standing.security` | Role `g6`, title `G6 security reviewer`, handover `g6.md`. |

### `factory`

A file that sets `factory` sets its required fields; left out, the whole section takes the default below.
The project is then its own factory repository, as this one is: its seats open their factory pull requests in it, its review verdicts follow the rule of a factory repository (they name no project, since a factory repository can be public), and the review-gates app's `review-free` verdict is not read.

| Field | Default |
| --- | --- |
| `factory.repo` | `product.repo` |
| `factory.label` | `product.name` |
| `factory.base` | `product.base` |
| `factory.reviewerLogin` | `product.owner`, whose comments are the verdicts; a repository owned by an organization sets the login the installation runs with. |
| `factory.reviewers` | The headers and verdict words of the factory's own G5 and G6 comments. |
| `factory.requiredChecks` | Each of `product.queueChecks`, published by GitHub Actions; `product.queueChecks` must then name at least one. |
| `factory.mergeMethod` | `squash` |
| `factory.holdLabel` | `hold` |
| `factory.forks` | Off: no pull request from a fork. |
| `factory.turnMinutes` | Off when omitted. Set to `120` to reserve overlapping files for two hours after a second conflict. |
| `factory.branchUpdatesInFlight` | `2` |
| `factory.ciSlots` | No cap beyond `factory.branchUpdatesInFlight`. |
| `factory.mergeQueue` | Deprecated: use `landing.queue`. Kept for one release with a deprecation warning; cannot be combined with `landing.queue`. |
| `factory.gateCheck` | None: no review-gates check, and the merge job queues by its own admission alone. Set, it needs Mergify as the factory repository's queue engine, whose queue rules require the check ([the review-gates check](../contributing/landing.md#the-review-gates-check)). |
| `factory.landing` | None: the merge job closes no issue from a fix line (GitHub's own closing keywords still apply). |

### `task`

| Field | Default |
| --- | --- |
| `task.prefix` | `project.team` |
| `task.rules` | `AGENTS.md` |
| `task.areas` | `docs/agents/README.md` |
| `task.notebookDir` | `notebooks` beside `task.areas`. |
| `task.startsPerTick` | The number of builder seats. |
| `task.maxCpuLoadPct` | 150 percent of logical CPU count (one-minute load average). |
| `task.maxMemoryUsedPct` | 99 percent of physical memory. |
| `task.minFreeDiskPct` | 5 percent of the working filesystem. |
| `task.sweepFreeDiskPct` | 12 percent free for early scratch and workspace sweeps. |
| `task.maxBuilderSessions` | The number of builder seats in the file. |
| `task.maxBuilderSessionsWithoutAccount` | Deprecated and ignored. |
| `task.maxSecondSessions` | Every seat may run a second session. |
| `task.modelRoutes` | Each role's reviewed default route. |
| `task.bundleChangedLines` | `600` |
| `task.maxResumes` | `2` (0 to 5). |
| `task.verificationIssue` | None. |
| `task.capabilities` | None. |
| `task.waveOrder` | None: no wave goes first. |
| `task.startWaves` | Every wave. |
| `task.urgentFastStart` | On. |
| `task.desk` | `lead` |
| `task.costSamples` | `5` |

### `usage`

| Field | Default |
| --- | --- |
| `usage.pollMs` | `300000` (5 minutes). |
| `usage.sessionPct` | `85` |
| `usage.weeklyPct` | `90` |
| `usage.weeklyPaceMarginPct` | `15` |
| `usage.secondSessionMarginPct` | `10` |
| `usage.accounts` | None. |
| `usage.reserved` | None. |
| `usage.routingPolicy` | Claude first, a 10% band, 60 minutes' dwell, 48 boost hours, the target `usage.weeklyPct`, and no account kept for some roles or as a builder's last resort. |

### `ops`

| Field | Default |
| --- | --- |
| `ops.runtimeSchedules` | None. |
| `ops.scheduled` | None: the factory runs no project hook on a tick. |
| `ops.watchProbes` | None. |
| `ops.operatorCommands` | None. |
| `ops.fleetSpendReport` | None: fleet spend shows `not published`. |
| `ops.queueGate` | None. |
| `ops.testAreas` | None. |
| `ops.fullRunReport` | None: main health reads the run's artifact. |
