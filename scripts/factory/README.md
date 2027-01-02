# Factory reference: the event log, `crewmill-task` and the jobs

This is the reference for the factory's commands and jobs.
For what the factory is and how a project connects to it, read the [repository README](../../README.md) first.

Agents record workflow state in an append-only event log instead of sending status messages, and the collectors, watchers and task runner below read and write that log.

## Moving the product repository

The first full collection records the GitHub repository ID and the configured owner/repository in one log entry.
On upgrade the collector reads every page of GitHub's all-state issues listing, including pull requests.
A numbered event more than three minutes older than the item with that number proves that a move occurred.
After proof, the cutoff is the later of the proof itself and the last numbered event outside the three-minute margin before the first creation.
An overlap, a number above the current maximum without proof, or a higher number still active after that proposed cutoff needs a decision.
The collector disregards new numbers filed during pagination when checking the maximum.
The tick keeps running, and one successful lead notice suppresses further automatic listing for that name.
Doctor reads the evidence independently and shows the preview command until the lead or owner decides.
A missing number below the maximum is inconclusive because issues can be deleted or transferred.
GitHub can retain the original creation date of a transferred issue.

A move into an older repository can leave no signal when its numbers cover all the earlier ones.
The lead can also use the following command in that case.
Replace the timestamp with the last UTC second belonging to the previous repository.

```sh
crewmill doctor --repository-boundary 2025-01-01T00:00:00Z
```

Review the count, claims and holds before repeating the command with `--confirm`.
The command appends one entry and leaves the original log available for reports.
The current lead session or the owner's shell can preview and confirm.
If one stray number or a deleted newest issue triggered the alert on an unmoved installation, run `crewmill doctor --repository-boundary unmoved` first.
Append `--confirm` to accept the repository without retiring anything.
The log records whether the lead or owner confirmed it.
While the choice is pending, normal collection, landing and dispatch continue.
Only a changed slug whose repository ID is unreadable pauses collection and dispatch.

After initialization only a change of the configured name needs a new identity lookup.
A rename with the same ID keeps active records and any earlier cutoff.
A changed ID starts a fresh set of issue and pull request records.
If the lookup fails, verify GitHub access and retry `crewmill collect` before dispatching work.

## Where things live

- The log is `~/.local/share/crewmill/events.jsonl`, one JSON event per line, never inside a worktree.
- `state.json` beside it is the fold up to a byte offset; every reader folds only the log after that offset, so reads are always current.
- `FACTORY_HOME` moves both, for tests.
- `app/` beside it is a clone of this repository: the code every job runs.
- `product/` beside it is a worktree of the project's repository: what the jobs read, and where they run, so `gh`, the roster and the ledger resolve to the project.
- `tick.sh` moves both with `update.sh`: the product to its `main`, and the app to this repository's `main` only when the CI run of that commit passed.
- Every job and wrapper sets `FACTORY_PRODUCT_DIR` to that `product/`, and the app never reads a `product` inside itself.
  While `app/product` exists (a folder or a link), `tick.sh` runs nothing and the watch prints `INCIDENT app-product-checkout`; a person moves it away.

## Command reference

Each module in `commands/` registers its command names, usage lines and handler.
To add a command, add a module there.
Each command gets its own registration module, including operations with shared implementation helpers.
Keep project-specific dependencies inside its handler so the registry and reference generator can load before a project is configured.
A start of the CLI loads only the module named for its verb (`commandFor`), so a command's file is its primary name; a verb that is an alias, or a module that declares aliases, loads every module to check them.
So a start no longer refuses a primary name that another module also declares as an alias; the reference check in Factory CI does.
Import the handler's own modules inside `run`, and put a helper another command or job also needs in a module of its own rather than in that job's (`test/cli-start.test.ts` records what each start loads).
Run `node scripts/factory/command-reference.ts --write` to update this block and the header of `factory-main.ts`.
Factory CI checks both blocks against the registry.

<!-- BEGIN COMMAND REFERENCE -->

```text
crewmill ack hw-battery host:<name> --until <utc> "<note>" | list | clear hw-battery host:<name>  (acknowledge a standing battery fault, with expiry)
crewmill ack <kind> --until <utc> "<note>" | clear <kind>  (acknowledge a kind of the lead's alerts for at most 7 days: its lines are recorded, not sent)
crewmill auto-queue [--write]
crewmill backup                   once a day, a dated snapshot of the program folder into the factory home's backup/ (backup.ts; backup.off stops it)
crewmill capacity                 each provider account's usage limit (limited until when, or free) and the entry each role would start on now (changes nothing)
crewmill capacity --collect
crewmill capacity --clear <account>  the lead or owner: ignore the account's limit errors seen before now (after switching the account it signs in with)
crewmill chat [<role>] [--history <n>]  talk to a role's standalone session (the lead by default): each line is sent, its turns show as they stream
crewmill close-tasks [--write]    close the issues of proven tasks (dry by default; the tick passes --write)
crewmill collect [--only github,review-tier,actions,queue-runs,deploys,paseo,slots,plan,history,backlog,desk-issues,escapes]
crewmill config show|apply       read or update project operating settings
crewmill contract-runs [--write] [--lane queue|pulls]  run each other project's contract suite on the factory's merge-queue drafts, pull requests and base branch, and post a pass or fail status per project (runs only with --write and contract-runs.on in the factory home; contract-runs/tick.sh passes --write, which starts a pulls pass apart when one is due and runs the queue lane)
crewmill contract local [--project <id>] [--ref <factory ref>] [--project-ref <project SHA>]  run each other enabled project's contract suite, or one, against a factory commit (default: this checkout's HEAD) from fresh clones in the scratch root, printing a line per project with its log; posts nothing, and keeps only the logs
crewmill cost rounds <first> <last>        CHANGES rate, verdicts per pull request and new/repeat/miss findings, beside the days before one-round reviews
crewmill cost [tick|week|day <YYYY-MM-DD>]  the daily cost report: snapshot, write yesterday's; or print the last 7 days, or one day (dollars, and tokens by billing class)
crewmill cost recover <first> <last> [--write]  preview or append missing UTC session-days from transcripts
crewmill cost reviews <first UTC day> <last UTC day>
crewmill cost escapes [<first UTC day> [<last UTC day>]]
crewmill cost tasks [--days N]          per task finished in the last N days (default 7): builder cost, review cost by gate and round, claim to landing; the median and the top tasks
crewmill decision-search <words...>  find the ten newest matching desk answers locally (owner or lead)
crewmill dependency-notices
crewmill doctor --first-app <owner/repo> <passing-sha> <failing-sha>  register the first Review gates App in an owner terminal
crewmill doctor --publisher <owner/repo> <passing-sha> <failing-sha>  verify the existing Review gates App before setup
crewmill doctor --auto             the watch job's repair pass: every 10 minutes, with watch.repairs (watchRepairs in config apply) dry it logs the lead-safe repairs it would make to repairs.log in the project home, and on it applies them, logs each one and tells the lead; off does nothing
crewmill doctor [--fix] [--dry-run]  preview repairs with --dry-run, confirm each with --fix (owner-only repairs require an owner shell), or run every setup step's detect and verify, changing nothing: GitHub settings, launchd jobs, the product checkout, the registered owner passkey fingerprints from origin/main and the unverified owner resolves in events.jsonl, and an alert when a public repository it serves has a self-hosted runner or runs outside contributors' workflows unapproved
crewmill factory-merge [--write]  merge this repository's approved, green pull requests (merges only with --write and factory-merge.on in the factory home; the tick passes --write)
crewmill fleet-install [off|dry|on]
crewmill fleet-tick
crewmill fleet-watchdog [--write]  cancel and re-run Crewmill CI runs stuck queued on the spot fleet (dry by default; --write acts, and the watch tick no longer runs it; fleet-watchdog.off stops writes)
crewmill fleet                 the spot fleet's controller, a minute of passes (FACTORY_FLEET=off|dry|on; fleet/install.sh)
crewmill fork-link <repo>#<pr> <issue>  (the lead only: link a fork's pull request to an open issue, which its Fixes: issue N line then closes when it lands)
crewmill fork-release <repo>#<pr> --head <sha>  (the lead only: release a fork head G6 approved for the contract runs on the installation; a later head needs its own release)
crewmill goal "<outcome>" | --from <file>  open one goal issue (label goal) for an outcome and send it to the lead, who plans it in a design pull request; a goal already open for the same outcome is sent again, not opened twice
crewmill goal check <owner/repo>#<pr> [--dry-run] | <plan.md>  check a design pull request's crewmill-tasks block at its head and post the Crewmill goal plan status there, with each error's line or the estimated cost from the median finished task; a file is checked locally and nothing is posted
crewmill goal approve <goal> [--design <pr>] [--dry-run]  approve the goal's design pull request at its current head, recorded on the goal issue: from the owner's shell it approves; from the lead's session it asks the owner on the dashboard, and records the approval once the owner answers with their passkey
crewmill goal file <goal> [--yes]  show the issues the approved design head files, and with --yes file one issue per task under the goal (labels, Depends on lines, a marker per task), so a second run files only what is missing
crewmill host-offline [--write]   tell CI placement which hosts have no runner online (writes TRAIN_HOSTS_OFFLINE only with --write and host-offline.on in the factory home)
crewmill hosts install <name>   install or upgrade a remote runner and report the manual steps
crewmill hosts trust <name> <SHA256:fingerprint>   pin a verified SSH host key
crewmill hosts [list] [--json]  the hosts sessions may run on: this installation's own (local) and each remote host installation-settings.json lists, with its turn cap, roles, providers and limits (changes nothing)
crewmill inbox [answer <slug> <answer> [<other text>]]  list open owner questions or record a shell answer
crewmill init <owner/repo>
crewmill installations [list] [--json]
crewmill installations register <name> <home> [--dashboard-config <path>]
crewmill installations unregister <name>
crewmill --installation <name> <command>...
crewmill jobs list [--json]  every job the factory can install: its label, installer and arguments, core or optional, and whether it names the product checkout (--json: contract/jobs-list.schema.json, the stable list for a project's contract tests)
crewmill land-as-is <repo>#<pr> --head <sha> [--reason <text>]  (the lead only: queue this exact head with its approval's fold-in items deferred)
crewmill landed [--write]         process landings from Mergify (dry by default; the tick passes --write)
crewmill lock -- <command>        (run a command holding the resets lock: the lead's manual reset)
crewmill main-safety hold --for <pr>[,<pr>...] --reason "..." | release  the lead or owner: wait for fixes for at most 12 hours
crewmill memory-check [dir]       report memory files that break the role-prefix rule (changes nothing)
crewmill models [--project <id>] [--since <YYYY-MM-DD|ISO>] [--until <YYYY-MM-DD|ISO>] [--json]  builder outcomes per model and work type, per project and in total
crewmill mover-report [--days <1-8>]  the pull request mover's GitHub requests and actions, and the messages delivered to the lead by kind, over the last days (default 7; mover-report.ts)
crewmill nightly                  (the watch job's: dispatch the nightly full run when none has started by 03:05Z; `nightly-dispatch.off` in the factory home stops it)
crewmill offboard <id> --join <installation> [--dry-run] [--yes]
crewmill offboard --new --name <name> [--dry-run] [--yes]
crewmill onboard <owner/repo> (--join <installation> | --new --name <name> [--checkout <path>]) [--id <id>] [--lead <session>] [--dry-run] [--yes] [--check] [--skip <part>...]
crewmill ops-notify <lead|platform> "<message>"
crewmill pr-check-notices
crewmill --project <id> <command>...
crewmill project list [--json]
crewmill project add <id> <owner/repo> [--home <path>] [--max-sessions <n>] [--disabled]
crewmill project remove <id>
crewmill project order <id>...
crewmill project enable <id> | disable <id>
crewmill project cap [<id>] <n>|off   the installation's cap (builder and review sessions of all projects) or one project's (its builder sessions); warns when a cap is below a project's maxBuilderSessions (plus its review session limits for the installation's)
crewmill project each -- <command>...
crewmill queue <pr> [--reason <text>]  (post a standalone Mergify command)
crewmill recycle [--dry]          replace a handed-over standing seat; run the builder slots' tasks (FACTORY_RECYCLE=off|dry|on)
crewmill refresh-workflows --write
crewmill release-builder <session-id> --reason <text> [--accept-loss]  the lead only: release an idle builder on an unreachable host
crewmill release-freeze off
crewmill requeue <pr> [--reason <text>]  (post a standalone Mergify command)
crewmill reset-end <gate>-<recipe> --reason <why>   (the lead only: end an unfinished reset as failed)
crewmill retire-review <session-id>  the lead or owner: archive an idle review session of a retired repository
crewmill review-tier replay <first UTC day> <last UTC day> [--write <file>]   the review tiers over merged pull requests, to check the rules (shadow mode)
crewmill review <repo>#<pr> [--as g5|g6] [--head <sha>] [--again <reason>] [--extra-round] [--checklist]  (--extra-round: the lead only, a G5 round past one-review mode's one re-review)
crewmill reviews                  the review job's pass: start queued reviews in free slots (recycle/reviews-tick.sh; FACTORY_RECYCLE=on)
crewmill roster [--write]         show the private roster and stop intent; --write refreshes the generated table
crewmill seat-hours <from> <to> [--seats a,b]  the builder seats' working, idle and gone hours and the landed pull requests between two times (seat-hours.ts)
crewmill seat <action>           maintain private seat assignments, intent and migration
crewmill send [--interrupt] <role> "<message>"  a message to the live session of a role (rm, g5, g6, lead, backend-a ...): can wake a verified unloaded session for ordinary messages
crewmill session-retention        delete this project's archived sessions older than sessions.retentionDays that nothing names, a batch per pass (session-retention.ts; FACTORY_SESSION_RETENTION=off|dry|on, off by default)
crewmill setup --paseo-questions [--undo]  preview and confirm the provider commands for unattended sessions in the owner terminal
crewmill setup [<owner/repo>] [--dry-run] [--yes] [--answers <file>] [--only <step>] [--plan --json] [--approve <step>=<digest> --owner-words <words> | --owner-passkey <file>]  run the setup steps in order: each detects what is in place, asks what it still needs, previews its exact changes and makes them once confirmed (--yes), then verifies; --dry-run and --plan --json only preview; from the lead session an approval step (GitHub settings, the merge queue, jobs, paid sessions) applies only the plan digest the owner said yes to, which --approve records with --owner-words; Apply on the dashboard setup page passes a passkey yes to the digest of one step with --only <step> --owner-passkey -; a plan that writes a ruleset or a branch protection or stores an Actions or environment secret is passkey-only: from a session --owner-words never applies it, only the owner's passkey yes or their own shell does
crewmill slots                    show the live shared heavy slots
crewmill snapshot
crewmill staging-reset [--dry]    (the launchd resets job; FACTORY_RESETS=off|dry|on)
crewmill stats routing [--project <id>]  archived routing outcomes by model and task kind
crewmill status                   how things are going, for the owner's desk: claims, pull requests, landings, red items, incidents, capacity, cost (reads local state only, sends nothing)
crewmill sweep                    delete unused folders in the scratch root (sweep.ts; FACTORY_SWEEP)
crewmill sweep legacy-list        read-only count, size and groups of the old agent folders in /private/tmp
crewmill sweep legacy-pass --delete  the one-time deletion of those folders that pass every guard (the owner's OK, 2026-12-06); runs once
crewmill verdict <repo>#<pr> --as g5|g6 APPROVE|CHANGES|WITHDRAWN --body-file <file> [--head <sha>]
crewmill --version | version     the factory's version from its package.json, and the commit when it runs from a Git checkout or an installation's app
crewmill watch --watch-job --notify  (the separate tick that checks the watcher itself)
crewmill watch [--all]            (ACTION lines for the Haiku watcher; --all adds the probes and prints OK when clear)
crewmill watch [--push] --only <kind,...|routed> [--notify]   (a job's: those kinds, `routed` = every kind in ROUTES, --push adds the staging and main push-run probes; --notify sends the routed ones to their agent, each kind at most once per its interval)
crewmill workspace-sweep lock <absolute-path> issue <number> | until <YYYY-MM-DD>   give a registered worktree a lock with an end
crewmill workspace-sweep unlock <absolute-path>   release a registered worktree lock (lead or owner)
crewmill workspace-sweep          archive finished product Paseo workspaces and remove unused product git worktrees (workspace-sweep.ts; FACTORY_WORKSPACE_SWEEP)
crewmill workspace-sweep release <workspace>   with the owner's OK, let the sweep save a finished standalone worktree's uncommitted changes and remove it (workspace-sweep-standalone.ts)
```

<!-- END COMMAND REFERENCE -->

## For agents

Set `FACTORY_AGENT_ROLE` to your roster role (`platform`, `rm`, `g5`, ...); `PASEO_AGENT_ID` comes from Paseo.

```
node scripts/factory/task.ts ready 1378 --sha <full sha>
node scripts/factory/task.ts blocked 1357 "breakpoint short at 1181px"
node scripts/factory/task.ts blocked issue:1357 "Choose the rollout window" --for owner
node scripts/factory/task.ts unblock 1357
node scripts/factory/task.ts decision r2-allocation --question "..." --option "1: ..." --option "2: ..." --recommend 1 --for lead
node scripts/factory/task.ts resolve r2-allocation --answer 1
node scripts/factory/task.ts withdraw r2-allocation --reason "overtaken by events"   # lead only; the ask leaves Needs you
node scripts/factory/task.ts incident <slug> --severity prod --summary "..."
node scripts/factory/task.ts list --kind pr --state ready
```

From the owner shell or the registered local lead, run `crewmill --project <id> decision-search shipping date` to find the ten newest accepted answers containing every search word across the question, answer and chosen label.
On a single-project installation omit `--project <id>`.
Each escaped JSON line includes the ask reference, answer date, recorded writer and channel.
Accepted answers are final and appear as active because the desk permits withdrawal only while the question is open.
If the local owner key registry is unavailable, search warns that signed answers may be missing.
Search replays the local event log with the installed owner keys and excludes retired history.
Keep results in the local terminal since they can include private decisions.
The relay refuses this command.

To pause a pull request, the current lead or desk runs `crewmill-task blocked <number> "<reason>"` once.
The command adds the repository's hold label, which the jobs read when they next check the pull request.
Repeat the command to label a pull request blocked under the old rules or to retry a failed label write.
`crewmill-task unblock <number>` removes only a label the command added.
A builder's block records the reason while deadlines continue.

The full verb list is at the top of `task.ts`.

### Submit a Mergify command

The collect tick requests the first Mergify queue entry for a product PR into the default branch once the Review gates App and the complete Pre-queue checks workflow pass on its exact head.
A project can make its Pre-queue checks require more on the exact head, such as visual proof for user interface changes.
A cherry-picked fix into a release branch (exactly `release/<name>`, at most 40 of `A-Za-z0-9._-`) is queued the same way, into the project's own Mergify release queue: auto-queue, `crewmill queue` and the status blockers accept it, every re-read before the post must still show the base it was listed with, and a queue draft counts only members on its own base.
The project's own workflows and hooks must handle such a base: Draft and Pre-queue checks on pull requests into `release/**`, Review gates and approval carry against the pull request's base, a queue gate hook that tests against the base it gets as its last argument, a red-report hook that tells a release queue draft's failure from a main one by the draft's base, and a landing hook that returns no release line and no train record for a base other than the main one.
A pull request whose base changed after its head was made or after its first G5 or G6 verdict is not queued by either path, since its approvals and checks name a head, not a base: open a new pull request on the new base (`base-change.ts`, one issue-events read per queue attempt).
In a project with `checks.request.sourcePaths` ([Check again after a landing moves source files](../../docs/guides/project-file.md#check-again-after-a-landing-moves-source-files)), an approved head needs passing checks on a test merge that contains the newest landing that deleted or renamed away a matching file (`base-recheck.ts`).
It needs `kind: label`: the loader refuses `sourcePaths` on a dispatch request, whose run tests the branch head and which the pre-queue read does not see.
Each auto-queue pass reads the base's head ref on GitHub (one request) and, when it moved, its commit list and the files of each first-parent landing since the last pass (`base-recheck.json`, whose first pass records the base only); `crewmill queue` and `crewmill requeue` read the same way.
Both queue paths check whether the head already descends from the landing on GitHub or whether the deciding complete run's checkout log proves a test merge whose second parent is this head and whose first parent equals or descends from the landing.
All required and requested jobs must pass together in one attempt on that head.
The latest successful run can supply a newer checkout receipt if it passes Pre-queue checks, explicitly skips work covered by that complete pass and accounts for each admission job by its exact name or an unevaluated skipped expression name.
Every job in that run must succeed or be skipped, and a newer passing Pre-queue run on a stale test merge triggers the guarded reopen even when it cannot prove admission on its own.
The factory verifies the newer run's own test merge, checking up to five checkout job logs when an earlier job checked out only the base branch, and records its run ID and attempt.
An early pass on the right merge counts.
After two minutes to let the merge settle, a head missing proof gets the same label request as `crewmill-task request-checks`, under `base-recheck.lock`.
If the new run checked out a stale merge, the workflow refresh worker uses its guarded close and reopen once for that attempt.
On subsequent ticks it checks the test merge parents until the landing appears or ten minutes elapse, then lets the queue pass ask again.
The run the label starts needs its own checkout proof.
A stale result after that refresh tells the lead once with the test merge and landing, and further attempts are spaced at least 15 minutes apart.
After 30 minutes on hold the lead gets one notice with the reason.
A head the asked checks fail on stays out, and its owner, or the lead with no live owner, is told once.
A pass that cannot read the landings queues nothing into the base, and logs why.
A head already queued or asked to be is not touched; more than 30 landings in one move, an old base not among the newest 100 commits, or a landing whose file list is unreadable or reaches the 3,000-file limit in pages of 100 count as moving files; and the ask comes after the review, closing, fold-in and base-change checks, since it costs a run.
Issue closing, the release and train logs, the review-free shortcuts, conflict notices and main-revert stay with the main base.
Among the pull requests ready in one pass, auto-queue asks the most urgent first: `release-critical`, then the main-red, train-priority or queue priority label (`labels.queuePriority`, when the project declares one), then the rest in listed order, so a main-red fix is not left behind the queue gate's time limit for a pass.
Its place in Mergify's queue comes from the project's own `priority_rules`, which must match the labels it wants to jump the queue; a project that declares `labels.queuePriority` names the label they match, and recycle sets it where priority is derived (below).
A main-red revert is in the fast lane (`revert-lane.ts`) when it carries the main-red or train-priority label and is an exact revert of one landed pull request.
The queue priority label alone orders a pull request but does not put it in the fast lane, so a derived label never keeps a pull request out of the workflow refresh; a fast-lane revert that also has it keeps the same order.
Who added the label is not checked, since every session shares one GitHub login, so the exact revert is the real test.
Its commits name one reverted commit, by `git revert`'s "This reverts commit <sha>." or the factory's own main-red revert subject (`Revert main landing <sha>`).
That commit is the squash of one merged pull request into the base, with one parent.
The pull request's files are the exact inverse of that commit's: the same files, added and removed swapped, and each run of changed lines undone in the same order, with context and hunk line numbers ignored since the base may have moved.
A rename, a file without a patch, or 100 files or more is no exact revert.
That is four reads once per head, kept in `revert-lane.json` for 30 days; a pull request without the labels costs none.
A missing object (HTTP 404 or 422) or an answer of the wrong shape is no exact revert, kept for that head.
A read that may pass later (any other failure) grants nothing, is logged once per head and is asked again each tick.
A fast-lane revert is never workflow-refreshed, and otherwise goes through the same gates as any pull request.
A project's Pre-queue checks can also settle a budget question its standing rules already answer, and say so with one notice annotation per ruling, titled `budget-ruling`, whose message is `<rule> <budget> <figure> <limit>`.
`<rule>` is `at-or-below-approved`, `churn-only` or `visual-cap-base-plus-own`, and each other token is at most 80 of `A-Za-z0-9:._/+%-`.
The watcher reads budget rulings only after it successfully lists `draft-checks.yml` runs in the same pass.
After a 404 the watcher uses required checks and probes again on the next pass.
After `pr-check-notices` finds a head's Draft checks green, the same command copies each such line to the one open issue the pull request fixes or refers to (`Fixes:`, a closing keyword or `Refs: issue N`), or else to the pull request itself, once per pull request and line while it is open (`budget-rulings.json`, `budget-rulings.ts`).
A line counts only from the successful `Pre-queue checks` job of the project's own `draft-checks.yml` run on that head, for a ready pull request whose head keeps the base's copy of that workflow, since the factory posts it under the owner's login.
The lines are recorded before the post, so a killed pass never posts them twice.
It reads at most five heads a pass, and a head with no such passed job yet, a draft, or a failed read or post is read again after ten minutes; a line of any other shape is ignored.
The factory marks an eligible draft ready when G5's final verdict approves the exact head and the same checks pass on that head.
Add `hold` to your product PR before it qualifies if it should wait.
The factory also skips `do-not-queue`, `blocked`, already queued PRs and a dequeue label observed on the current head.
The watch tick tells the builder when Mergify queues the PR or reports the acknowledgement after five minutes.
The factory records an automatic attempt before posting and sends it at most once per head, including when GitHub's response is lost.

Use `crewmill queue <pr>` to request initial entry manually and `crewmill requeue <pr>` for an authorized retry.
Use `--reason <text>` to post a separate comment before the command, or post the explanation yourself first.
The command prints the GitHub comment link.
On the first watch tick at or after five minutes, the factory checks for a Mergify reaction or a bot reply linked to that command.
For a manual command that is still in place on the same eligible head, the watch posts the same bare command once and tells the owner and lead.
The factory tracks pending commands in `queue-commands.json` and automatic attempts in `auto-queue.json` under the factory home.
`crewmill auto-queue` previews candidate writes, and `mergify-landed.off` pauses automatic queue requests and acknowledgement handling.
The same automatic queue pass dispatches the configured Review gates workflow once per pull request head when the gate is missing more than 15 minutes after a trusted G5 approval and queue entry has been requested.
The factory records the attempt before dispatch, so an uncertain response does not start another run on that head.
The dispatch runs the workflow on the configured base branch with the pull request number.

### Post a review verdict

Run this from your G5 or G6 roster session with a Markdown file containing your review findings.

```sh
crewmill verdict 'example-org/shop#123' --as g5 APPROVE --head "$reviewed_sha" --body-file review.md
```

Use `--as g6` in the G6 seat and `CHANGES` or `WITHDRAWN` to supersede an earlier approval.
The command accepts the project's repository and its configured factory repository.
It reads the current head and, when you give `--head`, refuses to post if that head has moved.
For a G6 verdict on a project pull request, it adds the `g6-approved` label on approval and removes it for `CHANGES` or `WITHDRAWN`.
The command prints the posted comment's URL and ID, then confirms the PR is still open on the same head before updating labels or notifying its builder owner.
A pull request no builder owns (the lead's own, or one whose owner the roster does not name as a builder) gets its notice sent to the lead, and a `CHANGES` notice there ends by asking the lead to fix it or hand it to a builder seat; a gone builder session is recovered first, as before.
If a label update or notice fails after posting, use the printed URL to find the existing comment before taking further action.
The factory's repository is public, so a verdict there names no project, no project repository and no check name that holds one.
The command refuses such a body before recording or posting anything, gives the line numbers but not the names, and asks for the same command again once the lines are reworded.
A review session that ends after such a refusal is asked once to reword and post again before the review counts as ended without a verdict.

### Open or edit a builder pull request

Write your description to `$FACTORY_SCRATCH/pr-body-$PASEO_AGENT_ID.md` (use `$CREWMILL_SESSION_ID` on standalone).
Push your branch, then run `crewmill-task pr-open <branch> --title <title>`.
It opens a draft against the product's default branch.
Use `--repo factory` for the factory repository or `--base <branch>` for a different base in the selected repository.
Edit the description with `crewmill-task pr-edit pr:<number>` or use `factory-pr:<number>` for a factory PR.
Both read the session file by default and accept `--body-file <file>` for an explicit path.
These commands stamp the description with the live builder's Paseo session, its roster role and its project (the session team in `project.team`).
Leave the owner markers out of the description file when preparing a new PR.
An open accepts the current markers or those of an archived predecessor in the same seat, and stamps the active session.
An edit checks the current PR's exact owner under the same lock as adoption and stamps that live session and role over well-formed builder markers in the description file.
Both refuse a description, and an edit refuses a pull request, whose `factory-owner-project` line names another project.
A product open also refuses when an issue the description or branch links (`Fixes`, `Part of`, `Refs` or the branch's `issue-N`) already has another open pull request of this project, on another branch, whose owner marker names a different session or no session: the refusal names that pull request and says to adopt it with `crewmill-task adopt pr:N`, or to ask the lead for `--to`, instead of opening a second one, or to drop the link if this pull request is not that issue's work (issue 505).
The factory's state finds the candidate (by the same issue and plan-task match as adoption), and one fresh read of it confirms it is still open and not this session's; if that read fails, the open is refused.
The factory uses `factory-owner`, `factory-owner-role` and `factory-owner-project` in every project.
The builders of an installation's projects share role names, and the factory repository holds every project's factory pull requests, so a role line or a branch names a builder of a project only on a pull request whose `factory-owner-project` line names that project (issue 342).
A pull request of another project gets the path of one with no live owner, never this project's seat of the same role.
The same holds for the open pull requests recycle reads for a slot's session (its wakes for activity and quiet drafts, its review check-ins and whether a session is still working): a role line, a branch or the issue a branch names ties a pull request to a slot only on a pull request of this project, and another project's ties nothing.
A pull request in the factory repository stamped before that line existed is owned only by the session its `factory-owner` line names; in a project's own repository, which no other project's seat opens pull requests in, its role line and branch still count.
Existing project configurations may retain the deprecated `ownerMarker` setting.

The scheduled GitHub collector restores missing product PR markers, or corrects an unknown UUID with the same eight-hex prefix, when the branch role and issue, explicit linked issue, roster session and live claim agree.
It rechecks ownership and the PR before editing, preserves the description and records `owner_marker_repair` on the PR in the event log.
Conflicting or unconfirmed ownership appears in `crewmill status` for the lead to resolve.
One missed check notice was traced to a hand-typed UUID with the right prefix and the wrong suffix.
The writing factory merge pass and the scheduled check-notice pass also recover a marker naming an archived session when the builder branch, explicit issue reference, live claim and roster agree.
Product-only repositories can also recover unknown session IDs.
Every shared factory repository, including when it is the project's own repository, requires positive evidence that the old marker names a listed, archived, top-level builder of this project because issue numbers and builder branch names can overlap across installations.
A separate, shared factory repository requires a product-qualified issue reference, while a project that is itself the factory repository accepts either of its configured PR reference formats.
Other linked issues, including issues associated with named plan tasks or recorded criteria, must have no competing live claim or recorded hold.
The exact verified archived predecessor's remaining claim may expire independently after the marker transfer.
They recheck the claim, Paseo sessions and the current unheld same-repository PR under the event lock, replace the marker in its current description, and log the repair before addressing notices.
Neither repair touches a pull request whose `factory-owner-project` line names another project, and both stamp this project's line (issue 342).
An unloaded, unarchived owner keeps its marker and remains eligible for the normal revival path.
The merge pass checks all listed drafts and ready PRs for stale markers before judging merge eligibility.
It defers a ready PR when a required marker repair cannot be confirmed, and retries on a later pass.
Branch-update, merge-failure and draft-conflict notice receipts follow the exact recipient, so a successor gets its own notice even on the same head.
When upgrading from a head-only merge-failure receipt, the current exact owner receives one scoped receipt because the old state recorded no recipient.

### Request a pull request's heavy checks

In a project with `checks.request` ([Requested checks](../../docs/guides/project-file.md#requested-checks)), run `crewmill-task request-checks pr:<number>` from the session that owns the pull request (its owner marker), whatever its role, once per review round, after the local checks.
It refuses uncommitted work, a local `HEAD` that is not the pull request's head, a pull request this session does not own, and a head it already asked for, unless a check never ran on that head past the grace.
Before asking again it reads the head's workflow runs and checks live.
It links a queued or running request and refuses to replace it.
It also refuses when the listing is incomplete, when it cannot read the checks or when the checks have already passed or failed.
If the listing stays incomplete, push a new commit to request checks on a fresh head.
Otherwise it asks for checks on the exact head, records the head and time on the pull request, and waits up to the grace for the checks to appear.
A queued or running draft workflow started by the label, or the workflow named in a dispatch, confirms the request even before its first job appears.
The command prints the run link and exits 0 while it runs.
On failure it exits 1 and links the failed job with its first error annotation when available.
Only the command prints the annotation.
If the run cannot be read the result is unknown.
After the grace the command names the missing checks when no matching run started or a run ended without a failure and left a check unrun.
Until the requested checks passed, `crewmill review` refuses a builder's request for that head.

### Shared check failures

The notice pass looks back 24 hours for the same failed job, step and normalized diagnostic on different owners' pull requests against one base revision.
Named resource failures and runner disconnects can match across files.
Other errors need a repository-relative file or test title.
The digest includes that location and the diagnostic or error code, omitting runner paths, temporary names, line numbers, times and IDs.
It ignores a bare exit code, incomplete evidence, shared commits and overlapping paths.
The lead receives one alert with the job, signature, affected pulls and job minutes.
When the watcher reads workflow jobs, the alert includes distinct successes of that job seen since the first failure.
The required-check route has no job list and omits the count.
Only the first eligible failed job in a run supplies evidence, so a simultaneous failure can be missed.
The watcher uses workflow creation time to look up the default branch revision even on a rerun.
A new revision splits unmatched evidence.
Later observations of an open match across landings keep its original alert until a full day passes without another sample.
The lead can run `crewmill-task shared-check <id> dismiss` to mute that check and signature across revisions for 24 hours.
The ordinary verdict, request and queue paths continue independently.

The detector examines up to three failed jobs per pass.
The delivery record carries the job identity to the next pass if the budget runs out and permits at most three attempts after API read errors, independent of the ordinary owner notice.
Each reads at most the Actions job, one annotation page, one bounded log, one commit at run creation, one changed-file page and one commit page.
A check identified by job ID may need one workflow run read for its creation time.
A missing or incomplete list, a log without a diagnostic or an unreadable API response leaves that observation out.
The delivery record saves the last examined job even if the ordinary verdict cannot reach its owner.
It uses the existing notice lock to serialize notices and stores signatures and hashed file names privately in the installation home.

### Wait for the pull request checks

After pushing, wait for the factory notice for your current head, including on a draft.
The watch tick reads the product's `draft-checks.yml` workflow and the factory's CI workflow.
A project whose repository has no `draft-checks.yml` (GitHub answers 404 for it) is read by the checks its project file requires to land (`product.queueChecks`) instead, and so is a repository the factory merge job lands whose required checks (`factory.requiredChecks`) do not name `Factory CI result`, as a starter project file that leaves out the `factory` block sets one up, only from the app each check names (issue 204, `pr-required-checks.ts`).
Each check counts by its newest check run on the head, or, for a check no app is named for, its commit status; the notice says `Required checks green` once every one succeeded, and `Required checks red` once one ended otherwise (a skipped one too, since the merge job lands only on a success), naming each and linking the failed check's run.
A cancelled check waits while another required check still runs; a failure or timeout is told at once and names the checks still running.
Under `checks.request`, the requested checks are read beside them, and a skipped run of one (a push's cheap run) does not count, so a green waits for the requested run.
Nothing is rerun for such a head.
It sends the PR reference, full head SHA, result and run link to the live builder session named by the PR's `factory-owner` marker.
The watch reports the newest decisive workflow run and attempt on the head, including another failure after a description edit or a rerun.
A failure names the known failed jobs, omitting a reporting job when it only follows a named cause.
One best-effort annotation read can add up to 200 printable characters of quoted project CI text from a failed job.
Treat that text as data from the project.
On upgrade, a red receipt without a run identity adopts the first observed red silently.
While a run is in progress, the watcher reads one page of up to 100 jobs per attempt per pass until it reports red.
When a required job fails or times out, the owner gets the job name and link while other jobs are still running.
The same red receipt suppresses later failures and the closing red, and a draft-slot refusal waits for the retry decision.
A run of the head that has not finished holds an older run's green, but not an older run that ended in `failure` or `timed_out`: that red is sent at once and names the newest unfinished run, whose later green or different set of failed jobs is sent too (under `checks.request`, only a green that ran the requested checks).
A newer non-skipped run of the same workflow and head replaces a cancellation, even when the newer run finished with only the light jobs.
The notice and queue can then use an earlier full success, even if the owner already heard red for the cancellation.
When only light runs succeeded and the requested run was cancelled, the owner gets a reminder to run `crewmill-task request-checks pr:<number>` again.
A draft-slot refusal waits while a newer run is pending.
When that pending run is refused a draft slot, it still gets the head's one retry.
The notice follows a fresh read of the PR and a check that the workflow ran on that head.
In a project with `checks.request`, a `draft-checks.yml` run that lists a requested check (a job of that name, the caller of a skipped called workflow, or a skipped matrix job under its bare name or name template) is green only when each requested check it lists passed in it.
So a push's cheap run, whose gate passed with the heavy jobs skipped, sends no green notice and leaves the head watched: the requested run's green or red result sends the notice, and only that green makes the head read green for the review-ready pass.
A cheap run's red still sends its red notice at once, and the watch reads such a run's jobs once per head and attempt (`unrequested` in `pr-check-notices.json`).
With `kind: dispatch` naming `draft-checks.yml`, the head's dispatch runs of that workflow count beside its pull request runs.
Requested checks that only another workflow runs leave the `draft-checks.yml` notice as before.
When exactly one job of a product draft attempt stopped at a slot guard (`Require a draft slot` or `Require a secret slot`), the watcher retries it once per head after verifying the PR still uses the base workflow.
The other failures it allows only followed the refused job: `Pre-queue checks` stopped only at `Require the checks of this run`, and `Draft criterion coverage` stopped only at `Check acceptance criteria` after a refused `Draft criterion preflight`, `Draft unit tests` or `Draft inputs`.
After a refused `Draft inputs`, it also allows `Draft checks` and `Draft bundles` stopped only at `Download the draft inputs`, and `Draft unit tests` stopped at `Download the draft inputs` (with or without `Test the changes and the linked criteria`, which fails reading the missing inputs).
A job of a called workflow is never taken for a refusal, since the base-workflow check does not cover its code.
An ordinary failure, a refused retry or a failed second attempt reaches the builder in a red notice.
When the workflow has only cancelled attempts on the current head, aside from skipped runs, the watcher requests one full rerun, but only when GitHub ended the run: a cancelled job lost its runner (a step never finished) or hit its time limit, and tells the builder.
A run a person or the API cancelled (a builder's cancel of a superseded head, the queue, a concurrency group) is not rerun; the builder gets the red notice.
It verifies the PR still targets the default branch and uses that base's workflow before requesting the rerun.
Immediately before a rerun, the watchdog, PR check watcher and workflow refresh check the workflow on the head repository and branch across commits for the same event.
A newer run with any conclusion except skipped, including a run still waiting, takes precedence.
The factory logs both run IDs and leaves the retry unspent.
An unreadable listing defers the decision to the next pass.
A subsequent successful rerun on the same head produces a green notice after a red one.
A red result can reload a closed builder when the roster and session identity still match and the builder still holds an open task.
For a sleeping builder without an owner marker on the PR, the watch requires the branch to name that builder's role and active issue claim.
An unmarked PR on the shared factory repository must also reference that product's issue.
When an exact green head still lacks a final review request or verdict, the watch wakes the sleeping builder once per head and names the outstanding reviewers.
The builder checks verification and any carried approvals before requesting review.
Where the project names the gate's carry check (`product.reviewGates.carryName`), a product notice also says whether each approval of an earlier head carried to this head and, when it did not, why: `Review carry: G5 not carried from <sha>: a file's patch changed (<path>)`.
The reason is the factory's own words for the kind of difference the gate names, with the file only when it is a plain path, so no text from the pull request reaches the builder; the gate's full words are on the carry check.
A refusal whose reviewer has since approved the head itself is left out.
The note is best effort: the carry check is read once, when the notice goes out, so a check the gate finishes after CI turns green is not in that notice and no second notice follows; `crewmill status` still shows it.
Wait for this notice before requesting final review.
The `Contract runs` line of `crewmill status` shows how many approved heads and queue drafts await suites, the longest wait from the first eligible listing, reruns caused by starvation and the number of starved suites among the last 20 measured runs at any load ([Contract runs on the installation](../../docs/contributing/ci.md#contract-runs-on-the-installation)).
A due or running suite takes priority over fresh builder sessions, local contract suites and builder Vitest starts through a lock per lane in the shared scratch root.
Each project signals a builder launch before checking `contract-start.lock`, which a suite holds before checking for launches in any project.
When a suite ends, it gives held tasks a 90-second window to start before another suite can take the turn.
The 20-second review job checks `contract-builders.json` even with review sessions off and retries the held offers under each project's recycle lock, up to one tick's limit, checking current capacity and eligibility again.
A priority issue waiting 13 minutes 30 seconds also gets this window before the next suite, even if the previous lane signalled without running.
A running suite finishes first.
`crewmill status` lists the held slots, issues and elapsed seconds per project.
GitHub hosts every Factory CI job.
The installation publishes `Contract: project <n>` for each project and `Contract runs` for the queue draft.
The merge job checks the installation's records for the exact pull request head while contract runs are enabled.
While the installation runs the contract suites (`contract-runs.on` in the factory project's home, [Contract runs on the installation](../../docs/contributing/ci.md#contract-runs-on-the-installation)), the same pass reads their results for each open factory pull request's current head from that project's `contract-runs.json` (`contract-notices.ts`), with no GitHub read.
When a suite failed on the head, the live builder that owns the pull request hears once per head which `Contract: project <n>` failed and why, the first test Vitest reported failing and the run's log in `contract-runs/` of that home, since the merge job refuses the head until every suite passes.
A new head that fails again is told again, and a delivery that fails is tried on the next pass.
A pull request of this project with no live builder as its owner goes to the lead once per head as `ACTION contract-red-unowned`; one of another project is left to that project's pass (`pr-contract-notices.json`).
Only checked fields reach the notice: the context, a log name of the runs' own shape, a contract test file with a bounded, printable name, and a reason cut to one printable line.
The task check-in counts such a head as its owner's next step rather than a wait: its wake names the failed suites, and a seat's second session does not take it for a pull request waiting to land.
For an open draft without a hold label, the check watcher sends `pr-conflict` once per head to the marked live owner when GitHub confirms a conflict, even after checks passed.
It reports the conflict paths it can verify and asks the builder to merge the base, resolve the conflicts and push, with a reminder to re-measure affected caps or shard weights.
Merge the base and push the resolution before requesting a review or granting an extra round.
Both commands retry an unknown answer once within three seconds, then proceed with one information line when it is still unknown.
An automatic request waits up to ten minutes for the collector, then proceeds on an unknown result and logs it once per head when asking.
Only a confirmed conflict holds reviews or grants, and a review already running continues.

### Request a fresh review

```sh
crewmill review 'example-org/shop#123' --checklist
crewmill review 'example-org/shop#123' --head <full-head-sha>
crewmill review 'example-org/shop#123' --as g5 --head <full-head-sha> --again 'visual proof added: <run link>'
crewmill review 'example-org/shop#123' --as g5 --head <full-head-sha> --extra-round
crewmill-task grant-round 'example-org/shop#123' --head <full-head-sha> --gate g5 --reason 'one more round for the parser fix'
```

Use the same commands with the factory repository for its pull requests.

#### One-review mode

Every pull request is reviewed under the project's review policy (`review.policy` in `.factory/project.yml`, overridable via `crewmill config apply` with `reviewPolicy`), with one-review mode (`review-cap.ts`) as the legacy default when `review.policy` is absent.
The proof plan sits at the top of the pull request body and gets no review of its own: `crewmill review --proof-plan` and `crewmill verdict --proof-plan` are refused with a message naming the rule, and a proof-plan request left from before is retired without a session.
The builder asks once, on the head it considers final, for the gates the policy requires for the changed paths (if no gate is required, `crewmill review` prints `No gate owes a verdict on <head>` and exits 0).
Each capped gate allows at most `maxRounds` consecutive `CHANGES` rounds on one pull request (when `review.policy` is absent, G5 gets one re-review and G6 has no cap; when `maxRounds` is `null`, no gate is capped); past the limit, a further request is refused with a message telling the builder to send the lead a `DECISION:`, and the lead or owner shell lets one more request through with `--extra-round` on `--as <gate>`.
An approval ends the run: a patch that changes after a gate approves (a fix for another gate or a queue fix) starts a fresh count for that gate.
The count is the latest final verdicts for that gate on the pull request, from its comments and from the factory's own session records, so a verdict either source holds counts.
The lead, or the owner's shell, lets one more request through with `--extra-round` on `--as <gate>` (recorded on its row when the round would have been refused); it allows nothing after it: a CHANGES on that round is refused again, a round that never ran (the head moved first) needs the lead again, and an approval ends the run.
A session of that round lost before it tried a verdict is asked again with the lost notice's own command on the same head: the new request keeps the allowance, as a lost re-review keeps its reason.
A round whose verdict post was tried but not confirmed goes back to the lead, since its CHANGES may stand on GitHub.
Instead of asking the round itself, the lead can grant it to the pull request's owner session with `crewmill-task grant-round '<owner/repo>#<pr>' --head <sha> --gate g5|g6 --reason '<why>'` (`review-grants.ts`).
A grant names one gate at the exact current head, and the pull request must name an owner session on a branch of its own repository.
The owner session's next `crewmill review --head <sha>` that meets that gate's limit, with or without `--as`, then makes the row as the extra round, with its self-check checked as for any request, and spends the grant; a request refused before its row is made (a missing self-check, the head's checks) spends nothing.
A grant for another head or gate does not apply, another session's request is refused with a line saying whose grant it is, and once spent the next round past the limit is refused as before.
The row records the grant (`grant`: its ID, the lead's writer and the reason), the review queue lines in `crewmill status` mark it `round granted by lead:<id>`, and `crewmill status` lists open grants and those spent in the last day under `Review round grants:`.
An unspent grant lapses after 7 days; the lead's own `--extra-round` still works and spends no grant.
The watch's overdue queueing asks no gate absent from `review.policy.default` (except G6 when labels or `review.policy.guardedPathsFloor` can require it) and no round past a gate's cap, from the session records alone.
When a multi-gate request hits one gate's cap, any other owed gate is still asked, and the command exits 1 for the refused gate.
The factory merge job's fresh reviews of an approved head after a base change are not builder rounds and are not capped.
When waiting for a verdict, read the PR conversation comments and match the reviewer's comment to the current head.
The command records the current head when you omit `--head`.
It accepts heads from the pull request repository.
One final request asks every gate the active review policy requires for the changed paths on the same head, so they run side by side (under the legacy default when `review.policy` is absent: G5 always, and G6 when the labels or changed paths ask for it).
For a product pull request targeting the default base branch under an explicit `review.policy`, a single-file `.factory/project.yml` edit proven safe by `guarded-config` asks G5 (when `g5` is in `review.policy.default`) instead of G6, and a head whose latest `Review gates` App check run passed with a `review-free: <classes>` summary (and no G6 label) owes no gates.
`--as` names one gate to ask whatever verdict already stands, but a gate whose approval the Review gates check carried to this head is refused with the head it carries from: repeat the command with `--again '<why the carried approval is not enough>'` to ask anyway.
The refusal also names the same command without `--as`, which asks only the gates that still owe a verdict on the head: the next step when the named gate is carried and another one owes.
Any other gate the policy requires is added when it has neither a verdict on the head nor a carried approval (under the legacy default, asking G6 also asks G5 with it).
The existing watch route can also enqueue an overdue review on a ready product PR.

#### Delta reviews

When a gate is asked for a head after it approved an earlier head of the same pull request, and that approval does not carry, the review covers only the change since the approved head (`review-scope.ts`).
The approved head is the gate's latest `APPROVE` on the pull request; a later `CHANGES` leaves it standing as the delta's start, and a `WITHDRAWN` verdict drops it.
The delta is the pull request's own change since the approved head, read with git from the commits themselves, not through GitHub's compare API (`review-delta.ts`).
The factory fetches the approved head, the new head and the base, without their blobs, into a disposable bare repository in the scratch root, merges the approved head with the new head's merge base with the base as `git merge` would (`git merge-tree`), and takes what the new head changes against that merge.
That is the comparison `git range-diff` draws between two versions of a branch, made on trees: a merge of the base that changes nothing of the pull request's own reproduces the new head and gives an empty delta however many files the base brought in, and so does a rebase onto a newer base.
A path the merge conflicted on is in the delta with how the builder resolved it, even when the resolution kept one side whole.
The review is a full one instead, with the reason on its row, when the delta touches a path the review policy puts in a risk tier for that gate, a script-read Markdown path or a path with a `..` segment, when the change cannot be read locally (the approved head can no longer be fetched after a force push, a commit or the merge cannot be read, or the paths are too many or too long to keep), for a fork's head, or when the policy turns delta reviews off for the gate.
`crewmill review` prints the scope of each request it records, for example `(delta review of the change since <sha>, 2 paths)` or `(full review, not a delta from <sha>: <reason>)`, and the session start decides it again from the verdicts as they stand then.
The reviewer's prompt names both heads and the merge base, gives the delta's paths, its conflicted paths and its diff, lists the checklist items for those paths, points at the earlier approval as context, and gives the commands to read the delta again in a scratch clone and to read the whole pull request.
A delta verdict is an ordinary verdict on the new head: the merge job, carry and the review gates read it as any other.
For a product's G6 the paths its `guarded-paths` hook guards are a risk tier too, under the legacy rule and under `review.policy.guardedPathsFloor`, since those are what make G6 owed there: a delta the hook guards, or a hook error, gives a full G6 review, and a G6 label requires full review by default.
Set `review.policy.needsG6Delta: true` to allow a product pull request labelled `needs-g6` to use a delta after G6 approved an earlier head.
A `risk:` label always requires full G6 review.
The opted-in delta must pass the guarded-paths hook even without `guardedPathsFloor`, unless `guardedDelta: { g6: true }` explicitly allows guarded deltas.
All other delta checks still apply.
The review policy sets risk tiers and the switch: `risk: [<gate>, ...]` on a class makes its paths a risk tier for those gates, `defaultRisk: [<gate>, ...]` does the same for paths no class matches, and `delta: { <gate>: false }` turns delta reviews off for a gate (a gate left out has them on).

#### Self-check before a final review

A final request is refused until the pull request body has a `## Self-check` section with the line `Head: <full-head-sha>` and one `- <item>: <what you checked>` line for every checklist item of the gates it asks.
`--checklist` prints the items and the section to fill in; `review-checklist.ts` is the one list behind it and the reviewer prompts.
Without the review session queue (the rollback path below), a request goes to the standing reviewer unchecked.

#### A review that stays queued

A final review request waits in the queue while every slot of its gate is in use, the installation's session cap is reached, no provider account has room for its gate, or the standalone runtime's supervisor is not running; `crewmill status` shows each waiting request's place, age and the reason.
When a request has waited `notices.reviewQueuedMin` minutes since it was asked (default 60; 0 turns the notice off), the watch job tells the lead, since a review backlog is the factory's to clear and not the builder's (`review-queued`, `review-queued.ts`).
The notice is `ACTION review-queued review:<request id> <reason> <minutes> <gate> <repo>#<number> <head>`, with the slot limit after `slots` and the running and capped session counts after `cap`, followed by a sentence that says the same in words.
The reason is the wait as the last dispatch pass saw it: `supervisor` when it found the standalone supervisor not running (`supervisorDown`), else `slots`, `cap` or `accounts` as that pass recorded them for the gate (`full`, `atInstallationCap` and `noRoom` in `review-dispatch.json`), `retry` when the request's session start had failed and was waiting for its retry at that pass, `dispatch` when neither the review job nor the recycle pass has dispatched recently, and `unknown` when the pass recorded none.
So a slot a verdict frees, or a retry time that passes, is no new reason until a dispatch pass has acted on it.
A reading becomes the request's reason only once it has lasted 90 seconds over at least two watch passes (`review-queued.json` in the factory home, kept by the routed job's pass), so a reading that lasts one pass, such as a pass skipped on a busy lock or a Mac waking before the review job, changes nothing.
The lead is told once per request and reason, and again when the settled reason changes; the line goes once the review starts, is superseded or ends, and the builder is not told.
The watch reads only the factory home's `review-sessions.json`, `review-dispatch.json` and `review-queued.json`, and a queue or settled state it cannot read keeps the notices it already sent.

#### A review that cannot start

Each start reads the pull request first, before it opens a workspace or a session, and a request whose pull request is closed or whose head has moved is marked `stale` there: it uses no launch slot, and nobody is told, since the builder asks again for the new head.
A start that fails before its session is asked for (reading the pull request, its comments or its change, or opening the scratch root) waits five minutes before its next try, and the job's log line `REVIEW ACTION: could not start <gate> <repo>#<number> at <head> (<error>)` says why.
Failed starts in a row are counted on the request's row (`startFailures`, since `failingSince`), and the request is given up only once it has failed at least 3 times and its first failure is 65 minutes old, so an outage every request shares, such as the account's GitHub quota running out until its hourly reset, only delays the queue.
A start that gets as far as its launch clears the count; a launch whose session never appears within 15 minutes is logged (`REVIEW ACTION: no session appeared ...`) and launched again, up to 3 launches.
A request given up either way becomes `failed` with `unstarted: start-failed` on its row, its builder gets `REVIEW ACTION: <gate> could not start for <repo>#<number> at <head>: <why>`, with the `crewmill review` command that asks it again, and it is never tried again.
When the pull request cannot be read, so whoever asked cannot be found, the lead gets the notice instead.
A review desk serves its own project's repository and the factory's repository, where every project's seats open pull requests.
On the desk of a project whose own repository is another, a factory pull request whose `factory-owner-project` line names another project is that project's, so `crewmill review` refuses it with `ask its review from that project's seat`, and a request already queued for one (its body changed after it was asked) is given up at its start, as `failed` with `unstarted: other-project`, with no session and no slot used, and only this project's lead is told, since the pull request's builders are another project's.
The desk of the project whose repository the factory's is serves every factory pull request, since its watch asks their overdue reviews, and a fork's body or a body with no project line names no project.

#### Findings

The reviewer is asked for every finding it can see in one pass, ranked, each on a numbered or bulleted line that starts with `[new]`, `[repeat]` (raised before and still open) or `[miss]` (on unchanged code an earlier pass should have raised).
Each non-blocking finding also carries exactly one disposition after the history tag: `[fold-in]` for worthwhile small work in this PR, `[follow-up]` for a real defect or operational risk that needs separate work, or `[optional]` for a suggestion to drop.
A `[follow-up]` includes the impact and estimated size so the builder can file it.
An approval that lists `[fold-in]` items stays an approval, but the items belong in the pull request before it lands (`fold-in-hold.ts`).
Neither auto-queue nor the factory merge job queues the exact head such a latest approval names, nor does the merge job update its branch, and the owner is told once per head.
A newer head ends the hold once its approval carries or is given again, and so does the lead's release of that exact head: `crewmill land-as-is '<repo>#<pr>' --head <sha> [--reason <text>]`, which only the lead's session or the owner's shell may run, posts `land-as-is <sha>: fold-ins deferred` with a `<!-- factory-land-as-is: <sha> -->` marker.
Only that comment, from the reviewers' login and starting with that line, releases the head, and only for the verdicts posted before it: a later approval with fold-ins of its own holds the head again, and a release of an earlier head releases nothing.
Every session posts as the same GitHub account, so, as with `--extra-round`, the command keeps the release the lead's decision and is no security boundary.
`crewmill status` shows such a head as `approved, fold-ins pending`, and the seat hand-off and the recovery of a gone owner treat it like a `CHANGES` verdict, with the same deadlines, until the push or the release.
A later review is prompted with the earlier verdicts and the command that shows what changed since the last one.
`crewmill verdict` posts nothing for a `CHANGES` without a tagged finding, or for a `[repeat]` or `[miss]` on a first review.
The counts are kept in a marker on the verdict comment, in the review session record and in the collector's head reviews.
While the other gate has not answered a head, the builder's verdict notice says to wait for it before pushing; a session that ends without a verdict is reported to the builder.
A session that posted its comment and then failed is reported with the comment's link: the verdict stands, and only a product G6 approval (which sets the `g6-approved` label after posting) also asks the builder to check the labels or ask again.
A notice the factory could not send prints a `REVIEW ACTION` line.
The factory removes any line of the reviewer's text that reads as its own findings marker, so only the marker it appends counts.

`crewmill cost rounds <first-UTC-day> <last-UTC-day>` prints the CHANGES rate, verdicts per merged pull request and the new, repeat and miss counts for up to 14 days, beside the same measures for the pull requests merged from 2026-12-13 to 21:08 UTC on the 16th, when the baseline was taken.

The dispatch pass starts up to the configured limit of fresh sessions per reviewer role (default 6, `MAX_REVIEWS_PER_ROLE`; overridden per project or per role via `review.sessions` or `crewmill config apply` with `reviewSessions`) using its existing model routing and usage limits.
The installation's total session cap counts fresh review sessions alongside builder sessions across all projects and serializes capped fresh builder and review starts through `installation-launch.lock` and a short-lived `installation-launches.json` record under the installation's shared root (`sharedRoot(paths)`), so concurrent jobs or sibling projects cannot overshoot the final slot or start multiple deadlock-breaker reviews at once even if Paseo's listing lags briefly (in-place replacements of existing sessions start their successor before archiving the predecessor).
It deduplicates by repository, PR, role and head.
The prompt supplies the proof plan (its `Proof plan` section, or else the top of the body before the first heading), linked criteria, head CI and a bounded diff with a command to read the pinned patch.
A G5 prompt says which round of one-review mode it is: the one review, the one re-review after CHANGES, or a round the lead allowed.
G6 also gets guidance for the affected paths.
An assigned session posts with `crewmill verdict --head`, then ends its turn so the factory can archive it and its workspace.
Starting and active reviews occupy slots.
A stale or failed review with an assigned agent keeps its slot until cleanup.
A recorded verdict frees its slot immediately, and a dispatch pass force-archives its agent if Paseo still reports it as running two minutes after the verdict.
A session archived without a verdict frees its slot on the next pass.
A session the runtime answers it no longer has (a daemon restart can lose one) counts as settled, so its review ends only once every pass for 10 minutes found it gone, and no sooner than 15 minutes from its start.
Its row then records `ended: agent-lost`: it settles from the verdict comment the session posted for that request and head (`finished`, or `failed` for a product G6 approval, whose label may be missing), or else fails, and the builder is told either way, so a plain request asks the gate again only when no verdict stands.
A runtime that does not answer, or comments that cannot be read, leave the review active, and the next pass tries again.
An idle, closed or errored one may only be between turns, so its review fails once every pass that saw it for 10 minutes found it that way, and no sooner than 15 minutes from its start.
If Paseo reports a provider process exit with code 143 or 137 in an error session, the next dispatch pass checks the active assignment, workspace and open head and resumes the same session immediately.
The review log records the exit code and each of the two permitted resumes for a turn.
Another signal exit on that turn records the reason for giving up and follows the failed review path immediately.
The requester can then ask for the same head in a fresh session.
A delivery that fails or leaves the same error visible follows the usual quiet interval.
A posted verdict ends recovery.
A review whose session cannot be reconciled is named in the log at most once an hour.
Queued requests start in order in free slots on a dispatch pass.
The review job (`recycle/reviews-tick.sh`, every 20 seconds, log `reviews.log`, installed by `recycle/install.sh on`) runs `crewmill reviews`, so a free slot is used within a minute.
It touches its log at the beginning of each pass, including when there is no dispatch work.
The recycle pass dispatches too, so requests still start every 10 minutes or so while the review job is down.
Both share `review-dispatch.lock` across a pass and take `review-sessions.lock` only for quick state reads and writes, so requests and verdicts do not wait on session launches; the job skips a pass while `review-dispatch.lock` is held, and skips the rest of the pass with one log line whenever `review-sessions.lock` is busy inside it.
When `caps.installation` is configured, capped fresh builder and review starts acquire `installation-launch.lock` under the shared installation root only after GitHub reads and workspace creation finish, re-check the live Paseo listing and pending launch records under the lock with a bounded wait (15 seconds, failing closed or deferring when busy or unreadable), and follow strict outer-to-inner lock ordering (`recycle.lock` -> `review-dispatch.lock` or `roster.lock` -> `installation-launch.lock` -> `review-sessions.lock` or `seat-state.lock`) so no lock inversion or deadlock can occur.
The job runs each pass as a child in its own process group under time bounds (`pass-watchdog.ts`): 10 minutes for the pass (`FACTORY_REVIEWS_PASS_SECONDS` sets another), 2 minutes for any one step's own work, and a command's timeout plus 30 seconds for a command.
A pass past a bound is killed with any command it runs, and its locks are removed.
The job logs `REVIEW ACTION: reviews pass hung:` with the step it was in, and exits 0, so the next pass runs on the job's interval.
`crewmill verdict` likewise holds `review-sessions.lock` only to read and save its row, never across GitHub or Paseo calls, and serializes concurrent verdicts for the same request under a per-request lock (`review-verdict-<id>.lock`) with a re-read and comparison before every save.
After a repository move, `crewmill status` lists the old repository's unarchived review sessions with their IDs, roles, pull requests and last activity.
If the runtime cannot supply an activity time, the report marks the latest recorded queue timestamp.
The lead or owner can run `crewmill retire-review <session-id>` for one idle session with no background work.
The command checks the request against the verified repository history and the session against its review labels and workspace, then archives the session and retains its workspace, review record, verdict and cost.
Repeating the command leaves an archived row alone.
Dispatch leaves sessions of retired repositories alone.

On each dispatch pass, retired rows (`finished`, `stale` or `failed` with `archivedAt`, after verdict and cost are recorded) older than 24 hours move out of `review-sessions.json` into the review archive so every lock hold reads and writes a small live file.
The archive is one append-only file per UTC month of the rows' `archivedAt` (`review-sessions-archive-YYYY-MM.jsonl`, `0o600`, fsynced before the live file is rewritten), plus `review-sessions-archive-index.json`, which holds each file's highest pull request number per repository (`review-archive.ts`).
The single `review-sessions-archive.jsonl` of earlier versions is never written again and is still read.
History readers (`readAllReviews` in `review-request.ts`: cost snapshots, `crewmill cost reviews`, review tier lookup, one-review cap, overdue checks, auto-queue, seat handoffs, verdict notices, and `crewmill models` in full) read the live file and the archive and deduplicate by request ID.
Each reads only the files that may hold what it asks: a pull request's readers skip the files whose highest number for its repository is lower, and a report of some days skips the months before them, so a watch pass or `crewmill review` reads only the months since the oldest pull request it asks about, however long the history.
The index only ever covers more than a file holds: a file larger than its entry says (one an earlier version appended to), or a lost or damaged index, costs a full read of that file and never hides a row, and the next compaction writes the index again.
A start that fails waits 5 minutes before it is tried again, so frequent passes do not spend the GitHub quota, and the requests behind it can take the slot.
A replaced head requires a new request.
When the latest review returned CHANGES and the head is unchanged, use `--again` with a new reason of up to 500 bytes describing the evidence that changed.
The reason reaches the reviewer as untrusted evidence, and the previous verdict stays on record.
Requests without a reason reuse the latest request, and repeated reasons or requests while a review is queued or active do not start another review.
If a session ends without a verdict, repeat its request: a manual request replaces a failed one at once, before its workspace is archived, and keeps the reason of the re-review it replaces, even on a head whose approval is carried.
A failed session that posted its comment is not replaced, because the verdict stands, except a product G6 approval, whose label may be missing.
`--again` counts a failed session as a review only for a verdict it posted.
`crewmill status` shows the active count against each role's limit, the queued count, each queued request's place and why it waits (per-role slots full, installation session cap reached, or no provider account room), the reviews each role's sessions are doing (`G6 reviewing: <repo>#<pr> (...)`), and when the next dispatch pass is.
Each queued or running review says whether it is a delta review (`delta from <sha>`) or a full one (`full`); a request queued by a pass that reads nothing from GitHub shows `scope at start` until its session starts.
`Next review dispatch: STUCK` means neither the review job nor the recycle pass has run.
Queued reviews start in the order they were asked, except that a product pull request's labels move it ahead: release-critical first, then train-priority, as issue claims are ranked; `crewmill status` lists them in that start order, and an unreadable fold leaves them in asked order.

Before cutover, `crewmill review` sends its request to the standing reviewer.
The lead lets standing reviews finish, enables `review-sessions.on` in the factory home, then verifies two G6 requests can run concurrently and that both sessions archive after their verdicts.
The marker stops standing-seat recycling and switches new requests and overdue notices to the review queue.
Once the fresh sessions are working, the lead retires both old seats with `crewmill seat stop`, archives any clean workspaces dedicated to those seats and retains their handovers as history.
For rollback, drain the fresh sessions, remove the marker and restore the standing seats with the [seat cutover runbook](../../docs/notes/seat-cutover.md).

One week after rollout, run `crewmill cost reviews <first-UTC-day> <last-UTC-day>` with the first seven complete UTC days after rollout and post the output on the project's review-cost tracking issue.
The report compares reviewer cost per landed product PR and the median collector-observed ready-to-approval interval with 2026-12-11.
It also gives the post-cutover request-to-launch interval and the sample count for each measurement.
It ends with a table of review sessions and landed product PRs by review tier.

#### Review tiers (shadow mode)

The factory computes a review tier for every open product PR head and every review request, and records it.
Nothing acts on it: no request, notice or gate looks at a tier, so which reviews a PR gets does not change.
The owner decides whether any tier changes a review path, from the shadow data (item D).

The tiers and their rules are in `review-tier.ts`:

- 3 deep: a path the project's path rule guards (G6 paths, protected paths, CI config and migrations are all in it), a `needs-g6` or `risk:` label, a weakened assertion, over 1000 changed lines or over 15 files.
- 2 standard: not deep, over 100 changed lines or over 5 files.
- 1 light: everything else.

"Assertions weakened" is any of: more assertion lines removed than added in test files; 5 or more assertion lines removed; a `.skip`, `.only` or `.fixme` added to a test file; a line with `tolerance`, `threshold`, `retries`, `budget`, `cap` or `maxDiffPixels` added or removed in a file that is not Markdown (any changed line of a file named for budgets, thresholds, tolerances or caps).
A file whose patch GitHub leaves out (binary or very large) counts for its size only.
A project can set `review.policy.declarationPaths` to glob patterns (Node's `path.posix.matchesGlob`, relative, with no `.` or `..` part and none that matches every path) for paths whose files are per-change declarations: a file a pull request adds there as its own, such as a budget it declares for the project's own checks to police.
A file there (and, when renamed, at its old name too) counts as a limit changed only by the lines it removes, so a new declaration file, or a declaration added to one, is not a weakened limit, while an edited or removed limit line, or a removed declaration file, still is.
Without the setting no path is a declaration path and the rule is as above.
The reasons list what made the tier, in words and counts, never in file names.

A tier only goes up while a PR lives: a smaller later head keeps the earlier tier, with the reasons and the head that set it.
The tier is read from the PR's own file list, so it needs only the head and its labels.

A [delta review](#delta-reviews)'s tier is judged on the delta instead: the files and lines of its diff, the path rule over the delta's paths (with no head, so the single-file project-file shortcut never lowers it) and the labels (`tierOfDelta` in `review-tier-read.ts`).
It is recorded with `from`, the approved head the delta starts at, and neither raises nor is raised by the whole PR's tier, so a later delta with no limit change is not deep because an earlier head changed a limit.
`crewmill review` records it for a gate whose request is a delta review, and the session start, which decides the scope again, records the tier of the scope it gives: the delta's own for a delta review, and the whole PR's when the row held a delta's tier but the review is a full one or a delta from another head.
A delta whose diff could not be read keeps the whole PR's tier.

- The `review-tier` collector (`collectors/review-tier.ts`) records `reviewTier` (`tier`, `reasons`, `head`) on each open `pr:` subject.
  It reads a head's files once, at most 8 new heads a pass, keeps them in `review-tier-cache.json`, and applies the labels on every pass, so a label raises the tier with no further read.
  The files endpoint answers for the PR's current head, so the head is read again after the files and the read counts only if it is still the head the state names; a head that moved is read again on the next pass, with no penalty.
  A head it cannot read is tried again after 15 minutes and shows on every pass, retry wait included, in the collector's heartbeat as `review tier: N of M open heads have no tier (their reads failed)`; a G6 label alone still makes the PR deep.
  A head that moved is read again next pass, behind the heads never read.
  A PR in a train keeps its cache and is not read.
- Every review row in `review-sessions.json` carries `tier`: for a full review the highest tier the PR had when the request was made (from its files, its labels, earlier full-review rows and the ledger), and for a delta review the delta's own.
  A request that makes no new row reads no tier, and one is never held back by a tier it could not read, and the overdue-review pass of `crewmill watch --notify` records the ledger's tier with no file read.
- `crewmill cost reviews` ends with product PR review sessions (the factory repository's own are left out) and landed product PRs by tier.
- `crewmill review-tier replay <first UTC day> <last UTC day> [--write <file>]` runs the rules over the PRs merged into main in those days, from the product checkout's history and one `gh pr list` read, and prints the shares.
  `test/fixtures/review-tier-replay.json` holds the facts (not code) of the 584 PRs merged 2026-12-07 to 2026-12-16, so `review-tier.test.ts` checks the shares against the 58% deep, 14% standard and 27% light of #4878 within three points.
  A change to what counts as an assertion, a skip or a limit line needs the replay run again and the fixture rewritten; a change to a threshold or to how the facts combine only needs the test's shares checked.

Set `review.largePullRequest: { lines: 600, exclude: [vendor, src/schema.ts] }` in the project file to enable size notices for open product pull requests, including drafts.
The check watcher tells the builder and lead when additions plus deletions reach the limit, then again when the count doubles since their last notice.
The builder gets a request to propose a split or explain why the change belongs together.
The notice is advisory.
The review tier collector uses the same GitHub pull request file list for the current head, so merging the base adds no unrelated lines.
It reports test lines separately and ranks the three largest non-test files.
It skips lockfiles, files under `generated` and `__generated__`, names containing `.generated.`, and the listed repository-relative files and directories.
Use `exclude` for other generated paths.
GitHub lists at most 3,000 files per pull request.

Bump `REVIEW_TIER_RULE` in `collectors/review-tier.ts` when a rule changes, so each open head is read again once.
The cache is also keyed by the review policy, so a change to it, `declarationPaths` included, reads each open head again once with no bump.

### Escapes per landed pull request

`crewmill cost escapes [<first UTC day> [<last UTC day>]]` (default 2026-12-07 to today) counts the landed product pull requests that later proved to carry a problem, per 100 landed, by review tier, by landing week and by both.
It reads only the folded state, so it costs no GitHub call.
A landed pull request has escaped when any of three records names it, and it counts once however many do:

- An issue body (a bug, a red run, a flake) has a `Caused by: #N` line, alone on its line, with one or more pull request numbers (`Caused by: #101, #102`).
  The escapes collector lists the issues GitHub says changed since its last pass (open and closed, resuming by time so a long backlog is worked off over several passes), reads the line from each body and puts the issues on the pull request as `escape_issues`.
  An issue closed as not planned or as a duplicate does not count, and an edit that drops the line takes the cause off again.
  A number that is no landed pull request in the state is kept in `escapes-cache.json` but creates no subject and counts nothing.
- A landed pull request's body says `Reverts owner/repo#N`, which the GitHub collector already keeps as `reverts`.
  A revert of a revert is a restore: it is no escape of the revert it undoes, and the first revert still counts against the original.
- The main safety net traced a red full run to the landing: the `pull_request` field of an `incident:main-safety-attribution-*` or `incident:ci-selection-miss-*` subject.

A pull request counts in the week it landed, so each week's rate is that cohort's and the latest weeks are still collecting escapes.
The tier is the highest one the review tier collector recorded as `reviewTier`; pull requests that landed before it ran show as "No tier recorded".
The denominator is the landed product pull requests as `crewmill cost reviews` counts them.

### Recover transcript totals

Run `crewmill cost recover <first> <last>` for two inclusive UTC dates covering at most 31 days.
The preview counts sessions and missing session-days with readable transcript usage, plus finished reviews in that window whose missing `cost` can be backfilled from retained transcripts, standalone records or cost snapshots.
Repeat with `--write` to append one `recovered` entry to `cost-snapshots.jsonl` and backfill missing `cost` fields on matching live and archived review rows.
The entry contains transcript totals only and leaves existing readings and daily files in place.
Run the preview again to check for omissions.
A running session absent from the store, or a running team's records unchanged across two polls, raises one lead incident until a successful reading clears it.
Standalone-only installations can take snapshots without a Paseo home.

### Cost per finished task

`crewmill cost tasks [--days N]` (default 7, at most 90) splits each task that finished in the last N days into its builder sessions, its review sessions by gate and round, and the time from its claim to its landing.
It prints the known total, the share of cost in review rounds beyond the first, the median task, the top 5 tasks by cost, and every task with its pull requests' review rounds.
It reads only existing records and collects nothing: the task runner's `task-costs.json`, the review store and its archive, the folded state and the claims in `events.jsonl`.
A task is an issue's finished builder sessions together (a resumed task has two), counted in the window by when the last one finished; an issue a live session still claims is left out and named.
Its pull requests are those whose owner marker names one of its sessions, else those that close its issue, else (when it has none) those that name it, and each pull request counts for one task only.
A review round is the gate's verdict number on the pull request (`r1` is the first); a round the lead allowed with `--extra-round` is marked `extra`.
A missing record (a builder session whose cost was never read, a review session with no cost, such as an unpriced model, or no claim by the task's sessions in the log) is listed under Incomplete and left out of the dollars, so the task shows what is known; the median is of complete tasks only.
The task runner's record keeps only the newest 100 finished sessions and those of the last seven days, so once it has pruned, a window that starts before its oldest session says it is not fully covered and from when tasks may be missing.
A cost record that does not read is said at the top of the report, so it never looks like a quiet window.
A task whose issue the log shows claimed, before its first known session and the record's oldest, by a session the record no longer holds is marked incomplete too: that is a pruned earlier session of the task (a claim from before a pull request of the issue landed is an earlier attempt's and is not counted).

### Builder model outcomes

`crewmill models [--project <id>] [--since <YYYY-MM-DD|ISO>] [--until <YYYY-MM-DD|ISO>] [--json]` reports builder outcomes per model, by role (`role:*`) and by work kind, for every registered project and in total (and `crewmill cost week` includes the same section for the seven-day cost window).
It reads only local factory records (`events.jsonl`, `task-costs.json`, `cost-snapshots.jsonl`, `review-sessions.json` and the review archive, plus single-PR changed paths from the local project checkout's git log), so it makes no GitHub API calls.

- Builder sessions come from recycle notes in `events.jsonl`, joined with `task-costs.json` and issue claims; revived sessions inherit their predecessor's issues.
- Outcome rate counts issues landed while a session of that model held them over all finished issues it worked (handed to another model, closed not completed, or left open); in-flight issues held by a live session are left out of the rate.
- Mixed issues worked by more than one model are owned by the model with the most session hours on them.
- Cost per landed issue divides all of the model's builder dollars (from list-price token estimates in `cost-snapshots.jsonl`, falling back to `task-costs.json` dollars or token list prices on the day the session ended) by the issues it landed, so unfinished work counts against it.
- G5 rounds (median and mean) and G5 CHANGES share use finished code reviews in `review-sessions.json` and the review archive (excluding proof-plan reviews), attributed to the PR's builder model (most session hours among its owner sessions, else its issue owner).
- Escapes (`collector:escapes` / `Caused by: #<PR>`) are attributed to the PR's builder model.
- Churn counts early closures and left-behind revivals per 10 session-hours, with 8-hour hard stops counted separately.
- Work kinds (such as `feature`, `bug`, `flaky`, `CSS/visual`, `CI/tooling`, `docs`) are configured per project in `.factory/project.yml` under the optional `workKinds` section (`default` plus ordered `rules` matching `labels` and/or changed `paths` with `pathsMatch: any | all`); when omitted, only the project's configured `flaky` and `bug` labels fall back ahead of `feature`.

### Claim a task

`crewmill-task next` offers a builder the open task issues and every other open issue, such as a bug or a flaky test, of any builder's `role:` label (`backend`, `frontend`, `realtime`, `platform`, `design`).
The builder roles, with each one's roster row, roster key and own label, are the table in `project.ts`; every list of builders in the factory is derived from it, so a new builder is one row there.
Each builder role is a slot of the task runner (below): a fresh session per task, started by the recycle job.
A builder's roster row the product's notifier does not know yet is read by `product.ts` from the same table, by the notifier's rules, so a new builder needs no product change first.
Urgency comes first: `release-critical`, then `train-priority`, then ordinary backlog.
An open `flaky` or `bug` issue without a configured builder label is offered to every builder when it is otherwise ready.
Within an urgency group, use one `rank:1` through `rank:9` label to set the order, with lower ranks first and unranked issues last.
If the project declares `task.waveOrder`, listed waves come next in that order, with unlisted waves after them.
Within each listed wave and among unlisted waves, the legacy tie-breaks still apply: the slot's own label for ordinary work, flaky, bug, numeric wave order, size and issue number.
Without a configured wave order, those same tie-breaks apply across all waves.
Set `Depends on: #123, #456` on a standalone line in a non-plan issue's body to wait for every listed issue to end.
Each listed issue is `#N`, `issue N` or `issue #N`, so `Depends on: issue 123, #456` names the same two; `Depends on: none` names none.
A Markdown `| Depends on | ... |` table row also reads `#N`, `issue N` and `issue #N` references into `issue_dependencies` alongside plan task IDs in `depends_on`, ignores empty or `none` / `-` / `n/a` placeholders, and records a non-empty cell with unrecognized text (or neither a dispatch-read plan task ID nor an issue number) in `depends_on_unread`.
A line that a reader takes for a `Depends on:` line but that names nothing dispatch reads (another word or `PR #N` syntax on it, a list marker, an indent or bold words before it) waits for nothing, so the backlog collector keeps it as the issue's `depends_on_unread`: the status report's `Unread Depends on lines` line (left out while there is none) lists it with its issue, and the watch tells the lead once for each issue as `issue-depends-unread issue:<N> unread 0`.
A prerequisite ends when its issue closes as completed, or while it stays open (for a later hosted, staging or week-long check) once its work is on `main`.
When a bare same-repository `Depends on: #N` reference is a pull request rather than an issue, it ends once that pull request has merged into the project's base branch and stands on `main` without being reverted; open, closed-unmerged, non-base and not-yet-fetched pull requests keep the dependent issue waiting.
An open prerequisite that is a plan task ends when the plan marks the task done, which takes landings on `main` that name all of its criteria; a landing that names only some of them (a split's first part) does not end it.
Any other open prerequisite also ends when a pull request naming it (its `Refs:` or `Fixes:` lines, its closing lines or its `issue-N` branch) has landed on `main` since the issue last became open, no revert has taken that landing back, and no work on it is under way: no open pull request of the repository names it and no session holds a live claim on it.
A landing that leaves such work behind is a step of the prerequisite, not its end, and a landing from before a reopening fixed what was filed then, not what the reopening says is broken.
The issue last became open when the factory first saw it open (or saw it reopened), so a prerequisite first tracked after its pull request landed (labelled later, or in a project registered since) does not end by that landing and waits until it closes; one the factory does not track ends by any landing unless GitHub says it was reopened.
A fork's open pull request holds no dependent, since anyone can open one.
A reference alone counts only if the landing changed a path outside `docs/plans/`, so listing issues in a plan leaves their dependents waiting.
The backlog collector reads main's history for this once a pass, and checks changed paths at most once per candidate commit per pass.
Once a dependent has seen a prerequisite end, work started on it later (a fix for a failed check, after a reopen too) does not hold that dependent again, while a revert of every landing that names it does.
A pass that cannot read `main` holds the dependent but keeps that its prerequisite ended, so a fix opened meanwhile does not hold it once `main` reads again.
The live check before a start and `crewmill-task unbundle` take a landed end from the last collect without reading `main` again, so a revert that lands between a collect and a start holds the dependent from the next pass.
While a revert on `main` matches no landing (`reverts.txt`, below), no landing ends a prerequisite.
An unavailable, duplicate or not-planned prerequisite keeps the issue waiting, and `crewmill-task next` reports the remaining prerequisites when there is no available work.
`crewmill status` lists under `Dependencies ended` every open issue with an ended dependency and how each ended (closed, landed in a pull request, or plan task done), so a lead can tell why a task started while its prerequisite is still open.
GitHub's own "blocked by" issue dependencies count the same way: the backlog collector merges them with the `Depends on:` line, reading an issue's blockers only when GitHub's summary counts one, and takes each blocker's closure from that read (a blocker in another repository waits as `owner/repo#N`).
A failed, short, truncated or malformed blocker read fails the collector pass rather than offering the issue as free; the live check before a start and `crewmill-task unbundle` read them too.
Use `crewmill-task claim <issue>` to take a specific issue.
It applies the same eligibility rules and four-hour claim as `crewmill-task next`.
Run the same command to extend your claim for another four hours, even when the issue has another role's label.
After expiry, the exact session and role markers on a linked open PR can restore a claim while the issue is still eligible and nobody else holds a live claim.
Successful `crewmill-task` workflow writes also extend live claims when less than two hours remain.
Git pushes and handover edits do not write to the task ledger.
A claim also stays live without a write while its holder's session is not gone and either is working, owns a pull request that is not finished naming the issue (a same-repository one, by its session marker or, with none, its owner role, whether it references the issue or closes it), or was active within the last four hours (`active_at`, the Paseo collector's hour mark).
A session Paseo lists as closed has only been unloaded, and a message resumes it, so it still holds the claim through its own unfinished pull request, though not by its last activity.
A missing or failed session keeps nothing past the four hours, so a dead claim still frees the issue.
A live claim by another session, an unavailable issue, or an existing claim of your own on a different issue returns an error.

### Wait for a dependency to land

Run `crewmill-task wait issue:123` on an open claim to hear when the issue closes.
Use `pr:456` for a product PR or `factory-pr:456` for a factory PR.
Add `--resume-pr factory-pr:789` to have the notice name the PR that needs its base merged in.
The watch tick sends the outcome and any merge or closing commit GitHub supplies to the current session of the waiting role for that task.
An issue closed as not planned or as a duplicate, a PR closed without merging, or a dependency GitHub cannot find prompts the builder to check the dependency and update the task plan.
A wait is a set: each `crewmill-task wait` adds a ref, and the issue waits until every ref has ended.
A ref that lands while others are still open is dropped from the wait without a message.
The builder is told once when the last ref lands, or as soon as one ends without landing, which also ends the whole wait.
A single wait is stored as one ref, as before, so older state reads the same.
`--resume-pr` names the PR for the whole wait and is kept when a later `wait` leaves it out.
The wait survives a same-role recycle and a release, and clears after delivery or when another role claims the issue.
A released wait, or one whose same-role claim has lapsed, keeps the task runner from starting the issue until its dependencies end.
The watcher then tells the waiting session if it is still listed, even after its claim lapsed, and otherwise ends the wait without a message, which frees the issue.
`crewmill-task next`, a refused `claim` and the recycle log's `waiting:` lines name such a wait.
Run `crewmill-task wait clear` to cancel the whole wait, or `crewmill-task wait clear pr:456` to drop one ref.
After a release, the waiting role takes the issue back with an explicit `crewmill-task claim N`, which keeps the wait so that `wait clear` works.

### Link a product pull request to its issue

Use an `issue-N` branch component such as `backend-a/issue-4175-b`, or declare the issue on a line starting with `Part of issue N`, `Refs: issue N`, `Fixes: issue N` or `No-task: issue N`.
The factory also honours GitHub closing keywords and plan task declarations.
Write related issues in the explanation or verification as ordinary prose or links.
GitHub closes every issue in a pull request's closing references when it lands: a "close", "fix" or "resolve" before `#N` anywhere in the body, even in prose such as "the full pull request will close #N", and any manual Development link.
So the factory does not queue a pull request whose closing references include an issue it declares only on a `Part of`, `Refs:` or `No-task:` line and on no `Fixes:` line (`crewmill queue` refuses it, auto-queue tells the owner once per head, and status shows the blocker); rephrase the wording or remove the link.
Comments, code and quotes do not count as declarations, and `owner/repo#N` names another repository's issue.
A closing list GitHub did not return whole (absent, or more references than the page) holds the head in both `crewmill queue` and auto-queue until it is read.
The closing references come with the batched GraphQL check read the collector and auto-queue already make, and `crewmill queue` reads them once.
Use separate declarations when a bundle deliberately covers multiple issues.

### Adopt a pull request

Use `crewmill-task adopt pr:<number>` from a continuing builder session to take over an open product pull request after its previous session ends, or `crewmill-task adopt factory-pr:<number>` for an open pull request of the factory repository.
A builder may adopt a pull request that names its own role in the `factory-owner-role` marker, one on a branch of its own slot (`backend-a/...`), and one that names the task the roster gives its session (the `(task #N)` after the model).
Neither a builder nor the lead adopts a pull request whose `factory-owner-project` line names another project (issue 342).
That covers a pull request whose markers are missing, or name a session that is closed, archived or stopped, or another slot's session after a cross-slot handover.
The lead can direct the adoption to a live builder with `crewmill-task adopt pr:<number> --to <role>`, or to the roster session it names with `--for <session>` (the full ID or its first eight or more characters).
Adoption writes the pull request's owner markers (it changes one that is there in place and adds one that is missing on the line after the others, or at the top of the body when there are none), claims the declared open issues tracked by the desk for four hours, and directs CI and review verdict notices to the new owner.
After recycle archives a builder and transfers its claim and roster row to the successor, it transfers the predecessor's unheld, still-owned PR markers for that successor.
This is a marker-only operation and preserves the transferred live claim and quiet retry stamp, while leaving other claims alone.
If the claim handover was refused, recycle skips the marker transfer.
An incomplete PR listing, roster refresh or marker transfer is logged and kept in the replacement record for a later recycle pass to retry while the transferred claim still belongs to the replacement chain.
A pass with a failed step exits 1, and its last line is `recycle failed: <n> steps: <seat>: <reason>; ...`, naming each step that failed and why (for a session that did not start, the provider and model it tried and what `paseo run` said), so the log never ends an exit 1 on a normal line.
A launch that `paseo run` refused, or that a signal stopped, is not tried again at once: Paseo can give up on a create after about a minute (a provider that stalls) and make the session minutes later, in a workspace of its own.
The seat waits up to 10 minutes for that late session (its team, role and task labels, in its folder, made after the launch), takes it as the replacement as a normal recycle does, and launches again only when none came; while it waits, the pass's last line is `recycle unfinished: <n> steps: pending: <seat>: <reason>`.
The refused launch's workspace is kept meanwhile, so a fresh worktree stays for the late session.
The wait's record (`recycle-late-starts.json`) ends only on evidence: its session is taken or refused, its seat is stopped, a live session of its task slot made since the launch is listed (never the session the launch replaces, which the record names), or 30 minutes have passed since the launch.
Past the 10 minutes, when a new launch is allowed anyway, a seat found not due, woken or working again also ends it, since such a state can turn back within minutes.
A seat that a gate holds back (a start cap, a put-off launch, a session that could not be read) keeps its record, and while the record lives no other task slot starts or resumes the record's issue.
When a record ends, its workspace is archived unless a listed session runs in it; when the session list could not be read, the archive is left pending for the next pass (below), and a session the record matched is listed as any other again.
An archive call that fails (a session's or a workspace's) is checked again every 5 seconds for about 30 seconds, since Paseo can finish an archive after its call timed out: a session `paseo inspect` shows archived, or a workspace a readable `paseo workspace ls` no longer lists, is logged as archived late and counts as archived.
The checks run one archive after another, so a pass with several failing archives (a stalled daemon) can take some minutes, and the next pass starts that much later.
Where the step that needs the archive is redone anyway while the session stays listed, one still not archived is not left pending: an older duplicate is logged to archive by hand and swept again on the next pass, and a task's session at its finish or hard stop or an unassigned successor fails the pass at once, as before.
Elsewhere it is a pending step, recorded in `recycle-pending-archives.json` with what it owes: for the old session of a replacement, the replacement record, its old workspace, its claim, its owner transfer, the roster and a review gate's row.
Each pass checks the pending archives first, before it reads the session list: archived by then, one is logged as archived late; otherwise it is retried once (a workspace a listed session now runs in is kept instead).
Once archived, what it owes is finished and logged step by step; a retry that fails too, a state that cannot be read for 30 minutes, or owed steps that cannot be finished fail the pass, naming what to archive and finish by hand.
A pending archive of a seat the operator stopped is left untouched while the seat is stopped, and an entry whose ID is not one Paseo names is never used.
The listings the factory's ownership checks read (claim, adopt, roster, seat assignment, recycle) add the sessions of the project's team in the installation's worktrees that only `paseo ls --global` shows, so a late session can own its seat, claim and pull request.
Those worktrees are the project's own Paseo worktree folder (`product.paseoWorktrees`, else the one Paseo lists the project's worktrees in) and the product checkout, never the shared Paseo worktree root, so another installation of the same project on the machine never counts; when the folder cannot be placed, only the checkout's sessions are added.
If the process stops between recording a claim handover and authorizing its marker transfer, the next pass verifies the exact handover event in the log before retrying.
The command refuses while the previous owner's session is live, while another live session holds a declared issue, and when a marker is present but is not a session ID or a builder role.
If GitHub applies the owner change but the command is interrupted before it records the claims, run the same adoption again to finish recording them.
`crewmill status` lists every open builder pull request with no session owner marker under "Builder PRs without an owner marker".
A factory pull request has no collected state, so that list takes the factory repository's from the merge job's last list of its open pull requests (`unowned` in `factory-merge.json`, no extra request), names each with the repository's label and suggests `crewmill-task adopt factory-pr:<n>`.
One from a fork or with a malformed marker is not listed, since adoption refuses it.
Where the project is the factory repository itself, the collector already holds its pull requests, so the merge job's list adds none.
A builder that holds the live claim on an issue the pull request names may also adopt a pull request with no session owner marker, whatever slot its branch names.
A factory pull request names a product issue by its branch (`<role>/issue-N-...`), by a `Refs:`, `Fixes:` or `Part of` line that gives the issue as `issue N` or `<product repository>#N`, or by the project's landing line.
The roster task and the live claim entitle a builder to a builder's open work only: never a branch that names no builder slot, such as the lead's, and never a pull request on `hold` (G6).
The same rules apply to it as to a product pull request, except that it has no collected state and no plan criteria, and its base must be the factory's base branch.
`claim` prints `factory-pr:<n> has no owner: run crewmill-task adopt factory-pr:<n>` for one that has no marker, and the notices reach the new owner because they read the marker.

### A pull request no session owns frees its issue

An open pull request of a builder (its branch starts with a builder slot, `backend-b/...`) with no session owner marker holds nothing: its issue is claimable by any free builder seat, and the branch's seat gets no preference once its session ended: once, an issue sat unclaimed for 85 minutes behind a pull request on a busy seat's branch.
The pull request must be a draft, in review, approved or ready, in the same repository, not in a train or the queue, and not on `hold`; the lead's own pull requests (a branch that names no builder slot) and the merge queue's drafts never count.
An issue with a live claim stays with its claimant.
`crewmill-task next` and `claim` take such an issue in the usual order, so a train-priority or release-critical one goes before the rest of the backlog.
`claim` reads GitHub when the collected owner is stale, and prints `pr:<n> has no owner: run crewmill-task adopt pr:<n>` for each such pull request (`factory-pr:<n>` for one in the factory repository).
The task runner's start prompt for a fresh session on such an issue says the same, so the session adopts the pull request and continues it instead of opening another.
The collector never folds in a factory pull request, so while the factory repository's pull requests name the product's issues (`landing.issueRepo`), `claim` and `next` read its open pull requests for every builder claim, not only when the collected state gives a reason: once a claim was released, `claim` used to take the issue silently past its open factory pull request.
A factory pull request that names the issue is then either refused (its owner is listed, it is on `hold`, or its branch names no builder slot) or named for adoption; `claim` refuses an issue whose pull requests it cannot read, and `next` passes over it.
The task runner reads the same lists, the product's and the factory's open pull requests once each per pass, before it starts a fresh session, and judges them by the one rule `claim` uses (`openPullNames`), so a start never goes to an issue its claim would refuse.
Under that rule a pull request holds an issue that its `Refs:`, `Fixes:` or `Part of` lines, its branch, its proof block's criteria or a closing keyword into the product's base (`Closes #<n>`) name, whatever issue its own session works under, and a fork's or another project's pull request that names it always holds it.
The task runner does not start an issue such a pull request holds (`not started: <slot>: issue <n> has an open pull request owned by another session`) and gives the slot its next ready issue, waits a tick when it cannot read a list, and otherwise names the one to adopt in the start prompt (`crewmill-task adopt pr:<n>` or `factory-pr:<n>`).
A pull request whose marker names a session Paseo no longer lists (archived) counts as having no owner at claim time: `claim` takes its issue and prints `pr:<n> names an archived session as its owner: run crewmill-task adopt pr:<n>`.
A closed session Paseo still lists usually keeps its pull request, since recycle may revive it for the pull request's activity (`adopt` alone may still take it over).
`CHANGES` or a Mergify dequeue for a gone owner records a pending adoption on the verified pull request head, and releases any claim on its linked open issues held by that exact session (issue 469).
Verified red queue drafts also record recovery in projects without an `ops.testAreas` hook.
Projects using stacked-draft auto-requeue use ordinary red delivery and verified dequeue recovery until durable requeue receipts govern red-report retries.
The recovery checks the current pull request and Paseo listing again under the event lock, and preserves claims of other live sessions, held pull requests and recorded desk decisions.
Product dequeue recovery uses Mergify's latest recent dequeue entry and a collector observation of the unchanged head queued within that entry.
When the observations cannot establish the head, ordinary notice delivery continues.
Failed reads retry.
Initial network reads run outside the event lock, with a bounded final recheck inside it.
The task runner starts the pending adoption ahead of other ready work of the same urgency and rank, with the adoption command first in the prompt and the validated notice.
An eligible free seat can start it on the first tick, subject to capacity and the live issue and pull request checks.
A closed or stopped predecessor whose claim was released for this recovery can be archived without the ordinary quiet period or draft wake, while the existing heartbeat, revert-window, inspection and running-work guards still apply.
The exact recorded predecessor ID identifies the recovered issue even when its task label is absent or names a different issue.
The old worktree is retained for the successor's adoption of the verified pull request.
When all linked issues are closed or the pull request names no issue, the lead gets an `ACTION unowned-pr` notice once per repository, pull request and head.
`claim` reads Paseo's session list only when that decides the claim, with its own time budget, and refuses the claim when it cannot read it.
In the collected state such a pull request holds its issue until the factory records an actionable recovery or clears its owner marker: the task runner resumes the task of a session it archived as left behind (below), and the lead hands any other to a seat with `crewmill-task adopt --to`.
`crewmill status` lists these issues under "Unowned PR, claimable".

### Orphan processes

The recycle tick checks cheap kernel identity fields before reading up to 32 old processes at low priority, continuing from its saved pid on the next tick.
It considers only a process over ten minutes old reparented to pid 1 without a controlling terminal, group leadership or children, carrying the session, role, scratch and project environment of an archived agent.
A live or unverifiable session keeps its work, including when the operating system hides a protected executable's environment.
macOS can hide the environment of system find, grep and du, and a detached shell that execs a search can leave it leading its own group.
On Linux the reader also keeps searches that inherit a service invocation marker or that the systemd user manager adopts.
The recycle log names neither case: unreadable identities can appear as a count alone, and the reader silently skips processes adopted by the user manager.
See [checking a leftover search](../../docs/notes/orphan-searches.md) for the measurements, the limits of process snapshots and how to check a search by hand.
Dry mode advances the cursor and lists without arming.
In on mode the first observation records a pid, kernel start time, session and digest of the executable and arguments in `orphan-processes.json`.
On a later match the tick checks the identity again before sending SIGTERM to one read-only search (a recognized find with safe predicates, grep, rg without a preprocessor or external decompressor, or du).
Other matching commands and searches still running on a later tick after SIGTERM get one lead notice with session, age, CPU and available disk byte counts.
Only a known tool name or a fixed description leaves the reader.

Recycle also looks for open product pull requests nobody will move (`orphaned-pulls.json`); a pull request whose owner session is live is left to it:

- A linked issue closed while the pull request is open, for each such issue: when the pull request declares it only `Part of` or `Refs`, and one GraphQL read shows it was closed as completed by a pull request whose own body also declared it only partial (a landing that did not finish it), recycle reopens the issue once per head with a comment naming the pull request, so a free seat of its area claims it and adopts the pull request as above.
  A comment that fails after the reopen is retried on its own, and the issue is not reopened again.
  Any other case (closed by a person or a commit, as not planned, by a landing that fixes it, or a `Fixes` declaration) is raised for the lead through the escalation path (`escalate.ts`), keyed by pull request and issue, so a push does not raise it again.
  The issue read happens only for such a candidate.
- An ownerless pull request with red checks whose linked issues are open and unclaimed: after 60 minutes with no push (20 for a priority one, below), it is raised for the lead, keyed by pull request, naming the failed jobs.

When the project declares `labels.queuePriority` (the label its Mergify `priority_rules` match), recycle sets that label on an open product pull request whose priority follows from collected facts (`pr-priority.ts`, issue 505, items 7 and 8); the review start order, auto-queue's order, the hand-off deadlines and the conflict hint read it as train-priority (`priority-labels.ts`):

- release-critical: the pull request, or an open issue it links (its ref lines, its branch issue, a closing keyword or a bundle's fixed issues), has the release-critical label;
- main-red: the pull request, or an open issue it links, has `main-red`, as main health labels a failing test's issue;
- train-priority: the pull request itself has the train-priority label (the lead's, or a main-red revert's); an issue's train-priority label alone does not count, since main health, drift and flake routing add it to many issues;
- unblocker, one hop only: a pull request whose number, or whose linked issue, an open issue linked by a release-critical or main-red pull request names on its `Depends on:` line (or as a plan dependency).

It takes off only the labels it set (`pr-priority.json`) once that priority ends, and never one a person set.
A label POST that reports a failure is kept as pending: the next pass takes the label as its own when it is there (GitHub applied it after all), else posts it again.
When a person takes off a label it set, it does not set it again on that pull request until its priority ends and starts again; it confirms the removal with one fresh label read first (dry mode only says it would read).
A missing or damaged record only means it takes off nothing it cannot prove it set.
More than 5 priority pull requests at once (derived, or carrying the label from anyone) are raised for the lead as `priority-cap`, listing each with its reason, since priority that covers everything orders nothing.
A project that declares no queue priority label sees no change, and project validation refuses one equal to the train-priority, release-critical or `main-red` label, which the pass would derive priority from and never take off.
A label change starts no project checks: the project's workflows skip an unrelated label.

A priority pull request (train-priority, the queue priority label or release-critical; `priority-labels.ts`) waits at most 20 minutes in any state before the factory acts (issue 505, item 8): `pr-waiting` after 20 minutes instead of 30; its review asked once its Draft checks passed and 20 minutes after it was ready, whatever its Self-check says, instead of two hours (never before green, since a review of a red head is spent), with a path-required G6 read after 20 minutes too; an ownerless red one raised after 20 instead of 60; and the seat hand-off waits already at 10 and 15.

### The factory hands a stalled pull request to a seat

An approved product pull request that GitHub now reports as conflicting with the base (the watch's `pr-conflict` shape) whose builder owner is gone records a `conflict` recovery, as `CHANGES` and a dequeue do above.
A dequeue for `CONFLICT_WITH_BASE_BRANCH` is the existing `dequeue` recovery, with its code.
The lead's own pull request, and one on a branch no builder slot names that no live session owns, is handed off the same way when it links an open issue of a builder area (issue 505, item 3).
The case is an approved head that conflicts with the base, or a current-head `CHANGES` verdict.
Recycle hands it off once the head has gone without a push for 10 minutes on the lead's own pull request, whatever its priority, since the lead does not fix pull requests.
An ownerless one waits 15 minutes for a conflict and 30 for a CHANGES verdict, or 10 and 15 for a train-priority or release-critical pull request.
A push starts the clock again.
The hand-off is a recovery marked `handoff`: a live owner does not make it stale only when that owner is the lead, or a builder whose fix the pull request mover took over past its deadline (`takeover`, [below](#the-pull-request-mover-pr-moverts)); any other live owner, a new head or a changed owner marker does.
The task runner starts a seat of the issue's area as for any recovery, with the adoption command first and the exact work in the prompt: merge the base, resolve the conflicts and push, or fix every finding in the named comment and push, then ask the re-review with `crewmill review`.
`crewmill-task adopt` takes such a pull request, on its own branch, only through that recorded hand-off of its exact head and owner (the roster's lead for a lead marker), and only for the seat whose roster task is the linked issue; it moves the owner markers, so later notices go to the seat, and auto-queue lands it once approved.
When the hand-off of the lead's own pull request is recorded, before a seat starts, the lead gets one line, retried until delivered: `<pull request> at <head> goes to a builder seat of its area to <merge the base | fix CHANGES>; do not push to <branch>, a push takes it back.`
When a seat has taken it the lead gets one line, `<pull request> handed to <slot> to <merge the base | fix CHANGES>; do not push to <branch>.`
When no seat has taken it within the same deadline the lead gets one `ESCALATE:` line per head with the pull request, the cause, what was tried and what to decide.
When the deadline has passed and the fresh read refuses the hand-off (its owner markers, a decision on GitHub, a live owner), the lead gets one `ESCALATE:` line per head too; a failed read is only retried.
A `CHANGES` verdict past the review policy's round limit, a pull request on `hold` or in the queue, and one held by a recorded decision or an open ask stay with the lead.
A `CHANGES` verdict waits while another required gate still reviews the same head, so the seat's push does not void that review.
An approved pull request that only conflicts with the base is not held by a lead handoff (`### Handoff to the lead`) alone: once its deadline passes, the pass releases that handoff on the issue (the desk then takes its `blocked` label off), tells the lead once that the override covers the base merge only, and hands the pull request off on the next pass.
A handoff stays when a decision or an open ask also holds the issue, and on a `CHANGES` verdict, which may carry a judgment question.
The pass reads no GitHub of its own: it uses the collected state and the review sessions' records, and `recoverPull` reads the pull request once when it records the hand-off.
Its clocks and receipts are in `seat-handoff.json` in the factory home; an invalid entry in it is dropped, not the whole file.

An open question or permission prompt keeps its session and slot even after the turn ends.
The lead keeps its own dialogs through daily restarts and usage limit swaps.
After a day, `crewmill status` names the lead session and shows how many minutes the dialog has been open since first observed.
Each active recycle pass reads the pending list once and sends each new request from a roster seat or a recorded review session to the lead.
The lead answers with `crewmill send <role>@<session-id> "<answer>"`, which checks the exact roster seat or active review before sending and refuses a replacement.
After delivery, recycle records the request ID in the private `pending-requests.json` and denies the dialog with an instruction to wait for the message.
A later pass retries a failed delivery or, after delivery, just the denial.
The status and roster commands show the wait from first sighting until a later pass sees the request gone.
The public client reads question options from the default local daemon.
If details are unavailable, the lead gets the CLI summary and the session holding the original request.
An unreadable list defers recycling and review retirement.

Run `crewmill send <role> "<message>"` from any directory.
The installed command uses the factory's product checkout and private roster.
It says what happened to the message: `sent to` with "delivered now" when the session was not in a turn, `queued for` with how long the running turn has run (since its last prompt) when the message waits for the turn's end, and `sent to` with the same age when a message steers into a running turn.
A message from an agent is queued and one from outside an agent steers, with two exceptions: a review verdict and a message from the current lead session to a builder (including a second seat) steer into the builder's turn, because that turn may be waiting for it.
A builder's turn can run for hours, and a steered message that the builder has not read is lost if its turn is interrupted, so a stop order still uses `--interrupt`.
`crewmill send --interrupt <role> "<message>"` (the flag may also follow the role) replaces the running turn with the message, for a stop order.
Only the owner shell or the current lead session may use it, and it is refused for the lead as a target.
BLOCKED or DECISION messages to the lead keep the queued delivery.
After an interrupt, check that the message reached the session's log (`paseo logs <id> --tail 5`).

A bare number is a pull request and a plan task ID is a task; anything else is `<kind>:<id>`.

## Routing questions to the owner

Send `crewmill send lead "OWNER: <question>"` from a builder session.
The live lead receives the question with commands to answer the builder directly or forward it with `crewmill-task decision <slug> --for owner --question "<question>" --summary "<why it matters>" --option "1: <label>" --option "2: <label>"`.
For a choice, provide at least two options and optionally add `--recommend 1 --why "<reason>"`.
Omit options for a written answer.
When the roster has no live lead, the factory opens the owner message directly.
If session lookup or delivery fails without establishing that the lead is absent, check the error and retry.

Issue holds belong to the lead by default, including holds that mention earlier owner approval.
Only the desk can send a hold to the owner with `crewmill-task blocked issue:<N> "<reason>" --for owner`.
Repeating the command without the flag returns a hold to the lead, and `crewmill-task unblock issue:<N>` releases it.
At upgrade, existing holds go to the lead and the routed watch lists the ones dated as owner holds in the previous snapshot in one notice.

After an owner reply in chat, the lead records it with `crewmill-task resolve <slug> --relayed --answer "<answer>"`.
Use the option ID for a choice and add `--text "<details>"` for other.
The log records the lead's identity and marks the answer as an unverified relay.
For a goal approval, the owner signs the design head on the dashboard.
The lead cannot relay a goal approval or an approval-class answer.
For an obsolete question use `crewmill-task withdraw <slug> --reason "<why>"`.
The routed watch reminds the lead once per owner item open for 24 hours, with the applicable commands, and retries a failed delivery.

## Rules the code enforces

- `ts` is stamped by the writer from the clock; a caller cannot give one.
- Text over 500 characters, or text that looks like a token or key, is refused in every field: put evidence in a file and link it with `--link file:<path>`.
- Collectors own the states GitHub, Actions, Paseo, the slots and the plan are the authority on (a PR's `landed`, `closed` and `in-train`, trains, gates, deploys, agents, slots, task `next` and `done`); agents own the workflow states (a PR's `ready`, `blocked`, `changes`, `approved`, `checking`; task claims; incidents).
- A DECISION is an `ask:` subject with `for` set to `rm`, `lead` or `owner`; the RM or the lead answers one for the RM, and only the lead answers for the lead or the owner.
  An ask is answered once: a second answer is refused, not appended.
- The `owner:<device>` identity is refused until owner answers carry a passkey assertion the fold verifies (G6, `factory/dashboard/security-access-model.md`).
- A line that is not a valid event is skipped and counted, never fatal; the log is never rewritten.

## Collectors (`crewmill collect`)

The scheduler (launchd on macOS, systemd on Linux: see "The jobs' scheduler") runs `tick.sh` every 2 minutes; it collects with the code in `~/.local/share/crewmill/app` (see "Where things live").
Every collector is read-only and writes only what differs from the folded state, so a pass with nothing new writes nothing.

| Collector | Reads                                                                                                                                                                                      | Writes                                                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `github`  | `gh api rate_limit`, paginated REST open PR list, REST comments and PR lookups for moved/vanished/unread PRs, and one batched GraphQL check-rollup query per tick when any PR needs checks | `pr:N` (block, G5 and G6 on the exact head, checks, labels, owner, branch, `linkCriteria`; `landed`, `closed`, `in-train`) and `train:N` |
| `actions` | dispatched `staging.yml` runs; a finished run's log once, cached                                                                                                                           | `gate:<run>` with the hosted summary, `smoke:production`, `landing:health`                                                               |
| `deploys` | both health endpoints, and the ledger's `Deploy <name> ... to production ...: <sha>` lines                                                                                                 | `deploy:production`, `deploy:staging`, `deploy:<name>`                                                                                   |
| `paseo`   | `paseo ls --json --background` and `paseo schedule ls --all --json` for the roster's agent IDs                                                                                             | `agent:<role>`                                                                                                                           |
| `slots`   | `heavy.sh`'s slot directories                                                                                                                                                              | `slot:1`, `slot:2`                                                                                                                       |
| `plan`    | `docs/superpowers/plans`, and main's history for reverts                                                                                                                                   | `task:<ID>` (`next` once; `done` when landed pull requests name all its criteria) and the computed `wave:<ID>`                           |

The GitHub collector skips its run when either `gh` limit is under 40%, so it can never starve the trains or the agents of the shared login.

### Workflow refresh (`crewmill refresh-workflows --write`)

When a landing on the product base changes a `pull_request` workflow, the collect tick closes and reopens each open product pull request whose test merge still carries the old workflow, so GitHub starts its Draft checks from the new one.
Closing can cancel running Draft checks and reopening restarts every job, so the refresh waits for running checks on the head.
The sole exception is the reopened run itself when a finished job already proves that it checked out a merge carrying the old workflow.
On that tick the factory can close and reopen once more, subject to the same head, lane, hold, queue and final pull checks.
The queue hold continues through this retry even if the live test merge has caught up.
A second proven stale checkout goes to the lead once and keeps the hold under the usual escalation rules.
Neither a pass nor a failure from a proven stale run counts toward Pre-queue checks.
The factory reads at most one finished job log per reopen (512 KiB, at most two logs across the two attempts) and verifies the checkout's parents and changed workflow files.
An unknown checkout logs one line and follows the ordinary checks below.
It refreshes only a pull request the changed workflows run on: one without path filters, or one whose `paths` or `paths-ignore` filter matches the pull request's changed files, under the workflow's new trigger or its old one (a landing that adds a filter leaves the test merge with the old run's result).
It decides that first, so a pull request it will not refresh never waits.
A filter it cannot read (an unmodelled pattern, 300 or more changed files, a file listing with fewer rows than the pull request's count, where a rename is one row) counts as matching; a failed read, or a Draft run with an unreadable id, retries on a later tick.
It leaves alone a pull request labelled `queued`, and one the factory asked Mergify to queue at its current head within 48 hours (`queue-requested.json`) that carries no `dequeued` label, since Mergify labels it `queued` only once its checks pass.
That hold is checked again under the lock queue commands are written with, just before the close, and a held pull request takes no batch slot and no pull read.
It refreshes a draft only once every review gate the active policy requires approved its head (the factory's collected state), since a reopen is a full Draft checks run and a draft picks up the new workflow on its next push (owner, 2026-12-23: run CI only when it is needed).
An unapproved draft takes no batch slot and no pull read and is logged once; a push to it drops the work, and one marked ready or approved later is refreshed then.
The pull request is read again just before the close, and one that became an unapproved draft is left alone.
A later landing that changes a pull request workflow marks the draft again at its current head, since a push before that landing did not run its workflow.
It never refreshes a fast-lane revert (see [Submit a Mergify command](#submit-a-mergify-command)), checked again just before the close, since a reopen would restart the Draft checks the revert waits on; one whose lane read failed is left for the next tick.
Each wait, skip and refresh is logged once with the workflows and the base change (`<before>..<after>`) that caused it.
Before closing, the factory skips an approved head when Mergify or GitHub will test the merged result with the new workflows and all queue admission checks already passed on that exact head.
It reads Mergify's queue conditions from the reviewed base or GitHub's required checks from the base project settings.
A missing, renamed, pending or failed check, unreadable settings or results, or the `none` engine keeps the ordinary refresh.
From the close reservation through verification, automatic queueing, `crewmill queue` and `crewmill requeue` wait for the refreshed head, including its one automatic retry.
A successful job releases that head for the next automatic pass.
Escalation keeps the hold even when GitHub refused a retry or the job never appeared.
A later pass on that head, a new head, closure or 24 hours of active verification clears the hold.
The manual commands name the escalation and these exits.
After expiry the queue still requires its own checks to pass.
After a reopen it checks that the head ends with a successful `Pre-queue checks` job, since Mergify's queue rules require it and the reopen run can be superseded or end without it.
Once every Draft checks run on the head has ended, it reruns only what that needs, once per head: the job alone (`actions/jobs/<id>/rerun`) when every other job of its run passed or was skipped, otherwise the run's failed and cancelled jobs (`rerun-failed-jobs`), and tells the owner.
A run started by a label other than the project's `noTask` label has only `Pre-queue checks (ignored label)`, and a run whose every job skipped (the refresh's own `closed` run) ran nothing, so neither counts.
The verifier orders attempts by start time and discards skipped runs before reading jobs on up to three candidates.
It reads further pages for older runs that GitHub may have retried and defers an inconclusive listing to another tick.
A second miss, a rerun GitHub refused, or no run with the job 10 minutes after the reopen, sends the lead one `ESCALATE:` line (kept until delivered); a new head or a closed pull request ends the check.
While the pull request is a draft or carries the configured hold label, it pauses both the 10-minute grace period and the 24-hour limit.
Once ready and unheld, it counts jobs that ran during the wait.
A newly observed pause starts at the previous check or the reopen if this is the first check, so a collector outage during a hold can leave time for verification after release.
It checks up to 5 active entries per tick, reading up to 10 pulls to allow for drafts and holds, never-checked and longest-unchecked first.
It logs and drops an entry after 24 hours of active verification.

## Task issues (`crewmill close-tasks`)

A criterion is named by a `Refs <TASK>.<ACn>` line of a landed pull request, read with the parser of the landing run's `criterion-coverage` check, or by the `pr:check` block older pull requests carry.
A bare `Refs <TASK>` and a `no-task` pull request name none.
A pull request with the project's `noTask` label (`no-task` by default) keeps its task references while open so ownership reads work as usual, and never completes a plan task or proves any criterion once landed; the `github` collector writes the landing's `labels` as it leaves or is backfilled so a label change right before merge is kept.
A task is `done` once its landed pull requests name all its criteria between them.

Correcting a task already marked done only by such a landing: if the landed pull request's record in `events.jsonl` already carries the `noTask` label, folding with the fix leaves the task open and its issue claimable with no log edit.
Otherwise (for example, `no-task` was added just before merge on an older release, or a landing that covered only part of a task needs to link only the criteria it covered), append one `collector:github` `set` event for `pr:<N>` to `events.jsonl` under `events.lock` (never rewrite the log):

- To keep the landing from completing the task at all, set `fields.labels` to include the project's `noTask` label (preserving its other labels) or drop `task:<ID>` from `fields.refs`, for example `{"v":1,"ts":"<UTC>","by":"collector:github","op":"set","subject":"pr:<N>","fields":{"labels":["no-task"]}}`.
- To credit only the criteria it actually covered, set `fields.linkCriteria` to only those criterion IDs and omit the `noTask` label from `fields.labels` (and remove that label on GitHub if the landing is still eligible for `github` backfill so a later backfill does not overwrite `linkCriteria`).
- If `task:<ID>` itself was already set to `state: "done"`, reopen its issue on GitHub (which `history` clears on its next pass) or append a `collector:plan` `set` event with `"state":"next","fields":{"done_at":null,"pr":null,"proved_by":null}` for `task:<ID>`.

The next fold (or `crewmill status`) then shows the task open and its issue claimable again.

`tick.sh` runs `close-tasks --write` after each collect; without `--write` it only prints what it would do.
It also closes a bundle once its members are closed, and a goal once its filed tasks are closed (see "Close a goal" under [Goal mode](#goal-mode-crewmill-goal)).
It closes the open `type:task` issue of a `done` task, with a fixed comment, only when the criteria are proven as above and the newest green scheduled `CI` run of main, with its visual, accessibility, Lighthouse and full-run coverage jobs passed, holds the landing that completed them.
It reads the issue again first, closes at most 10 a pass, and writes at most once every 30 minutes.
Stop every write with `touch ~/.local/share/crewmill/close-tasks.off`; remove the file to resume.

A landing is a first-parent commit of main: `Train N: ...` or `Hand Train N: ...` lands its members, and any other subject ending `(#N)` is the merge queue's landing of #N.
History, release, proof, truth and the nightly judge read it that way, and a queue landing shows as `#N`, never as a train number.

Taking a landing back: a train reverted by a `Revert "Train N: ...` commit on main, or by a landed pull request with that title, proves nothing any more, and its tasks return to `next`.
A pull request is taken back by a revert whose quoted title is its landing's title, or by a `Reverts <owner>/<project>#N` line in the reverting pull request's body (GitHub's own revert button writes it).
A revert of a revert (git also titles it `Reapply "..."`) brings the tasks back, and a revert's own landing proves nothing.
However else a landing is undone, reopen the task's issue: `close-tasks` never closes a reopened issue.

A revert that matches no landing, or more than one, stops every judgement: `close-tasks` closes nothing and exits non-zero, and the plan collector marks nothing, so the dashboard's plan section names the commit.
Answer it with one line in `reverts.txt` in the factory home (`~/.local/share/crewmill/reverts.txt`), using the key the message prints (`#<revert's pull request>`, or the full commit when it has none):

- `<key> #12` (or several, `<key> #12 #13`) when it took those pull requests back;
- `<key> none` when it took back no pull request.

The next collect reads the answer.
`close-tasks` runs its writing pass at most every 30 minutes, so remove `close-tasks.last` there to run one at once.

Bug and flaky issues have no criteria to prove: the pull request that fixes one carries a `Fixes: issue N` line, and `crewmill landed` closes it when Mergify merges the pull request.

## Goal mode (`crewmill goal`)

Goal mode lets the owner describe an outcome and have the lead plan it in a reviewed design pull request before any builder starts ([the plan](../../docs/plans/easy-setup-and-runtimes.md#goal-mode)).
The steps are: open the goal, plan it in a design pull request, check the plan, review it, have the owner approve its exact head, file its tasks, and close the goal when its last task closes.

`crewmill goal "<outcome>"` (one quoted argument) or `crewmill goal --from <file>` opens one issue labelled `goal` in the project's repository through the task store, and sends the lead a `GOAL:` message with its link.
The issue holds the outcome, how the goal is planned and the task block's format.
It has no role label, so the dispatcher never starts a builder on it.
Its body starts with a marker made from the outcome, so a second run for the same outcome finds the open goal and tells the lead again instead of opening another; a run that opened the goal but could not tell the lead exits 1 and is run again.
Only the owner's shell or the roster's current lead session opens a goal; another session is refused and is told to send the outcome to the lead.
From the lead's own session it opens the goal and sends nothing.

The lead writes the plan as `docs/plans/<slug>.md`, with `Refs: issue <goal>` in the design pull request's body, and ends the plan with one task block:

````markdown
```crewmill-tasks
version: 1
tasks:
  - key: read-model
    title: Read the settings through one module
    role: backend
    size: M
    acceptance:
      - Every settings read goes through the module.
  - key: settings-page
    title: Show the settings on one page
    role: frontend
    size: S
    depends: [read-model]
    acceptance:
      - The page lists every setting with its source.
```
````

[`goal/tasks.schema.json`](goal/tasks.schema.json) is its schema: per task a key, a title, a builder role without its label prefix, one or more acceptance lines, the keys it depends on and a size of `S`, `M` or `L`, at most 50 tasks.
The block may also name a `wave` and an `epic`, without their label prefixes, which every filed issue carries.
Beyond the schema, keys are unique, each `depends` key names another task of the block, the dependencies have no cycle, and each role is the label of one of the project's builder seats.
A block shown inside another fence (as above) is an example, not the plan.
A plan over 256 KiB is not read, and a message that quotes the plan writes each control character as a `\u` escape.

Define shared seams first and split a task that blocks many others so independent work can start early.
The check prints one longest dependency path and each step's width and seat demand by role, assuming each task takes one step and starts as soon as its dependencies finish.
A fully serial plan gets an advisory warning to check the first dependency for a possible split.

`crewmill goal check <owner/repo>#<pr>` reads the pull request at its head: the goal its body names on a `Refs:` line, and the one plan among its changed `docs/plans/*.md` files that carries a block.
It posts the `Crewmill goal plan` commit status on that head.
A plan too large to read counts as a plan and fails, a body may name at most 10 issues on `Refs:` lines, and a pull request whose head moved while it was read gets no status and is checked again.
A plan with an error fails it, with the first error's line in the description and a link to that line, and prints every error as `<file>:<line>: <message>`.
A valid plan passes it with the estimated cost: the task count times the median finished task's cost from `task-costs.json`, or `cost unknown` while fewer than `task.costSamples` finished tasks have a known cost.
The lead runs it after each push, since a status belongs to one head; `--dry-run` prints the status without posting it, and `crewmill goal check <plan.md>` checks a local file and posts nothing.
A project's own CI cannot run this check, since the median is the installation's.

The factory's own CI runs the same checks on its `docs/plans/*.md` (`node scripts/factory/goal/check-plan.ts --if-present docs/plans/*.md`), where a plan written before goal mode has no block and passes.

### Approve a goal (`crewmill goal approve`)

`crewmill goal approve <goal> [--design <pr>] [--dry-run]` approves the goal's design pull request at its current head.
Without `--design` it takes the one open or merged pull request, among the 300 most recently updated, whose body names the goal on a `Refs:` line, and refuses when there is none or more than one.
Only the factory's own pull requests count, here and with `--design`: opened by the login `gh` is signed in as, from a branch of the repository itself; a fork's or another account's is refused, since its plan would become the work builders do.
It reads the design at its head again, with the same checks as `crewmill goal check`, rather than trusting the status, since anyone with write access can post one; a plan with an error is not approved.
A merged design is read at its head, so the owner can approve before or after it lands.

- **From the owner's shell** (no session identity) the command is the approval.
- **From the current lead session** it opens an ask for the owner, `ask:goal-<goal>-<first 12 of the head>`, linked to the goal issue and the pull request, with the head, the task count and the estimate in its question.
  The owner answers it on the dashboard; the lead runs the command again, and it records the approval only when the owner answered `1` (approve) with a verified passkey.
  An answer the desk relayed is not the owner's own and approves nothing; nor does another answer, a withdrawn ask or one still open.
- Any other session is refused and is told to ask the lead.

The approval is a comment on the goal issue that names the pull request and the full head, and ends with a `crewmill-goal-approval` marker that `crewmill goal file` reads.
Only comments posted with the factory's own login (the one `gh` is signed in as, read with `gh api user`) count; GitHub's author association cannot say so, since that login is a `MEMBER`, not the `OWNER`, of a repository an organization owns.
A push to the design afterwards is a new head that needs a new approval, and from the lead a new ask.
Every session runs with the owner's login, so the record is the guard, not a permission: an owner who wants a hard guard approves from their own shell.

### File a goal's tasks (`crewmill goal file`)

`crewmill goal file <goal>` shows the issues the approved head files, one line per task with its labels and the tasks it waits for, and files nothing.
`crewmill goal file <goal> --yes` files them.
Only the owner's shell or the current lead session runs it.

- It refuses a goal with no approval, and a design whose head is no longer the one the newest approval names.
- Each task becomes one issue under the goal (a GitHub sub-issue), with the task's title, its acceptance criteria, the labels `role:<role>` and `size:<size>`, the block's `wave` (else the first of `task.startWaves`, else of `task.waveOrder`) and its `epic`, each with the project's label prefixes.
  It notes a wave that `task.startWaves` does not list, since no builder starts on such an issue.
- Tasks are filed after the tasks they depend on, so each issue's `Depends on: #N, #M` line names real issues, and the dispatcher holds it until each of those has ended (closed as completed, or its work landed on `main`).
- Each issue's body starts with a `crewmill-goal-task` marker naming the goal and the task key.
  Only an issue the factory's login opened, with the marker on its first line, counts as a filed task: anyone may open an issue that carries a marker, and such an issue is never put under the goal, recorded or closed.
  A run reads every issue changed since the goal's first approval and files only the tasks no issue carries a marker for, so a second run files nothing, a create whose answer was lost is found, and an issue that was filed but not put under the goal is put under it.
- The task store links each new issue under the goal itself: a refused link is read back, since GitHub refuses a link it already holds, and a link still missing is tried once more.
  When the link still fails, the store hands back the issue it created, so the run keeps its number for the tasks that depend on it, files the rest, and tries that link again at the end.
  An issue still not under the goal fails the run without a record, and the next run puts it under the goal; a filed issue is never closed to undo its create.
- Once every task is filed and under the goal, it posts a `crewmill-goal-filed` record on the goal with the head and the issues.
  A newer approved head files only its new tasks and posts a new record; an issue filed from an earlier head whose task the plan dropped is left as it is.

The filed issues are task issues like any other: the backlog collector reads their labels and dependencies, and the dispatcher starts builders on them.

### Close a goal

A goal with a builder role can be claimed for design work until the backlog collector sees the factory's filed record.
After filing, dispatch skips the goal, an explicit claim explains the wait, and `crewmill status` shows how many filed issues remain open until the goal closes.
`crewmill close-tasks` closes a goal once the collector has seen every issue under it closed: it reads the goal again and closes it as completed only when its newest filed record is for its newest approved head and every issue the record names and every sub-issue is closed, however each was closed.
A pass with no such goal makes no GitHub call.

## Main push CI rollback

The two-minute push watch tells the desk when main push CI fails and tells the owning session when it can verify that Mergify landed the failing commit.
The first observation starts a 15-minute response window.
A superseded commit or run, an open PR from the product repository that names the landing, a known flaky test, or a known infrastructure failure prevents an automatic revert.
When the watch lacks enough evidence about failed jobs or the open PR list, the desk can investigate while the factory withholds the revert.

The fallback creates one draft from a Git revert of the exact squash commit in a disposable checkout under the validated factory scratch root.
The watch can wake an unloaded owner or reviewer after Paseo confirms the session is unarchived.
It uses the landing's owner role and the `train-priority` and `no-task` labels, and adds `needs-g6` when the landing required a security review.
It asks G5 and applicable G6 to review, marks the draft ready after Review gates and the draft checks pass, and requests Mergify queueing after Pre-queue checks pass.
The same failed run and main head must still be current at each step.
Other changes to the revert head, a `hold` label, a closed revert, or an already requested queue command leave further action with the owning role.
`mergify-landed.off` also stops this fallback.
A watch run without `--notify` performs the read-only checks.

## Landings by Mergify (`crewmill landed`)

`crewmill landed [--write]` processes pull requests merged by `mergify[bot]` since the repository variable `MERGE_QUEUE` became `mergify` (`landed:` lines; it reads nothing else while the variable is anything else).
For each one without a `<!-- mergify-landed #N -->` comment it:

- closes every issue the description says it fixes (`Fixes: issue N`, never `Refs: issue N`), commenting `Fixed by #N, landed in <sha>` first (an issue that is closed, a pull request or not there is left alone);
- takes the `ready` and `train-priority` labels off the pull request;
- writes a line to the release log (`mergify:`), once, for every landing, and, only for a landing less than an hour old (the first pass after the cutover announces none of the earlier ones), tells the live session of the owning builder `#N landed as <sha12> (merged by Mergify). If main goes red from it, revert within 15 minutes.`;
  the owning builder is the role of its `factory-owner` session (the role the collector recorded for that session, else the role the current roster gives it), else, on a pull request of this project (`factory-owner-project`, above), its `factory-owner-role` marker, else the role its branch is named for (`platform/...`), and only a builder role counts;
  the lead is never told (the lead is the owner's desk), and a landing with no builder owner (the lead's, the owner's, a role the factory does not know) or whose builder has no live session (`paseo ls`, as `crewmill send` checks it, never reloading a closed one) is only logged (`no notice (...)`), here, in the release log and on the dashboard;
  a send that failed is named (`could not tell <role>`), fails the pass and is tried again on the next pass, while the landing is under an hour old;
- last, comments on the pull request with the full SHA and the marker.

A step that fails (an issue that cannot be read or closed, a label that cannot be taken off, a notice, the release log, the comment) leaves the pull request for the next pass, and nothing already done is done twice (the issue's note and the pull request's marker are read first, and `mergify-landed.json` remembers the notices and release-log lines).
The closed pull requests are read page by page, newest update first, back to a watermark: the start of the last pass that left nothing unfinished, less 10 minutes, and never later than the oldest merged pull request (or closed queue draft) that pass left for the next one (a failed step, the per-pass cap, a draft waiting for its run), so a pass that was held (the off switch, a sleeping Mac, the rate limit) or an item that keeps failing is found again however far down the list it sinks.
A clean pass therefore reads one page, and the watermark is in `mergify-landed.json` and `mergify-red.json` (a dry pass or the off switch never moves it); before the first pass it is the cutover, and more than 1000 closed since the watermark fails the pass.
The cutoff is that variable's `updated_at`: saving `MERGE_QUEUE` again moves it forward, and landings before it that were not finished are skipped.
A pull request merged by anyone else is the watch's `merge-bypass` incident.
The product's declared `mergify-landing` hook supplies the landing's text, labels and log records.
The factory applies those records, closes fixed issues on the default branch and sends the landing event to its recorded owner.
`tick.sh` runs `landed --write` after each collect, before `close-tasks`; a failed pass is logged and does not hold `close-tasks` back.
Without `--write` it only prints what it would do; `touch ~/.local/share/crewmill/mergify-landed.off` stops every write, and `FACTORY_RELEASE_LOG` names another release log.
What the dashboard, `collect` and the truth page read of main (the squash subject `title (#N)`) needs no pass: `landings.ts` reads that form as `pr-N`.
`crewmill landed` also writes a red report for a pull request Mergify dequeues after its queue draft failed through the product's declared `mergify-red` hook.
It reads the queue drafts (`mergify/merge-queue/*` by `mergify[bot]`) that closed unmerged within the last hour (a draft that closed earlier is named in a `not looked at` line), and takes the failed jobs of the last `ci.yml` run of the draft's head once that run has completed (a failed or timed-out job, also one cancelled at its time limit; jobs that only report another, advisory jobs and `train-watch` are no cause, and a green run is a draft closed after Mergify merged its member).
A draft is left for the next pass while a member is still queued (Mergify's `queued` label, or another open draft in the collector's state): a reset or a requeue closes the draft, its run goes on, and the member is not dequeued.
Members that landed or closed since are not told.
It reads the logs of the failed jobs for the failing tests (`failingTests`) and matches them to an open `flaky` issue (`matchFlake`).
Each member pull request gets a comment with the failed jobs, the tests (in a fenced block; a name that is not plain text of letters, digits and `./:()[]#,'+ >-`, at most 160 characters, is withheld), the flaky match, the run and what to do (marker `<!-- mergify-red #D -->` on a line of its own), and when a failure needs attention the owning roles and the lead are told the failed jobs, the flaky issue and the run, never a test name: test names come out of logs that tests, build steps and dependencies write, and the notice lands in agent sessions.
The factory posts one `@mergifyio queue` command when every failed job names at least one test, every named test matches an open `flaky` issue, and its open, ready pull request had no known-flake retry in the last 24 hours.
Before posting the command it logs the request on each matching flaky issue, with the run, the pull request and the failing tests.
Each attributed dequeue also adds `train-priority` if it is missing from the still-open flaky issue and records the queue draft and CI run there once.
A held or already queued pull request cannot get an automatic retry.
The owner is told when the failure is unexplained, the retry was already used, or the queue command could not be confirmed.
A role that could not be told is named (`could not tell <role>`), fails the pass and is told again on the next pass.
The product receives the factory's delivery acknowledgements before it advances the red report state.
The factory owns recipient selection and the live-session check.
The members are those the collector read from the draft's commits while it was open (the factory state).
For a draft no pass read then, the hook asks the factory, which verifies the checked members from GitHub: the draft is Mergify's closed queue draft, and each pull request its title names is open with its present head among the draft's commits.
A writing pass records them on `train:qN` as `collector:red-report`, since this rule, unlike the collector's, does not account for every commit.
When GitHub does not answer (a server error, a timeout, a rate limit or a refused login), the product's hook asks again on later passes for up to 30 minutes.
When the members cannot be verified (another 4xx, an unreadable answer or a failed rule), the notice names no pull request.
Mergify titles a batch draft `merge queue: checking #1 + #2 + #3 together on main (...)`, and `namedByTitle` reads its members from that form as well as from a draft of one.
A `dequeue` notice for a batch draft may carry `batch`, the draft's other checked members: 1 to 127 positive IDs, each once, never the member, and only with a named member.
A malformed `batch` refuses the whole notice, as any malformed field does; one that names a pull request the factory did not record as checked by the draft (a partner Mergify landed before a late verification) is dropped, and the owner gets the plain message.
With it, the owner's message says Mergify dequeued the member after splitting the batch, names the others, and says it was not tested alone.
The queue-run counter (`queue-runs.json`) records how many pull requests each failed queue draft checked (`checked`, from the run's title), and the status line counts the root failures of batch drafts.
`mergify-red.json` remembers the drafts done and told, each reserved immediate retry for 24 hours, and the latest known-flake dequeue of each affected pull request while it waits for a fix.
For post-fix recovery, the full title of an explicitly named light or dark test variant can also identify its counterpart in the same spec.
When every matched flaky issue closes as completed, the factory requests a new queue entry once if the pull request is still open, ready and unheld against the default branch, with green Review gates from the configured App on its recorded head.
It skips a pull request that already has a new queue entry or a newer dequeue.
The factory posts the reason, reserves the queue command on disk before sending it, and tells the owner whether GitHub confirmed the command.
A pass reads each pending flaky issue once, however many pull requests are waiting for it.
`mergify-landed.off` stops its writes too.

While Mergify still holds an open red draft, `crewmill landed --write` can retry a draft checking exactly one pull request, including one stacked on earlier drafts.
Only a completed run whose root failures all lost their runners qualifies.
Any test failure, timeout, missing verdict or unreadable job leaves Mergify in charge.
Removing a member restarts checks for its batch partners, so drafts checking several members wait for the usual failure resolution.
A bare dequeue preserves the head and its reviews, but rejoining gives the member a new place within its priority.
The factory verifies the head, holds and Review gates both before removal and before admission.
It records each command in `queue-requeue.json` before posting, waits for the matching queue entry to leave, and checks for a new entry after posting.
A successful retry logs one line and the factory skips its own drop in both notice passes.
If it cannot confirm recovery within five minutes it tells the owner or the lead.
If you set `mergify-landed.off` after removal, check the pull request yourself because the switch pauses both re-entry and warnings until you remove it.
Only runner loss can spend a second retry at the same head within 24 hours.
A third loss goes to the lead once, and `mergify-landed.off` stops recovery.

When a project declares `ops.testAreas`, `crewmill landed` also checks recently closed stacked queue drafts (`scripts/factory/queue-requeue.ts`, `requeue:` lines).
If a stacked draft (two or more bot-merged member pull requests on its first-parent spine) failed only on test failures with readable job logs and no check-level failure, timeout or lost runner, every failing test maps through `ops.testAreas` to areas touched by another member of the draft, and a dequeued checked member touches none of those areas, has no unmapped changed path outside declared `ignorePaths` and has green Review gates on the tested head with no later draft checking it, the factory posts one explanatory comment (naming the failing tests, areas, mapped member and run, with `<!-- factory-area-requeue #D -->` and `<!-- factory-area-requeue-head <sha> -->` markers) and submits `@mergifyio requeue` once for that head.
Every failed step in a failed non-roll-up job must start with a prefix declared in `mainHealth.testSteps`, including when that job has just one failed step, and `mainHealth.checkSteps` failures always prevent requeue.
Include the queue's test-running steps in that reviewed declaration to make those lanes eligible, and keep the prefixes specific to test-running steps.
An absent or empty declaration, or an unlisted failed step, leaves the pull request on the ordinary dequeue path before the factory reads that job's log.
`queue-requeue.json` reserves each `(member, head)` before posting so a second red at the same head stays dequeued, and an absent, failed or incomplete `ops.testAreas` hook, an unmapped failing test, a failing test placed in a `pauseOnly` area, or an unmapped candidate path outside `ignorePaths` (including any unmapped path when `ignorePaths` is omitted and any path matched by a `pauseOnly` area) never requeues.
The member the failures map to is not requeued and keeps the existing dequeue path.
`mergify-landed.off` stops its writes too.

`crewmill landed` also tells the owner of a pull request that left the queue with no red report: a conflict with `main`, a changed base, a removal by hand (`scripts/factory/mergify-left.ts`, `dropped:` lines).
It reads the comments of each open pull request the collector saw with the `dequeued` label, and takes the state, the time and the reason from the data block of Mergify's latest status comment.
The owning roles are told once per drop; the lead is told instead when no role is named or an owner cannot be reached.
Nothing is told while Mergify's latest entry is queued or merged, or for a drop more than an hour old.
A drop for failed checks is left to the red report, and told only when none has commented on the pull request 20 minutes after it left.
A pull request that keeps the label is read again every 10 minutes, so a second drop between two collects is not lost.
`mergify-left.json` remembers the drops handled, and `mergify-landed.off` stops its notices too.
The watch line of a red queue draft points at the pull request's Mergify state.
The dashboard shows a pull request by GitHub's own draft flag, not by the state it first showed (a pull request marked ready for Mergify keeps `draft` as that state): a ticket is badged `draft`, or `ready` (marked ready, not queued), or `queued` (Mergify's `queued` label).
A pull request checked in a queue draft rides that draft's own ticket (`Queue #N`), and a merged one is a landing (`#N`).
The truth page compares the draft flag and the `queued` label with those badges.

## The desk's report (`crewmill status`)

`crewmill status` answers "how are things going" for the owner's desk and the owner, in at most 60 lines of plain text (`scripts/factory/status.ts`): the live claims and their pull requests, the open pull requests by where they stand (waiting for G5, approved, in the merge queue, draft) and the queue drafts, what landed on `main` in the last 24 hours by owning role, what is blocked or red, this repository's pull requests as the merge job last judged them, open incidents and asks with the watch's state lines, the sessions and any closed session Paseo still lists 15 minutes after it closed (with the claim it holds, if any), capacity (`crewmill capacity`) and today's cost from the cost snapshots.
When the report would be longer, its longest lists shorten in their own place and count what they left out; no section and no line outside a list is dropped.
Status lists the open bugs and flakes without a configured builder label so the team can triage their ownership.
Its `No seat can start` line lists each open backlog issue that no builder seat can ever start, with the reason: its role label is retired (`retiredRoles` in the project config), no builder seat serves it (the report-only roles, bugs and flakes anyone may take excepted), or it needs a capability no builder slot has.
Known states (a hold, a block, a deferral, a live claim, a landed fix, a bundle's member) are not listed there.
Its `Dispatch never starts` line lists every other open issue that fresh dispatch skips for a cause that lasts until someone acts, with the reason dispatch itself names (`neverStarts` in `task-runner.ts`, read from the same `claimProblem` the dispatcher filters on).
Those causes are a landing that completes the issue or its plan task while it stays open for 30 minutes or more (whatever its role label), no builder role label, a bundle problem, a bundle member left open after its landing, an open member of a bundle closed as completed, a plan dependency that is not in the plan or whose issues are all closed while it is not done, an issue it waits for that closed without completing, no wave label while `task.startWaves` lists waves, and no builder slot that can take it.
An issue held on purpose (a hold, a block, a deferral, an owner ask, a lead handoff, a dependency wait), one that is claimed or under way, one waiting for an open dependency, one in a wave `task.startWaves` leaves out, a report-only role's issue, and a main-red or train-priority one (the urgent list below) are not listed, nor one the `No seat can start` line already names.
The watch says each one to the lead once for each issue and cause, as `issue-never-starts issue:<N> <cause> 0` with the decision that cause asks for.
When `task.startWaves` is configured, the `Task start wave hold` line counts open backlog issues in each held wave and shows the count without a wave label, when present.
The count excludes pull request takeovers and, with a non-empty list, main-red and train-priority issues.
The counts describe the open backlog in those waves, including issues that may already be claimed or blocked for another reason.
It reads only local state (the folded log the collectors keep current, the merge job's `factory-merge.json`, the capacity and cost files): it makes no GitHub request and sends no message.
Where the merge job lands the product's own pull requests (a project that is the factory repository), an approved pull request that is not queued shows the merge job's own reason from its last pass for that exact head (`mergeJobReason`): the first requirement it found unmet, such as a gate, `Factory CI result`, the contract runs and their place in the contract order, a conflict or the hold label.
The collector's blockers read only GitHub's checks, so without that line, for another project, or while the merge job has not yet judged the head, the line names those instead (`missing passing review gate`, `conflict with main` and the like).
Its first line says how fresh that state is, and names any stale collector.
Its `refused carries` line names each open pull request whose approval of an earlier head did not carry to its head, with the reason, until that reviewer approves the head itself.

#### Counting carried and refused heads

The GitHub collector reads the gate's carry check with the Review gates check and keeps its decision as the pull request's `review_carry` field: `{ head, g5?, g6? }`, each `{ from, carried: true }` or `{ from, carried: false, code, file? }`.
Every head it first appears on, and every change of it on a head, is one `set` event in `events.jsonl`, so a report counts carried and refused heads from the log: `grep '"review_carry":{' events.jsonl`, one distinct `head` per pull request and head.
A failed read keeps the head's known decision rather than logging it gone and back; a new head without a decision sets the field to null.
The field differs from `reviewCarry`, which only a passing Review gates check gives.
For a failing Review gates check, the request can skip one reviewer when the same App publishes a newer neutral `carryName` decision for that PR and head.
Publish the decision after Review gates, including on a rerun, since a lower check ID or earlier completion makes the decision stale.
Without a separate check the judge can put the [versioned carry line](../../docs/guides/project-file.md#reusing-an-approval) alone in the check's `output.text`, as the factory does.
The request ignores failure summaries and asks again on missing or conflicting evidence.
The merge job judges approvals independently.

The desk is eligible for one restart per UTC day after at least 30 minutes idle.
By default the daily restart starts Claude Opus in `auto` mode; when a project overrides the desk role's `modelRoutes`, the daily restart picks from those routes through the headroom router and waits if none is available or has room.
The recycle job leaves it in place during an active turn, an open ask the desk is handling, or a landing or deploy.
Its successor reads the current part of the private `handover/lead.md` and starts with the status report and open owner decisions.
Messages routed to the desk by the factory include owner decisions opened since its last turn.

The owner can answer routine decisions in the desk session or with a passkey on the tailnet dashboard.
Production changes also accept an individual passkey answer on the tailnet dashboard.
All other approval classes require the desk session.
The factory sends the resolution and optional note to the live session that opened the ask and tells the desk.
The dashboard labels answers recorded by the desk as relayed and unverified.

## Setup steps (`crewmill setup`) and the doctor (`crewmill doctor`)

### Checking an existing review publisher

Before considering registration, run `crewmill doctor --publisher <owner/repo> <passing-sha> <failing-sha>` against the factory repository.
Supply full commit IDs from two disposable pull request heads, one approved and one refused by Review gates.
Use fresh probes after any change to the installation or workflow.
The doctor reads GitHub without opening pull requests or changing settings.
It checks the default branch's project, workflow and Mergify pins, the environment variable and key metadata, and the publishing App's ID, slug and permissions on both heads.
It applies the merge job's protection checks to that branch and the key's environment, checks that only the publish job names the environment and rejects symlinks in all three configuration files.
The App must have no event subscriptions.
It looks through all verdicts on each head because an approval often supersedes a refusal.
Both observations must come from the last day and follow the latest key and ID updates.
If verification fails, inspect the App installation, environment and pins manually and repeat with fresh heads after repair.
Check for a partially registered App before considering first installation.
Only the owner should repair or replace an existing App.

### First Review gates App (owner terminal)

Use a trusted checkout on the owner's machine with a current GitHub CLI signed in to github.com as the organization owner or the personal account that owns the repository.
For a personal repository, check the signed-in account's [installations](https://github.com/settings/installations) and [owned Apps](https://github.com/settings/apps) before registration.
GitHub CLI cannot list personal installations with its standard OAuth token, so the command checks the new App's installation with its own key before upload.
A collaborator with admin access must ask the personal owner to run the procedure.
Use the machine's own browser and disable session recording, shell tracing and debug logging.
Stop for manual inspection if registration, installation, a key, a variable or any pin already exists.
A working publisher passes `crewmill doctor --publisher` on two fresh disposable heads and needs no new registration.

Prepare the repository on protected main with landing disabled.
Require a pull request and the first configured status check pinned to its integration in an active main ruleset with an empty bypass list.
Use one owner for rehearsal.
Keep any existing code owner requirement.
Create an empty review-gates environment with administrator bypass disabled and exactly one deployment branch named main.
Review all workflows that can use this environment and the code they execute at the displayed commit.
Require G6 and G6 risk in main's explicit review policy on the project, queue, publisher, workflows, CODEOWNERS and proof harnesses.
Include non-test sources under `scripts/factory/` and `scripts/train/`, all of `scripts/ci/`, `package.json`, `pnpm-lock.yaml` and `.nvmrc` in that protection.
Repair any listed paths manually before retrying.
Pin the intended unused lowercase App slug in the queue and project, with ID 1 as the unconfigured placeholder, and the publish job as in the Review gates workflow.

1. In the owner terminal run `crewmill doctor --first-app <owner/repo> <passing-sha> <failing-sha>` with distinct 40-character disposable heads.
   Check the owner type, owner and repository IDs, slug, commit, grants and environment writes, then type `register <owner/repo>`.
2. Sign in to github.com as the organization owner or the personal account that owns the repository in a private browser window before opening the link.
   Open the one-use loopback link there within ten minutes and submit the form once.
   Check the owning organization or personal login and unchanged App name before accepting.
   Close the returned tab and use the terminal's App settings link.
3. Leave the generated client secret in place.
   GitHub requires the last client secret to stay, and the command discards its copy immediately.
   The publisher never uses it.
   Stop if you see a second or unrecognized client secret.
   Check that the App is private, webhook inactive, callback list empty and user authorization on installation and device flow unchecked.
   GitHub omits these fields from its App read, so the owner must inspect each in Settings and type `verified <app-id>` only when all are visible and correct.
4. Install with Only select repositories and exactly the approved repository.
   Stop on any OAuth prompt, extra permission or mismatch.
   Type `upload <owner/repo>` after the installation completes.
   The command checks the actual selected repository ID and protections again, passes the in-memory key through stdin to GitHub CLI for local encryption and environment upload, and creates the App ID variable.
5. Submit the printed numeric App ID as the sole pin change by protected pull request.
   Run both probes after that lands, then type `verify`.
   Require both conclusions from the pinned source, project, workflow and queue pins and main and environment protections before enabling landing separately.

Close the private window and terminal after a stop.
Keep all links, codes, key material and generated secrets out of logs, shell arguments, tickets and chat.
Only nonsecret attempt and upload markers live under `~/.local/state/crewmill/publisher/` keyed by repository ID.
After interruption inspect the App settings, installations and environment key metadata before doing anything else.
Leave the generated client secret in place and stop if a second or unrecognized client secret appears.
If no environment key exists, remove the unused App and installation.
Only after confirmed removal of an unused registration may the owner remove its local registration marker and explicitly start over.
If the key exists, preserve it, finish any missing ID variable and pins manually and run `crewmill doctor --publisher <owner/repo> <passing-sha> <failing-sha>` with fresh runs.
For trial cleanup disable Actions, remove the environment and installation, delete the disposable App and repository and confirm their absence in the owning account’s settings.

### Setup steps

Setup is a fixed, ordered list of steps in `setup/steps.ts` (the plan in `docs/plans/easy-setup-and-runtimes.md`, "The setup").
Each step is one module with `detect`, `questions`, `plan`, `apply` and `verify` (`setup/step.ts`).
`detect`, `plan` and `verify` change nothing: the engine gives them a `perform` that refuses every change, and a runner that runs `gh`, `git`, `launchctl`, `systemctl`, `loginctl`, `security`, `paseo`, `claude`, `codex` and `brew` only in forms that read (`readsOnly` in `setup/changes.ts`), so no probe can change GitHub, the refs every worktree shares, launchd, the keychain, Homebrew or provider state.
Any other program runs there only to print its version, unless `readsOnly` names it as one that only reports, and git runs without its optional locks.
`gh api graphql` runs there only with a query that is one of the GitHub merge queue engine's read documents, byte for byte (`GRAPHQL_READS`: `PULL_QUERY` and `QUEUE_QUERY` in `merge-queue/github.ts`), and integer `-F` variables, so no mutation gets through.
The one write outside that runner is the `state` step's `git fetch` of the factory checkout's `origin/main`, which it makes to read the owner keys from the true remote, as the doctor always has; the `accounts` step also reads `.factory/project.yml` through `ownProjectRevision`/`loadProjectSnapshot` (read-only git commands).
A step's every effect is a typed `Change` record that `plan` returns: a GitHub API call with its method, path and body, a file with its content, a file committed to a repository branch (`repo-file`, which names the blob it replaces, so a file changed since the preview is never overwritten), a launchd agent with its property list, a command with its arguments (optionally marked `requireYes`, which runs only when `--yes` is passed), or a `manual` change a person makes.
The preview prints each record exactly (a file as a diff against what is there now), and `apply` makes a change only through `context.perform`, which takes each planned record once and refuses any other; a step that makes fewer than it planned also stops the run.
After its changes the step detects afresh and must plan nothing more, then `verify` checks that its outcome holds.
A step that waits during `apply` (for a queue to empty, or a pull request's checks) prints what it waits for through `context.progress`.

The registered steps run in this order:
`prerequisites` checks the system (macOS, or Linux whose systemd user manager answers, found at `/run/user/<uid>` when XDG_RUNTIME_DIR is unset), Git, the Node version in `.nvmrc`, pnpm (asked from the factory checkout, whose `package.json` pins the version Corepack runs), Python 3 and `gh` (with its login and scopes), reporting each missing tool's install command and running install commands only with `--yes`;
`hosts` checks the remote runner accounts, previews each needed installation and the relay job for approval and verifies the result (see "Remote hosts" below).
With no hosts it reports that in a single line and moves on without a change, question or approval.
`runtime` detects Paseo and its daemon alongside the `claude`, `codex`, `agy` and `gemini` CLIs, their login status, whether the standalone adapter knows their version and whether it refuses to run one on this Mac, offers only runtimes usable on this Mac (suggesting Paseo when its daemon is running), records `runtime` in `installation-settings.json` in the installation home, and, when Paseo runs the sessions, warns which of the operator's own MCP servers they would load ("Paseo and the operator's MCP servers" below);
`project` names the repository and reports what GitHub says about it;
`project-file` leaves an existing project file alone, or writes a starter one and opens the onboarding pull request;
`installation` makes the installation with `install.sh` once the project file is on the default branch;
`accounts` detects the active runtime's provider accounts and quota readings, asks for a routing preset or custom provider assignment, previews the routing patch and applies it through `crewmill config apply`;
`github-settings` reconciles labels, merge methods, the default branch ruleset, repository variables and a public repository's fork pull request approval;
`merge-queue` suggests a merge queue engine from the last 14 days and sets it up;
`lead` seats the lead and initializes the private seat state;
`first-work` lists the open task issues, or prints the issue template when there are none;
`jobs` installs the installation's jobs (launchd agents on macOS, systemd user units on Linux) from the preset;
`state` holds the checks the doctor made before setup had steps;
`verify` reads the task runner's first dry pass and switches the task runner on after a yes.
The order follows what each step needs: `install.sh` reads the project file from the default branch, so `installation` follows `project-file`; `accounts` and the later steps load the project from the installation's product checkout, so they follow `installation`; and launchd starts the task runner's first pass as `jobs` loads it, so `jobs` follows `lead` and `first-work`, whose seat state and issues that pass reads.

A first install runs from a clone of the factory (`scripts/setup.sh`, which checks Git, Node and pnpm, installs the pinned dependencies from inside the clone and runs `factory.ts setup`), where no product checkout exists yet.
Factory CI's `Setup on Linux` job runs that first install's plan on Ubuntu with a real systemd, and fails on any macOS-only command or path it reaches; then a new user applies the `installation` step from their home folder with Corepack's pnpm, and the collect job installs the next release ([Factory CI](../../docs/contributing/ci.md#what-ci-runs)).
The project settings are named once, when the process starts (`project-bootstrap.ts`), so `crewmill setup` and `crewmill doctor` with no `FACTORY_PRODUCT_DIR` and no product checkout run themselves again with `FACTORY_HOME` (the default home, or `~/.local/share/crewmill-<name>` for `FACTORY_INSTALLATION=<name>`) and `FACTORY_PRODUCT_DIR=<home>/product`, as the installed commands set them (`firstInstallEnv` in `setup/cli.ts`).

`crewmill setup` runs each step in turn and stops at the first failure with the fix to apply.
Everything it and the doctor print, the plan JSON included, has each character a terminal acts on rather than shows (C0 and C1 controls but tab, the line separators and the bidirectional overrides) written as a `\u` escape (`printable.ts`), since detections and previews hold text a repository's collaborators choose.
A run that may change something holds `setup.lock` in the installation home, so a second one stops at once instead of overwriting the first one's answers.
It asks before a step's changes unless `--yes` is given, and without a terminal it needs `--yes`.
`--dry-run` prints every step's detection and preview and changes nothing, the setup state included; `--plan --json` prints the same as JSON, with each question's suggestion and reason, for the lead.
The dashboard's setup page shows the same plan, read on demand ([The setup page](dashboard/README.md#the-setup-page)).
The JSON's format is version 1 of `setup/plan.schema.json` (tested against every registered step's real output): `version`, `caller` (`owner`, `lead` or `session`), the known non-secret `answers`, and per step its `detected` lines and facts, every question with `open`, the `changes` and their `previews` (both `null` while a question is open), the `digest` of those changes (`null` while a question is open or nothing is to change) and `approval`.
`--only <step>` runs one step, and `<owner/repo>` answers the `repo` question.
`--answers <file>` is a YAML mapping keyed by question ID, and a run with one stops at the first question it does not answer, naming its ID.
Each answer a person gives is written at once to `setup-state.json` in the installation home (mode 0600), with the steps that completed, so a run stopped half way resumes and asks nothing it already asked.
Setup keeps one repository's answers and completed steps at a time, sharing only the optional job list (`jobs`) across the installation.
When a save replaces the repository snapshot, setup moves its `answers.jobs` to `installationJobs` in the same version 1 file.
Setup and doctor read either location, including an empty list.
An interactive selection or a verified jobs step with an explicit list replaces the saved choice.
When an older snapshot names no repository and a repository is selected, setup and doctor in a shared project home warn you to run setup again before reusing repository answers.
Read-only doctor in a single project still checks legacy choices such as the merge queue.
Doctor keeps checking installation-wide jobs across project homes while their answers are on disk.
If a previous setup already discarded the list, select the optional jobs again with `crewmill setup --only jobs`.
An explicit repository selects the run, otherwise setup and doctor check the product checkout before reading saved answers.
Changing repositories starts fresh at the next save, while the installation keeps every approval record.
Before the clone exists, setup can resume at the same product path or with the same explicit repository.
A question marked `remember: false` is an approval: its answer counts only in the run that gives it, from the prompt, the answers file or the command line, and is never written to or read from the setup state.
After a person answers a question, the step detects again before it plans, so an answer that names something on disk (the `installation` step's `checkout`) is planned from what is there.
A question marked `secret` is asked at a hidden prompt only: it is never read from an answers file and never written to the setup state, and the state writer refuses one.
A change never holds a secret's value, since its preview prints every field: the engine refuses a planned change that does before it prints anything.

A step whose changes touch GitHub repository settings, install or switch the installation's jobs, or start paid sessions is an approval step: it sets `approval` to the reason (`installation`, `github-settings`, `merge-queue`, `lead`, `jobs` and `verify` today), and any step that plans a `launchd` change is one too (`setup/approval.ts`).
Its preview prints the plan's digest (the first 16 hex digits of the SHA-256 of its change records as JSON), and the plan JSON gives it as `approval.digest` with `required` true from a session.
The caller is the owner's shell when the environment has no `PASEO_AGENT_ID` and no `FACTORY_AGENT_ROLE`, the lead when it is the roster's lead with `FACTORY_AGENT_ROLE=lead`, and otherwise another session.
From the owner's shell an approval step applies as any other step.
From the lead session it makes its changes only with `--approve <step>=<digest> --owner-words <words>` naming exactly the plan it now has: the run appends `{step, digest, words, at, by}` to `approvals` in `setup-state.json` before the step's first change and sets `appliedAt` once its apply ends, so an approval is used once; a missing digest stops the run with exit 2 and a different one with exit 3, before any of the step's changes, naming the digest to approve.
The owner can say yes on the dashboard's setup page instead (`dashboard/src/setup-apply.ts`): Apply signs a passkey challenge over the project, the step and its plan `digest`, and runs `crewmill setup <owner/repo> --only <step> --yes --approve <step>=<digest> --owner-passkey -` with the proof on standard input.
That run, from any caller, checks the proof before any step runs (made on the dashboard's configured origin with a key registered on factory origin/main, over that project, step and digest, not expired, its nonce not in any earlier approval), stops with exit 3 when the step now plans another digest, and appends `{step, digest, passkey, at, by: "owner:<device>"}` to `approvals`, where `passkey` keeps the device, the key's fingerprint, the challenge's parameters and the WebAuthn assertion; it works the same for a step that needs no approval.
Any other session is refused an approval step's changes and may not record an approval; `--dry-run`, `--plan --json`, steps that plan no change and `crewmill doctor` need no approval.
The lead's prompt points to `docs/notes/setup.md`, which says how to run setup in conversation.

`crewmill doctor` runs every step's `detect` and `verify` and nothing else.
The doctor's recovery checks also inspect project sessions and finished worktrees.
Use `crewmill doctor --dry-run` for a preview and `crewmill doctor --fix` to approve each repair.
A lead or owner can resume a closed builder holding open work or an active reviewer whose pull request is still open at the requested head when the session last ran before the local daemon started.
After 30 minutes without activity (turn output on standalone, runtime activity on Paseo), the first repair asks the session for progress.
After another 10 minutes of silence a later pass offers to interrupt that turn and continue in the same session from its handover.
A fresh preview checks work and progress again, and each repair rechecks immediately before sending.
For an unused worktree with only untracked files and an exact merged pull request head, the owner can approve saving the files under `kept-changes/` in the installation and archiving the workspace.
The sweep's session, age, path and open-file guards still apply.
A tracked, staged or ignored change, an unconfirmed merge or changed contents keep the worktree for inspection.

#### The watch job's repairs (`crewmill doctor --auto`)

The watch job (`watch/tick.sh`) runs the doctor's lead-safe repairs by itself, after its sends, at most once every 10 minutes (`auto-repairs.ts`).
The switch is `watch.repairs` in `.factory/project.yml` or `watchRepairs` in `crewmill config apply`: `off`, `dry` or `on`, and `dry` when neither sets it.
A pass verifies only the checks that declare lead-safe repairs: the `state` step's work items, behind its event log replay against origin/main's owner passkeys (read from the installed app's `origin/main`, which `update.sh` fetches, with no fetch of its own), and the `recovery` step's sessions.
It leaves out the checkout, runner exposure and worktree checks, which have no lead-safe repair.
`dry` appends each repair it would make to `repairs.log` in the project home, once while the same repair stays found, and changes nothing else.
`on` applies each one as an approved `crewmill doctor --fix` would, through the same writer gate, under `setup.lock`, and records it in the event log as `Applied doctor repair` with caller `watch` (`lead` when the seated lead runs the pass); it logs each one and sends the lead one `WATCH:` message a pass that lists them.
A pass that finds `setup.lock` held applies nothing and says so in the log, and a repair whose own lock another job holds (the recycle job's `recycle.lock`, which the session repairs take without waiting) is logged as deferred and counts as no failure; either way the pass runs again on the next tick, not after its interval.
An owner-only repair never runs from the pass: it is logged as left for the owner.
A check whose own code could not run is logged once while it lasts (an event log replay that failed, so that no work item was checked, among them), and a failure with no repair is left to the watch routes and `crewmill doctor`, as before.
A repair that fails on two passes in a row is escalated to the lead (`escalate.ts`, key `doctor-repair:<hash>`), and again every four hours while it keeps failing.
A repair that made its change but whose event record failed counts as a failed repair, not a deferred one.
One pass of a project runs at a time, under `auto-repairs.lock` in the project home: a pass that finds it held does nothing and runs on the next tick.
A lead notice or escalation that fails is logged, and the pass still writes its log and record.
`repairs.log` keeps its last 2,000 lines once it passes 1 MB, rewritten whole, withholds text that looks like a secret, and the pass's lines also go to `watch.log`.
The pass refuses to run inside a session other than the seated lead.

The `project` step names the repository the installation sets up (the `repo` answer, else the product checkout's project file, else it asks) and reports what GitHub says about it: its default branch and head, the account's permission, the owner's kind and the visibility; it fails when the repository is archived, the account cannot push to it or the default branch has no commits, and it changes nothing (cloning and registering stay with `crewmill onboard`).
The `project-file` step leaves a repository that has `.factory/project.yml` on its default branch alone and loads that file as startup does (`setup/github-read.ts` `checkProjectText` with unknown fields ignored, and named; a link or anything but a regular file is refused, as startup refuses one).
The starter file it writes, and the file of an open onboarding pull request, are checked strictly, as `crewmill init` checks one: a field this factory does not know fails.
Otherwise it reads the CI workflows, the check names of the newest recent pull request that has any from the repository's own workflow files (else of the default branch's head; checks of workflows GitHub runs itself, under `dynamic/`, are not CI), the `role:` labels and the agent rules, asks `preset`, `builderRoles` and `queueChecks` with those as suggestions, and writes a starter project file from them deterministically: no agent session.
It creates the `factory/onboard` branch, commits the file (and a starter `AGENTS.md` and `docs/agents/README.md` where the repository has none; rules already in `CLAUDE.md` become `task.rules`) through the contents API as `repo-file` changes, previewed as diffs, and opens the onboarding pull request; the file is checked before anything is previewed.
A branch left by a stopped run is reused and only what it lacks is written, a branch that changes any file the step would not write (an agent rules file the default branch already has among them) is left alone, and while the onboarding pull request is open the step writes nothing and fails its `onboarding pull request` check with the link to merge.
The `custom` preset stays the agent-assisted `crewmill init`, as a manual change.
The `installation` step detects the installation's home, app, product checkout, `crewmill` command and collect job, and the project file on the default branch.
Until that file is there it plans nothing and fails with the onboarding pull request to merge.
On a Mac with no installation it asks `checkout`, where the project's own checkout goes (suggesting a folder beside the factory checkout, and refusing one in or above the factory scratch root or the installation home, or the home folder), clones the repository there when it is missing, and runs `FACTORY_PRODUCT_REPO=<checkout> install.sh`.
The installation keeps that checkout as its program root (`crewmill.programRoot`): the program folder and the builders' worktrees live there, and the installation's own `product/` is a separate clone that each update cleans.
An installation that stopped half way (no app, command or loaded collect job) is finished with `install.sh`, and one whose product checkout serves another repository stops the step with the two ways on: `crewmill onboard <repo> --join` or `FACTORY_INSTALLATION=<name> scripts/setup.sh <repo>`.
The `github-settings` step creates the project file's labels, updates the repository's merge method settings, creates or merges the default branch ruleset (required checks, single merge method, no direct push, no force push and no deletion) without removing existing rules, and sets the repository variables; on a public repository it also sets the fork pull request approval to `all_external_contributors`, which the `state` step's runner exposure check requires; it makes read-only GitHub API calls during `detect` and `verify`, requires admin permission on the product repository (reporting a failed `admin permission` check when run by an account without it), and stops on any ruleset conflict naming the rule to resolve.
The `merge-queue` step (`setup/steps/merge-queue.ts`, reading in `merge-queue-read.ts` and writing what it plans from `merge-queue-edits.ts`) reads the engine in use (`landing.queue`, else the deprecated block the merge job reads, `factory.mergeQueue` when the factory repository is the product's), the last 14 days of landings with the median minutes of the required checks on up to ten of their heads, and whether GitHub's merge queue is available (only for an organization's public repository, or a private one on GitHub Enterprise Cloud).
It asks `mergeQueue` with a suggestion and its reason: the engine in use while its queue is on; else `none` under two hours of CI a day across landings, since a head behind the base then costs one more CI run at most; else `github` where it is available, and `mergify` where it is not.
A personal account's repository is never offered `github`, and an answers file cannot choose it.
Switching away from a queue that is on freezes admission with the engine's `freezeVariable`, waits for the queue to empty, turns the queue off (the ruleset's merge queue rule, or Mergify's switch variable) and unfreezes, all inside one apply; a freeze that was already on is left on, a freeze the apply set is lifted when a wait gives up (or named, with the variable to delete, when it cannot be), and a switch with no freeze variable and a queue that is not empty does not start.
Then a pull request from `factory/merge-queue-<base head>` names the engine in `landing.queue` (keeping the engine's own settings when it stays the same) and adds what it needs: a `merge_group` trigger in each workflow that runs a required check for `github`, and a starter `.mergify.yml` for `mergify`; while it is open the step writes nothing and fails its check with the link to merge.
Once it has landed, `github` adds the merge queue rule to the default branch ruleset and tests the queue with a pull request from `factory/merge-queue-test-<base head>` that lands only `.github/merge-queue-test.md`, admitted once its checks pass by `merge-queue-admit.ts` as the merge job admits a head (`enqueuePullRequest` at the head it read), so the run ends only when GitHub's queue has landed it.
The merge job recognizes that pull request and leaves it in the queue, frozen or not (`merge-queue/setup-test.ts`; [GitHub's merge queue](../../docs/contributing/landing.md#githubs-merge-queue)), so the test leaves admission as it is.
`mergify` links the app install as a manual change and sets its switch variable only once Mergify has reported a check on one of the repository's pull requests.
`none` changes nothing and verifies that the default branch's rules allow only the project's merge method and require its queue checks.
`verify` also fails on a merge queue rule or Mergify switch left on beside another engine, and while admission is frozen.
The `jobs` step detects the installation's jobs and their switches through the scheduler, suggests all optional jobs for every preset, previews every job label and definition (plist or unit file) each missing job's installer will load, leaves jobs already installed (or with an existing definition on disk) alone, verifies `collect` (installed by `install.sh`), and installs the task runner (`recycle`) in `dry` mode so only the `verify` step switches it `on` (along with `reviews`) after the owner says yes.
The terminal starts with `dashboard`, `cost` and `backup` checked.
Use the arrow keys to move, Space to toggle a job and Enter to accept the selection.
An answers file takes a list such as `jobs: [dashboard, backup]` or `jobs: [none]` to skip all optional jobs.
The `lead` step replaces the manual lead start, `crewmill seat assign lead` and `crewmill seat init`: it plans `crewmill seat init` when `seat-state.json` is missing, keeps a lead the roster names while its session is listed with the project's team label, seats a live session that already runs as the lead with `crewmill seat assign lead` (asking `lead.session` when there are several), and otherwise asks `lead.model` (the desk role's reviewed routes the runtime has an account for, suggesting the `accounts` step's lead account) and plans `crewmill seat launch lead --model <route>`.
With the Paseo runtime it also finds the one Paseo project whose folder is the project's checkout, which the lead and the task runner start their sessions in, unless the project file names one (`product.paseoProjectId`): when none has that folder it plans `paseo project create <checkout>` before the launch, and when several do it starts no lead and fails its `Paseo project` check with how to keep one.
`crewmill seat launch lead --model <route>`, from the owner shell only, starts the lead through the agent runtime as the recycle job's desk restart starts one (a local workspace on the product checkout in the team's Paseo project, the route's entry, and the team, role and phase labels), waits for it to be listed, and writes the roster's Lead row; it keeps a listed lead and refuses beside a live unseated one, without the private seat state, on a route whose account is excluded for the lead, and without a Paseo project or product checkout.
Before the runtime's start it records the launch in `lead-launch.json` in the project home, and clears the record once the lead is seated: Paseo can make a session minutes after a start it did not confirm, so for 10 minutes after a launch (recycle's late-start grace) neither `seat launch` nor the `lead` step starts another, and the late session is seated once it is listed.
A launch after the grace archives the earlier launch's workspace when no listed session runs in it.
The `first-work` step reads the open issues of each builder seat's role label (one query per label); when there are none it prints, with its detection, an issue template built from the project file's labels (its builder roles, its waves as `task.startWaves` allows them, and its task, epic and size labels) and the `gh issue create` line for it.
It changes nothing: goal mode (`firstWork: goal`) is refused until `crewmill goal` exists.
The `state` step holds the checks the doctor made before setup had steps: the product checkout's Git directory and ref, the owner passkeys from `origin/main` (after a `git fetch` of it) replayed against the event log, and the runner exposure of each public repository the installation serves.
The `verify` step reads the task runner's passes from `launchctl print` (its run count and last exit status) and the lines `recycle.log` holds since the agent's property list was written, waiting up to five minutes for a first pass that is still running in a setup run that makes changes (the doctor, `--dry-run` and `--plan --json` report it without waiting, through the context's `checking`).
A loaded agent whose `launchctl print` fails is reported as that failed read; a pass fails when it exits non-zero or when its last line says it gave up (`DOUBT: ... nothing is done this tick`, or the seat state missing), since such a pass exits 0.
After a pass that finished, it asks `taskRunner` (`remember: false`, suggesting no) and plans `recycle/install.sh on` only for a yes.
The doctor prints each step's detection and checks, then `<step>: ok` or `<step>: FAILED (<checks>)`, and exits 1 when any check fails.

To add a step, write its module under `setup/steps/`, put it in its place in `SETUP_STEPS`, and keep its plan the only source of what it changes: the conformance test in `test/setup-engine.test.ts` runs every registered step's plan and apply and fails on a change it did not plan.

## Agent runtimes (`runtime/`)

Every session and workspace read and write goes through `AgentRuntime` (`runtime/runtime.ts`), chosen per installation in `installation-settings.json` in the installation home (`runtime/settings.ts`), defaulting to `paseo` when the file is absent or omits `runtime`.
The factory's rules stay above it: roles, caps, routing, launch labels, duplicate and late-start checks, the cost report and the handover protocol.
A start is data, a `SessionSpec` (role, entry, workspace, labels, environment, prompt, and an optional wait), and a workspace is a `WorkspaceSpec` (a local folder, or a worktree on a new branch off a base); the recycle job builds them with `sessionSpec`, `workspaceSpec` and `taskWorkspaceSpec`, the review runner with `reviewSessionSpec`, and `crewmill init` with `onboardingSpec`.
The Paseo implementation (`runtime/paseo.ts`) is the one module that runs `paseo`: the reads (`ls`, `inspect`, `logs`, `workspace ls`, `usage ls`, `project ls`, `schedule ls`, `provider ls`, `status`), the writes (`run`, `send`, `archive`, `wait`, `workspace create` and `workspace archive`; `resume` is a queued `send`), and the setup probe (`probePaseo`), with the argument lists the factory built before.
Its `start` runs `paseo run` as a top-level session (without the caller's `PASEO_AGENT_ID`), with `--json` before the prompt, and answers the session ID, or none when Paseo took the start without naming it (a late start); `send` and `resume` answer a delivery, and every other failed write is a `RuntimeError` with Paseo's code, output and signal.
`inspect` of a session the runtime does not have fails with reason `not-found` (`sessionNotFound`): Paseo's `AGENT_NOT_FOUND` answer, or the standalone runtime's missing record; a daemon that does not answer (`DAEMON_NOT_RUNNING`, `DAEMON_UNREACHABLE`) or a record that cannot be read is a failed read, not a gone session.
Such a failed read also carries `daemonDown` (the runtime and Paseo's code; `runtimeDaemonDown`), which the jobs read as a tick to skip (below).
`startedAt()` answers when the process that runs the sessions' turns last started: on Paseo, the later of `paseo status --json`'s `startedAt` (the daemon's supervisor) and its worker's start as `ps -o lstart=` prints it (`workerPid`, which `paseo daemon restart` restarts alone and which runs every session as its child), and on the standalone runtime the running supervisor's start from its lock; a start the runtime cannot read is a `RuntimeError`.
A dry run prints the command a write would run through `describe`.
`test/runtime-parity.test.ts` compares each argument list with a copy of the one the factory built before, for every role, and `test/runtime-boundary.test.ts` fails when a module outside `runtime/paseo.ts` runs `paseo`.

Routing skips an entry the runtime cannot start.
When the recycle job (or the review runner) first routes a role in a pass, it reads the runtime's providers (`providers()`; Paseo's `provider ls`) and keeps the reading in `runtime-providers.json` in the installation home (`runtime-providers.ts`).
An entry whose provider the runtime lists as unavailable, or does not list, is a hard rule for the router, with the reason (for example `the paseo runtime cannot start claude: Paseo reports it unavailable`) in the route line, the `route:` event, `crewmill capacity` and the status report's capacity section.
A reading that cannot be taken stands in from the kept one for 30 minutes, and then, or with an empty one, nothing is skipped: the start itself still fails if the runtime refuses it.

A job's tick with the runtime's daemon down, as right after a host restart before the Paseo daemon is back, is a skipped tick.
The review, cost, scratch sweep, workspace sweep and session retention passes are `job` commands (`command-registry.ts`): a `daemonDown` failure that leaves the pass ends it with `DOUBT: the paseo daemon is not running (<code>): nothing is done this tick` and exit 0 (`factory-main.ts`), and the pass reads the runtime before it writes its tick's state.
The recycle pass prints the same line when the Paseo project list fails that way, and the collect job's `paseo` collector reports it as its failure, as for any other.
Any other failure of the runtime fails the tick as before, which the watch raises as `job-failing`.
The watch tells the lead once the daemon stays down (`runtime-down`, `watch-runtime.ts`): its routed job lists the runtime's sessions on every tick and keeps since when it found the daemon down in `watch-runtime-down.json`.
After 15 minutes down it raises `INCIDENT runtime-down runtime:paseo down <minutes>`, which a lead on that runtime cannot take while it is down, so a tick that finds it back after such an outage raises `INCIDENT runtime-down runtime:paseo back <minutes it was down>` for 30 minutes; each is sent once.
A listing that fails for another reason changes nothing and keeps the send marks, and the lead's `crewmill watch --all` reads the record without writing it.

### Questions in builder and reviewer sessions

A builder or reviewer with a decision or a blocker sends `DECISION:` or `BLOCKED:` with `crewmill send lead`.
The lead and sessions started by hand keep the provider defaults.
On every standalone turn including resume, Claude Code adds `AskUserQuestion` to the role's `--disallowed-tools` and Codex takes `-c tools.experimental_request_user_input.enabled=false` to remove both `request_user_input` and `request_user_input_async`.
The minimum versions verified for these controls are Claude Code 2.1.355 and Codex 0.171.0.
An older CLI that ignores a setting may still offer questions, and one that rejects a flag reports its normal launch error.
The doctor warns on Codex versions outside the two checked here (0.171.0 and 0.180.0) because the option is experimental.

Paseo passes session environment variables through to the provider on start and resume.
Paseo 0.23 skips local subscription discovery for executables named `crewmill-claude` and `crewmill-codex`.
Setup places the same question policy under `crewmill-questions/claude` and `crewmill-questions/codex` so the account matches the plain CLI.
Keep this directory off PATH.
Run `crewmill setup --paseo-questions` once from the owner's terminal for that daemon.
It previews each wrapper in the Paseo home and asks before writing it and setting the provider's command in `config.json`.
It leaves custom commands alone.
It recognizes the old shipped commands and keeps both old executables for existing sessions.
Run `paseo daemon reload` and check available windows for both accounts with `paseo usage ls --refresh --json`.
To return either layout to the original provider default, run `crewmill setup --paseo-questions --undo` and confirm each override to remove, then reload.
After reloading Paseo, start a fresh session for seats created before the change.
The wrappers find the CLI on PATH and add the same flags only with both `FACTORY_AGENT_ROLE` and the factory's `CREWMILL_UNATTENDED=1` marker.
The runtime check in `crewmill doctor` warns when the available provider's wrapper is missing, outdated or bypassed.

### Paseo and the operator's MCP servers

A session Paseo starts runs its provider CLI with the operator's own configuration, so it loads every MCP server that configuration names, with the operator's credentials: every builder and reviewer can act on the operator's other accounts and spend their quotas.
The standalone runtime does not: a Claude Code turn runs with `--strict-mcp-config` and a Codex turn with `--ignore-user-config`, so a turn gets only its role's servers.
When Paseo runs the sessions (`runtime` is `paseo`, or not recorded while Paseo is usable), the `runtime` step's verify, and so `crewmill doctor`, prints one `warning:` line for each provider Paseo lists as available whose sessions would load such servers, naming each server by its source; it does not fail the step (`setup/user-mcp-servers.ts`).
It reads server names only, never a server's command, arguments, headers, environment or tokens, and a file it cannot read or parse is reported as unknown, not as one that names no server.

| Provider    | What it reads                                                                                                                                                                                                                                                                                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Claude Code | `mcpServers` in `~/.claude.json` (user scope); the servers of each plugin `enabledPlugins` in `~/.claude/settings.json` turns on, at its user-scope `installPath` in `~/.claude/plugins/installed_plugins.json`; and those of the plugins synced to the signed-in account (`~/.claude/plugins/synced/<organization>_<account>/`). `CLAUDE_CONFIG_DIR` moves all of them. |
| Codex       | `mcp_servers` in `$CODEX_HOME/config.toml` (default `~/.codex`), less those with `enabled = false`, and the servers of each `[plugins."<name>@<marketplace>"]` not set `enabled = false`, from every cached version under `$CODEX_HOME/plugins/cache/<marketplace>/<name>/`.                                                                                             |

- A plugin's servers are its `.mcp.json` (a `mcpServers` object, or the servers themselves) and what its manifest (`.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`) names under `mcpServers`: an object, a path to such a file, or a list of either.
- An enabled plugin whose files are not installed where the configuration says is reported as unknown, since its servers cannot be read.
- The CLI's configuration is found as Paseo's own settings for the provider set it (the `HOME`, `CLAUDE_CONFIG_DIR` or `CODEX_HOME` in `agents.providers.<provider>.env` of `config.json` in the daemon's home, which `paseo status --json` names), else as the doctor's own environment does.
  The daemon's environment may differ from the doctor's, so a variable set only in the doctor's shell may not reach Paseo's sessions.
- A custom Paseo provider whose `extends` chain reaches `claude` or `codex` runs that CLI, so it gets that CLI's line under its own name, each entry's `env` over its base's; a chain that loops or names no provider, or any provider without a reader while Paseo's settings cannot be read, is reported as unknown, and a provider that runs another CLI gets no line.
- The doctor reads this machine's files, so for a Paseo daemon on another host (one `paseo status` reaches but does not run here) the lines describe this machine, not the host that runs the sessions.
- A plugin manifest's `mcpServers` path that leads outside the plugin's folder is reported as unknown rather than read.
- Claude Code also loads the claude.ai connectors of the signed-in account, which no local file lists, and the doctor reads no Antigravity or other provider here: the `agy` line above it reports Antigravity's own servers.

To run without them, use one of these:

- Run on the standalone runtime (answer `standalone` to the `runtime` step, or record it in `installation-settings.json`).
- Remove the servers from the operator's configuration (`claude mcp remove --scope user <name>`, `claude plugin disable <plugin>`, `codex mcp remove <name>`, or `enabled = false` in `config.toml`).
- Give the Paseo provider an environment that points its CLI at a configuration folder with no user servers, signed in on its own: `CLAUDE_CONFIG_DIR` for Claude Code or `CODEX_HOME` for Codex in `agents.providers.<provider>.env` of Paseo's `config.json`; the doctor then reads that folder.
  Paseo's settings schema takes an `env` for a provider entry, but this was not rehearsed on a running daemon, so check the warning is gone and a session's own server list after the change.

### The standalone runtime (`runtime/standalone/`)

The standalone runtime runs provider CLIs directly, one adapter per CLI (`adapters.ts`): Claude Code (`claude.ts`), Codex (`codex.ts`), Antigravity's `agy` (`antigravity.ts`), which runs the factory's Gemini entries and its Antigravity Claude ones, and Google's Gemini CLI `gemini` (`gemini.ts`), which runs `gemini` entries on its own account; `createStandaloneRuntime` builds it on an installation home.
`createRuntime` chooses it for every job on an installation set to `standalone`, and no job then runs `paseo`: reviews, builders, the lead and its standing seats, messages, the collectors and the cost tick all read and write the runtime's records.
Everything it knows is in the installation home:

| Path                                 | What it holds                                                                                                                                                                                                                                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sessions/<id>.json`                 | The session record: role, labels, entry, folder, environment, the provider's session ID and whether the CLI has recorded it, status (`starting`, `running`, `idle`, `failed`, `archived`), cost, tokens by day and model, the last quota reading, the running turn and the last one. |
| `sessions/<id>.log`                  | One line per event: messages delivered, turns started and ended with their outcome and cost, the assistant's text, signals sent, workspaces removed or kept.                                                                                                                         |
| `sessions/<id>/inbox/`               | Messages waiting for the next turn, one file each.                                                                                                                                                                                                                                   |
| `sessions/<id>/turns/<n>/`           | A turn's messages, its prompt (`prompt.txt`, and `input.txt` when the CLI takes it framed), the CLI's JSON output and standard error, and a file of the CLI's own (Codex's `last-message.txt`, Antigravity's `cli.log`).                                                             |
| `sessions/<id>/mcp.json`             | The role's MCP servers for Claude Code.                                                                                                                                                                                                                                              |
| `workspaces/<id>.json`, `worktrees/` | Workspaces: a local folder, or a worktree added with `git worktree add -b <branch>` in `worktrees/<slug>`.                                                                                                                                                                           |
| `runtime-roles.json`                 | Each role's MCP servers, allowed and denied tools and turn limit (`turnMinutes`, default 240), a `default` entry, and `maxTurns` (default 4).                                                                                                                                        |

- `start` writes the record and the first prompt, in an open workspace, a folder, or a new local workspace on a folder, and with `waitSeconds` waits for the first turn to end; `send` adds a message with `queue` (the default), `steer` or `interrupt`; `resume` queues its prompt and clears `failed` and `held`; `wait` returns once no turn runs, starts or waits (an archived or held session counts as done), and fails at its timeout; `describe` names a write for a dry run.
- The supervisor (`supervisor.ts`, run by `supervisor-main.ts`) starts a turn when a session has waiting messages and no turn runs, with `steer` and `interrupt` messages first, up to `maxTurns` turns at once, giving a free slot to the session whose oldest message has waited longest.
  An interactive session (`SessionSpec.interactive`, the lead the owner talks to) goes first and starts its turn even when `maxTurns` are running, so a reply never waits behind builders' turns; its turn still counts against the cap for the others.
- A Claude Code turn is `claude -p --output-format stream-json --verbose` with `--session-id` on the first turn and `--resume` after it, the entry's `--model`, `--effort` and `--permission-mode`, `--strict-mcp-config --mcp-config <mcp.json>`, the role's `--allowed-tools` and `--disallowed-tools`, and the prompt on standard input.
- A Codex turn is `codex exec --json --ignore-user-config --skip-git-repo-check` on the first turn and `codex exec resume --json ... <thread>` after it, with the entry's `-m` and `-c model_reasoning_effort`, the role's MCP servers as one `-c mcp_servers={...}` table, `-o <turn>/last-message.txt`, and the prompt on standard input (`-`); `--ignore-user-config` leaves out the operator's `config.toml` and its servers, and the login stays in `CODEX_HOME`.
- An Antigravity turn is `agy --no-server --input-format stream-json --output-format stream-json -p=` with `--conversation <id>` after the first turn, the entry's `--model` and `--effort`, `--log-file <turn>/cli.log`, and the prompt as one stream-json `user` message on standard input; `--no-server` keeps the turn in its own process instead of a shared CLI server.
- A Gemini CLI turn has `--session-id` on its first turn and `--resume` after it, the entry's model and approval mode, `--policy <turn>` to mark its process, and the prompt on standard input.
  The CLI reads the role's private settings at `sessions/<id>/gemini-home/.gemini/settings.json`.
  The detached filter removes this owner-only file on normal exit.
  A forced kill can leave the file until the next launch or local archive.
  Archive removes the local CLI home.
  The CLI takes no effort per turn, so a `gemini` entry names `high` (its models' own default) or none.
- Codex and Antigravity take no session ID up front: the record's provider session ID is empty until the first turn's output names it (`thread.started`, `init`), and a turn resumes once it is known.
- Every adapter's turn names a file in the session's folder on its command line, which is how the supervisor tells a turn's CLI from a process that took its pid.
- The supervisor makes every spawn, signal, process listing and git call through one turn host (`turn-host.ts`, `TurnHost`), the seam a remote host's runner implements later ([the remote runtime plan](../../docs/plans/remote-runtime.md#the-turn-host-seam)); the installation's own host (`createLocalTurnHost`) is the code above.
  An adapter builds a turn's arguments from the host's paths for the session's folder, its MCP file and the turn's folder (which is inside the session's folder, so a file named in it marks the CLI), and names no path of its own.
  A turn on a remote host gets only the session's `CREWMILL_SESSION_ID`, `CREWMILL_RUNTIME`, `CREWMILL_RELAY_TOKEN`, `FACTORY_AGENT_ROLE` and `FACTORY_SCRATCH` (as the host's own scratch root), and the project's Git author name and email when configured, and nothing of the supervisor's environment (`launchVariables`).
  The runner derives the committer and hook location from its own release and the forwarded identity.

| Entry mode (Paseo's ID) | Claude Code                                                                 | Codex                                                                                 | Antigravity                                          | Gemini CLI                                                               |
| ----------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------ |
| `auto`                  | `--permission-mode auto`                                                    | `-c sandbox_mode="workspace-write" -c approval_policy="never"`                        | `--mode auto`                                        |                                                                          |
| `auto-review`           |                                                                             | as `auto`, with `approval_policy="on-request"` and `approvals_reviewer="auto_review"` |                                                      |                                                                          |
| `full-access`           |                                                                             | `--dangerously-bypass-approvals-and-sandbox`                                          | `--dangerously-skip-permissions`                     |                                                                          |
| others                  | `acceptEdits`, `bypassPermissions`, `default` (`manual`), `dontAsk`, `plan` |                                                                                       | `default` (no flag), `--mode accept-edits` or `plan` | `default`, `autoEdit`, `yolo`, `plan` as `--approval-mode` (`auto_edit`) |

- Antigravity's modes other than `full-access` set the agent's mode, not what a turn may run: in print mode its permission mode stays `request-review` with no one to ask, and a shell command still ran in `default`, `auto`, `accept-edits` and `plan`, so none of them restricts a turn.
- A headless Gemini CLI turn refuses a tool that would ask for approval, so in `default` and `plan` it runs no shell command, and in `autoEdit` it edits files but runs none, unless a policy allows the command.
  Since `--skip-trust` trusts the worktree, the workspace's own Gemini CLI settings and policies (`.gemini/`) apply to the turn and can allow one, so these modes do not restrict a turn in a workspace that allows commands.

- A turn runs in its own process group with its output going straight to files, so a supervisor restart leaves it running and the next supervisor ends it from its output.
- A turn past its role's limit, or with an `interrupt` waiting, gets SIGTERM on its group and on every process below its CLI, then SIGKILL after 10 seconds, for the processes SIGTERM reached too when the CLI itself has exited; the interrupt goes in the next turn.
- A turn that ends without a result (the Mac stopped) hands its messages back to the inbox once, with a note that they may repeat; a turn that fails marks the session `failed` with the CLI's error.
- A turn that took its messages but that no record names (the supervisor stopped in the span around the CLI's spawn, or the record could not be written after it) is settled at the next tick, the first one after a restart included: when a process group leader whose command line names the session's folder still runs, it is adopted as the turn, with the role's time limit from then, so a second CLI never runs beside it; otherwise the messages go back to the inbox in their place, marked as redelivered when the turn's CLI wrote output, and that turn's folder moves aside (`turns/<n>.orphaned-<ms>`).
  Until it is settled, no turn starts for the session, and it stays unsettled while `ps` cannot list the processes or more than one leader names the folder.
- A turn that cannot start (no CLI, no folder, an entry the adapter refuses) puts its messages back in the inbox and holds the session's turns (`held`, status `failed`) until `resume`.
- A Claude Code turn's cost is what the provider session's reported total (`total_cost_usd`, which counts every earlier turn after `--resume`) grew by since the last result, so a turn stopped by a signal is counted in the next turn's cost and nothing twice.
- Codex, Antigravity and the Gemini CLI report tokens, not dollars: a turn's cost is its own usage at the list price in effect on the UTC day the turn ended (`prices.ts`, the Gemini CLI's per model, its thinking counted as output); Antigravity's and the Gemini CLI's stopped turns still report their usage, and a Codex turn stopped by a signal reports none.
- A role gets exactly its own MCP servers: a role with no entry, in an installation with no roles file, gets none, and never the operator's user-scope or plugin servers.
- Antigravity reads MCP servers only from the operator's own configuration (`~/.gemini/config/mcp_config.json` and each plugin's `~/.gemini/config/plugins/<name>/mcp_config.json`), with no flag to replace them for one turn, so while any of those files names a server (or cannot be read) the adapter runs no Antigravity turn: it is not available (routing falls through to the next entry), `start` refuses it, and a session's turns are held with the files and server names as the reason; it also refuses a role with its own `mcpServers` (at `start`, and held at a turn).
- Store a Gemini API key on each turn host as the user running the job.
  On macOS run `security add-generic-password -U -s crewmill-gemini -a gemini -w` and enter the key at the password prompt.
  On Linux run `systemd-ask-password "Gemini API key" | (umask 077 && cat > ~/.crewmill-gemini-key)` and enter the key at the prompt.
  The host reads the key for each Gemini turn and sets `GEMINI_API_KEY` and a dedicated `GEMINI_CLI_HOME` under that session for that CLI.
  A Keychain presence check sees the item metadata only.
  If the turn host cannot read the password, it holds the session until resume.
  The detached Gemini turn filters both streams across supervisor restarts and allows 250 ms for remaining output after CLI exit if a tool keeps its pipes open.
  The host enables the CLI's environment filter for tools and refuses workspace settings that replace this filter.
  A quota refusal marks the Gemini account limited for the normal fallback interval.
- A Gemini CLI turn loads no extension and allows only its role's MCP servers.
  Since workspace settings take precedence over user settings, the runtime prefixes each server name with a random value kept across that session's turns.
  A role without servers passes a fresh, undefined private name as its sole allowed server.
  The runtime refuses administrator files that could supersede these choices.
  A workspace may give `context.fileName` a single Markdown basename.
  It may list MCP names in `mcp.allowed` or `mcp.excluded`, and declare a server with just a literal command and a string argument array.
  The CLI ignores those workspace servers because its command-line filter names only the private role namespace.
  Unverifiable settings, any other field, a dollar sign in a string or a workspace server claiming the private prefix hold the turn.
  The reason identifies the file and setting.
  Startup files such as `.env` or a project command folder also hold a turn (see the standalone runtime note).
  Shell tools can use the relay token and the SSH agent.
  The tool allow list includes `GH_TOKEN` and `GITHUB_TOKEN`, but the CLI still filters values resembling GitHub access tokens before it checks that list.
  Use the relay for authenticated GitHub commands.
  A stdio server keeps the credentials its role sets explicitly and loses inherited session and relay credentials.
- Codex, Antigravity and the Gemini CLI refuse a role with `allowedTools` or `disallowedTools`, which name Claude Code's tools.
- A resumed turn whose CLI says it has no record of the session (Codex's `no rollout found`, Antigravity's `conversation ... not found`, the Gemini CLI's `Invalid session identifier`) forgets the provider session ID, puts the turn's messages back in the inbox and holds the session's turns, so `resume` starts a new provider session without the old one's history.
- `providers()` asks each CLI whether it is logged in (`claude auth status`, `codex login status`, `agy usage` when Antigravity's sign-in token is there and its own MCP configuration names no server, since any other `agy` command writes its state folders into an empty home, and for `gemini` its version and the presence of a stored API key).
- Each adapter lists the `major.minor` lines of its CLI it was checked against (`knownVersions`), and the `runtime` setup step, and so `crewmill doctor`, reports an installed version outside them, a version it could not read, and a CLI its adapter refuses to run on this Mac (Antigravity with the operator's own MCP servers, the Gemini CLI with the operator's own system settings); on an installation set to `standalone` each of those fails the step's `provider CLIs` check for a logged-in CLI.
- The CLI contract test runs the installed CLIs for real through the supervisor (start, resume, and an interrupt in the middle of a tool, and for Codex and the Gemini CLI that a turn starts the role's MCP server and not one the workspace's `.codex/config.toml` or `.gemini/settings.json` names), and spends a few cents of quota each, so it runs only when asked: `CREWMILL_CLI_CONTRACT=claude,codex,antigravity,gemini pnpm exec vitest run scripts/factory/test/standalone-cli-contract.test.ts`; once it passes on a new version, add that version's line to the adapter's `knownVersions`.
  Gemini CLI 0.74.1 passed both contract cases.
- `archive` needs `force` while a turn runs, and the supervisor then stops the turn; once no turn runs, a worktree the session ran in goes with `git worktree remove` when `git status` is clean and no other live session runs in it (by workspace or by a folder inside it), and otherwise stays; a local workspace is only a record on a folder that stays, so it is archived with its last session of that workspace whoever else works in the folder (the lead's successor on the same checkout), with the reason (git's own refusal included) in the record's `workspaceKept`; archiving again tries again.
- `agents/install.sh on` installs the supervisor as the `agents` launchd agent (kept alive, run from the app release, log `agents.log`), and `off` removes it; it exits when `app` moves to a new release, so launchd starts the new code.
  Its `PATH` starts with the installation's own commands in `~/.local/bin` (it refuses without `crewmill-task` there), since every session runs `crewmill` and `crewmill-task`, then the folders of `git`, `node`, `gh` and the provider CLIs; the `jobs` setup step installs it on a standalone installation, first.
- Every job installer looks for the runtime's commands on `PATH` with `runtime_tools` (`project-cli.ts runtime-tools`): `paseo` on Paseo, and on standalone the provider CLIs of `runtime/standalone/adapters.ts` (`claude`, `codex`, `agy`, `gemini`) that are on `PATH`, refusing when none is, so a standalone installation needs no Paseo installed and only the providers it runs.
- `list` and `inspect` report a session's status in the names the factory reads (`RuntimeSession.status`): `running` while a turn runs or a message waits for one, `error` once a turn failed or turns are held, `closed` once archived, and `idle` otherwise; the record keeps its own.
- A turn names its session with `CREWMILL_SESSION_ID` (and `CREWMILL_RUNTIME=standalone`), and never passes on another runtime's session variables (`PASEO_AGENT_ID`, `PASEO_AGENT_CWD`, `PASEO_WORKSPACE_ID`), so a supervisor started from a Paseo agent's shell does not lend it that agent's identity; `callerSessionId` reads either runtime's variable.

#### Reviews on the standalone runtime

On an installation set to `standalone`, the review job (`crewmill reviews`, `recycle/reviews-tick.sh`) starts, counts and retires its review sessions on the standalone runtime, and the recycle pass dispatches them too, as on Paseo.

- A review's workspace is a standalone local workspace on `review-<id>` in the scratch root, with no Paseo project; folders are compared by real path, since the runtime keeps a folder's real path.
- The session gets the same `reviewSessionSpec` as on Paseo (the gate's routed entry, the `team`, `role` and `review` labels, `FACTORY_AGENT_ROLE`, `FACTORY_SCRATCH` and `FACTORY_HOME`), and the reviewer role's MCP servers, tools and turn limit come from `runtime-roles.json` under its role label (`reviewer`, `security`), with none by default.
- The supervisor runs its turn; its `crewmill verdict` names the session by `CREWMILL_SESSION_ID`, so the verdict is checked against the review row as a Paseo agent's is.
- The verdict notice goes to the builder through the runtime's inbox, as any `crewmill send` does there.
- Review slots count the review rows as on Paseo, and the installation cap counts the runtime's listing, which holds every session of the installation's projects in its home, by their labels; the supervisor's `maxTurns` also caps the turns running at once, and a review waiting for a turn lists as `running`.
- Once the verdict is in and the session is idle, the job archives the session and then its workspace record (the folder stays for the scratch sweep), and records the cost the CLI reported for its turns.
- The supervisor must run (`agents/install.sh on`), with the installation's `crewmill` command on its `PATH`, since a review session runs `crewmill verdict`.
- The runtime reads whether it runs from its lock (`sessions/.supervisor.lock`, held for as long as it runs) through `AgentRuntime.supervisor()`: alive while the lock's holder runs with the start time it wrote, and not when no lock is there, its holder is gone or its pid now runs another process, or it names no holder.
- With the supervisor not running and any review queued or in a session, a pass starts no review session (a new one would only wait for a turn too), records since when in `review-dispatch.json` (`supervisorDown`, which `crewmill status` and the `review-queued` notice read as the wait), and once it has stayed down two minutes (launchd restarts it in seconds for a new app release) prints `REVIEW ACTION: the standalone supervisor is not running (...)` with the lock's reading, when a pass first found it down, and how many reviews wait, at most once an hour; the first pass that finds it running starts the held reviews and drops the record.

#### Builders on the standalone runtime

On an installation set to `standalone`, the task runner (the recycle job) starts, caps, checks in with, stops and recycles its builder sessions on the standalone runtime with the same rules as on Paseo; `crewmill-task`, the roster, the collectors and the notices to builders (`crewmill send`, check, landing and dependency notices) use it too.

- A fresh builder's workspace is a standalone worktree (`<home>/worktrees/`) on a new branch off the project's `origin/<base>`, added from the project's checkout, with no Paseo project: the pass neither looks one up nor refuses without one, and the reviewed worktree roots are the runtime's folder and the checkout (`commands/recycle.ts`).
- The runtime's session list is its own records, so an empty one is the truth: a pass and a fresh start do not need some live team session listed first, as they do against Paseo, whose listing can come back empty by mistake.
- The session's first prompt is the slot's (`slotPrompt` with `runtime: 'standalone'`), which names no Paseo command; it claims, opens and edits its pull request with `crewmill-task`, which knows it by `CREWMILL_SESSION_ID` (`callerSessionId`), and its pull request's owner markers name that session.
- Session caps and duplicate checks count the runtime's listing, which shows a session's status in Paseo's names; the recycle job finds a session's running tests and landings by `CREWMILL_SESSION_ID` in its processes' environments (`session-work.ts`) before it archives it.
- Archiving a finished builder removes its worktree when it is clean, as archiving its Paseo workspace does; a hard stop, or a session that left its pull request open, is archived with `keepWorkspace`, so the worktree stays for the session that takes the task over.
- A replacement or a resumed task opens a local workspace of its own on its predecessor's worktree: archiving that workspace alone (a start that did not happen) never removes the worktree, archiving the predecessor's worktree workspace while such a session works in it leaves the worktree to that session, and the worktree goes, with the local workspaces left on it, when the last session working in it is archived, as Paseo removes a worktree with its last workspace.
- A builder whose turn stopped at the usage limit lists as `error` with its reset time, as on Paseo, so the task runner moves it to another account with room, and the watch job resumes it after the reset (`resumeLimited`, as the `tasks` job).
- The supervisor's `PATH` must hold the installation's `crewmill-task` command as well as `crewmill`, since a builder runs both.

#### The lead on the standalone runtime

On an installation set to `standalone`, the lead and the other standing seats run there too, and the owner talks to the lead with `crewmill chat`.

- `crewmill seat launch lead --model <route>` (the `lead` setup step) starts the lead in a standalone local workspace on the product checkout, with no Paseo project to look up or register, and seats it on the roster; the session is `interactive`, so its turns never wait behind the builders'.
- The recycle job's daily desk restart and usage-limit move start the successor the same way, seat it, then archive the old lead and its workspace record (the checkout stays); a standing gate seat that handed over (`RECYCLE-OK`) is replaced as on Paseo, and is not interactive.
- Messages to the lead (`crewmill send lead`, watch notices, verdicts, decisions) go to its inbox; from the owner's shell they are `steer`, so they go first at the next turn boundary, and the lead is never interrupted.
- `crewmill chat [<role>] [--history <n>]` (`chat.ts`, the lead by default) prints the last entries of the role's roster session (the messages each turn took, its text, how each turn ended), then follows it: each line typed goes to the role as `crewmill send` sends it (a line ending in `\` goes on to the next), and each turn shows as it streams, its text and its tool calls as the CLI writes them to `turns/<n>/output.jsonl`, then its outcome and cost.
  It follows the roster when the lead is restarted (naming any line the old session did not take, which went with its inbox), and names a held, failed or archived session once.
  Every line it shows is printable, as setup's output is (`printable.ts`): a model's text and the messages it quotes cannot reach the terminal as escape sequences.
  From a terminal, Ctrl-D or Ctrl-C leaves; from a pipe, it sends every line and waits until the session settles, ending at once when the session is held or archived (naming the lines no turn took), and exits 1 when a line was refused or not taken, the session is held or archived, or its last turn failed.
  On a Paseo installation it refuses and points at the Paseo app.
- The dashboard's Chat view shows the same conversation in a browser ([Chat](dashboard/README.md#chat)); both read a session through `runtime/standalone/session-feed.ts`.
- `crewmill workspace-sweep` runs a pass of its own over the runtime's records, which cleans up the worktrees and records archiving kept ([Workspace sweep](#on-the-standalone-runtime)).

#### Cost and usage on the standalone runtime

Each turn's cost, tokens and the account's quota come from the CLI's own JSON output, and the factory reads them from the session records as it reads Paseo's (`runtime/standalone/usage.ts`).
Claude Code reports all three; a Codex, Antigravity or Gemini CLI turn records its cost (its tokens at list price) and no token counts or quota yet, so the cost report lists such a session as not readable rather than zero, and its account's limits come from its error's wording.

- A turn's tokens are what the session's `modelUsage` totals in its `result` grew by since the last result, per model and billing class (uncached input, 5-minute and 1-hour cache writes, cache reads, output), with the CLI's list-price `costUSD`; the record keeps them per UTC day of the turn's end (`tokens`), and the totals they count from (`providerUsage`), as it does for the cost.
- The cost report reads them with the Paseo sessions' (`readSessionTokens` with `ContextDirs.standaloneHome`), in the same billing classes and with a note on where they came from, prices a model the CLI gave no cost for from the price table, and lists a session whose turns predate the counts, or whose record does not hold them whole, as not readable; its snapshot lists the archived sessions too, so a session archived right after its last turn is read once more.
- The task runner's per-task tokens (`taskUsageReader`) read the same counts.
- A turn's last `rate_limit_event` is the account's quota (`quota`): its `five_hour` and `seven_day` windows are the `5-hour` and `weekly` readings `usage()` gives the collect job's poll, the newest whole one per account and window, and a refusal (`status: rejected`) is its window used up.
- A reported dollar total a float hair (`COST_NOISE_USD`) under the last one is the same total, not a restart, for the cost and the token totals.
- A failed turn the provider refused (`status: rejected`, whatever window it names, a per-model one included, as the same refusal's wording binds the account on Paseo) records `lastTurn.limit` with the provider's reset time; `limitOf` and `recordedLimits` read it, or the reset the turn's error names in the wording they read on Paseo, and routing rules the account out until then.

### Cloud builders in a scripted installation

The standalone task runner accepts a scripted pool through its recycle dependencies for the [elastic host rehearsal](../../docs/plans/elastic-hosts.md).
Normal installations have zero monthly allowance and zero machines.
A full local runner and full eligible remote runners can trigger a reservation for an otherwise eligible builder.
The next pass checks the pool by request token and publishes a verified slot through the host registry.
The ordinary builder path decides again whether to dispatch.
A session that can resume, work in progress or undelivered output keeps the slot occupied.
After ten idle minutes the controller fences placement before deleting the resources.
Read `crewmill status` for the estimate, reserved spend, available allowance and unresolved cleanup.
Keep the same installation and pool tags across restarts.
An uncertain create needs a definitive token result and an inventory clear of machines, disks and addresses before the allowance returns.
The provider-side expiry sweep must run independently of the installation.
The owner approves a live adapter, account and limits separately.

### Remote hosts (`hosts` in `installation-settings.json`)

An installation may list remote hosts, other machines the standalone runtime is to run builder and review sessions on, beside its own host, `local`, which is always there ([the remote runtime plan](../../docs/plans/remote-runtime.md#hosts)).
The list is `hosts` in `installation-settings.json`, checked against `runtime/installation-settings.schema.json` and refused unless `runtime` is `standalone`:

```json
{
  "version": 1,
  "runtime": "standalone",
  "hosts": [
    {
      "name": "build-1",
      "ssh": "crewmill-runner@build-1.example",
      "maxTurns": 6,
      "roles": ["builder", "review"],
      "providers": ["claude", "codex"],
      "diskBudgetGb": 15,
      "diskStopPct": 88,
      "cpuQuotaPct": 800,
      "nice": 10,
      "memoryMaxGb": 32
    }
  ]
}
```

- `name` is the host's ID in records and listings: a lowercase name, never `local`, and unique in the list.
- `ssh` is a destination the installation's own SSH configuration resolves (a host name, an address or a `Host` alias, with an optional `user@`); a port or an identity goes in that configuration.
- `maxTurns` caps the turns running there at once, `roles` names `builder` and `review` (the lead and the standing seats stay on `local`), and `providers` the CLIs signed in there by their adapter names.
- The owner's limits are optional and change nothing when absent: `diskBudgetGb` for the runner home's whole footprint, `diskStopPct` for the root filesystem use above which no new turn starts, and `cpuQuotaPct`, `nice` and `memoryMaxGb` for the runner's scheduler job.
- `crewmill hosts` (`hosts-command.ts`) lists `local` with its turn cap and each listed host with its cap, roles, providers and limits, or `--json` the same; with no hosts it says every session runs on `local`.
- A setup write of the runtime keeps the listed hosts, and the `runtime` step does not offer Paseo while any are listed.

#### Review placement

When a standalone installation lists hosts, the review job picks a provider with room on at least one eligible host, then the eligible host with the most free turns.
The local host uses its signed-in CLIs and the turn cap in `runtime-roles.json`.
Remote hosts must list `review` and the provider, and answer the runner greeting.
Ties follow listing order, local first.
Running sessions, including those waiting for a turn, count across the whole installation.
A host that fails its greeting drops out of the pass, and the router tries another provider for the same request.
A request without a slot stays queued.
The queue and watch distinguish a wait for a reachable host with a free slot from a wait for provider quota.
The Agents page and `crewmill status` show the placement and each host's remaining slots at collection time.

A runner creates a private `scratch/review-<id>` folder when the first turn starts.
Use the relay's `gh api` for the pinned diff and `crewmill verdict` with a body file in the folder.
The next review pass archives the workspace and session and records the cost before checking the folder for removal on that runner.
A runner without the targeted inspection operation keeps the folder until it is updated.

#### Installing a remote runner

1. As the operator, use a dedicated non-root account on a Linux or macOS host with Git, Node 24, pnpm and lsof on its non-interactive SSH PATH.
   On Linux check `systemctl --user show --property=Version` as that account, and on macOS sign in to the account's desktop for its launchd domain.
   The installer uses the user scheduler without sudo.
   Check the host's SSH policy with its operator first.
   It needs Unix socket forwarding back to the installation, with TCP forwarding and local forwarding disabled for this account.
2. Make an installation-only identity with `ssh-keygen -t ed25519 -f ~/.ssh/runner-build` and set `User`, `IdentityFile ~/.ssh/runner-build` and `IdentitiesOnly yes` for the configured SSH destination.
   From the host console copy the installation release's `scripts/factory/runner-ssh.mjs` into the dedicated account's `~/.ssh/runner-ssh.mjs`.
   Give that account this line in `~/.ssh/authorized_keys`, replacing the public key placeholder with the contents of `runner-build.pub` and `default` with the installation name if named.
   Use an absolute Node path when SSH's PATH needs it.

   ```text
   restrict,port-forwarding,command="node .ssh/runner-ssh.mjs default" <installation public key>
   ```

   This fixed entry point accepts the runner call, release installation and checks only.
   The key needs permission to forward the relay's Unix socket, hence `port-forwarding` after `restrict`.
   Keep the bootstrap and the account off the turn's ordinary PATH.

3. Run `crewmill setup --only hosts --dry-run` and compare the proposed SHA256 fingerprint with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the host console.
   Only after they match, run the printed `crewmill hosts trust <name> <fingerprint>` and repeat setup.
   The command scans again and records only that fingerprint's matching public key under the installation's `hosts/known_hosts`.
   A changed key fails the doctor even when the relay has an open connection.
   Check the change independently and repeat the trust command to replace that destination's pin.
4. Apply the hosts step or run `crewmill hosts install <name>` with the installation's relay job on (`bash scripts/factory/relay/install.sh on` in the installation's app).
   It sends a Git archive of the installation release and only that host's scheduler and disk limits to the forced command.
   The runner installs production dependencies with the release's frozen lockfile and no lifecycle scripts.
   Linux uses systemd user service CPUQuota, Nice and MemoryMax, macOS the launch agent's Nice.
   Sign in to each listed provider separately on the dedicated account as the report directs.
   Keep the GitHub login and installation credentials on the installation.
5. Run `crewmill doctor` to see the SSH user, forced command, tools, scheduler, release, protocol, relay clients, provider logins and disk limits.
   The round trip and Git check use the forwarded socket.
   The installation issues a 60-second grant for this host and the first enabled project, or `factory` on an installation with no registry.
   The check receives the grant on SSH standard input and gives it to the installed helper in the Git subprocess environment alone.
   It runs `git ls-remote crewmill::<project-id> HEAD` and reports the result without printing the grant or a ref.

After a successful install, the relay compares the release and scheduler limits with its installation receipt every 30 seconds.
A new release goes beside the last one.
The daemon serializes its idle check with turn launches and defers while any turn runs or its state is uncertain.
If loading a new job fails or its daemon never answers, the installer tries the previous release with its saved limits.
A silent or unreadable job stops automatic updates.
After an interrupted installation or failed rollback, an operator can run `crewmill hosts install <name>` to repair it.
Linux uses `Restart=always`, so a daemon that exits at startup can stay in `activating/auto-restart` with no main PID.
Check `systemctl --user status crewmill.runner.default.service` in the runner account and confirm independently that every turn has ended.
Only then, for that restart loop, run `systemctl --user stop crewmill.runner.default.service` in that account and retry the operator install.
For a named installation replace `default` in both commands with the installation name.
The user scheduler has to report the same stopped or absent job before and after reading the runner's session records and scanning its command lines for group leaders.
An unreadable scheduler, a failed scan or a missing or corrupt turn record refuses the repair.
The doctor reports a rejected runner build with its identifier and reason.
The relay skips that build for that destination until the installation moves to another release, the limits change or the operator retries the install.

A short pause on new starts covers the scheduler handoff, and the installer waits for the new daemon to answer with the requested build before switching the link.
An unreachable or busy runner keeps its old receipt and the relay retries.
A missing receipt means the operator has yet to install that destination.

The supervisor keeps when each listed host last answered in `hosts/answers.json` in the installation home (`runtime/standalone/host-answers.ts`): a host is called only while it has a turn running or starting there, or a lost turn's stop waiting, so a host with none keeps its last reading.
A tick in which any call to the host was answered (a runner's refusal included) sets `answeredAt` and clears `unansweredSince`; a tick in which every call failed keeps `answeredAt` and sets `unansweredSince` to its own time unless it is already set.
The file is written when a host's answering changes or a host comes or goes, and at least once a minute while a host is called, so a reading not refreshed for 5 minutes means the supervisor itself has stopped (which `runtime-down` tells).

The watch tells the lead about a remote host that stops answering (`host-unanswered`, `watch-hosts.ts`).
A host whose reading is current, has been unanswered for 5 minutes, and has a turn of the project there (a session with the project's `team` label, or with none) raises `ACTION host-unanswered host:<name> down <minutes> since <time> turns <n>`, which goes to the lead with `HOST ACTION: <name> has not answered since <time>, ...` and again every hour while it lasts.
The routed job keeps the outage and when it last told the lead of one (its first send, then each hourly resend) in `watch-hosts.json` in the project's home, so a new outage within the hour after the last tell is held until that hour is over, and a host that comes and goes is told at most once an hour.
Once a told host answers again, `ACTION host-unanswered host:<name> back <minutes> since <time>` stays raised for 30 minutes and goes to the lead once.
A host that answered stays answered whether or not the supervisor still calls it, since an idle host's reading goes stale by design, so its `back` line stays its 30 minutes and then goes.
An unanswered reading the supervisor has not refreshed for 5 minutes raises nothing and changes nothing.
While a told outage that is not over raises no line (its reading is stale, or its turns are gone for a pass), or the answers file cannot be read, the probe keeps the kind's send marks, so its lines are not sent again early.
A host taken off the list drops its outage, and the lead's `crewmill watch --all` reads the record without writing it.

`crewmill doctor` names, in the `runtime` step's `remote sessions` check (`setup/remote-sessions.ts`), each session that is not archived and is placed on a host the settings no longer list, each one whose turns are held because its last turn was lost (`host-unreachable` after the turn's deadline and grace), and each lost turn whose stop still waits for its host.
Those, and a session record that cannot be read, fail the check; with no host listed and nothing to name the check is not shown.

`SessionSpec`, `WorkspaceSpec`, `RuntimeSession` and `RuntimeWorkspace` carry an optional `host`, which `hostOf` reads as `local` when it is omitted.
The Paseo runtime refuses a start, a workspace or a dry run's description on any other host with reason `not-implemented`, before it runs `paseo`, so a placement never runs on the installation's host by mistake.
The standalone runtime places worktrees and private review folders on listed hosts.
A host removed from the list receives no new session, and the supervisor holds any sessions that still name it.

#### Bounds on a remote turn

A host's answers are untrusted, so the supervisor bounds what one remote turn can cost the installation ([the plan](../../docs/plans/remote-runtime.md#bounds-on-a-remote-turn)).
The numbers are `REMOTE_TURN_LIMITS` in `runtime/standalone/remote-limits.ts`:

| Bound                                                                  | Value                                        |
| ---------------------------------------------------------------------- | -------------------------------------------- |
| A turn's `output.jsonl` on the installation                            | 512 MiB                                      |
| A turn's `stderr.log` on the installation                              | 16 MiB                                       |
| One poll of a host, both streams of all its turns                      | 2 MiB, each stream asked for 64 KiB to 1 MiB |
| Drain grace, from the first answer that the CLI ended with output left | At least 15 minutes, at most 16,384 seconds  |
| Kill grace, after the SIGKILL that follows SIGTERM's grace             | 60 seconds                                   |

- Each poll answer gives each stream's new bytes and its size on the runner, so a CLI that has ended with output still to hand over (`draining`) is told from one whose output has all arrived, however full the last chunk.
- A draining turn takes no slot of its host's `maxTurns` and has no deadline, since its CLI has ended.
  Its drain grace is kept in the record (`turn.exitedAt` and `turn.drainGraceMs`), so a restart does not renew it, and a host that answers that the turn runs again gets only the rest of it.
- An answer whose stream size on the runner passes that stream's cap keeps none of its bytes.
- On a cap, the drain grace, or a turn that still runs a kill grace after its SIGKILL (`turn.stopping.killedAt`), the supervisor stops waiting: the turn ends as `lost`, its messages go back to the inbox marked as possibly repeated, and the session is held with the reason, such as `turn 3 on host build-1 wrote more than the 512 MiB cap on its output.jsonl: stopped it and kept what arrived`.
  Its slot is free in the same tick, and the bytes that arrived stay in the turn's folder.
- The turn's key stays as `pendingStop`: SIGKILL goes to it at the next tick and, while the host answers that the turn still runs, again once a kill grace, through an outage too, until the host answers that it no longer runs.
  No turn of the session starts until then, `resume` or not, and the session's log says when the host confirms.
- A local turn needs none of these: its CLI writes its own output files, and no process can ignore SIGKILL on the installation's own host.

Why these numbers:

- The largest whole Claude Code session transcript on the factory's Mac, many turns of a long builder session, was 278 MB on 2026-12-26, and one turn writes less than its session's transcript; the CLIs write next to nothing on standard error.
- A 2 MiB poll answer is about 2.7 MiB of base64, well inside the SSH call's 10-second limit on a slow link and its 32 MiB output buffer.
- Each stream gets at least 64 KiB per poll even when sixteen or more turns share the host.
  The first answer that the CLI ended sets the grace to the longer of 15 minutes and two seconds per remaining 64 KiB chunk of the larger backlog, since both streams drain together.
  At the 512 MiB cap this allows 8,192 polls with room for a slow tick, even if the host gains turns, and a runner sending one byte a tick still times out.
- A runner answers a SIGKILL'd turn ended at its next poll, a second later; a minute leaves room for a slow link without holding the session for long.

### Releasing an idle builder

Recycle checks idle remote builders and tells the lead once per outage after two hours without an answer, immediately for a host removed from settings.
The seat stays occupied until the runner answers or the lead runs `crewmill release-builder <session-id> --reason "<reason>"`.
The lead sees whether settings dropped the host, the relay has no SSH master, SSH lost its connection, a call timed out or the runner daemon failed to answer over a live connection.
A timed-out call or a reachable host with a failed daemon blocks release even with loss acceptance.
The lead receives a diagnostic after two hours of failed calls.
A subsequent loss of SSH starts its own two-hour wait and sends a separate release notice when the wait expires.
Removing the host from settings sends that release notice immediately.
The command checks the runner again, reports the checkout and pushed head, compares the checkout against the recorded task branch and requires `--accept-loss` if the last observed checkout was dirty, ahead of the pushed branch or unknown.
A checkout on the repository base or a different branch cannot prove that the builder pushed its work.
Recovery only uses the assigned task branch.
The archived record keeps the reason and fences the old session even if the runner comes back.
The installation preserves the old checkout on that host.
A replacement can fetch the pushed branch on a different runner.

### The relay (`relay/`)

A session on a remote host runs `crewmill`, `crewmill-task` and `gh` as relay clients, which send each request back to the installation's relay, which runs it there for the session and returns its output and exit code ([the remote runtime plan](../../docs/plans/remote-runtime.md#commands-gh-and-git-the-relay)).

- `relay/install.sh on` installs the relay as the `relay` job (kept alive, log `relay.out`), and `off` or `--uninstall` removes it; on a standalone installation it serves every listed host, and it drains and exits when `app` moves to a new release, so the scheduler starts the new code.
- The relay process owns each host's SSH master connection (`relay/link.ts`): `ssh -M -N` with `ControlPersist=no`, `ServerAliveInterval=15` and `ClearAllForwardings=yes` (no forward the operator's ssh configuration names goes to the host), then the runner's `hello` and `relay-reset` (which clears the runner home's stale `relay.sock`), then `ssh -O forward -R <runner home>/relay.sock:<home>/relay/<host>.sock`.
  It reopens a master that ends after a second, and one that failed to open after 1, 2, 4 seconds and so on up to a minute; it closes a master whose host key pin changed, reopens a host whose settings changed, and removes the control socket a killed master leaves.
- The supervisor's calls to the runner share that master with `ControlMaster=no` and `ProxyCommand=false`, and fail with `the relay holds no connection` while there is none: `ControlMaster=no` alone, with no live master behind the control socket, opens a direct connection without the forward, which `ProxyCommand=false` makes fail.
- The supervisor mints a random token for every turn it starts on a remote host (`CREWMILL_RELAY_TOKEN`) and records only its SHA-256 (`relayTokenHash` on the running turn); the relay serves a request only when its token is that of a turn running now on the host whose socket it came in on, and not once that turn's CLI has ended with output still to hand over or the turn was sent SIGKILL.
- A runner clone uses `crewmill::<project-id>` as its origin (`crewmill::factory` for an installation without a project registry).
  Git finds `git-remote-crewmill` on the turn's PATH and sends the project ID and service over the authenticated socket, then streams Git's pack protocol.
  The installation serves a bare repository in `relay/<host>/<project-id>.git`, borrowing the product checkout's objects for the initial fetch and copying the reachable objects into its own packs before serving.
  A lock serializes refreshes of branches and pull request heads from the upstream at most once every 30 seconds.
  The relay releases the lock before advertising refs, then the pre-receive hook takes it again for the upstream push until receive-pack has updated the local branch.
  A builder can push one branch at a time, either the workspace branch or the same-repository head of an open pull request naming an issue that session holds.
  The pre-receive hook rejects reviews, the project base, other refs and deletions, and sends an allowed update upstream with a lease on its previous value before accepting it here.
  Before pushing upstream, the relay checks author and committer addresses in quarantine using the installation’s commit identity rule, excluding history reachable from the base or previous branch tip.
  A drain lets every admitted operation finish within its original deadline, including a quiet pre-push test or an upstream hook.
  If that deadline interrupts a push, its outcome is unknown: read the remote ref before pushing again.
  On opening the bare repository the relay clears leftover ref locks only when every earlier service process group has exited.
- Setup and the doctor can run `git ls-remote crewmill::<project-id> HEAD` between turns with an installation-issued probe grant (`relay/git-probe.ts`).
  Pass the grant through `CREWMILL_RELAY_TOKEN` in the helper's environment.
  Each check has its own grant that expires after 60 seconds.
  The relay advertises upstream HEAD alone and closes, so a probe can read no pack, push no ref and run no command.
- The relay runs `crewmill` and `crewmill-task` without a shell, in the checkout of the session's project, with the installation's `FACTORY_HOME` and `FACTORY_PRODUCT_DIR` (as the installed command wrappers set them), and with `CREWMILL_SESSION_ID`, `CREWMILL_RUNTIME`, `FACTORY_AGENT_ROLE` and `FACTORY_PROJECT_ID` from the session's record; it drops every other session's, runtime's and project's variable of its own.
  `gh` gets only the variables its login and certificates need, with prompts, update notices, spinners and colour off.
  It takes no environment, working folder or path from the request.
- What it may run is `relay/policy.ts`, one allow-list per command form, parsed as each command's own parser does: a form a session needs, only the options that form takes, and which kind of session (builder or review) may run it.
  - It refuses the landing commands (`factory-merge`, `landed`, `land-as-is`, `queue`, `requeue`, `gh pr merge`), the lead's commands (`fork-release`, `withdraw`, `grant-round`), a verdict as any gate other than the session's own role, and a review from a review session.
  - It refuses every way to read the login or make a credential that lasts: `gh auth`, keys, secrets, variables, codespaces, deploy keys, and `gh api` paths of keys, hooks, secrets, collaborators, invitations, tokens and installations for any method.
  - `gh api` reads only the endpoints a session reads, writes only issue and pull request comments and labels from a builder, takes only the GraphQL mutations a builder runs (comments, labels, `markPullRequestReadyForReview`) and no subscription, and takes no `@file` field, no escape in its path and no header but `Accept` and `X-GitHub-Api-Version`.
    A GraphQL query comes as one `-f query=` field, read with the GraphQL grammar's strings and comments, never as `--input` or two fields, since GitHub would run another query than the relay read.
  - It refuses `--project` and `--installation` anywhere on a `crewmill` or `crewmill-task` command line, since the project router takes them from anywhere before the command's own parser.
  - It adds the session's branch (from its workspace record) to `gh pr view`, `gh pr diff`, `gh pr checks`, `gh pr comment` and `gh pr ready` with no pull request named, and refuses `gh pr status` and `gh pr create` (sessions open pull requests with `crewmill-task pr-open`).
- A file argument (`--body-file`, `gh api --input`, and for `gh` only `-` for standard input) travels as its content, up to 1 MB and four files, into a private temporary folder the relay removes after the command; a request whose files do not match its file arguments is refused.
  `crewmill-task pr-open` and `pr-edit` with no `--body-file` read the session's `$FACTORY_SCRATCH/pr-body-$CREWMILL_SESSION_ID.md`, so the client names that file on the host, and the relay refuses either one without `--body-file`, which would read the installation's scratch root.
- `crewmill-task request-checks` reads the session's worktree, so the client checks it is clean and sends its head as `--worktree-head <sha>`, which the command compares with the pull request's head instead of reading the installation's checkout.
- It runs at most 4 requests per session and 32 in all, each for up to 15 minutes, then SIGTERM on its process group and SIGKILL 10 seconds later, to what is left of the group too once its leader has ended; a request it has taken runs to its end whatever its client does.
- Before it stops it drains: a new request gets `draining`, which the client reads as nothing sent and waits for the next relay, the running ones finish, and then it closes the hosts' connections and removes their sockets.
- Every request writes one line to `relay.log` in the home: the time, the host, the session, the command and its arguments with field and body values cut and each file shown by its size, the exit code or the refusal and the duration, never its output.
- A container runner is reserved for rootless Podman on Linux.
  A `containers.json` entry in the runner home or a set `RUNNER_CONTAINERS` refuses startup pending a verified image digest and a working session proxy.
  This backend has no real provider proof yet.
  Only a disposable rehearsal supplies a policy to the handler.
  Sign the exact bytes of the runner home's `containers.json` with a rehearsal Ed25519 key and put the binary signature in `containers.sig`.
  For scripted rehearsals sign `build`, ISO `expires`, `proxy` set to `claude-subscription-v1`, the full local `sha256:` image ID as `image` and a `trustedTurn` object with factory-issued `session`, checkout `project`, commit `base` and repository `visibility` (public or private).
  Approve only factory-created sessions with reviewed inputs and no outside contributions, including follow-ups.
  Advertise only `claude` and route Codex locally.
  Install `container-claude.ts` at `/usr/local/lib/container-claude.ts` with Node 24 and the unmodified CLI in the verified image.
  Provide a dedicated runner directory `claude-egress` containing only `connect.sock`, a host HTTPS CONNECT service restricted to api.anthropic.com on port 443 with private addresses denied.
  Keep network namespaces offline and disable request logging.
  Use a fake token in runner-home `secrets/claude-token` (private directory, mode 600 file) for rehearsals.
  Only the owner provisions a real token in #662.
  To cancel, stop admission, kill active turns, remove the host token and revoke the Claude Code authorization under Claude account settings, then confirm that the old session fails before issuing a replacement.
  Treat any exported credentials as compromised and quarantine saved outputs.
  Keep placement disabled until the real CLI start and resume proof.
  Each session keeps a stopped container between turns and a separate checkout with its own Git history.
  The runner lists the branch and base it registered outside the guest mounts.
  A throwaway container with a read-only checkout and no network runs the Git checks before retirement.
  Branch publication comes from the installation relay.
  Each container generation gets a mode 0700 bind directory below `container-scratch/` with a separate host-only session marker and ownership record.
  Rootless bind mounts cannot impose the old tmpfs size limit on an arbitrary host filesystem because per-directory project quotas require filesystem support and administrator setup.
  Budget disk separately for the runner home and retained copies.
  A runner records the recovery receipt and directory identities in the host session before calling Podman to remove the container.
  A restart and each three-minute maintenance pass retry that receipt under the workspace lock.
  Review runner errors for unresolved sessions and unknown engine IDs.
  Keep the receipt and recovery directory together until removal finishes.
  The runner refuses missing or shared scratch and only accepts a stopped container whose labels, mounts, image, checkout and ID match its record.
  Recovery requires Node 24 at `/usr/local/bin/node` and Git at `/usr/bin/git` in the verified Linux image.
  The offline helper visits up to 500,000 entries across 48 directory levels and reads up to 50,000 selected files, 64 MiB per file and 512 MiB in total.
  Clean tracked files travel in the bundle, with deletions listed under `deleted` in the manifest.
  Sweep inspections discard their temporary archives after reading the verified state.
  The final removal check takes a fresh copy and retains it before removing the stopped session.
  It saves private copies under `recovery/` and keeps each stopped workspace on an export failure.
  Only open a copy with `verified.json` in a fresh offline sandbox without credentials, and treat every path and byte as untrusted.
  Clone `history.bundle` with hooks disabled, check the recorded head and branch in `manifest.json`, and inspect each numbered blob under `blobs/` before copying it to its recorded checkout or scratch path.
  A `HOLD` beside the session marker points to an incomplete export for lead inspection.
  Keep the original stopped workspace and all verified copies until handoff is confirmed.
  The relay forwards into `forward/relay.sock` so reconnecting can replace the socket without exposing the runner home.
  The image must supply Codex and the relay clients on its own PATH, and a writable `/opt/worker` for the unprivileged runner UID.
  Retiring a worktree also requires its head to match its branch on origin.
- The runner daemon writes the clients into `<runner home>/bin/` (`crewmill`, `crewmill-task`, `gh`) when it starts, and puts that folder first on every turn's `PATH` with `CREWMILL_RELAY_SOCKET`.
  A client exits `75` with `relay unavailable: nothing was sent` when it has no token or socket, or the relay does not answer within 60 seconds; `76` with `outcome unknown` when the connection drops after it sent the request, which it never sends again; `77` when the relay or the client's own check refuses it, with the reason; and otherwise with the command's own code (`124` after the time limit).

## Installing

Once this code is on `main`, run `scripts/factory/install.sh` from any checkout of this repository; `--uninstall` removes the collect job and the wrappers and keeps the log.
The first install needs `FACTORY_PRODUCT_REPO=<a checkout of the project's repository>`, unless it replaces an app from before the split.
That older app is moved to `app-before-split/` in the factory home, so it can be put back; delete it once it is no longer wanted.
The installer fetches the project checkout's default branch first, and refuses to start a second default installation while another one is on the machine; a named installation (`FACTORY_INSTALLATION`) runs beside it.
Then run the other installers as needed; `crewmill jobs list` names each with its arguments, and `platform/jobs.ts` is the one table of them that the setup step reads and a test holds to every `install.sh` here, so a new installer joins it ([Factory jobs v1](contract/README.md#factory-jobs-v1)).
The updater moves the code but installs no new jobs: an installation that already recycles gets the review job by running `recycle/install.sh on` again.
The installer unloads and removes the retired PR scheduler and train notifier when upgrading an older install.

The updater prepares a separate `app-release.*` checkout and uses the shared pnpm store to install and load its runtime dependencies before it switches the live `app` path.
A fresh install creates the live symlink before it schedules any jobs.
For an older installation with an in-place app directory, the first update exchanges that directory with a release symlink.
Subsequent updates atomically replace the symlink.
`app-previous` points to the previous checkout for rollback, and a successful update removes the older checkout once its jobs have exited.
Shell ticks, detached commands and services hold shared locks on their release’s `scripts/factory/project-env.sh`.
If the updater cannot take the exclusive lock, it records the retired checkout and retries on later update ticks, even when the app is current.
Process exit releases the lock even after a crash.
If provisioning or the startup check fails, jobs keep using the previous live checkout.
Each shell tick resolves a physical release directory for its helper, project settings and Node steps.
After collect refreshes the app and sees a different release directory, it starts that release's tick before collecting.
The main installer reads settings from the release it resolves after provisioning.
Launch agents and CLI wrappers use the live `app` path so new processes start on the published release.

### The jobs' scheduler (`platform/`)

Every job goes in, comes out and is read through one scheduler interface (`platform/scheduler.ts`): launchd agents on macOS (`platform/launchd.ts`) and systemd user units on Linux (`platform/systemd.ts`).
`FACTORY_SCHEDULER=launchd|systemd` names one, so a test or a rehearsal can run either on any machine; without it the machine's own is used.
The installers call it through `factory_job` (`project-env.sh`, which runs `platform/scheduler-cli.ts`): `install <label> (--every <seconds> | --keep-alive <seconds>) --log <file> [--cwd <folder>] [--env NAME=value]... [--env-if-set NAME]... -- <program>...` writes the job's definition and loads it again, and `remove <label>...` unloads each job, fails while one stays loaded, and deletes its definition.
The jobs step, the verify step, the watch and `crewmill status` read a job's runs, last exit, running process, interval and environment through the same interface, and never name launchctl or systemctl.

On macOS a job is a property list in `~/Library/LaunchAgents`, in the domain `gui/<uid>`, the same file the installers always wrote.
On Linux a job is `~/.config/systemd/user/<label>.service`:

- A scheduled job is a service that systemd starts again `RestartSec` after each pass ends (`Restart=always`), so `NRestarts` counts its passes as launchd's `runs` does; launchd counts the interval from a pass's start, systemd from its end.
- A job that runs all the time (the dashboard, the standalone supervisor) is the same service with a 10 second `RestartSec`.
- `ExecStopPost` writes each pass's exit to `~/.local/state/crewmill/jobs/<label>.exit`, since systemd forgets the last exit as the next pass starts.
- `KillMode=process` stops only the job's own process, as launchd does, so what a pass or the supervisor started in a process group of its own outlives a stop or a reinstall.
- The `[X-Crewmill]` section names the interval (`Interval=`) or the restart delay of a kept-alive job (`KeepAlive=`), and the exit record; systemd ignores it.
- User units stop when the user logs out unless the user lingers: run `loginctl enable-linger` once, which the installers remind of.
- A job gets `/tmp` as its `TMPDIR`, where launchd's get macOS's per-user temporary folder.

### Migrate a linked product worktree to a separate clone

Fresh installations clone the product into their own Git directory.
For an existing linked product worktree, the lead can prepare and validate a replacement while the jobs are running.
Set `factory_home` to the installation's actual project home and use free paths named `product-isolated` and `product-linked` beside `product`.
The local `crewmill.programRoot` setting preserves access to private program files in the original source checkout.
The sweeps also use this setting to find the repository that registers the builder worktrees.

```bash
product="$factory_home/product"
program_root=$(dirname "$(git -C "$product" rev-parse --path-format=absolute --git-common-dir)")
origin=$(git -C "$product" config --local --get remote.origin.url)
git clone --no-local -- "$origin" "$factory_home/product-isolated" &&
  git -C "$factory_home/product-isolated" config --local crewmill.programRoot "$program_root" &&
  git -C "$factory_home/product-isolated" checkout --detach origin/HEAD &&
  (cd "$factory_home/product-isolated" && pnpm install --frozen-lockfile --prefer-offline)
```

Verify that the replacement's absolute Git common directory is its own `.git`, and that its detached HEAD resolves to `origin/HEAD`.
Quiesce the installation's jobs and wait for in-flight commands before switching the path.
Run the switch from outside both checkouts.

```bash
git -C "$program_root" worktree move "$product" "$factory_home/product-linked" &&
  mv "$factory_home/product-isolated" "$product"
```

Run `crewmill doctor` and `crewmill status` for the migrated project, verify access to the existing program files, then resume the jobs.
If publication fails after the first move, restore the linked checkout with `git -C "$program_root" worktree move "$factory_home/product-linked" "$product"`.
After publication, the one-line rollback with jobs quiesced is

```bash
mv "$product" "$factory_home/product-isolated" && git -C "$program_root" worktree move "$factory_home/product-linked" "$product"
```

## Staging resets (`crewmill staging-reset`) and the watcher (`crewmill watch`)

The factory schedules the interval declared as `ops.scheduled.staging-resets` in the product's `.factory/project.yml`.
The same declaration supplies the reviewed module for the launchd tick, `crewmill staging-reset`, `crewmill lock` and `crewmill reset-end`.
The factory supplies its live event log, directory lock and lead roster to the module.
The module is loaded under `app-update.lock`, the lock `update.sh` moves the product checkout under, and the load's own Git checkout is ended before the lock can be let go.
The Git reads before it only read, so one still running at the kill harms nothing; a process the reviewed module itself starts while it loads is not tracked either: the kill at the limit ends the job, not those processes.
While something else holds it, the tick prints `skipped: the product update lock is held` and exits 0, and `crewmill lock` and `crewmill reset-end` wait up to 60 seconds, then exit 1 with `factory: nothing ran because the product update lock is held; run the command again`.
When a newer fetch has moved the product's default branch past the settings a pass read, the tick prints `skipped: a newer product landing was fetched` and exits 0, and an operator command exits 1 with the same wording as above for that cause.
A load which keeps the lock for 60 seconds is killed, and its Git checkout is ended 30 seconds into the hold, so a module which never finishes loading cannot keep `update.sh` from checking out its fix, and a load whose lock is lost fails.
When a fetch has brought in a landing that changes the module's folder before `update.sh` checks it out, the job checks it out itself under that lock.
A load failure names its cause: `unreviewed commit`, `dirty tree`, `checkout on a branch`, `checkout not owned by the factory`, `landing could not be checked out`, `folder differs`, `bad path`, `import error: <code>`, `missing export`, `update lock unavailable`, `update lock lost`, `load did not finish in 60 s` or `checkout check failed`.

Design: `.superpowers/program/factory/step4-design.md`, approved by G6 (security-step4-design.md) and G5.
Owner decision 3 allows this job, for staging only, within these limits.

- **What it changes:** the counters a gate's budget check reads, in the project's staging database (`resetRecipes.database`), from the recipes in the project file (their sha256 is pinned in `recipes.test.ts`): `queue-day` (`queue_messages_today`) and `do-day` (`do_duration_gb_seconds_today`, today's `do_duration_share:<day>:*` keys, the `do_duration_paused` switch and its trip row).
- **What it never changes:** any `provider:` billing meter, `do_duration_billed_today`, the `do_duration_guard_paused` switch, any production database. If the billed-time guard stopped the gate it writes nothing and raises an ask.
- **When it acts:** a `gate:` in `blocked-budget` that GitHub confirms (a finished `staging.yml` dispatch on main's current head whose `deploy` job's "Deploy and verify the staging build" step shows the budget refusal), for each meter the budget check names as not fitting.
- **Limits:** at most 4 resets per UTC day (counted from `reset:<gate>-<recipe>` events, a `started` one written before the first write), never the same counter within 2 hours, past either limit an ask for the owner and nothing written. One run at a time (`resets.lock`); a `started` reset with no end stops all resets and asks.
- **How it writes:** `wrangler d1 execute <staging database> --remote --env staging`, one `UPDATE ... WHERE key = ? AND value = <read> RETURNING` per row. A moved value, a `wrangler` error or a failed verify stops the recipe, records `failed`, asks, and never dispatches. On success it dispatches `staging.yml` (gate=true) once, if main's head is still the gate's SHA.
- **Switching it:** `resets/install.sh off|dry|on|--uninstall`. It installs off. `dry` reads staging and prints what it would run. `on` is the lead's, in the same step as the team brief naming this job as the exception to "No remote D1 writes by agents". The lead's own manual reset takes the same lock: `crewmill lock -- <command>`; an unfinished reset (a crash) is ended by the lead with `crewmill reset-end <gate>-<recipe> --reason <why>`.
- **`crewmill watch`** prints `ACTION <kind> <subject> <word> <minutes>` lines for the Haiku watcher: a ready or queued PR waiting 30 minutes with a free slot, production smoke red, a budget-blocked gate and its reset state, a red train with no `failure_class` after 15 minutes, an open ask for the lead past its `due` or over 2 hours, a stale collector heartbeat. Only fixed words, subject IDs and numbers: never a title, note or error text.

## The release command (`scripts/program/release.sh`, step 3)

Design: `.superpowers/program/factory/step3-design.md` (including its "Changes from the reviews"). Only the lead runs it, in their own shell and wrangler login; it refuses in CI.
Run it from a checkout of the product, which is what it releases: `~/.local/share/crewmill/app/scripts/program/release.sh`.
(The `.superpowers/program` documents are in the product's main checkout on the factory Mac.)

1. `scripts/program/release.sh plan <sha> --name <n>` checks that the SHA is `origin/main` and moves production's serving build forward.
   It prints the trains, migrations, deploy-path and config changes, flags standing-approval exceptions, and prints a digest.
2. `scripts/program/release.sh deploy <sha> --name <n> --confirm <digest> [--approved-by "<where the owner approved it>"] [--slot-wait-min N]` rechecks the digest and owner approval exceptions.
   It freezes merges to the base branch, then dispatches and verifies its own staging gate on that SHA.
   It holds both heavy slots (15 minutes by default), makes a clean worktree, records the rollback points, runs `scripts/deploy.sh production --confirm-production`, and awaits `production-smoke.yml`.
3. The release cleans up its freeze and slots, appends its ledger record and saves the results under `release-queries/`.
   A stale freeze alerts the lead and Mergify expires it after at most two hours.
   After confirming the deploy has stopped, the lead can run `crewmill release-freeze off` from the factory host.
4. **Run the deploy in a terminal that stays open.**
   On SIGINT, SIGTERM or SIGHUP the release abandons work before production starts, or waits for an already running detached deploy to complete before lifting the freeze.
   If the release is killed outright, the log and two-hour expiry remain available.
5. On failure the release prints the relevant rollback levers, retains the worktree and records the exit code if deploy.sh ran.
   After the owner provisions the release key, add `--staging-only` to rehearse the live freeze and gate without deploying production.

## The watcher (`crewmill watch --all`)

The watch tick runs the direct watch routes below, so no scheduled agent audit is needed.

For a manual audit, run:

```
~/.local/bin/crewmill watch --all
```

Each line is `ACTION|INCIDENT <kind> <subject> <word> <minutes>`: fixed words, subject IDs and numbers only, never a title, note or reason (these lines reach a model).
From `state.json` (no network): `pr-waiting` (ready or queued over 30 minutes while a slot is free, 20 for a priority pull request), `smoke-red`, `landing-health-red` (the project's `actions` hook reported `landing:health` as `failed`: `landing-health-red landing:health <reason> <minutes>`, aged from the hook's `since` (kept as the collector-only `failing_since`), or from when the factory first saw it failed when that is missing, invalid or in the future; the reason is kept as the collector-only `landing_reason`; a reason outside `[a-z0-9-]` prints as `unknown`; for the lead, once per reason, cleared when the hook reports `ok`), `gate-budget` (only a gate on main's head; an older one is superseded), `reset-over-cap` (the reset job refused: its ask is open), `train-green-unmerged` (a train PR green for 15 minutes or more and not merged, since Mergify takes up to about 10 minutes to land a green train; green means every job a train needs to land has succeeded and no check failed or is unfinished; none is said while the project's `merge-freeze` probe reports the base frozen, and the 15 minutes start again when the freeze lifts), `train-red` (a train's checks failed or timed out, with the failed jobs and the run; a cancelled job (unless its annotation says it hit its `timeout-minutes`, which Actions also reports as cancelled), the roll-up that failed only for it, `train-watch` and advisory jobs are no failure, so a batch Mergify superseded is silent, until the fold has a `failure_class`; a red train that a newer one replaced counts as closed, here and for `train-red-unclassified`), `train-stalled` (checks pending over 45 minutes without any CI job starting or finishing, measured from `ci_activity`, the latest job `startedAt`/`completedAt` in the rollup, falling back to `since`, or over 10 minutes with no verdict: no check run, or a needed job not succeeded while none is failed or unfinished), `pr-blocked` (the scheduler blocked a ready pull request; routed to the owner's builder role), `train-red-unclassified` (the lead's: red 15 minutes with no class), `failure-class-new` (the first train to carry a class and, once more, the second, each within 2 hours of its last change; routed to the lead, each line once), `issue-no-seat` (for the lead, once for each issue and role label: an open backlog issue no builder seat can start, `issue-no-seat issue:<N> retired|no-seat|capability <role or capability>`; a role label with characters outside `a-z`, `0-9` and `-` prints as `unknown`), `issue-never-starts` (for the lead, once for each issue and cause: any other open issue dispatch skips for a lasting cause, the status report's `Dispatch never starts` list, `issue-never-starts issue:<N> <cause> 0`, with only the issue number and a fixed cause code printed), `issue-depends-unread` (for the lead, once for each issue: an open backlog issue with a `Depends on:` line that names nothing dispatch reads, so it starts without waiting, the status report's `Unread Depends on lines` list, `issue-depends-unread issue:<N> unread 0`, with only the issue number printed), `agent-error`, `factory-idle` (Paseo reports agents, none works, no PR or train is open), `ask-open` (for the lead, past due or over 2 hours) and `collector-stale`.
A green merge queue draft stacked on one that still runs is not unmerged: Mergify merges a stack in order.
`crewmill watch` prints `NOTE train-waiting train:qN waiting on qM` for it instead (`--all` leaves `NOTE` lines out, so they wake nobody), and the 5 minutes start when the last draft ahead of it moves.
While the GitHub collector's last run failed (its heartbeat is `ok: false`: the quota floor skips its runs, say), the trains and pull requests in state are as old as its last good run, and a draft that merged since still reads pending.
The `pr-*` and `train-*` ACTION lines then wait: the watch prints `NOTE state-stale collector:github since <HHMM>Z` instead (a NOTE, so `--all` leaves it out), and from 30 minutes of failing adds `ACTION collector-failing collector:github failing <min>` for the lead.
The lines come back with the first good run.
The same rule suppresses `review-waiting` while GitHub state is stale.
Probes of things the state does not hold: `health-not-ok` for production or staging, `staging-push-red` for the latest push-triggered Staging run, `main-push-red` (below), `review-gates-red` for each failed Review gates run, `merge-bypass` (an INCIDENT line, only while the variable MERGE_QUEUE is `mergify`: a main commit since it was set that was not merged by `mergify[bot]` from a pull request whose exact head had a green `Review gates` of the review-gates App, reason `not-mergify`, `no-review-gates` or `no-pr`), and `merge-bypass-unreadable` (an ACTION line, `merge-bypass-unreadable <step> stale <min>`: a read of that probe has failed for 30 minutes, including a 404 or 403 on the repository's variable list; the variable is read from that list, and absent from a complete list means unset; it clears on the first full read), `quota-low` (below), `ci-host-unreachable`, and the nightly full run (the scheduled runs of `ci.yml` on main, and the dispatched runs of it titled as the nightly). The CI hosts' power (the product's declared `hardware` watch probe, INCIDENT lines, one curl per host to its node exporter on port 9100, no login): `hw-psu-ac host:<name> fed <n>` (fewer than two power supplies report an input voltage and current), `hw-psu-state host:<name> odd <n>` (the Status or a PG Fail sensor is not 1), `hw-sensors-stale host:<name> missing 0|stale <seconds>` (no sensor file, or none written for 15 minutes), `hw-exporter-down host:<name> down 0` (twice in a row, and only when something else answered in the same run). The root collector's file adds `hw-psu-redundancy host:<name> ok <n>`, `hw-sel-ac-lost host:<name> events <n>` (AC-lost events of the last 24 hours), `hw-battery host:<name> faults <n>`, `hw-collector-stale` and `hw-collector-failed`, for the hosts in the product's `runner.rootCollectorHosts` settings.
The project's hardware hook decides when to report CPU pressure.
We recommend sampling CPU pressure (`some`, from the exporter's cumulative stall time) and host load at every tick.
Send an alert only when pressure stays above 40% and load stays above 80% of the host's CPU thread count throughout the same 15 minutes.
A shift from idle to busy starts a fresh joint window.
If load or thread count is unreadable, keep the pressure-only rule and append `load-unreadable`.
For sustained high pressure with spare capacity (for example 51% pressure and load 21 on 72 threads), return a NOTE instead, naming throttled containers when exporter counters identify them.

```text
ACTION hw-cpu-pressure host:<name> busy <percent>
ACTION hw-cpu-pressure host:<name> busy <percent> load-unreadable
NOTE hw-cpu-pressure host:<name> busy <percent> load <load> threads <threads>
NOTE hw-cpu-pressure host:<name> busy <percent> load <load> threads <threads> containers <name>[,<name>...]
```

Use a configured host, integer percent from 0 to 100, nonnegative decimal load (up to six digits on either side of the point), and a positive integer thread count of up to six digits.
List at most 16 container names, each 1 to 64 ASCII letters, digits, dots, underscores or hyphens starting with a letter or digit.
The original ACTION still works and shares its hourly reminder with the marked form regardless of the percentage.
A tick without the alert ends that reminder.
The watch keeps the latest NOTE per host in `crewmill status` for 24 hours and prints a named NOTE locally at most once per host per rolling 24 hours.
An unnamed reading appears only in status.
Neither NOTE wakes the lead.

A project's own probe can add kinds of its own: the project file declares each under the probe's `alerts` with its route and interval ([the project file](../../docs/guides/project-file.md#project-declared-hooks)), and the watch runs every such probe on each `--push` pass (`declared-alerts.ts`), with the factory home and the time as arguments, and keeps its output only when every line is in the fixed grammar for a kind it declared; otherwise (or when it declares a factory kind, or the pass's 60-second budget is spent) the watch prints `Declared watch probe <id> failed: <reason>`, exits 1 and keeps those kinds' send times.
A repeated reminder the lead already knows about may be acknowledged with `crewmill ack <kind> --until <utc> "<note>"`, at most 7 days ahead, for the kinds `actions-budget`, `main-green-overdue`, `main-push-red` and `staging-push-red` only.
While it holds, the watch records that kind's due lines as delivered and logs them instead of sending them, and each comes back at its interval once it ends (`watch-acks.json` in the factory home).
`crewmill ack list` shows the acknowledgements with their notes, `crewmill ack clear <kind>` ends one, and `crewmill status` lists them without their notes, since a note is free text from whichever session ran the command.
Security, outage and once-only alerts (such as `merge-bypass`, `factory-release-ci`, `main-revert`, `review-gates-red`, `smoke-red`, `health-not-ok`, `agent-error` and the collector incidents) cannot be acknowledged: an acknowledged line counts as sent, and any session can run the command.
When the account's Actions budget stops hosted jobs ("The job was not started because an Actions budget is preventing further use.") or its artifact storage quota stops uploads ("Failed to CreateArtifact: Artifact storage quota has been hit."), every run fails at once; the watch treats that as one incident (`actions-budget.ts`).
It judges each run a `review-gates-red`, `nightly-red` or `main-push-red` line names from its failed jobs' annotations: a run whose every failed job was refused that way, or failed only because such a job left something out (a roll-up job, the main-health evidence job, or an artifact action that found no files), is held: its line, the nightly's `nightly-new-failure` lines and a push's revert are dropped and counted.
A run with any other failure (a failed test step, a job without annotations) alerts as before, and so does one that cannot be read.
The lead gets one `INCIDENT actions-budget github:actions open <n> alerts held since <time>, causes <budget and quota>` line, again every 24 hours while it lasts, with the owner step (Settings, Billing and licensing, Budgets and alerts), which names both fixes; a second cause joining an open incident, or a growing count, is not a new message; `crewmill status` shows it.
It also publishes and resolves the corresponding `incident:actions-budget-quota-<utc>` subject in the project event log as `collector:actions-budget`, which queue wait accounting trusts alongside manual outage incidents recorded by the current desk session on the roster.
GitHub is read outside the state's lock, so a watch never waits on another's reads.
It ends when a job the budget did not start has started again in one of the newest finished runs of the same workflow that succeeded or failed (skipped runs, which a workflow can start for every comment, are not read; on whatever runner the project now gives it; when that blocked run can no longer be read, any job on a GitHub-hosted runner started after the block counts) and an artifact is created after the last quota block, checked at most every 10 minutes; a block from before that recovery does not open it again.
The safety net holds a red run judged that way without investigating it, and main health counts it as `skip`, so it neither turns main red nor clears it.
When GitHub Actions `GITHUB_TOKEN` hits the installation API rate limit (HTTP 403), multiple `Review gates` runs fail together (`installation-rate-limit.ts`).
The watch judges each `review-gates-red` run fail-closed from its failed jobs' steps, annotations, and bounded job logs: any real failure, mixed failure, multi-step failure, oversized/truncated log, or unreadable job still alerts as `ACTION review-gates-red`.
Runs that failed strictly on installation HTTP 403 are held in `review-gates-rate-limit.json` and emitted as one grouped `ACTION review-gates-rate-limit github:installation-403 open <n> review-gates-red alerts held since <time>, cause installation-http-403-rate-limit` alert to the lead (repeating at most daily while open), clearing once a subsequent `Review gates` run succeeds.
When a pull request's requested checks or matched `Review gates` run failed strictly on installation HTTP 403 (and no newer `Review gates` check run concluded on the head), `crewmill-task request-checks` and `pr-mover.ts` allow automatic retry after a bounded exponential backoff (5, 10, and 20 minutes) capped at 3 retries per head (`rate-limit-retries.json`, compare-and-swap guarded); genuine test, lint, and review-gate failures are never treated as retryable 403 failures.
A standing `hw-battery` fault may be acknowledged with `crewmill ack hw-battery host:<name> --until <utc> "<note>"` (at most 30 days ahead; `crewmill ack list` and `crewmill ack clear hw-battery host:<name>` inspect or end it; stored atomically in `hw-ack.json` in the factory home).
The acknowledgement binds to the exact live battery fault set (sensor and state), suppresses `INCIDENT hw-battery` while unchanged and unexpired, and emits `ACTION hw-battery-acked host:<name> faults <n>` once every 24 hours (never including the note); any fault-set change, a clean read (0 faults) or expiry ends the acknowledgement permanently so the next fault alerts as an `INCIDENT` at once, while an unreachable host or stale/failed collector keeps the acknowledgement and still reports its own `INCIDENT`.
All `hw-*` ACTION and INCIDENT lines are routed directly to the lead in `watch-notify.ts` and deduplicated across watch restarts in `watch-notified.json` (repeating every 24 hours while still open, `hw-cpu-pressure` every hour); count-bearing incidents (`hw-psu-ac`, `hw-psu-state`, `hw-psu-redundancy`, `hw-sel-ac-lost`, `hw-battery`, `hw-battery-acked`) include their count in the dedup key so any count change alerts immediately, while staleness and outage lines (`hw-sensors-stale`, `hw-collector-stale`, `hw-collector-failed`, `hw-exporter-down`) ignore elapsed seconds.
`nightly-red` says the latest finished nightly did not succeed; `nightly-new-failure` names each Firefox or WebKit spec file (`spec:webkit.ai-image.spec.ts`) and each job that reported none (`job:lighthouse`) that it failed in, read from its failed jobs' logs (an engine job whose log cannot be read is named as a job, and the run is read again after an hour); `nightly-missing` that none has finished for 36 hours; `nightly-unreadable` that GitHub has given none for 36 hours (since the time kept in `watch-nightly` in the factory home).
`main-push-red` is one line for each failed, timed-out or never-started CI run of a push to main since the last green one, ending `landings since the last green run: #<first>..#<last>`: the first and last pull request, in landing order, landed after that green run up to this one.
Only a green run clears it; a cancelled or unfinished run is unknown, neither red nor green.
The range is `unknown` when the last 100 runs hold no green one or the commits cannot be read.
Staging deploys on demand only since 2026-12-03, so `staging-push-red` gets no new runs to read: whoever dispatches a staging run watches it.
A probe that cannot run says nothing: an unreachable GitHub is not a red staging.
`crewmill watch` without `--all` or `--push` prints only the state lines.
With `--only`, a pass runs only the probes that can give one of its kinds (`watch-operations.ts`).
A pass that keeps none of the push-and-nightly hook's kinds (`health-not-ok`, `ci-host-unreachable`, `staging-push-red`, `main-push-red`, `main-revert`, `actions-budget`, `review-gates-red`, `review-gates-rate-limit` and the four `nightly-*` kinds) does not run that hook.
The quota is read only for `quota-low`, the Actions budget only for its incident and the run kinds it can hold (`BUDGET_KINDS`), and the merge bypass, queue draft, scratch root, backup, contract test time and launchd job probes only for their own kinds.
`contract-test-slow` reads only the factory home's `contract-test-times.json` (`contract-times.ts`): one line for each contract test whose slowest of the installation's last 20 contract runs used over 80% of its time limit, `contract-test-slow contract-test:<hash> slow <percent> Contract: project <n>: a test in <file> took ...`, naming the test's file but not its name, which is code of the head under test and which `crewmill status` shows; to the lead once for each test ([Contract runs on the installation](../../docs/contributing/ci.md#contract-runs-on-the-installation)).
Without the hook's answer, a `--push` pass tells the hardware probe that something else answered when GitHub answered the quota read, which costs no quota; `--all` still asks the hook for its reachability check before it runs the hardware probe.
While a scheduled fleet tick is running, `crewmill fleet` prints the oldest live tick's wait on stderr and Watch includes it in a stale readiness incident.
After three minutes the tick writes the same detail to stderr every minute.
The step follows the longest running child at each level under the runner-fleet hook.
The wait is the elapsed time of that command in seconds, capped at the tick age.
Only known command names appear, with `other` for unknown executables.
A tick removes its PID and start time marker from the project home on exit, and readers check the process age and state in case it was killed.

The fleet controller reports sustained GitHub failure separately: Platform hears at three consecutive failed passes or 15 minutes, and the desk hears after an hour.
A successful pass clears the outage.

### Direct sends (`watch/install.sh`, `crewmill watch --only <kinds> --notify`)

The watch job handles alerts directly.
Watch can wake an unloaded lead once per pass with a batch of notices after the runtime confirms the roster session is unarchived and no other lead of the team is awake.
A refusal leaves the notices due and logs the reason.
`watch/install.sh` installs a launchd job (every 2 minutes) that runs `crewmill watch --push --only routed --notify` (`--push` adds the staging and main push-run probes: `staging-push-red`, `main-push-red`).
The routed list includes environment health, CI host reachability and merge-bypass checks.
The declared `mergify-queue` and `mergify-bypass` product probes report queue CI and review proof findings.
A project that can freeze merges declares a `merge-freeze` probe: it takes the factory home and an ISO time and prints `{"frozen":true}` or `{"frozen":false}` for its base branch.
The watch asks it only while a train is green, keeps the time of the last `true` in `merge-freeze.json`, and treats a probe that fails as no answer.
The merge-bypass probe keeps verified commits from its latest scan so it needs no repeat check reads for those commits.
A merge-bypass finding goes to the desk once per commit and reason, and an unreadable probe goes to the desk once until it recovers.
Every agent and job shares one `gh` login, so the job also reads `gh api rate_limit` (free) and sends the lead `ACTION quota-low quota:github-rest|github-graphql resets-<HHMM>Z <percent left>` once for each limit window with under 30% left.
Each due line goes by its subject, with `paseo send ... --no-wait`.

Any factory pass that meets a cause it cannot handle raises it with `escalate(paths, key, {what, evidence, tried, decide}, now)` (`escalate.ts`), keyed by the cause, each time it still sees it.
The causes live in `escalations.json` in the factory home, under `escalations.lock`, and one not raised again for 30 minutes is dropped; raised again later, it counts as a new cause.
Only the routed watch job (`--only routed --notify`) sends the lead `ESCALATE: <what>, <evidence>, tried: <what was tried>, decide: <what the lead should decide>` once per key, and again only while the cause is still raised four hours later.
Fields are one line each, at most 300 characters, and text that looks like a secret is withheld.
The self-watch job never sends them, and the lead's `crewmill watch --all` shows the raised `escalate` lines, so a stale watch job hands them back to the lead's watcher.

- `smoke-red`, `landing-health-red` (once per reason), `health-not-ok`, `app-product-checkout`, `collector-failing`, `collector-stale`, `agent-error` and `ci-host-unreachable` go to the desk once until the condition clears.
  A collector heartbeat older than ten minutes is deferred while both its own age and a measured live collect PID are younger than the periodic run ceiling.
  The watch prints `NOTE collector-stale collector:<name> held <min>` for a deferred one, and that held line keeps the alert's send mark, so a collect tick that drifts between live and absent around the watch tick does not send the same `INCIDENT` again.
  The mark clears only once the heartbeat is fresh, so a later stale episode alerts again.
  The shared collect launchd label comes from the installation root's reviewed product settings, including named or legacy installation prefixes, so all secondary projects probe the same job.
  An absent, overdue or unreadable tick, or a running retry after a failed exit, leaves stale heartbeats eligible for alerts.
  A collector whose heartbeat reached the ceiling still alerts during a live tick, as does the separate GitHub collector failure lasting thirty minutes.
- `factory-release-ci` goes to the lead once per blocked head and conclusion, using the updater’s existing factory main push-CI check.
  `crewmill status` shows the installed and blocked commits from the updater’s last verdict.
- `runtime-down` goes to the lead once while the runtime's daemon stays down past 15 minutes, and once in the half hour after it is back (see "Agent runtimes").
- `host-unanswered` goes to the lead when a remote host with the project's turns has not answered the supervisor for 5 minutes, again every hour while it lasts, and once when it answers again; a host is told at most once an hour (see "Remote hosts").
- `job-failing` goes to the desk once per failing launchd job until recovery.
  It covers installed `io.github.crewmill.*` jobs that have a failed exit or stale output and no recent successful run.
  An idle job alerts when more than two scheduled intervals have passed since the last observed run or log output, with a 10-minute minimum.
  The line includes the observation time, or says the counter still reads zero.
  For a periodic job with a live launchd PID, the current run's age takes precedence over output and run-counter progress.
  Its ceiling is the greater of 30 minutes and three scheduled intervals, with a 33-minute minimum for recycle's multi-project pass (the first whole-minute boundary past the reported 32-minute healthy progress gap).
  The watch compares the measured age to the ceiling in milliseconds and prints the elapsed whole minutes in an alert.
  If `ps` cannot read its elapsed time, the watch retains the observed start for the same PID and run count.
  If every process-age read fails, the ceiling is measured from the first observation of that run.
  For KeepAlive jobs, it reports a missing live PID or at least two crashes observed within 10 minutes.
  When the run counter advances, launchd gives watch only the latest exit, which counts if it was nonzero or signal-terminated.
  A clean exit, such as a planned factory release change, leaves the crash count alone.
  The collector checks the watch job so that job can fail and still be reported.
- `pr-waiting` goes to the pull request's owning builder, or to the log when no owner can take it.
- `approved-waiting` goes to the live owning builder, or to the lead when no live builder owns it, once per head and set of conditions, when a pull request the factory asked Mergify to queue (or labelled `queued`) has waited 20 minutes, counted from the later of the request and the check's end (`queueDeadSince`), with a required queue check that ended without success, or that never ran while no check run on the head still runs (the collector's `queueDeadChecks`; a commit status is no running check); the line names each condition, such as `check-success=Pre-queue checks (cancelled)`, and a pull request labelled `dequeued` and not `queued` is not waiting.
- `runner-pool-wait` goes to the live owning builder only, never to the lead, once per head and pool, when one of the pull request's CI jobs has waited past its pool's limit for a self-hosted runner while every online runner of that pool is busy ([runner pool waits](#runner-pool-waits)); with no live owner it is logged.
- With `checks.request`, the watch tells the live builder once per head and kind, and tells the desk once if no builder is live, even if the builder received an earlier notice.
  It raises `checks-not-requested` when a ready head with passing cheap checks waits for a request for 30 minutes (15 for priority), and `checks-missing` when a GitHub read started after the grace period finds that a requested or required check never ran.
  Earlier reads stay a wait until the collector refreshes the checks.
  The recovery scan independently hands an approved or queue-requested head with a gone owner to a builder seat.
- `pr-deadline` goes to the live owning builder only, once per deadline, when the pull request mover gives it until a time to push the fix of a `CHANGES` verdict or to complete a Self-check that names another head ([below](#the-pull-request-mover-pr-moverts)); `pr-unrouted` goes to the lead once per head, cause and reason when such a fix could not go to a seat (no seat free, a free seat the task runner cannot start yet, none took it, the take-over seat missed its own deadline, the hand-off was refused, the round limit is spent, or no open issue of a builder area is linked).
- `pr-conflict` goes to the owning builder once per head when a ready, approved or queued PR conflicts with the base and its other queue checks pass or cannot start until the conflict is resolved; with no builder role owning it (the lead's own pull request, or one with no owner markers) it goes to the lead, marked `priority:` when the PR has the train-priority label.
  Once the base is merged, a clean merge keeps the approvals, the factory asks any re-review the new patch owes (`review-ready`), and auto-queue queues it on approval.
- `merge-base` goes to the live owning builder only, once per head, when an approved pull request still conflicts with the base past the [pull request mover's](#the-pull-request-mover-pr-moverts) limit, a conflict dequeue included, and names up to ten conflicting files from a merge of the head with the base's tip; with no live builder owner it is not sent, and the hand-off passes give a gone owner's pull request, or the lead's own, to a builder seat.
  The GitHub collector refreshes these PRs in its batched rollup, so a change to the base alone can surface a conflict.
  `crewmill status` shows the blockers alongside approved PRs and queued PRs waiting for a draft.
  Ten minutes after a head is ready (the clock restarts on each push, so the head has not moved for that long), a review it owes that nobody asked for is asked by the factory (`review-ready`; a draft's is the [pull request mover's](#the-pull-request-mover-pr-moverts)) once the Draft checks passed on that head (a green the check notice told for it, or else the head's own Draft runs) and the Self-check for that gate is complete.
  A red the check notice told is read again too: it records what was told, and a later run's green is told only to a live owner, so a red told before its owner ended would otherwise stand for a green head.
  The factory writes the `Head:` line itself only when it is missing from an otherwise complete Self-check, or names an earlier head whose own change is this head's, each against its merge base (the approval-carry rule), or an earlier head of its own since which every commit of the pull request's own is a merge (the mover's rule 1, which covers a merge that resolved a conflict); then it asks.
  The two compares of the base with each head that rule reads are read once per head in a pass.
  Otherwise `review-self-check` tells the owning builder, or the lead when no owner is live, exactly what the Self-check lacks, once per head and gate; at most ten pull request bodies are read in a pass.
  `review-ready.json` keeps each such head so it is not read again: one already told about waits for its owner to ask the review, and one whose Draft checks were not green is read again after five minutes.
  `review-waiting` goes to G5 after two hours waiting on the current ready head, and the review is then asked whatever the Self-check says.
  It goes to G6 as soon as G5 has approved a head that needs G6, queued, ready or still a draft awaiting auto-queue, and, like G5, ten minutes after a ready head settles with green Draft checks and a complete G6 Self-check (`review-ready`), with two hours on a ready head that G5 has not reached yet as the fallback that asks whatever the Self-check says.
  For a priority pull request the Self-check wait is 20 minutes: a `review-ready` head past it is asked once its Draft checks passed, whatever its Self-check says, and a head that needs G6 only by its paths has them read after 20 minutes instead of two hours.
  A head needs G6 when its labels say so or when the paths it changes match the product's own rule (`guarded-paths`, the rule `Review gates` applies).
  G6 is also required after an incomplete file read or when the PR reaches the gate's 300-file limit.
  The collector reads the paths when G5 approves, `crewmill status` lists such a pull request under "waiting for review" (or in the queue) as "waiting for G6" with its other queue blockers kept, the builder check-in says the same, and `labelsNeedG6`, `g6Needed` and `g6Missing` in `review-facts.ts` are the one factory copy of the decision.
- `pr-stalled` goes to the lead as a `DECISION` once per head and state, when the [pull request mover](#the-pull-request-mover-pr-moverts) has no action left on a state that has outlived twice its limit; the hint names the pull request, the state, its age and what was tried.
- `review-queued` goes to the lead once per review request and reason when a request has stayed queued `notices.reviewQueuedMin` minutes, and again when the reason changes ([a review that stays queued](#a-review-that-stays-queued)).
- `ask-open` goes to the desk as a decision.
  `gate-budget` and `reset-over-cap` stay in the log because the reset job acts or opens an ask.
  `factory-idle`, `train-red-unclassified` and `rm-recycle-due` stay in the log.
- `train-red`, `train-stalled`, `train-green-unmerged` and `pr-blocked` go to the live session of the pull request's owner role, or of each member's role for a train.
  The owner role is that of the `factory-owner` ID; for an ID the roster never gave a factory role, or none, it is the builder the `factory-owner-role` line names, else the builder the branch is named for (`platform/...`), on a pull request of this project only (`factory-owner-project`, above).
  Dequeue and queue-red notices go to the affected pull request's live owning seat.
  The desk hears when the seat is absent or Mergify reports a repeated dequeue for that pull request.
  For a Mergify queue draft only the pull requests it checks count (its title names them); those queued ahead have drafts of their own.
- A session in `error` at its usage limit (Claude's `You've hit your ... limit · resets <time> (<zone>)`, Codex's `You've hit your usage limit. ... try again at <time>.` in the Mac's own zone, or Antigravity's third-party warning in Paseo's last error) gets one queued `limit reset, resume from your handover` prompt 3 minutes after the reset, once for each error, and `watch.log` says so (`limit-resume.ts`).
  That covers every session with the project's team label (`project.team`), on the roster or not, except a retired role or one whose role has a newer session; `limit-resume.off` in the factory home stops it.
  A roster agent at its limit is not an `agent-error` until 20 minutes after the reset: then the resume did not take.
  Any other error is `agent-error` at once.
- `recycle-due` goes to a standing session (G5 or G6) over the notice, asking for its `RECYCLE-OK` handover line at its next safe boundary.
  Builders are never measured or told: each task gets a fresh session (the task runner, below).
  A role named in `autocompact-roles` in the factory home (one per line, the owner's autocompact trial) gets no `recycle-due` line; `recycle.log` still notes it, and the recycle job is unchanged.
  `crewmill recycle` replaces an idle standing session on that line (the lead, 2026-12-04), in the middle of a task too, but never while a test run of the session is alive on this machine; a mid-task claim goes to the new session.
  Each reads its own handover: `g5-reviewer-2.md` or `g5.md` for G5 and `g6.md` for G6, each on its entry of the table below and with its fixed prompt.
  Their line is `RECYCLE-OK <item> <utc>`, then the end of the line or a colon and any prose, with the time as `YYYY-MM-DDTHH:MMZ` or `YYYY-MM-DD HH:MM UTC`.
  The item is one word (`pr:N`, `issue:N`, `#N`, `role:g6`, a name), `G5` or `G6` and a session ID, or left out.
  A gate's line must be within 5 minutes of its last turn, not 15, and its successor's prompt says to write it last: a review's subagent or monitor is not a process the job can see.
  A line the job cannot take is sent back to the idle session that wrote it, as `crewmill send` would, which is asked to make a good one the first line as its last act.
  That is a line that is malformed, is dated ahead, is older than the session's last turn by more than that slack (stale), or would count but is not the first line.
  Each line is told of once (`recycle-told.json`), and again after a send that failed.
  A predecessor's line is not told of, nor is a working session, and in dry mode the job only logs what it would send.
  The old session must run on a provider and in a mode of some entry of the table (a mode is checked with its provider: Codex's `full-access` is not Antigravity's), in a worktree under the reviewed roots; a session Paseo lists with no provider is refused.
  A reviewer refused for its mode or worktree does not stop the rest of the tick.
  They share the main checkout, so only a second live session of the same role stops their replacement.
  The job never writes a gate's roster row: after replacing one it sends the lead the exact row to change, again at most hourly while the roster names an archived session, and `roster --write` rewrites nothing until the lead has applied it.
  The lead and the retired release manager are never replaced.
  Each role starts on an entry of `ROUTES` in `recycle.ts` (the capacity router): an ordered list of provider, model, thinking and mode.
  The order is the owner's (2026-12-16): Claude models wherever possible, with other providers only as failover.
  The desk: Antigravity `claude-opus-5-5`, then Claude `claude-opus-5-6`, then Codex `gpt-6.2-astra`, then Antigravity `gemini-4-neon`.
  Every builder: Claude `claude-opus-5-6` in `auto`, then Claude `claude-sonnet-5-6` in `auto`, then Codex `gpt-6.2-sol` in `auto-review`, then Antigravity `gemini-4-neon` in `full-access`.
  G5: Claude `claude-opus-5-6`, then Antigravity `claude-opus-5-5`, then Antigravity `gemini-4-neon`, then Codex `gpt-6.2-astra`.
  G6: Claude `claude-opus-5-6`, then Antigravity `claude-opus-5-5`, then Antigravity `gemini-4-neon`.
  The order applies to new and replaced sessions only.
  The headroom router (`router.ts`) picks the account a new or replaced session of a builder, G5, G6 or the desk starts on, and the role's first entry on that account.
  Hard rules rule an account out first, as before the router: G6 never on Codex, an ended subscription, an account reserved for other roles, a limit seen in an error, and a reading at 85% or more of its 5-hour window or 90% or more of its week.
  An account whose use projected at its weekly reset, with one more session of the role, passes the 90% target is ruled out next, unless it is the last option; with no fresh projection, the reading against its pace line stands in for it, and an account with no reading at all ranks after any account known to be within target.
  The preferred accounts (Claude and Antigravity Claude) come first while they stay within target, then the others by headroom, with the role's own order as the tie-break inside a 10-point band.
  Starts already placed in the same tick divide an account's headroom, so the starts of one tick spread across accounts in proportion to headroom.
  A role keeps its account for at least 60 minutes unless a hard rule fires on it, and after that switches only to a better tier or an account better by more than the band.
  Reviews and builder starts wait when all eligible accounts are limited.
  Status gives the reason and the earliest reset across those accounts.
  A standing seat still starts on its first entry when only reported errors rule out every account, so the watch job can resume it after reset.
  An idle review whose last answer is the provider's third-party quota warning releases its slot and retries the same request on another account, keeping its round and launch budget.
  A second refusal on the same request ends the review and asks the builder to request it again.
  The countdown starts at the warning and an unreadable countdown holds the account for one hour.
  Every start the router routes writes a `route:<role>` note to the event log, with the reason in plain words and the account it holds since when: the router's memory of each role's choice, so it survives a restart.
  The security seat (G6) never gets a Codex entry, whatever the table says: the OpenAI cyber filter blocks security reviews.
  An account is limited until the reset its sessions' usage-limit errors name, kept in `capacity.json` in the factory home until that reset passes.
  The factory reads Claude and Codex limits from Paseo agent records.
  Antigravity Claude and Gemini use separate quota accounts.
  The Antigravity third-party warning limits Claude models on Antigravity until the native error's timestamp plus its reported duration.
  Paseo displays that warning as assistant text, so the factory reads the provider error step from the local conversation database.
  Automatic session replacement and resumption still require Paseo to report the session in error.
  The Gemini CLI reports API quota errors on a failed turn, and Devin's quota wording is still unknown.
  A session in `error` at its usage limit with its reset more than an hour away, in a role with another entry that has room, is replaced from its handover on that entry, with no `RECYCLE-OK` line to wait for, under the same guards as any replacement; a nearer reset is left to the watch's resume.
  A builder that is idle on Antigravity or closed while holding a claim or PR is replaced the same way when its account is at a known limit: one seen in an error or `capacity.json`, or a reading at 100% current use (the rule the router refuses an account by).
  A closed one is replaced rather than woken there, but only past the same gates as any closed session (a wake still in its grace, a finished task, no work held); a closed one that cannot move (a near or past reset, no other entry with room) gets the ordinary closed handling, and one whose state changes before the start is left alone.
  When an open product pull request that names the replaced builder's task issue is owned by a session of another builder role, the successor's prompt names it and tells it to adopt that pull request (or ask the lead to hand it over with `--to`) instead of opening a second one (issue 505).
  A closed unarchived roster session (enabled in factory seat state) that still holds a live claim on an open issue, an open pull request, or a pending active Paseo heartbeat is revived in one tick under the same guards, transferring any open-issue claim to the new session: a valid `RECYCLE-OK` handover gets the usual replacement, and any other handover gets a fresh session that reads it with mid-task guidance.
  A closed session with no held work and no `RECYCLE-OK` line is left alone.
  A working session is never moved to another provider.
  `crewmill capacity` prints each account (limited until when, at a usage limit, or free) and, in plain words, where each role would start now and why (for example "backend-a would start on claude/claude-sonnet-5-6: claude projects 41% at reset vs codex 165% (over target) (preferred and within target)"), and changes nothing.
  Under each account it prints the weekly use, the routing pace line and the even pace, the burn over the last 6 and 24 hours, the use projected at the weekly reset, the working sessions open at the latest poll, the learned cost per working session-hour, and the projected use at reset with one more session of each role that can start there (`usage-projection.ts`).
  These come from `usage-history.jsonl` in the factory home: each usage poll of the collect tick appends the readings it got and the open working sessions (each session of a team the project registry lists, by account and role, named by its first 8 characters), and polls older than 8 days are dropped.
  The working sessions leave out each team's standing seats (its report-only roles, such as the desk and the standing G5 and G6 seats, unless the session carries the `review` label of a per-review session) and every session of a team outside the registry, so their open hours do not dilute the cost of one more builder session.
  A burn is the change in use over its span, drawn on a straight line between the readings around the span's start, with the weekly window's start counted as 0%; it is unknown when those readings are further apart than a quarter of the span.
  The projection carries the 24-hour burn to the reset, or the burn since the reset when the history is too thin for it.
  It uses the account's own readings, not counts of factory sessions, because some accounts are also used outside the factory.
  The cost per session-hour is the use between polls over the working session-hours across them, leaving out polls with no working session on the account; a role's session length is the mean of its ended sessions, once three have ended.
  A missing reading, one older than 30 minutes (or four polls), and a figure the history cannot support print as unknown, never as zero.
- `gate-recycle-ready` goes to the lead, at most hourly for one session, when an idle (or unloaded roster) G5 or G6 session's handover starts with a `RECYCLE-OK` line of its own and the recycle job has not replaced it (it is off or dry, or it refused: `recycle.log` says why).
- `duplicate-seat` goes to the lead once for each older session, when a configured report-only role has a session older than another one with the same role label.
  The recycle job only reports these and never archives one: it writes the older sessions' first 8 characters in `duplicate_seats` on the role's `agent:` subject, and clears them when the duplicate is gone (a role whose ages it could not read keeps what it has).
  The state word is `id:<8 characters>` of the older session, so a second duplicate is a new line.
- `watch-history-unreadable` tells the lead once until the watch can read its schedule or sweep history again.
- `schedule-missing` goes to the lead once per lapse for each runtime schedule in `ops.runtimeSchedules`.
  The watch keeps the last run across a completed or missing schedule and starts a two-interval grace period when it has never seen a run.
  A successful run clears the alert.
- `disk-falling` reports two successive drops in free space across three consecutive UTC days with successful sweep passes.
  Each completed UTC day's last measured pass counts, including a dry pass.
  The total drop must reach the larger of 1 GiB and 1% of the filesystem's capacity.
  A partial workspace pass contributes completed removals to the weekly tally and leaves out the disk sample.
  The weekly reasons come from the most recent daily inventory with kept items, since a quick pass logs only changes.
  The lead gets one line per decline with the latest scratch ranking, which can be partial when a pass runs out of time.
- `sweep-week` sends the lead one line for the previous Monday through Sunday UTC when there were completed passes, including weeks with zero deletions.
  It gives the totals, the latest keep reasons and measured space at the first pass and the latest one.
  Scratch and workspace commands copy their own output into bounded logs in the factory home (`scratch-passes.json` and `workspace-passes.json`, at most 360 passes each over 15 days).
- `disk-low` goes to the lead once if measured free space on the checkout filesystem stays at or below five percentage points above the builder floor after the sweeps.
  Each project watch waits up to 75 minutes for missing reports from the two hourly jobs, then reports any missing pass as well.
  Recovery on another checkout does not clear this wait.
  The notice includes the change in available bytes during each pass and the largest measured kept folders and reasons.
  The filesystem can have other writers during a pass.
  Private sizes on macOS exclude shared storage, and other hosts report apparent sizes only.
  A reading above that band resets the notice.
- `scratch-root-refused` goes to the lead, at once and then hourly, while the scratch root is one `recycle` would refuse, so that its new sessions would start without `FACTORY_SCRATCH` (a stray repository at the root did that for seven hours on 2026-12-07).
  The state word is the reason (`holds-a-git-checkout`, for one); fix the folder and the line stops, and `recycle.log` names the sessions that started without it.
- `main-push-red`, `staging-push-red`, `queue-draft-no-ci`, `duplicate-session` and `agent-closed` go to the lead.
  `agent-closed` warns every 30 minutes when an unloaded standing role holds work or an unloaded builder has a pending heartbeat.
  An unloaded builder can keep its claim or pull request while it waits.
  Recycle starts a replacement from its handover when the watch has a deferred notice, the pull request has new review, check, queue or landing activity, or the session has a pending heartbeat.
  `queue-draft-no-ci` (`ACTION queue-draft-no-ci #<draft> pr:<N> run:<id|none>`) fires at once when an open Mergify queue draft's latest `ci.yml` run concluded `startup_failure`, or after 10 minutes with no `ci.yml` run at all (at most every 30 minutes while open); dequeue from the top of that stack (`@mergifyio dequeue`) and queue the PRs again in order.
  A standing role the lead or owner stopped with `crewmill seat stop <role> --reason "<reason>"` gets no `agent-closed` line and no session from the recycle job.
  A later `crewmill seat start <role> --reason "<reason>"` enables automatic starts again.
  There is no `builder-starved` line any more: the task runner starts a session beside a ready issue on its own.
- `failure-class-new` goes to the lead once for each train it names, so a class is reported once, and once more if a second train shows it.
- `nightly-red`, `nightly-missing` and `nightly-unreadable` go to the Platform role's live session, and to the lead as an `INCIDENT` line when there is none.
  A red nightly is sent once for its run, even after a re-run; the other two once a day while they stand.
- `nightly-new-failure` goes the same way, once for its class: a class sent within the last 90 days is not sent again, whether or not a green night came between.
- A line with no builder owner goes to the lead as `no owner role named for <subject>`; one whose owner or agent has no live session as `no live owner session: <subject>`.

Each line is sent at most once per subject and state per its interval (`ROUTES`: 10 minutes for green-unmerged, 30 for red and stalled, 60 for push runs and recycle notices, 120 for a blocked pull request; a new run or state is a new message; `watch-notified.json` in the factory home), at most 8 lines per message.
If the roster names an unloaded builder and Paseo confirms it is unarchived, the watch saves the notice's kind and subject in `watch-job.json` for that session.
Recycle includes recent unread notices in the replacement's first prompt.
The watch can deliver them directly if the same session has already resumed.
The task runner archives finished sessions (after a factory landing's revert window), even when they have unread notices or PR activity.
`crewmill send rm` fails with "the RM is retired, send to lead".
Only the kinds in the `ROUTES` table of `watch-notify.ts` are ever sent; every other line stays for the Haiku watcher, which summarises for the lead.
A failed send is not recorded, so the next run tries again; a line that disappears is forgotten, so it is sent at once if it returns.
When the agent runtime's session list cannot be read (a daemon still starting after a host restart), the job logs `session list unreadable: <reason>`, sends nothing to a session that tick and keeps each due line with its last send for the next tick, listing it as undelivered for the lead's watcher; only a recipient missing from a list that was read counts as gone.
`watch/install.sh --uninstall` removes the job.

Before it sends, the job runs `crewmill nightly`.
With a merge-freeze probe configured, the factory admits the nightly at 03:05 UTC on the configured base with `nightly=true` and `pool=<runner.nightlyPool>` (empty for a project with no `runner`).
An active freeze, a release-candidate run (a `Full CI` dispatch on the base or any branch, or any dispatch of the CI workflow on a `release/*` branch or a `release-*` tag, whatever its title), or an active main CI safety net defers it until the hold clears.
The factory runs at most one heavy full run at a time: a release run first, then the safety net, then the nightly.
While the project's release tool keeps `release-window.json` in the factory home (name, branch, opened, expires; written on cut, refreshed on each release step, removed on deploy or `window close`), the nightly and the main CI safety net both wait, until its `expires` and never more than 12 hours after the file was last written.
A damaged window file holds too, for the same 12 hours, as does one that exists but cannot be read, and the factory never cancels a running full run for it: the release tool does that.
A write time up to 10 minutes ahead of the clock counts from now, and one further ahead holds nothing, so no write time stretches the hold past 12 hours.
`crewmill status` names an open window on its `Full CI on main` line, and the nightly logs one deferral per window, not one per refresh of its `expires`.
Because the nightly and the safety net run in different jobs and GitHub lists a dispatched run only after a delay, each also records its dispatch in `heavy-runs.json` in the factory home, under `heavy-runs.lock`, and waits 30 minutes after the other's.
A due safety net that waits on a hold records that too, and the nightly waits while that record is under 15 minutes old, so when both unblock together the safety net starts first.
Each takes `heavy-runs.lock` only to check and write the record, after its GitHub reads and before its dispatch, and a record up to 10 minutes ahead of its own clock still counts (a concurrent job or a clock step), while one further ahead is taken as corrupt.
Once today's nightly has started or been credited, and none waits in the queue, the nightly reads and records nothing more that day.
The factory records the reason and can credit a successful release on the still-current base SHA for that nightly day.
It records any queued nightly it cancels for release priority and suppresses the red for that exact run.
The nightly returns to its daily schedule after release priority clears and retries an unconfirmed dispatch after 30 minutes.
`nightly-dispatch.off` pauses admission.
Projects without a merge-freeze probe delegate nightly admission to the configured product hook.
A project that declares no `nightly-dispatch` hook (trigger `watch-tick`) has no nightly run, and `crewmill nightly` exits 0 without output.

`nightly-overdue` is an incident after 30 hours without a passing nightly or a recorded release substitute.
`main-green-overdue` goes to the lead from 12 hours without a green full run on main, and again every 24 hours while it lasts ([Main health](#main-health-stop-the-line)).
`release-runner-wait` reports release jobs queued without a runner for over ten minutes and lists the run and job IDs occupying the configured release pool.
`queued-no-runner` goes to the lead once per `queued` or `in_progress` workflow run that has an unassigned `queued` job waiting over an hour whose `runs-on` labels no online repository or owner runner carries, naming the repository, run link, workflow, job labels and concurrency group (plus `owner-runners:unreadable` when the token gets HTTP 403 on org runners, or `repo:<repo> runners-unreadable` when repository runners return HTTP 403), and clears once the job starts, a matching runner comes online or the run ends.
It makes two server-side filtered run-list calls per pass (`status=queued` and `status=in_progress`, each with `created<=now-1h`), skips runs whose latest attempt started within the hour, reads runners at most once per repository and owner per pass (only when a candidate job has waited over an hour), and caches per-run job reads for 30 minutes in `queued-runner-watch.json` (re-reading on a `queued` to `in_progress` transition or before alerting from an unconfirmed cached `in_progress` entry), capped at five uncached job reads per pass across both statuses.

### Runner pool waits

A pool is the set of online self-hosted runners, the repository's and its organisation's, that carry every `runs-on` label of a job; a GitHub-hosted label is no pool, and a job no online runner can take is `queued-no-runner`'s.
The routed watch tells a pull request's owner when its job waits on a full pool (issue 3, rule 7), so a wait that is the pool's is not taken for a broken change, and nobody re-runs or pushes to restart it.
The line is `ACTION runner-pool-wait pr:<n> <head>:<pool> <minutes> free:<free>/<total> job:<id>`, with the pool's labels, followed by a sentence that says the same in words.
When the organisation's runners cannot be read (HTTP 403), the pool counts only the repository's runners and the line ends `org-runners:unreadable`, so its sentence says the pool may be larger.
A job's limit is `notices.runnerPoolWaitMin` minutes (default 30; 0 turns the line off), or a pool's own limit in `notices.runnerPoolWaitMinByLabel` by one of its labels, the smallest that applies.
It reads only the heads of open pull requests whose checks are pending and that the [pull request mover](#the-pull-request-mover-pr-moverts) first saw at least the smallest limit ago, at most three heads a pass: a head's unfinished runs and their jobs, and the runners once a job is past its limit, each reused for five minutes (`runner-pool-watch.json`).
A failed read, or a damaged `pr-mover.json`, keeps the open lines rather than sending them again later.
The three-hour task check-in names the same wait in its diagnosis ([the task runner](#the-task-runner-crewmill-recycle)).

### The pull request mover (`pr-mover.ts`)

The routed watch job (`--only routed --notify`, with the review queue on) runs one pass over every open pull request of the project on each tick, so the factory owns each one's progress from draft to merged (issue 3).
It derives a state for each from facts the factory already holds: the collected state, the review queue's rows and the check notice's record, with no GitHub read.
A told red makes a draft `draft-red` until a read finds its head green: the pass reads a red draft's checks itself, at most every five minutes, once its owner is away or the red has stood past its limit, since the check notice tells a later green only to a live owner.
The states are `draft-red`, `review-blocked`, `review-owed`, `in-review`, `changes`, `approved-dirty`, `approved-waiting` and `queued`, with `held` for a `hold` label and `working` for a head that is its owner's with nothing due.
`pr-mover.json` in the factory home keeps, per pull request, its head and when a pass first saw it, the state and since when, who owns the next step, the gates read on the head and the actions taken on it.
A new head starts a new record, so its clock starts again.
Each action is recorded before it is taken, and each also leaves a fact behind (a queued review row, a body with its head line, a watch notice receipt), so a missing or damaged file starts again from the facts without repeating one.
The pass runs under `pr-mover.lock`, writes the file whole, and logs the GitHub requests of each pass and each hour in it, so its share of the shared quota is measured.
In the factory's own repository, which holds every project's pull requests, it handles only one whose body names this project's builder, as the recovery passes do.

Build step 1 acts on a draft, which no other pass moves; a ready pull request's review stays the review-ready pass's (`review-ready`, above).
A draft whose head has not moved for ten minutes, with no `hold` label, a gate owed and no review in progress for it, first needs green checks on its head: a green the check notice told, or the head's own Draft checks runs (Factory CI in the factory's own repository, or the required checks where the repository runs neither), read again after five minutes while not green.
Then the pass reads the body and the gates the head needs, at most ten pull requests a pass.
With a Self-check complete for every gate the head needs, it asks the owed gates itself through the owner's own request path (`crewmill review '<repo>#<pr>' --head <head>`), so the round limit, the check request and the carried approvals apply as they do to the owner.
A request that failed for a passing reason (the review queue busy, a read failed) is made again after ten minutes, at most three times on a head; a refusal is not.
When only the `Head:` line is missing, on a Self-check that names no head, a head whose own change is this head's (the approval-carry rule), or a head since which only merges came (rule 1), it writes the line, once per head, and asks.
Otherwise the owner gets `review-self-check` once per head and gate with what the Self-check lacks, the same line the review-ready pass sends, and the pass reads the body again every ten minutes, so a Self-check completed without a push is asked.
An ask the pass recorded but never finished (it stopped mid-ask) is settled by the next pass: with a review row for its head from every gate it asked, it reached the queue and is done; otherwise it is lost, and asked again as a failed request is, within the same three tries, while a gate already queued keeps its row.
Build step 3 routes a fix that waits on its owner to a seat, with a deadline (rule 3), on a ready pull request or a draft of a builder's branch.
The fix is a `CHANGES` verdict on the head, or rule 1's stale head: a Self-check complete but for a `Head:` line that names another head whose change since is more than base merges, which the factory may not replace.
A live builder owner has 30 minutes from the verdict (15 for a priority pull request), or 10 minutes from the `review-self-check` line for a stale head, then gets `pr-deadline` with a time another 30 (or 15) minutes on.
Build step 3 also routes a draft with failed checks and a ready pull request dropped from the queue for a fix on its current head.
For either failure it uses the draft-red limit (60 minutes, 20 for priority) before warning an idle builder, then the same time to fix it.
A running turn, a hold, a recorded decision, a new head or a rerun cancels the warning.
The pass checks the current head again before a transfer, leaving failures on a red base and known flaky failures with their existing handlers.
A gone builder's failed draft goes straight to recovery.
When that time passes with no push and a builder seat with no session (first or second) can take the linked issue, the factory hands the fix over: it tells the owner session at once to stop pushing to the branch, then records a recovery marked `handoff` and `takeover` from that exact owner, which releases the owner's claim on the issue.
Such a seat counts as free only when the task runner could start it now, by the one check both share (`start-room.ts`): no cap reached with the sessions Paseo lists now, the owner included (the builder cap, the project's, the installation's with the room it keeps for reviews; the second-session limit never applies, since the seat has no session), and a valid issue number.
Both the wave list and main health's pause let a takeover through as work already under way.
A seat the runner could not start leaves the fix with its owner for now, the pass logs why, and the lead gets `pr-unrouted` with `no-room`, once for the head and cause; what lasts only one runner tick (its starts per tick, a busy launch lock) does not hold a takeover.
Such a refusal often lasts only minutes (a review that fills the installation's cap, a sibling project's builder, a queued review in the reserve), so `no-room` keeps the takeover open: each later pass tries it again and hands the fix over once a seat can start, with no second `no-room` line, even if the free seat is taken meanwhile; the lead can still fix the pull request, hold it or rule on it first, and a push by its owner starts a new head.
The task runner then starts that seat for the issue as for any recovery, with the verdict or the Self-check work in its prompt, and `crewmill-task adopt` moves the owner markers to it; a still-listed owner does not hold the issue, and a takeover from any other owner, or of another head, is refused.
A refused hand-off tells the owner the pull request stays its own, and tells the lead.
A gone owner's fix goes to a seat at once (the verdict's own recovery usually recorded it already).
A live owner the task check-in found silent (woken and still silent after another reply wait, or closed or gone at the check-in; `silentSince` in `check-in-diagnosis.ts`, read once a pass) after its fix started is past its deadline already unless Paseo lists it in a turn now, so its fix is taken over at once in the same way, and its stop line says it stayed silent; a session drops off that list once it answers in its handover, is seen in a turn, or pushes.
Before telling an owner to stop, the pass reads the pull request once: a head that moved, or a stale Self-check that lacks more or less than its head line, is left to a later pass (the Self-check's own body recheck still asks a fixed one), and a base other than the base goes to the lead as `refused`.
The seat that takes a fix over gets its own `pr-deadline` at once, and when it lets that pass too, or when no seat takes a hand-off within the same wait, or when no seat is free at the owner's deadline (`no-seat`: every seat that could take the issue has a session, which is final for the head and cause), the lead gets `pr-unrouted` instead; a head is taken over at most once.
A `CHANGES` verdict waits while another gate still reviews the same head, a round past the review policy's limit goes to the lead and never to a seat, and a pull request held by a decision is left alone.
The lead's own pull request, and one on a branch no builder slot names, stay the [seat hand-off](#the-factory-hands-a-stalled-pull-request-to-a-seat)'s.
The pass reads Paseo's listing at most once, and only when a fix is due or a build step 4 state needs its owner.

Build step 4 acts on an approved head once its state has lasted its limit, counted from when a pass first saw the state on that head, so a push starts it again: 15 minutes for `approved-dirty` and for `approved-waiting`, or 10 and 5 for a pull request with the train-priority, queue priority or release-critical label.
`approved-dirty` is an approved pull request whose only queue blocker is a conflict with the base; a `dequeued` label with no `queued` one counts it out of the queue whatever train the facts still name, so a conflict dequeue is one.
Its live builder owner already had `pr-conflict` at once; past the limit, the pass reads the pull request and the base's tip, merges them in a scratch repository, and gives the owner `merge-base` once per head with up to ten of the conflicting files.
A head that merges cleanly by then is merged again after five minutes, while the collected facts catch up, at most three times on a head, since GitHub and the scratch merge can disagree for good.
A pull request on a release branch, or whose owner session is gone or is the lead (or the session listing is unreadable), gets no line: the hand-off passes give a gone owner's or the lead's own to a builder seat ([below](#the-factory-hands-a-stalled-pull-request-to-a-seat)).
Once the base is merged, a clean merge carries the approvals; otherwise the review-ready pass moves the Self-check's `Head:` line over the merges (rule 1) and asks the re-review, which is the delta review of the merge when an approval of an earlier head stands.
`approved-waiting` acts on an approved draft with green checks, where each gate the head needs (at least one) gave its latest verdict as an approval of this very head, whose owner session is gone (closed, stopped, or no longer listed by Paseo) or is the roster's lead: the factory takes the owner's landing step and marks it ready, through the same GraphQL mutation auto-queue uses, after a fresh read finds it open, still a draft on this head of the project's own repository and not held.
It leaves a draft whose owner is a live builder or that has no owner marker, one that needs no gate or holds only an approval carried from an earlier head (auto-queue holds the same for promoting a draft), one whose approval lists fold-in items still to push, one held by a recorded decision, a lead handoff or an open ask on its issues, and one not on a landing branch.
For an approved draft whose checks the pass has not seen green, it reads them only when it would mark that draft ready and its head has settled.
A failed mark is tried again after ten minutes, at most three times on a head, and so is a mark a stopped pass left unfinished on a pull request still a draft (one GitHub shows ready is done).
The later build steps act on the other states.

#### Stalled: the lead hears when the mover has nothing left to try

Each state has a limit, for a normal and a priority pull request (`STATE_LIMIT_MIN`, the design's table): `draft-red` 60 and 20 minutes, `in-review` 45 and 20, `changes` 30 and 15, `approved-dirty` 15 and 10, `approved-waiting` 15 and 5.
The two the table acts on at once are measured from the wait before their action: `review-owed` from the ten-minute settle time, `review-blocked` from the 30 (or 15) minutes an owner has for a fix.
When a state the pass acted on has lasted twice its limit on the head, at least one limit has passed since the pass's last action, and the pass has no action of its own left, the lead gets one `pr-stalled` line for that head and state (`pr-mover-stalled.ts` decides; the pass records the report before it gives the line to the routes).
No action is left:

- on a draft's `review-owed` once its last ask was refused, found nothing owed, reached the queue and ended with no verdict, or failed or was lost three times;
- on a draft's `review-blocked` once its owner was told what the Self-check lacks and no ask is left to make again (a stale `Head:` line on a branch build step 3 routes is step 3's until an ask follows it);
- on `approved-dirty` once its owner was told to merge the base, or the scratch merge found the head clean three times while GitHub still calls it conflicting (`merge-check:clean(3)`);
- on `approved-waiting` once the pass marked the draft ready, or its marks failed or were lost three times.

The line names the state, its age in minutes and what was tried, as `<kind>:<result>` with a count past one (`ask:error(2),ask:lost`).
A pull request a recorded decision or lead hand-off holds is not reported, a new head starts the clock again, and a `hold` label is the `held` state, which has no limit.
A state the pass took no action on is not reported by it: a ready pull request's review is the review-ready pass's, a stuck review is the `review-queued` notice's, an approved pull request whose owner is gone or is the lead is the hand-off passes', a `CHANGES` fix (`changes`) and a stale `Head:` line are build step 3's, which tells the lead itself (`pr-unrouted`) when no seat takes one, and build step 3 also routes `draft-red` when a builder can fix it.
Step 3's deadline, hand-off or `pr-unrouted` line on a head holds no other state's report, and a stale `Head:` line on a branch step 3 does not route (one no builder slot names) is reported as any other gap.

#### Measuring the mover

`pr-mover.json` keeps a week and a day of hours: each hour's passes, GitHub requests and the actions taken by kind.
The lead-message ledger (`lead-messages-<month>.jsonl` in the factory home, `lead-messages.ts`) gets one line for each message delivered to the lead's session, with no text: when, by which path, and its kinds.
A watch message counts the route kind of each of its lines; a message sent with `sendToRole` (`crewmill send lead`, or a factory pass) counts its first word (`decision`, `blocked`, `incident`, `owner`, ..., else `other`).
`crewmill mover-report [--days <1-8>]` prints the last days' passes, requests against the 5,000 an hour the account shares, actions by kind, and lead messages by day and kind, for the week's measurement the design asks for.

## Main CI safety net

The routed watch starts full CI on the normal pool once `mainSafety.dueMinutes` (default 30) have passed since the latest full run was created with at least one landing after its SHA, or once `mainSafety.dueLandings` (default 5) landings of any kind have come after its SHA, whichever comes first.
With no landing after the latest full run, the normal cadence waits for a landing.
A green release `Full CI` dispatch on a `release/*` branch or a `release-*` tag can stand as the latest full run for its commit, so the safety net does not test that commit again, only when all of these hold (process review 2026-12-22 pm, recommendation 3):
its commit is in the base's first-parent history at or after the newest commit a safety net tested, so an older commit that passes late outranks nothing;
and it passed every lane the newest green safety net passed (job names without their shard suffix, from both whole job lists), since a release dispatch can skip a lane the safety net runs, such as a lane that runs only with an input of `product.ci.fullRunInputs`.
A red, cancelled or running release run counts nothing, an unreadable list or job list counts nothing, and a release run never cancels a running safety net.
A due safety net waits while a release window is open (above), a release run (with a merge-freeze probe configured) or a nightly (`Nightly full CI`, dispatched or scheduled) is active on the configured CI workflow; a replay does not wait for a nightly.
It also waits while a run of that workflow on the base, from a push or a dispatch, is queued or in progress for the commit it would test, so it never starts a second full run of the same commit.
A project whose CI workflow on the base branch declares no `workflow_dispatch` trigger with the `mainSafetyNet` input and every input of `product.ci.fullRunInputs` has no safety net: its push CI is taken to run the whole suite, and the job makes no GitHub call.
The safety net and the factory-managed nightly pause for 30 minutes after a full run on the base finishes red.
The lead or owner can run `crewmill main-safety hold --for 17,19 --reason "waiting for fixes"` to wait for one to ten open pulls targeting the base, or `crewmill main-safety release` to end that wait early.
Adding pulls preserves the first deadline, 12 hours after the first command.
A project-owned nightly hook without a freeze probe keeps its own admission rules.
An unreadable pull keeps the wait until the next read or expiry.
Once all named pulls have landed or closed, normal dispatch resumes, immediately if a fix landed.
A manual or release full run counts as the replacement.
Attribution and reverts continue throughout, and a held nightly counts for its day.
After a person's cancellation the safety net waits `dueMinutes` from cancellation.
A project can set `mainSafety` (`dueMinutes`, `dueLandings`, `revert`) in `.factory/project.yml`, and the lead or owner can override those knobs through `crewmill config apply`.
A project can also declare `mainSafety.suiteRoots`: for each known suite (`worker`, `web`, `shared`, `program`, `helpers`, `smoke`, `stack`, `browser`, `e2e`), a list of repository-relative folders ending in `/` that its test files must sit under. A declared suite replaces that suite's default roots, and only `.factory/project.yml` sets them, not `config apply`.
Any other name (lower case letters, digits and `-`, up to 40 characters, at most 30 suites in all) adds a suite of the project's own, such as the same tests replayed in a second environment, with roots checked the same way.
Its entries in `MAIN_SAFETY_SPECS` and the replay report are read only for files under its roots, it has no browser projects (an entry naming one is refused), and main health counts its failures as unit failures.
The factory defers a due dispatch while the release has priority.
The factory lock and the product workflow's concurrency group serialize safety-net runs.
When an active run on an older SHA is stuck past six hours (or `dueMinutes` when longer), the factory can queue its replacement and cancels the old run once GitHub lists the replacement on a newer base SHA.
`crewmill status` shows the latest run, its result and the landed pull requests after its tested SHA.
A local `main-safety.off` file in the factory home pauses the job.

On red, the watch attributes each failing test on each engine on its own, so no fully green run is needed.
A test the previous full run also reported, or one that also fails when replayed at every earlier baseline run that had not reported it, stays already known: the factory posts one comment per run on its open flaky issue, opens no revert, and lists it in the lead's summary.
A new one is replayed at the most recent earlier full run that did not report it; if it does not pass there, at up to two earlier ones.
Each replay is read from the workflow run for the exact full-run ID and SHA attribution asked for, never reusing an earlier incident's run or SHA; a finished, passing replay at the range's base counts as the base passing, and an inconclusive result is reported only when that run is missing, unfinished or failed to run.
When the base passes (or the test is absent there) and exactly one first-parent landing in the range changed the failing spec file, that landing is attributed for that spec and enters the same automatic revert path.
When zero or two or more landings changed the failing spec file, the test must also fail at the red SHA, and the watch bisects the first-parent landings between the two, with tests that broke at different landings parting ways and being traced separately.
In that bisection path, a landing is named only after a second replay of its parent passes and a second replay of the landing fails.
A missing result is never read as a pass: cancelled, unfinished and report-less runs are no evidence, and a test that a serial failure or hook stopped from running is `unrun`, which settles nothing.
The verified landing's original builder session, or the lead when that session is gone, gets the 60-minute notice, and each open issue naming the tests gets a comment.
When `mainSafety.revert` is on (default) and no later green full run has covered the landing, the factory drives the attributed landing through the `main-revert.ts` path 60 minutes after attribution, even if delivery of the builder notice or an issue comment failed.
It opens a draft revert pull request on top of the current base branch, with `train-priority`, `no-task`, `needs-g6` when required, the same review and check gates, skipped when an open or recently merged fix or revert pull request already addresses the landing, plus one comment on the culprit pull request linking the run and the revert.
When `mainSafety.revert` is off, no revert is opened automatically.
The notice says "A later full run passed." only when a later green run covers the landing; a later red run that does not name a test says nothing about it.
The open issues are read again, up to three times, before the builder is told and before a summary that lists known failures is sent, and what was read is kept so a retried comment does not search again.
A comment that GitHub refused is looked for by its marker before it is posted again (and not posted when that look fails), and one given up after three tries is named in the lead's summary.
The lead gets one summary per red run only when something is already known, could not be attributed or could not be commented on, with the reason; it is sent after the last issue comment is delivered or given up.
A test without an earlier result, one that does not reproduce, one that both passes and fails at a commit, one that did not run and an inconclusive replay are never given a culprit.
A replay whose workflow fails or provides no usable report is retried once, and a missing dispatch still gets its bounded retries.
Two consecutive unsuccessful replay attempts for the same red run emit `main-safety-replay-failed` once to the lead, with the full-run ID.
A usable replay resets the consecutive count, including one whose targeted tests failed.
A renamed test reads as absent before the rename, so the renaming landing is named; the notice says the test did not run before it.

The product names each failing test in `MAIN_SAFETY_SPECS` and in the replay report; an entry without a test name stands for its whole file.
An entry `{"suite": "<suite>", "file": "<run-level failure>"}` says a report of that suite failed with no failed test (unhandled errors, a web server, a global setup or a time limit).
It is never replayed and never makes a run a baseline: the lead's summary lists it as not attributed, and the other entries of the run are attributed as usual.
The factory's events log records every traced landing as `incident:main-safety-attribution-<run>`, or as `incident:ci-selection-miss-<run>` when the queue had left lanes out for it, with the failing tests and the omitted lanes; the second and later landings of a run add `-<pull request>` to the subject.
Use the selection misses to correct the path map and add a test for the missed lane.

## Main health (stop the line)

A project switches this on with `mainHealth` in `.factory/project.yml`:

```yaml
mainHealth:
  evidenceJob: Full-run criterion coverage # runs only when a full run's suites ran, and logs what failed
  checkSteps: # a failed step with one of these names is a budget or coverage failure
    - Check production bundle budgets
  testSteps: # steps (or their starts) that run test suites; without them quarantine never clears the line
    - Run Web tests
  exemptWaves: [factory] # waves that still start while main is red
  quarantineFile: .factory/quarantine.json # optional
  quarantineBranch: ledger # optional, fetch this branch instead of reading the base
  quarantineCap: 10 # active slots, warn at capacity by default
  quarantineWarnAt: 8 # warn from this many active entries
  quarantineFailureStreak: 3 # consecutive nightly failures
  standingLabels: ['role:lead'] # labels of the standing issue, besides main-red
  sources: # optional: main signals besides full runs, each with the job that logs its failure list
    push:
      evidenceJob: Push failure list # in the CI runs of a push to the base
    queue:
      evidenceJob: Queue failure list # in the CI runs of merge queue drafts
```

The routed watch tick reads every finished full run on the base branch (safety net, nightly, release) about every ten minutes and writes `main-health.json` in the factory home: `green`, `red` or `unknown`, why, the failing tests and checks of the red runs since the last green one, and when that was.
A run is green only when it succeeded and its evidence job did, so a skipped duplicate nightly does not count.
A green release `Full CI` dispatch on a `release/*` branch or a `release-*` tag is also read, as a `release` run for its commit, by the same rule as the safety net's: its commit in the base's first-parent history (`git rev-list --first-parent`) at or after the newest commit any other listed full run tested, and every lane the newest green safety net passed.
That costs one more Actions read a tick, one git call, and two job-list reads per candidate.
A red, cancelled or running release run is not read, so it neither turns main red nor clears it, and anything unreadable counts nothing.
Failed browser tests come from the run's per-test report, test by test; a pass on retry is not a failure.
A project that keeps the report in its own storage declares a reader for it, the [`full-run-report` hook](contract/README.md#full-run-report-v1):

```yaml
ops:
  fullRunReport:
    id: full-run-report
    source: product
    entrypoint: scripts/ops/full-run-report.mjs # prints the report of the run ID it is given
```

Main health runs the reader with the run ID first, and reads the run's `full-run-test-report` artifact (`full-run-tests.json`) only when the reader fails or prints something that is not this run's report (not a report, or one whose `runId`, `sha` or `attempt` is another run's or an earlier attempt's), so a report is read even when its artifact upload failed (for example on a full artifact storage quota).
Without the reader the artifact is the only source, as before.
The reader runs from the reviewed product checkout with the installation's environment and the run ID as its only argument, never with input from a pull request, for at most 20 seconds a run and 40 seconds a tick, since the routed watch runs the declared probes and main health in one 2-minute tick; after a timeout it is not run again in that tick.
Its output is checked against the same report format as the artifact's and the same 2 MB limit.
With the reader declared every full run has a report, so a run that neither source gives one for is `report unreadable`, with the reason in fixed words (such as `reader exited 1; artifact absent`, never the reader's output).
A failed run then counts as red with what its log and steps show, and its unread jobs are not a coverage gap, so it pauses no starts; a successful run neither clears nor extends a red.
Either is read again on later ticks for a day.
The standing issue lists the red ones under "Unreadable reports", and `crewmill status` names the latest run whatever its verdict.
Main push runs and queue drafts read the artifact alone.
The reader keeps the tests from available reports even when some jobs did not finish or their evidence is unreadable, and records their unexplained job names.
Unit suite failures come from the `MAIN_SAFETY_SPECS` line of the evidence job's log, which also stands in for a run without the artifact.

Health turns red when any of these holds:

- the same test (file, engine and name) failed in full runs on two different commits since the last green run;
- more than five distinct unquarantined failed tests since the last green run plus distinct active `main-red` quarantine entries;
- a budget or coverage step failed;
- a full run has unexplained job coverage, including an older partial record still missing its job list;
- a red full run's report is unreadable from the project's reader and the artifact (`report unreadable`);
- there has been no green full run for 24 hours;
- a test failed every try on a main push run (`sources.push`);
- a test failed in the queue drafts of two unrelated pull requests (`sources.queue`).

The last two come from main's other signals, so a full run that is held or cancelled (for example by a release window) never leaves main health red with no failing test named.
A source is read only when the project declares the job that logs its failure list: the same `MAIN_SAFETY_SPECS` line the full run's evidence job logs, read from that job in the source's run, with the browser tests of the run's `full-run-test-report` artifact when it has one.
The project names a test there only when it failed its first try and its automatic retry; a report's `flaky` test, a pass on its retry, is not a failure.
Only the run's latest attempt counts, and a report that says `retrying: true` is read again for up to 60 minutes, as for a full run.
A source left out keeps today's behaviour for it: nothing is read.
The routed watch lists the base's completed push runs, and the queue's draft runs the merge queue bot started that failed or were cancelled (a project's CI may cancel the rest of a red draft), and reads at most eight a tick, of those that started in the last 24 hours and after the newest green full run: new or changed ones first, newest first, then ones still unreadable with the reads left.
A queue draft's pull requests come from its title (checked and stacked ones) and its body (the build order and those queued ahead of its batch), and its changed paths from its own pull request, found by its branch once it is closed; a draft whose head moved on, or whose list of paths cannot be read whole, proves nothing.
One draft failure does not count.
Two drafts count for a test when they hold different pull requests, share no changed path, and none of their paths is in the test's own area by the [`test-areas` hook](contract/README.md#test-areas-v1) (the test file's area among them), so the failure follows main and not a change.
A path the map cannot place, or no map at all, proves nothing; a path the map ignores bears on nothing.
A push run or draft names a test for 24 hours: a failure that follows main fails again in later runs and drafts.
A green full run that started after it clears what it named, and so does a later main push run that passed every job its tests failed in, or quarantine.
A green push run alone clears nothing, since a push run can skip most of its jobs (a tree the queue already tested, or lanes its change does not touch).
A red that only these sources made does not latch: it ends when their tests clear, while a full run's red still holds until a green full run.
So the full runs' containment reason counts only the tests full runs named; more than five distinct failures with those the other sources named is a reason of theirs, which pauses starts the same way but does not latch.
The state keeps each source's evidence with the test (`evidence` in `main-health.json`: the run and attempt of a push run, the run, draft and pull requests of a queue draft), and the standing issue lists it beside the test.
Routing, quarantine, the containment pause and the main-red notices go by the named test, whatever its source.

It stays red until a green full run that started no earlier than the red runs and the active `main-red` quarantine count is within containment.
With an explicit quarantine branch the watcher fetches its tip into the corresponding origin tracking ref before reading the list.
Anyone who can write to this branch can suppress failures and change containment, so protect it like the base branch or grant write access only to the ledger writer.
A failed fetch retains the last readable list.
Status counts unexpired entries against the cap and shows current streaks when streak monitoring is enabled.
The watch reminds the lead daily while occupancy reaches the warning level or a test meets the failure threshold.
Only the latest 80 full runs are retained.
Skipped runs, safety nets and releases do not count towards nightly streaks.
A judged nightly without a matching failure ends the streak.
Omit both capacity settings and the streak threshold to disable reminders.
An active quarantine entry suppresses the matching test as failed-run evidence; a failed run whose every failure is explained and quarantined is treated as green evidence.
A unit suite failure has no project, so its entry may omit `project` or name `unit` or `vitest`; such an entry matches only a test without a project, and the spellings count as one entry.
Distinct active entries with reason `main-red` also count toward the containment threshold, even when the quarantined tests do not run or the full run is green.
Explained means every non-infrastructure failure is listed and quarantined, no non-infrastructure budget or coverage step failed, the evidence job passed or is explicitly marked infrastructure and its evidence is still complete, the `MAIN_SAFETY_SPECS` line was whole (nothing dropped or cut off), and every other failed job failed only in a step of `testSteps`.
The report can additionally declare `partial` (boolean, true when a shard is missing), `missingShards` (array of exact Actions job names), `infraJobs` (array of `{"job":"...","step":"...","attempt":1}`), and `retrying` (boolean).
The four fields belong together and are tied to the report's existing `runId`, `sha` and `attempt`.
A report from a prior workflow attempt or with malformed fields cannot explain missing jobs.
An infrastructure entry counts only for a uniquely named failed or cancelled Actions job in its latest attempt, and only explicitly marked jobs are removed from the failed checks and unread jobs.
A partial report with an unmarked missing job cannot clear a red streak.
The evidence log must still cover the current attempt's test failures, including unit suites, even when some shards are marked infra.
A report saying `retrying: true` skips a completed attempt and is checked again for up to 60 minutes after the run's attempt-1 completion (`updated_at`).
If a newer eligible full run on the base branch has a settled non-skip verdict (`green` or `red`), main health judges that newer run and drops the retrying one without waiting for the timeout.
If attempt 2 starts within the window, main health keeps waiting until attempt 2 completes and its own report replaces the attempt-1 record; if attempt 2 is cancelled, main health fails closed once 60 minutes have elapsed.
If neither a newer eligible full run nor attempt 2 starts within 60 minutes, the run falls back to its attempt-1 verdict and the pending marker alone no longer causes re-reads; a later completed attempt 2 still replaces that verdict.
Historical reports without the four fields keep their earlier verdict rules.
`testSteps` is a promise of the project: the marker line names every failure of those steps, a run-level one included (a report that failed with no failed test is an entry that matches no spec, which makes the run not whole).
Leave `testSteps` out until the project's marker does so; quarantine then never clears the line.
Any unmarked failed job outside the test steps (a build, a lint, a crashed shard) keeps an existing red streak from clearing, as does a run with no `MAIN_SAFETY_SPECS` line, such as a nightly until the log prints it.
A history that is not yet read back to the last green run is not judged until the next tick.
A recent run whose jobs cannot be read holds the judgement for at most two hours after it ended; one whose log or report cannot be read counts as red with what its jobs showed, and is read again for a day.
The list is read from the base branch: `{"tests": [{"file": "...", "project": "...", "title": "...", "expires": "YYYY-MM-DD", "issue": 123, "owner": "role", "reason": "main-red"}]}`, where `project`, `title`, `issue`, `owner` and `reason` are optional.
Only the exact `main-red` reason contributes to containment, through the entry's UTC expiry day inclusive; repeated entries for the same file, project and title count once.
`crewmill status`, and so the desk's daily summary, lists every entry as last read with its issue, owner and expiry, and flags an entry that has expired or ends within 24 hours, since its failures then count against main again.

While red:

- open flaky and bug issues that name a failing spec (by its repository path when they give one, else by its file name), or whose title names a failed check's step or job, get `main-red` and the train-priority label;
- one issue titled "Main full CI red" records the streak: when it began, the runs, the failing tests with their issues, and the failed checks.

The start pause applies only when a budget or coverage check fails, a job's test evidence remains unexplained, or the count of distinct unquarantined failing tests plus distinct active `main-red` quarantine entries exceeds five.
Unexplained jobs are a coverage gap even when every recorded test failure is quarantined.
A run whose report is unreadable adds no coverage gap: its budget and coverage steps and the tests its log names still count.
The optional [`test-areas` hook](contract/README.md#test-areas-v1) maps failing and active `main-red` quarantined test files and unread job names to areas and maps their issue labels to starts, including via path patterns.
Only tasks whose known areas overlap the affected areas, and tasks with unknown areas, are paused.
A failed explicit check, an unmapped failing test, an unread job without a complete area mapping, or an absent or unreadable hook gives a whole-project pause.
A failed roll-up job (`ROLL_UPS` in `ci-jobs.ts`) is not an unread job when a job it reports failed beside it, since that job carries the failure; failing alone, it is.
The log line for a whole-project pause names the first test file or unread job that no area maps.
Bug, flaky, `main-red`, exempt-wave and unowned-PR tasks can still start.
The pause lifts after two hours from observation, even while health is red or the next watch read is unavailable, and cannot renew during the same red streak.
The routed watch sends `main-health-pause-lifted` once to the lead with the latest run and bounded failing test file identifiers, with individual test names in the run and standing issue.

Running tasks and merges are not affected.
The pause applies where the task runner starts a session: a session that is already running can still take a task with `crewmill-task next` or `claim`, as it can for the wave gate.
A green run that clears the red streak closes the standing issue (the next streak reopens it, and one a person closed or deleted during a streak is opened or made again) and removes the labels the factory added.
`crewmill status` shows the health, the hours since the last green full run, whether starts are paused, and the names of jobs ignored as infrastructure in the latest recorded run.

A local `main-health.off` file in the factory home resumes starts at once and stops the alert.
Neither it nor removing `mainHealth` from the settings touches issues: the labels and the standing issue stay until someone removes them.

## The task runner (`crewmill recycle`)

Tasks are picked up and worked on continuously, with no seat to wake: each builder role of `project.ts` is a slot, each slot runs at most one session, and each session works one task.
A fresh session starts near 30k tokens of context where a long-lived seat carried 300 to 400k, and 99% of input tokens are cache reads.
The recycle job does it on each tick (every 10 minutes), under `FACTORY_RECYCLE` like the rest of the job: `dry` only logs what it would do.

The project's own facts are one config object, `TASK_PROJECT` in `project.ts`: its name, its Paseo `team` label, the prefix of titles, branches and worktrees, the checkout rules and both area-note indexes each prompt points at, the cap per tick, the concurrent builder cap, the desk and the cost limit.
The runner (`task-runner.ts` decides, `recycle.ts` acts) names no project path, label or role of its own.

A slot gets a fresh session when all of these hold:

- no session of the slot is listed, closed ones included (an unarchived closed one resumes on a message), and the roster's session of the slot is archived;
- `crewmill-task next` would hand the slot an issue (`candidates`), less the issues a listed session was started for and has not claimed yet, and those given to an earlier slot this tick: the session is started for the head of the rest;
- no session of the slot started in the last 30 minutes (`recycle-last.json`), unless this pass emptied the slot by archiving a finished task (the gap guards against a slot that cannot settle, not one whose work is done), and the tick before saw the slot startable too (`recycle-seen.json`, 5 to 25 minutes back), unless this pass emptied the slot or a free seat is taking a ready `train-priority` or `release-critical` issue (urgency skips only the second tick, keeps the 30-minute gap, and confirms the urgency on the live issue read; a second session beside a waiting one is not a free seat and keeps the two-tick agreement, and a tick that revives or replaces sessions still decides and logs starts for the free seats);
- for every builder after the project's first unarchived session, the local one-minute load as a percentage of logical CPUs is below `task.maxCpuLoadPct` (150), physical memory in use after accounting for available memory is below `task.maxMemoryUsedPct` (99) and available space on the project checkout filesystem exceeds `task.minFreeDiskPct` (5). Set these integer percentages with `crewmill config apply`. A missing or non-finite reading holds additional starts. Status reports available memory and the current hold and recycle retries on its next pass.
  Linux uses `MemAvailable` from `/proc/meminfo`.
  macOS adds free pages to the smaller of file-backed pages and inactive plus speculative pages from `vm_stat`, an estimate because the counters overlap.
  A macOS warning or critical pressure level holds additional starts even when the estimate suggests room.
  Other platforms use free memory;
- fewer than `startsPerTick` sessions (one per slot, counting builders replaced in this tick) were started this tick and fewer than `maxBuilderSessions` builders are unarchived, including closed sessions and legacy seats (an unconfirmed builder launch or a refused replacement after a revival holds further builder launches while still logging free-seat decisions);
- the entry the capacity router picks from `ROUTES` runs in a reviewed mode, and a fresh listing shows no other session of the slot (when it still shows the session this pass archived, the slot waits for the next tick).

A product landing that completes the task frees the slot when the issue closes, and a red main after it reaches the landing's role and gets a reviewed revert after 15 minutes (`main-revert.ts`) whoever is there.
The revert of another project's landing is still opened, but tells no seat here and carries no owner markers, so no seat of this project owns it (issue 342).
A task PR owned by the session that lands while its issue stays open triggers a handoff after 15 minutes idle.
The runner comments on the issue, holds it with `blocked`, releases the claim and frees the slot.
Use `Refs: issue N` for this handoff in the product repository, or `Refs: owner/repo#N` in the factory repository.
A factory landing keeps its session through the 15-minute revert window, since the factory updates itself from its main and the author is the one to fix it.

A project can set `task.startWaves` in `.factory/project.yml` to allow fresh task starts only for the listed waves.
Use wave names without the `wave:` prefix, for example `startWaves: [factory]`.
Omit the setting to allow every wave, or set `startWaves: []` to pause all fresh starts.
A builder can still take over an open pull request that no session owns or that the factory routes for recovery, even in a wave the list leaves out.
With a list configured, an issue without a wave label waits too.
A `main-red` or `train-priority` issue starts whatever its wave, even with none; every other start gate still applies, `startWaves: []` still pauses it, and a `release-critical` issue keeps to its wave (issue 505).
A main-red or train-priority issue that nobody claims and no open pull request names, and that is not held, blocked or deferred, but that dispatch still cannot start (no builder role label, a report-only role, off the backlog, a landing that left it open, a bundle problem or a bundle member taken, unfinished dependencies or waits, an empty start wave list, or a main health pause it is outside of) reaches the lead as one `ESCALATE:` line once it has been skipped for 15 minutes, naming the reason (`priority-skips.ts`).
`priority-skips.json` keeps each such issue's current cause and since when; the escalation key is `priority-issue:<issue>:<cause>`, so a new cause is a new escalation with its own 15 minutes.
A retired or unserved role, or a capability no builder slot has, is left to the `issue-no-seat` notice, so the lead hears of it once.
The check runs after the pass has recorded its sightings, and a failure in it is logged as `FAILED: priority skip check: ...` without stopping the pass.
It reads only collected state and makes no GitHub call; waiting for a free slot is capacity, not a skip, and raises nothing.
The runner checks the list during selection and again against the issue's live label before opening its workspace.
Claims and adoption in existing sessions, resumed tasks, queueing and reviews continue as usual.

A project can declare optional `task.capabilities` entries in its `.factory/project.yml`.
Each entry has a unique `name`, a unique issue `label`, and a nonempty list of builder `slots` (their `builderSeats[].role` values).
An issue with a configured label can only be offered to a listed slot, including when the issue is urgent.
A bundle requires a slot eligible for its own labels and those of every open member.
If no eligible slot is free, the issue waits while other work remains available.

Slots that can start are ordered by their head issue's release-critical and train-priority labels, with the issue's own slot label deciding a tie on an urgent issue.
A fresh Paseo listing checks capacity before each launch, and each pass counts its new launches even before Paseo lists them.
After those checks, a real new-task launch reads just its chosen issue once from GitHub REST, then applies the same eligibility and ordering rules to the fresh issue and the rest of the collected backlog.
If that issue is unreadable, closed or no longer that slot's head, the runner logs that it changed since the last collect and defers the slot to the next tick.
It also defers when the issue names a new prerequisite the collector has yet to check.
A dry tick makes no pre-launch issue reads.
An existing builder continues its task through the usual revival or usage-limit replacement at capacity.

It opens a Paseo worktree workspace off `origin/main` (branch `<slot>/issue-<N>-<YYYYMMDD-HHMM>`, with a slug based on the project prefix and the task) and runs the session there with the labels `role=<slot>` and `task=<N>`, then refreshes the generated factory roster so notices reach it.
The roster shows all builder slots and each active task session supplies its current routing ID.
Only a listed top-level builder session with the expected team and role labels and a valid task label can use `crewmill-task next` or `crewmill-task claim`.
The prompt names the issue and asks the builder to run `crewmill-task claim <N>` and other `crewmill-task` and `paseo` commands outside the sandbox.
If another session has claimed the issue, the builder ends its session.
Other refusals describe their cause and go to the lead.
Once a session has claimed an issue, the runner uses that issue and frees any different issue its task label reserved.
The prompt points at the project's `task.rules` and `task.areas` paths.
It links the notebook named `<builderSeats.label>.md` when that file exists at the reviewed project revision.
Set `task.notebookDir` to choose its directory, or use a `notebooks/` directory beside the area notes.
Slots with the same role label share a notebook.
The [sample project](example-project/docs/roles/backend.md) shows a backend notebook.
The prompt asks the builder to keep `handover/<slot>.md` current, and ends the session on landing, issue closure or `crewmill-task release`.
For a decision, the builder posts the question on the issue and routes it through the desk, which records it with `crewmill-task decision <slug> --for owner --summary "<2 or 3 plain-language sentences>" --link issue:<N>` and the decision details (including `--recommend <id> --why "<reason>"` and a GitHub issue comment link via `--context` or `--link` when the full body lives in a comment).
For a lead handoff, the builder posts `### Handoff to the lead` and a `Blocked reason:` line on the issue, and the desk records acceptance with `crewmill-task blocked issue:<N> "<reason>"`.
Where the project sets `task.verificationIssue` (its tracker for post-landing measurements), a landed task whose only remaining work is a measurement takes a shorter path: the builder posts `### Measurement for the lead` (what to measure, the window, the target, when to reopen), closes the issue if the landing did not, and ends its session, with no desk hold.
Without that setting the prompt does not mention the measurement path, and every lead handoff goes through the desk as above.
Before the recycle job archives a builder's session, when the runner records a handoff before it starts a slot, and in the hard-stop notice, it reads the last two pages of the issue's comments for the newest `### Handoff to the lead` or, with a tracker, `### Measurement for the lead` comment by the repository owner, and sends the lead one message with the issue, the pull request that names the issue (never another issue's pull request of the same slot) and its head, the next step and the comment link (`MEASUREMENT:` to copy it into the tracker, `BLOCKED:` for a handoff).
A comment from before the session started, a handoff the lead answered with a `Lead:` comment, and a handoff for an issue the lead already holds are not told.
`lead-notes.json` in the factory home keeps the newest comment id told (ids only rise, so an older comment is never sent after a newer one), and keeps a notice whose read or send failed, which is tried again each tick without holding the slot.
The runner checks the latest issue comment before opening a workspace and records a lead handoff from the repository owner.
After the hold is recorded, the builder releases the claim and ends the session.
For a handoff to another role, the builder posts the reason and adds the existing `blocked` label.

The next desk pass mirrors its issue holds to the GitHub `blocked` label and lists their reasons in `crewmill status`.
An owner answer is posted to its linked issue, and the next builder gets the answer and optional note in its prompt.
The collector releases the ask's hold after posting the answer, while another open ask, a lead handoff, or a previously present GitHub block still holds the issue.
The desk releases its handoff with `crewmill-task unblock issue:<N>`.
Taking the `blocked` label off by hand releases a lead handoff too: once the desk pass has seen the label on the issue under that hold (it added the label, or read the issue with it), a later read without it clears the handoff (`desk_handoff`, recording `desk_handoff_cleared` so the handoff comment is not read again) and the issue is dispatched.
A read without the label before the pass has seen it under the current hold re-adds the label instead, so a hold set while the label was being changed is not lost; a seen label belongs to its hold (`desk_label_seen`), so it never releases a later one.
An open or unposted owner ask still holds the issue, and its label is put back; an answer the pass posts in the same pass does not.
This applies to any `blocked` label on the issue, an independently applied one included: taking it off ends a lead handoff the desk saw it under, while the label itself stays its owner's to put back.
The release is written against the live state, so a hold the lead sets or changes while the pass runs is kept.
An independently applied GitHub block stays under its original owner's control.
The dashboard shows owner decisions under **Needs you**, sends one title-only reminder after four hours, and marks open decisions overdue after 24 hours.
The desk includes overdue decisions in its daily summary until they are answered or withdrawn.

A slot's session is archived, with its workspace (Paseo removes a clean worktree with it), when it is idle or closed, never running a turn, and its task is finished:

- its claimed issue is closed; or
- a pull request naming its issue landed after the session started; an earlier landing on the same issue does not count; or
- it holds no claim on its issue (it released it, never took one, or let it pass its TTL by the rule `crewmill-task` applies) and started over 15 minutes ago; or
- it is left behind: Paseo lists it closed, it holds no claim, the collector has seen it closed (the roster session's `closed_since` or its `closed_sessions` entry), and it has been quiet for 15 minutes since then, its last update, and the runner's last draft wake.

A delivered idle wake renews the same claim for four hours under the log lock, even before the collector sees activity.
When an expired claim still names the session on an open issue, the runner logs the worktree state and archives only a clean checkout whose HEAD is reachable from a remote-tracking ref.
For dirty, unpushed or unreadable worktrees it wakes the builder once to save and hand back, then tells the desk after 30 minutes if the work remains, or immediately if delivery fails.

A session left behind is archived even with a pull request of its slot open, so its slot frees in the same pass.
In the same pass, after archiving any finished builder session that still owns an open pull request in the product or factory repository, recycle verifies the live pull request, clears its `factory-owner` and `factory-owner-role` markers, keeping its `factory-owner-project` line, or adding this project's to a body from before that line, for the session that adopts it (and records the cleared owner on product pull requests), and releases any claim the archived session still held on its issues so the next tick starts a fresh session that adopts it (issue 314).
A pull request held deliberately (a `hold`, `queued` or configured factory hold label, a non-adoptable state, or a recorded lead or owner decision or desk hold on its pull request or issues), a second left-behind stop on an issue already resumed once, and any pull request owned by another live session are left untouched.
Its workspace then stays, as a hard-stopped one's does, since its worktree may hold work for whoever takes the pull request over.
When it left a pull request open on an issue it was started for, the archive is recorded like a hard stop (`kind: left`, with the pull request, `pr:<n>` or `factory-pr:<n>`), and its task goes on in a fresh session of its slot that adopts the pull request once any hold or decision clears, as the hard-stop resume below describes.
A closed session the roster names is kept instead when it holds a product pull request the fold holds or a pending heartbeat, and the replacement loop finds work for it: new activity on that product pull request (a review, checks, the queue, a landing), a review or checks on a factory pull request the session owns, a factory refusal or deferred prompt, or the heartbeat.
When it holds an open pull request and has no pending heartbeat or quiet-claim retry due, new activity wakes the closed session with a message (`paseo send`) after verifying its reviewed provider/mode and worktree roots so Paseo reloads its context instead of starting a replacement (issue 395).
Recycle records that wake in `recycle-wakes.json` and replaces the session from its handover only when Paseo returns an error or the session stays closed past a five-minute wake grace with no observed wake or new assistant turn.
A pending heartbeat or other non-PR revival still replaces the session from its handover directly.
Such a session is not archived in that pass, even when the wake or revival does not start, and it is retried on the next tick.
A session whose only open pull request is a factory one, which only the live list shows, is revived for nothing, neither its activity nor a factory refusal (as before this rule): it is archived, and its task goes on as the left-behind resume above says.
Drafts it left open get their one quiet wake before it is archived.
A closed session that still holds its claim (`closed, holding`) is otherwise left alone, with one exception (issue 267).
When Paseo lists every team session as closed, the unarchived lead named by the roster confirms that the listing belongs to the project.
That pass leaves archives and replacements for a live listing, but can wake a pull request owner for new activity and start a builder in a free seat.
After a runtime restart, recycle uses the same ownership, workspace and review-head checks as doctor to resume interrupted assignments in place.
Recycle also checks for the provider exits above on a mixed listing, with the same ownership and workspace checks for builders and the lead.
Recycle records attempts in `provider-exits.json` before sending and logs the signal exit code for each attempt.
A third loss of the same turn gets one log entry and the ordinary agent-error incident still applies.
Recycle groups signal exits by UTC minute and reports a minute with multiple sessions once, naming each session even after it recovers.
For a day after recycle first processes that minute, a review dispatch or a capped builder pass can add a late observation to a singleton or a waiting incident.
A minute already delivered stays silent.
An incident records history and expires on delivery.
An action for an exhausted builder expires when its session recovers or loses the assignment.
A review action follows the request through retirement and replacement until the gate gives a verdict on that pull request and head.
The lead's own exhausted attempts appear in `crewmill status` for one day instead of waiting for a message to itself.
Recycle keeps up to 64 pending provider notices in `lead-notes.json`, dropping the oldest with a log entry at capacity and keeping issue handoffs separately.
The first unavailable desk or failed send ends provider delivery for the tick.
Recycle sends the tick's due provider notices together and retries a failed batch on a later pass.
An unloaded lead can receive the batch after the same identity and archive checks as a direct message.
Operator stops and an unresolved provider failure still prevent that wake.
The lead needs an unanswered message, and builders waiting on dependencies stay asleep.
Resumes count against the tick's start limit and share the once-per-start record below, including when a later pass sees the first batch awake.

With live sessions already listed, a claimant can also be replaced from its handover.
When it was last active (Paseo's `updatedAt`) before the runtime's current start (`AgentRuntime.startedAt()`), the start closed it, so the next pass revives it from its handover even with nothing new, unless it waits on a dependency (one registered with `crewmill-task wait`, or named on a `Depends on:` line of its handover or last reply) or changed since the pass first read it, and `recycle.log` says `revived after a daemon restart`.
It is revived once per session and start, recorded in `recycle-restart-revivals.json` when its successor's launch was taken; a session that closes again after that start is left to the rules above.
A start the runtime cannot read, or a record that cannot be read, revives none for it.

Its workspace goes with it only when every folder Paseo gives for it (the session list's, inspect's, the workspace list's) is known, under the reviewed roots and not the main checkout; otherwise it stays, and `recycle.log` says why.
For a finished builder with an exclusive worktree, recycle keeps the folder while it verifies the branch head on origin or a merged pull request.
It commits tracked edits as WIP and pushes unsaved work to the task branch without force, then posts the branch and commit on the issue.
It moves untracked files into a private `recycle-files-*` directory in the project home and logs their names and destination.
If inspection, publication or preservation fails, the slot is freed and the workspace stays for inspection.
Recycle records the hold under `recycle-held-workspaces/` in the project home and sends one notice to the owning lead.
The standalone workspace sweep keeps every member of a held worktree even after the normal retention window.
After verifying the saved work, the lead can clear the corresponding hold file to allow normal sweeping.

`crewmill doctor` shows the reason and path while the folder exists.

Except when left behind, it is never archived while a pull request of its slot or naming its issue is open, in review or in the merge queue, with two exceptions that free the slot at once.
A pull request whose every named issue carries an accepted lead handoff (`desk_handoff`) is the desk's, so it neither holds the session nor, once the session is archived, counts toward the builder cap.
A pull request of an earlier task, one that names issues but none of the session's own task (or its bundle's members) and is not owned by the session, does not hold the session, whether its own task is closed or still open.
It is also never archived during a factory landing's revert window, while a Paseo heartbeat aimed at it is pending, or while a landing or test run of its own is alive on this machine.
`recycle.log` says why each session stays (`working: <slot> (<id>): <why>`) and why each slot gets no session (`not started:`, `waiting:`, `no ready issue for ...`).
A session stuck at a usage limit is still replaced from its handover on another entry (the capacity router): the new session carries the same `task` label and the claim, and continues the same task.
An unloaded session holding an open product or factory PR is woken by message when actionable activity arrives, and replaced from its handover only if that wake fails or leaves it closed on the next tick.
After 30 minutes closed without activity, a claimant with a quiet draft or no open PR gets one replacement.
If that replacement closes for 30 minutes without changing the handover or making PR progress, recycle holds the issue for the desk, releases the claim and frees the slot even when the draft is still open.
The status report shows when the collector first saw a claimant closed.
Notices keep routing by role: review verdicts, queue failures and landings reach the slot's live session.

An idle claimant with no open PR in review or queue, pending heartbeat, or running work receives one reminder per session and claim after 30 minutes without activity.
If another 30 minutes pass without new activity and there is no open PR or declared dependency to wait for, recycle adds the `blocked` label, leaves the reason on the issue, releases the claim, and archives the session.
The desk receives one BLOCKED notice with the elapsed time and the current section of the handover.
When a draft stays open, the desk receives the notice and the slot keeps its draft.
An idle or unloaded builder without a claim gets one reminder after 30 quiet minutes with the links to its open draft and linked issue.
A new comment on a linked issue wakes its draft owner after the session's last update, and the runner records the wake so it cannot deliver the same comment twice.
Use `crewmill-task wait` for a landing notice once its dependencies (one or more) end.
For a group of dependencies, declare them in the current handover section or last reply as `Depends on: #123, PR #456`.
The runner sends one follow-up when all the declared issues and pull requests close.

After three hours the recycle job sends a live task session one elapsed-time check-in and asks for a short status in the current section of its handover.
The idle reminder takes priority when both are due, and the check-in waits during its reply window.
The desk receives one `BLOCKED` notice with the slot, issue, elapsed time and status, or a missing-reply note after one recycle interval.
A missing reply is diagnosed first (issue 3, rule 6): a session at rest (idle and loaded) is woken once with each of its open pull requests' state from `pr-mover.json`, how long it has been in that state, the step that state asks of its owner (red checks to fix, a CHANGES verdict to answer, a Self-check to complete, the base to merge, a landing step to take), and any runner pool wait of its jobs, and asked again for its reply.
The desk hears of it only when it stays silent for another reply interval after the wake (`wokeAt` in the check-in's record in `task-costs.json`), whether the wake started a turn or not.
A wake that could not be delivered is tried again on each pass, and after two reply intervals of failures the desk is told instead, with a note that the wake could not be delivered.
A session in a turn, closed or gone is not woken.
The heads' runs are read at most once before the wake and once after it, and not at all while the notice already waits in the task digest, so a retried delivery reads no more of GitHub; the wait each read found is kept on the record (`pools`) and counted to the time of a retried wake or line.
A session that stays silent after its wake, or is closed or gone when the notice goes, is recorded silent (`silentAt`; `silentSessions` and `silentSince` in `check-in-diagnosis.ts`), so the seat routing can treat it as no live owner and hand its pull request on; a session in a turn is at work and is not.
Silence ends on a sign of life, read from local facts on every pass: the session's own answer in its handover, a turn, or a push to a head the notice recorded.
The notice also says whether the session is in a turn, idle (and when it was woken), closed or gone, and lists its open pull requests with their heads, each one's mover state and its age, a job of its head that has waited past its pool's limit while every runner of the pool is busy (`waiting 43 min on runner pool self-hosted,ci-light: 0 of 2 runners free`, [runner pool waits](#runner-pool-waits)), and when they last moved.
A missing reply does not reach the desk while the session's work moves: a head pushed since the check-in, or a review, check, queue or landing change on its pull request, holds the notice until an hour passes with neither, since a stale handover is not a blocked builder.
A final review of a current head that the review runner gave up on after the check-in counts as such a change, since the factory then tells the builder to ask again.
Nor does it reach the desk while the factory or CI holds the work: one of the session's pull requests is in the merge queue, has its checks queued or running on its current head, or has a final review of that head queued or running.
A factory pull request that conflicts with its base waits on nothing, since GitHub runs no checks on it.
Such a wait holds the notice however long it lasts: a wait past its own limit is reported by that wait's own notice (for example `approved-waiting`, `queued-no-runner` or the owner's `runner-pool-wait`), not as a blocked builder.
A review that stays queued holds the notice too, and its own [queued-review notice](#a-review-that-stays-queued) tells the lead once it has waited `notices.reviewQueuedMin` minutes, with why it waits.
The builder's own `blocked` answer reaches the desk at once.
The desk reads the handover for the builder's reason.
The check-in leaves the session running.

Recycle warns a builder once at 7 hours 30 minutes of active work and once at 23 hours in all, skipping warnings while a pull request waits in the merge queue or the task has landed.
At the limit it asks the builder to commit and push first, update the handover with the next step and end the turn.
Active work is the time the session runs turns: each recycle pass that finds it running adds the time since the previous pass, at most 15 minutes, to its count in `task-costs.json` (`active`), and time it spends idle or unloaded while its pull request waits for checks or a verdict does not count.
A session listed for 24 hours in all is stopped the same way whatever its active time.
The three-hour check-in, the eight-hour floor and the 24-hour ceiling measure wall-clock time from session creation, including idle time spent waiting for review or a merge queue, so no session is stopped before eight hours in all.
On a later tick, recycle archives the session as soon as it is idle or unloaded, or interrupts and archives it once the ten-minute grace period has elapsed.
An unloaded session stays unloaded during the grace period.
The job releases the archived session's claim.
After grace it records the branch, HEAD, cleanliness and whether the matching origin tracking branch contains HEAD, and passes that snapshot to the next session or the desk.
It keeps the workspace even when the worktree is dirty, unpublished or unreadable.
The job never commits or pushes builder work.
The pull request, queue position, and workspace stay available for a continuation from the handover.

When the archived session's issue is still open and unclaimed and has an open pull request on a branch of the slot (`<slot>/...`), the task is resumed.
A session left behind (above) is resumed the same way while the pull request it left is open and its owner marker still names that session or none.
Its prompt says the session closed without its claim rather than that it reached the eight-hour limit, and it names the factory pull request as `<factory repository>#<n>` with `crewmill-task adopt factory-pr:<n>`.
Until it is resumed, its issue is no slot's ordinary candidate, so no other slot starts it fresh even when its pull request is the factory's, which the collected state does not show.
Its stop is dropped, with a `recycle.log` line and no notice, once its pull request closes or another session adopts it, once the lead clears an uncleared pull request's owner marker after the desk was told, or on the tick after the desk is told when recycle had already cleared a first stop's markers (`clearedAt`) and same-slot resume did not start (the issue is then any seat's, as one whose pull request no session owns); while a held or non-adoptable pull request waits or the open pull requests cannot be read, nothing is decided and the desk is not paged.
When clearing an archived builder's owner markers fails transiently on GitHub (an unreadable open pull request list, a failed fresh GET, or an unconfirmed PATCH), recycle persists a pending clear record in `pending-owner-clears.json` and retries it on later ticks under the same `recordBatch` lock, hold, and live-owner guards until each pull request is cleared, closed, held, or adopted by another session.
The recorded pull request is the session's own (its marker named the session before cleanup) and names its issue, by a reference or its `<slot>/issue-N-` branch; with none, no stop is recorded, and with several, the resume adopts one while `recycle.log` names the others and reports whether their owner markers were cleared for adoption.
On the next tick with the slot empty, the job opens a workspace on the stopped session's own worktree and starts a fresh session of the same slot on the same issue, ahead of the slot's ordinary candidates and without the usual 30-minute gap or second sighting.
The prompt names the saved copy of the handover in the factory home's `task-handovers/` directory, and tells the session to run `crewmill-task adopt pr:<n>` first, which moves the pull request's owner marker and the issue's claim to it, so review verdicts and queue notices reach it.
The fresh session's eight hours of active work count from its own start.
The stop record keeps `resumedAt` and `resumedBy`.
A stop is eligible for 48 hours after archive.
Each issue gets up to `task.maxResumes` fresh sessions (default 2, range 0 to 5), counting hard stops and sessions left behind together.
The desk hears nothing of a resumed stop.
If the fresh session has not started two hours after the archive, or its worktree is gone or outside the reviewed roots, the desk gets the notice below as for any other stop, with the reason.

When the limit is reached, or a resumed session has no new commit since the previous stop or progress cannot be verified, the job sends the desk one `BLOCKED` notice with the reason, elapsed time and last status line of the current handover.
The notice points to a private copy of the current handover in the factory home's `task-handovers/` directory when one was available.
The ordinary archive rules above still apply before the hard stop, and a factory landing keeps its revert window.
Dry mode reports the hard-stop actions without sending messages, archiving or releasing claims.

Each finished session's provider, model, elapsed time and available input, cached and output tokens are kept in `task-costs.json` in the factory home.
The record keeps the last 100 finished sessions and any additional sessions finished in the last seven days.
The file is replaced atomically with mode 0600.
`crewmill status` shows seven-day median cost and elapsed time and the three highest known costs.
Claude cost comes from Paseo's `LastUsage.CostUsd`, and Codex uses the list-price estimate from the rollout reader used by `crewmill cost`.
A Codex estimate sums requests with known prices and records how many requests had unknown prices.
When there is no usable dollar reading, the cost is unknown.
Once the latest 100 sessions contain 5 known costs, an idle session whose known cost passes 3 times their median gets the desk (`lead`) one `TASK COST` note.

### Work on a bundle

Add the `bundle` label, one builder role and one wave to the parent issue, and attach the work as GitHub sub-issues in the product repository.
Use two to five related issues with the same role and wave.
Members must be smaller than `size:L` and ready to work together, without a block, an open owner ask or dependencies outside the bundle.
Keep other active holds in place.
Use `needs-g6` on the parent and every member when the work is expected to touch guarded paths.
The status report shows held members, flags invalid bundles, and flags a valid bundle that no builder can claim, naming the member that blocks it: one claimed on its own, one an open PR names, or one a landed PR completes while it is still open.
A landed PR completes an open issue only when it landed after the issue last became open, so a reopened issue is offered again.

The builder claims the parent, which holds a single lease on its open members.
The runner confirms the live membership before opening one session and includes each open member's issue body in the briefing.
Use one commit or PR section per issue and include its own reproduction and evidence.
Add one `Closes #N` line for the parent and each member being completed.
Check the status report before requesting review.
It flags missing closing lines, size above `task.bundleChangedLines` (600 by default), and guarded diffs submitted with members labelled for ordinary review.
G6 reviews the entire PR when it touches a guarded path.
Split unrelated or differently guarded work, and revise the closing lines to match.

Run `crewmill-task unbundle <bundle> <member>` while holding the parent to detach a member and continue the rest.
The desk can also detach a member.
Post the reason and record a separate hold when the issue needs a decision.
After detaching, any issue-level hold or dependency still applies.
An already assigned bundle can finish its remaining single member after a split.
A new assignment requires at least two linked members.

The close-tasks job verifies membership on GitHub and closes the parent once every member is closed, including members closed as not planned.
A partial landing follows the idle handoff path.
If the PR already closed the parent while a member remains open, the factory applies the block before reopening the parent and freeing the slot.

Status and the cost reports compare bundled and unbundled work over their reporting windows.
They divide finished builder-session cost and elapsed time by distinct member or standalone issues closed in the window.
They display pricing and timing coverage and exclude the parent from the closure count.
A partial pricing estimate uses the available subtotal.
Shared review and queue overhead is outside these task-session readings.

## Early sweeps

On each hourly tick below `sweepFreeDiskPct` (12 by default), the scratch and workspace jobs each bring their daily pass forward at most once in four hours.
Set the integer percentage with `crewmill config apply`.
The effective line is at least one percentage point above the warning, capped at 100.
Both jobs wait until the next hourly tick to sample space, so they can start up to an hour apart.
Run `crewmill status` for the current reading, effective lines and last early pass of each job.
The jobs take turns under `early-sweep.lock` and reserve each attempt before gathering evidence.
They keep their installed modes, stop files, listing checks, age limits and normal hourly continuations.
A pressure pass during the first dry day preserves the original listing and its time for the full 24 hours on both runtimes.
The lead gets the disk report in place of an early workspace removal summary.
The next ordinary daily summary includes the accumulated early and quick work.
A busy lock or an unwritable reservation leaves the normal tick available.
An unreadable runtime, a refusal or a waiting pass lets the next hourly tick retry.

## Scratch sweep

Each slice logs up to ten largest measured retained scratch folders and why they stayed.
Size measurement has a 30-second budget after the retention decisions. If that runs out the report marks incomplete coverage and keeps the completed sizes.
On macOS it reads private bytes with getattrlist (ATTR_CMNEXT_PRIVATESIZE), excluding blocks shared between folders even when deleting both could release them.
Elsewhere it labels apparent bytes, and an unavailable measurement is marked explicitly.
The measurements are for diagnosis only.

### Session scratch

Builders and standing roles receive a private folder for `FACTORY_SCRATCH` and `TMPDIR`.
Reviewers use their existing `review-<id>` workspace for `FACTORY_SCRATCH`.
Reviewers inherit the usual temporary directory because UUID paths can exceed Unix socket limits.
A runner opens a matching folder under its own scratch root.
The folder name comes from the project and task, so a replacement on that task can reopen it immediately.
The ownership marker records the task and each start refreshes its timestamp.
If the private path is unsafe or unavailable the launcher logs a reason and passes the usual shared scratch root to the session.
Commands that coordinate across sessions resolve the installation root from the marked private child.

Live sessions keep their folders between turns.
The local and runner sweeps wait a day after the last task archive or the latest write anywhere inside, whichever comes later.
Standing roles need seven quiet days.
Missing history also needs seven quiet days and a successful session listing with no live owner.
An unreadable listing keeps the folder.
After that the usual listing and removal checks apply.

`crewmill sweep` (`sweep.ts`) deletes unused direct children of the marked factory scratch root.
A folder is kept when anything in it changed in the last 24 hours, the first four hex of a live session's ID (agent or provider session) are in its name, a live session works in it, a process has it open or names it, a current handover names it, it holds a checkout with work the factory cannot prove saved, a registered worktree or a mounted volume, or anything in it cannot be read.
An enabled project's optional [`scratchSweep`](../../docs/reference/project-file-defaults.md#scratchsweep) declares when loose files beside checkouts are disposable and can extend the minimum age for a matching folder.
Each hourly tick takes the next slice of the daily listing, admitting at most 96 checkout candidates, one at a time, with due listings first.
The installed command runs at lower CPU and disk priority where supported.
It reads session, handover and host activity together and refreshes that evidence when a deletion is due.
Each deletion repeats the local guards including worktree, untracked and ignored files, stash and unpushed refs.
An unchanged dirty checkout can reuse its previous refusal while a digest over all paths and metadata, including the Git directory, still matches.
That evidence can only prevent deletion.
A continuation accepts up to five minutes of scheduler jitter.
A prior listing that is a few seconds short of a full day waits in the tail for another tick.
Each folder waits a full day from its own listing.
A tick that reaches the end of the rotation waits for the next daily or early pass.
The sweep first checks the files, stash, linked worktrees and commits against origin tracking branches without fetching.
It asks GitHub about remaining commits in one batch of at most 96 when both quotas have room above the shared floor.
A successful answer records the repository node ID and full commit SHA for up to seven days.
The private commit cache has an integrity digest and a damaged or unreadable file starts cold.
The cache cannot prove that a folder is inactive or unchanged.
A clean two-parent merge also qualifies when Git reproduces its exact tree and both parents are saved.
It keeps the folder on uncertain evidence.
The review job checks a finished review's own folder immediately after its verdict and archive are recorded.
It rechecks idle processes, folder ownership and contents, and requires upstream confirmation of every checkout tip including reflog entries.
Loose files, folders, links and untracked checkout files are scratch once the review has a posted verdict and archived session.
The sweep removes links without following them.
If checkout proof fails, the job can still prune idle downloads directly under the review and ignored node_modules inside a checkout when neither HEAD nor the index tracks them.
The armed hourly scratch sweep retries finished reviews separately from its daily listing, without the quiet day or listing delay.
Before running the slower content checks, it judges finished review folders past their project's retention limit (`review.folderRetentionDays` in `.factory/project.yml` or `reviewFolderRetentionDays` in `crewmill config apply`, 7 days by default, with `0` switching the limit off).
A finished review folder is past that limit when it has one consistent finished review record with a posted verdict archived more than that many days ago and nothing inside the folder has changed for that many days.
For such a folder the sweep skips only the content checks (commit confirmation, changed files, stash, unknown origin, bare repository, Git lock files and unreadable checkouts), while keeping and re-reading every other guard just before removal: a valid scratch root, folder and content ownership, a direct child that is not a link, one consistent review record, no live session, process, open file or running command, no handover that names it, no workspace, no mounted volume or session marker, no worktree registered from a repository outside the folder, and no live worktree registered outside the folder from a repository inside it.
Each folder removed this way logs `removed finished <name>: past the <N>-day limit`.
Folders without a review record, or whose review did not finish with a posted verdict, stay subject to the ordinary rules.
It rotates through the remaining eligible folders once, starting another batch of up to 384 after each eight-second shortlist for up to 24 minutes.
When the daily rotation also needs work, the finished review budget is 12 minutes so the daily queue and size report get their own time.
Local full inspections at retirement and recheck each get up to 2 minutes within the budget of their pass.
Each batch asks GitHub about up to 96 commits per request and at most 48 requests, so a full clone with thousands of tracking tips can finish in one pass.
A low quota or an unusable reply ends the requests, and the next pass resumes at the saved position.
The archived session history is read once at the start of the review pass, and every removal reads the current sessions, processes and open files again.
Retirement shares 90 seconds across a dispatch pass and logs how many folders await the hourly sweep when that time runs out.
The scheduler wakes every five minutes and starts a pass when an hour has elapsed since the previous start.
The scheduled pass has a 29-minute limit including daily work.
Early wakes return the last completed exit code silently so doctor and the watch continue to show a failed pass until a due pass succeeds.
Run `crewmill sweep` directly for a manual pass outside the schedule.
Manual and scheduled passes share the same exclusive lock.
Doctor flags an older hourly definition for reinstallation with the existing sweep mode.
If an initialized home loses its private handover directory, restore its standing handovers from backup.
Only after verifying there were no private handovers may the owner shell or current lead run `crewmill seat init --repair-handover` in that project.
The command creates an empty directory with mode 0700 only for version 1 state with no recorded decision, including retired roles.
An archived legacy roster requires restoration even if the imported roster recorded no stop.
For indexed checkouts the shortlist collects Git tips before checking the index and working tree, so one GitHub request can confirm up to 96 distinct commits.
A checkout without an index requires a complete review record and a readable HEAD tree.
The inspector accepts an empty working tree or a partial checkout whose remaining files match HEAD in bytes and executable mode.
It keeps untracked files inside such a checkout, links, missing comparison blobs, locks and uncertain Git state.
The inspector reads private copies of the refs and reflogs and compares files without creating an index, running filters or fetching missing objects.
For a review checkout with up to 4,096 distinct tips, each pass skips confirmed commits and asks about the next missing ones.
After a full batch the next request starts beyond the last tip requested and wraps around, so private commits cannot monopolize a stable listing.
The checkout stays if any tip lacks confirmation, including when earlier receipts expire before the last batch succeeds.
Only a full inspection with matching checkout evidence can authorize removal.
The pass reads the review records once and checks file identities, sizes and change times again before removal.
The sweep rereads only changed files, at most 128 times per file per pass.
A change to a folder's own records or a conflicting owner defers that folder alone.
The daily sweep carries its unchanged listing to the next pass.
A newly unreadable source or the read limit stops the hourly batch, while unrelated daily scratch can still proceed.
A missing entry during inspection permits one fresh traversal within the deadline.
Unreadable content and incomplete checkouts stay in place, with the failing operation and error code logged when available.
The hourly listing reports how many folders it kept for a missing Git index, separately from an index of the wrong type.
The eight-second listing resumes after the last folder reached in name order, wraps at the end and logs one count for the rest of a timed-out batch.
It skips package trees under node_modules and defers regular file checks outside Git metadata to the full inspection before removal.
That inspection rejects writes since listing began and checks owners, mounts, links and hidden checkouts even inside packages.
The disk warning reports review folders and measured bytes when they exceed a tenth of available space.

The sweep reads each registered project's current review table, legacy history and monthly archives.
A bad record is identified in the log and cannot qualify its folder.
A posted verdict, including a withdrawal, lets the sweep remove recognized review notes alongside a clean checkout.
For a recorded archived session without a verdict, a later request on another head of that pull or a quota-checked report of closure, merge or a new head also proves completion.
A missing session with no record stays.
The same Git and activity checks apply to every checkout in a finished review.
A local contract run keeps its logs even if its process is killed.
The sweep lists a project directory only if its private owner marker matches its log, the original PID and start time are gone and nothing holds it open.
Only that marked project directory can go on a later pass.
A live session is one on the roster, or one Paseo lists as anything but closed.
When Paseo, the roster, `lsof`, `ps`, git or the handovers cannot be read, or Paseo lists no session at all, the pass deletes nothing and runs again an hour later.

`sweep/install.sh off|dry|on` installs the launchd job, which starts a daily rotation and resumes unfinished portions hourly, logging to `scratch-sweep.log` in the factory home.
With `on`, the first rotation lists every candidate and the second rechecks every listing before arming.
Using a listed folder again before arming holds deletion for the whole installation.
Then it stays dry and says so, until a person removes `scratch-sweep.json`.
Each deletion needs its own unchanged fingerprint, a listing at least a day old, and fresh local evidence just before removal.
After arming, reuse restarts the wait for that folder alone.
A folder keeps its listing and its own timestamp until its next turn.
A pause longer than 48 hours invalidates all listings.
A folder that exceeds its own limit of 32 clones or one minute is logged and kept until the next rotation.
`scratch-sweep.off` in the factory home stops it.

Each deletion's size counts a hard-linked file only when every link is inside the folder.
APFS clones cannot be told apart, so the `df` figures before and after a pass are what it really freed.

## Workspace sweep

`crewmill workspace-sweep` (`workspace-sweep.ts`) runs once a day, with an hourly quick lane, to archive finished Paseo workspaces of the project's Paseo project (`product.paseoProject`, under `product.checkout` or the project's Paseo worktree folder: `product.paseoWorktrees`, the installation's `local.paseoWorktrees`, or the folder Paseo lists the project's worktrees in) and judge each linked worktree registered in the product repository, wherever it lives.
The main checkout, enabled project checkouts, installation homes and their app and product folders stay protected, as do worktrees containing these paths.
To protect a worktree or a whole folder, use `crewmill config apply` with `{"local":{"worktreeKeep":["/absolute/path"]}}`.
The daily pass reads the global session list, so a live session in another project keeps its worktree too.
Outside the scratch and project Paseo folders the daily pass considers up to 32 new paths at a time, then continues in path order on later days and revisits its previous listing.
These worktrees need seven days without changes, a successful notice to the lead naming the path and branch, and at least 24 hours after that notice before removal.
The hourly lane stays within the usual roots.
Use Git 2.36 or later for the NUL-separated registration list (`git worktree list --porcelain -z`).
The sweep checks sessions and open files again for each outside tree due for removal.
The scheduled tick uses background CPU and disk priority and processes one removal at a time.
The standalone sweep still judges only its own records.
The keep list protects both sweeps, doctor and explicit standalone release.
A release refusal names the matching entry, so the lead can check the setting before considering release again.
An invalid or unreadable setting stops the sweep.
A project workspace is archived with `paseo workspace archive <id>` (never `--force`) only when it has no non-archived agent, or every non-archived agent in it has been `closed` for 24 hours or more and carries neither a roster role label (`roster.ts`) nor the `lead` role.
Every non-local workspace whose folder is one registered worktree, or inside it, is judged with the others on that worktree as one group: the group is archived only when every member qualifies, and then every member is archived in the same pass, because Paseo removes a worktree only with the last active workspace on it.
Because `paseo workspace archive` also removes a clean worktree on disk, any non-local group whose worktree exists on disk or in git must also pass every worktree safety guard (excluding only its own workspaces and their verified agents) and stay unchanged in its fingerprint across the two passes.
It never archives the lead's workspace, any workspace holding a current roster agent or a running/idle agent, or any workspace with an agent labelled `purpose=owner-brainstorm`.
A registered worktree is removed with `git worktree remove` (never `--force`) only when no live workspace or non-archived session uses it, it is not locked, no process has it open, `git status --porcelain=v1` is clean, nothing in it or its gitdir changed in the last 48 hours (seven days outside those roots), and its `HEAD` is on an `origin/*` branch, is the head commit of a merged or closed pull request, or is inside one.
`HEAD` is inside a merged or closed pull request when GitHub lists that pull request for the commit and `git merge-base --is-ancestor` finds `HEAD` an ancestor of its final head, fetched as `refs/pull/<n>/head` (which GitHub keeps after the branch is deleted, writing no ref, not even one a configured fetch refspec would update, and no `FETCH_HEAD`) when it is not already in the checkout.
A worktree often stops a few commits short of its pull request's final head, when a later session or a merge of the base branch pushed the last commit.
A fetch that fails, or a final head that cannot be read, keeps the worktree.
Every other worktree is logged with why it was kept and left untouched.
When Paseo, the roster, `lsof`, git worktrees or the root checks cannot be read, the pass is refused and removes nothing.

A process left running in a finished group's worktree is a stray when it is this user's, works in the worktree, every process up its parent chain to launchd also does, and the whole tree under that launchd child serves only this worktree (every descendant this user's and working in it, none holding a file in another registered worktree).
A process started from a terminal, an editor or a live session has an ancestor working elsewhere, and a shared daemon born in the worktree (a tmux server, a helper for several worktrees) has a descendant or a file elsewhere, so neither is ever a stray.
When strays are all that keep a finished group, a pass lists them with their identity (pid, parent, command, folder and `ps` start time), and a later armed pass of the same lane gathers again, re-judges the group with every guard and sends `kill -TERM` (never `KILL`) to each one still the same process, logging every stop.
A dry, held or not yet armed pass only logs `would stop process`.
The lead or owner can run `crewmill workspace-sweep lock /absolute/path issue 123` or `crewmill workspace-sweep lock /absolute/path until 2027-01-31`.
These write the Git lock reason `issue #123` or `until 2027-01-31`.
An otherwise eligible locked worktree, including one without a workspace, gets one notice to the lead after the project's issue closes or after the final UTC day passes.
An unreadable issue stays pending.
A lock with no recognized end gets one notice so the lead can give it one.
The sweep records delivered notices per path and reason in `workspace-sweep.json` and never unlocks anything.
After checking the work, the lead or owner can run `crewmill workspace-sweep unlock /absolute/path` under the same pass lock.
The unlocked worktree then needs the normal listing and recheck.

There are two lanes, each with its own part of `workspace-sweep.json`.
The daily lane runs once a day over everything else and keeps `lastPass`, its listing, `held` and `armed`.
The quick lane runs on every hourly tick over groups whose every agent is archived and whose worktree `HEAD` is the head of a merged or closed pull request, or inside one: it judges them with a 1 hour unchanged window and every other guard, keeps only `quick` (its time and listing), acts only once the daily lane has armed, and archives a group listed by the previous quick pass at least 45 minutes earlier if it is unchanged.
A finished workspace whose PR merged is so archived about two to three hours after its session is archived, instead of three to four days.
Quick passes tell the lead nothing; the next daily summary counts what they did.
Every pass rewrites `waiting`, the finished workspaces still there and why, which `crewmill status` shows as a count with the top reasons.
A workspace kept because its `HEAD` is on no origin branch and in no merged or closed pull request (a detached `HEAD`, or a branch with no pull request) only a person can settle, so `crewmill status` also names those workspaces on a line of their own.

`workspace-sweep/install.sh off|dry|on` installs the launchd job (`io.github.crewmill.workspace-sweep`), which ticks hourly, logging to `workspace-sweep.log` in the factory home.
With `on`, the first pass is dry and logs what it would archive or remove; the next pass acts only on items listed unchanged within 48 hours, and stays dry (held) if any listed item was used again before arming, until a person removes `workspace-sweep.json`.
`workspace-sweep.off` in the factory home stops it.
A pass holds `workspace-sweep.lock` in the factory home, and a run that finds it held skips its pass.
Every archive, removal and stop is logged with its reason, and one summary line a day is sent to the lead only when at least one workspace or worktree was removed or one process stopped.

### On the standalone runtime

On an installation set to `standalone`, the same job runs a pass of its own (`workspace-sweep-standalone.ts`) over the runtime's records in the installation home (`workspaces/` and `sessions/`) instead of Paseo's, once a day with no quick lane, keeping its state in `workspace-sweep-standalone.json`.
It cleans up what archiving a session left: a worktree kept with uncommitted changes, a hard-stopped task's worktree archived with `keepWorkspace` that no session took over, and a record whose folder is gone.
A worktree record is judged together with the local records inside its folder (a replacement's, or a resumed task's), as the runtime settles them together; any other local record is judged alone, and only its record is archived, never its folder.
A group is kept while any live session works in it, by its record or from a folder inside the worktree (a successor that took the task over), while a turn of its sessions is still stopping, when one of its sessions is the lead's or on the roster or labelled `purpose=owner-brainstorm`, and for 48 hours after the newest of its records' creation and its sessions' activity and archive, the window in which a hard-stopped task is resumed in its worktree.
A standalone workspace kept at archive stays after the 48-hour wait if the sweep cannot verify its HEAD on an origin tracking branch.
A worktree goes only when it is in the runtime's `worktrees/` folder, this user's own real folder, registered in its repository, not locked or prunable, open in no process, clean (`git status --porcelain=v1 --untracked-files=all`) and unchanged for 48 hours in it and its gitdir.
It is removed by the runtime's own archive: its sessions drop `keepWorkspace`, the last one archived settles the workspace as its own archive would have (`git worktree remove`, never `--force`), and every session record of the group's workspaces has its `workspaceKept` cleared.
A record whose folder is gone is archived the same way, after git forgets the worktree (`git worktree prune`).
The first pass is dry, a later armed pass acts only on a group listed by the previous pass with the same fingerprint (its records, its sessions' states, and the worktree's `HEAD`, branch and newest change) after gathering every record again, a listed group used again before arming holds the sweep until a person removes `workspace-sweep-standalone.json`, and an unreadable record, roster, worktree list or `lsof` refuses the pass, as on Paseo.

A finished worktree that only its uncommitted changes keep is told to the lead once per state of its changes (a pass on which another guard keeps it first does not forget what was told), and stays until they are committed or discarded, or until the owner releases it.
`crewmill workspace-sweep release <workspace>`, run with the owner's OK, records the changes as they are, read as bytes (git's patch and each untracked file's content), so an edit in any encoding shows.
A later pass whose every other guard lets the worktree go lists it, and the next one copies the changes into `kept-changes/<workspace>-<time>/` in the installation home (mode `0700`): `changes.patch`, which git writes itself (`git diff --binary --output=...`, never a configured external diff or text conversion, and in the default format whatever `diff.noprefix` or `color.diff` say), the untracked files under `untracked/`, and `kept.json` with the branch and `HEAD`.
It then proves the copy before anything is removed: the changes read again are still the released ones, the saved patch and every saved file hold the same bytes, and the patch reverses cleanly in the worktree (`git apply --check --reverse`).
On any doubt the worktree stays, the unproven copy is removed, the release ends at once and its group leaves the listing (even when a later group refuses the pass, so the next pass is not held), and the lead is told why.
Only then is the worktree removed with `git worktree remove --force` (once, so a locked worktree still stays) and its records archived.
Any change to the changes after the release makes it lapse, and the worktree stays until it is released again.
Nothing removes `kept-changes/`: what is in it is the owner's to keep or delete.
A read of the changes uses a private `.workspace-sweep-read-*` folder in the installation home, removed after the read; a later pass removes one a stopped pass left behind once it is an hour old.
Ignored files go with a removed worktree, as with every `git worktree remove`.

On a standalone installation with runners, the daily workspace pass lists each host separately.
For a recorded runner worktree, the pass checks the roster, recycle holds and sessions, including successors working inside the folder.
It waits until the records and archived sessions are at least 48 hours old and lists a clean worktree twice with the same branch and commit before retrying archive.
The runner checks the expected branch and commit or the expected absence again at removal, along with active turns, open files and changes.
It queues removal with worktree creation and disables the repository's filesystem monitor for cleanup.
Worktree removal requires request version 2.
Review clone removal requires version 3.
The runner reads a review clone through a private Git directory that excludes the checkout's configuration and hooks.
The installation checks each reported commit against GitHub, including local tracking refs, and requires an archived review with a verdict or ordinary completion.
The daily runner sweep saves positive commit receipts for up to a week in the installation's private `runner-sweep-commits.json` and rotates through missing tips in batches of 96.
An agent-lost review stays.
A folder with unfamiliar artifacts or untracked checkout files needs a finished record with cost on that runner, even on the second daily listing.
The runner repeats the tracked-file check and compares the completion requirement, clone identity, HEAD and commit list at removal.
During a rolling upgrade, a version mismatch keeps the worktree for a later pass.
Dirty work stays on the runner until committed or discarded.
If removal succeeded but its reply was lost, two matching listings of the missing folder let the runtime settle the workspace and its archived sessions.
The pass lists clean linked worktrees without an owner and unused scratch folders unchanged for at least 24 hours.
It logs the reasons it kept other folders.
Only an armed pass can remove a folder from the previous listing, after checking its owners, changes and runner path again.
A runner that cannot be reached keeps its folders.

### Session retention

The runtime keeps every session it ever ran, archived ones included, and the readers that list archived sessions (this sweep, the standalone cost snapshot, owner checks of an archived owner) read that whole history each time.
After the sweep, each tick of the same job runs `crewmill session-retention` (`session-retention.ts`), once for each enabled project of an installation with several (`workspace-sweep/session-retention.sh`), which hard-deletes that project's old archived sessions, so that history stops growing without bound.
It is off by default: it deletes nothing unless the job's `FACTORY_SESSION_RETENTION` is `dry` or `on`, which `FACTORY_SESSION_RETENTION=dry workspace-sweep/install.sh on` sets, and `session-retention.off` in the factory home stops it.
A session is due when it carries the project's team label, is archived and `closed` with no background work, and its archive, creation and last activity are all older than `sessions.retentionDays` (30 days by default, at least 14, set in `.factory/project.yml` or with `crewmill config apply`).
A session is never due while a roster seat, an open workspace, a row of the live review table (`review-sessions.json`), a seat hand-off (`seat-handoff.json`) or an unfinished subject of the factory state still names it, in this project's home or in that of any other project of the installation: an open pull request's owner marker, an open issue's claim, an open ask.
A claim names its session by the first 8 characters of its ID, so any such prefix keeps every session whose ID starts with it.
Nor is one while an open pull request of the factory's own repository, on any base, names it in an owner marker line: the collector folds in no factory pull request, so where the factory repository is no project of the installation no project home holds those, and each pass reads them once from GitHub (`openPullsRest`, a page per 100 open pull requests; issue 291).
A fork's owner markers name nobody, since anyone can write its body.
Any of these files, the roster, that list or the runtime's session and workspace lists that cannot be read stops the pass before it deletes anything.
`dry` logs how many sessions are due and kept, and each session the next pass would delete.
`on` deletes at most 50 a pass, oldest first: it inspects each one again and keeps it if it is no longer archived or it runs, then deletes it with `paseo delete <id>` (the whole ID, never a prefix) or, on the standalone runtime, by removing its record, inbox, turns and log, which that runtime refuses for a session that is not archived.
`on` runs only from its job, the owner's shell or the current lead's session, outside any other session, while `dry`, which only reads, runs from anywhere.
A delete that fails ends the pass there and fails the tick, and the next tick tries again.
A pass holds `session-retention.lock` in the factory home and logs to `workspace-sweep.log`, and it tells nobody.

What a deletion loses is the runtime's own record of the session: its transcript (Paseo's timeline, or the standalone runtime's turns and log), its labels and its times.
The factory's own records keep their own copies: the cost snapshots (`cost-snapshots.jsonl`) hold each session's cost, role and tokens as they were read while it ran, the review archive holds its review rows with their costs, and the event log holds its events.
A provider's own transcript outside the runtime (Claude Code's under `~/.claude/projects`, Codex's rollouts) stays.
Past the retention, a cost report finds a deleted session's role in the snapshots rather than in the runtime's record, which the 7-day week report never needs, since the retention is at least 14 days.

### Branches of finished pull requests

The hourly workspace job also runs an optional branch sweep for each enabled project, including on standalone installations.
Set `FACTORY_BRANCH_SWEEP=dry workspace-sweep/install.sh on` to list candidates in `workspace-sweep.log`, then use `FACTORY_BRANCH_SWEEP=on` on installation to allow local deletion.
Omit the variable or set it to `off` to stop the pass.
Touch `workspace-sweep.off` in the installation home to stop workspace and branch cleanup, or `branch-sweep.off` in a project home to stop just that project's branch cleanup.
The workspace mode controls only workspaces, so an explicitly enabled branch pass can delete branches even with `workspace-sweep/install.sh dry`.
Only with the owner's approval, set `FACTORY_BRANCH_REMOTE=owner-approved` when installing the job to include GitHub branches.
Remote deletion defaults to off and requires both switches, even for branches already listed locally.
Set `FACTORY_BRANCH_KEEP` to comma-separated exact branch names to keep across the installation, including any custom release lines.
The sweep always keeps the default branch and release or releases names and their slash, dot, hyphen or underscore variants.

Each project advances through up to twelve names per hour at background disk and CPU priority, while the shared GitHub quota permits.
The project's `branch-sweep.json` records the cursor and the evidence for each listed candidate under `branch-sweep.lock`.
A later visit must find the same heads and the same closed pull request at least seven days past closure.
Remote deletion also requires a confirmed merge of that pull request.
The head must still match GitHub's pull ref, even where the upstream branch is gone.
A protected GitHub branch, an open pull using the name as head or base, a worktree using it (including a rebase or bisect), differing heads or an uncertain read keeps the branch.
The job logs the branch name, commit and pull number before a leased deletion.
To recover in a scratch clone, run `git fetch origin refs/pull/<number>/head`, compare `git rev-parse FETCH_HEAD` with the logged commit, then run `git branch <name> FETCH_HEAD` only on an exact match.

## Program folder backup

`crewmill backup` (`backup.ts`) takes one dated snapshot a day of the program folder (`.superpowers/program`: handovers, the rules page, the roster, the ledger, task folders), which is in no git repository (`.superpowers/` is ignored), and also copies the event log, folded state, roster, seat decisions and standing handovers from the factory home into `backup/factory/<UTC date>` (mode `0600`, independent copies, never hard-linked or following symlinks, pruned to 14 days).
The daily job visits every entry in `projects.json`, including disabled projects.
The project at the installation root keeps the original paths even when the registry order changes.
Each other project has its own `backup/projects/<id>/` with the same `program/`, `factory/` and `last` layout.
Each project keeps its own 14 snapshots of each kind.
A failure names the project in the log and gives the pass a failing exit status after it attempts the other projects.
The next tick retries missing snapshots.
`crewmill doctor` warns by project when neither today nor yesterday (UTC) has both snapshots.
A snapshot is a full copy in `backup/program/<UTC date>` in the factory home; a file with the same size and modification time as in the previous snapshot is a hard link to it, so a day costs only what changed.
Left out are every `node_modules` and every folder below the program folder that holds a `.git` entry: a git worktree or clone is code, whose work belongs in git.
The backup line names each checkout it left out, so move one that holds unpushed work to the scratch root.
While the latest `backup/last` records skipped checkouts (`checkouts=<n>`), `crewmill watch` emits `ACTION backup-checkout-skipped backup:<day> skipped <n>` (routed daily to the lead, integer count only, no folder paths) until a clean snapshot clears it.
About 5,400 files and 0.4 GB on 7 December 2026, and the first snapshot of them took 3 seconds.
Nothing is deleted from the source or from a snapshot; only whole snapshots beyond the newest 14 are removed, after the new one is complete, and only folders named like a date.
A folder without a builder `handover/` directory is refused, so a wrong path never takes a snapshot of nothing.
`backup/install.sh on|off` installs the launchd job (hourly check, acts once a day, log `backup.log` in the factory home); `backup.off` there stops it.
To restore, copy out of a snapshot (`cp -a backup/program/<date>/. <folder>/`) and never edit a snapshot in place, because unchanged files are shared between days.
For another registered project, run these commands from the installation home with its registry ID and one complete UTC date.
Use an empty private staging directory and verify both copies before replacing any live files.

```sh
snapshot="backup/projects/$id"
restore=$(mktemp -d "${FACTORY_SCRATCH:-${TMPDIR:-/tmp}}/restore.XXXXXX") || exit 1
cp -a "$snapshot/factory/$day" "$restore/factory"
cp -a "$snapshot/program/$day" "$restore/program"
```

With the jobs paused and the current files saved, copy the needed files from `$restore/factory/` to that project's registered home and from `$restore/program/` to its configured program directory.
Restore the roster, seat state and private handovers together and check `crewmill --project "$id" roster` before resuming jobs.
The copy is done in Node, not with rsync, which the CI image lacks.

### Builder outcome routing

Each task start logs an `outcomes dry` recommendation in the route reason by default.
Read the proposed provider/model after the issue number and the actual one in the route event's entry.
The default preserves headroom routing, including its reservations, usage accounting and dwell time.
Replacements continuing a handover or escaping a limit always log a dry comparison because the transfer already has a destination.

Set `usage.routingPolicy.outcomes` in the project file or apply the same object as `routingPolicy.outcomes` through operating settings.
For example, `{"mode":"dry","explorationPct":10,"providers":{"codex":{"floorPct":20,"ceilingPct":70}}}` reserves ten percent of issue numbers for exploration and targets a 20 to 70 percent share for that provider.
Use `mode: on` (the JSON string `"on"`) to apply recommendations to new tasks.
The default exploration share is 10 percent and the allowed range is 1 to 100.
Exploration picks the least sampled eligible model, with a stable draw for each issue so retries agree.

The router considers the first reviewed model per eligible account, applying the builder's hard limits and last-resort rules first.
It checks projected provider shares against ceilings before preferring accounts within quota target and then gives the largest floor shortfall priority.
Shares count archived tasks with routing data and a known provider across this project's cost book, including tasks with missing prices.
Each pass also counts this project's live builder sessions by session ID and adds each confirmed start on its actual provider before routing the next offer.
A transfer replaces its predecessor and an archived task counts through its cost record alone.
Only archived tasks supply model scores.
A zero ceiling excludes the provider.
When no eligible provider has room even after rounding its allowance up to a whole session, dry mode logs the fallback and active mode waits.
If whole tasks cannot meet positive ceilings, the smallest excess wins until the next archive permits a closer split.
Among eligible models the score is landed sessions divided by total measured dollars including abandoned attempts, skipping zero, missing or partial prices.
It matches role and size and, when a linked pull request or earlier attempt supplies paths, requires a shared top-level path.
New issues without paths use role and size alone.
Ties prefer the headroom choice when eligible.

## Host memory

`crewmill status` lists the five largest processes by macOS footprint or Linux resident plus swapped memory.
`crewmill doctor` prints a warning on each requested diagnosis and `crewmill watch --all --only host-memory` checks the same thresholds.
The routed watch tells the lead once every 24 hours while a system service exceeds 10% of physical RAM or used swap exceeds physical RAM.
See [the host memory measurements](../../docs/notes/maintenance.md#measure-the-file-event-service-during-file-churn).

### Give a conflicting pull request a turn

Set `factory.turnMinutes: 120` in the project file for a two-hour turn, or choose another positive number of minutes.
Omit the setting to disable turns.
The merge job counts a confirmed base conflict once per approved head.
After the second conflicting head it pauses new admissions that touch a common path, including either name of a rename.
The earliest approval wins when candidates compete in the same pass.
An admitted pull request keeps its place.
Reverts, incident fixes and priority work bypass the wait.

For a pair or stack targeting the same base, put a line such as `Land together: #123, #456` in a member's description.
Only eligible pulls with a branch in the same repository can declare or join a group.
The job considers the union of their files and lets members of the holder's group through.
Only same-repository titles can identify a revert without a label.
When a comparison is unavailable or possibly truncated the job imposes no wait from that comparison.
The owner gets one notice per wait and `crewmill status` lists the deadline and overlapping files.

Landing, closing, marking the pull request as draft, applying the hold label, a CHANGES or WITHDRAWN verdict, or the deadline ends a turn.
Pushing a new head preserves the conflict count and original deadline, including when the base moves and a resolution needs fresh approval.
All reviews and CI checks still apply before admission.
Forks cannot earn or keep a turn and their descriptions and titles never affect grouping or exemptions.
If a read fails the job keeps the evidence to retry and lets new admissions through on that pass.
After expiry the pull request must wait two hours before it can earn another turn.
