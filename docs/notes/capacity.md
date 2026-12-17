# Capacity and costs

## Let the current routing table select new seats

When starting or replacing a seat, use the reviewed routing and mode tables in `scripts/factory/recycle.ts`.
The owner adopted CursorBench as the evidence for model and effort choices, after narrow local test sweeps supplied little differentiation.
Keep the routing table as the source for the current provider order and use a handover when changing the provider of an active seat.
After a provider limit, check the active seat and account before applying capacity assumptions from an older handover.

## Check session and weekly limits

During a capacity audit, read the provider usage and reset times before starting or changing seats.
The owner reduced concurrent work after two sessions exhausted their short-window limit.
Treat consumption from seats on a shared account as part of the same allowance and use the task runner's soft cost notice for an unusually expensive task.

## Distinguish cache usage from uncached input

When comparing session costs, check the cache-read and cache-write counts, the cache lifetime and the billing basis.
An audit found high cache hit rates, while longer gaps could still trigger expensive rewrites.
The provider's session cost and token-based estimate used different bases, so report the measurement method with the number.

## Batch Devin instructions

When the lead assigns a scoped Devin task, send one complete brief with its proof and report expectations.
Each message bills working time and starts a turn.
The trial found that incremental instructions and usage prompts spent avoidable turns.
Archive the session and workspace after its PR is queued, following the repository rules.

## Keep the owner's session outside the seat lifecycle

Before a cleanup or capacity pass, identify owner sessions by their current routing and purpose.
The owner uses a separate brainstorming session whose briefs carry owner requests.
Seat retirement and workspace cleanup apply to factory seats.

## Plan new starts from Paseo quota reports

The collect job refreshes `paseo usage ls --refresh --json` no more than once every five minutes.
A failed quota refresh leaves watch monitoring, collection and task closing running.
Paseo's configured usage sources query the providers, and the factory keeps only normalized window names, used percentages and timestamps in `subscription-usage.json`.
It keeps the latest successful readings available through their resets when a source fails or omits a window.
The factory has one route account each for Claude and Codex and separate accounts for the Antigravity Gemini and third-party Claude pools.
Provider windows without a percentage or reset, and per-model windows other than the configured Antigravity pools, do not affect routing.

`crewmill capacity` and `crewmill status` show the latest active readings and the routes they affect.
The hard limits are 85% of the five-hour window and 90% of the week.
The weekly pace line (the lower of 90% or weekly elapsed time plus 15 percentage points) only stands in for the projection when an account has no fresh one.
When no entry has room and a reading blocked one of them, the factory waits and checks again on its next pass.
At 90% weekly usage it sends one line per account per reset cycle to the desk through the roster.
The existing limit-error path still handles sessions that actually stop.
See: `scripts/factory/usage.ts` and `USAGE_POLICY` in `scripts/factory/project.ts`.

## Let the headroom router spread the starts

The router in `scripts/factory/router.ts` picks each new builder, G5, G6 and desk session's account by projected headroom, with the policy's preferred Claude accounts first while they stay within the 90% target.
When: a role's account looks wrong, or the lead is tempted to edit capacity by hand.
Why: a fixed first-with-room list flapped starts back to Codex each time it dipped under its pace line, and drew about nine hand edits between 12-10 and 12-16 (product issue 4863).
Read `crewmill capacity` for each role's choice and reason, and the `route:<role>` notes in the event log for each start; a role holds its account for 60 minutes unless a hard rule fires.
See: `scripts/factory/router.ts`.

## Read the projection before changing capacity by hand

Each usage poll also appends its readings and the live factory sessions to `usage-history.jsonl` in the factory home, kept for 8 days.
`crewmill capacity` shows from it, per account, the 6-hour and 24-hour burn and the use projected at the weekly reset.
Check the projection, not only the used percentage against the pace line, before moving work between accounts.
Between 12-10 and 12-16 about nine hand edits to capacity reacted to Codex crossing its pace line, while nothing showed it heading for 165% of its week (product issue 4863).
A burn or projection printed as unknown means the history is too thin or the reading is stale, not that the account is idle.
See: `scripts/factory/usage-projection.ts`.

## Configure expiring and reserved accounts in the product

Set `usage.accounts.<account>.endsAt` to a UTC timestamp, with seconds and a trailing `Z`.
Until that instant, use the five-hour and weekly hard limits for that account without weekly pacing.
From that instant, the router excludes the account from new starts and replacements.

Set `usage.reserved.<account>` to the eligible Paseo role labels.
The account remains reserved while any listed role is enabled, including when a reviewer is between assignments or the per-review runner has replaced its standing seat.
If every listed role is intentionally stopped, the account becomes eligible for the other routes that include it.

`task.maxBuilderSessionsWithoutAccount` takes an `account` and a lower `limit`.
The task runner uses that lower cap whenever the designated account has no room for a builder.
Work above the lower cap drains as existing sessions finish.

When rolling out these fields, let the factory release that supports them install before changing the product's project configuration.

## The desk switches accounts after a usage stop

When the desk is stopped and its reset is more than 30 minutes away, the recycle job takes the next route account with room in both observed limits and subscription readings.
The successor takes up the current section of the private lead handover and receives the open owner decisions.
A short reset is handled by the watch job's resume prompt.
A recognized provider error with no readable reset cools that account for one hour from the error.
The dashboard sends one push per incident to subscribed owner devices, and `crewmill status` shows the waiting or completed switch.
See: the desk route in `scripts/factory/recycle.ts` and the recorded provider errors in `scripts/factory/limit-resume.ts`.
