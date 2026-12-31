# Capacity and costs

## Let the current routing table select new seats

When starting or replacing a seat, use the reviewed routing and mode tables in `scripts/factory/recycle.ts`.
The owner adopted CursorBench as the evidence for model and effort choices, after narrow local test sweeps supplied little differentiation.
Keep the routing table as the source for the current provider order and use a handover when changing the provider of an active seat.
After a provider limit, check the active seat and account before applying capacity assumptions from an older handover.

## Record an announced price change as a dated card

When a provider announces a model's new list price, add it to the model's `later` cards in `scripts/factory/prices.ts` with the UTC date it takes effect, ahead of that date.
Every reader prices a request on the UTC day it ran (a turn of the standalone runtime on the day it ended, and a session's token totals on the day it ended), so earlier requests keep the price they ran at.
Editing a model's rates in place on the day instead reprices every earlier request read after the edit, in session records, the cost report and capacity.
See: `scripts/factory/prices.ts`.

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
If an account goes 30 minutes without a fresh successful poll, the lead gets one incident naming that account until a fresh poll rearms it.
The time of the last good reading survives the reset of its quota windows.
On Paseo 0.23, the owner can restore both local account sources with `crewmill setup --paseo-questions` and `paseo daemon reload`.
See the [question wrapper instructions](../../scripts/factory/README.md) for migration and undo.
It keeps the latest successful readings available through their resets when a source fails or omits a window.
The factory has one route account each for Claude and Codex and separate accounts for the Antigravity Gemini and third-party Claude pools.
Provider windows without a percentage or reset, and per-model windows other than the configured Antigravity pools, do not affect routing.

`crewmill capacity` and `crewmill status` show the latest active readings and the routes they affect.
The router refuses an account on readings only when its current five-hour or weekly usage reaches 100% (less `secondSessionMarginPct` for a second session); real limit errors, ended subscriptions and active reservations still exclude an account.
Projected quota balances starts across accounts and never holds a builder back; when every open account projects over target, the router still starts on the account with the most room and logs it.
At `usage.weeklyPct` weekly usage (by default 90%) the collect job sends one line per account per reset cycle to the desk through the roster.
Check the latest unexpired poll for each account and window when the capacity snapshot disagrees with the routing projection.
The poll history can still show a full window that the snapshot missed.
A projection at 100% alone leaves the account eligible.
The review job records a quota stop from the final provider warning in shared account capacity.
For builders and standing seats the text fallback identifies only the stopped session, while the native provider error or session error holds the account.
The review job retries the same request on another account and the watch job handles standing seats as usual.
See: `scripts/factory/usage.ts` and `USAGE_POLICY` in `scripts/factory/project.ts`.

## Let the headroom router spread the starts

The router in `scripts/factory/router.ts` picks each new builder, G5, G6 and desk session's account by projected headroom, with the policy's preferred Claude accounts first by default while they stay within the target.
When: a role's account looks wrong, or the lead is tempted to edit capacity by hand.
Why: a fixed first-with-room list flapped starts back to Codex each time it dipped under its pace line, and drew about nine hand edits between 12-10 and 12-16.
Read `crewmill capacity` for each role's choice and reason, and the `route:<role>` notes in the event log for each start; a role holds its account for 60 minutes by default while the account can take the start.
See: `scripts/factory/router.ts`.

## Read the projection before changing capacity by hand

Each usage poll also appends its readings and the live factory sessions to `usage-history.jsonl` in the factory home, kept for 8 days.
The sessions it records are the working sessions of the teams the project registry lists: builder sessions and per-review G5 and G6 sessions.
Standing seats (each project's report-only roles, such as the desk and the standing gates) and labelled sessions of other teams are left out, so their open hours do not make one more builder session look cheaper.
Polls recorded before that change still count every labelled session until they leave the 8 days.
`crewmill capacity` shows from it, per account, the 6-hour and 24-hour burn and the use projected at the weekly reset.
Check the projection, not only the used percentage against the pace line, before moving work between accounts.
Between 12-10 and 12-16 about nine hand edits to capacity reacted to Codex crossing its pace line, while nothing showed it heading for 165% of its week.
A burn or projection printed as unknown means the history is too thin or the reading is stale, not that the account is idle.
See: `scripts/factory/usage-projection.ts`.

## Configure expiring and reserved accounts in the product

Set `usage.accounts.<account>.endsAt` to a UTC timestamp, with seconds and a trailing `Z`.
Until that instant, use the five-hour and weekly hard limits for that account without weekly pacing.
From that instant, the router excludes the account from new starts and replacements.

Set `usage.reserved.<account>` to the eligible Paseo role labels.
The account remains reserved while any listed role is enabled, including when a reviewer is between assignments or the per-review runner has replaced its standing seat.
If every listed role is intentionally stopped, the account becomes eligible for the other routes that include it.

The lead can override `targetPct`, `reserved`, `secondSessionMarginPct` and routing preferences with a `routingPolicy` patch through `crewmill config apply`; operating settings override the project file.
`crewmill config show` prints the effective values and `routingTarget` (`targetPct` and `source`).
Builder starts balance across eligible accounts by projected headroom and remain subject to `maxBuilderSessions`, without waiting on projected quota.
A builder already running keeps its session when headroom falls.
Remove the deprecated `task.maxBuilderSessionsWithoutAccount` from the project and apply `{"maxBuilderSessionsWithoutAccount":null}` if a local override still contains it.

## The desk switches accounts after a usage stop

When the desk is stopped and its reset is more than 30 minutes away, the recycle job takes the next route account with room in both observed limits and subscription readings.
The successor takes up the current section of the private lead handover and receives the open owner decisions.
A short reset is handled by the watch job's resume prompt.
A recognized provider error with no readable reset cools that account for one hour from the error.
The dashboard sends one push per incident to subscribed owner devices, and `crewmill status` shows the waiting or completed switch.
See: the desk route in `scripts/factory/recycle.ts` and the recorded provider errors in `scripts/factory/limit-resume.ts`.
