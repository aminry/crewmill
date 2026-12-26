# Landing a factory pull request

This page is for contributors to the factory: how a pull request to the factory's own repository is admitted, queued and landed.
A project the factory serves lands its own pull requests as [Landing](../concepts/landing.md) describes.

```mermaid
flowchart LR
  draft["Draft pull request"] --> ci["Factory CI result<br/>and Public text"]
  ci --> gates{"Gates the review<br/>policy requires"}
  gates -- "approved on the exact head,<br/>or none required" --> ready["Marked ready"]
  ready --> job["Factory merge job"]
  job -- "admits" --> queue["Mergify merge queue"]
  queue --> qd["Queue draft on top of main:<br/>Factory CI and Contract runs"]
  qd -- "green" --> main[("main")]
  qd -- "red" --> out["Dequeued:<br/>the owner fixes and pushes"]
  main --> inst["Every installation installs main<br/>once its CI passed"]
```

## Admission

The factory's own pull requests land through the factory itself: its merge job decides which head may land, and either merges it or, while the merge queue is on, admits it to Mergify's queue ([The merge queue](#the-merge-queue)).
A ruleset on `main` allows only a squash-merged pull request whose `Factory CI result` check from GitHub Actions passed, with no force push, deletion or bypass.
Which review gates a pull request needs and how many consecutive `CHANGES` rounds each gate allows are governed by the project's review policy setting (`review.policy` in `.factory/project.yml`, overridable via `crewmill config apply` with `reviewPolicy`), not a fixed rule.
A pull request needs the union of the gates its changed paths match (first matching class wins, unmatched paths use `default`), and `review.scriptReadMarkdown` plus any path with a `..` segment always require `default`, which must include every gate used by any class.
Unknown gate names outside `review.roles` are a configuration error and stop the merge job from landing.
When `review.policy` is absent, it defaults to `review.exempt` as a class with `[g5]`, `default: [g5, g6]` and `maxRounds: null`.
When the policy requires G5, G5 approves the exact head with a `### G5 review of #N at <full head sha>` (or `re-review`) comment whose verdict is **APPROVE**, and G5's latest verdict counts.
When the policy requires G6, G6 approves the exact head with a `g6-approved <full head sha>` comment, and a `g6-changes <full head sha>` or `g6-withdrawn <full head sha>` comment supersedes an earlier approval.
When the policy requires no gates for a pull request's changed paths, it lands on green `Factory CI result` alone through the merge job and Mergify admission.
Reviewers use [`crewmill verdict`](../../scripts/factory/README.md#post-a-review-verdict) to post these comments.

`crewmill factory-merge` (`scripts/factory/factory-merge.ts`), run by the collect tick, admits a pull request when all of these hold on its exact head, and with the merge queue off squash-merges it with `--match-head-commit`:

- it is open, into `main`, from a branch of this repository, not a draft, and has no `hold` label;
- every gate the active review policy requires for its changed paths (or `default` if the file list is empty or truncated) has a latest verdict that approves the head;
- the latest `Factory CI result` from GitHub Actions passed on the head;
- with the merge queue off, the head contains the current `main` (GitHub's comparison is not behind it).

An approval of an earlier head counts on the head when the pull request's own change is the same at both, each against its merge base with `main`: the same files, and the same patch of each with the hunks' line numbers left out.
A clean merge of `main` leaves it so.
The job refuses an approval when that comparison differs or is incomplete.
G6 carry also requires the factory's clean-merge verifier (`scripts/factory/review-clean-merge.ts`) to reproduce each merge and confirm matching file modes.
A missing or failed proof requires a G6 verdict on the current head.
The project's review-gates check applies the same rules.
`crewmill status` shows `carried from <sha>` for approvals confirmed by the merge job or by the project's review-gates check on the current head.
When the gate shows a carried approval, the builder can use that verdict and the overdue review watcher skips that reviewer.
Only comments by the reviewers' login count, and only GitHub Actions' check run counts as CI.
What the job knows of this repository (the reviewers and their comment formats above, which paths need G6, the required check and the app that publishes it, the merge method, the hold label, the reviewers' login) is the project configuration in `.factory/project.yml`, not the job's code.
Anything the job cannot read or verify refuses that pull request, and the log says why.

## Passes, branch updates and retries

A pass judges open pull requests oldest first and merges at most one per pass.
An approved, green pull request that already contains the current base merges even while another pull request's branch update is pending, so a pending branch update only blocks itself.
When no pull request merges in a pass, the job updates approved, green pull requests behind the current base, oldest first, keeping at most `factory.branchUpdatesInFlight` (default 2) branch updates in flight at once and never more than the online CI slots allow (from `FACTORY_CI_RUNNER` and `actions/runners`, or `factory.ciSlots`).
For each behind candidate, it builds a merge commit in an isolated bare scratch repository and never updates a pull request whose merge of the base conflicts.
It pushes only a clean merge with a readable local comparison.
When the candidate patch or modes change and the review session queue is enabled, the job records the fresh review requirement before pushing.
After CI passes on that head, the job requests both G5 and G6 itself and requires both to approve that exact head before squash-merging.
It does this even when the builder is closed or missing.
Without the review session queue, it only pushes a clean update whose patch and modes still match the approvals.
The push is a fast-forward to the pull request branch and requires the exact old branch head.
The owner session gets a one-line notice when its branch is updated.
Each updated branch holds its in-flight slot for up to 30 minutes while Factory CI is pending, and releases the slot as soon as CI completes, the head moves, or the pull request leaves eligibility.
A later pass can squash it after checking approvals, CI and the base again on the new head.
It writes branch updates and merges only with `factory-merge.on` in the factory home.
`crewmill factory-merge` without `--write` is a dry pass that prints every open pull request's line and keeps nothing.
The tick's lines are in `collect.log` (`factory-merge:`), each printed when it changes, and `crewmill status` shows the latest.

A pass runs at most every 5 minutes and polls GitHub sparingly: one request for the list of open pull requests, then, for each candidate (at most 10 a pass), its comments, then its CI check runs, then its comparison with `main`, stopping at the first condition that fails.
A pull request waiting for G5 costs no request until it changes (its `updated_at`), or for 30 minutes; an approval is always read afresh.
An approval of an earlier head adds one comparison (two when G5 and G6 approved different earlier heads), and a merge adds a second read of the pull request and the `gh pr merge` itself.
So an hour costs 12 requests for the list, 2 for each pull request waiting for G5, and 2 to 4 a pass (24 to 48 an hour) for each approved one still waiting for CI or for a merge of `main`; a merge costs at most 7 requests and the merge, plus one read to confirm the landing and any issue follow-up requests.
A behind candidate can add a refreshed pull request read and Git requests to fetch its refs, check the base again and push a merge commit.
It skips the pass while less than 40% of the REST quota is left, as the collectors do.

When GitHub fails the merge on its own side (a 5xx, GraphQL's "Something went wrong", a timeout), the pass tries again up to 3 times in all, 15 and then 30 seconds apart.
Before each new try it reads the pull request again: if the failed call merged it after all, that is the merge; if its head moved or it stopped being a candidate, it is not merged.
A refusal of GitHub's own rules (a push since, a conflict, the ruleset) is not tried again in that pass.
When a merge still fails, the owner session named in the pull request is told once per head.
When a conflict, missing review proof, or refused push blocks the approved branch update, the live owner gets the reason, exact head and verified overlapping paths.
If the owner session is closed or missing, the desk gets that notice instead.
The pass reports each distinct refusal once per head.
A green head blocked by the base branch or required approval can also wake the named owner.
The pass skips a missing review when a final request is active or a verdict exists.
The recycle job verifies that a deferred refusal still matches the current pull request before waking its owner.
The replacement's prompt includes the pull request, head and action through the same path as other new pull request activity.
A transient GitHub error is retried by the pass without waking a closed session.

## After a landing

After a successful merge, a standalone `Fixes: <owner>/<project>#N` line (the pattern is the project file's `factory.landing.fixLine`) closes the named project issues with a comment linking the factory pull request and its merge commit.
The next pass retries unfinished follow-up work, and the factory sends the landing notice to the owner session named in the merged pull request.
The task runner keeps that session through the 15-minute revert window, since the factory updates itself from its main.

## The merge queue

While the repository variable `FACTORY_MERGE_QUEUE` is `mergify` (`landing.queue` in `.factory/project.yml`, or the deprecated `factory.mergeQueue` block), the merge job lands nothing itself and updates no branch.
It is not the product merge-queue variable `MERGE_QUEUE`, which would also start the product's Mergify passes, and this repository has none of the hooks they need.
Where it would have merged an admitted head, it posts a bare `@mergifyio queue` comment instead, in the same pass for every admitted pull request.
The head no longer has to contain the current `main`, so approvals stay valid while `main` moves, and only a real conflict needs the builder's merge of `main` and a review of it: the job reads GitHub's mergeability before admitting and tells the owner when the merge would conflict (or the desk when there is no live owner).
Mergify (`.mergify.yml`) tests the head on top of `main` and the pull requests ahead of it in a draft pull request, runs Factory CI there and squash-merges it.
A queue rule admits only a ready pull request into `main` without `hold` whose `Factory CI result` from GitHub Actions and `Review gates` from the review-gates app passed ([The review-gates check](#the-review-gates-check)); it puts up to two pull requests in one draft, runs up to three drafts at once, gives a draft 60 minutes, and restarts the drafts when anything else lands on `main`.
A pull request that is first in the queue and already contains `main` merges on its own checks, with no second run.

Each later pass follows every head it admitted:

- Mergify labelling the pull request `queued` at or after the command (`issues/N/events`) is the answer; the owner is told once that the pull request is queued, and that a push or a description edit would take it out.
- A command that has no answer after 5 minutes tells the lead once and schedules one retry through full re-admission (so a `hold`, red CI or a moved head keeps it out).
- A dequeue (Mergify's status comment says the entry left) is told to the owner with Mergify's reason, or to the lead when the owner has no live session, and the lead gets an `INCIDENT` on a second dequeue of the same pull request.
  The job does not queue that head again: the owner pushes a fix, or for a conflict or a failure filed as flaky merges `main` and pushes, and the new head is admitted once its CI passes and its approvals carry or are given again.
  The lead can queue the same head again by hand for a flake (`@mergifyio requeue`), and the job then follows it as its own.
- A push takes the pull request out of the queue, and its new head starts afresh.
- A landing through Mergify (whether the job admitted it, adopted it or Mergify merged it before a pass saw it, with the switch on or off) gets the same follow-up as a merge of the job's own: the issues its `Fixes:` lines name are closed and the owner gets the landing notice.

Only the merge job queues this repository's pull requests.
A pull request in the queue that the job did not admit (or whose head moved after admission) is judged by the same rules: one that meets them on its admitted head is adopted, and one that does not (no approval of its head, a head pushed after admission, or a verdict withdrawn while queued) is taken out with `@mergifyio dequeue`.
For a head the job admitted whose verdict was withdrawn, the owner is told why; for one somebody else queued or whose head moved after admission, the lead gets an `INCIDENT`.
Each pass also reads the 20 most recently updated closed pull requests, and a landing on `main` since the queue was switched on whose head the job did not admit, by Mergify or by hand, is an `INCIDENT` for the lead.
Every session has the owner's login, so it could post the queue command or merge by hand, as it could post a verdict; the rules forbid all three.
A forged queue command waits outside the queue until `Review gates` passes, so it cannot land a head the gates, fold-in holds and fork rules refuse; merging by hand and forging a verdict stay detection only.

The `hold` label keeps a pull request out of the queue and takes a queued one out, also once its checks passed.
While the merge queue is on (`FACTORY_MERGE_QUEUE=mergify`) and `FACTORY_MERGE_QUEUE_FREEZE` has any value, the job admits nothing and puts `hold` on every pull request that is queued or admitted; once it is unset, the job lifts only the holds it put there and admits those heads again, and a freeze's dequeue counts as nobody's failure.
A freeze variable the job cannot read stops new admissions and hold lifts for that pass without holding already-queued pull requests on a transient read error, and a queue variable it cannot read stops both merging and queueing for that pass.
It needs no Mergify API, which can be down while the app keeps queueing.
An installation installs a landing as soon as `update.sh` sees that its tree passed: while `main`'s own Factory CI run on the squash commit is unfinished, a successful pull request run of the same workflow in this repository whose head has exactly the tree of the new `main` counts, which is the queue draft's run (or the pull request's own, for one merged in place).
The tree decides, never a branch name, and the head's history since its merge base with `main` must hold at least as many commits as `main` gained, so that the `main` the run merged brought nothing the head lacked; any doubt waits for `main`'s own run (falling back to the newest earlier commit whose push run passed), and a failed `main` run is never overridden.
With the queue on, a pass adds two reads of the variables and one of the closed pull requests, and each admitted head costs one or two reads a pass until Mergify answers and one whenever the pull request changed.
Unsetting `FACTORY_MERGE_QUEUE` rolls back to the merge job's own merges; it leaves alone what is still in Mergify's queue, still follows those heads to their landing, and lifts any freeze holds the job placed once the freeze variable is unset.

The queue rule also requires the `Public text` check (`.github/workflows/public-text.yml`), which reads the pull request's title, body and every commit message through the GitHub API and fails on a project name (`scripts/ci/check-public-text.ts`).
It shares its policy with the tracked-file check (`scripts/ci/check-project-names.py`) and the factory's own posts: `scripts/ci/project-names-policy.json`, which holds each project name only as a salted hash (`scripts/ci/project-names.ts` says how each kind of name is matched), and fails closed when the policy is missing or malformed.
It runs again on every edit of the title or body, so an edit after the merge job admitted a head cannot land a name that the job's own check would have refused.
It checks out the base commit's checker, never the pull request's own copy.

## The review-gates check

`Review gates` is a check that only the factory's review-gates app publishes (`factory.gateCheck` in `.factory/project.yml`), and Mergify's queue rules require it (design: [`docs/plans/review-gates-check.md`](../plans/review-gates-check.md), issue 5).
The workflow `.github/workflows/review-gates.yml` publishes it, and only from `main`: the app's key is the secret `REVIEW_GATES_APP_KEY` of the `review-gates` environment, whose deployment branches are `main` alone and which administrators may not bypass, so no branch's workflow reaches it.
The app has checks write and nothing else, no client secret, no device flow and no user authorization, so no user access token of it exists.
The check is Mergify's alone: the project file refuses `factory.gateCheck` unless the factory repository's queue engine is `mergify`, since no other engine's queue rules require it.

A pull request's new head, a new title, body or base (each through a `workflow_run` of `Public text`, since GitHub blocks `pull_request_target` in a public repository by default), a comment of the reviewers' login (a verdict, a withdrawal, a fold-in release or a fork link) and a dispatch from the merge job each start a run.
Its `find` job holds no secret and checks out nothing: for a `workflow_run` it reads the open pull request into `main` whose head is the run's head commit in the run's head repository through the API, and finds none once a later push moved the head.
Its `judge` job holds no secret and reads only, and judges a `workflow_run`'s pull request only while the run's commit is still its head: it checks out the tip of `main` (never the pull request's head and never the run's own commit, so a re-run judges with today's code), installs with no package scripts, and runs `scripts/factory/review-gates-check.ts`, which reads the pull request, its comments and its change afresh from the API.
The check passes when the merge job's own rules hold on the head: every gate the committed review policy needs approves it or carries to it (`judgeGates`, which the merge job calls too), no approval's fold-ins are pending, a fork meets the fork rules, and the queue is on and not frozen.
Its `publish` job holds the key, runs only `scripts/ci/review-gates-publish.ts` (Node's own modules and the entry-point helper) from a sparse checkout of `main`, refuses an answer judged by any commit but `main`'s tip or in another attempt of the run (a re-run of `publish` alone keeps `judge`'s old outputs) and a pull request that is no longer open into `main` at the judged head, mints an installation token scoped to this repository and checks write, creates the check with the pull request's number as `external_id`, and revokes the token.
The queue's own drafts are not judged, and the check is in no `merge_conditions`, which Mergify reads on the draft.

While the queue is on, the merge job posts the queue command only on a head whose latest `Review gates` from the app passed, and dispatches the workflow for a head it would admit whose check is missing or failing, once per head every 15 minutes.
It dispatches it the same way for a head it refuses on gates, fold-ins or the fork rules whose check still passed, since a run that should have turned it red published nothing (its `judge` failed, or `main` moved before `publish`).
A refusal for a verdict every change needs is kept for 30 minutes while the pull request does not change, so on that path the job asks again after 30 minutes or the next update rather than 15.
The first pass that sees a freeze, or the queue switched off, dispatches the workflow for every open pull request whose check passed, so it fails until the queue is open again.
Those dispatches do not count toward a head's 15 minutes: the first pass with the queue open again asks again for each head it would admit whose check the refresh turned to failing, so the end of a freeze re-admits its heads within about two passes.
Each pass with the queue on reads the `review-gates` environment and the rulesets of `main` (four requests), and queues nothing while the environment admits anything but exactly `main`, lets administrators bypass it, or no active ruleset that includes `main` and does not exclude it keeps its pull-request rule and `Factory CI result` with no bypass actor; the lead gets an `INCIDENT` once per change, and the response is to put the setting back and rotate the app's key.

Should the publisher stop working (a lost key, a broken workflow), nothing enters the queue, a revert included; with the queue switched off (`FACTORY_MERGE_QUEUE` unset) the job merges by its own rules and needs no check, so that is the way out while the publisher is fixed.

What the check does not judge stays with the audit above: a hand merge, a forged verdict, the installation's contract runs (`Contract runs` is a commit status in `merge_conditions`), the at most one pass between a freeze and the refresh of the checks, and a stale success on a head whose `Factory CI result` is not passing: the job reads CI before the gates and asks the publisher again only from the gates' refusals, so a success that a failed run left standing lasts there until CI passes on that head (Mergify requires CI too, so this matters only when a re-run turns CI green while a forged queue command waits).

## GitHub's merge queue

With `landing.queue` set to `engine: github`, the merge job admits through GitHub's own merge queue instead of Mergify, with the same admission rules.
The queue is on while a ruleset's merge queue rule applies to the base (`rules/branches/<base>`), from the time that ruleset last changed; with no such rule the job merges directly, as with `engine: none`, and a rule or ruleset it cannot read stops both merging and queueing for that pass.
GitHub's merge queue needs a repository owned by an organization, and every workflow whose result is required needs a `merge_group` trigger, since GitHub runs the checks on its own `gh-readonly-queue/<base>/pr-<n>-<sha>` branches and lands exactly the commit it tested.

- Admission is GraphQL `enqueuePullRequest` with the admitted head as the expected head, so a push after the job's read fails it; GitHub's answer is the queue entry itself, so the owner is told on the next pass that reads it there.
- Each pass reads the whole queue for the base once (`mergeQueue.entries`) and judges every pull request in it by the same rules as the job's own.
- GitHub's queue looks at neither the `hold` label nor a pull request's title or body, so the job takes out with `dequeuePullRequest` every queued pull request that fails its pull request rules: for the job's own admission (including a freeze's `hold`) the owner is told why, and for one somebody else queued the lead gets an `INCIDENT`.
- A pull request's `RemovedFromMergeQueueEvent` after admission says why it left (`failed_checks`, for one), which goes to the owner as a dequeue does with Mergify.
- GitHub records the enqueuer as `merged_by`, so a landing counts as the queue's only when the pull request's timeline holds a `RemovedFromMergeQueueEvent` with reason `merged` by the queue's bot (`github-merge-queue`, of type `Bot`) at exactly the merge commit; any other landing on the base since the queue was on, whose head the job did not admit, is an `INCIDENT` for the lead.
- A landing the job cannot read from GitHub keeps its admission and is read again on the next pass, so one failed read never turns the job's own landing into somebody else's.
- The readers outside the merge job see the queue too, since no label shows it.
  The GitHub collector reads the queue once a pass and records each open pull request's place as `queueEntry` (`queued`, `checking` or `none`), which `crewmill status`, the second-session and orphaned pull request checks read; a failed read keeps the last reading.
  The workflow refresh reads the queue itself before it takes a pull request in it for a refresh, and again just before the close, since a close takes a pull request out of the queue; with the queue unreadable it closes nothing.
  The main revert and main safety ask the engine about the landing's timeline, so a landing of the queue is one they may revert.
- The engine takes no fork's pull request: GitHub's queue lands the repository's squash message, not a fork's title alone as Mergify's `fork` rule does.
- An optional `freezeVariable` freezes admission as `FACTORY_MERGE_QUEUE_FREEZE` does for Mergify; GitHub's queue has no freeze of its own, so the job's `hold` takes each queued pull request out.
- The `crewmill setup` merge queue step's test is the one pull request the job leaves to the queue, frozen or not, and whose landing it does not audit (`merge-queue/setup-test.ts`).
  It comes from the repository's own `factory/merge-queue-test-<12 hex>` branch, and its only change is `.github/merge-queue-test.md`, added or edited in place, which nothing reads.
  The job reads the files of such a pull request once a head; a look-alike that changes anything else is judged as any other pull request, and one whose files it cannot read is judged on a later pass.

A pass adds three reads (the base's rules, the ruleset and the freeze variable) and one GraphQL read of the queue, and an admitted head costs one GraphQL read a pass only while the queue does not list it.
The collector's pass adds one GraphQL read of the queue, a refresh tick one or two, and a red landing one read of its pull request.
The commit identity check (`scripts/ci/check-commit-identities.ts`) needs no exception for GitHub's queue: GitHub commits each pull request of a merge group with its author's address and GitHub's web-flow committer, so a merge group's range passes exactly when every author's address is a noreply one.

## Outside contributions

Pull requests from forks are off until `factory.forks: true` in `.factory/project.yml`.
The merge job takes them only while the repository is public, since a private one runs every job on the factory's own slots, with the projects' deploy keys.
In the public repository Factory CI and `Public text` run on GitHub-hosted runners with no secret, so a fork's CI never reaches an installation's runner.
With it on, the merge job takes a fork only in the factory's own repository and only while the merge queue is on, and it treats everything in it as untrusted.

- No session owns a fork: every reader of owner markers drops each line of a fork's body that mentions one, and a fork's branch names no role (`ownerReadable` in `scripts/factory/pr-owner-markers.ts`, and `sessionOwner` for every recorded owner), so its verdict notices go to the lead, its check and landing notices go to no session, and no builder adopts it.
- The merge job refuses a fork whose body has any line that mentions an owner marker, since the line it drops from its own reading would still land in `main`'s history.
- Which issues a fork closes is GitHub's own answer: the merge job reads the pull request's `closingIssuesReferences` at the head it admits and refuses the fork while any of them is not linked by the lead (`crewmill fork-link '<repo>#<pr>' <issue>`, a `fork-fixes N` comment by the factory's login), or when GitHub will not say.
  A fork's commit messages never reach `main`: Mergify's `fork` rule (`.mergify.yml`) takes only a fork (Mergify's `from-fork`) and squashes it to its title and number with no body or trailer (`commit_message_format`), and the merge job refuses a title that names an issue or pull request (`#` and a digit, `GH-` and a digit, or an issue URL) and a title and body over 65,536 characters together (`forkTextProblem`).
  Its `Fixes: issue N` lines close only linked issues, and after it lands any issue GitHub closed that nobody linked is reopened and the lead told.
- It needs every gate of the review policy's `default`, whatever paths it changes, and the clean-merge review where the policy asks for one (`forkNeeds`); no path class lowers that.
- An approval counts only on its exact head, never carried from an earlier one.
- The factory never asks a fork's reviews itself: the lead reads each head and asks for it (`crewmill review '<repo>#<pr>' --as g6 --head <sha>`, and the same for G5).
- A reviewer reads a fork's head through the GitHub API only, and never checks out, builds, installs or runs any of it (`review-prompt.ts`).
  A change to a workflow, `.mergify.yml` or `.factory/` in a fork is a blocking finding, since a fork's workflow can add a job of any name.
- No job on an installation runs a fork's code until G6 approved its exact head and the lead released that head (`crewmill fork-release`): only then do the installation's contract runs run it, and Factory CI's `Contract of ...` jobs never do.
  While the contract runs are on (`contract-runs.on`), the merge job waits on a fork's contract record as on any other, and an unreleased fork waits for its release.
- A fork's landing that turns `main` red gets the same automatic revert as any other, owned by the lead, who is told (`revertOwner` in `scripts/factory/main-revert.ts`).
