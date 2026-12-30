# Working rules for agents in the Crewmill repository

These rules apply to every agent session that changes this repository: Crewmill's lead, builders and reviewers, and a seat of another project that takes a task here.
A seat of another project keeps its own project's rules for messages and tasks, and follows this file for how a change here is checked and lands.
The file holds only what the code cannot tell you; each rule says why, so use judgement outside that reason, and raise a rule that looks wrong on the issue or to the lead.

## Hard limits

- Use plain hyphens in place of em dashes (U+2014).
- Commit without co-author trailers.
- Leave `CHANGELOG` files and files marked auto-generated untouched.
- Write long Markdown with one full sentence per line.
- Never print, log or commit secrets.
- Land a pull request only through the factory merge job; never run `gh pr merge`, merge by hand or post a `@mergifyio` command (only the lead may post `@mergifyio requeue` for a flake).
  The `main` ruleset checks only the squash and `Factory CI result`, and the merge queue's `Review gates` check (which no session can publish) covers only what the queue lands, so a hand merge skips every gate, and every session has the owner's login.
- Change no other project's repository, production, data, secrets or settings from a Crewmill session or task.
- Change a live installation (its jobs, launchd agents, homes, switches or state) only with the lead, and move or delete one only with the owner.
  Every installation installs `main` within about 10 minutes of a landing (`update.sh`) and runs it with the owner's login, so a landing changes the factory that runs every project.
  Rehearse an operational change on a scratch installation with its own `FACTORY_HOME`.
- Never write a ref by hand (`git update-ref`, `git symbolic-ref`) in a git worktree.
  Every worktree shares its refs with the others of the same git dir (`git rev-parse --git-common-dir`), and an installation's `product/` can be one of them.
  One `update-ref refs/remotes/origin/main` in a scratch worktree moved a live installation's `origin/main` and stopped every factory command and job for about half an hour (2026-12-17).
  Make a scratch merge in a separate clone.
- Remove a worktree only with `git worktree remove <path>` once it is clean and its work is pushed or landed; never `--force` or `rm -rf`.
- Do not stop, restart or inspect a container, job or session you did not start.
- Never make a `product` folder inside an installation's `app`: the collect tick stops while one exists.
- Name no project in the factory's code and docs (`scripts/ci/check-project-names.py`): a project's names, hosts and paths belong in its own repository.
- Keep every factory request and all Crewmill text generic: pull request titles and bodies, commit messages, issues, comments and verdicts describe a capability any project could use.
  The factory's repository is public, so a project's names, numbers, run ids and incidents stay in that project's own issues, which you may link only from the project's side; CI and the factory's own posts refuse a project name (`scripts/ci/project-names-policy.json`).
  Reword a project-specific request as a generic one, or push back until it is one.
- A single read of an issue, a comment, a review, a run's status or a job log is always fine, with a limit of one read of a run per 150 seconds because every session shares one account's 5,000 requests per hour.
  Asking for checks with the documented command, once per review round, is part of the work and not polling.

## Check a change

Run these from the repository root with the Node version in `.nvmrc`, and record each command and its result under `## Verification` in the pull request body.

```sh
pnpm install --frozen-lockfile
pnpm typecheck && pnpm lint && pnpm format:check
pnpm exec vitest run --testTimeout=30000 <the test files you touched>
python3 -I scripts/ci/check-project-names.py
node scripts/ci/check-private-details.ts HEAD
```

- Factory CI runs the whole suite (`pnpm test`) on every push, so run only the tests you touched locally: this repository has no heavy-slot runner, and a local whole-suite run competes with the installation's own test runs.
- For a shell script or workflow change, also run ShellCheck and actionlint as `.github/workflows/ci.yml` does.
- Tests run against the example project in `scripts/factory/example-project/`: to change what a test sees of a project, change the example, not the test.
- New behaviour has a test that fails without the change.
- When you change what the factory reads from a project, also run `crewmill contract local` in your checkout once the change is committed (README, "Working on the factory").
  It runs every other enabled project's contract suite against your commit from fresh clones in the scratch root, as the installation's contract runs do, so a break shows before review instead of after approval.
- Put scratch files and folders in the installation's scratch root, not in `/private/tmp`, since the scratch sweep deletes only there.

## Land a pull request

- Open a draft with `crewmill-task pr-open <branch> --title <title> --body-file <file>` (with `--repo factory` from another project's seat); it stamps the owner markers the factory routes notices by.
- Put a proof plan at the top of the body: per completion criterion, how it is proven on real inputs, with fixtures for plumbing only.
- Name the issue with `Refs: issue N`, or `Fixes: issue N` on its own line, which the merge job closes after the merge.
- Review requirements and round limits are a project operating setting (`review.policy` in `.factory/project.yml`, overridable via `crewmill config apply` with `reviewPolicy` and inspectable with `crewmill config show`), not a fixed rule.
  A pull request needs the union of the gates its changed paths match, from none (landing on green `Factory CI result` alone through the merge job) up to G5 and G6.
  Every `review.scriptReadMarkdown` path (`AGENTS.md`, `CLAUDE.md`) and any path with a `..` segment always requires the policy's `default` gates, which no class can lower, because jobs and commands here run with the owner's login.
- When the active policy requires one or more gates for your changed paths, run `crewmill review '<repo>#<pr>' --checklist`, check the diff against every item and record the result in the body, then ask once with `crewmill review '<repo>#<pr>' --head <sha>`.
- Wait for each required gate's verdict before pushing a fix: a push that changes the pull request's own patch voids its approvals, and a clean merge of `main` keeps them (`carried from <sha>` in `crewmill status`).
- The proof plan gets no review of its own, and the active policy's `maxRounds` sets how many consecutive `CHANGES` rounds a gate gets on one pull request (when absent, one-review mode gives G5 one re-review); past that limit, send the lead a `DECISION:` for a further round (`crewmill review` refuses it without `--extra-round`).
- Once the head is approved and `Factory CI result` passed on it, mark the pull request ready; that is your whole landing step.
  The factory merge job then admits it to Mergify's merge queue, which tests it on top of `main` and lands it (or, with the queue switched off, squash-merges it itself), so a moving `main` needs no merge from you.
  End your turn and wait for the factory's message (queued, landed, or why it left the queue or was refused) without repeating status checks of a run or a pull request in a loop or using `gh run watch`.
- While a pull request is queued, do not push to it or edit its description, since either takes it out of the queue; put later links in an issue comment.
  After a dequeue, push a fix, or for a conflict or a failure filed as flaky merge `main` and push, and the job admits the new head once it is green and approved.
- The lead holds a pull request with `crewmill-task blocked <number> "<reason>"` and lifts the hold with `crewmill-task unblock <number>`.
  Only the lead or desk may change the `hold` label.
- If your landing breaks `main` or an installation's jobs, revert it within 15 minutes.

## Work as a Crewmill seat

- The owner talks only to the Crewmill lead, who rules on decisions and owns the roster, the backlog and the operations the owner approves.
  The leads of an installation's projects settle shared matters between them (provider accounts, the factory Mac, CI hosts, factory releases).
- Reach a role with `crewmill send <role> "<message>"` (`crewmill roster` shows the live sessions), and send review requests and results directly between builders and G5 or G6.
- Write to the lead only when you cannot decide within these rules: `DECISION:` for scope, a conflict between agents or reviewers or an assertion change, `BLOCKED:` for a blocker you could not resolve, and `OWNER:` for a question the lead should answer or forward.
  A live lead answers with `crewmill send <role> "<answer>"` or forwards with `crewmill-task decision <slug> --for owner --question "<question>" --summary "<why it matters>"`.
  If the lead is absent, the factory sends the question to the owner.
  The desk adds `--for owner` to `crewmill-task blocked issue:<N> "<reason>"` only when the owner needs to act.
  The lead records a routine chat answer with `crewmill-task resolve <slug> --relayed --answer "<answer>"` and uses the verified flow for approvals.
  Send `INCIDENT:` for `main` red, a failing installation job, a security finding, an exposed secret or lost state.
- Put the options and your recommendation in one message and keep working; send no acknowledgements, status or CI results, since every message wakes a paid session.
- Start every task from an issue in this repository with one `wave:*`, one `epic:*` and `role:platform` or `role:backend`, and claim it with `crewmill-task claim <issue>`.
  The session ends when its pull request lands, its issue closes or you run `crewmill-task release <issue>`.
- Do a small review finding or problem found while working (about 30 lines or 30 minutes, in files the pull request touches) in the same pull request, file an issue only for a real defect or risk too big for it, and drop an optional one (owner, 2026-12-17: a new task costs about twice the same work in an open one).
- Never weaken or remove an assertion or skip a test without the lead's OK, and name such a change in the body for G5.
- File a `flaky` issue within an hour of any fail-then-pass on the same tree and find the root cause instead of lengthening a timeout.
- Keep your handover current at every milestone (push, verdict, merge): its top section holds current state only, about 2k tokens, ending with a `## History` line.
- Write `RECYCLE-OK <item> <utc>` as its first line only when stuck or looping, at the first task or review boundary past about 300k context on a provider without compaction, or when the lead asks.
- Put a lesson worth keeping in `docs/notes/` by pull request, so every provider and every fresh session reads it.

## Read next

- Before touching an area, read its note in [`docs/notes/`](docs/notes/README.md).
- When a merge is refused or an approval does not carry, read [Landing this repository](README.md#landing-this-repository).
- When changing a command or a job, read the [factory reference](scripts/factory/README.md).
- When changing what a project provides or the factory reads from it, read [How a project plugs in](README.md#how-a-project-plugs-in) and the [contract suite](scripts/factory/contract/README.md).
- When posting a verdict as G5 or G6, use [`crewmill verdict`](scripts/factory/README.md#post-a-review-verdict).
