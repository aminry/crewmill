# Contract tests

A project's contract suite runs its own hooks against the factory.
The project owns the suite in its `.factory/contract/`, and `scripts/ci/stage-contract.sh` stages its TypeScript sources into this directory in a disposable factory checkout.
Prepare the product checkout at `product/` with its dependencies installed and its `origin/HEAD` set to the project revision under test.
Run `pnpm test:contract` and `pnpm typecheck:contract` from the factory checkout with the staged files.

Two CI runs and an installation job use it.
The project's CI runs its candidate tree against the factory's main branch.
The suite reads the project file as a job does, leaving out a field the factory does not know, so the project's CI also runs `node --experimental-strip-types scripts/factory/project-cli.ts validate <checkout> <commit>` from the factory checkout, which rejects one: without it a misspelt field is ignored rather than failing the pull request.
Factory CI runs each project that `FACTORY_CONTRACT_PROJECTS` lists against a factory pull request's merge tree, at the project's default branch or the merge ref of the open pull request a `Contract pair:` line names ([Factory CI and the contract suites](../../../docs/contributing/ci.md)).
An installation's `crewmill contract-runs` runs every other project of the installation the same way, for a factory repository whose CI cannot hold a project's key ([Contract runs on the installation](../../../docs/contributing/ci.md#contract-runs-on-the-installation)).
A builder runs the same suites against a factory commit before review with `crewmill contract local` ([Tests and the example project](../../../docs/contributing/ci.md#tests-and-the-example-project)).

The factory's own `pnpm test` suite uses the neutral example project in `scripts/factory/example-project/` and covers how the factory runs, validates and routes hooks.

## Child process timings

Installation contract runs log a `contract child times:` line for a failed test or one that takes more than half its timeout and launches children through Node's child_process APIs.
The children appear in launch order, with the API and elapsed milliseconds from launch to exit (through return for synchronous calls).
A child still running when the test ends has no `ms` yet.
A child launched with `spawnSync` can report its import duration by writing a line such as `contract import ms: 123.4` to captured stderr.
The reporter records the rounded `importMs` and leaves that line in the test's stderr buffer.
Concurrent tests are excluded because the worker cannot reliably attribute overlapping calls.
Node's custom promisified exec and execFile bypass the wrappers.
Only direct children of the test worker are timed.
To see these diagnostics locally set `FACTORY_TEST_TIMES=1` when running `pnpm test:contract`.

## Factory jobs v1

A project's tests enumerate the factory's jobs with `crewmill jobs list --json` (from the factory checkout, `node --experimental-strip-types scripts/factory/factory.ts jobs list --json`).
Searching the installers' text, such as for `install.sh` files that write a property list or call `factory_job`, is not supported: the installers change without notice, and the list does not.
The output is version 1 of [`jobs-list.schema.json`](jobs-list.schema.json), generated from the one table of jobs (`platform/jobs.ts`) that the setup step reads too, so a job the factory can install is always in it.
For example:

```json
{
  "version": 1,
  "jobs": [
    {
      "name": "reviews",
      "label": "{prefix}reviews",
      "group": "reviews",
      "category": "core",
      "installer": "scripts/factory/recycle/install.sh",
      "install": ["on"],
      "remove": ["--uninstall"],
      "product": true,
      "runtime": null,
      "setup": true
    }
  ],
  "hooks": [
    {
      "installer": "scripts/factory/fleet/install.sh",
      "hook": "runner-fleet",
      "install": ["on"],
      "remove": ["off"]
    }
  ]
}
```

- `jobs` has one entry per scheduler job, and `name` is unique in it.
  An installer that installs two jobs (the dashboard and its truth job, or the task runner and its review job) has an entry for each, with the same `installer`, `install` and `remove`.
- `label` is the job's launchd label or systemd unit name, with `{prefix}` standing for the installation's job prefix (`factoryJobPrefix`, with a named installation's name added).
- `group` is the table entry a job belongs to, the setup step's job id for those it handles: the dashboard and its truth job share one.
  One installer can cover more than one group (`recycle/install.sh on` puts in both `recycle` and `reviews`), so what a run of an installer does is its `installer`, `install` and `remove`, not its group.
- `category` is `core` for the jobs every installation runs and `optional` for the ones an installation chooses.
- `installer` is the path from the factory checkout's root; run it with `install` to install the job switched fully on, and with `remove` to remove it.
  The top-level `scripts/factory/install.sh` installs the collect job and the app every other installer needs, so run it first; its `remove` also takes out the project's retired jobs and the `crewmill` command wrappers, so run that last.
- `product` says whether the job's environment names the product checkout beside the app (`FACTORY_PRODUCT_DIR`).
- `runtime` names the agent runtime a job is for alone (`paseo` or `standalone`), or is `null`.
- `setup` says whether `crewmill setup` detects and verifies the job; the lead installs the others by hand.
- `hooks` lists the factory's installers that run a project's scheduled operation (`hook`, such as `runner-fleet`) to install the job, whose label the project chooses.

A change that would break a reader raises `version`; validate against the schema in the factory checkout under test rather than a copy, since a new field joins it.
The factory's `jobs-list.test.ts` holds the list to every `install.sh` the factory ships and runs each installer with the listed arguments, checking the jobs it puts in and takes out and their product checkout.

## Published fleet spend v1

The optional `ops.fleetSpendReport: fleet/spend.json` declaration identifies a regular JSON file under the project's own `FACTORY_HOME`.
The version 1 report is UTF-8 and at most 1 MiB, with one row per published UTC day.
For example:

```json
{
  "version": 1,
  "days": [
    {
      "day": "2026-12-11",
      "asOf": "2026-12-12T00:01:00Z",
      "spent": 5.48,
      "reserved": 0,
      "otherSpend": 4,
      "cap": 45,
      "launches": 184
    }
  ]
}
```

- `day` is a unique, real UTC calendar date in `YYYY-MM-DD` format.
- `asOf` is the UTC time the publisher calculated the row, in ISO 8601 format with seconds and a trailing `Z`, optionally with three fractional digits.
  It must be on or after `day`.
- `spent` is the fleet-machine spend attributed to the day, and `reserved` is additional outstanding fleet-machine spend reserved against its budget.
- `otherSpend` records the other spend counted against the same daily cap, and `cap` is the applicable daily cap.
  Each monetary value is a finite, nonnegative USD number, and the sum of spend, reserve and other spend is finite.
- `launches` is a nonnegative safe integer counting launches on that day.

Publish by atomically replacing `fleet/spend.json` in a real `fleet` directory.
The factory refuses symlinked directories or reports and non-regular files.
Keep the current day and available historical days, including the previous seven complete UTC days for the weekly report.
Calculate a completed day's row at or after that day's end, including the bounded spend of any machines that ran across midnight.
The factory displays publisher figures without calculating machine prices or reserves, and its weekly total covers only the published rows.
A later publication of yesterday's row refreshes the fleet section of the written daily report while preserving the session cost report.
The on-demand reports always use the latest publication.

An absent declaration, file or day yields `not published`, and invalid data or an unsupported version yields `report unreadable` without stopping the commands or sending an alert.
The example project declares the file, and the factory's `fleet-spend.test.ts`, `cost.test.ts` and `project-file.test.ts` exercise its validation, optionality and command wiring.
The publishing project can test its own computation and the report against the factory's `parseFleetSpend` reader using its contract suite.

## Test areas v1

A project that enables `mainHealth` can optionally declare a read-only operation in `.factory/project.yml`:

```yaml
ops:
  testAreas:
    id: test-areas
    source: product
    entrypoint: scripts/ops/test-areas.mjs
```

The factory runs the operation from the reviewed product checkout using the same entrypoint checks as its other hooks, with no arguments or stdin and a 30-second command timeout.
Exit zero and print exactly one UTF-8 JSON object to standard output, as follows:

```json
{
  "version": 1,
  "testFiles": {
    "tests/checkout.spec.ts": ["checkout", "payments"]
  },
  "jobs": {
    "Checkout shard (2)": ["checkout", "payments"]
  },
  "ignorePaths": ["docs/**", "*.md"],
  "areas": {
    "checkout": {
      "paths": ["src/checkout/**", "tests/checkout/**"],
      "labels": ["epic:checkout", "area:checkout"]
    },
    "payments": {
      "paths": ["src/payments/**", "tests/payments/**"],
      "labels": ["epic:payments"]
    }
  }
}
```

- `testFiles` maps a repository-relative test file to one or more declared area IDs, and can be empty when path patterns suffice.
- Optional `jobs` maps an exact Actions job name to one or more declared area IDs for coverage gaps reported in `unreadJobs`.
  Include every area whose tests could run in that job, or omit the job when its coverage is unknown.
  Job names are 1 to 300 characters without control, format or line-separator characters.
- Optional `ignorePaths` lists up to 100 repository-relative POSIX glob patterns for safe-to-ignore non-code paths (such as docs) when judging stacked queue draft requeues.
  Patterns use the same character, segment and wildcard rules as `areas` paths, except catch-all patterns whose every segment consists only of wildcards and dots (`*`, `**`, `**/*`, `*.*`, and similar) are refused.
  Declared `testFiles` and `areas` paths always take precedence over `ignorePaths`.
  Without `ignorePaths`, any unmapped changed path on a candidate pull request fails closed, so a candidate that also edits docs is not requeued until the project declares `ignorePaths`.
  Failing test mapping, main-health pause scoping and other-member blame never read `ignorePaths`.
- `areas` maps each area ID to its repository-relative path patterns and exact GitHub issue labels, plus an optional boolean `pauseOnly` (defaults to `false`).
  Patterns allow `*`, `**` and `?` with POSIX glob semantics.
  Paths and patterns use letters, digits, `_`, `.`, `@`, `-` and `/` (plus the pattern wildcards); absolute paths, empty segments, `.` and `..` are invalid.
  Explicit test file mappings take precedence over glob matches, and all matching areas otherwise count, including files of active `main-red` quarantine entries.
  When `pauseOnly` is `true`, main-health pause scoping still uses the area while stacked queue draft requeue ignores it: a failing test placed only in `pauseOnly` areas (or explicitly listing a `pauseOnly` area in `testFiles`) fails closed as unmapped, and a candidate path matching only `pauseOnly` areas (or explicitly listing a `pauseOnly` area in `testFiles`) fails closed without falling through to `ignorePaths`.
- An issue belongs to every area whose label list contains one of the issue's labels.
  Use the labels already attached to the project's tasks and include every area to which an issue's work belongs.
  A task whose known areas are disjoint from all failing areas can start during a pause.
  Unknown task areas are held until the pause lifts.
- Area IDs are 1 to 64 lowercase letters, digits, dots or hyphens, starting with a letter or digit.
  Exact labels are 1 to 100 characters, starting with a letter or digit, and may contain letters, digits, `_`, `.`, `:`, `-` and spaces.
  Paths are at most 240 characters.
  The report has at most 200 areas, 5,000 file mappings, 5,000 job mappings, 100 items in each list and 1 MiB of output.

Exit nonzero when the map cannot be supplied.
An absent declaration, refused hook, nonzero exit, timeout, malformed map, unmapped failing file, unmapped unread job or failed explicit budget or coverage check gives a whole-project pause when the containment threshold is exceeded.
The factory limits every pause to two hours, regardless of the hook's result.

The example project declares the hook and `main-health.test.ts` exercises the reviewed operation, file and label mapping and fallback.
A publishing project can test its hook's output against `parseTestAreas` in its contract suite.

## Full run report v1

A project that enables `mainHealth` and keeps a full run's per-test report in its own storage can declare a read-only operation in `.factory/project.yml`:

```yaml
ops:
  fullRunReport:
    id: full-run-report
    source: product
    entrypoint: scripts/ops/full-run-report.mjs
```

The factory runs the operation from the reviewed product checkout using the same entrypoint checks as its other hooks, with the installation's environment, no stdin and one argument: the run ID in decimal digits.
It never passes input from a pull request.
Each run has a 20-second command timeout, and all runs of one watch tick share 40 seconds; after a timeout the factory runs no more in that tick.
Exit zero and print the run's report to standard output, in the format of the `full-run-tests.json` file of the `full-run-test-report` artifact, at most 2 MB:

```json
{
  "runId": 123,
  "sha": "0123456789abcdef0123456789abcdef01234567",
  "attempt": 1,
  "tests": [
    {
      "file": "tests/checkout.spec.ts",
      "project": "chromium",
      "title": "checkout › pays",
      "outcome": "failed"
    }
  ],
  "partial": true,
  "missingShards": ["Checkout shard (2)"],
  "infraJobs": [
    { "job": "Checkout shard (2)", "step": "Upload reports", "attempt": 1 }
  ],
  "retrying": false
}
```

- `tests` lists the run's browser tests with their `outcome`; only `failed` counts, and a pass on retry is `flaky`.
- `runId`, `sha`, `attempt`, `partial`, `missingShards`, `infraJobs` and `retrying` mean what they mean in the artifact ([main health](../README.md#main-health-stop-the-line)).
  Print the report of the run's latest attempt.

Exit nonzero when the report cannot be supplied, such as when the storage has none for the run.
A nonzero exit, a timeout, a refused hook, output that is not such a report, or a report whose `runId`, `sha` or `attempt` is not the run's latest attempt makes the factory read the run's artifact instead.
When neither gives a report, main health records the run as `report unreadable` with the reasons in fixed words; it never repeats the operation's output or standard error.

The example project declares the hook, which reads a folder named by its environment, and `main-health.test.ts` exercises the reader, the artifact fallback, both failing, and malformed output.
