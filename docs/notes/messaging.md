# Messaging and reviews

## Confirm review requests reach the current seat

When a review is overdue after a reviewer was replaced, compare the recipient reported by `crewmill send` with the current roster and resend the outstanding heads as one request.
A pending review request once stayed in the replaced session and the successor had no prompt to act on.

## Identify the PR a queue draft tested

Read the queue draft title before acting on a failed queue notice.
The PR after “checking” is the PR under test, and the PRs in the stack describe its context.
When an Actions run is still in progress, the jobs log endpoint can return a finished job's log.
A stack failure once reached a builder whose PR appeared only in the context.

## Read the full record when verifying a ruling

When reviewing a quoted lead order, use `paseo logs <session> --json` and reference its item in the verdict.
Paseo's table view once shortened the order enough for a literal search to miss every occurrence.

## Keep agent notices tied to reviewed fields

When adding a notice, check every interpolated field against its source and use bounded, validated identifiers for external data.
A prior CI log parser allowed text from a failed test to reach a privileged session through the test name.
Review the exact notice and cover the boundary with a test.

When adding a routed watch kind or changing a notice's deadline, update the exhaustive route-table test and search for every assertion of the old notice text before running the focused checks.
The factory suite caught two stale safety-attribution deadline assertions and the missing watch route entries after the local focused checks passed (issue 453).

## Edit builder PR descriptions through the factory

Use `crewmill-task pr-edit` when editing a builder PR from a local body file.
The file may still contain the owner marker from an archived predecessor after revival, which once sent green CI and merge-conflict notices to missing sessions.
The task command verifies the live owner and stamps it over cached markers.
The merge and check-notice passes recover stale markers using the live claim, and log the repair.
In the shared factory repository, verify the archived predecessor's project identity before any automatic repair, since different projects can use the same branch slot and issue number.

## Register decisions on the factory desk

Route `OWNER:` through the lead, who answers directly or opens a decision for the owner.
Use `crewmill-task resolve <slug> --relayed --answer "<answer>"` to record a routine answer given in chat.
To pause pull request deadlines and merging, the current lead or desk runs `crewmill-task blocked <number> "<reason>"`.
Use `crewmill-task unblock <number>` to release it.
A builder's block records the reason and keeps deadlines running.
For an issue hold, the desk adds `--for owner` only when the owner needs to act.
Some asks stayed in chat and were missing from the dashboard.
Use the owner's local time when reporting status and generate persisted timestamps from the clock in UTC.
A guessed timestamp once put the sequence of events out of order.

## Let the factory judge merge eligibility

A factory PR lands when its exact head meets the checks and review rules in [Landing a factory pull request](../contributing/landing.md).
With the merge queue on, the merge job admits it to Mergify's queue, which tests it on top of main, so the head need not contain current main; with the queue off, it must.
When you merge main, compare the patches before asking reviewers to repeat their verdicts.
Only the merge job posts queue commands, each as a whole comment, since Mergify ignores one with prose around it.
A push or a description edit takes a queued PR out of the queue, so later links go in issue comments (the other project's Mergify cutover).
The merge job checks for an unchanged patch against the merge base when carrying an approval across heads, after a manual merge once proceeded even though its head was behind.

## Route a pull request only within its own project

When a notice finds a pull request's owner by its role line or branch, check that the pull request's `factory-owner-project` line names this project first.
The builders of an installation's projects share role names, and the factory repository holds every project's factory pull requests.
A factory pull request of one project once woke the other project's seat of the same role after its own session ended (issue 342).

## Recover actionable work from a gone pull request owner

A dequeue or CHANGES verdict for a gone builder records an adoption on the current pull request head and releases only that owner's claim on its linked open issues.
Verified red queue reports also record recovery in projects without stacked-draft auto-requeue.
The start job rechecks the pull request and sessions before launching a successor, which adopts the existing pull request.
Keep the recorded notice bound to validated repository, PR, head, session and review or queue identifiers, and leave current claims of other live sessions in place.
Product dequeue recovery requires Mergify's latest recent dequeue entry and collector observations of the unchanged head before admission and queued within that entry.
A lingering label after a push or requeue cannot establish this evidence.
The stacked-draft requeue pass takes precedence over the red report and missed-notice recovery for the entry it already requeued.
Projects with an `ops.testAreas` hook use ordinary red delivery and verified dequeue recovery until durable stacked-draft requeue receipts govern red retries.
Keep the potentially slow network reads outside the event lock, and use a bounded final PR and session recheck within it.
The old session's task remains reserved until it is actually archived, even when its claim or task label is absent.
Find the recorded recovery by exact predecessor session ID if its old claim or task label no longer names the issue.
A stopped predecessor with a verified recovery takes the same guarded archive path as a closed predecessor, with the open pull request and worktree carried to the successor.
A verified factory pull request outside the product fold also establishes left-behind work during the initial claim grace period.
Repair verified current-head CHANGES notices before bare dequeue observations, which may be stale.
When no linked issue is open, delivery of the lead's ACTION notice is remembered in a private receipt cache per repository, pull request and head.
Collector subjects in the event log are reserved for collect heartbeats, so notice receipts use a private cache.

## Tell a gone session from a runtime that did not answer

When code acts on a session being gone, read it through `runtime.inspect` and `sessionNotFound`, never by matching an error line.
`paseo inspect <id> --json` (0.22.4) writes its error as JSON on standard error and exits 1: `AGENT_NOT_FOUND` for a session it does not have, and `DAEMON_NOT_RUNNING` or `DAEMON_UNREACHABLE` when no daemon answered, so only the first is a gone session.
After one daemon restart, review rows whose sessions were gone stayed `active` for hours, because the review pass read every failed inspect as trouble to retry (issue 240).
The review pass still waits 10 minutes of consistent not-found answers before it fails a row, in case a starting daemon answers so for a moment.
Likewise a session listing that fails says nothing about any session: the watch keeps every due notice for the next tick instead of logging its recipient as not listed and spending the notice (issue 274).
