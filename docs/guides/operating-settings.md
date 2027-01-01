# Change a project's operating settings

The project's default branch supplies the reviewed defaults in `.factory/project.yml`.
An installation can override some of them locally, without a pull request, for one project at a time.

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
Set `"needsG6Delta": true` inside `reviewPolicy` to allow delta review on a product pull request labelled `needs-g6` after an earlier G6 approval.
Omitting it or setting it to false keeps full G6 review on every labelled round.
Risk labels and risk paths still require full review, and guarded paths or hook failures require full review unless `guardedDelta.g6` is true.
Set `"reviewPolicy": null` to restore the repository's `review.policy` (or the legacy `review.exempt` default when absent).
The patch also accepts `"notices"` for the lead-notice settings a project can also supply under `notices` in `.factory/project.yml`, such as `"reviewQueuedMin"`, the minutes a review request may stay queued before the lead is told why (an integer from 0 to 1440, default 60, where 0 turns the notice off).
The same goes for `"runnerPoolWaitMin"`, the minutes a pull request's CI job may wait for a runner of a full self-hosted pool before its owner is told (an integer from 0 to 1440, default 30, where 0 turns the line off), and `"runnerPoolWaitMinByLabel"`, a pool's own limit by one of its runner labels, such as `{ "ci-heavy": 90 }`, where the smallest limit that applies to a job wins.
Set an individual `notices` field to `null` to restore its default, or set `"notices": null` to restore all notice defaults.
The patch also accepts `"watchRepairs"`, the switch for the watch job's lead-safe doctor repairs (also configurable under `watch.repairs` in `.factory/project.yml`): `"off"`, `"dry"` (the default, which logs what it would repair to `repairs.log` in the project home and changes nothing) or `"on"` (which applies them, logs each one and tells the lead).
Set `"watchRepairs": null` to restore the project's value or the default.
See [the watch job's repairs](../../scripts/factory/README.md#the-watch-jobs-repairs-crewmill-doctor---auto).
The patch also accepts `"queueGate": { "waitLimitMinutes": 60, "maxCapacityWaitMinutes": 90 }` to override the queue gate's wait limit or capacity-wait excuse bound for the selected project.
Set an individual `queueGate` field to `null` to restore its default, or set `"queueGate": null` to restore all queue gate defaults.
The patch also accepts `"mainSafety": { "dueMinutes": 30, "dueLandings": 5, "revert": true }` to override the post-merge main safety-net cadence and automatic revert switch for the selected project.
Set an individual `mainSafety` field to `null` to restore its default, or set `"mainSafety": null` to restore all main safety-net defaults.
A project can also supply defaults under `mainSafety` in `.factory/project.yml`.
The patch also accepts `"sessions": { "retentionDays": 60 }`, the days an archived session of the project's team is kept before the opt-in session retention pass may delete it (an integer from 14 to 3650, default 30; see [Session retention](../../scripts/factory/README.md#session-retention)).
Set `"sessions": null` to restore the default, which a project can also supply under `sessions` in `.factory/project.yml`.
The patch also accepts `"reviewSessions"` to override the per-role review session limit (default 6 per role), with `"maxPerRole"` for the shared limit and optional `"g5"` and `"g6"` overrides (each an integer from 1 to 99, for example `{"reviewSessions":{"g5":10,"g6":8}}`).
A per-role limit (`g5` or `g6`) takes precedence over `maxPerRole`, whether it comes from `.factory/project.yml` or `crewmill config apply`.
Set an individual `reviewSessions` field to `null` to restore its default, or set `"reviewSessions": null` to restore all review session defaults.
A project can also supply defaults under `review.sessions` in `.factory/project.yml`.
The patch also accepts `"reviewFolderRetentionDays"`, the days after archive and last change before the armed hourly sweep removes a finished review folder with a posted verdict without content checks (an integer from 0 to 3650, default 7, where 0 switches the limit off; also configurable under `review.folderRetentionDays` in `.factory/project.yml`).
Set `"reviewFolderRetentionDays": null` to restore the project file's value or the default.
The patch also accepts `"local"` for the details that tie a project to one installation, which its project file may leave out (`local-settings.ts`): `paseoProjectId`, `paseoWorktrees` (relative to the home folder), `memoryDir` (relative to the home folder) and `worktreeKeep` (absolute worktree or folder paths).
When neither sets one, the factory takes the one Paseo project whose folder is `product.checkout`, the one folder under `product.paseoWorktreeRoot` that Paseo lists the project's worktree workspaces in, and Claude Code's memory folder for the checkout; with no single Paseo match, the installation cannot start a Paseo session and the hourly pass has no inferred Paseo folder.
The daily Paseo pass still checks registered worktrees there using the seven-day guard and the 24-hour notice.
A kept path protects the sweep, doctor and standalone release, including worktrees that contain it.
An invalid or unreadable list stops the pass.
Set an individual `local` field to `null` to restore the project file's value or the derived one.
The installation's total session cap (`maxSessions` in `projects.json`) counts fresh review sessions alongside builders and serializes capped fresh builder and review starts across jobs and sibling projects through `installation-launch.lock` and a short-lived `installation-launches.json` record in the installation root, so raising a per-role review limit or racing at the final slot cannot exceed the installation cap (in-place replacements of existing sessions start their successor before archiving the predecessor and are outside this lock).
Builders reserve room for queued reviews and at least one review slot when review sessions are enabled, and one review may still start if builders already fill the cap with no review running.
When the installation registry caps the project below its settings (its own `maxSessions` below `maxBuilderSessions`, or the registry's below `maxBuilderSessions` plus the G5 and G6 review session limits), `crewmill config apply` prints a `warning:` line for each cap, `crewmill config show` lists it under `warnings`, and `crewmill status` shows it as a `Session cap:` line, each naming both values and the `crewmill project cap` command that raises the cap.
Model routes list the role's reviewed choices; the order is the tie-break when accounts are within the router's band of each other.
Builder roles can use `sol`, `neon` and `sonnet`.
The desk can use `antigravity-opus`, `opus`, `astra` and `neon`.
G5 can use `neon`, `opus` and `astra`, and G6 can use `neon` and `opus`.
A project can supply model order defaults under `task.modelRoutes`.
Accounts listed in `routingPolicy.preferred` rank ahead of other accounts while within target, so moving a role onto a non-preferred route such as `neon` when weekly readings are present also requires updating `routingPolicy.preferred` or narrowing the role's `modelRoutes`, and ensuring the account is not reserved for other roles in `routingPolicy.reserved`.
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
| `builderRanking` | `projected` | Use `weeklyRemaining` to rank new builders by remaining weekly percentage, keeping a held choice within `bandPct` points. |
| `builderFallbackOrder` | `[]` | Ordered providers or accounts for builder starts and replacements after hard limits rule out all unlisted accounts, including `builderLastResort`. |
| `builderLastResort`      | `[]`                                              | Accounts a builder starts on only when every other account in its route is ruled out by a hard rule (a limit error, 100% use, an ended subscription or a reservation); over target does not count. G5, G6 and the desk are not affected. |

`crewmill config show` also prints `routingTarget` with the effective `targetPct` and its `source` (`operating.routingPolicy.targetPct`, `project.usage.routingPolicy.targetPct`, or `project.usage.weeklyPct`).

Builder routing also accepts `routingPolicy.outcomes`.
Use `{"routingPolicy":{"outcomes":{"mode":"dry","explorationPct":10,"providers":{"claude":{"floorPct":20,"ceilingPct":70}}}}}` to compare recommendations with the deployed route.
The keys are reviewed provider names, so both Antigravity pools share `antigravity`.
Each floor must fit its ceiling and all floors together must fit 100 percent.
Applying `{"routingPolicy":{"outcomes":{"mode":"on"}}}` keeps the existing exploration share and provider map.
Set an outcomes field to `null` to restore its project default.
Supplying a new `providers` map replaces the entire map.
See [builder outcome routing](../../scripts/factory/README.md#builder-outcome-routing) for the scoring and whole-task rounding rules.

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
