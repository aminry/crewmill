# Configure a project

A project tells the factory how it wants to be run in one file on its default branch, `.factory/project.yml`.
This guide walks through what the file declares, the hooks the factory runs, and the checks the project publishes.
The authoritative list of every field is [`project.schema.json`](../../scripts/factory/project.schema.json), [Project file defaults](../reference/project-file-defaults.md) lists what each field the file leaves out defaults to, and [the example project](../../scripts/factory/example-project/.factory/project.yml) carries a complete file.

The project owns one file on its default branch, `.factory/project.yml`, in the format of [`scripts/factory/project.schema.json`](../../scripts/factory/project.schema.json).
The factory resolves the project checkout's `origin/HEAD`, reads the file from that commit and validates it with the same schema on every start.
A field the file leaves out takes its documented default, and a part that serves only some products defaults to none, so a project states only what is its own.
A missing required field or an invalid one stops the project's commands rather than guessing.
A field the installed factory version does not know is left out with one warning line per job tick, since the project's default branch can carry a field before the installation runs the version that adds it; checking the file with `project-cli.ts validate` or `crewmill init` rejects one ([landing a new project field](../../docs/notes/maintenance.md#land-a-new-project-field-in-two-steps)).

The file declares:

- **Repository and workflows**: the repository, base branch, labels, the CI workflows, and the review-gates check name and the app that publishes it.
- **Landing queue** (`landing.queue`): the merge-queue engine (`none`, `github` or `mergify`) and its settings, replacing the deprecated `product.mergeQueue` and `factory.mergeQueue` blocks.
- **Builder seats**: one entry per builder role, with its number of seats (`slots`), and optionally its roster row, key and issue label, which default from the role.
  A new builder is one entry.
- **Reviews**: how G5 and G6 verdict comments look, which paths are exempt from G6 (docs, tests, report-only code) and which Markdown files a script reads and so needs G6.
- **Task rules**: the title prefix, the rules file and area-note index each builder prompt points at, the cap on sessions, wave order, an optional list of waves that can start new sessions, capabilities and the optional verification issue.
- **Usage limits and runner hosts**: the session and weekly percentages and account windows, and the CI hosts and pool labels the watchers know.
- **Staging reset recipes**: the database, the counters the factory may reset and the keys it must never touch.
- **CI job and step names** (`product.ci`): the jobs that only report others, the jobs whose end says nothing, the steps of a cancelled merge-queue attempt that only propagate their producers, the jobs and steps the safety net reads a queue run's lanes from, the job and step whose log lists a full run's failing specs, and the extra inputs of its full-run dispatch.
  The factory's code names no job or step of a project's CI; each field is optional, and its description in the schema says what the factory does without it.
- **Operations hooks**: the project's own commands, below.

Only `version`, `product.repo`, `product.base`, `product.queueChecks` and `builderSeats` are required.
A project without a runner fleet, deployments, staging resets or a train log leaves out `runner`, `product.health`, `product.databases`, `product.workflows.staging`, `product.workflows.productionSmoke`, `product.workerPackage`, `product.trainLogIssue` and `resetRecipes`, and those parts stay off.
`preset` (`solo`, `team` or `custom`) picks the review policy a project takes when it sets none ([Presets](../reference/project-file-defaults.md#presets)).
Declare the health endpoints and deployment workflows the dashboard should check.

## Main health on pushes and merge queue drafts

Add `sources` under `mainHealth` to read failures between full runs.
Use the exact Actions job name for each event.

```yaml
mainHealth:
  evidenceJob: Full run coverage
  checkSteps: []
  sources:
    push:
      evidenceJob: Push failure list
    queue:
      evidenceJob: Queue failure list
```

A test that fails every attempt on a push to the base branch can turn main red.
On a merge queue, main health needs the same failure on two drafts with disjoint pull requests and changed files outside the test's area.
Configure the test area map so the factory can check those paths.

Run the evidence job even when tests fail.
Log one line such as `MAIN_SAFETY_SPECS [{"suite":"web","file":"apps/web/test/a.test.ts","test":"adds"}]` for tests that failed every attempt.
Unit tests omit `project`.
Use a suite and path from `mainSafety.suiteRoots` or the built-in roots.
Log `MAIN_SAFETY_SPECS []` for an empty list.

Project validation, `crewmill doctor` and `crewmill status` warn when main health lacks a push source or a configured queue lacks a queue source.
They also report a missing or skipped job or an invalid or absent marker from the latest checked failure for each configured job in the past day since the last green full run.
These warnings leave the file valid.

## Project-declared hooks

The factory never imports project code.
It runs the entrypoints the project declares in `ops`, from the reviewed project checkout, passes arguments and reads JSON back.
The hook runner first checks that the checkout is on the reviewed history that supplied the declaration, that its tracked files are clean and that the entrypoint is a regular tracked file matching the reviewed revision.

- `ops.runtimeSchedules` maps each expected runtime schedule ID or unique name to its interval in minutes.
  For example, `runtimeSchedules: { checks: 120 }` under `ops` tells the lead when more than four hours have passed since the last run, even if the runtime marked it complete or dropped it.
  Prefer a stable ID when names can repeat.
  Remove the entry when you retire the schedule on purpose.
  The default is an empty map.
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
- `ops.queueGate`: an optional hook that runs, before queueing, the lanes that otherwise run only in the merge queue; see [Landing](../concepts/landing.md#the-queue-gate).
- `ops.testAreas`: an optional `test-areas` hook that maps failing test files, unread jobs and issue labels to areas for main-health start pauses.
  See the [test areas contract](../../scripts/factory/contract/README.md#test-areas-v1).
- `ops.fullRunReport`: an optional `full-run-report` hook that prints a full run's per-test report from the project's own storage, given the run ID; main health reads the run's artifact only when the hook fails, and says `report unreadable` when neither gives one.
  See the [full run report contract](../../scripts/factory/contract/README.md#full-run-report-v1).

A change that requires a new project command or output lands in the project first, then in the factory.
An optional output can be introduced by the factory before a project starts publishing it.

## Project-published fleet spend

A project can declare `ops.fleetSpendReport: fleet/spend.json` in `.factory/project.yml` to report its AWS spot fleet spend.
The project's fleet controller owns the prices, accounting rules and cap, and atomically replaces the versioned JSON report under that project's `FACTORY_HOME`.
The factory reads the report for `crewmill status`, the daily cost snapshot, `crewmill cost day` and `crewmill cost week`, and shows the publisher's as-of time with each reported UTC day.
The file is optional, including for older project settings.
A missing declaration, file or day displays `not published`, and an invalid file displays `report unreadable`.
Both are ordinary report diagnostics and generate no alert.
See the [contract suite](../../scripts/factory/contract/README.md#published-fleet-spend-v1) for the file format and publishing rules.

## Requested checks

A project whose heavy pre-review checks should run only when the builder asks for them declares `checks.request` in `.factory/project.yml`.
Without it every check runs on every push.

```yaml
checks:
  request:
    kind: label # or dispatch, with workflow: <file> in place of label
    label: run-heavy-checks
    checks: [Heavy suite] # the check runs a request starts
    alsoRequired: [Draft checks] # cheap-stage checks that must still run on the requested head
    graceSeconds: 120 # how long those may take to appear (default 120)
    sourcePaths: # optional: the source files a landing can move under an approved head
      - source: '^(?:apps|packages)/'
        flags: ''
```

The session that owns the pull request (its builder, or a lead on its own pull request) runs `crewmill-task request-checks pr:<N>` once per review round, after its local checks, with everything committed and pushed.
With `kind: label` the command removes the label if it is on and adds it again, so each new head gets a `labeled` event; the project's workflow runs the heavy jobs only on that event for that label, and a `synchronize` runs only the cheap stage.
With `kind: dispatch` it dispatches the named workflow on the head branch with the inputs `sha` and `pr`.
The command records the head it asked for in the factory's state and refuses a head already requested, unless a check never ran on it past the grace, when it asks again.
It then waits up to `graceSeconds` for every `alsoRequired` and requested check to have a run on that head (a skipped or cancelled run does not count), and says which are missing if one never runs, or that it could not read them.

The factory reads how the requested checks stand from the check rollup it already reads for the pull request, with no extra request per tick: a requested head is read again with the existing batched refresh until its requested checks pass, and any head while they are pending, since a check run created or finished later moves no timestamp.
A requested check with no run yet counts as running while the run holding the `alsoRequired` check is still pending, since on GitHub Actions a final gate job with `needs:` gets its check run only once its upstream jobs finish.
Once that run completed, a requested check that never appeared is missing.
A head on which every check in `checks` passed and no `alsoRequired` check is missing needs no request of its own, so a clean merge of the base branch that reuses a green result is not sent back for one.
The head's check notice waits for the same result: on a workflow whose push run and requested run report through one gate job, the push run's green is not the head's green.

Until the head has a request and every check in `checks` passed, no review is queued for it: the factory queues none, and `crewmill review` refuses a builder's request, naming what the head waits on (the lead may still ask, and is told).
A green ready head with no request is its owner's next step, not a wait on CI: `crewmill status` shows `checks not requested`, and the owner is nudged once per head after the hand-off wait for a CHANGES verdict (30 minutes, 15 for a priority pull request); a draft is not nudged while its builder works.
A requested head an `alsoRequired` or requested check never ran on past the grace is a stall: `crewmill status` shows `required checks missing on head` and the owner is told once.
Neither notice goes to the lead, and one whose owner is not live waits until it is.

### Check again after a landing moves source files

A requested check runs on GitHub's test merge with the base of its day, so a later landing that deletes or renames a file the pull request imports leaves it green and approved, and its queue draft fails on the moved import, with the drafts batched with it.
A project with `kind: label` that lists its source files in `checks.request.sourcePaths` (regular expressions on repository paths) has the factory check such heads again before they queue.
The loader refuses `sourcePaths` with `kind: dispatch`, since a dispatch run tests the branch head, not its merge with the base.
The automatic queue pass reads the base branch's landings on GitHub on every pass, so it sees a landing without waiting for the installation to fetch it.
When a landing deletes or renames away a matching file, the factory reads the checkout log of the run that decided the checks.
It requires both the approved head and a base containing the landing as the test merge's parents.
A reused pass on that merge counts regardless of when GitHub created the run.
If the factory cannot verify the pass it asks for the requested checks again, as `crewmill-task request-checks` does.
A stale checkout triggers the same guarded reopen as a workflow change, followed by another request after GitHub rebuilds the merge or the wait expires.
The lead hears about a stale retry and any hold lasting 30 minutes.
A pass that cannot read the landings queues nothing into the base, so a move is never missed.
It holds the head out of the queue until they pass again, and `crewmill queue` and `crewmill requeue` refuse it until then.
A head whose checks then fail stays out, and its owner is told once, or the lead when no live session owns it.
A pull request already in the queue is not taken out, and a landing that only adds or changes files asks nothing.
Without `sourcePaths`, nothing is asked again.

## Reviewed role reminders

List the exact `task.areas` file in `review.scriptReadMarkdown` and include `g6` in the default review gates.
Land that protection before adding any reminders.
The factory gate requires G6 on the current pull request head for this file, even after a clean merge.
A project publishing its own Review gates must enforce the same rule for edits, deletions and both sides of renames, refusing carry when the list may be incomplete.
Keep the index out of `carryPaths`.

When a finding recurs, the lead writes an original, plain sentence about the check a role should make.
Keep each project's advice in its own repository and leave pull request text, comments, verdicts, markup, links and control characters out.
Add this section to the area index with one row per reminder, using the builder label shared by its slots or the session role for a standing seat.

```markdown
## Reviewed role reminders

- backend 2027-03-31 Check both sides of each rename before selecting gates.
```

The date is the last UTC day to show the reminder.
Use letters, numbers, spaces, commas, apostrophes and hyphens, with a single final period, question mark or exclamation point.
The next heading ends the section.
The advisory heading and up to four complete reminders in file order share a limit of five lines and 1,024 UTF-8 bytes.
The factory reads a regular file of at most 256 KiB from the registered project's reviewed settings commit.
A missing or unreadable index leaves the prompt alone.

Report incorrect advice to the lead, who corrects or deletes the row by pull request.
A new session or fresh handover picks up a landed correction when it loads that revision.
An ordinary message or a resumed turn keeps the original session context.

## Reusing an approval

The default for a guarded path is a full G6 review.
A project can opt into a smaller review under its existing `review.policy` on the default branch:

```yaml
guardedDelta: { g6: true }
carryPaths:
  - generated/weights.json
```

`guardedDelta` lets the named gate read every changed line since its own approval at the delta's tier, even when the product's guarded-paths hook would widen that review.
The reviewer must consider interactions with earlier changes using the previous approval as context.
Set `needsG6Delta: true` to allow a delta after prior G6 approval on a product pull request labelled `needs-g6`, subject to the guarded-paths hook unless `guardedDelta.g6` is true.
Explicit class risk, risk labels, a full review requested through `delta: { g6: false }`, forks, unreadable changes, script-read Markdown and paths containing a `..` segment still require full review.

`carryPaths` defaults to empty and accepts exact repository-relative file names from the base branch's `.factory/project.yml` only.
A pull request cannot add its own exception.
List only generated files such as weight files that have no effect on limits or behaviour.
Both gates can skip reading the entire change when only those files change, so keep budgets, executable inputs and configuration off the list.
The factory rejects script-read Markdown, the project file and workflow files.
Its gate checks both pinned trees with rename detection off and requires an unchanged merge base.
Only regular non-executable files qualify, including both sides of a rename.
A fork needs approval on its exact head.

A project publishing its own Review gates check must implement the same rule before enabling carry.
Publish the check with the configured App on the exact head with the pull request number as its external ID.
On success put `review-carry-v1 <PR number> <head> <G5 source> <G6 source>` alone on the first line of the summary.
Use full lowercase commit IDs and a single dash for a gate without a carried approval.
Build the line from the gate decisions alone and keep all human-readable text on later lines.
Only a passing check can satisfy the merge job.
To spare a repeated review while the other gate still owes a verdict, publish a neutral check named by `product.reviewGates.carryName` after the failing check, with the same App, PR and head.
Use one summary line per decision, for example `- G5 carried from <full commit id>` and `- G6 not carried from <full commit id> [patch]: changed`.
Without a separate check, put the versioned line alone in `output.text` on failure.
A request ignores the failure summary and asks again if it cannot verify the decision.
Only projects without a carry list can still use the short legacy product approval block while upgrading their publisher.
The merge job still requires that check to pass, so a check that requires a new verdict keeps the pull request waiting.

## The review-gate check

The project publishes a required check (the review gates) that passes only when the exact head has the G5 verdict and, when its paths need it, the G6 verdict.
The factory reads the same rules from the project file, so its merge job, its status report and the project's check agree.
Put the paths that control review ahead of broader settings, code and documentation classes.
Require G6 and set `risk: [g6]` so later edits get a full security review, including both sides of a rename.
Cover `.factory/project.yml` (especially `review`, gate publishers and queue settings), the queue rules, review workflows, publisher code and CODEOWNERS.
Give local imports that decide approvals, carry, scope or publication the same full review as the workflow that runs them.
This works with one owner because the security reviewer posts a verdict on the exact head.
Keep the gate unless the trusted check and merge job can prove from both regular files at the merge base and head that only known operating limits changed.
Treat unreadable files, ambiguous YAML and renames as protected changes.
`crewmill doctor` warns by repository name if the loaded policy gives its own project file no review gate or drops G6 for that path despite requiring it by default.
In this repository, only an edit confined to existing numeric session or weekly limits in `usage` can bypass G6 in the project file.
`crewmill config apply` stores local operating overrides outside the checkout.

A product whose review gate distinguishes safe project YAML edits may implement `guarded-config <repo> <base> <head> <yaml-module>` in its existing input script.
The command must compare the exact head to its merge base and return JSON `false` only when the change does not need G6.
Under an explicit `review.policy`, a single-file `.factory/project.yml` edit targeting the default base branch that `guarded-config` returns `false` for drops G6 and requires G5 when `g5` is in `review.policy.default`.
When the product's review-gate App has completed on that exact pull request and head with a passing `review-free: <classes>` summary and neither G6 labels nor objecting verdicts apply, the factory treats the head as needing no review gates.
The factory retains the regular path rule if the comparison fails, the check run is absent or superseded, or the command is absent.
`crewmill status` shows `carried from <sha>` for an approval the gate confirmed on a later head.

## Example

A project `acme/shop` with builders `backend` and `frontend` would carry, on its default branch:

```yaml
version: 1
preset: team
product:
  repo: acme/shop
  base: main
  queueChecks: [CI result]
builderSeats:
  - { role: backend, slots: 2 }
  - { role: frontend, slots: 2 }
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

Every section it leaves out takes its default ([Project file defaults](../reference/project-file-defaults.md)), and its four seats are `backend-a`, `backend-b`, `frontend-a` and `frontend-b`.
