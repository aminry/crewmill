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
  carry -->|"patch changed"| verdict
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

- [Request a fresh review](../../scripts/factory/README.md#request-a-fresh-review) and [post a review verdict](../../scripts/factory/README.md#post-a-review-verdict) in the factory reference.
- [Messaging and reviews](../notes/messaging.md) in the operating notes.
- [Change a project's operating settings](../guides/operating-settings.md) to override `review.policy` on one installation.
