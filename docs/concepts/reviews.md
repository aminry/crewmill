# Reviews

Every change the factory lands is reviewed by the gates the project's review policy requires for the paths it touches.
A reviewer is a fresh agent session per request, and its verdict binds to one exact head.

```mermaid
flowchart TB
  paths["Changed paths"] --> classes{"review.policy classes<br/>(first match wins)"}
  classes -->|"docs, settings"| none["No gate:<br/>lands on green checks"]
  classes -->|"code"| g6["G6 security"]
  classes -->|"unmatched"| def["default gates"]
  floor["Floor: script-read Markdown<br/>and any .. path"] --> def
  g6 --> verdict["Verdict for the exact head"]
  def --> verdict
  verdict -->|"APPROVE"| land["Merge job may admit it"]
  verdict -->|"CHANGES"| fix["Builder fixes and asks again,<br/>up to maxRounds"]
  land --> carry{"New head?"}
  carry -->|"same patch; G6: verifier reproduces<br/>the clean merge; never a fork"| land
  carry -->|"patch changed"| delta["Delta review of the change<br/>since the approved head"]
  delta --> verdict
```

The policy above is an example; each project sets its own classes and gates.

## Gates and policy

Which gates a pull request needs and how many review rounds each gate gets are a project operating setting (`review.policy` in `.factory/project.yml`, overridable via `crewmill config apply` with `reviewPolicy`), not a fixed rule.
A project's policy maps ordered path classes (first match wins) to a list of gates from `review.roles` (from empty to `g5` and `g6`), with a strictest `default` set for unmatched paths and a floor (`review.scriptReadMarkdown` and any `..` path) that no class can lower.
Setting `review.policy.guardedPathsFloor: true` in `.factory/project.yml` also keeps the product's `guarded-paths` hook as a G6 floor on product pull requests, unioning G6 whenever the hook guards a path, errors, or sees an incomplete or 300+-file list, while leaving the factory repository unchanged.
A pull request requires the union of its changed paths' gates, and an empty set lands on green checks alone through the merge job.
When `review.policy` is absent, the default matches the legacy rule: G5 reviews every pull request in [one-review mode](../../scripts/factory/README.md#one-review-mode), and G6 reviews paths outside `review.exempt`.
The factory starts a fresh reviewer session per request (`crewmill review`), and the reviewer posts a verdict comment for the exact head with `crewmill verdict`.
A verdict covers one head; the factory carries an approval to a later head only when the pull request's own change is identical and a trusted verifier reproduces the merge.

A request that stays queued past `notices.reviewQueuedMin` minutes (default 60) is reported to the lead with why it waits (its gate's slots, the installation's session cap or no account with room) and how long it has waited, once per reason ([a review that stays queued](../../scripts/factory/README.md#a-review-that-stays-queued)).

## Delta reviews

When an approval does not carry, the gate's next review is a delta review of only the change since the head it approved, with the earlier verdict as context, and its verdict approves the new head as any other does.
The delta is the pull request's own change since the approved head, read with git from the commits themselves, not through GitHub's compare API.
The factory fetches both heads and the base into a disposable bare repository, merges the approved head with the new head's merge base as `git merge` would, and takes what the new head changes against that merge.
So a merge of the base that changes nothing of the pull request's own gives an empty delta however many files the base brought in, and so does a rebase onto a newer base.
A path the merge conflicted on is in the delta with how the builder resolved it.

The review is a full one instead, with the reason on its row, when:

- the delta touches a path the policy puts in a risk tier for the gate (`risk` on a class, `defaultRisk` for paths no class matches), script-read Markdown or a `..` path;
- for a product's G6, a path its `guarded-paths` hook guards or a G6 label applies;
- the change cannot be read locally (for example the approved head is gone after a force push), or the head is a fork's;
- the policy turns delta reviews off for the gate (`review.policy.delta`, for example `delta: { g6: false }`).

`crewmill status` shows each pending review as `delta from <sha>` or `full`.

Each review row also records a review tier in shadow mode.
Projects can opt into delta review for guarded paths and carry across listed generated files in the [project file](../guides/project-file.md#reusing-an-approval).

A full review's tier is judged on the whole pull request, and a delta review's on the delta's own files and lines, so a pull request that changed a limit once keeps no deep tier on every later delta.
A project whose pull requests each add their own declaration file (for example a per-change budget its own checks police) can name those paths with `review.policy.declarationPaths` (globs such as `budgets/changes/*.json`).
The tier's limit rule then counts a file there only by the lines it removes, so a new declaration is not a weakened limit, while editing or removing an existing limit line still is.

## The review-gate check

The project publishes a required check (the review gates) that passes only when the exact head has the G5 verdict and, when its paths need it, the G6 verdict.
The factory reads the same rules from the project file, so its merge job, its status report and the project's check agree.
A product whose review gate distinguishes safe project YAML edits may implement `guarded-config <repo> <base> <head> <yaml-module>` in its existing input script.
The command must compare the exact head to its merge base and return JSON `false` only when the change does not need G6.
Under an explicit `review.policy`, a single-file `.factory/project.yml` edit targeting the default base branch that `guarded-config` returns `false` for drops G6 and requires G5 when `g5` is in `review.policy.default`.
When the product's review-gate App has completed on that exact pull request and head with a passing `review-free: <classes>` summary and neither G6 labels nor objecting verdicts apply, the factory treats the head as needing no review gates.
The factory retains the regular path rule if the comparison fails, the check run is absent or superseded, or the command is absent.
`crewmill status` shows `carried from <sha>` for an approval the gate confirmed on a later head.

## Go deeper

- [Delta reviews](../../scripts/factory/README.md#delta-reviews) and [review tiers](../../scripts/factory/README.md#review-tiers-shadow-mode) in the factory reference.
- [Request a fresh review](../../scripts/factory/README.md#request-a-fresh-review) and [post a review verdict](../../scripts/factory/README.md#post-a-review-verdict) in the factory reference.
- [Messaging and reviews](../notes/messaging.md) in the operating notes.
- [Change a project's operating settings](../guides/operating-settings.md) to override `review.policy` on one installation.
