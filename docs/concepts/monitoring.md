# Monitoring and incidents

The factory watches itself and the project, and tells a session only what it should act on.
Every alert is a line of fixed words, subject IDs and numbers, never free text, because these lines reach a model.

```mermaid
flowchart LR
  state["Event log and state"] --> watch["crewmill watch"]
  probes["Probes: CI, health,<br/>queue, hosts, project hooks"] --> watch
  watch -->|"red check"| builder["Builder"]
  watch -->|"stalled review"| reviewer["Reviewer"]
  watch -->|"red base, stale collector,<br/>failed probe"| desk["Desk"]
  desk -->|"decision needed"| owner["Owner"]
```

## Watchers and incident routing

`crewmill watch` reads the folded state and a set of probes and prints fixed-word lines (`ACTION` and `INCIDENT`, with a kind, a subject and minutes, never free text).
A launchd job routes each kind to the live session that should act: a red check to the builder, a stalled review to the reviewer, a red base branch, a stale collector or a failed probe to the desk.
Agents record workflow state in an append-only event log (`crewmill-task`), and incidents, decisions and holds are events in it.

A probe a project declares can add alert kinds of its own, with their route and repeat interval, as [Configure a project](../guides/project-file.md#project-declared-hooks) describes.
A repeated reminder the desk already knows about can be acknowledged for a bounded time, and security and outage alerts cannot be acknowledged at all.

## The status report and the dashboard

`crewmill status` prints the desk's picture in plain text: what needs the owner, what is landing, the review and queue state of every open pull request, and the open incidents.
The dashboard shows the same live view in a browser, from the event log it never changes; see [the dashboard](../../scripts/factory/dashboard/README.md).

## Go deeper

- [The watcher](../../scripts/factory/README.md#the-watcher-crewmill-watch---all) in the factory reference lists every alert kind and its route.
- [Operate an installation](../guides/operating.md) covers the day-to-day commands.
