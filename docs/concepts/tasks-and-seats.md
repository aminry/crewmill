# Tasks and seats

Work starts as a GitHub issue and ends as a landed change.
This page describes who does the work: the owner's desk, the task runner and its builder seats, and how sessions are routed to provider accounts.

```mermaid
stateDiagram-v2
  [*] --> Ready: issue with a wave, an epic and a role label
  Ready --> Started: free seat, two ticks agree
  Started --> Claimed: crewmill-task claim
  Claimed --> InReview: draft pull request, gates asked
  InReview --> Claimed: CHANGES
  InReview --> Queued: approved, green, marked ready
  Queued --> Claimed: dequeued
  Queued --> Landed: merged
  Landed --> [*]: issue closed, seat freed
  Claimed --> Replaced: stalled or out of context
  Replaced --> Claimed: new session from the handover
```

## The owner's desk and the dashboard

The owner talks to one agent, the desk (the lead).
The desk reads the factory's status report, rules on the questions the team escalates, and runs the steps that need the owner's authority, such as a production deploy.
A decision the team cannot settle becomes an ask with options and a recommendation, and the owner answers it in the desk session or, for routine asks, with a passkey on the dashboard.

The dashboard is the owner's live view: what needs them, what is landing and when, what is in production, the plan, and what happened.
It reads the event log the collectors keep current and never changes it.
`crewmill status` prints the same picture as plain text in under 60 lines.

## The task runner and the builder seats

Work starts as a GitHub issue.
Each builder role in the project is a slot of the task runner (`crewmill recycle`).
When a slot is free and an issue is eligible, the runner opens a fresh Paseo workspace and branch, starts one builder session for that single issue and gives it the prompt, the project's rules and the area notes to read.
The builder claims the issue with `crewmill-task claim <issue>`, builds it, opens a pull request, answers review verdicts and queue failures, and ends when the pull request lands.

The runner picks the next issue by urgency, rank labels, the project's wave order and the slot's own label.
It honours `Depends on:` lines, per-slot capabilities, a cap on concurrent sessions and each provider account's usage limits, and it replaces a session that stalls or runs out of context from its handover file.
It skips an issue that an open pull request holds by the rule `crewmill-task claim` uses (its `Refs:`, `Fixes:` or `Part of` lines, its branch, its proof block's criteria or a closing keyword name it): one owned by a session Paseo still lists, a fork's or another project's, one on hold, or one on a branch no builder slot names.
A builder's pull request with no owner, or whose owner Paseo no longer lists, holds nothing: the runner starts the issue and the start prompt names the pull request to adopt.

After three hours a live task session gets one check-in asking for a short status in its handover.
A missing reply reaches the desk only when the work has stopped moving: a pushed head, a review, check, queue or landing change, or a pull request in the merge queue, with checks queued or running, or with a final review queued or running, all count as progress.
The builder's own `blocked` answer reaches the desk at once.

A builder whose pull requests are all with the checks, the reviewers or the merge queue has nothing to do until a notice arrives, so its seat may start the next issue in a second session.
The second session is its own role, `<seat>-2`, with its own roster row, claim, pull request and handover, so notices, owner markers and costs reach the right session, and the cost report counts it in its seat's row.
The runner starts it only after the first session has had no work of its own for two ticks in a row, never starts a third, and serves seats with no session first.
`task.maxSecondSessions` caps how many seats run two at once (by default every seat; `0` turns second sessions off), and `maxBuilderSessions` caps the seats that are occupied.
Fresh sessions balance across the accounts their reviewed routes can use by projected headroom, subject to the session ceilings.
The router prices starts from usage history and accounts for live factory sessions and launches in the current tick when comparing headroom.
An account is refused only for an ended subscription, an active reservation, a real limit error, or current usage at 100% (less `secondSessionMarginPct` for a second session); projected quota never holds a builder back.
When every open account projects over target, the router still starts on the account with the most room and logs it.
For second sessions, `secondSessionMarginPct` (by default 10, overridable via `routingPolicy.secondSessionMarginPct`) lowers the current-usage ceiling below 100% and lowers the ranking target.
`crewmill seat-hours <from> <to>` reports each seat's working, idle and gone hours and the pull requests that landed, for comparing two windows.

## Cost and usage limits

`crewmill cost` snapshots spend by provider and billing class and reports each day.
`crewmill capacity` shows each provider account's usage limit, its burn and projected use at the weekly reset from the usage history, and, in plain words, where each role would start now and why.
The headroom router skips an account that is limited until it resets, fills the preferred Claude accounts up to the weekly target, sends the rest by projected headroom, and keeps a role's account for an hour unless a hard rule fires; the usage poller keeps sessions inside configured session and weekly percentages, and a limit-resume job restarts sessions that stopped at a limit.
Each start it routes writes a `route:<role>` note to the event log with its reason.

## Measurement after landing

A landing sometimes leaves only a measurement to read once a window has passed.
When the project names a verification issue, the builder posts a `### Measurement for the lead` comment (what to measure, the window, the target and when to reopen), closes the task and ends, and the factory tells the desk, which copies it into the tracker.
Nothing holds a builder session open to wait for a number.

## Go deeper

- [The task runner](../../scripts/factory/README.md#the-task-runner-crewmill-recycle) in the factory reference: every start condition, replacements, bundles and hand-offs.
- [Change a project's operating settings](../guides/operating-settings.md): seats, caps, wave order and routing policy.
- [Capacity and costs](../notes/capacity.md) in the operating notes.
