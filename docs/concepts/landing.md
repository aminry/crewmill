# Landing

The factory lands a project's approved pull requests through a merge queue and keeps the base branch green after they land.
This page covers a project's landings; the factory's own repository lands as [Landing a factory pull request](../contributing/landing.md) describes.

```mermaid
flowchart LR
  ok["Approved and green head"] --> gate{"Queue gate hook<br/>(optional)"}
  gate -- "passed" --> q["Merge queue"]
  gate -- "failed" --> back["Builder told,<br/>with the runs"]
  q --> draft["Queue draft on top<br/>of the base branch"]
  draft -- "green" --> base[("Base branch")]
  draft -- "red" --> dq["Dequeued: owner told"]
  base --> net["Main safety net:<br/>full runs after landings"]
  net --> health{"Main health"}
  health -- "red" --> stop["Stop the line:<br/>route, quarantine, revert"]
  health -- "green" --> go["Starts continue"]
```

## The merge queue

A project lands its pull requests through a merge queue (Mergify).
The factory asks for the first queue entry when the project's review-gates check and pre-queue checks pass on the exact head, tracks the queue command, reports dequeues and red queue drafts to the owning builder, and starts a reviewed revert when a landing turns the base branch red and its builder has not fixed it.
A project whose pre-queue checks run on request can list its source files, so that after a landing that deletes or renames one the factory asks those checks again on each approved head they last passed on before it, and queues the head only once they pass on the new base ([Requested checks](../guides/project-file.md#check-again-after-a-landing-moves-source-files)).

## The queue gate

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

## Main safety net and main health

After landings, the factory starts the project's full CI on the base branch once enough time or enough landings have passed since the last full run (`mainSafety` in `.factory/project.yml`).
Main health (`mainHealth`) reads the finished full runs, and the main push runs and merge queue drafts the project declares as sources.
A full run's failed tests come from its per-test report, read from the project's `full-run-report` hook when it declares one and from the run's artifact otherwise; a run neither gives a report for is `report unreadable`, counts as red with what its log shows, and pauses no starts.
It turns red when the same test fails on two commits, a test fails every try on a main push run, a test fails in the queue drafts of two unrelated pull requests, more than five tests fail, a budget or coverage step fails, or no full run has been green for 24 hours.
While it is red, the issues that name a failing test get the `main-red` and priority labels, one standing issue records the streak, and, when the failures are not contained, new starts pause in the affected areas for up to two hours (bug, flaky, `main-red` and exempt-wave tasks still start).
A landing that turns the base branch red reaches its builder, and gets a reviewed revert after 15 minutes when nobody has fixed it.
See [Main CI safety net](../../scripts/factory/README.md#main-ci-safety-net) and [Main health](../../scripts/factory/README.md#main-health-stop-the-line) in the factory reference for every rule.

## Refresh pull requests after a workflow lands

The collect tick tracks changes to `pull_request` workflows on the product's default branch.
Its first pass records the current base.
When a workflow changes, the factory checks which open pull requests into that branch still have an older test merge.
It defers queued pull requests and pending factory queue requests for the same head.
It skips forks and merge-queue drafts.
If a pull request conflicts with the current base, the factory tells its live owner to merge the base and resolve the conflicts.

Mergify and GitHub test the merged result with the base branch's workflows before landing.
The factory skips a repeat run when every required reviewer approved the current head and every check the current base requires for queue entry passed on that head.
A new or renamed check without a passing result still needs a refresh, as does a pull request whose queue settings or checks the factory cannot read.
Direct landing without a queue keeps the refresh.

The factory closes and reopens each remaining clean, stale pull request without pushing to its branch.
GitHub builds a fresh test merge and starts Draft checks on the `reopened` event.
This requires Draft checks to subscribe to that event.
The factory records the close before sending it, so the collector preserves the task claim and the next pass can recover an interrupted reopen.
If a close receipt is lost, the factory verifies the close against the latest GitHub timeline event and its writer before reopening.
The queue lock protects the local reservation.
Automatic queue requests and both manual queue commands wait for the reopened head's own `Pre-queue checks`, including one automatic retry, because the previous pass can still appear green.
A pass lets the factory queue the head automatically once the other gates pass.
A failed repeat, a refused retry or a missing job goes to the lead once.
The hold stays until the job passes, the head changes, the pull request closes or active verification reaches 24 hours.
The queue still enforces its own requirements after expiry.
A later ordinary close still releases the claim.

## Staging and release

The factory can reset a staging environment's budget counters under hard limits (recipes in the project file, a lock, a daily cap and an ask for the owner past the cap).
Releases to production run through `scripts/program/release.sh`: a plan that prints a digest, then a deploy that freezes merges, runs the project's staging gate, deploys, awaits the production smoke check and records rollback points.
Only the desk runs a release, and production changes need the owner.
