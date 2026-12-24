# A review-gates check no session can publish

Design for issue 5, for G6 to rule on before it is built.

## The gap

The merge job admits a pull request to Mergify's queue with `@mergifyio queue` once the review policy's gates approve its exact head and `Factory CI result` passed there.
Mergify's queue rules check only the draft state, the `hold` label, the fork rule, `Factory CI result` and `Public text`.
Every session runs with the owner's login, so any session can post `@mergifyio queue` on an unreviewed pull request.
The merge job's audit dequeues such an entry on its next pass, but a pull request that already contains `main` can land in place before that pass.

## Facts the design stands on

- GitHub lets only a GitHub App create a check run; a user's token (the owner's `gh` login) can create commit statuses but not check runs.
- Mergify's `check-success = @<app-slug>/<name>` matches only the check that app published, so a same-named check of GitHub Actions or of another app does not count.
- Any workflow's `GITHUB_TOKEN` creates checks as GitHub Actions, under any name, so the check must come from an app of its own.
- `@mergifyio queue` on a pull request that misses a `queue_conditions` line records a request, and the pull request enters the queue only once every line matches; a push or a `dequeue` cancels the request.
- A queued pull request that stops matching its `queue_conditions` leaves the queue.
- GitHub has no API that makes a private key for an app: a new key comes only from the app's settings page in a browser.
- A job may use an environment's secrets only when the run's ref matches the environment's deployment branch policy.
  A `pull_request` run's ref is `refs/pull/<n>/merge`, and a push or a dispatch on a branch runs on that branch, so no branch's workflow can reach a secret of an environment limited to `main`.
  `pull_request_target`, `issue_comment` and a `workflow_dispatch` on `main` run `main`'s own workflow file at `refs/heads/main`.
  A `pull_request_target` of a pull request into another base runs at that base, which the policy refuses.

## The identity

A GitHub App of the owner's, `Crewmill review gates`, installed on this repository only.
Its permissions: checks write, and read of contents, pull requests, issues and metadata; no webhook, no other write.
Its private key lives only in the secret `REVIEW_GATES_APP_KEY` of a repository environment `review-gates` whose deployment branches are limited to `main`, with no required reviewers and no other secret.
The app's ID is the environment's variable `REVIEW_GATES_APP_ID`.
The owner makes the key on the app's settings page, stores it with `gh secret set --env review-gates`, and deletes the downloaded file, so no copy is left on a disk any session can read.
The environment exists, with its branch policy, before any workflow names it: GitHub creates an environment a job names with no policy at all.

## The publisher

A workflow `.github/workflows/review-gates.yml`, which reaches the key only when it runs from `main`.

Triggers:

- `pull_request_target` (opened, synchronize, reopened, ready for review, edited): a new head gets its check.
- `issue_comment` (created, edited, deleted) on a pull request: a verdict, or its withdrawal, moves the check.
- `workflow_dispatch` with one input, the pull request's number: the merge job's fallback for a head with no check, and the rollout's backfill.

A concurrency group per pull request cancels an older run, so the newest event decides.
No input or event field is trusted beyond the pull request's number: every run reads the pull request, its comments and its change afresh from the API.
So a dispatch or a re-run by a session's login can only make the check say again what the gates say now.

Two jobs:

1. `judge` has no environment and no secret.
   It checks out `main` at the run's commit, installs from the lockfile and runs `scripts/factory/review-gates-check.ts <pr>`.
   It never checks out, builds or runs the pull request's code; a fork's head is read through the API only, and since a fork's approval never carries, its objects are never fetched.
   It outputs the head it judged, a conclusion (`success` or `failure`) and a summary of at most a few lines.
2. `publish` needs `judge`, runs in the `review-gates` environment and runs no repository code but one dependency-free script from a sparse checkout of `main`.
   It validates the outputs (a 40-hex head, a known conclusion, bounded text), mints an installation token from the key with Node's own crypto (no third-party action holds the key), and creates the check run `Review gates` on the judged head.

Keeping the key out of `judge` means no package install script, and nothing it leaves running on the runner, shares a job with the key.

## What the check says

`Review gates` succeeds on a head when every gate the committed review policy requires for its changed paths approves that exact head, or approves an earlier head whose approval carries by the merge job's rules (the same change against the merge base, and for G6 the clean-merge proof).
Otherwise it fails, and its summary is the merge job's own refusal text (`G6 has not approved ...`).
A pull request whose paths need no gate gets a success saying so.

The rules are not copied: the per-gate judgement in `factory-merge.ts` (which gates the paths need, the fork rule, each reviewer's latest verdict, the carry and the clean-merge proof) moves into one module that both the merge job and `review-gates-check.ts` call.
The merge job keeps its other conditions (CI, fold-in holds, fresh reviews after its own branch update, closing issues, the contract runs).

The check reads the review policy from the committed `.factory/project.yml` only.
An installation's `crewmill config apply` override cannot reach it, so admission needs both the committed policy (the check) and the effective one (the merge job): an override can raise the bar but not lower it below the committed file, and lowering it takes a reviewed change to that file.

## Where it is required

- `.mergify.yml`: `check-success = @<app-slug>/Review gates` in the `queue_conditions` and `merge_conditions` of both rules, so a forged command waits outside the queue, and a verdict withdrawn while queued takes the pull request out.
- The merge job lists the check with its app among the checks it requires before posting the command, so it never posts one Mergify would hold, and its status line says which side is missing.
  When the gates approve a head with no `Review gates` from the app after 10 minutes, it dispatches the publisher once for that head.
- Each pass reads the `review-gates` environment's branch policy (one request), and admits nothing while the policy is not exactly `main`, telling the lead with an `INCIDENT` once.
- Optional, after a rehearsal: the `main` ruleset requires `Review gates` from the app as it requires `Factory CI result` from GitHub Actions, which also stops a hand merge.
  It waits on a check of how Mergify injects ruleset checks into a queue draft's conditions, since the publisher does not judge drafts.

## What it does not close

- A session's login is an administrator: it could widen the environment's branch policy and then push a workflow that uses the key.
  That takes a settings change through the API, never a single comment; the pass's policy read refuses admission and reports it.
- Verdicts are comments of the owner's login, which every session has, so a forged verdict still passes the check as it passes the merge job today.
  The check closes the queue-command bypass, not verdict forgery, which stays detection only; a reviewer identity of its own per gate would be a separate change.

## Rollout

1. G6 rules on this design.
2. One pull request builds the shared judgement, the check script, the publisher, the merge job's reads and the `.mergify.yml` lines, with tests on the example project.
3. The owner, through the lead, makes the app, installs it, creates the environment with its policy, sets the secret and the variable, and deletes the key file; the app's slug goes into `.mergify.yml` before the pull request is asked for its final review.
4. The pull request lands; Mergify queues it on `main`'s rules, which do not name the check yet.
   The merge job's fallback dispatches the publisher for every open pull request whose gates approve, which backfills them.
5. With the lead's OK for the one queue command the rules otherwise forbid: a throwaway pull request with no review gets `@mergifyio queue`, and its Mergify check lists the missing `Review gates` while it stays out of the queue; the record goes on issue 5 and the pull request is closed.
6. With the lead: a freeze rehearsal of `FACTORY_MERGE_QUEUE_FREEZE` on a queued pull request, recorded on issue 5 (it admits nothing, holds what is queued, and its end lifts only the job's own holds).

Batching and parallel checks sized to CI capacity stay as they are: the condition (batches of two landing without a bisect) is the lead's to judge, and a size change is one line of `.mergify.yml` for a later pull request.
