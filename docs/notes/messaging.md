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

## Register decisions on the factory desk

When an owner decision is requested in a conversation, register the same decision with `crewmill-task decision` and record the answer or withdrawal there.
Some asks stayed in chat and were missing from the dashboard.
Use the owner's local time when reporting status and generate persisted timestamps from the clock in UTC.
A guessed timestamp once put the sequence of events out of order.

## Let the factory judge merge eligibility

Before a factory PR can merge, ensure its head contains current main and meets the checks and review rules in the [factory README](../../README.md#landing-this-repository).
When main advances, compare the patches before asking reviewers to repeat their verdicts.
The merge job checks for an unchanged patch against the merge base when carrying an approval across heads, after a manual merge once proceeded even though its head was behind.
