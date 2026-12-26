# Plan: easy setup, goal mode, and pluggable runtimes and merge queues

This plan makes Crewmill quick to set up and removes two hard dependencies: Paseo for running agent sessions, and Mergify for landing.
It covers six parts: a setup wizard, a doctor, lead-led setup, a task-store interface with goal mode, an agent-runtime interface, and a merge-queue interface.
Every part is built in small steps behind interfaces, so the factory keeps running unchanged while each step lands.

The owner chose the direction on 2026-12-24:

- Setup: a CLI wizard and `crewmill doctor` first, then setup run by the lead in conversation; a dashboard web wizard comes later.
- Tasks: GitHub Issues stay the store, behind a task-store interface, and goal mode adds a reviewed design and an owner approval before the lead files issues.
- Runtime: Paseo moves behind an agent-runtime interface, and a standalone runtime that runs provider CLIs directly is added beside it.
- Merge queue: one interface with three engines (none, GitHub's merge queue and Mergify), which the wizard suggests and sets up.

## Why

Putting a repository under the factory today takes about six manual steps, and most of them assume the person already knows how the factory works.

| Step today | What makes it hard |
| --- | --- |
| Prepare the Mac | `install.sh` refuses to start without Paseo, and `crewmill init` needs a working Codex provider in Paseo. |
| Write `.factory/project.yml` | The schema has 18 required top-level sections, many of them only for a web product (runner fleet, staging, resets, databases). The example file is about 470 lines, and a project with none of those parts still writes placeholders for them. |
| Apply GitHub settings | Labels, the branch ruleset, required checks, the merge method, repository variables, the Mergify app and the review-gate app are applied by hand from a checklist in the onboarding pull request. |
| Install jobs | Ten job installers, each run by hand, some with `off`, `dry` or `on`. |
| Seat the lead | The owner starts a Paseo session with the right team label, copies its ID and runs `crewmill seat assign lead` and `crewmill seat init`. |
| Plan the work | Nothing tells a new user which labels an issue needs, or that the lead can plan a goal for them. |

There are also two configuration blocks for one idea: `product.mergeQueue` (the product's Mergify passes) and `factory.mergeQueue` (the merge job's queue), and Mergify is the only queue either knows.

## Goals

- A new user goes from a GitHub repository to a first landed task with one command and a handful of answers, in under 30 minutes of their own time.
- Every step can be run again: it detects what is done, does only what is missing, and stops at the first failure with the fix to apply.
- Every change to GitHub or to the Mac is previewed before it is made, and the preview is the exact set of calls the step will make.
- The same steps run from a TTY wizard, from an answers file in a script, and from the lead in conversation.
- A project file holds only what is specific to the project; everything else has a documented default.
- The factory runs without Paseo, with the same roles, caps, routing, reviews and messages.
- The factory lands pull requests with no merge queue, with GitHub's merge queue, or with Mergify.
- No behaviour of a running installation changes until its operator switches an engine or runtime.

## Non-goals

- A hosted service or a multi-tenant control plane: an installation stays one machine and the owner's own accounts.
- Task stores other than GitHub Issues in this plan: the interface makes them possible, and they are later work.
- Merge-queue engines other than the three named here.
- A web wizard in this plan's first phases: it reuses the same steps once they exist.
- Windows support.

## The shape of the change

```mermaid
flowchart TB
  subgraph front["Front ends"]
    wiz["crewmill setup<br/>(TTY wizard)"]
    ans["crewmill setup --answers<br/>(scripts, CI)"]
    lead["Lead-led setup<br/>(plan JSON in chat)"]
    doc["crewmill doctor"]
  end
  steps["Setup steps<br/>detect, plan, apply, verify"]
  subgraph seams["Interfaces"]
    rt["AgentRuntime"]
    mq["MergeQueueEngine"]
    ts["TaskStore"]
  end
  subgraph impl["Implementations"]
    paseo["Paseo"]
    standalone["Standalone<br/>(provider CLIs)"]
    none["none"]
    ghq["GitHub merge queue"]
    mergify["Mergify"]
    issues["GitHub Issues"]
  end
  wiz --> steps
  ans --> steps
  lead --> steps
  doc --> steps
  steps --> rt
  steps --> mq
  steps --> ts
  rt --> paseo
  rt --> standalone
  mq --> none
  mq --> ghq
  mq --> mergify
  ts --> issues
```

The jobs (collect, recycle, reviews, watch, the merge job) call the three interfaces instead of `paseo`, Mergify commands and issue endpoints directly.

## Setup: `crewmill setup` and `crewmill doctor`

### The step contract

Setup is a fixed, ordered list of steps.
Each step is one module with four functions:

```ts
interface SetupStep {
  id: string; // 'prerequisites', 'runtime', 'project-file', ...
  /** Read-only: what is already in place, and what is missing. */
  detect(context: SetupContext): Promise<Detected>;
  /** The questions this step still needs answered, given what it detected. */
  questions(detected: Detected, answers: Answers): Question[];
  /** The exact changes it would make: no side effects. */
  plan(detected: Detected, answers: Answers): Change[];
  /** Makes the planned changes, then re-detects. */
  apply(changes: Change[], context: SetupContext): Promise<Applied>;
  /** Read-only: whether the step's outcome holds now. */
  verify(context: SetupContext): Promise<Check[]>;
}
```

A `Change` is a typed record of one effect, and the preview prints it: a GitHub API call with its method, path and body, a file written with its diff, a launchd agent loaded with its label and plist, or a command run with its arguments.
`apply` runs only the changes `plan` returned, so the preview is the change.
A change that needs a person (installing a GitHub App in the browser, for example) is a `manual` change: the wizard prints the link and the exact choices, waits, and then re-detects.

`crewmill doctor` runs every step's `detect` and `verify` and nothing else, so it is safe for any role to run.
The current `crewmill doctor` checks (the event log and the owner keys) become the `state` step's checks, so nothing it reports today is lost.

### The steps

```mermaid
flowchart LR
  p["1 prerequisites"] --> r["2 runtime"]
  r --> a["3 accounts"]
  a --> i["4 installation"]
  i --> pr["5 project"]
  pr --> pf["6 project file"]
  pf --> gh["7 GitHub settings"]
  gh --> mq["8 merge queue"]
  mq --> rg["9 review gates"]
  rg --> j["10 jobs"]
  j --> l["11 lead"]
  l --> w["12 first work"]
  w --> v["13 verify"]
```

| Step | Detects | Asks | Changes |
| --- | --- | --- | --- |
| 1. prerequisites | macOS, Git, the Node version in `.nvmrc`, pnpm, Python 3, `gh` and its login and scopes. | Nothing, unless a tool is missing. | Prints the install command for each missing tool (Homebrew where it applies); runs it only with `--yes`. |
| 2. runtime | Paseo and its daemon, and each provider CLI (`claude`, `codex`, `gemini`) with its login. | Paseo or standalone, when both are usable; Paseo is suggested when it is already running. | Records `runtime` in the installation's settings. |
| 3. accounts | The provider accounts the runtime can use and their quota readings. | Which providers serve builders, reviewers and the lead, from a routing preset. | Writes the installation's routing settings (`crewmill config apply`). |
| 4. installation | Existing installations on the Mac (`crewmill installations`). | Join one or make a new one, and its name. | Runs the current installer: the home, `app/`, the commands and the collect job (`install.sh`, `crewmill onboard`). |
| 5. project | The repository, its default branch, the account's permission on it, whether the owner is a user or an organization, its visibility and plan. | The repository, when not given on the command line. | Clones the product checkout and registers the project. |
| 6. project file | An existing `.factory/project.yml`; otherwise the CI workflows, the check names of recent runs on the default branch, the existing labels and `AGENTS.md`. | A preset (see below) and the few values it cannot detect. | Writes a starter project file and opens the onboarding pull request; see [The starter project file](#the-starter-project-file). |
| 7. GitHub settings | The labels, the default branch ruleset, the merge method settings and the repository variables. | Nothing beyond the preset. | Creates the labels, writes the ruleset (required checks, squash only, no direct push, no force push) and sets the variables, each from the preview. |
| 8. merge queue | The engine in use, if any; PR volume and CI duration over the last 14 days; whether GitHub's merge queue is available to this repository. | The engine, with a suggestion; see [Choosing an engine](#choosing-an-engine). | Sets the engine up; see [Merge queue](#merge-queue). |
| 9. review gates | The review-gate check and its GitHub App. | Whether to publish the check now (it can be added later). | Prints the App's manual creation steps, then stores its ID and key. |
| 10. jobs | The launchd agents of the installation and their switches. | A job set from the preset: core (collect, watch, recycle, reviews, sweeps) and optional (dashboard, cost, backup). | Runs each job's installer; the task runner starts `dry`. |
| 11. lead | A seated lead and its seat state. | The lead's provider and model, from the accounts step. | Starts the lead session through the runtime, seats it and initializes the seat state. |
| 12. first work | Open issues with task labels. | Plan by hand, or start a goal. | Prints the issue label template, or runs `crewmill goal`; see [Goal mode](#goal-mode). |
| 13. verify | Everything above, through `crewmill doctor`, and one dry task-runner pass. | Whether to switch the task runner on. | Switches the task runner `on`. |

As built, the steps run in the order each one's inputs allow: prerequisites, runtime, project, project file, installation, accounts, GitHub settings, merge queue, lead, first work, jobs, the doctor's `state` checks, and verify.
The installer reads the project file from the default branch, so the installation follows the project file; the accounts step and the steps after it load the project from the installation's product checkout; and launchd starts the task runner's first pass as the jobs step loads it, so the jobs follow the lead and first work, whose seat state and issues that pass reads.
The [setup reference](../../scripts/factory/README.md#setup-steps-crewmill-setup-and-the-doctor-crewmill-doctor) lists the steps as they run.

### Running it

```sh
crewmill setup OWNER/REPOSITORY             # TTY wizard
crewmill setup OWNER/REPOSITORY --dry-run   # every step's preview, no changes
crewmill setup --answers setup.yml --yes    # no questions, for scripts
crewmill setup --only github-settings       # one step
crewmill setup --plan --json                # steps, questions and previews as JSON
crewmill doctor                             # detect and verify only
```

- Idempotent: a step whose `detect` finds its outcome in place plans no change.
- Resumable: answers and the last completed step are kept in `setup-state.json` in the installation home, so a run that stopped resumes where it stopped and asks nothing it already asked.
- `--answers <file>`: a YAML file keyed by question ID; a missing answer stops a non-interactive run with the question it needs.
- `--yes`: applies without the confirmation prompt; it still prints every preview.
- `--dry-run`: prints every step's detection and preview and changes nothing.
- No secret is written to the answers file or the setup state: keys are read from the keychain or prompted for and stored in the keychain.

An answers file:

```yaml
repo: acme/shop
installation: { join: default }
runtime: standalone
preset: solo
providers:
  lead: claude
  builders: [claude, codex]
  reviewers: [codex]
mergeQueue: github
jobs: [dashboard]
firstWork: goal
```

The first install has no `crewmill` command yet, so a bootstrap script in this repository (`scripts/setup.sh`) checks the prerequisites, installs the pinned dependencies and runs `crewmill setup` from the checkout.

### The starter project file

The project file gets a defaults layer: every section that serves only some products becomes optional, with a documented default that turns the part off.
A project with no runner fleet, staging, resets, databases or heavy slots writes none of those sections and gets no placeholders.
The schema keeps rejecting unknown fields, and the defaults live in the factory, so a project file stays short and still fails loudly on a typo.

A starter file for the `solo` preset is about 20 lines:

```yaml
version: 1
preset: solo
product:
  repo: acme/shop
  base: main
  queueChecks: [CI result]
builderSeats:
  - role: platform
    slots: 2
review:
  policy:
    default: [g5]
```

The required checks are `product.queueChecks`, the checks a train already needs to land, rather than a second list under `product.ci`; [Project file defaults](../reference/project-file-defaults.md) lists every default and preset.

| Preset | For | Seats | Review | Queue | Jobs |
| --- | --- | --- | --- | --- | --- |
| `solo` | One person, one repository | Lead and two builders of one role | G5 on every change | Suggested by volume, usually none | Core |
| `team` | A busy repository | Lead and four builders over two roles | G5 on every change, G6 on workflows, settings and security paths | Suggested by volume, usually a queue | Core and dashboard, cost, backup |
| `custom` | A product with fleet, staging or resets | Asked | Asked | Asked | Asked |

The step writes the file deterministically from what it detected, so a simple repository needs no agent session to onboard.
The agent-assisted onboarding of today (`crewmill init`) stays as the `custom` path, for a repository whose CI needs a light path or new required results.

### Lead-led setup

Once an installation has a lead, the lead runs the same steps for the owner in conversation.

```mermaid
sequenceDiagram
  participant O as Owner
  participant L as Lead
  participant S as crewmill setup
  O->>L: "Put acme/shop under the factory"
  L->>S: setup acme/shop --plan --json
  S-->>L: detections, questions, previews
  L->>O: the questions, with suggestions
  O->>L: answers
  L->>S: setup --answers ... --dry-run
  S-->>L: previews
  L->>O: the previews of changes that need approval
  O->>L: approval
  L->>S: setup --answers ... --yes
  S-->>L: applied, verified
  L->>O: done, and what is next
```

- `--plan --json` gives the lead the steps, each step's detection, its open questions with their suggestion and reason, and the previews.
- The lead asks the owner the questions it cannot answer from the repository, in one message.
- A step whose changes touch GitHub repository settings, install or switch launchd jobs, or start paid sessions is an approval step: the lead shows its preview and applies it only after the owner's explicit yes, which the setup state records with the time and the owner's words.
- Read-only steps and `crewmill doctor` need no approval.
- A note in `docs/notes/` tells the lead how to run setup, and the lead's prompt points to it.

## Tasks

### The task-store interface

The factory's task reads and writes move behind one interface, with GitHub Issues as its only implementation in this plan.

```ts
interface TaskStore {
  list(filter: TaskFilter): Promise<Task[]>; // open tasks with labels, body, parent, blockers
  get(id: string): Promise<Task | undefined>;
  create(task: NewTask): Promise<Task>; // goal mode files through this
  update(id: string, change: TaskChange): Promise<void>; // labels, title, body
  comment(id: string, body: string): Promise<void>;
  close(id: string, reason: 'completed' | 'not_planned', note?: string): Promise<void>;
  dependencies(id: string): Promise<string[]>; // `Depends on:` lines and GitHub's blocked-by
  closedBy(pull: PullRef): Promise<string[]>; // closing keywords and manual links
}
```

The backlog collector, claims, task closing, the desk's issue reads, dependency notices and the dispatcher's eligibility read go through it.
The public text guard and the label rules stay above the interface, so every store gets them.
A task's ID stays the issue number for GitHub Issues, so existing labels, claims, branch names and `Fixes: issue N` lines keep working.

### Goal mode

Goal mode lets the owner describe an outcome and have the lead plan and file the work, with a review and an approval before any builder starts.

```mermaid
flowchart LR
  g["crewmill goal<br/>'outcome'"] --> gi["Goal issue<br/>(label goal)"]
  gi --> d["Lead writes a design PR<br/>docs/plans/&lt;slug&gt;.md"]
  d --> rv["Review gates<br/>per policy"]
  rv --> ap["Owner approves"]
  ap --> f["crewmill goal file<br/>issues with labels and Depends on"]
  f --> b["Dispatcher starts builders"]
```

1. `crewmill goal "<outcome>"` (or `--from <file>`) opens a goal issue labelled `goal` and sends it to the lead.
2. The lead writes a design pull request with the plan in `docs/plans/<slug>.md`.
   The plan ends with a machine-readable task block: per task its key, title, role, acceptance criteria, `depends` keys and a size.
3. The design pull request goes through the review policy like any other change, and shows an estimated cost from the factory's median task cost.
4. The owner approves the goal: `crewmill goal approve <goal>` from the owner shell, or the owner's decision on the dashboard.
   Approval is recorded on the goal issue with the exact design head it approved.
5. `crewmill goal file <goal>` files one issue per task through the task store, with the project's wave, epic and role labels, `Depends on: #N, #M` lines, and the goal as their parent.
   It runs `--dry-run` first and shows the issues it would file.
   Each filed issue carries a marker with the goal and the task key, so a second run files only what is missing.
6. The dispatcher picks the issues up as it does today, and the goal closes when its last task closes.

A user who prefers to plan by hand files issues with the labels the project file declares, and the `first work` step prints a template for them.

## Agent runtimes

### The agent-runtime interface

The factory calls `paseo` in about twenty modules today: the task runner, the review runner, sends, listings, cost, usage, sweeps, seat commands and notices.
They move behind one interface, chosen per installation:

```ts
interface AgentRuntime {
  readonly kind: 'paseo' | 'standalone';
  providers(): Promise<ProviderInfo[]>; // which provider entries this runtime can start
  start(spec: SessionSpec): Promise<Started>; // role, entry (provider, model, thinking, mode), workspace, labels, env, prompt
  list(scope: ListScope): Promise<Session[]>; // id, labels, cwd, workspace, status, created, last activity
  send(id: string, message: string, behavior: 'queue' | 'steer' | 'interrupt'): Promise<Delivery>;
  inspect(id: string): Promise<SessionDetail>; // status, model, cost, archived
  logs(id: string, tail: number): Promise<string>;
  archive(id: string, options?: { force?: boolean }): Promise<void>;
  resume(id: string, prompt?: string): Promise<void>;
  workspace: {
    create(spec: WorkspaceSpec): Promise<Workspace>; // local folder, or a worktree on a new branch
    list(): Promise<Workspace[]>;
    archive(id: string): Promise<void>;
  };
  usage(): Promise<AccountUsage[]>; // quota readings per account
}
```

- The factory's own rules stay above the interface: roles and seats, the session caps, routing, launch labels, duplicate and late-start checks, the cost report and the handover protocol.
- `SessionSpec` holds what `runArgs` and `workspaceArgs` build today, as data instead of an argument list.
- Each runtime declares the provider entries it can start, and routing skips an entry the runtime cannot start, with a reason in the status report.

### The Paseo runtime

The Paseo runtime is today's calls, moved without change.
Its tests compare the argument lists it builds with the ones the factory builds today, so the extraction changes no behaviour.

### The standalone runtime

The standalone runtime runs provider CLIs directly and keeps its own session records in the installation home.

```mermaid
sequenceDiagram
  participant F as Factory job or crewmill send
  participant R as Standalone runtime
  participant I as Inbox (sessions/<id>/inbox)
  participant S as Supervisor (launchd)
  participant P as Provider CLI
  F->>R: start(spec)
  R->>R: git worktree add, session record
  R->>I: first prompt
  S->>I: messages waiting, no turn running
  S->>P: one turn: resume provider session with the messages
  P-->>S: streamed JSON output, provider session ID, cost
  S->>R: turn ended: status idle, cost, last activity
  F->>R: send(id, message, queue)
  R->>I: message
  S->>P: next turn
```

- **Sessions**: a record per session in `sessions/<id>.json` in the home: the factory's own session ID, role, labels, provider entry, workspace, the provider's session ID, status (`starting`, `running`, `idle`, `failed`, `archived`), cost and times.
- **Workspaces**: a local folder, or a worktree the runtime adds with `git worktree add` on a new branch in the installation's worktree folder; archiving removes it with `git worktree remove` only when it is clean.
- **Turns**: a session runs as a series of turns.
  A turn is one provider CLI process that resumes the provider's session with the waiting messages, in its own process group, with the role's time limit.
  Claude Code runs as `claude -p --resume <id> --output-format stream-json`, Codex as `codex exec resume <id> --json`, and Gemini through its non-interactive mode, each with flags mapped from the entry's mode.
- **Inbox**: `send` appends to the session's inbox, and the supervisor delivers waiting messages at the next turn boundary.
  `queue` waits for the turn to end; `steer` is delivered first at the next boundary; `interrupt` stops the running turn's process group and starts a new turn with the message.
- **Supervisor**: one launchd agent (`agents`) that keeps running, starts turns, records their output in `sessions/<id>.log`, ends a turn that passes its limit, and marks a session `failed` when its CLI exits with an error, which the watch routes to the lead.
- **Resume**: a turn always resumes the provider's session ID, so a restart of the supervisor or the Mac loses no session; `resume` starts a turn with an optional prompt.
- **Tools and servers**: each role gets an explicit tool and MCP server configuration (for Claude Code, `--mcp-config` with `--strict-mcp-config`), so a session does not inherit the operator's own user-scope servers or their accounts.
- **Cost and usage**: a turn's cost comes from the CLI's own JSON output (its reported cost, or its tokens times the price table); quota readings come from each provider's usage output where it has one, and otherwise from its rate-limit errors.
- **The owner and the lead**: `crewmill chat lead` is a terminal front end over the same inbox and log, so the owner talks to the lead without Paseo; the dashboard's Chat view shows the same conversation, and sends with an owner passkey.

### Roles, caps, routing and cost with each runtime

| Concern | Paseo | Standalone |
| --- | --- | --- |
| Starting a session | `paseo run` in a Paseo workspace | A session record, a worktree and a first turn |
| Who holds a seat or a claim | Paseo's session listing with team and role labels | The runtime's session records, with the same labels |
| Session caps | Counted from the listing | Counted from the records, plus a cap on turns running at once |
| Routing | The entry's provider string | The entry's CLI, skipped when that CLI is not installed or not logged in |
| Messages | `paseo send` with a behavior | The inbox, delivered at turn boundaries |
| Cost | `paseo inspect` | The CLI's JSON output per turn |
| Usage limits | `paseo usage ls` | The provider's usage output or its rate-limit errors |
| The owner's view | The Paseo app | `crewmill chat`, then the dashboard |

## Merge queue

### The merge-queue interface

Landing goes through one engine, chosen in the project file as `landing.queue`, which replaces `factory.mergeQueue` and `product.mergeQueue` (the loader reads both old blocks for a release, with a deprecation line).

```ts
interface MergeQueueEngine {
  readonly kind: 'none' | 'github' | 'mergify';
  /** Hand an admitted head to the engine; the factory decides admission. */
  admit(pull: PullRef, head: string): Promise<AdmitResult>;
  dequeue(pull: PullRef, reason: string): Promise<void>;
  status(pull: PullRef): Promise<QueueStatus>; // absent, queued, checking, landed, left (with reason)
  /** Whether a branch or pull request is the engine's own draft. */
  isDraft(ref: { branch?: string; title?: string; author?: string }): boolean;
  /** The checks the engine needs on a head and on its drafts. */
  requiredChecks(): string[];
  freeze(on: boolean): Promise<void>;
  setup: { detect(): Promise<Detected>; plan(answers: Answers): Change[]; test(): Promise<Check[]> };
}
```

Admission stays the factory's own decision for every engine: the approvals of the exact head, the required checks, holds and freezes.
The engine only lands what the factory admitted, and the merge job reports any landing it did not admit.

### The engines

| Engine | Admit | Drafts | Needs |
| --- | --- | --- | --- |
| `none` | The merge job squash-merges the head itself, with `--match-head-commit`, only when the head contains the current base and its checks passed there; a behind head gets a branch update and a new CI run first. | None. | Nothing beyond the ruleset. |
| `github` | GraphQL `enqueuePullRequest` with the expected head, and `dequeuePullRequest` to take it out; status from the pull request's `mergeQueueEntry`. | `gh-readonly-queue/<base>/pr-<n>-<sha>` branches. | A ruleset with a merge queue rule, a `merge_group` trigger on every required workflow, and a repository owned by an organization (personal-account repositories cannot use it). |
| `mergify` | The `@mergifyio queue` command, as today. | `mergify/merge-queue/` branches and their draft pull requests. | The Mergify app on the repository and a `.mergify.yml` with the factory's queue rules. |

The `none` engine is today's path with the queue switched off, and the `mergify` engine is today's queue path, both moved without change.

### Choosing an engine

The `merge queue` step reads the last 14 days of the repository and suggests an engine with its reason.

- `none` when landings are few or CI is quick: under about two hours of CI per day across landings (landings per day times the median CI minutes), since each behind head then costs one more CI run at most.
- `github` when a queue is worth it and the repository can use GitHub's merge queue: it needs no outside app and no extra account.
- `mergify` when a queue is worth it and GitHub's queue is not available here, or when the project needs Mergify's batching, priorities or partitions.

### Setting an engine up

- `none`: the step checks the ruleset (required checks, squash only) and sets nothing else.
- `github`: the step opens a pull request that adds `merge_group` to every workflow whose result is required, then, after it lands, adds the merge queue rule to the default branch ruleset (squash, the required checks, a check timeout from the CI duration), and finally tests the engine on a throwaway pull request that changes no file the factory reads.
- `mergify`: the step prints the app's installation link and the exact repository to choose (a manual change), adds a `.mergify.yml` with the factory's queue rules to the onboarding pull request, sets the queue variable, and tests the connection by waiting for Mergify's summary check on that pull request.
- Switching engines on a running project first freezes admission, waits for the queue to empty, switches, and unfreezes.

## Roadmap

Each step below is one pull request and one issue.
The four tracks run in parallel, and a step starts only when the steps it depends on have landed.

```mermaid
flowchart LR
  subgraph A["Setup"]
    A1["A1 step framework<br/>and doctor"]
    A2["A2 prerequisites,<br/>runtime, accounts"]
    A3["A3 project file<br/>defaults and presets"]
    A4["A4 starter project file<br/>and onboarding PR"]
    A5["A5 GitHub settings"]
    A6["A6 jobs"]
    A7["A7 lead and first work"]
    A8["A8 lead-led setup"]
    A9["A9 bootstrap script<br/>and docs"]
  end
  subgraph B["Merge queue"]
    B1["B1 engine interface:<br/>none and mergify"]
    B2["B2 landing.queue"]
    B3["B3 GitHub engine"]
    B4["B4 merge queue step"]
  end
  subgraph C["Tasks"]
    C1["C1 task store"]
    C2["C2 goal and design PR"]
    C3["C3 approve and file"]
  end
  subgraph D["Runtime"]
    D1["D1 interface:<br/>Paseo reads"]
    D2["D2 Paseo writes"]
    D3["D3 standalone core"]
    D4["D4 standalone reviews"]
    D5["D5 standalone builders"]
    D6["D6 standalone lead<br/>and crewmill chat"]
    D7["D7 Codex and Gemini"]
    D8["D8 cost and usage"]
  end
  A1 --> A2
  A1 --> A5
  A1 --> A6
  A3 --> A4
  A1 --> A4
  A1 --> A7
  A2 --> A8
  A4 --> A8
  A5 --> A8
  A6 --> A8
  A7 --> A8
  A8 --> A9
  B1 --> B2 --> B3 --> B4
  A1 --> B4
  C1 --> C2 --> C3
  D1 --> D2 --> D3 --> D4 --> D5 --> D6
  D3 --> D7
  D3 --> D8
```

| Phase | Steps | Outcome |
| --- | --- | --- |
| 1 | A1, A3, B1, C1, D1 | The seams exist and every running installation behaves as before. |
| 2 | A2, A4, A5, A6, B2, B3, C2, D2, D3 | A repository with simple CI can be set up by the wizard, the GitHub queue exists, and standalone sessions run. |
| 3 | A7, B4, C3, D4, D5, D7, D8 | Goal mode works end to end, the wizard sets any queue up, and standalone runs reviews and builders. |
| 4 | A8, A9, D6 | Lead-led setup, the bootstrap, and a fully Paseo-free installation. |
| Later | Linux, the dashboard wizard, more task stores | See below. |

### Later phases

- **Linux**: the jobs move behind a scheduler interface with launchd and systemd user units, and the paths and keychain reads behind a platform module; the standalone runtime needs no other change.
- **Dashboard wizard**: a web front end over the same steps and `--plan --json`.
- **More task stores**: the interface is ready for one once a user needs it.
- **Remote runners**: a runtime that starts sessions on another machine.

## Risks

- **Extraction changes behaviour**: the Paseo and Mergify extractions are tested against today's argument lists and commands, and land with no switch changed.
- **The standalone runtime's supervisor is a new long-running process**: it keeps no state in memory that is not also in the session records, so a restart resumes every session.
- **A preview that does not match what is applied**: `apply` takes only the `Change` records `plan` returned, and a test runs each step's plan and apply against a recorded GitHub.
- **Setup on a repository with branch protection already in place**: the GitHub settings step merges with existing rules and never removes one; a conflict stops it with the rule to resolve.
- **Lead-led setup with the owner's login**: every session runs with the owner's login, so an approval step's guard is the recorded owner yes, not a permission; an owner who wants a hard guard runs approval steps from their own shell.
- **Provider CLIs change their flags or output**: each adapter has a contract test against the installed CLI, and the doctor reports a version it does not know.
- **GitHub's merge queue behaves differently from Mergify** (no batching control, its own draft branches and merge commits): the engine has its own tests, and the commit identity check learns its merge commits.

## Decisions

The owner settled the open questions on 2026-12-24.

1. Distribution: the first install stays `git clone` plus the bootstrap script; an npm package follows once the wizard works.
2. Approval in lead-led setup: a recorded owner yes is enough at first; a dashboard passkey step for the riskiest steps (rulesets and secrets) can come later.
3. Usage limits without Paseo: where a provider has no usage output, its rate-limit error counts as a full account for routing.
4. The `solo` preset's review: G5 on every code change, and documentation-only changes land on green CI.
5. The standalone owner view: `crewmill chat` in a terminal is enough until the dashboard view exists.
