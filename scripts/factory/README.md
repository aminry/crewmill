# Factory reference: the event log, `crewmill-task` and the jobs

This is the reference for the factory's commands and jobs.
For what the factory is and how a project connects to it, read the [repository README](../../README.md) first.

Agents record workflow state in an append-only event log instead of sending status messages, and the collectors, watchers and task runner below read and write that log.

## Where things live

- The log is `~/.local/share/crewmill/events.jsonl`, one JSON event per line, never inside a worktree.
- `state.json` beside it is the fold up to a byte offset; every reader folds only the log after that offset, so reads are always current.
- `FACTORY_HOME` moves both, for tests.
- `app/` beside it is a clone of this repository: the code every job runs.
- `product/` beside it is a worktree of the project's repository: what the jobs read, and where they run, so `gh`, the roster and the ledger resolve to the project.
- `tick.sh` moves both with `update.sh`: the product to its `main`, and the app to this repository's `main` only when the CI run of that commit passed.
- Every launchd agent and wrapper sets `FACTORY_PRODUCT_DIR` to that `product/`, and the app never reads a `product` inside itself.
  While `app/product` exists (a folder or a link), `tick.sh` runs nothing and the watch prints `INCIDENT app-product-checkout`; a person moves it away.

## For agents

Set `FACTORY_AGENT_ROLE` to your roster role (`platform`, `rm`, `g5`, ...); `PASEO_AGENT_ID` comes from Paseo.

```
node scripts/factory/task.ts ready 1378 --sha <full sha>
node scripts/factory/task.ts blocked 1357 "breakpoint short at 1181px"
node scripts/factory/task.ts unblock 1357
node scripts/factory/task.ts decision r2-allocation --question "..." --option "1: ..." --option "2: ..." --recommend 1 --for lead
node scripts/factory/task.ts resolve r2-allocation --answer 1
node scripts/factory/task.ts withdraw r2-allocation --reason "overtaken by events"   # lead only; the ask leaves Needs you
node scripts/factory/task.ts incident <slug> --severity prod --summary "..."
node scripts/factory/task.ts list --kind pr --state ready
```

The full verb list is at the top of `task.ts`.

### Submit a Mergify command

The collect tick requests the first Mergify queue entry for a product PR into the default branch once the Review gates App and the complete Pre-queue checks workflow pass on its exact head.
A project can make its Pre-queue checks require more on the exact head, such as visual proof for user interface changes.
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
If a label update or notice fails after posting, use the printed URL to find the existing comment before taking further action.

### Open or edit a builder pull request

Push your branch, then run `crewmill-task pr-open <branch> --title <title> --body-file <file>`.
It opens a draft against the product's default branch.
Use `--repo factory` for the factory repository or `--base <branch>` for a different base in the selected repository.
Edit the description with `crewmill-task pr-edit pr:<number> --body-file <file>` or use `factory-pr:<number>` for a factory PR.
These commands stamp the description with the live builder's Paseo session and its roster role.
Leave the owner markers out of the description file unless it already contains the exact current markers.
The factory uses `factory-owner` and `factory-owner-role` in every project.
Existing project configurations may retain the deprecated `ownerMarker` setting.

The scheduled GitHub collector restores missing product PR markers, or corrects an unknown UUID with the same eight-hex prefix, when the branch role and issue, explicit linked issue, roster session and live claim agree.
It rechecks ownership and the PR before editing, preserves the description and records `owner_marker_repair` on the PR in the event log.
Conflicting or unconfirmed ownership appears in `crewmill status` for the lead to resolve.
Issue #4625 traced a missed check notice to a hand-typed UUID with the right prefix and the wrong suffix.

### Wait for the pull request checks

After pushing, wait for the factory notice for your current head, including on a draft.
The watch tick reads the product's `draft-checks.yml` workflow and the factory's CI workflow.
It sends the PR reference, full head SHA, result and run link to the live builder session named by the PR's `factory-owner` marker.
A failure names the workflow's failed jobs when GitHub reports them.
The notice follows a fresh read of the PR and a check that the workflow ran on that head.
When the only failed job in a product draft attempt stopped at the draft-slot guard, the watcher retries it once per head after verifying the PR still uses the base workflow.
An ordinary failure, a refused retry or a failed second attempt reaches the builder in a red notice.
When the workflow has only cancelled attempts on the current head, aside from skipped runs, the watcher requests one full rerun and tells the builder.
It verifies the PR still targets the default branch and uses that base's workflow before requesting the rerun.
A subsequent successful rerun on the same head produces a green notice after a red one.
A red result can reload a closed builder when the roster and session identity still match and the builder still holds an open task.
For a sleeping builder without an owner marker on the PR, the watch requires the branch to name that builder's role and active issue claim.
An unmarked PR on the shared factory repository must also reference that product's issue.
When an exact green head still lacks a final review request or verdict, the watch wakes the sleeping builder once per head and names the outstanding reviewers.
The builder checks verification and any carried approvals before requesting review.
Where the project names the gate's carry check (`product.reviewGates.carryName`), a product notice also says whether each approval of an earlier head carried to this head and, when it did not, why: `Review carry: G5 not carried from <sha>: a file's patch changed (<path>)` (product issue 4869).
The reason is the factory's own words for the kind of difference the gate names, with the file only when it is a plain path, so no text from the pull request reaches the builder; the gate's full words are on the carry check.
A refusal whose reviewer has since approved the head itself is left out.
The note is best effort: the carry check is read once, when the notice goes out, so a check the gate finishes after CI turns green is not in that notice and no second notice follows; `crewmill status` still shows it.
Wait for this notice before requesting final review.
For a product draft targeting the default branch, the check watcher sends `pr-conflict` once per head to the marked live owner when GitHub confirms a conflict and has no Draft checks run for that head.
It reports the conflict paths it can verify and asks the builder to merge the base, resolve the conflicts and push, with a reminder to re-measure affected caps or shard weights.
GitHub can start Draft checks after the conflict is resolved.

### Request a fresh review

```sh
crewmill review 'example-org/shop#123' --as g5 --proof-plan
crewmill review 'example-org/shop#123' --checklist
crewmill review 'example-org/shop#123' --head <full-head-sha>
crewmill review 'example-org/shop#123' --as g5 --head <full-head-sha> --again 'visual proof added: <run link>'
```

Use the same commands with the factory repository for its pull requests.
Omit `--proof-plan` for the final review.
A proof-plan verdict has its own G5 comment and never satisfies the final review gate.
When waiting for a verdict, read the PR conversation comments and match the reviewer's comment to the current head.
The command records the current head when you omit `--head`.
It accepts heads from the pull request repository.
One final request asks every gate the change needs on the same head, so they run side by side: G5 always, and G6 when the labels or changed paths ask for it.
`--as` names one gate to ask whatever verdict already stands, but a gate whose approval the Review gates check carried to this head is refused with the head it carries from: repeat the command with `--again '<why the carried approval is not enough>'` to ask anyway.
The other gate is added when it has neither a verdict on the head nor a carried approval, and asking G6 always asks G5 with it.
The existing watch route can also enqueue an overdue review on a ready product PR.

#### Self-check before a final review

A final request is refused until the pull request body has a `## Self-check` section with the line `Head: <full-head-sha>` and one `- <item>: <what you checked>` line for every checklist item of the gates it asks.
`--checklist` prints the items and the section to fill in; `review-checklist.ts` is the one list behind it and the reviewer prompts.
A proof-plan request needs none.
Without the review session queue (the rollback path below), a request goes to the standing reviewer unchecked.

#### Findings

The reviewer is asked for every finding it can see in one pass, ranked, each on a numbered or bulleted line that starts with `[new]`, `[repeat]` (raised before and still open) or `[miss]` (on unchanged code an earlier pass should have raised).
Each non-blocking finding also carries exactly one disposition after the history tag: `[fold-in]` for worthwhile small work in this PR, `[follow-up]` for a real defect or operational risk that needs separate work, or `[optional]` for a suggestion to drop.
A `[follow-up]` includes the impact and estimated size so the builder can file it.
A later review is prompted with the earlier verdicts and the command that shows what changed since the last one.
`crewmill verdict` posts nothing for a `CHANGES` without a tagged finding, or for a `[repeat]` or `[miss]` on a first review.
The counts are kept in a marker on the verdict comment, in the review session record and in the collector's head reviews.
While the other gate has not answered a head, the builder's verdict notice says to wait for it before pushing; a session that ends without a verdict is reported to the builder.
A session that posted its comment and then failed is reported with the comment's link: the verdict stands, and only a product G6 approval (which sets the `g6-approved` label after posting) also asks the builder to check the labels or ask again.
A notice the factory could not send prints a `REVIEW ACTION` line.
The factory removes any line of the reviewer's text that reads as its own findings marker, so only the marker it appends counts.

`crewmill cost rounds <first-UTC-day> <last-UTC-day>` prints the CHANGES rate, verdicts per merged pull request and the new, repeat and miss counts for up to 14 days, beside the same measures for the pull requests merged from 2026-12-13 to 21:08 UTC on the 16th, when the baseline was taken.

The recycle tick starts up to six fresh sessions per reviewer role (`MAX_REVIEWS_PER_ROLE`) using its existing model routing and usage limits.
It deduplicates by repository, PR, role, phase and head, plus the PR body revision for a proof-plan request.
The prompt supplies the proof plan, linked criteria, head CI and a bounded diff with a command to read the pinned patch.
G6 also gets guidance for the affected paths.
An assigned session posts with `crewmill verdict --head`, then ends its turn so the factory can archive it and its workspace.
Starting and active reviews occupy slots.
A stale or failed review with an assigned agent keeps its slot until cleanup.
A recorded verdict frees its slot immediately, and a dispatch pass force-archives its agent if Paseo still reports it as running two minutes after the verdict.
A session archived without a verdict frees its slot on the next pass.
An idle, closed or errored one may only be between turns, so its review fails once every pass that saw it for 10 minutes found it that way, and no sooner than 15 minutes from its start.
A review whose session cannot be reconciled is named in the log at most once an hour.
Queued requests start in order in free slots on a dispatch pass.
The review job (`recycle/reviews-tick.sh`, every 20 seconds, log `reviews.log`, installed by `recycle/install.sh on`) runs `crewmill reviews`, so a free slot is used within a minute.
The recycle pass dispatches too, so requests still start every 10 minutes or so while the review job is down.
Both share `review-sessions.lock`; the job skips a pass while another holds it.
A start that fails waits 5 minutes before it is tried again, so frequent passes do not spend the GitHub quota, and the requests behind it can take the slot.
A replaced head requires a new request.
When the latest review returned CHANGES and the head is unchanged, use `--again` with a new reason of up to 500 bytes describing the evidence that changed.
The reason reaches the reviewer as untrusted evidence, and the previous verdict stays on record.
Requests without a reason reuse the latest request, and repeated reasons or requests while a review is queued or active do not start another review.
If a session ends without a verdict, repeat its request: a manual request replaces a failed one at once, before its workspace is archived, and keeps the reason of the re-review it replaces, even on a head whose approval is carried.
A failed session that posted its comment is not replaced, because the verdict stands, except a product G6 approval, whose label may be missing.
`--again` counts a failed session as a review only for a verdict it posted.
`crewmill status` shows the active and queued counts, each queued request's place and why it waits, and when the next dispatch pass is.
`Next review dispatch: STUCK` means neither the review job nor the recycle pass has run.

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
The owner decides whether any tier changes a review path, from the shadow data (product issue #4878, item D).

The tiers and their rules are in `review-tier.ts`:

- 3 deep: a path the project's path rule guards (G6 paths, protected paths, CI config and migrations are all in it), a `needs-g6` or `risk:` label, a weakened assertion, over 1000 changed lines or over 15 files.
- 2 standard: not deep, over 100 changed lines or over 5 files.
- 1 light: everything else.

"Assertions weakened" is any of: more assertion lines removed than added in test files; 5 or more assertion lines removed; a `.skip`, `.only` or `.fixme` added to a test file; a line with `tolerance`, `threshold`, `retries`, `budget`, `cap` or `maxDiffPixels` added or removed in a file that is not Markdown (any changed line of a file named for budgets, thresholds, tolerances or caps).
A file whose patch GitHub leaves out (binary or very large) counts for its size only.
The reasons list what made the tier, in words and counts, never in file names.

A tier only goes up while a PR lives: a smaller later head keeps the earlier tier, with the reasons and the head that set it.
The tier is read from the PR's own file list, so it needs only the head and its labels.

- The `review-tier` collector (`collectors/review-tier.ts`) records `reviewTier` (`tier`, `reasons`, `head`) on each open `pr:` subject.
  It reads a head's files once, at most 8 new heads a pass, keeps them in `review-tier-cache.json`, and applies the labels on every pass, so a label raises the tier with no further read.
  The files endpoint answers for the PR's current head, so the head is read again after the files and the read counts only if it is still the head the state names; a head that moved is read again on the next pass, with no penalty.
  A head it cannot read is tried again after 15 minutes and shows on every pass, retry wait included, in the collector's heartbeat as `review tier: N of M open heads have no tier (their reads failed)`; a G6 label alone still makes the PR deep.
  A head that moved is read again next pass, behind the heads never read.
  A PR in a train keeps its cache and is not read.
- Every review row in `review-sessions.json` carries `tier`, the highest tier the PR had when the request was made (from its files, its labels, earlier rows and the ledger).
  A request that makes no new row reads no tier, and one is never held back by a tier it could not read, and the overdue-review pass of `crewmill watch --notify` records the ledger's tier with no file read.
- `crewmill cost reviews` ends with product PR review sessions (the factory repository's own are left out) and landed product PRs by tier.
- `crewmill review-tier replay <first UTC day> <last UTC day> [--write <file>]` runs the rules over the PRs merged into main in those days, from the product checkout's history and one `gh pr list` read, and prints the shares.
  `test/fixtures/review-tier-replay.json` holds the facts (not code) of the 584 PRs merged 2026-12-07 to 2026-12-16, so `review-tier.test.ts` checks the shares against the 58% deep, 14% standard and 27% light of #4878 within three points.
  A change to what counts as an assertion, a skip or a limit line needs the replay run again and the fixture rewritten; a change to a threshold or to how the facts combine only needs the test's shares checked.

Bump `REVIEW_TIER_RULE` in `collectors/review-tier.ts` when a rule changes, so each open head is read again once.

### Escapes per landed pull request

`crewmill cost escapes [<first UTC day> [<last UTC day>]]` (default 2026-12-07 to today) counts the landed product pull requests that later proved to carry a problem, per 100 landed, by review tier, by landing week and by both (issue 4880, item D2 of #4878).
It reads only the folded state, so it costs no GitHub call.
A landed pull request has escaped when any of three records names it, and it counts once however many do:

- An issue body (a bug, a red run, a flake) has a `Caused by: #N` line, alone on its line, with one or more pull request numbers (`Caused by: #4610, #4611`).
  The escapes collector lists the issues GitHub says changed since its last pass (open and closed, resuming by time so a long backlog is worked off over several passes), reads the line from each body and puts the issues on the pull request as `escape_issues`.
  An issue closed as not planned or as a duplicate does not count, and an edit that drops the line takes the cause off again.
  A number that is no landed pull request in the state is kept in `escapes-cache.json` but creates no subject and counts nothing.
- A landed pull request's body says `Reverts owner/repo#N`, which the GitHub collector already keeps as `reverts`.
  A revert of a revert is a restore: it is no escape of the revert it undoes, and the first revert still counts against the original.
- The main safety net traced a red full run to the landing: the `pull_request` field of an `incident:main-safety-attribution-*` or `incident:ci-selection-miss-*` subject.

A pull request counts in the week it landed, so each week's rate is that cohort's and the latest weeks are still collecting escapes.
The tier is the highest one the review tier collector recorded as `reviewTier` (issue 4879); pull requests that landed before it ran show as "No tier recorded".
The denominator is the landed product pull requests as `crewmill cost reviews` counts them.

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
Set `Depends on: #123, #456` on a standalone line in a non-plan issue's body to wait for every listed issue to close as completed.
An open, unavailable, duplicate or not-planned prerequisite keeps the issue waiting, and `crewmill-task next` reports the remaining prerequisites when there is no available work.
GitHub's own "blocked by" issue dependencies count the same way: the backlog collector merges them with the `Depends on:` line, reading an issue's blockers only when GitHub's summary counts one, and takes each blocker's closure from that read (a blocker in another repository waits as `owner/repo#N`).
A failed, short, truncated or malformed blocker read fails the collector pass rather than offering the issue as free; the live check before a start and `crewmill-task unbundle` read them too.
Use `crewmill-task claim <issue>` to take a specific issue.
It applies the same eligibility rules and four-hour claim as `crewmill-task next`.
Run the same command to extend your claim for another four hours, even when the issue has another role's label.
After expiry, the exact session and role markers on a linked open PR can restore a claim while the issue is still eligible and nobody else holds a live claim.
Successful `crewmill-task` workflow writes also extend live claims when less than two hours remain.
Git pushes and handover edits do not write to the task ledger.
A claim also stays live without a write while its holder's session is not gone and either is working, owns a pull request that is not finished naming the issue (a same-repository one, by its session marker or, with none, its owner role, whether it references the issue or closes it), or was active within the last four hours (`active_at`, the Paseo collector's hour mark).
A closed or missing session keeps nothing past the four hours, so a dead claim still frees the issue.
A live claim by another session, an unavailable issue, or an existing claim of your own on a different issue returns an error.

### Wait for a dependency to land

Run `crewmill-task wait issue:123` on an open claim to hear when the issue closes.
Use `pr:456` for a product PR or `factory-pr:456` for a factory PR.
Add `--resume-pr factory-pr:789` to have the notice name the PR that needs its base merged in.
The watch tick sends the outcome and any merge or closing commit GitHub supplies to the current session of the waiting role for that task.
An issue closed as not planned or as a duplicate, a PR closed without merging, or a dependency GitHub cannot find prompts the builder to check the dependency and update the task plan.
The wait survives a same-role recycle and clears after delivery or when the role releases the claim.
Run `crewmill-task wait clear` to cancel it.

### Link a product pull request to its issue

Use an `issue-N` branch component such as `backend-a/issue-4175-b`, or declare the issue on a line starting with `Part of issue N`, `Refs: issue N`, `Fixes: issue N` or `No-task: issue N`.
The factory also honours GitHub closing keywords and plan task declarations.
Write related issues in the explanation or verification as ordinary prose or links.
Use separate declarations when a bundle deliberately covers multiple issues.

### Adopt a pull request

Use `crewmill-task adopt pr:<number>` from a continuing builder session to take over an open product pull request after its previous session ends, or `crewmill-task adopt factory-pr:<number>` for an open pull request of the factory repository (issue 4890).
A builder may adopt a pull request that names its own role in the `factory-owner-role` marker, one on a branch of its own slot (`backend-a/...`), and one that names the task the roster gives its session (the `(task #N)` after the model).
That covers a pull request whose markers are missing, or name a session that is closed, archived or stopped, or another slot's session after a cross-slot handover (issue 4337).
The lead can direct the adoption to a live builder with `crewmill-task adopt pr:<number> --to <role>`, or to the roster session it names with `--for <session>` (the full ID or its first eight or more characters).
Adoption writes the pull request's owner markers (it adds one that is missing at the top of the body and changes one that is there in place), claims the declared open issues tracked by the desk for four hours, and directs CI and review verdict notices to the new owner.
The command refuses while the previous owner's session is live, while another live session holds a declared issue, and when a marker is present but is not a session ID or a builder role.
If GitHub applies the owner change but the command is interrupted before it records the claims, run the same adoption again to finish recording them.
`crewmill status` lists every open builder pull request with no session owner marker under "Builder PRs without an owner marker".
A builder that holds the live claim on an issue the pull request names may also adopt a pull request with no session owner marker, whatever slot its branch names (issue 4400).
A factory pull request names a product issue by its branch (`<role>/issue-N-...`), by a `Refs:`, `Fixes:` or `Part of` line that gives the issue as `issue N` or `<product repository>#N`, or by the project's landing line.
The roster task and the live claim entitle a builder to a builder's open work only: never a branch that names no builder slot, such as the lead's, and never a pull request on `hold` (G6, issue 4890).
The same rules apply to it as to a product pull request, except that it has no collected state and no plan criteria, and its base must be the factory's base branch.
`claim` prints `factory-pr:<n> has no owner: run crewmill-task adopt factory-pr:<n>` for one that has no marker, and the notices reach the new owner because they read the marker.

### A pull request no session owns frees its issue

An open pull request of a builder (its branch starts with a builder slot, `backend-b/...`) with no session owner marker holds nothing: its issue is claimable by any free builder seat, and the branch's seat gets no preference once its session ended (issue 4400: #4321 sat unclaimed for 85 minutes behind #4334 on a busy seat's branch).
The pull request must be a draft, in review, approved or ready, in the same repository, not in a train or the queue, and not on `hold`; the lead's own pull requests (a branch that names no builder slot) and the merge queue's drafts never count.
An issue with a live claim stays with its claimant.
`crewmill-task next` and `claim` take such an issue in the usual order, so a train-priority or release-critical one goes before the rest of the backlog.
`claim` reads GitHub when the collected owner is stale, and prints `pr:<n> has no owner: run crewmill-task adopt pr:<n>` for each such pull request (`factory-pr:<n>` for one in the factory repository).
The task runner's start prompt for a fresh session on such an issue says the same, so the session adopts the pull request and continues it instead of opening another.
A pull request whose marker names a session Paseo no longer lists (archived) counts as having no owner at claim time (issue 4977): `claim` takes its issue and prints `pr:<n> names an archived session as its owner: run crewmill-task adopt pr:<n>`.
A closed session Paseo still lists keeps its pull request, since recycle may revive it for the pull request's activity (`adopt` alone may still take it over).
`claim` reads Paseo's session list only when that decides the claim, with its own time budget, and refuses the claim when it cannot read it.
In the collected state such a pull request still holds its issue, since the collector does not know which sessions are live: the task runner resumes the task of a session it archived as left behind (below), and the lead hands any other to a seat with `crewmill-task adopt --to`.
`crewmill status` lists these issues under "Unowned PR, claimable".

Run `crewmill send <role> "<message>"` from any directory.
The installed command uses the factory's product checkout and private roster.
It says what happened to the message: `sent to` with "delivered now" when the session was not in a turn, `queued for` with how long the running turn has run (since its last prompt) when the message waits for the turn's end, and `sent to` with the same age when a message steers into a running turn.
A message from an agent is queued and one from outside an agent steers, with one exception: a review verdict steers into its builder's turn, because that turn may be waiting for it (issue 4652).
A builder's turn can run for hours, so a queued message can arrive after the work it meant to stop (issue 4387).
`crewmill send --interrupt <role> "<message>"` (the flag may also follow the role) replaces the running turn with the message, for a stop order.
Only the owner shell or the current lead session may use it, and it is refused for the lead as a target.
BLOCKED or DECISION messages to the lead keep the queued delivery.
After an interrupt, check that the message reached the session's log (`paseo logs <id> --tail 5`).

A bare number is a pull request and a plan task ID is a task; anything else is `<kind>:<id>`.

## Rules the code enforces

- `ts` is stamped by the writer from the clock; a caller cannot give one.
- Text over 500 characters, or text that looks like a token or key, is refused in every field: put evidence in a file and link it with `--link file:<path>`.
- Collectors own the states GitHub, Actions, Paseo, the slots and the plan are the authority on (a PR's `landed`, `closed` and `in-train`, trains, gates, deploys, agents, slots, task `next` and `done`); agents own the workflow states (a PR's `ready`, `blocked`, `changes`, `approved`, `checking`; task claims; incidents).
- A DECISION is an `ask:` subject with `for` set to `rm`, `lead` or `owner`; the RM or the lead answers one for the RM, and only the lead answers for the lead or the owner.
  An ask is answered once: a second answer is refused, not appended.
- The `owner:<device>` identity is refused until owner answers carry a passkey assertion the fold verifies (G6, `factory/dashboard/security-access-model.md`).
- A line that is not a valid event is skipped and counted, never fatal; the log is never rewritten.

## Collectors (`crewmill collect`)

launchd runs `tick.sh` every 2 minutes; it collects with the code in `~/.local/share/crewmill/app` (see "Where things live").
Every collector is read-only and writes only what differs from the folded state, so a pass with nothing new writes nothing.

| Collector | Reads                                                                                                                                                                                      | Writes                                                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `github`  | `gh api rate_limit`, paginated REST open PR list, REST comments and PR lookups for moved/vanished/unread PRs, and one batched GraphQL check-rollup query per tick when any PR needs checks | `pr:N` (block, G5 and G6 on the exact head, checks, labels, owner, branch, `linkCriteria`; `landed`, `closed`, `in-train`) and `train:N` |
| `actions` | dispatched `staging.yml` runs; a finished run's log once, cached                                                                                                                           | `gate:<run>` with the hosted summary                                                                                                     |
| `deploys` | both health endpoints, and the ledger's `Deploy <name> ... to production ...: <sha>` lines                                                                                                 | `deploy:production`, `deploy:staging`, `deploy:<name>`                                                                                   |
| `paseo`   | `paseo ls --json --background` and `paseo schedule ls --all --json` for the roster's agent IDs                                                                                             | `agent:<role>`                                                                                                                           |
| `slots`   | `heavy.sh`'s slot directories                                                                                                                                                              | `slot:1`, `slot:2`                                                                                                                       |
| `plan`    | `docs/superpowers/plans`, and main's history for reverts                                                                                                                                   | `task:<ID>` (`next` once; `done` when landed pull requests name all its criteria) and the computed `wave:<ID>`                           |

The GitHub collector skips its run when either `gh` limit is under 40%, so it can never starve the trains or the agents of the shared login.

## Task issues (`crewmill close-tasks`)

A criterion is named by a `Refs <TASK>.<ACn>` line of a landed pull request, read with the parser of the landing run's `criterion-coverage` check, or by the `pr:check` block older pull requests carry.
A bare `Refs <TASK>` and a `no-task` pull request name none.
A task is `done` once its landed pull requests name all its criteria between them.

`tick.sh` runs `close-tasks --write` after each collect; without `--write` it only prints what it would do.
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
  the owning builder is the role the collector recorded for the pull request (its `factory-owner` session), else its `factory-owner-role` marker, else the role its branch is named for (`platform/...`), and only a builder role counts;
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
`mergify-red.json` remembers the drafts done and told, each reserved immediate retry for 24 hours, and the latest known-flake dequeue of each affected pull request while it waits for a fix.
For post-fix recovery, the full title of an explicitly named light or dark test variant can also identify its counterpart in the same spec.
When every matched flaky issue closes as completed, the factory requests a new queue entry once if the pull request is still open, ready and unheld against the default branch, with green Review gates from the configured App on its recorded head.
It skips a pull request that already has a new queue entry or a newer dequeue.
The factory posts the reason, reserves the queue command on disk before sending it, and tells the owner whether GitHub confirmed the command.
A pass reads each pending flaky issue once, however many pull requests are waiting for it.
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
When `task.startWaves` is configured, the `Task start wave hold` line counts open backlog issues in each held wave and shows the count without a wave label, when present.
The counts describe the open backlog in those waves, including issues that may already be claimed or blocked for another reason.
It reads only local state (the folded log the collectors keep current, the merge job's `factory-merge.json`, the capacity and cost files): it makes no GitHub request and sends no message.
Its first line says how fresh that state is, and names any stale collector.
Its `refused carries` line names each open pull request whose approval of an earlier head did not carry to its head, with the reason, until that reviewer approves the head itself (product issue 4869).

#### Counting carried and refused heads

The GitHub collector reads the gate's carry check with the Review gates check and keeps its decision as the pull request's `review_carry` field: `{ head, g5?, g6? }`, each `{ from, carried: true }` or `{ from, carried: false, code, file? }`.
Every head it first appears on, and every change of it on a head, is one `set` event in `events.jsonl`, so a report counts carried and refused heads from the log: `grep '"review_carry":{' events.jsonl`, one distinct `head` per pull request and head.
A failed read keeps the head's known decision rather than logging it gone and back; a new head without a decision sets the field to null.
The field differs from `reviewCarry`, which only a passing Review gates check gives and which the factory trusts to skip a review.

The desk is eligible for one restart per UTC day after at least 30 minutes idle.
The recycle job leaves it in place during an active turn, an open ask the desk is handling, or a landing or deploy.
Its successor reads the current part of the private `handover/lead.md` and starts with the status report and open owner decisions.
Messages routed to the desk by the factory include owner decisions opened since its last turn.

The owner can answer routine decisions in the desk session or with a passkey on the tailnet dashboard.
Approval-class decisions are answered in the desk session.
The factory sends the resolution and optional note to the live session that opened the ask and tells the desk.
The dashboard labels answers recorded by the desk as relayed and unverified.

## Installing

Once this code is on `main`, run `scripts/factory/install.sh` from any checkout of this repository; `--uninstall` removes the launchd agent and the wrappers and keeps the log.
The first install needs `FACTORY_PRODUCT_REPO=<a checkout of the project's repository>`, unless it replaces an app from before the split.
That older app is moved to `app-before-split/` in the factory home, so it can be put back; delete it once it is no longer wanted.
The installer fetches the project checkout's default branch first, and refuses to start a second default installation while another one is on the Mac; a named installation (`FACTORY_INSTALLATION`) runs beside it.
Then run the other installers as needed: `dashboard/`, `watch/`, `cost/`, `recycle/`, `resets/`, `sweep/`, `workspace-sweep/` and `backup/`.
The updater moves the code but installs no new jobs: an installation that already recycles gets the review job by running `recycle/install.sh on` again.
The installer unloads and removes the retired PR scheduler and train notifier when upgrading an older install.

The updater prepares a separate `app-release.*` checkout and uses the shared pnpm store to install and load its runtime dependencies before it switches the live `app` path.
A fresh install creates the live symlink before it schedules any jobs.
For an older installation with an in-place app directory, the first update exchanges that directory with a release symlink.
Subsequent updates atomically replace the symlink.
`app-previous` points to the previous checkout for rollback, and a successful update removes the older checkout.
If provisioning or the startup check fails, jobs keep using the previous live checkout.
Each shell tick resolves a physical release directory for its helper, project settings and Node steps.
After collect refreshes the app and sees a different release directory, it starts that release's tick before collecting.
The main installer reads settings from the release it resolves after provisioning.
Launch agents and CLI wrappers use the live `app` path so new processes start on the published release.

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
From `state.json` (no network): `pr-waiting` (ready or queued over 30 minutes while a slot is free), `smoke-red`, `gate-budget` (only a gate on main's head; an older one is superseded), `reset-over-cap` (the reset job refused: its ask is open), `train-green-unmerged` (a train PR green for 5 minutes or more and not merged; green means every job a train needs to land has succeeded and no check failed or is unfinished; none is said while the project's `merge-freeze` probe reports the base frozen, and the 5 minutes start again when the freeze lifts), `train-red` (a train's checks failed or timed out, with the failed jobs and the run; a cancelled job (unless its annotation says it hit its `timeout-minutes`, which Actions also reports as cancelled), the roll-up that failed only for it, `train-watch` and advisory jobs are no failure, so a batch Mergify superseded is silent, until the fold has a `failure_class`; a red train that a newer one replaced counts as closed, here and for `train-red-unclassified`), `train-stalled` (checks pending over 45 minutes without any CI job starting or finishing, measured from `ci_activity`, the latest job `startedAt`/`completedAt` in the rollup, falling back to `since`, or over 10 minutes with no verdict: no check run, or a needed job not succeeded while none is failed or unfinished), `pr-blocked` (the scheduler blocked a ready pull request; routed to the owner's builder role), `train-red-unclassified` (the lead's: red 15 minutes with no class), `failure-class-new` (the first train to carry a class and, once more, the second, each within 2 hours of its last change; routed to the lead, each line once), `issue-no-seat` (for the lead, once for each issue and role label: an open backlog issue no builder seat can start, `issue-no-seat issue:<N> retired|no-seat|capability <role or capability>`; a role label with characters outside `a-z`, `0-9` and `-` prints as `unknown`), `agent-error`, `factory-idle` (Paseo reports agents, none works, no PR or train is open), `ask-open` (for the lead, past due or over 2 hours) and `collector-stale`.
A green merge queue draft stacked on one that still runs is not unmerged: Mergify merges a stack in order.
`crewmill watch` prints `NOTE train-waiting train:qN waiting on qM` for it instead (`--all` leaves `NOTE` lines out, so they wake nobody), and the 5 minutes start when the last draft ahead of it moves.
While the GitHub collector's last run failed (its heartbeat is `ok: false`: the quota floor skips its runs, say), the trains and pull requests in state are as old as its last good run, and a draft that merged since still reads pending.
The `pr-*` and `train-*` ACTION lines then wait: the watch prints `NOTE state-stale collector:github since <HHMM>Z` instead (a NOTE, so `--all` leaves it out), and from 30 minutes of failing adds `ACTION collector-failing collector:github failing <min>` for the lead.
The lines come back with the first good run.
The same rule suppresses `review-waiting` while GitHub state is stale.
Probes of things the state does not hold: `health-not-ok` for production or staging, `staging-push-red` for the latest push-triggered Staging run, `main-push-red` (below), `review-gates-red` for each failed Review gates run, `merge-bypass` (an INCIDENT line, only while the variable MERGE_QUEUE is `mergify`: a main commit since it was set that was not merged by `mergify[bot]` from a pull request whose exact head had a green `Review gates` of the review-gates App, reason `not-mergify`, `no-review-gates` or `no-pr`), and `merge-bypass-unreadable` (an ACTION line, `merge-bypass-unreadable <step> stale <min>`: a read of that probe has failed for 30 minutes, including a 404 or 403 on the repository's variable list; the variable is read from that list, and absent from a complete list means unset; it clears on the first full read), `quota-low` (below), `ci-host-unreachable`, and the nightly full run (the scheduled runs of `ci.yml` on main, and the dispatched runs of it titled as the nightly). The CI hosts' power (the product's declared `hardware` watch probe, INCIDENT lines, one curl per host to its node exporter on port 9100, no login): `hw-psu-ac host:<name> fed <n>` (fewer than two power supplies report an input voltage and current), `hw-psu-state host:<name> odd <n>` (the Status or a PG Fail sensor is not 1), `hw-sensors-stale host:<name> missing 0|stale <seconds>` (no sensor file, or none written for 15 minutes), `hw-exporter-down host:<name> down 0` (twice in a row, and only when something else answered in the same run). The root collector's file adds `hw-psu-redundancy host:<name> ok <n>`, `hw-sel-ac-lost host:<name> events <n>` (AC-lost events of the last 24 hours), `hw-battery host:<name> faults <n>`, `hw-collector-stale` and `hw-collector-failed`, for the hosts in the product's `runner.rootCollectorHosts` settings.
A standing `hw-battery` fault may be acknowledged with `crewmill ack hw-battery host:<name> --until <utc> "<note>"` (at most 30 days ahead; `crewmill ack list` and `crewmill ack clear hw-battery host:<name>` inspect or end it; stored atomically in `hw-ack.json` in the factory home).
The acknowledgement binds to the exact live battery fault set (sensor and state), suppresses `INCIDENT hw-battery` while unchanged and unexpired, and emits `ACTION hw-battery-acked host:<name> faults <n>` once every 24 hours (never including the note); any fault-set change, a clean read (0 faults) or expiry ends the acknowledgement permanently so the next fault alerts as an `INCIDENT` at once, while an unreachable host or stale/failed collector keeps the acknowledgement and still reports its own `INCIDENT`.
All `hw-*` lines are routed directly to the lead in `watch-notify.ts` and deduplicated across watch restarts in `watch-notified.json` (repeating every 24 hours while still open); count-bearing incidents (`hw-psu-ac`, `hw-psu-state`, `hw-psu-redundancy`, `hw-sel-ac-lost`, `hw-battery`, `hw-battery-acked`) include their count in the dedup key so any count change alerts immediately, while staleness and outage lines (`hw-sensors-stale`, `hw-collector-stale`, `hw-collector-failed`, `hw-exporter-down`) ignore elapsed seconds.
`nightly-red` says the latest finished nightly did not succeed; `nightly-new-failure` names each Firefox or WebKit spec file (`spec:webkit.ai-image.spec.ts`) and each job that reported none (`job:lighthouse`) that it failed in, read from its failed jobs' logs (an engine job whose log cannot be read is named as a job, and the run is read again after an hour); `nightly-missing` that none has finished for 36 hours; `nightly-unreadable` that GitHub has given none for 36 hours (since the time kept in `watch-nightly` in the factory home).
`main-push-red` is one line for each failed, timed-out or never-started CI run of a push to main since the last green one, ending `landings since the last green run: #<first>..#<last>`: the first and last pull request, in landing order, landed after that green run up to this one.
Only a green run clears it; a cancelled or unfinished run is unknown, neither red nor green.
The range is `unknown` when the last 100 runs hold no green one or the commits cannot be read.
Staging deploys on demand only since 2026-12-03, so `staging-push-red` gets no new runs to read: whoever dispatches a staging run watches it.
A probe that cannot run says nothing: an unreachable GitHub is not a red staging.
`crewmill watch` without `--all` or `--push` prints only the state lines.
The fleet controller reports sustained GitHub failure separately: Platform hears at three consecutive failed passes or 15 minutes, and the desk hears after an hour.
A successful pass clears the outage.

### Direct sends (`watch/install.sh`, `crewmill watch --only <kinds> --notify`)

The watch job handles alerts directly.
`watch/install.sh` installs a launchd job (every 2 minutes) that runs `crewmill watch --push --only routed --notify` (`--push` adds the staging and main push-run probes: `staging-push-red`, `main-push-red`).
The routed list includes environment health, CI host reachability and merge-bypass checks.
The declared `mergify-queue` and `mergify-bypass` product probes report queue CI and review proof findings.
A project that can freeze merges declares a `merge-freeze` probe: it takes the factory home and an ISO time and prints `{"frozen":true}` or `{"frozen":false}` for its base branch.
The watch asks it only while a train is green, keeps the time of the last `true` in `merge-freeze.json`, and treats a probe that fails as no answer.
The merge-bypass probe keeps verified commits from its latest scan so it needs no repeat check reads for those commits.
A merge-bypass finding goes to the desk once per commit and reason, and an unreadable probe goes to the desk once until it recovers.
Every agent and job shares one `gh` login, so the job also reads `gh api rate_limit` (free) and sends the lead `ACTION quota-low quota:github-rest|github-graphql resets-<HHMM>Z <percent left>` once for each limit window with under 30% left.
Each due line goes by its subject, with `paseo send ... --no-wait`.

- `smoke-red`, `health-not-ok`, `app-product-checkout`, `collector-failing`, `collector-stale`, `agent-error` and `ci-host-unreachable` go to the desk once until the condition clears.
- `factory-release-ci` goes to the lead once per blocked head and conclusion, using the updater’s existing factory main push-CI check.
  `crewmill status` shows the installed and blocked commits from the updater’s last verdict.
- `job-failing` goes to the desk once per failing launchd job until recovery.
  It covers installed `io.github.crewmill.*` jobs that have a failed exit or stale output and no recent successful run.
  The staleness window is three scheduled intervals, with a 10-minute minimum.
  For KeepAlive jobs, it reports a missing live PID or at least two crashes observed within 10 minutes.
  When the run counter advances, launchd gives watch only the latest exit, which counts if it was nonzero or signal-terminated.
  A clean exit, such as a planned factory release change, leaves the crash count alone.
  The collector checks the watch job so that job can fail and still be reported.
- `pr-waiting` goes to the pull request's owning builder, or to the log when no owner can take it.
- `pr-conflict` goes to the owning builder once per head when a ready, approved or queued PR conflicts with the base and its other queue checks pass or cannot start until the conflict is resolved.
  The GitHub collector refreshes these PRs in its batched rollup, so a change to the base alone can surface a conflict.
  `crewmill status` shows the blockers alongside approved PRs and queued PRs waiting for a draft.
  `review-waiting` goes to G5 after two hours waiting on the current ready head.
  It goes to G6 as soon as G5 has approved a head that needs G6, queued, ready or still a draft awaiting auto-queue, and after two hours on a ready head that G5 has not reached yet.
  A head needs G6 when its labels say so or when the paths it changes match the product's own rule (`guarded-paths`, the rule `Review gates` applies).
  G6 is also required after an incomplete file read or when the PR reaches the gate's 300-file limit.
  The collector reads the paths when G5 approves, `crewmill status` lists such a pull request under "waiting for review" (or in the queue) as "waiting for G6" with its other queue blockers kept, the builder check-in says the same, and `labelsNeedG6`, `g6Needed` and `g6Missing` in `review-facts.ts` are the one factory copy of the decision.
- `ask-open` goes to the desk as a decision.
  `gate-budget` and `reset-over-cap` stay in the log because the reset job acts or opens an ask.
  `factory-idle`, `train-red-unclassified` and `rm-recycle-due` stay in the log.
- `train-red`, `train-stalled`, `train-green-unmerged` and `pr-blocked` go to the live session of the pull request's owner role, or of each member's role for a train.
  The owner role is that of the `factory-owner` ID; for an ID the roster never gave a factory role, or none, it is the builder the `factory-owner-role` line names, else the builder the branch is named for (`platform/...`).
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
  `crewmill recycle` replaces an idle standing session on that line (the lead, 2026-12-04; issue 2636), in the middle of a task too, but never while a test run of the session is alive on this machine; a mid-task claim goes to the new session.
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
  Each role starts on an entry of `ROUTES` in `recycle.ts` (the capacity router, issue 3403): an ordered list of provider, model, thinking and mode.
  The order is the owner's (2026-12-16): Claude models wherever possible, with other providers only as failover.
  Every builder: Claude `claude-opus-5-5` in `auto`, then Claude `claude-sonnet-5-5` in `auto`, then Codex `gpt-6.2-sol` in `auto-review`, then Antigravity `gemini-4-neon` in `full-access`.
  G5: Claude `claude-opus-5-5`, then Antigravity `claude-opus-5-5`, then Antigravity `gemini-4-neon`, then Codex `gpt-6.2-astra`.
  G6: Claude `claude-opus-5-5`, then Antigravity `claude-opus-5-5`, then Antigravity `gemini-4-neon`.
  The order applies to new and replaced sessions only.
  The headroom router (`router.ts`, product issue 4865) picks the account a new or replaced session of a builder, G5, G6 or the desk starts on, and the role's first entry on that account.
  Hard rules rule an account out first, as before the router: G6 never on Codex, an ended subscription, an account reserved for other roles, a limit seen in an error, and a reading at 85% or more of its 5-hour window or 90% or more of its week.
  An account whose use projected at its weekly reset, with one more session of the role, passes the 90% target is ruled out next, unless it is the last option; with no fresh projection, the reading against its pace line stands in for it, and an account with no reading at all ranks after any account known to be within target.
  The preferred accounts (Claude and Antigravity Claude) come first while they stay within target, then the others by headroom, with the role's own order as the tie-break inside a 10-point band.
  Starts already placed in the same tick divide an account's headroom, so the starts of one tick spread across accounts in proportion to headroom.
  A role keeps its account for at least 60 minutes unless a hard rule fires on it, and after that switches only to a better tier or an account better by more than the band.
  When only limit errors are known and every account has one, a new session starts on the first entry, as before the router; when a reading or a reservation rules out every account, the start waits for the next pass.
  Every start the router routes writes a `route:<role>` note to the event log, with the reason in plain words and the account it holds since when: the router's memory of each role's choice, so it survives a restart.
  The security seat (G6) never gets a Codex entry, whatever the table says: the OpenAI cyber filter blocks security reviews.
  An account is limited until the reset its sessions' usage-limit errors name, kept in `capacity.json` in the factory home until that reset passes.
  The factory reads Claude and Codex limits from Paseo agent records.
  Antigravity Claude and Gemini use separate quota accounts.
  The Antigravity third-party warning limits Claude models on Antigravity until the native error's timestamp plus its reported duration.
  Paseo displays that warning as assistant text, so the factory reads the provider error step from the local conversation database.
  Automatic session replacement and resumption still require Paseo to report the session in error.
  Gemini's own quota wording and Devin's are still unknown.
  A session in `error` at its usage limit with its reset more than an hour away, in a role with another entry that has room, is replaced from its handover on that entry, with no `RECYCLE-OK` line to wait for, under the same guards as any replacement; a nearer reset is left to the watch's resume.
  A closed unarchived roster session (enabled in factory seat state) that still holds a live claim on an open issue, an open pull request, or a pending active Paseo heartbeat is revived in one tick under the same guards, transferring any open-issue claim to the new session: a valid `RECYCLE-OK` handover gets the usual replacement, and any other handover gets a fresh session that reads it with mid-task guidance (issue 2697).
  A closed session with no held work and no `RECYCLE-OK` line is left alone.
  A working session is never moved to another provider.
  `crewmill capacity` prints each account (limited until when, at a usage limit, or free) and, in plain words, where each role would start now and why (for example "backend-a would start on claude/claude-sonnet-5-5: claude projects 41% at reset vs codex 165% (over target) (preferred and within target)"), and changes nothing.
  Under each account it prints the weekly use, the routing pace line and the even pace, the burn over the last 6 and 24 hours, the use projected at the weekly reset, the factory sessions live at the latest poll, the learned cost per factory session-hour, and the projected use at reset with one more session of each role that can start there (`usage-projection.ts`).
  These come from `usage-history.jsonl` in the factory home: each usage poll of the collect tick appends the readings it got and the live factory sessions (each session with a team and role label, by account and role, named by its first 8 characters), and polls older than 8 days are dropped.
  A burn is the change in use over its span, drawn on a straight line between the readings around the span's start, with the weekly window's start counted as 0%; it is unknown when those readings are further apart than a quarter of the span.
  The projection carries the 24-hour burn to the reset, or the burn since the reset when the history is too thin for it.
  It uses the account's own readings, not counts of factory sessions, because some accounts are also used outside the factory.
  The cost per session-hour is the use between polls over the factory session-hours across them, leaving out polls with no factory session on the account; a role's session length is the mean of its ended sessions, once three have ended.
  A missing reading, one older than 30 minutes (or four polls), and a figure the history cannot support print as unknown, never as zero.
- `gate-recycle-ready` goes to the lead, at most hourly for one session, when an idle (or unloaded roster) G5 or G6 session's handover starts with a `RECYCLE-OK` line of its own and the recycle job has not replaced it (it is off or dry, or it refused: `recycle.log` says why).
- `duplicate-seat` goes to the lead once for each older session, when a configured report-only role has a session older than another one with the same role label.
  The recycle job only reports these and never archives one: it writes the older sessions' first 8 characters in `duplicate_seats` on the role's `agent:` subject, and clears them when the duplicate is gone (a role whose ages it could not read keeps what it has).
  The state word is `id:<8 characters>` of the older session, so a second duplicate is a new line.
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
`watch/install.sh --uninstall` removes the job.

Before it sends, the job runs `crewmill nightly`.
With a merge-freeze probe configured, the factory admits the nightly at 03:05 UTC on the configured base with `nightly=true` and `pool=<runner.nightlyPool>`.
An active freeze or full release dispatch defers it until the hold clears.
The factory records the reason and can credit a successful release on the still-current base SHA for that nightly day.
It records any queued nightly it cancels for release priority and suppresses the red for that exact run.
The nightly returns to its daily schedule after release priority clears and retries an unconfirmed dispatch after 30 minutes.
`nightly-dispatch.off` pauses admission.
Projects without a merge-freeze probe delegate nightly admission to the configured product hook.

`nightly-overdue` is an incident after 30 hours without a passing nightly or a recorded release substitute.
`main-green-overdue` goes to the lead from 12 hours without a green full run on main, and again every 24 hours while it lasts ([Main health](#main-health-stop-the-line)).
`release-runner-wait` reports release jobs queued without a runner for over ten minutes and lists the run and job IDs occupying the configured release pool.

## Main CI safety net

The routed watch starts full CI on the normal pool by six hours or ten selective Mergify landings, whichever comes first.
The factory defers a due dispatch while the release has priority.
The factory lock and the product workflow's concurrency group serialize safety-net runs.
When the cadence is overdue on an older SHA, the factory can queue its replacement and cancels the old run once GitHub lists the replacement on a newer base SHA.
`crewmill status` shows the latest run, its result and the landed pull requests after its tested SHA.
A local `main-safety.off` file in the factory home pauses the job.

On red, the watch attributes each failing test on each engine on its own (the project issue 4875), so no fully green run is needed.
A test the previous full run also reported is already known: the lead's summary lists it with the open issues that name it.
A new one is replayed at the most recent earlier full run that did not report it; if it does not pass there, at up to two earlier ones.
It must pass, or be absent, at that baseline and fail at the red SHA.
The watch bisects the first-parent landings between the two, and tests that broke at different landings part ways and are traced separately.
A landing is named only after a second replay of its parent passes and a second replay of the landing fails.
A missing result is never read as a pass: cancelled, unfinished and report-less runs are no evidence, and a test that a serial failure or hook stopped from running is `unrun`, which settles nothing.
The verified landing's original builder session, or the lead when that session is gone, gets the 15-minute notice, and each open issue naming the tests gets a comment.
No revert is opened automatically.
The notice says "A later full run passed." only when a later green run covers the landing; a later red run that does not name a test says nothing about it.
The open issues are read again, up to three times, before the builder is told and before a summary that lists known failures is sent, and what was read is kept so a retried comment does not search again.
A comment that GitHub refused is looked for by its marker before it is posted again (and not posted when that look fails), and one given up after three tries is named in the lead's summary.
The lead gets one summary per red run only when something is already known, could not be attributed or could not be commented on, with the reason; it is sent after the last issue comment is delivered or given up.
A test without an earlier result, one that does not reproduce, one that both passes and fails at a commit, one that did not run and an inconclusive replay are never given a culprit.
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
  standingLabels: ['role:lead'] # labels of the standing issue, besides main-red
```

The routed watch tick reads every finished full run on the base branch (safety net, nightly, release) about every ten minutes and writes `main-health.json` in the factory home: `green`, `red` or `unknown`, why, the failing tests and checks of the red runs since the last green one, and when that was.
A run is green only when it succeeded and its evidence job did, so a skipped duplicate nightly does not count.
Failed browser tests come from the run's `full-run-test-report` artifact (`full-run-tests.json`), test by test; a pass on retry is not a failure.
Unit suite failures come from the `MAIN_SAFETY_SPECS` line of the evidence job's log, which also stands in for a run without the artifact.

Health turns red when any of these holds:

- the same test (file, engine and name) failed in full runs on two different commits since the last green run;
- a budget or coverage step failed;
- there has been no green full run for 24 hours.

It stays red until a green full run that started no earlier than the red runs.
A test on the quarantine list, until its `expires` day, does not count: a failed run whose every failure is explained counts as green, so quarantining the culprit clears the line.
Explained means: every failure is listed and quarantined, no budget or coverage step failed, the evidence job passed (every shard reported), the `MAIN_SAFETY_SPECS` line was whole (nothing dropped or cut off), and every other failed job failed only in a step of `testSteps`.
`testSteps` is a promise of the project: the marker line names every failure of those steps, a run-level one included (a report that failed with no failed test is an entry that matches no spec, which makes the run not whole).
Leave `testSteps` out until the project's marker does so; quarantine then never clears the line.
Any other failed job (a build, a lint, a crashed shard) keeps the line red, and so does a run with no `MAIN_SAFETY_SPECS` line, such as a nightly until the log prints it.
A history that is not yet read back to the last green run is not judged until the next tick.
A recent run whose jobs cannot be read holds the judgement for at most two hours after it ended; one whose log or report cannot be read counts as red with what its jobs showed, and is read again for a day.
The list is read from the base branch: `{"tests": [{"file": "...", "project": "...", "title": "...", "expires": "YYYY-MM-DD"}]}`, where `project` and `title` are optional.

While red:

- the task runner starts no new task, except a bug, a flaky test, an issue labelled `main-red`, a task of an `exemptWaves` wave, and an issue whose open pull request no session owns;
- open flaky and bug issues that name a failing spec (by its repository path when they give one, else by its file name), or whose title names a failed check's step or job, get `main-red` and the train-priority label;
- one issue titled "Main full CI red" records the streak: when it began, the runs, the failing tests with their issues, and the failed checks.

Running tasks and merges are not affected.
The pause applies where the task runner starts a session: a session that is already running can still take a task with `crewmill-task next` or `claim`, as it can for the wave gate.
A green run closes the standing issue (the next streak reopens it, and one a person closed or deleted during a streak is opened or made again) and removes the labels the factory added.
`crewmill status` shows the health, the hours since the last green full run and whether starts are paused.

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
- no session of the slot started in the last 30 minutes (`recycle-last.json`), and the tick before saw the slot startable too (`recycle-seen.json`, 5 to 25 minutes back), unless this pass emptied the slot by archiving a finished task: then it starts in the same pass, since the gap and the second tick guard against a slot that cannot settle, not one whose work is done;
- fewer than `startsPerTick` sessions (one per slot) were started this tick and fewer than `maxBuilderSessions` builders are unarchived, including closed sessions and legacy seats;
- the entry the capacity router picks from `ROUTES` runs in a reviewed mode, and a fresh listing shows no other session of the slot (when it still shows the session this pass archived, the slot waits for the next tick).

A product landing that completes the task frees the slot when the issue closes, and a red main after it reaches the landing's role and gets a reviewed revert after 15 minutes (`main-revert.ts`) whoever is there.
A task PR owned by the session that lands while its issue stays open triggers a handoff after 15 minutes idle.
The runner comments on the issue, holds it with `blocked`, releases the claim and frees the slot.
Use `Refs: issue N` for this handoff in the product repository, or `Refs: owner/repo#N` in the factory repository.
A factory landing keeps its session through the 15-minute revert window, since the factory updates itself from its main and the author is the one to fix it.

A project can set `task.startWaves` in `.factory/project.yml` to allow fresh task starts only for the listed waves.
Use wave names without the `wave:` prefix, for example `startWaves: [factory]`.
Omit the setting to allow every wave, or set `startWaves: []` to pause all fresh starts.
With a list configured, an issue without a wave label waits too.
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
For a decision, the builder posts the question on the issue and routes it through the desk, which records it with `crewmill-task decision <slug> --for owner --link issue:<N>` and the decision details.
For a lead handoff, the builder posts `### Handoff to the lead` and a `Blocked reason:` line on the issue, and the desk records acceptance with `crewmill-task blocked issue:<N> "<reason>"`.
Where the project sets `task.verificationIssue` (its tracker for post-landing measurements), a landed task whose only remaining work is a measurement takes a shorter path: the builder posts `### Measurement for the lead` (what to measure, the window, the target, when to reopen), closes the issue if the landing did not, and ends its session, with no desk hold.
Without that setting the prompt does not mention the measurement path, and every lead handoff goes through the desk as above.
Before the recycle job archives a builder's session, when the runner records a handoff before it starts a slot, and in the hard-stop notice, it reads the last two pages of the issue's comments for the newest `### Handoff to the lead` or, with a tracker, `### Measurement for the lead` comment by the repository owner, and sends the lead one message with the issue, the pull request that names the issue (never another issue's pull request of the same slot) and its head, the next step and the comment link (`MEASUREMENT:` to copy it into the tracker, `BLOCKED:` for a handoff).
A comment from before the session started, a handoff the lead answered with a `Lead:` comment, and a handoff for an issue the lead already holds are not told.
`lead-notes.json` in the factory home keeps the newest comment id told (ids only rise, so an older comment is never sent after a newer one), and keeps a notice whose read or send failed, which is tried again each tick without holding the slot.
The runner checks the latest issue comment before opening a workspace and records a lead handoff from the repository owner.
After the hold is recorded, the builder releases the claim and ends the session.
For a handoff to another role, the builder posts the reason and adds the existing `blocked` label.

The factory mirrors its desk holds to the GitHub `blocked` label and lists their reasons in `crewmill status`.
An owner answer is posted to its linked issue, and the next builder gets the answer and optional note in its prompt.
The collector releases the ask's hold after posting the answer, while another open ask, a lead handoff, or a previously present GitHub block still holds the issue.
The desk releases its handoff with `crewmill-task unblock issue:<N>`.
An independently applied GitHub block stays under its original owner's control.
The dashboard shows owner decisions under **Needs you**, sends one title-only reminder after four hours, and marks open decisions overdue after 24 hours.
The desk includes overdue decisions in its daily summary until they are answered or withdrawn.

A slot's session is archived, with its workspace (Paseo removes a clean worktree with it), when it is idle or closed, never running a turn, and its task is finished:

- its claimed issue is closed; or
- a pull request naming its issue landed after the session started; an earlier landing on the same issue does not count; or
- it holds no claim on its issue (it released it, never took one, or let it pass its TTL by the rule `crewmill-task` applies) and started over 15 minutes ago; or
- it is left behind (issue 4967): Paseo lists it closed, it holds no claim, the collector has seen it closed (the roster session's `closed_since` or its `closed_sessions` entry), and it has been quiet for 15 minutes since then, its last update, and the runner's last draft wake.

A session left behind is archived even with a pull request of its slot open, so its slot frees in the same pass.
Its workspace then stays, as a hard-stopped one's does, since its worktree may hold work for whoever takes the pull request over.
When it left a pull request open on an issue it was started for, the archive is recorded like a hard stop (`kind: left`, with the pull request, `pr:<n>` or `factory-pr:<n>`), and its task goes on in a fresh session of its slot that adopts the pull request, as the hard-stop resume below describes (issue 4977).
A closed session the roster names is revived from its handover instead when it holds a product pull request the fold holds or a pending heartbeat, and the replacement loop finds work for it: new activity on that product pull request (a review, checks, the queue, a landing), a review or checks on a factory pull request the session owns, a factory refusal or deferred prompt, or the heartbeat.
Such a session is not archived in that pass, even when the revival does not start, and the revival is retried on the next tick.
A session whose only open pull request is a factory one, which only the live list shows, is revived for nothing, neither its activity nor a factory refusal (as before this rule): it is archived, and its task goes on as the left-behind resume above says.
Drafts it left open get their one quiet wake before it is archived.
A closed session that still holds its claim (`closed, holding`) is left alone.

Its workspace goes with it only when every folder Paseo gives for it (the session list's, inspect's, the workspace list's) is known, under the reviewed roots and not the main checkout; otherwise it stays, and `recycle.log` says why.
Except when left behind, it is never archived while a pull request of its slot or naming its issue is open, in review or in the merge queue, with two exceptions that free the slot at once (issue 4131).
A pull request whose every named issue carries an accepted lead handoff (`desk_handoff`) is the desk's, so it neither holds the session nor, once the session is archived, counts toward the builder cap.
A pull request of an earlier task, one that names none of the session's own task (or its bundle's members) and is not owned by the session, does not hold a session whose own task is closed.
It is also never archived during a factory landing's revert window, while a Paseo heartbeat aimed at it is pending, or while a landing or test run of its own is alive on this machine.
`recycle.log` says why each session stays (`working: <slot> (<id>): <why>`) and why each slot gets no session (`not started:`, `waiting:`, `no ready issue for ...`).
A session stuck at a usage limit is still replaced from its handover on another entry (the capacity router): the new session carries the same `task` label and the claim, and continues the same task.
An unloaded session can also be revived from its handover when its product or factory PR has actionable activity.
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
Use `crewmill-task wait` for a single dependency landing notice on the next watch tick.
For a group of dependencies, declare them in the current handover section or last reply as `Depends on: #123, PR #456`.
The runner sends one follow-up when all the declared issues and pull requests close.

After three hours the recycle job sends a live task session one elapsed-time check-in and asks for a short status in the current section of its handover.
The idle reminder takes priority when both are due, and the check-in waits during its reply window.
The desk receives one `BLOCKED` notice with the slot, issue, elapsed time and status, or a missing-reply note after one recycle interval.
The desk reads the handover for the builder's reason.
The check-in leaves the session running.

At eight hours the recycle job sends a task session one request to save its current state, branch, head and next step, then end its turn.
Both limits measure wall-clock time from session creation, including idle time spent waiting for review or a merge queue.
On a later tick, recycle archives the session as soon as it is idle or unloaded, or interrupts and archives it once the ten-minute grace period has elapsed.
An unloaded session stays unloaded during the grace period.
The job releases the archived session's claim.
The pull request, queue position, and workspace stay available for a continuation from the handover.

When the archived session's issue is still open and unclaimed and has an open pull request on a branch of the slot (`<slot>/...`), the task is resumed (issue 4264).
A session left behind (above) is resumed the same way while the pull request it left is open and its owner marker still names that session or none (issue 4977).
Its prompt says the session closed without its claim rather than that it reached the eight-hour limit, and it names the factory pull request as `<factory repository>#<n>` with `crewmill-task adopt factory-pr:<n>`.
Until it is resumed, its issue is no slot's ordinary candidate, so no other slot starts it fresh even when its pull request is the factory's, which the collected state does not show.
Its stop is dropped, with a `recycle.log` line and no notice, once its pull request closes or another session adopts it, or once the lead clears the pull request's owner marker after the desk was told (the issue is then any seat's, as one whose pull request no session owns); while the open pull requests cannot be read, nothing is decided.
The recorded pull request is the session's own (its marker names the session) and names its issue, by a reference or its `<slot>/issue-N-` branch; with none, no stop is recorded, and with several, the resume adopts one and `recycle.log` names the others, which keep the archived session's marker until someone adopts them.
On the next tick with the slot empty, the job opens a workspace on the stopped session's own worktree and starts a fresh session of the same slot on the same issue, ahead of the slot's ordinary candidates and without the usual 30-minute gap or second sighting.
The prompt names the saved copy of the handover in the factory home's `task-handovers/` directory, and tells the session to run `crewmill-task adopt pr:<n>` first, which moves the pull request's owner marker and the issue's claim to it, so review verdicts and queue notices reach it.
The fresh session's eight hours count from its own start.
The stop record keeps `resumedAt` and `resumedBy`.
A stop is resumed only within 48 hours of its archive, and only once per issue.
The desk hears nothing of a resumed stop.
If the fresh session has not started two hours after the archive, or its worktree is gone or outside the reviewed roots, the desk gets the notice below as for any other stop, with the reason.

Otherwise, and when a resumed task reaches its second hard stop, the job sends the desk one `BLOCKED` notice with the elapsed time and the last status line of its current handover.
A second hard stop says so and is never resumed again.
The two kinds of stop count together: a task resumed once after either is not resumed after another, and the notice for a session left behind says that it closed holding no claim and names the pull request it left open.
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

## Scratch sweep

`crewmill sweep` (`sweep.ts`) deletes unused direct children of the marked factory scratch root.
A folder is kept when anything in it changed in the last 24 hours, the first four hex of a live session's ID (agent or provider session) are in its name, a live session works in it, a process has it open or names it, a current handover names it, it holds a git checkout, a registered worktree or a mounted volume, or anything in it cannot be read.
A live session is one on the roster, or one Paseo lists as anything but closed.
When Paseo, the roster, `lsof`, `ps`, git or the handovers cannot be read, or Paseo lists no session at all, the pass deletes nothing and runs again an hour later.

`sweep/install.sh off|dry|on` installs the launchd job, which ticks hourly and acts once a day, logging to `scratch-sweep.log` in the factory home.
With `on`, the first pass is a dry run, and the pass a day later deletes unless a folder it listed was used again.
Then it stays dry and says so, until a person removes `scratch-sweep.json`.
A pass deletes only the folders the pass before it listed that have not changed since, so every deletion is logged as `would delete` at least a day earlier.
A listing older than 48 hours counts for nothing: the next pass only lists again.
`scratch-sweep.off` in the factory home stops it.

Each deletion's size counts a hard-linked file only when every link is inside the folder.
APFS clones cannot be told apart, so the `df` figures before and after a pass are what it really freed.

## Workspace sweep

`crewmill workspace-sweep` (`workspace-sweep.ts`) runs once a day, with an hourly quick lane, to archive finished Paseo workspaces of the project's Paseo project (`product.paseoProject`, under `product.checkout` or `product.paseoWorktrees` in the project file) and remove unused project git worktrees under the scratch root and `product.paseoWorktrees`.
A project workspace is archived with `paseo workspace archive <id>` (never `--force`) only when it has no non-archived agent, or every non-archived agent in it has been `closed` for 24 hours or more and carries neither a roster role label (`roster.ts`) nor the `lead` role.
Every non-local workspace whose folder is one registered worktree, or inside it, is judged with the others on that worktree as one group: the group is archived only when every member qualifies, and then every member is archived in the same pass, because Paseo removes a worktree only with the last active workspace on it.
Because `paseo workspace archive` also removes a clean worktree on disk, any non-local group whose worktree exists on disk or in git must also pass every worktree safety guard (excluding only its own workspaces and their verified agents) and stay unchanged in its fingerprint across the two passes.
It never archives the lead's workspace, any workspace holding a current roster agent or a running/idle agent, or any workspace with an agent labelled `purpose=owner-brainstorm`.
A project git worktree under the scratch root or `product.paseoWorktrees` is removed with `git worktree remove` (never `--force`) only when no live workspace or non-archived session uses it, it is not locked, no process has it open, `git status --porcelain=v1` is clean, nothing in it or its gitdir changed in the last 48 hours, and its `HEAD` is on an `origin/*` branch or is the head commit of a merged or closed pull request.
Every other worktree is logged with why it was kept and left untouched.
When Paseo, the roster, `lsof`, git worktrees or the root checks cannot be read, the pass is refused and removes nothing.

A process left running in a finished group's worktree is a stray when it is this user's, works in the worktree, every process up its parent chain to launchd also does, and the whole tree under that launchd child serves only this worktree (every descendant this user's and working in it, none holding a file in another registered worktree).
A process started from a terminal, an editor or a live session has an ancestor working elsewhere, and a shared daemon born in the worktree (a tmux server, a helper for several worktrees) has a descendant or a file elsewhere, so neither is ever a stray.
When strays are all that keep a finished group, a pass lists them with their identity (pid, parent, command, folder and `ps` start time), and a later armed pass of the same lane gathers again, re-judges the group with every guard and sends `kill -TERM` (never `KILL`) to each one still the same process, logging every stop.
A dry, held or not yet armed pass only logs `would stop process`.
A locked worktree whose workspaces are all finished, and which every other guard would let go, is told to the lead once per lock reason, in dry and armed passes alike; what was told is saved at once, and removing `workspace-sweep.json` forgets it.

There are two lanes, each with its own part of `workspace-sweep.json`.
The daily lane runs once a day over everything else and keeps `lastPass`, its listing, `held` and `armed`.
The quick lane runs on every hourly tick over groups whose every agent is archived and whose worktree `HEAD` is the head of a merged or closed pull request: it judges them with a 1 hour unchanged window and every other guard, keeps only `quick` (its time and listing), acts only once the daily lane has armed, and archives a group listed by the previous quick pass at least 45 minutes earlier if it is unchanged.
A finished workspace whose PR merged is so archived about two to three hours after its session is archived, instead of three to four days.
Quick passes tell the lead nothing; the next daily summary counts what they did.
Every pass rewrites `waiting`, the finished workspaces still there and why, which `crewmill status` shows as a count with the top reasons.

`workspace-sweep/install.sh off|dry|on` installs the launchd job (`io.github.crewmill.workspace-sweep`), which ticks hourly, logging to `workspace-sweep.log` in the factory home.
With `on`, the first pass is dry and logs what it would archive or remove; the next pass acts only on items listed unchanged within 48 hours, and stays dry (held) if any listed item was used again before arming, until a person removes `workspace-sweep.json`.
`workspace-sweep.off` in the factory home stops it.
A pass holds `workspace-sweep.lock` in the factory home, and a run that finds it held skips its pass.
Every archive, removal and stop is logged with its reason, and one summary line a day is sent to the lead only when at least one workspace or worktree was removed or one process stopped.

## Program folder backup

`crewmill backup` (`backup.ts`) takes one dated snapshot a day of the program folder (`.superpowers/program`: handovers, the rules page, the roster, the ledger, task folders), which is in no git repository (`.superpowers/` is ignored), and also copies the event log, folded state, roster, seat decisions and standing handovers from the factory home into `backup/factory/<UTC date>` (mode `0600`, independent copies, never hard-linked or following symlinks, pruned to 14 days).
A snapshot is a full copy in `backup/program/<UTC date>` in the factory home; a file with the same size and modification time as in the previous snapshot is a hard link to it, so a day costs only what changed.
Left out are every `node_modules` and every folder below the program folder that holds a `.git` entry: a git worktree or clone is code, whose work belongs in git.
The backup line names each checkout it left out, so move one that holds unpushed work to the scratch root.
While the latest `backup/last` records skipped checkouts (`checkouts=<n>`), `crewmill watch` emits `ACTION backup-checkout-skipped backup:<day> skipped <n>` (routed daily to the lead, integer count only, no folder paths) until a clean snapshot clears it.
About 5,400 files and 0.4 GB on 7 December 2026, and the first snapshot of them took 3 seconds.
Nothing is deleted from the source or from a snapshot; only whole snapshots beyond the newest 14 are removed, after the new one is complete, and only folders named like a date.
A folder without a builder `handover/` directory is refused, so a wrong path never takes a snapshot of nothing.
`backup/install.sh on|off` installs the launchd job (hourly check, acts once a day, log `backup.log` in the factory home); `backup.off` there stops it.
To restore, copy out of a snapshot (`cp -a backup/program/<date>/. <folder>/`) and never edit a snapshot in place, because unchanged files are shared between days.
The copy is done in Node, not with rsync, which the CI image lacks.
