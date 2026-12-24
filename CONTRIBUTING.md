# Contributing to Crewmill

Thank you for helping build the factory.
This page covers the setup, the checks every change runs, how the tests see a project, and how a pull request lands.
For a suspected vulnerability, follow [the security policy](SECURITY.md) instead of opening an issue.

## Before you start

Open an issue to discuss a change or report a reproducible bug.
Describe a request as a capability any project could use: the factory names no project in its code, docs, issues or pull requests, and its CI refuses a project name in a title, body or commit message.
Keep a project's own evidence in that project's issues.

## Set up

Use the Node version in [`.nvmrc`](.nvmrc) and the pnpm version in [`package.json`](package.json).

```sh
git clone https://github.com/aminry/crewmill.git
cd crewmill
pnpm install --frozen-lockfile
```

The factory is TypeScript that Node runs directly, so there is no build step.
Entry points live in `scripts/factory/` (commands and jobs), `scripts/ci/` (CI checks) and `scripts/program/` (release and helper scripts).

## Run the checks

Run these from the repository root before you open a pull request:

```sh
pnpm typecheck && pnpm lint && pnpm format:check
pnpm exec vitest run --testTimeout=30000 <the test files you touched>
python3 -I scripts/ci/check-project-names.py
node scripts/ci/check-private-details.ts HEAD
```

`pnpm test` runs the whole suite, which Factory CI also runs on every push.
For a shell script or workflow change, also run ShellCheck and actionlint as [`.github/workflows/ci.yml`](.github/workflows/ci.yml) does.

The [private-details check](scripts/ci/check-private-details.ts) scans committed paths and blobs for home paths, private and link-local IP ranges, internal DNS names, personal email addresses, and common account and project ID formats.
Use synthetic project data, reserved example domains for sample addresses, and loopback for local services.
Commits carry a GitHub noreply address as author and committer; Factory CI refuses any other.

## Tests and the example project

The tests need no real project: they run against the example project in [`scripts/factory/example-project/`](scripts/factory/example-project/), a small project that declares every piece the factory reads.
Before a test run it is copied into the run's temp folder as a Git checkout, as a real installation names its project checkout.
To change what a test sees of a project, change the example, not the test.
New behaviour comes with a test that fails without the change.

A change to what the factory reads from a project also runs each project's contract suite; [Factory CI and the contract suites](docs/contributing/ci.md) explains how, and how to run one locally.

## Open a pull request

1. Branch from `main` and open a draft pull request.
2. Put a proof plan at the top of the body: for each thing the change must do, how it is proven on real inputs.
3. Record each check you ran and its result under `## Verification`.
4. Name the issue with `Refs: issue N`, or `Fixes: issue N` on its own line to close it when the change lands.

## How a change lands

```mermaid
flowchart LR
  d["Draft pull request"] --> ci["Factory CI result<br/>and Public text pass"]
  ci --> rv{"Gates the review<br/>policy requires"}
  rv -- "approved" --> rd["Ready"]
  rv -- "none" --> rd
  rd --> mq["Merge job admits it<br/>to the merge queue"]
  mq --> m[("main")]
```

The review policy in [`.factory/project.yml`](.factory/project.yml) decides which review gates a change needs from the paths it touches: documentation and settings need none, code needs a security review, and the Markdown files agents read as instructions always need the strictest set.
A gate's verdict binds to the exact head: a push that changes the pull request's own patch needs the gates again.
A clean merge of `main` keeps an approval when the pull request's own patch is unchanged, and for G6 only once the factory's clean-merge verifier reproduces the merge; a fork's approval counts only on its exact head.
Once the head is approved and green, mark the pull request ready; the factory's merge job admits it to the merge queue, which tests it on top of `main` and lands it.
Do not push to a queued pull request or edit its description, since either takes it out of the queue.
[Landing a factory pull request](docs/contributing/landing.md) describes every rule, including pull requests from forks.

## Write documentation

Documentation lives in [`docs/`](docs/README.md), with the deep reference beside the code in [`scripts/factory/README.md`](scripts/factory/README.md).
Follow [Writing docs](docs/contributing/writing-docs.md): describe the current code only, one sentence per line, and diagrams as Mermaid code.

## Agents working on the factory

AI agent sessions that change this repository follow [`AGENTS.md`](AGENTS.md), and the lessons behind the factory's practices are in the [operating notes](docs/notes/README.md).
