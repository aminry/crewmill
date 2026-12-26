# A review-gates check no session can publish

Design for issue 5, for G6 to rule on before it is built.
Round 2 answers G6's round 1 (`issuecomment-8040401070`); "Changes from round 1" at the end maps each finding to its section.
G6 approved round 2 (`issuecomment-8040570010`) with two fold-ins, taken up with one of its optional findings in "Changes from round 2".

## The gap

The merge job admits a pull request to Mergify's queue with `@mergifyio queue` once its admission rules hold on the exact head: the review policy's gates approve it, no approval's fold-ins are pending, a fork meets the fork rules, and `Factory CI result` passed there.
Mergify's queue rules check only the draft state, the `hold` label, the fork rule, `Factory CI result` and `Public text`.
Every session runs with the owner's login, so any session can post `@mergifyio queue` on a pull request the job would not admit.
The merge job's audit dequeues such an entry on its next pass, but a pull request that already contains `main` can land in place before that pass.

## Facts the design stands on

- GitHub lets only a GitHub App create a check run, with an installation token or a user access token of the app; a user's own token (the owner's `gh` login) can create commit statuses but not check runs.
- Mergify's `check-success = @<app-slug>/<name>` matches only the check that app published, so a same-named check of GitHub Actions or of another app does not count.
- Any workflow's `GITHUB_TOKEN` creates checks as GitHub Actions, under any name, so the check must come from an app of its own.
- `@mergifyio queue` on a pull request that misses a `queue_conditions` line records a request, which waits and enters the queue once every line matches.
  A push, a change of base, a `dequeue` or deleting the requesting comment cancels the request; a failing condition does not.
- A queued pull request that stops matching its `queue_conditions` leaves the queue.
- Mergify evaluates `merge_conditions` on the queue draft (its temporary pull request), not on the original pull request.
- GitHub has no API that makes a private key for an app: a new key comes only from the app's settings page in a browser.
  This holds while no session drives a browser signed in as the owner, which the design assumes.
- A job may use an environment's secrets only when the run's ref matches the environment's deployment branch policy.
  A `pull_request` run's ref is `refs/pull/<n>/merge`, and a push or a dispatch on a branch runs on that branch, so no branch's workflow can reach a secret of an environment limited to `main`.
  `workflow_run`, `issue_comment` and a `workflow_dispatch` on `main` run at `refs/heads/main`.
- Since 2026-12-02 GitHub blocks `pull_request_target` in a public repository unless an Actions event policy allows it, and a blocked run fails at startup.
  A `workflow_run` runs `main`'s own workflow file at `main`, also after an event of a fork's pull request, so it reaches the environment's secrets: no job of it may check out or run the pull request's code.
  Its `pull_requests` list is empty for a fork's pull request.
  A re-run of an earlier run runs at `refs/heads/main` again, with that run's commit of the workflow file.

## The identity

A GitHub App of the owner's, `Crewmill review gates`, installed on this repository only.
Its permissions are checks write and the mandatory metadata read, nothing else: the judging job reads through its own `GITHUB_TOKEN`, so the app reads nothing.
It has no webhook, no client secret, device flow off, and no user authorization on install, so no user access token of the app exists or can be made from the public client ID with the owner's login.
Its private key lives only in the secret `REVIEW_GATES_APP_KEY` of a repository environment `review-gates` whose deployment branches are limited to `main`, with no required reviewers and no other secret.
Administrators may not bypass its protection rules (`can_admins_bypass: false`), since every session holds an administrator login and GitHub lets administrators bypass an environment's rules by default.
The app's ID is the environment's variable `REVIEW_GATES_APP_ID`.
The owner makes the key on the app's settings page, stores it with `gh secret set --env review-gates`, and deletes the downloaded file, so no copy is left on a disk any session can read.
The environment exists, with its branch policy, before any workflow names it: GitHub creates an environment a job names with no policy at all.
The publishing job mints an installation token scoped to this one repository and `checks: write`.

## The publisher

A workflow `.github/workflows/review-gates.yml`, which reaches the key only when it runs at `refs/heads/main`.

Triggers:

- `workflow_run` of `Public text` (completed, whatever its conclusion): `Public text` runs on a pull request's opening, new head, reopening and edit of its title, body or base, for a fork's pull request too, so each of them gets its check.
  A first job, `find`, names the pull request with no checkout: the open pull request into `main` whose head is the run's head commit in the run's head repository, read through the API (never the run's `pull_requests` list).
  It finds none when the head has moved on, since the later push has its run; `judge` then judges only while that commit is still the pull request's head.
  This replaced `pull_request_target` (opened, synchronize, reopened, ready for review, edited), which GitHub now blocks here; a draft's ready-for-review event changes no part of the judgement, and Mergify's `-draft` line keeps a draft out.
- `issue_comment` (created, edited, deleted) on a pull request, by the reviewers' login only (`factory.reviewerLogin`, which a test holds the same as the workflow's): a verdict, a withdrawal, a lead's fold-in release or fork link moves the check, and nobody else's comment starts a run.
- `workflow_dispatch` with one input, the pull request's number: the merge job's fallback for a head with no current check, the end of a freeze, and the rollout's backfill.

A pull request from Mergify's queue branches (`mergify/merge-queue/`, opened by `mergify[bot]`) is skipped: no run judges or publishes on a queue draft.
A concurrency group per pull request cancels an older run, so the newest event decides.
No input or event field is trusted beyond the pull request's number: every run reads the pull request, its comments and its change afresh from the API.

The workflow has `permissions: {}`, and each job asks only for what it needs.

1. `find` has no environment, no secret and no checkout, and its token reads pull requests only; for a comment or a dispatch it passes the number on, validated by pattern.
   `judge` needs `find`, has no environment and no secret, and its token reads contents, pull requests and issues only.
   It checks out the tip of `main` as fetched when the job starts (`ref: main`, not the run's commit), with `persist-credentials: false`, installs from the lockfile with `--ignore-scripts`, and runs `scripts/factory/review-gates-check.ts <pr> [<head>]`, with the head `find` gave for a `workflow_run`.
   The review policy, the guarded paths and every other input of the judgement come from that `main` tree (`FACTORY_PRODUCT_DIR` is the checkout, and `FACTORY_HOME` an empty folder, so no installation's override applies), never from the pull request's head.
   It never checks out, builds or runs the pull request's code; a fork's head is read through the API only, and since a fork's approval never carries, its objects are never fetched.
   It outputs the head it judged, the `main` commit whose code judged, a conclusion (`success` or `failure`) and a bounded summary.
2. `publish` needs `judge`, runs in the `review-gates` environment, and its token reads contents and pull requests only.
   It runs no repository code but one dependency-free script, from a sparse checkout of `main`'s tip with `persist-credentials: false`.
   It validates the outputs (a 40-hex head and commit, a known conclusion, bounded text, the run attempt), reads `main`'s tip again, and refuses to publish when the commit that judged is not that tip.
   It reads the pull request again too (its token reads contents and pull requests), and refuses unless it is still open into `main` at the judged head, so no check lands on a head the pull request has left.
   It also refuses an answer judged in another attempt of the run: a re-run of `publish` alone keeps `judge`'s outputs from the earlier attempt, so without that it would publish an old judgement of pull-request state that has changed since.
   It then mints the installation token from the key with Node's own crypto (no third-party action holds the key) and creates the check run `Review gates` on the judged head.

So a re-run of a whole earlier run judges afresh with `main`'s current code and policy, and only its workflow file is the earlier one; a re-run of `publish` alone publishes nothing; a dispatch or a re-run can only make the check say again what `main`'s rules say now.
A run that should turn a success into a failure but publishes nothing (`judge` fails, `main` moves before `publish`, or a policy change needs a gate the check never judged) leaves the success standing, so the merge job asks the publisher again for every head it refuses on gates, fold-ins or the fork rules whose check still passed, at most every 15 minutes a head.
Keeping the key out of `judge` means no dependency, and nothing it leaves running on the runner, shares a job with the key.
The check is exactly as trustworthy as the merge job's own run of the same code and dependencies: `publish` trusts `judge`'s conclusion, so code that runs in `judge` decides the check, and that code is `main`'s, landed through the gates.

## What the check says

`Review gates` succeeds on a head when the merge job's admission rules that depend only on the pull request and its comments hold there, judged by the merge job's own functions:

- every gate the review policy requires for the head's changed paths approves that exact head, or approves an earlier head whose approval carries by the merge job's rules (the same change against the merge base, and for G6 the clean-merge proof);
- no approval of the head lists fold-in items still to push, unless the lead released the head (`pendingFoldIns`);
- for a fork: forks are on (`factory.forks`), the repository is public, the body has no owner-marker line, the title and body pass `forkTextProblem`, and every issue GitHub would close is one the lead linked (`forkClosingProblem` with the `fork-fixes` comments);
- the merge queue is on (`FACTORY_MERGE_QUEUE` is `mergify`) and the freeze variable (`FACTORY_MERGE_QUEUE_FREEZE`) is unset, both read from the workflow's `vars`: while the queue is off the merge job posts no queue command, so every one is forged.

Otherwise it fails, and its summary is the merge job's own refusal text (`G6 has not approved ...`), at most ten lines.
A pull request whose paths need no gate gets a success saying so.
The check's `external_id` is the pull request's number.

The rules are not copied: the per-gate judgement in `factory-merge.ts` moves into one function, `judgeGates`, that both the merge job and `review-gates-check.ts` call, and the fold-in and fork rules are the functions the merge job already calls.
The check reads the review policy from `main`'s committed `.factory/project.yml` only.
An installation's `crewmill config apply` override cannot reach it, so admission needs both the committed policy (the check) and the effective one (the merge job): an override can raise the bar but not lower it below the committed file, and lowering it takes a reviewed change to that file.

A check run belongs to a head, not to a pull request, and Mergify cannot filter by `external_id`: on a head that two open pull requests into `main` share, the newest run decides for both.
That is harmless, since the same head into the same base is the same change.

## Not the product review-gates settings

`product.reviewGates` and `workflows.reviewGates` in `.factory/project.yml` stay the inert placeholder they are today.
Their readers (the product requeue pass's green-gate test, the revert job's wait, the queue-blocker skip, the carry readers, and the watch's `review-gates-red` alert on every failed run) assume a product's check: its `review-free:` and carry summary lines, and a red run that means a fault.
This check fails by design until a pull request is reviewed, and writes neither kind of line, so pointing those settings at it would misread every head or raise an alert on every push.
The factory's own check is a separate setting, `factory.gateCheck` (its name, app ID and slug, and the workflow file), read only by the merge job and the audit below.

## Where it is required

- `.mergify.yml`: `check-success = @<app-slug>/Review gates` in the `queue_conditions` of both rules, so a forged command waits outside the queue, and a verdict withdrawn while queued takes the pull request out.
  Not in `merge_conditions`, which Mergify evaluates on the queue draft, where no check is published.
- While the queue is on, the merge job requires the check from the app on the exact head before it posts the command, so it never posts one Mergify would hold, and its status line says which side is missing.
  While the queue is off it merges by its own rules, as today, since the check then fails by design.
  When its own rules admit a head whose `Review gates` is missing or failing, it dispatches the publisher once for that head, and again at most every 15 minutes.
- Setting a variable starts no run, so a success published before a freeze, or before the queue is switched off, would stand.
  The first pass that sees the freeze set or the queue off dispatches the publisher for every open pull request whose latest `Review gates` is a success, which turns them to failing; the end of a freeze, or the queue back on, goes through the fallback above.
- Each pass reads the `review-gates` environment's branch policy and bypass setting and the rulesets of `main` (four requests: the environment, its branch policies, the ruleset list and the one ruleset), and admits nothing while the policy is not exactly `main`, administrators may bypass it, or the ruleset has lost its pull-request rule, its required `Factory CI result` check, or gained a bypass actor; it tells the lead with an `INCIDENT` once per change.
  The response to that alert is rotating the app's key (a new key on the settings page, the secret replaced, the old key deleted), since a key read while the guard was down keeps minting tokens after the setting is put back.
- Optional, after a rehearsal: the `main` ruleset requires `Review gates` from the app as it requires `Factory CI result` from GitHub Actions, which also stops a hand merge.
  It waits on how Mergify injects ruleset checks into a queue draft's conditions, the same draft question as `merge_conditions` above.

## What it does not close

A forged queue command waits until the check passes and then enters the queue, so what the check does not judge stays as open as it is today, held only by the merge job's audit on its next pass:

- The window between a freeze (or the queue switched off) and the pass that refreshes the checks: at most one pass, about 5 minutes, in which a forged command on an approved head that already contains `main` can still land.
- The installation's contract runs: `Contract runs` is a commit status, which a session's login can post, and sits in `merge_conditions` beside Factory CI's `Contract projects` job.
  That is a test-coverage gap, not a review gap, and is unchanged by this design.
- A carried G6 approval needs the clean-merge proof, which `judge` runs in a scratch root under the runner's temporary folder, fetching the same-repository heads with its read-only token.
  Should that fail on the runner, a carried G6 approval fails closed: the check stays red until G6 approves the exact head.
- The administrator boundary: a session's login could widen the environment's branch policy, allow administrators to bypass it, or edit the `main` ruleset and push a workflow to `main`, and reach the key.
  Either takes settings changes through the API, never a single comment, and the per-pass read refuses admission and reports it.
- Verdicts are comments of the owner's login, which every session has, so a forged verdict still passes the check as it passes the merge job today.
  The check closes the queue-command bypass, not verdict forgery, which stays detection only; a reviewer identity of its own per gate would be a separate change.

## Rollout

1. G6 rules on this design.
2. One pull request builds, for Mergify's queue engine alone (the project file refuses `factory.gateCheck` with another), the shared judgement, the check script, the publisher, the merge job's reads and dispatch, the per-pass guard read and the `.mergify.yml` lines, with tests on the example project.
3. The owner, through the lead, makes the app as above, installs it, creates the environment with its policy, sets the secret and the variable, and deletes the key file; the app's ID and slug go into `.factory/project.yml` and `.mergify.yml` before the pull request is asked for its final review.
4. The pull request lands; Mergify queues it on `main`'s rules, which do not name the check yet.
   The merge job's fallback dispatches the publisher for every open pull request it would admit, which backfills them.
   Should the publisher fail, nothing enters the queue, a revert included; switching the queue off (`FACTORY_MERGE_QUEUE` unset) lands by the merge job's own rules with no check while it is fixed.
5. With the lead's OK for the one queue command the rules otherwise forbid: a throwaway pull request with no review gets `@mergifyio queue`, and its Mergify check lists the missing `Review gates` while it stays out of the queue; the record goes on issue 5 and the pull request is closed.
6. With the lead: a freeze rehearsal of `FACTORY_MERGE_QUEUE_FREEZE` on a queued pull request, recorded on issue 5 (it admits nothing, holds what is queued, turns every existing success to failing within a pass, and its end lifts only the job's own holds).

Batching and parallel checks sized to CI capacity stay as they are: the condition (batches of two landing without a bisect) is the lead's to judge, and a size change is one line of `.mergify.yml` for a later pull request.

## Changes from round 1

1. No `merge_conditions` line, and queue drafts are skipped: "Where it is required", "The publisher".
2. The check judges fold-in holds, the fork rules and the freeze; what stays outside is named: "What the check says", "What it does not close".
3. `judge` runs `main`'s tip, `publish` refuses another commit, and every input comes from that tree: "The publisher".
4. No user access token can exist, checks write only, a scoped token, and the browser assumption: "The identity", "Facts the design stands on".
5. `permissions: {}`, read-only `judge`, no persisted credentials, `--ignore-scripts`, and the trust statement: "The publisher".
6. The ruleset joins the per-pass read, and key rotation is the response: "Where it is required", "What it does not close".
7. The product settings stay inert, and why: "Not the product review-gates settings".
8. The shared-head sentence: "What the check says".
9. Comments by the reviewers' login only: "The publisher".
10. Every way a waiting request is cancelled: "Facts the design stands on".

## Changes from round 2

1. The first pass that sees a freeze, or the queue off, refreshes every successful check: "Where it is required", "What it does not close".
2. The environment refuses administrators' bypass, and the per-pass read checks it: "The identity", "Where it is required".
3. (Optional, taken) The check fails while the queue is off, which removes the fresh-review residual: "What the check says", "Where it is required".
4. (Optional, taken) How `judge` runs the clean-merge proof, and that it fails closed: "What it does not close"; the build proves it on a real carried approval.

## Changes from round 3 (the build)

1. `publish` refuses an answer judged in another attempt of the run, so a re-run of `publish` alone publishes nothing: "The publisher".
2. The merge job asks the publisher again for a refused head whose check still passed: "The publisher".
3. The guard skips a ruleset whose `exclude` holds anything but plain refs of other branches (a name of the base, or an fnmatch pattern that may match it), so an excluded `main` is not counted as guarded.
4. A refused head whose CI does not pass is not asked again, since the job reads CI before the gates; the landing doc lists it with the residuals.

## Changes after landing

1. Every `pull_request_target` run failed at startup, since GitHub blocks that event in a public repository by default: the workflow follows `Public text` with `workflow_run` instead, finds the pull request by the run's head commit and head repository, and judges only while that commit is still its head (lead's ruling on issue 5): "Facts the design stands on", "The publisher".
2. `publish` refuses a pull request that is closed, has a new head or a new base since the judging read: "The publisher".
