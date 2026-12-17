# Working rules for Crewmill's own sessions

This file holds the rules for sessions of the Crewmill project: its lead, its builders and its reviewers.
It applies once this repository runs as a project of the factory (`.factory/project.yml`).
A session of another project that works on this repository follows its own project's rules.
Each rule says why it exists; where a case is outside that reason, use judgement, and where a rule looks wrong, say so on the issue or to the lead rather than work around it.

Area knowledge (traps, commands and lessons) is in [`docs/notes/`](docs/notes/README.md), and how the factory works is in the [README](README.md).
Read the note for the area you are about to touch before you start.

## Why this repository is different

This repository is the factory itself.
Every installation updates its app from `main` within about 10 minutes (`update.sh`), so a landing changes the factory that runs every project of the installation, this one included.
That is why most changes need G6, why a red `main` is an incident, and why a change to what a project must provide waits for the other projects' leads.

## Who does what

- The owner talks only to the Crewmill lead about Crewmill.
- The lead rules on decisions, owns the roster and the backlog, and runs the operations the owner approves: factory releases, installation changes and anything on the factory Mac beyond a builder's own work.
- The leads of the installation's projects settle shared matters between them (provider accounts, the factory Mac, CI hosts, factory releases) and bring the owner only real decisions.
- G5 reviews quality: proof plans, tests, assertion changes, and the diff against the issue's completion criteria.
- G6 reviews security for every change that touches a path outside `review.exempt` in `.factory/project.yml` (docs and Markdown, the factory's tests, and code that only computes and reports): the jobs and commands run with the owner's login, so code there is a security boundary.
- Reviewers read CI's result on the exact head and do not rerun the suites; a reviewer runs a test only to check a specific doubt, and says which in the verdict.
- Builders own a task from tests to landing: platform-a, platform-b, platform-c, backend-a, backend-b and backend-c.
- Use `crewmill roster` to find the live session for a role.

## Messages

- Reach a role with `crewmill send <role> "<message>"`; it finds the role's live session and refuses archived ones, so a retired session is never revived.
- To the lead, only when you cannot decide within these rules: `DECISION:` (scope, a conflict between agents or reviewers, waiving or changing a test assertion), `BLOCKED:` (a blocker you could not resolve after trying), `OWNER:` (anything for the owner).
- Send `INCIDENT:` for something broken: `main` red, a job of the installation failing, a security finding, a secret exposure, lost state.
- Put the options and your recommendation in one message the lead can decide from without opening other files, then keep working.
- Send no acknowledgements, "done" notices, status updates or CI results, and batch everything into one message: every message wakes a paid session.
- Send review requests and results directly between builders and G5 or G6, and post verdicts on GitHub.

## Tasks and issues

- Every task has an issue in this repository before work starts, follow-ups included, so progress shows on GitHub and the dashboard.
- Review findings and things found while working (owner, 2026-12-17): do a small one (about 30 lines or 30 minutes, in files the pull request already touches) in the same pull request, file an issue only for a real defect or risk too big for it, saying why it matters and its size, and file nothing for an optional one.
  A new task costs about twice the same work done inside an open one.
- Labels: one `wave:*`, one `epic:*` and one `role:platform` or `role:backend`, which the task runner matches to the seats.
- Run `crewmill-task claim <issue>` for the assigned issue before starting work; the claim lasts four hours and your `crewmill-task` writes renew it.
- A claim is coordination only; no gate treats it as permission.
- The session ends when its pull request lands, its issue closes or you run `crewmill-task release <issue>`.

## How work lands

- Open pull requests as drafts with `crewmill-task pr-open <branch> --title <title> --body-file <file>`, which stamps the owner markers the factory routes notices by.
- Before coding, put a proof plan at the top of the pull request body: per completion criterion, how it is proven on real inputs.
  Fixtures prove plumbing only.
- Every pull request names its issue (`Refs: issue N`); one that fixes an issue says `Fixes: issue N` on its own line, and the merge job closes that issue after the merge.
- Before asking for review, run `pnpm typecheck`, `pnpm lint`, `pnpm format:check` and the tests of the files you touched, and record each command and result under `## Verification`.
- Run `crewmill review '<repo>#<pr>' --checklist`, check the diff against every item and record the result in the body, then ask once with `crewmill review '<repo>#<pr>' --head <sha>`, which asks every gate the change needs.
- Wait for each gate's verdict before pushing a fix: a push that changes the pull request's own patch voids its approvals.
- A clean merge of `main` leaves the patch unchanged, so the merge job carries the approvals (`carried from <sha>` in `crewmill status`).
- Pull requests land only through the factory merge job (README, "Landing this repository"): squash, on the exact head, with G5 (and G6 where needed) approving that head and `Factory CI result` green.
  There is no merge queue.
- Once approved and green, mark the pull request ready; the merge job never merges a draft.
  Then end your turn and wait for the landing message; do not watch logs or poll GitHub.
- The label `hold` keeps a pull request from merging; the lead adds or lifts it.
- If a landing breaks `main` or an installation's jobs, its builder reverts within 15 minutes.

## Quality rules

- The floor never moves: every completion criterion covered, no assertion weakened, no test skipped.
- New behaviour has a test that fails without the change; tests run against the example project in `scripts/factory/example-project/`, so change the example, not the test, to change what a test sees of a project.
- Remove or weaken an assertion only with the lead's OK, and name the change in the pull request body for G5.
- File a `flaky` issue within one hour of any fail-then-pass on the same tree, and find the root cause; do not lengthen timeouts or loosen assertions to hide it.
- A problem outside your task: fix it in your pull request only when it is small and in files you already touch; otherwise file an issue with the evidence and carry on.
- The factory's code and docs name no project (`scripts/ci/check-project-names.py`): a project's names, hosts and paths belong in that project's own repository.

## Shared machines and services

- Run heavy suites through the installation's heavy slots, and hold one slot at a time.
- Put scratch folders and files in the installation's scratch root, not in `/private/tmp`; the scratch sweep deletes only there, and only what nothing uses.
- Never make a `product` folder inside an installation's `app`: the collect tick stops while one exists.
- Rehearse an operational change on a scratch installation (its own `FACTORY_HOME`), never on the live one.
- Do not stop, restart or inspect a container, job or session you did not start.
- Remove a git worktree only with `git worktree remove <path>` when it has no uncommitted change and its work is pushed or landed; never `--force` or `rm -rf`.

## Sessions and handovers

- Each builder has one session at a time.
- Keep your handover current at every milestone (push, verdict, merge), so a fresh session continues from it: its top section is current state only, about 2k tokens, ending with a `## History` line.
- Every token you read comes out of a shared weekly budget: search first, then read the enclosing function or section.
- A lesson worth keeping goes into `docs/notes/` by pull request, so every provider and every fresh session reads it.

## Hard limits

- Never use the em dash character (U+2014); use a plain hyphen.
- Never add a co-author trailer to commits.
- Never edit a CHANGELOG or any file marked auto-generated.
- Write long Markdown with one full sentence per line.
- No change to another project's repository, production, data, secrets or settings from a Crewmill session.
- No change to a live installation (its jobs, launchd agents, homes, switches or state) without the lead; the owner approves anything that moves or deletes an installation.
- Never print, log or commit secrets.
- GitHub API: the whole team shares one account's 5,000 requests per hour; do not loop `gh run view` or `gh run watch`, and poll a run no more often than every 150 s.
