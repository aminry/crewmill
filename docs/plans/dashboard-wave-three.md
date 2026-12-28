# Wave 3 - From a goal to a landing

An owner on a phone should be able to see which task stopped moving, read its last review and ask the right lead about it without losing the task.
An owner at a desk should be able to change the order of planned work and see which seats can start together before signing the plan.
This design takes [wave 3](factory-roadmap.md#wave-3-the-interface) through those journeys in the [shipped dashboard](../../scripts/factory/dashboard/README.md).
The [prototype](../dashboard/README.md) sets the visual vocabulary, including paper rows on grey, violet actions, mint live indicators and bottom navigation.

## Shared behaviour

Use the existing Preact shell, self-hosted bundle, typography, spacing, theme tokens, icons and command palette.
Add Tasks and Delivery inside Control room, Goals inside Plan and Analytics alongside Usage and cost in the navigation.
Keep current links opening their current views and expose each new view through a link and the palette.
At 1280 px use the navigation rail and a right inspector for detail.
At 390 px keep bottom navigation for lists and open detail as a full screen with Back, the project name and one primary action above the safe area.
At intermediate widths switch to the compact layout when columns would clip.
Use native links, labelled buttons and visible focus, with 44 px touch targets, status words alongside colour and reduced motion.
Back or Escape restores the invoking row, filters and scroll position.

Start in the selected project.
Tasks and Analytics offer All projects across enabled registry entries.
Each project worker publishes its own dated snapshot, with project ID, repository, subject kind and number on every link.
Merge summaries in the dashboard and open details in the owning project's context, even when two repositories have the same issue number.
Reuse the dashboard reader and live invalidation, coalesce refreshes and fetch detail only on demand.
Keep the last good rows with their age on disconnect, identify unavailable projects and show how many contributed to totals.
Reconcile by stable ID, preserve focus and drafts, announce changed counts politely and offer Jump to latest when reading history.
On a project switch cancel pending reads and discard late results.
Never retarget a draft or a confirmation.

Use the existing tailnet HTTPS write boundary and project processes for every owner action.
The local read port can show state and a link to the authenticated page.
Check origin, enabled project and allowed action server-side, bound input size and verify a fresh one-use owner passkey challenge against the exact target and payload before dispatch.
Recheck mutable targets on submission, show the changed preview on conflict and require a fresh signature.
A cancelled prompt preserves the draft.
After an uncertain write read back its result before offering retry.
Keep private text out of URLs, browser persistence, analytics and request logs.

## Control room

Tasks answers "Who has this and what is it waiting for?"
Delivery keeps today's review, checks, train and deployment lanes.
Build one row per project and issue from the backlog and plan snapshots, folded claims and holds, PR closing links and owner markers, review requests, checks, queue and landing events.
Attach role and model from the matching roster session and actual spend from the task cost join below.
Show each issue in a bundle with a shared PR link and mark shared spend once at PR level.
Keep unlinked PRs accessible in Delivery.

Apply the first matching rule to the latest attempt, retaining older attempts in history.

| Lane | Evidence |
| --- | --- |
| Done | Work landed or the issue closed, with the actual outcome including cancelled |
| Stuck | Active hold, blocked dependency, unresolved failure requiring action or recorded stall, with reason and link |
| Landing | Approved for landing, waiting for checks after approval or queued |
| In review | Ready PR or outstanding review request, including changes awaiting another round |
| Working | Active claim or draft PR |
| Planning | Remaining open work, including goals awaiting a design |

A reopened issue starts a fresh attempt and a resolved blocker releases its card.
Show open work plus the last day's completions by default, with a date filter for history.
On desktop place six count-headed columns in a horizontally scrollable board with a pinned filter bar.
Read each card as project and number, title, role and model, elapsed state time and cost, then the next action or blocker.
On phone use a lane selector with counts over one vertical list, starting with Stuck when populated.
Show an empty lane's count and a clear-filters action when filtering hides work.

Open an issue timeline from the card even before a PR exists.
Start with issue creation and claims from the event log and append each linked PR's existing timeline in timestamp order, retaining gate, round, head, CI run and train identity.
Link to the existing PR detail and show a gap when history is missing.
Keep a collapsible, bounded Output tail tied to the exact task session beside events on desktop and below them on phone.
Reuse the chat reader's display filtering and stop following on reassignment, showing when output is unavailable.
Open Lead chat with a visible issue link in an editable draft.

## Lead chat

Keep the shell's Lead chat action available from every view, including Setup.
On desktop dock the conversation beside the current view and on phone use a full-height thread with the composer above the keyboard.
Show project, role, connection and pending messages above a chronological thread.
Start at the latest reply and keep a reader's position when new output arrives.
Use the existing standalone chat process and add a Paseo adapter for roster session history, turn events and pending inbox messages behind the same chat view.
Read only the selected project's current roster binding, normalize message IDs and turn endings, cap history and expose the same filtered output to timelines.
If history is unsupported show the available portion and its limit.
Use the existing signed chat send bound to repository, role, session, origin and exact message through `sendToRole` on either runtime.
Distinguish waiting in the inbox from delivery and a reply.
A replaced lead requires the owner to review the new recipient and send again.
Render explicit issue, PR and Actions run references as accessible links using the project's known repositories and existing timeline links.
Leave ambiguous numbers and untrusted markup as text.

## Plan and goals

Keep waves and epics available while a Goals tab lists goal issues and their design status.
New goal previews the project and outcome, then a signed submission runs the existing goal creation path, which reuses an open outcome and can retry notifying the lead.
Show the issue immediately with Planning until the lead supplies a design.
Resolve the design by the goal command's `Refs:` line, author and same-repository rules and offer a choice when several qualify.
Read the single changed plan's crewmill-tasks block at its full head through the goal checker.
Show line errors, estimate and check age alongside the design link.

On desktop draw dependencies from left to right in topological columns, with a task editor alongside.
A node shows key, title, role, size and current state.
Focusing a node highlights prerequisites and successors and lists both as links.
On phone show the same ordering as grouped rows with expandable dependencies and a graph toggle, with the selected editor above the action bar.
Provide the list at every width for keyboard and screen reader users.
Offer Add task, edit title, role, size and acceptance, and a prerequisite picker.
Keep keys stable, block deletion while referenced and run the shared checker on the whole draft for cycles, unknown keys and invalid fields.
Show a before and after diff and keep approval disabled while edits are pending.

Send signed revision requests containing the base head and validated task changes to the lead through chat.
The lead updates the design branch and reruns goal check.
Compare the reread block with the requested changes, surface differences and require review of every new head.
On the same screen open the lead's existing goal approval ask, showing the full head, count, estimate and design diff.
Reuse Inbox's verified owner answer and show Waiting for lead until the lead reruns goal approve and files with goal file --yes.
A missing ask offers a request to the lead.
A changed head invalidates approval and a partial filing shows which issues exist.
Join trusted goal task markers and the filed record by goal and key to the Control room states and timelines, retaining unfiled nodes as pending.

## Analytics

Default to the last seven complete UTC days with date range, project and builder model filters.
Use the [task cost report](../../scripts/factory/task-cost-report.ts) joins over claims, folded landings, task-costs.json and archived and current review sessions.
Use one row per repository and landed PR in the half-open window, deduplicating resumed sessions and shared work by session ID.
For ambiguous attribution show unknown and exclude the affected measurement.
Show coverage beside every result and an unavailable value for an empty denominator.

| Measure | Definition |
| --- | --- |
| Lead time | Median elapsed time from first linked builder claim to landing |
| Review rounds | Median distinct requested gate and round pairs per landed PR, including zero with complete history |
| Cost per landed PR | Sum of complete builder and reviewer USD costs divided by fully priced landings |
| Flake rate | Distinct initially failed PR checks that later passed on the same head and check name divided by distinct completed PR checks first completed in the window, using CI run events through the snapshot time |
| Model leaderboard | Group landings by recorded builder model, with mixed and unknown rows, ranked by landing count and then name, showing sample size and the same time, rounds and cost measures |

Count a check once per repository, PR, head, workflow and job name, collapsing reruns.
Label the flake measure as a same-head retry proxy and link both runs.
On desktop align daily trends above a sortable model table and open contributing records in the inspector.
On phone stack metric rows with exact values, then show one model per expandable row with its sample size.
Give charts a tabular equivalent and link samples to timelines.
Aggregate underlying samples across projects before taking medians and show the history cutoff when retention limits coverage.

## Setup

From the running dashboard, open Setup for the selected project or start with a repository in an authorized installation home.
Validate the repository through setup detection and show the installation and checkout before proceeding.
Use the [setup engine](../../scripts/factory/setup/engine.ts) for detection, questions, validation, changes and verification in step order.
Render the plan's choice, boolean, text and list questions with suggestions, reasons and field errors, including runtime, signed-in lead model and optional jobs where applicable.
Distinguish an explicit empty checklist from an unanswered question.
Show a step rail beside questions and previews on desktop and a step count, Back and sticky Next on phone.
Finish with verified steps, remaining failures and the project link.

Preview typed answers in memory against the current repository, rerun detection and invalidate affected downstream previews after edits.
Bind the exact answers and plan digest to each signed Apply, including steps that only save answers.
Serialize writes per home, replan under the lock and reuse setup's one-step approval, state writer and verification.
Resume from setup-state.json with repository-scoped answers and installation jobs, prompting again for run-only answers.
A secret question offers the hidden terminal prompt and Refresh to resume, keeping the value entirely off the dashboard.
Show provider sign-in instructions and recheck after sign-in.
First key enrollment and starting the dashboard remain installation prerequisites.

## Proof before delivery

Each UI task extends the dashboard browser check at 390, 1024 and 1440 px in both themes with keyboard traversal, reconnect and stale data.
Compare read models with the corresponding CLI and stored records on the same snapshot.
Exercise writes only on isolated scratch installations with their own homes and disposable inputs.
Use fixture tests for failures and replay, and record redacted real-input comparisons in each implementation PR.

```crewmill-tasks
version: 1
wave: factory
epic: FAC
tasks:
  - key: task-state
    title: Project issue lanes and linked task histories across enabled projects
    role: backend
    size: M
    acceptance:
      - Dated worker summaries and on-demand histories implement the lane precedence and project keys in the wave 3 design.
      - Replay covers reopened work, bundles, missing PRs, identical numbers across projects and a stale worker.
  - key: room
    title: Add task lanes and an issue timeline to Control room
    role: platform
    size: L
    depends: [task-state]
    acceptance:
      - Desktop columns and the phone lane list open the correct issue history and preserve Delivery links and focus through live updates.
      - Browser checks cover cross-project navigation, a blocker clearing and a task without a PR.
  - key: chat-runtime
    title: Read roster conversations and deliver signed chat on both runtimes
    role: backend
    size: L
    acceptance:
      - Standalone and Paseo expose bounded filtered history, pending messages and task output through the project chat process.
      - Scratch sends reach the intended session on each runtime and tests reject replay, changed text and replaced recipients.
  - key: chat-panel
    title: Dock lead chat across views and follow the selected task's output
    role: platform
    size: M
    depends: [chat-runtime, room]
    acceptance:
      - Desktop and phone checks open chat from every view, follow issue, PR and run references and return to the same row.
      - A reassigned task stops streaming and a project switch cannot send a draft to another lead.
  - key: goal-data
    title: Connect signed goal creation and revision requests to checked design heads
    role: backend
    size: L
    acceptance:
      - Project reads return checked tasks, errors, head, estimate, approval ask and filing progress using the goal command's trust rules.
      - Signed goal retries reuse the issue and signed edits reach the lead with the exact base and diff.
      - Tests cover a fork, a stale head, cyclic edits and interrupted filing.
  - key: goal-view
    title: Edit and approve a dependency graph in Plan and track filed tasks
    role: platform
    size: L
    depends: [goal-data, task-state]
    acceptance:
      - A scratch goal moves from entry through a requested revision and a new checked head to a signed Inbox answer on the same screen.
      - Graph and keyboard list show equivalent dependencies at both widths and filed nodes open their project timelines.
      - A new push prevents stale approval and partial filing preserves pending nodes.
  - key: measures
    title: Calculate landing and retry measures with sample coverage by project and model
    role: backend
    size: M
    acceptance:
      - All five measures match the design on dated samples with drill-down links and reconcile with task cost records and CI runs.
      - Tests cover shared and resumed work, missing prices, changed heads, window boundaries and combined medians.
  - key: analytics
    title: Add trends and a model leaderboard with links to contributing work
    role: platform
    size: M
    depends: [measures]
    acceptance:
      - Desktop table and phone rows show the same filtered measures, coverage and links for one or all projects.
      - Browser checks exercise keyboard drill-down, missing history, zero samples and an unavailable project.
  - key: setup-answers
    title: Preview typed setup answers and apply a signed step in its project home
    role: backend
    size: L
    acceptance:
      - Preview reuses setup validation and detection without writing state and Apply verifies the exact answers and plan before saving or changing anything.
      - Scratch tests cover concurrent changes, repository switches, empty job selections, run-only answers and secret rejection.
  - key: setup-wizard
    title: Walk through every setup question, preview and verification in the browser
    role: platform
    size: L
    depends: [setup-answers]
    acceptance:
      - Desktop and phone complete the scratch wizard including all four question kinds, provider recheck and a return from a terminal secret prompt.
      - Browser checks cover Back, resume, stale previews, cancelled signatures and retry after failed verification.
      - The verified result matches the terminal plan for the same repository and installation choices.
```
