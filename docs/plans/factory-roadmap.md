# Plan: the factory roadmap, in five waves

This plan turns the factory from a set of jobs an operator watches into a product a team can run with little attention.
It covers 18 capabilities in five waves, from the owner's daily friction first to reach last.
The owner approved the list on 2026-12-26 and asked for it to be built from the highest priority to the lowest, with a much friendlier dashboard.

Hosted coordinators that run parallel agent sessions for one provider now exist.
They are easy to start and pleasant to watch, but they run one provider's models on one plan, have no independent review gates, and leave landing to the user.
The factory already has what they lack: several providers and accounts, review gates on the exact head, a merge job and queue, contract suites, and several projects on one installation.
This plan keeps those strengths and closes the gaps in polish, setup, elasticity and self-repair.

## Why

The last weeks of operating the factory show where the time goes:

| What happened | What it cost |
| --- | --- |
| The owner asked "is anything waiting on me?" many times a day. | Each answer took the lead a sweep of desk items, holds, setup approvals and sign-ins. |
| A restart left sessions closed and the runtime daemon late. | The lead resumed every builder by hand. |
| Stale desk holds, orphaned pull requests and stuck workspaces stopped work. | Each one was found by a person and fixed by hand, and some ran for hours first. |
| The Mac ran at full CPU with 16 builders. | The lead cut the builder count by hand; nothing read the host's load. |
| A plan filed as a serial chain left most seats idle. | Throughput fell to one builder while the backlog looked full. |
| The weekly quota of one account was about to reset unused. | The lead moved builders across accounts by hand. |
| The owner asked which agents run which tasks on which models. | The answer came from a terminal listing, not from the dashboard. |
| Setup took 13 steps with prompts whose defaults said no. | The owner needed step-by-step help from the lead (issues #384 to #387). |

## Goals

- The owner sees everything that needs them in one inbox and answers each item with one tap, on the Mac or the phone.
- The factory repairs the failures it already knows how to repair, and tells the lead only what it cannot.
- A new user installs with one command and reaches a first landed task without help.
- The dashboard answers "what is happening, what needs me, what did it cost" at a glance, on any screen size.
- Builders start as fast as the hosts and the accounts allow, never faster, on as many hosts as the installation has.
- Plans are shaped for parallel work, and routing learns which model lands which kind of task best.
- Every session works with the least privilege it needs, and every action is on an audit trail.

## Non-goals

- A hosted multi-tenant service: an installation stays the owner's machines and accounts.
- Dropping a strength to match a simpler tool: review gates, the merge job and multi-provider routing stay.
- Rewriting working parts for their own sake: each wave builds on what exists and keeps running installations unchanged until switched.

## What exists today

The plan builds on these parts rather than replacing them:

- **Dashboard**: server-rendered views (Brief, Landing, Plan, Log, Chat on the standalone runtime, and Setup), with no build step, live updates, a phone install, push alerts and passkey-confirmed owner answers for routine asks on the tailnet origin ([dashboard README](../../scripts/factory/dashboard/README.md)).
- **Desk items**: `crewmill-task decision --for owner` records a question with options and a recommendation, and holds record why an issue waits.
- **Doctor and setup**: `crewmill doctor` checks every setup step, and setup previews every change and records the owner's yes.
- **Goal mode**: `crewmill goal` plans an outcome in a design pull request whose `crewmill-tasks` block is checked and filed.
- **Runtimes**: Paseo and the standalone runtime, and the remote runtime plan in progress ([remote-runtime.md](remote-runtime.md), issues #348 to #359).
- **The npm package**: it packs and runs setup, and is published on npm and Homebrew since 0.1.1 ([package guide](../guides/package.md)).

## Wave 1: the owner's and the lead's time

### 1. The owner inbox

**Problem.** What needs the owner is spread over desk decisions, setup approvals, provider sign-ins, held pull requests and messages to the lead, and only routine asks can be answered on the dashboard.

**What to build.**
One owner-item model, folded from the event log, covers every kind: a decision for the owner, a setup step waiting for a yes, a provider account that needs a sign-in, a pull request or issue held for the owner, and an `OWNER:` message.
Each item carries its project, question, options, the lead's recommendation and why, links, age and what it blocks.
`crewmill inbox` lists and answers items from the owner's shell.
The dashboard's inbox answers every kind with one tap and a passkey, and the kinds the server must refuse (production, secrets, billing, data) say exactly how to answer them instead of only refusing.
Push alerts announce a new item, remind about an item older than a set age, and send a daily digest, with quiet hours.

**Acceptance.**
Every item kind appears in the inbox from a real event, an answer reaches the asker by the same path a terminal answer takes, and the inbox count matches `crewmill inbox` on the same snapshot.

**Dependencies.** None for the model; the dashboard view builds on it and is restyled by the dashboard redesign.

### 2. `crewmill doctor --fix` and self-healing operations

**Problem.** The doctor reports problems a person then repairs: stale holds, orphaned pull requests, dependency lines in the wrong form, stuck workspaces, sessions closed by a restart, and stalled turns.

**What to build.**
A doctor check can declare a repair with a preview, in two classes: lead-safe repairs a session may run, and owner repairs only the owner's shell runs.
`crewmill doctor --fix` previews and applies them with the same approval model as setup.
Repairs for work items: a hold whose reason names other work, a pull request whose owner session is gone, an issue waiting on a closed dependency, and a `Depends on:` line the dispatcher does not read.
Repairs for sessions: closed builders and reviewers resumed after a restart once the runtime answers, a turn with no output past its deadline nudged and then recycled with its handover, and a finished workspace whose only changes are untracked leftovers of a landed branch archived.
The watch job then runs lead-safe repairs by itself behind an `off`, `dry`, `on` switch, logs each one and tells the lead, and escalates every failure it has no repair for as today.

**Acceptance.**
Each repair has a test that builds the broken state and proves the repair, a dry run changes nothing, and a restart rehearsal on a scratch installation resumes every session without the lead.

**Dependencies.** The repairs build on the repair framework; the automatic run builds on both repair sets.

### 3. One-command install and a smooth wizard

**Problem.** A first install needs a clone and a script, and the wizard's prompts are hard to read and default to no.

**What to build.**
A release workflow publishes the npm package with provenance on each factory release, and a Homebrew formula installs the same release, so `npx crewmill setup OWNER/REPOSITORY` or `brew install crewmill` is the whole first step.
The wizard work is already filed: a readable wizard with forward defaults (#384), every signed-in provider's models for the lead (#385), a checklist for optional jobs (#386) and a clean uninstall (#387).

**Acceptance.**
A fresh machine reaches the setup wizard with one command from the published package, and the release workflow refuses to publish a tree that fails CI.

**Dependencies.** Publishing needs the owner's decision on the package name and registry (open question 1).

### 4. The dashboard redesign

**Problem.** The dashboard grew view by view: it is dense, hard to scan on a phone, has no agents view, and its navigation does not match the questions the owner asks.

**What to build.**
A design first: the information architecture (Inbox, Control room, Agents, Plan, Activity, Usage and cost, Setup, Settings), navigation across projects, a visual design system (type, colour, spacing, components, light and dark), mobile-first layouts, keyboard shortcuts, accessibility, empty and error states, and live-update behaviour.
The design comes with clickable static prototypes of the main views and a recommendation on the front-end stack (staying server-rendered with plain scripts, or a small component framework with a build step), weighed on simplicity, testability and the no-build install.
Then the shell: the design system, layout and navigation, with today's views ported and no change in behaviour.
Then the Agents view: every session with its role, task, provider, model, account, state, elapsed time and cost so far, filterable by project, role and provider.

**Acceptance.**
The design pull request has the prototypes and the stack decision, the shell renders every existing view at phone and desktop widths with no lost information, and the Agents view matches the runtime's own listing on the same snapshot.

**Dependencies.** The shell builds on the design, and the Agents view and the later interface waves build on the shell.

## Wave 2: throughput

### 5. Load-aware starts and elastic runtimes

**Problem.** The builder count is a fixed target, so a busy host slows every session, and the factory runs only where its sessions are configured by hand.

**What to build.**
The task runner reads each host's CPU load, memory and free disk (the local host now, remote hosts through the runner's work report), starts a builder only while all are under their thresholds, and says in `crewmill status` why a start waits.
The configured count becomes a ceiling, not a target.
A design then extends the remote runtime to per-session containers on a host and to short-lived cloud machines created on demand and removed when idle, with a spending limit, the trust model and the providers to support first.
The container host and the cloud host follow that design.

**Acceptance.**
A rehearsal under synthetic load holds starts and resumes them when the load falls, and the container and cloud hosts pass the remote runtime's own end-to-end proofs.

**Dependencies.** Load-aware starts need nothing; the container host needs the remote builders (#358) and the design; the cloud host needs the container host.

### 6. A planner built for parallel work

**Problem.** A plan written as one chain leaves most seats idle, and nothing measures a plan's shape before it is filed.

**What to build.**
`crewmill goal check` reports a plan's critical path, its width per step and the seats it would keep busy, and warns when a chain is longer than it needs to be.
The lead's planning notes ask for seams first and for splitting a task that blocks many others.
The plan report shows the graph in the design pull request.

**Acceptance.**
The check reports width and critical path for real plans, and flags a serial plan that a split would widen.

**Dependencies.** None.

### 7. Routing that learns from outcomes and quota

**Problem.** Routing follows fixed presets, so an account's quota can reset unused, and a model that needs more review rounds for a kind of task keeps getting it.

**What to build.**
Every landed or abandoned task records its provider, model, account, effort, review rounds per gate, CI failures, time to land and cost, folded into routing statistics shown by `crewmill stats routing`.
A forecast of each account's use until its reset lets routing spend expiring quota first, within the owner's targets.
Routing then prefers the model with the best landed work per cost for the task's kind (role, paths and size), keeps an exploration share, honours an owner floor and ceiling per provider, and runs `dry` first to log what it would choose.

**Acceptance.**
The statistics match the event log, the forecast's error is reported after each reset, and dry routing logs a choice and its reason for every start.

**Dependencies.** Outcome routing builds on the statistics; the forecast needs nothing.

## Wave 3: the interface

Wave 3 is designed in one design issue and split into tasks when wave 1's dashboard shell lands.

- **Control room**: lanes per state (Planning, Working, In review, Landing, Done, Stuck) across projects, each card with its agent, model and cost, and a per-task timeline from issue to pull request, review rounds, queue and landing, with the agent's live output.
- **Lead chat everywhere**: the lead chat on the dashboard and the phone on both runtimes, with links to the issues, pull requests and runs it names.
- **Goal mode with a visual plan**: type a goal, see the planned tasks as a dependency graph, edit and approve them on one screen, and watch the graph fill in.
- **Analytics**: lead time, review rounds, cost per landed pull request, flake rate and a model leaderboard.
- **Setup in the browser**: the whole wizard on the setup page, questions included, not only applying steps.

## Wave 4: trust and proof

Wave 4 is designed in one design issue, with the least-privilege design first.

- **Least privilege**: a short-lived token per session scoped to its branch and its repository's needs instead of the owner's login, sessions in a sandbox, an audit log of every action, and review policy as code.
- **Proof as a deliverable**: builders run their proof plan and attach its evidence (test output, screenshots, recordings) to the pull request, and a visual-diff gate covers user-visible changes.
- **The review-gates app from a manifest**: setup creates the GitHub App through GitHub's manifest flow instead of manual steps.

## Wave 5: reach

Wave 5 is designed in one design issue.

- **Memory across providers**: lessons distilled from review findings, a searchable decision log, and the same knowledge for every provider's sessions.
- **Teams and integrations**: several owners with roles and shared approvals, chat and email notices, issue import from other trackers, and GitLab.

## Roadmap

```mermaid
flowchart LR
  subgraph W1["Wave 1"]
    inbox["Owner inbox"]
    heal["Doctor --fix and self-healing"]
    install["One-command install"]
    dash["Dashboard redesign"]
  end
  subgraph W2["Wave 2"]
    load["Load-aware starts"]
    elastic["Container and cloud hosts"]
    planner["Parallel planner"]
    routing["Outcome and quota routing"]
  end
  subgraph W3["Wave 3"]
    room["Control room, chat, goal graph, analytics, browser setup"]
  end
  subgraph W4["Wave 4"]
    trust["Least privilege, proof evidence, app manifest"]
  end
  subgraph W5["Wave 5"]
    reach["Shared memory, teams, integrations"]
  end
  dash --> room
  inbox --> room
  load --> elastic
  W2 --> W3
  W3 --> W4
  W4 --> W5
```

Waves 1 and 2 start together, since their tasks touch different parts and the builder cap allows both.
Waves 3 to 5 each start with a design issue, held until the wave before it lands.
Each task below is one pull request and one issue; a task starts when the tasks it depends on have closed.

## Risks

- **Automatic repairs that make things worse**: every repair runs `dry` first, has a test that builds its broken state, and touches only what its preview names.
- **An inbox answer reaching the wrong place**: answers go through the same paths as a terminal answer, and a passkey signs the item, the project and the exact answer.
- **Load thresholds that starve builders**: the thresholds are settings with a floor of one builder per project, and status says why a start waits.
- **Learned routing that drifts**: it runs dry first, keeps an exploration share, and the owner's floors and ceilings bound it.
- **A dashboard rewrite that loses information**: the shell ports every existing view before any view changes, and view tests compare the rendered facts.

## Open questions for the owner

1. **Publishing the package.** Recommendation: publish as `crewmill` on npm from a release workflow with provenance, and add a Homebrew tap in the factory's own organization; the alternative is to keep `git clone` plus the script.
2. **The dashboard's front-end stack.** Recommendation: let the design task decide on evidence, with a bias to staying server-rendered unless the control room's live views need components.
3. **Automatic repairs.** Recommendation: lead-safe repairs switch to `on` after a week of `dry` logs the lead has checked, and owner repairs never run by themselves.

```crewmill-tasks
version: 1
wave: factory
epic: FAC
tasks:
  - key: inbox-model
    title: Fold every item that needs the owner into one inbox, with crewmill inbox
    role: backend
    size: M
    acceptance:
      - One owner-item model, folded from the event log, covers owner decisions, setup steps waiting for a yes, provider sign-ins, items held for the owner and OWNER messages.
      - Each item carries its project, question, options, recommendation and why, links, age and what it blocks.
      - crewmill inbox lists items and answers one from the owner's shell through the same path a terminal answer takes today.
      - A test per item kind builds it from real event shapes, and an answered item leaves the inbox.
  - key: inbox-answers
    title: Answer every owner inbox item from the dashboard with one tap and a passkey
    role: platform
    size: M
    depends: [inbox-model]
    acceptance:
      - The dashboard shows the inbox with every item kind, its options and the lead's recommendation first.
      - An answer is signed with the owner's passkey over the item, the project and the exact answer, and reaches the asker by the same path as a terminal answer.
      - Kinds the server refuses say how to answer them instead of only refusing, with a test per kind.
      - The inbox count matches crewmill inbox on the same snapshot.
  - key: inbox-alerts
    title: Alert the owner about new and ageing inbox items, with a daily digest and quiet hours
    role: backend
    size: S
    depends: [inbox-model]
    acceptance:
      - A new owner item sends one push alert that opens it, and an item older than a set age sends one reminder.
      - A daily digest lists open items by age, and quiet hours hold alerts except for incidents.
      - Settings for age, digest time and quiet hours live in the installation settings, with tests.
  - key: doctor-fix
    title: Let doctor checks declare previewed repairs, run by crewmill doctor --fix
    role: platform
    size: M
    acceptance:
      - A doctor check can declare a repair with a preview, as lead-safe or owner-only.
      - crewmill doctor --fix previews every repair and applies the approved ones; owner-only repairs refuse inside an agent session.
      - A dry run changes nothing, proven by a test, and each applied repair is recorded in the event log.
  - key: heal-work-items
    title: Repair stale holds, orphaned pull requests and unreadable dependency lines
    role: backend
    size: M
    depends: [doctor-fix]
    acceptance:
      - A hold whose reason names other work, a pull request whose owner session is gone and an issue waiting only on closed dependencies each get a repair with a preview.
      - A Depends on line in a form the dispatcher does not read is rewritten to the form it reads.
      - Each repair has a test that builds the broken state and proves the repair.
  - key: heal-sessions
    title: Resume sessions after a restart and recycle stalled turns and stuck workspaces
    role: backend
    size: M
    depends: [doctor-fix]
    acceptance:
      - After a machine restart, closed builders and reviewers whose work is open resume once the runtime answers, proven by a rehearsal on a scratch installation.
      - A turn with no output past its deadline is nudged, then recycled with its handover.
      - A finished workspace whose only changes are untracked files of a landed branch is archived, and any other change is reported, not discarded.
  - key: auto-heal
    title: Run lead-safe repairs from the watch job behind an off, dry, on switch
    role: backend
    size: S
    depends: [heal-work-items, heal-sessions]
    acceptance:
      - The watch job runs lead-safe repairs by itself when switched on, logs each one and tells the lead.
      - In dry mode it logs what it would repair and changes nothing.
      - A failure with no repair is escalated as today.
  - key: package-release
    title: Publish the factory package and a Homebrew formula from a release workflow
    role: platform
    size: M
    acceptance:
      - A release workflow builds the package from a tree whose CI passed and publishes it with provenance, behind a switch the owner sets.
      - A Homebrew formula installs the same release.
      - The getting-started guide starts from one install command, and a fresh machine reaches the setup wizard with it.
  - key: dashboard-design
    title: Design the dashboard redesign with prototypes and a front-end stack decision
    role: platform
    size: L
    acceptance:
      - A design document covers the information architecture, navigation across projects, the visual design system, mobile-first layouts, keyboard shortcuts, accessibility and live updates.
      - Clickable static prototypes show the Inbox, Control room, Agents, Plan and Activity views at phone and desktop widths.
      - The document recommends a front-end stack with the trade-offs on simplicity, testability and the no-build install.
  - key: dashboard-shell
    title: Build the redesigned dashboard shell and port every existing view to it
    role: platform
    size: L
    depends: [dashboard-design]
    acceptance:
      - The design system, layout and navigation from the design are in place, in light and dark.
      - Every existing view renders in the shell at phone and desktop widths with no lost information, proven by view tests.
      - Owner answers, chat, setup and push alerts behave as before.
  - key: dashboard-agents
    title: Show every session with its task, provider, model, account, state and cost in an Agents view
    role: platform
    size: M
    depends: [dashboard-shell]
    acceptance:
      - The Agents view lists every session of every project with role, task, provider, model, account, state, elapsed time and cost so far.
      - It filters by project, role, provider and state, and matches the runtime's own listing on the same snapshot.
  - key: load-aware-starts
    title: Start builders only while the host's load, memory and disk allow
    role: backend
    size: M
    acceptance:
      - The task runner reads the host's CPU load, memory and free disk and starts a builder only while each is under its threshold.
      - The configured builder count is a ceiling, every project keeps at least one builder, and crewmill status says why a start waits.
      - A rehearsal under synthetic load holds starts and resumes them when the load falls.
  - key: elastic-hosts-design
    title: Design container and short-lived cloud hosts for the remote runtime
    role: platform
    size: M
    acceptance:
      - A design document extends the remote runtime to per-session containers on a host and to cloud machines created on demand and removed when idle.
      - It covers the trust model, a spending limit, image updates, and the first providers to support, with a recommendation.
  - key: container-host
    title: Run a remote host's turns in a container per session
    role: backend
    size: L
    depends: [elastic-hosts-design]
    acceptance:
      - A host set to containers runs each session's turns in its own container with only the session's worktree and allow-listed variables.
      - The container host passes the remote runtime's end-to-end proofs.
  - key: cloud-host
    title: Create cloud hosts on demand and remove them when idle, within a spending limit
    role: backend
    size: L
    depends: [container-host]
    acceptance:
      - The task runner asks for a cloud host when local and remote hosts are full and the spending limit allows, and removes it after an idle time.
      - A host that fails to come up is removed and reported, and spending is shown in crewmill status.
  - key: plan-shape
    title: Report a plan's critical path and width in crewmill goal check
    role: backend
    size: M
    acceptance:
      - crewmill goal check reports the critical path, the width per step and the seats the plan keeps busy.
      - It warns when a chain is longer than its dependencies need, with a test on a serial plan.
      - The lead's planning notes ask for seams first and for splitting a task that blocks many others.
  - key: routing-stats
    title: Record every task's routing outcome and show it with crewmill stats routing
    role: backend
    size: M
    acceptance:
      - Each landed or abandoned task records provider, model, account, effort, review rounds per gate, CI failures, time to land and cost.
      - crewmill stats routing shows them by model and task kind, and matches the event log.
  - key: quota-forecast
    title: Forecast each account's use to its reset and spend expiring quota first
    role: backend
    size: M
    acceptance:
      - A forecast of each account's use until its reset is shown in crewmill status.
      - Routing prefers an account whose quota would reset unused, within the owner's targets.
      - The forecast's error is reported after each reset.
  - key: outcome-routing
    title: Prefer the model that lands each kind of task best per cost, dry first
    role: backend
    size: M
    depends: [routing-stats]
    acceptance:
      - Routing scores models by landed work per cost for the task's role, paths and size, keeps an exploration share and honours owner floors and ceilings per provider.
      - In dry mode it logs the choice and its reason for every start and changes nothing.
```
