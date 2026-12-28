# Factory CI and the contract suites

This page is for contributors: what the factory's own CI runs, how the tests see a project, and how each project's contract suite guards a factory change.

```mermaid
flowchart TB
  subgraph hosted["GitHub-hosted CI (public, no secrets)"]
    tlt["Typecheck, lint and tests<br/>against the example project"]
    lsp["Setup on Linux<br/>from a fresh clone"]
    pt["Public text"]
    fcr["Factory CI result"]
    tlt --> fcr
    lsp --> fcr
  end
  subgraph inst["The installation (private logs)"]
    cr["crewmill contract-runs"]
    p1["Contract: project 1"]
    p2["Contract: project n"]
    cr --> p1
    cr --> p2
    p1 --> crs["Contract runs"]
    p2 --> crs
  end
  pr["Factory pull request<br/>or queue draft"] --> hosted
  pr --> inst
  fcr --> q{"Merge queue rule"}
  pt --> q
  crs --> q
```

## What CI runs

Only `pull_request` and `push` start the factory's CI workflow, with a read-only token, and every action is pinned to a full commit.
Where `Typecheck, lint and tests`, `Contract projects` and `Factory CI result` run depends on the repository's visibility.
In a public repository they run on GitHub-hosted `ubuntu-24.04` runners, which cost a public repository nothing, with no secret.
In a private repository, which no outsider can fork and which pays for hosted minutes, they run on the label `crewmill`, the dedicated run-once factory slots.
On a slot each job first verifies that its slot started with fresh writable mounts and fails if not, and it reports the slot's resource use.
No job uploads an artifact; `scripts/factory/test/ci-workflow.test.ts` holds all of this.
Factory CI installs dependencies into a fresh pnpm store for each job and disables Actions cache restoration.
`Typecheck, lint and tests` stops after 30 minutes, and each `Contract of ...` job after 20.

`Setup on Linux` runs a first install's setup plan and then its installation step as a person runs them on Linux (`scripts/ci/linux-setup-plan.ts` and `scripts/ci/linux-install.ts`), and `Factory CI result` needs it.
It always runs on a GitHub-hosted `ubuntu-24.04` runner, in a private repository too, since it starts the runner user's own systemd user manager with `loginctl enable-linger`, which a factory slot's container cannot.
It gets pnpm with `corepack enable pnpm`, as `scripts/setup.sh` tells a Linux user to, clones the checkout's head afresh, and gives the run an empty home folder with no `XDG_RUNTIME_DIR`.
Then it runs `scripts/setup.sh acme/shop --dry-run` and `crewmill setup --plan --json` from that home folder, once as a first install and once for an installation whose app and product checkout exist, so the `jobs` and `verify` steps plan too.
A stand-in `gh` serves the example project as `acme/shop`, and every macOS-only command (`launchctl`, `sw_vers`, `security`, `brew`, `getconf DARWIN_*` and others) is a tripwire on the `PATH` that records its call.
The job fails when the plan runs one of them, when its output names a `~/Library` path, a property list, launchd, `sw_vers` or a Homebrew install, when systemd's user manager does not answer, or when the plan does not name the systemd user units it installs.
`scripts/factory/test/setup-linux-plan.test.ts` holds the same plan to the same checks on any host, with the system read as Linux.

The job's second step makes a new user, whose home folder and systemd user manager are a new machine's, and removes it at the end.
As that user, from their home folder, it clones the checkout's head and runs `scripts/setup.sh acme/shop --only installation --yes`, so `install.sh` installs the app's and the product's packages and loads the collect job.
The product is the example project with a `package.json` that pins pnpm and one local package, so its install runs too.
Then it lands a commit on the factory's `main` and restarts the collect job, whose `update.sh` runs from `/`, as systemd starts it, and publishes the new release with its packages.
GitHub is local: the stand-in `gh`, a stand-in `ssh` for `git@github.com:` that serves bare repositories in the run's folder (the user's `core.sshCommand`), and a bare repository as the factory's origin.
The step fails when setup or the update fails, when pnpm refuses its version (`ERR_PNPM_BAD_PM_VERSION`), when an install leaves no packages, when the collect job is not loaded and enabled, or when anything runs a macOS-only command.

The project contract suites (`Contract of ...`) always run on the factory slots, because each needs a project's deploy key.
Their listing fails for a merge-queue draft that holds a fork's pull request, or a member GitHub does not place in this repository, so no `Contract of ...` job runs a fork's code.
They run only for a pull request from a branch of this repository, since a fork's pull request gets no secret, and only while the repository variable `FACTORY_CONTRACT_CI` is not `off`; otherwise `Factory CI result` needs the checks alone.
Those conditions do not keep a fork off the slots: a fork's pull request runs the workflow file from its own branch, so it can drop them or name `crewmill` on any job.
What keeps forks off is that no factory slot is registered to a public repository, and that GitHub asks a person before it runs any outside contributor's workflow (the fork pull request approval policy `all_external_contributors`).
`crewmill doctor` reads both from GitHub for the factory's and the project's repository and alerts when a public one has a self-hosted runner or another approval policy.
So the contract suites must leave the workflow, or `FACTORY_CONTRACT_CI` be `off`, before the factory's repository is public.
If the factory slots are offline, a pull request's required check waits until a slot returns; setting `FACTORY_CONTRACT_CI` to `off` does not release a run whose `Contract of ...` job is already waiting, so cancel that run and start a new one.

## Tests and the example project

The factory starts without importing code from a project checkout.
Its tests and typecheck need no project either: `pnpm test` runs against the example project in [`scripts/factory/example-project/`](../../scripts/factory/example-project/), a small project that declares every piece the factory reads (settings, a plan, an input command and an operator command).
Before a test run, `scripts/testing/example-project.ts` copies it into the run's temp folder as a Git checkout and names it with `FACTORY_PRODUCT_DIR`, as a real installation names its project checkout.
To change what a test sees of a project, change the example, not the test.

```
pnpm install --frozen-lockfile
pnpm typecheck && pnpm lint && pnpm test
```

The tests that run a real project's own hook code through the factory are the contract suite in [`scripts/factory/contract/`](../../scripts/factory/contract/README.md).
A project keeps its suite in its own `.factory/contract/`, and a run stages those TypeScript files into the factory checkout.
It needs a project checkout at `product/` (ignored by git), either a clone or a link to one, with its packages installed.
The project pins the files, commands and test dependencies the factory relies on in its own contract test.

```
git clone <the project repository> product
(cd product && pnpm install --frozen-lockfile)
bash scripts/ci/stage-contract.sh product
pnpm test:contract && pnpm typecheck:contract
```

On an installation, `crewmill contract local [--project <id>] [--ref <factory ref>]`, run in a factory checkout, does all of this for every other enabled project, or the one named, from fresh clones in the scratch root ([Working on the factory](../../README.md#working-on-the-factory)).
It reads the project list and each project checkout's origin as `crewmill contract-runs` does, and runs each suite with the same steps (`runSuite` in `scripts/factory/contract-runs.ts`), so a builder sees a break before review instead of on the installation's run after approval.
It takes the same turn for each suite (`takeTurn`), on the pulls lane's terms but waiting for it, posts no status, keeps no test times and removes its clones while keeping the log for each suite.
The rerun line uses the two commit IDs, setting both the project checkout and its origin default tracking branch to the recorded project commit.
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

## Contract runs on the installation

A public factory repository cannot hand its CI a project's deploy key, and anyone can read its logs, so an installation can run the contract suites itself instead.
`crewmill contract-runs --write`, every minute from `scripts/factory/contract-runs/install.sh on`, does so for the factory's own project only, and only while `contract-runs.on` is in that project's home.
It works in two lanes, each a process with a lock and a state file of its own, so a queue draft never waits behind a pass of pull requests:

- the queue lane runs the merge queue's drafts, and runs in every tick, so a new draft starts within a minute;
- the pulls lane runs pull requests and the base branch, started apart at most every 5 minutes, for at most 3 heads and 20 minutes of new starts a pass, closest to landing first (below).

The two lanes' runs take turns, one suite at a time on the installation (`takeTurn` in `scripts/factory/contract-runs.ts`), since two suites at once on a loaded host took a contract test past its time limit, and a failed run on a queue draft takes it out of the queue.
A queue run claims the next turn and waits for the run in flight to end, for up to 30 minutes; otherwise its pass ends and a later tick tries again.
So a run of a pull request in flight holds a draft for as long as it takes: a hung one could outlast the merge queue's 60-minute check timeout (`checks_timeout` in `.mergify.yml`), though measured runs take 2 to 5 minutes.
A pulls run starts only while no queue run waits or runs, and never waits itself: its pass stops, and the next pass goes on.
So a queue draft waits for at most the one run in flight, and the turn's locks live in the factory home, so a scratch installation takes turns only with itself.
A builder's `crewmill contract local` takes the same turn for each of its suites on the pulls lane's terms, except that it waits for the turn rather than stopping.
Each installation lane takes a priority lock in the shared scratch root when a suite is due, before asking for its turn, and releases it when that attempt finishes or gives up the turn.
While either lane holds one, the task runner defers new builders across projects, local contract runs wait and builder Vitest runs wait before starting workers.
Work already running finishes normally.
A dead holder stops counting, and the next run reclaims its lock.
A lane that finds the priority lock busy or unreadable warns and takes the usual installation turn, which still serializes suites.
Builders honor only an approved scratch root.
A local Vitest start prints its wait and exits with an error after an hour if the reservation persists.

While `pnpm test:contract` runs, a sampler (`scripts/factory/host-pace.ts`) measures every 3 seconds how much longer than its CPU time the host takes to run 300 ms of busy work, and the run's log gets a `host pace:` line naming the slowest stretch of at least 10 seconds.
A contract test bounds a chain of real processes by the clock, while the installation's host also runs every session's own work: in bursts the load average smooths over, a test's children there ran five to twenty times slower than on a quiet host, past their test's bound (issue 148).
So a suite that fails while the host ran work at a third of its speed or slower over such a stretch is not judged: its status stays running, the job's log says it runs again, and a later pass runs it again, up to twice (`STARVED_RERUNS`).
A failure on a host that ran it at its own pace is judged at once, and a head the host starves on every run is judged failed on its third, with the starving in its reason, so a lasting shortage of capacity still shows as a failure.
The suite also takes fewer Vitest workers the busier the host is when it starts (`testWorkers` in `scripts/testing/workers.ts`): it keeps back as many free cores as the load average for the host's other work, since a suite that took every free core ran its own chains of processes up to twice as slow, and the log's `contract tests:` line names the workers and load it started with.
Each lane keeps its last 250 suite attempts in its contract state file under `runs`.
Each row names the head, context, private log, start and end in UTC, one-minute load at test start (`load1`), slowest measured stretch as a slowdown factor (`slowest`, null without enough samples), outcome and whether the host starved the suite.
The sampler matches stretches of at least ten seconds to individual test clocks from the reporter, including failed tests, and includes the part of each sampling interval inside a test.
Suite pace supplies the reading when no test spans a full window, when an older reporter omits start times or when the process fails without a timed failure covering a full window.
The host record gives the stretch endpoints in epoch milliseconds and sample count.
Separate processes with independent three-second timers start `true` and `git --version`, skipping a command while its previous child is still running.
Under `processStarts` the run records each command's longest successful spawn-to-exit time (`ms`) and start (`at`, epoch milliseconds), or null without a completed reading.
The longest timed-out or still pending launch per command appears separately in `unfinishedStarts` as a lower bound in the same units.
A failed command contributes no successful reading.
These timings include scheduling and program startup and help compare a slow test with swap and disk activity.
It summarizes pressure and I/O across testing and separately for sampling intervals overlapping the slowest stretch.
On macOS it records bytes swapped in and out and the highest interval mean disk service time in milliseconds from block storage counters.
On Linux it records memory stall percentages over ten seconds, pages swapped in and out and the highest interval percentage of CPU time in I/O wait.
A null counter means there was no usable pair of readings.
The update field records publication of an app during the attempt or in the preceding ten minutes when the installation link is available.
A retry names the earlier log in `rerunOf` and records the cause in `rerunKind` (starvation or a project branch move).
`crewmill status` counts approved heads and queue drafts waiting for suites since first seen eligible, names the longest wait, and counts actual starvation retries in the retained history.
It counts suites that reached a threefold slowdown among the last 20 measured runs at any load, including passing runs, combining lanes by start time.
The target is at most two in twenty.

A queue draft's reruns must also fit inside the merge queue's 60-minute check timeout (`checks_timeout` in `.mergify.yml`, `QUEUE_CHECKS_TIMEOUT_MS`), counted from when the draft opened: Mergify takes out a draft still pending then, with no reason anyone can act on (issue 172).
So the queue lane runs the drafts in queue order, lowest number first, since the front draft's timeout comes first and the drafts behind it hold its pull requests and cannot land before it.
A draft the host starved runs again at once, before the lane moves on and whatever the pass budget, so a pulls run cannot take the turn between two ticks; it first asks GitHub whether the draft is still open at that head, and one Mergify closed or rebuilt meanwhile does not run again.
A rerun starts only while it leaves time over (`rerunSlack`), taking each run to last as long as the starved run did: the draft's own runs still owed must end 5 minutes before its timeout, and so must those of each listed draft behind it that still owes runs (one held, unread or already failed owes none) which would end in time without the rerun, so one draft's reruns never push another past its timeout.
The rerun waits for its turn no longer than that time over.
When no rerun fits, the suite is judged failed on its last starved run, with the starving and the timeout in its reason, before Mergify's timeout would take the draft out silently.
A first run always runs, since there is nothing yet to judge.
A draft with a failed suite runs none of its other projects' suites, since it cannot land: they would only hold back its `Contract runs` failure, maybe past its timeout, and take the turn from the drafts behind it.

Each lane runs each other enabled project of the installation, in the registry's order, once per head (a suite that failed against a project's default branch also runs again once that branch moves, below):

- in the queue lane, against each of the merge queue's draft pull requests (a draft from Mergify's bot on a `mergify/merge-queue/` branch: `isQueueDraft` in `scripts/ci/contract-projects.ts` for Factory CI and `workItems` in `scripts/factory/contract-runs.ts` here, kept in step), at the draft's own head, which already holds main and the rest of its batch, with the `Contract pair:` lines of every pull request it holds;
- in the pulls lane, against each open factory pull request from a branch of the factory repository, at its merge ref, and against the base branch.

Each run takes minutes and a pass runs only a few heads, so with many open pull requests the order decides what lands first.
Each pass runs its heads closest to landing first (`workItems`):

1. the base branch, so steady pushes cannot hold off its incident (once it has a result it runs nothing);
2. ready pull requests whose required review gates approved the head, by the collector's state (`approvedAt`, as `crewmill status` counts an approval);
3. ready pull requests awaiting review;
4. draft pull requests.

Within each of the last three, the head that has waited longest runs first, counted from when a pass first listed it (`waiting` in `contract-runs.json`), then the lowest number.
When the collector's state cannot be read, no pull request counts as approved, and the ready ones run by their wait alone.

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

Each result records the factory merge tree and the project commit it ran on, and the run's log names both.
A suite that failed on a pull request or the base branch against the project's default branch runs again once that branch is at another commit than the one the run used (`projectRerun` in `scripts/factory/contract-runs.ts`).
So a project that lands the change a factory head's contract test needed on its default branch, rather than as a paired pull request, gets that head a new run without a push to it, and its statuses follow the new run.
It runs again at most once for each commit the branch is at, even when the run's own fetch found the branch moved once more, and at most 3 times for one head and project (`PROJECT_RERUNS`), since a head that fails for its own reasons would otherwise run again on every commit a busy project lands, each run holding the contract turn; after that the failure stands until a new head.
A rerun of a suite the host starved gets its starved reruns again, as a new judgement.
The job's output names the commit the suite failed on, the one the branch is now at and which rerun of the 3 it is, and the new run's log names both commits; the `Contract runs` status goes back to running at once.
A pass reads each project's branch at most once, with `git ls-remote`, and only for such a failure; a pass that cannot read it runs nothing again.
A suite paired with a project pull request does not run again this way, and neither does a queue draft's, since a failed draft has left the queue.
A base branch that fails again tells the lead nothing more, since its incident goes once per commit of the factory, and a pull request's owner already heard of its head.

Each project gets a commit status `Contract: project <n>`, its place in the registry, with one word: running, passed, failed or not affected.
No status carries a project's name, its output or a link.
A further status, `Contract runs`, is passed once every project passed or was not affected (at once when the installation has no other project), failed once one failed, and running until then.
The merge queue requires it on the draft it tests (`.mergify.yml`), so a pull request lands only once the suites passed on top of main and its batch, as the CI job's run on a queue draft did.
Unlike `Factory CI result`, it is a bare commit status that no app pins, so anything that runs with the owner's login could post it: the same trust boundary as the runs themselves.
A red run on the base branch also sends the lead one `INCIDENT contract-red` line with the log's name, once per commit, since it means a landed factory change breaks a project.
A red run on a pull request's head tells its owner once per head, with the failing suite, the first failing test and the log, through the check notices ([Wait for the pull request checks](../../scripts/factory/README.md#wait-for-the-pull-request-checks)).
The full output stays in `contract-runs/` in the factory project's home, readable only by the owner, with the results in `contract-runs.json` (pull requests and the base branch) and `contract-runs-queue.json` (queue drafts).
Each run that reached the tests also keeps the duration and time limit of every test that passed in `contract-test-times.json` in that home, for the last 20 runs of each of the installation's current projects (`scripts/factory/contract-times.ts`), since a test that creeps toward its limit is otherwise found only when it fails.
A failed or timed-out test is left out, since its run is already red and a head that hangs its tests would otherwise use up each test's one alert, and so is a run the host starved, which measures the host and runs again.
The duration is Vitest's, which includes the test's `beforeEach` and `afterEach` hooks, so a test with heavy hooks reads somewhat closer to its limit than its body alone runs.
The suite's `test-times-reporter.ts` writes one line per test into the run's log while `FACTORY_TEST_TIMES=1`, which only the installation's runs set, so a project's own CI output stays as it was; a log with no such line, or one of another shape, is skipped with one line in the job's output.
`crewmill status` lists each test whose slowest kept run used over 60% of its limit, with its median and maximum, so the lead can file it as flaky before it fails, and the watch tells the lead once for each test that passes 80% (`contract-test-slow`).
While `contract-runs.on` is there, the merge job also requires every project to have passed, or not been affected, on the exact head, so a failed run holds the pull request as a failed `Contract of ...` job does, and only for the installation's current projects and the pull request's current pair lines.
Each pulls pass keeps the order it takes the heads in (`order` in `contract-runs.json`), so the merge job names where a head waiting its turn stands: `the contract runs are queued on <sha>, 3 heads ahead`, counting the heads ahead of it in that order that still owe a run, or `next in line`.
A head that has started a suite and has none ahead is `still running`.
The order is the last pass's, and the next pass sorts again, closest to landing first, so the count is an estimate that a head approved or marked ready since can move.
Until the CI job is switched off, the queue also accepts its `Contract projects` success in place of `Contract runs`, since `Factory CI result` then requires the CI's own suites.
Switch it off once the installation runs the suites, by setting `FACTORY_CONTRACT_CI` to `off` or `FACTORY_CONTRACT_PROJECTS` to exactly `[]`: either skips `Contract projects`, so only `Contract runs` lets a draft land.
The job sends the lead's incident with `paseo`, so `contract-runs/install.sh on` puts it on the job's `PATH`.
