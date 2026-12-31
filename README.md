<p align="center">
  <img src="docs/assets/hero.jpg" alt="Crewmill, an AI software factory: issues flow in, AI agent seats build them, review gates approve them, a merge queue lands them, and working software ships out" width="100%">
</p>

<p align="center">
  <strong>An AI software factory for your GitHub repository.</strong><br>
  Crewmill keeps a team of AI coding agents working through your issues, reviews every change, lands what passes and tells you only what needs a human.
</p>

<p align="center">
  <a href="docs/getting-started.md">Getting started</a> ·
  <a href="docs/concepts/overview.md">How it works</a> ·
  <a href="docs/README.md">Documentation</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

## See it in three minutes

<p align="center">
  <a href="https://github.com/aminry/crewmill/releases/download/explainer-video-v1/crewmill-explainer.mp4">
    <img src="https://github.com/aminry/crewmill/releases/download/explainer-video-v1/how-it-works.gif" alt="A loop of the explainer video: issues go to builder seats, a draft pull request pins its exact commit, review gates approve it, and the merge queue lands it on main" width="100%">
  </a>
</p>

<p align="center">
  <a href="https://github.com/aminry/crewmill/releases/download/explainer-video-v1/crewmill-explainer.mp4"><strong>Watch the narrated explainer (3.5 minutes)</strong></a>: the problem Crewmill solves, an installation's internals, and how a change moves from issue to <code>main</code>.
</p>

## What it is

Crewmill is a software factory you run on a Mac or a Linux machine against your own repository: a crew of AI agents that build, review and land changes the way a good engineering team does.
You describe how your project wants to be run in one file, `.factory/project.yml`.
The factory then picks up the repository's issues, gives each one to a fresh agent session, has the pull request reviewed by the gates your policy requires, lands it through a merge queue, and watches the base branch afterwards.

It is for teams and solo engineers who want agents to carry work from issue to landed change on a real codebase, with the same review, CI and merge discipline a good human team keeps.

## How it works

```mermaid
flowchart LR
  issue["GitHub issue"] --> runner["Task runner"]
  runner --> builder["Builder session<br/>(one per task)"]
  builder --> pr["Draft pull request"]
  pr --> gates{"Review gates<br/>(your policy)"}
  gates -- "CHANGES" --> builder
  gates -- "APPROVE" --> queue["Merge queue"]
  queue --> main[("Base branch")]
  main --> watch["Watch and<br/>main health"]
  watch -- "needs a decision" --> desk["Desk: your one<br/>agent contact"]
  desk --> you(("You"))
```

- **Task runner.** Each builder role in your project is a seat; when one is free and an issue is eligible, the runner starts one fresh agent session for that single issue.
- **Review gates.** Reviewer sessions post a verdict for the exact head; your review policy says which gates each path needs, from none for docs to a security review for code.
- **Merge queue.** Approved, green heads are tested on top of the base branch and land in order; a red landing is routed back and reverted if nobody fixes it.
- **Desk and dashboard.** You talk to one agent, the desk, and see the live state on a dashboard or with `crewmill status`.

Read [How the factory works](docs/concepts/overview.md) for the full picture.

## Highlights

- **One fresh session per task**, replaced from a handover file when it stalls, so context stays small and costs stay predictable.
- **Verdicts bound to an exact head**, carried to a later head only when the pull request's own patch is unchanged (for G6, once a verifier reproduces the clean merge, and never for a fork).
- **Per-path review policy** with a floor no path class can lower.
- **Main health that stops the line** on a red base branch, routes failures and pauses new starts in the affected areas.
- **Usage-aware routing** across provider accounts, with session and weekly limits.
- **Projects declare, the factory runs**: roles, CI names, hooks and merge settings live in your repository, never in the factory's code.
- **Several projects or installations on one Mac**, each with its own desk, caps and state.

## Quick start

On macOS, or Linux with systemd, with Git, Node and pnpm at the pinned versions, [Paseo](https://github.com/getpaseo/paseo) with a Claude or Codex account, and admin access to your repository:

```sh
git clone https://github.com/aminry/crewmill.git
cd crewmill
scripts/setup.sh OWNER/REPOSITORY
```

Setup checks the Mac and opens a pull request in your repository with its factory settings.
Review and merge it, then run the same command again: it installs the factory, applies the repository settings, seats the lead and runs the task runner's first dry pass.
[Getting started](docs/getting-started.md) walks through every step.

## How a project plugs in

The project owns one file on its default branch, `.factory/project.yml`, in the format of [`project.schema.json`](scripts/factory/project.schema.json).
It declares the repository and its CI, the builder seats, the review policy, the task rules, usage limits and the project's own operations hooks.
Every section a project does not need has a [documented default](docs/reference/project-file-defaults.md), so a one-person repository's file is about a dozen lines.
The factory reads it from the reviewed default branch, validates it on every start, and stops rather than guess when a required field is missing or any field is invalid.
[Configure a project](docs/guides/project-file.md) walks through every part.

### Choosing accounts for new builders

Save `{"routingPolicy":{"builderRanking":"weeklyRemaining","bandPct":3,"builderFallbackOrder":["antigravity","claude"]}}` as `routing.json`.
Run `crewmill config apply --file routing.json --reason 'Rank new builders by weekly credit'` for one project and check `crewmill config show` and `crewmill capacity`.
The same fields go under `usage.routingPolicy` in the project file.
By default builders use projected headroom (`projected`) and the ordered list is empty.

`weeklyRemaining` chooses the largest unused percentage of the active weekly window, even above the projected target.
The router subtracts the estimated cost of earlier starts in the same tick from fresh readings for ranking and reports the observed share in the note.
Readings older than the projection freshness limit count as unknown.
A role keeps its eligible account within `bandPct` percentage points of the best (default 10), with route order breaking other ties.
The route note shows remaining shares and names missing readings.
Unreadable accounts and per-use Gemini CLI take route order after readable subscriptions and can still take a start.

`builderFallbackOrder` tries each provider or account in order only after hard limits or exclusions rule out every unlisted choice.
For example, `antigravity` covers both pools while `antigravity-claude` covers one.
The existing `builderLastResort` group comes after ordinary accounts and before ordered fallbacks.
Weekly ranking and an opened ordered fallback take precedence over outcome routing.
Weekly ranking applies to fresh builder starts.
The fallback order also applies when replacing a builder stuck at its limit.

## Documentation

|                |                                                                                                                                                                                                                                                                                                       |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Start**      | [Getting started](docs/getting-started.md) · [How the factory works](docs/concepts/overview.md)                                                                                                                                                                                                       |
| **Concepts**   | [Architecture](docs/concepts/architecture.md) · [Tasks and seats](docs/concepts/tasks-and-seats.md) · [Reviews](docs/concepts/reviews.md) · [Landing](docs/concepts/landing.md) · [Monitoring and incidents](docs/concepts/monitoring.md)                                                             |
| **Guides**     | [Configure a project](docs/guides/project-file.md) · [Put a project under the factory](docs/guides/onboarding.md) · [Operate an installation](docs/guides/operating.md) · [Operating settings](docs/guides/operating-settings.md) · [Several installations or projects](docs/guides/installations.md) |
| **Reference**  | [Commands and jobs](scripts/factory/README.md) · [Project file schema](scripts/factory/project.schema.json) · [Dashboard](scripts/factory/dashboard/README.md) · [Contract suites](scripts/factory/contract/README.md)                                                                                |
| **Contribute** | [Contributing](CONTRIBUTING.md) · [Factory CI and contract suites](docs/contributing/ci.md) · [Landing a factory pull request](docs/contributing/landing.md) · [Writing docs](docs/contributing/writing-docs.md)                                                                                      |

## Working on the factory

The factory is TypeScript run directly by Node, with its tests running against a bundled example project, so no real project is needed to develop it.
[Contributing](CONTRIBUTING.md) covers the setup, the checks and how a change lands, and [Factory CI and the contract suites](docs/contributing/ci.md) covers what CI runs and how each project's contract suite guards a factory change.

When a change alters what the factory reads from a project, also run the installation's other projects' contract suites against it, from the factory checkout that holds the change:

```sh
crewmill contract local [--project <id>] [--ref <factory ref>]
```

It clones the factory at the commit (by default the checkout's `HEAD`, so commit the change first) and each enabled project at its default branch into a folder of its own in the scratch root, stages, installs and runs each suite and its typecheck as the installation's contract runs do, and prints one line per project with its log.
Each suite waits for the installation's contract turn, so one suite runs at a time on the host and none goes ahead of a merge-queue draft's; the turn's lock in the factory project's home is the only thing it writes outside the scratch root, and it posts nothing.
Each suite leaves its log, including the two commit IDs and the command to rerun that pair from the factory checkout.
The command removes its own clones on success, failure or interruption and exits non-zero on failure.
Without an installation, run a project's suite by hand from a separate clone of the factory, with the project checked out as `product/`:

```sh
git clone <the project repository> product
(cd product && pnpm install --frozen-lockfile)
bash scripts/ci/stage-contract.sh product
pnpm test:contract && pnpm typecheck:contract
```

[Tests and the example project](docs/contributing/ci.md#tests-and-the-example-project) explains the suite and its staging.

### Landing this repository

The factory's own pull requests land through the factory itself: its merge job admits a head once the gates the review policy requires approved that exact head and `Factory CI result` passed on it, and Mergify's merge queue tests it on top of `main` and lands it.
An approval of an earlier head counts only when the pull request's own patch is unchanged against `main`; for G6 the factory's clean-merge verifier must also reproduce the merge, and a fork's approval never carries.
The merge job logs why it refuses a pull request (`factory-merge:` lines in `collect.log`), and `crewmill status` shows the latest.
[Landing a factory pull request](docs/contributing/landing.md) describes every rule.

## Security and license

Report a suspected vulnerability as the [security policy](SECURITY.md) describes.

Crewmill is available under the [Apache License, Version 2.0](LICENSE).
Copyright 2026 The Crewmill contributors.
See [NOTICE](NOTICE).
