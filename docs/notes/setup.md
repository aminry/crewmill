# Lead-led setup

This note applies when the owner asks the lead to put a repository under the factory, or to finish or repair a setup, in conversation.
The lead runs the same `crewmill setup` steps the owner would run in a terminal, and asks the owner only what it cannot answer from the repository.
The design is "Lead-led setup" in [the setup plan](../plans/easy-setup-and-runtimes.md); the command and its steps are in the [factory reference](../../scripts/factory/README.md#setup-steps-crewmill-setup-and-the-doctor-crewmill-doctor).

## Why approvals exist

Every session runs with the owner's login, so the factory cannot stop a session from changing what the owner's account can change.
A step whose changes touch GitHub repository settings, install or switch the installation's jobs, or start paid sessions is an approval step.
From a session, setup makes such a step's changes only against a recorded owner yes to that step's exact plan, and the setup state keeps the owner's words and the time.
The guard is that record, not a permission: an owner who wants a hard guard runs approval steps from their own shell, which needs no record.
Only the project's seated lead (the roster's lead with `FACTORY_AGENT_ROLE=lead`) records a yes; any other session is refused an approval step outright.

## Passkey-only changes

A plan that writes a repository or organization ruleset or a branch protection, or stores an Actions or environment secret, is passkey-only.
A session could write the owner's words for these itself, so from any session, the lead included, the owner's words never apply them: `--approve` with `--owner-words` for such a plan is refused and not recorded, and nothing of the step is changed.
`--plan --json` names the reason in the step's `approval.passkey`, and the preview and the refusal link the dashboard's setup page for the repository.
The owner applies such a step there with their passkey (below), or from their own shell.
A step whose plan holds no such change keeps the owner's words: once the owner has applied the ruleset, a later label or variable change goes through the lead again.

## The steps of a lead-led setup

1. Read the plan: `crewmill setup <owner/repo> --plan --json`.
   It changes nothing, the setup state included, and needs no approval.
   Its format is `scripts/factory/setup/plan.schema.json`: per step the detection, every question with its suggestion and reason and whether it is still `open`, the exact `changes` with their `previews`, and `approval`.
   `changes` is `null` while a question of the step is open.
2. Ask the owner, in one message, every open question you cannot answer from the repository, each with its suggestion and reason.
   Never ask for a question marked `secret` in chat: the owner answers it at a hidden prompt in their own terminal.
3. Write the answers to a YAML file keyed by question ID, in the scratch root, and run `crewmill setup --answers <file> --dry-run` (or `--plan --json` again) to see every step's preview.
4. Show the owner the preview of each approval step that has changes (`approval.digest` is not `null`), with what it does, and ask for an explicit yes.
   Quote the owner's words exactly when you record them; a yes to one step is not a yes to another.
   For a step whose `approval.passkey` is not `null`, send the owner the setup page link instead, and run on once they have applied it there.
5. Run `crewmill setup --answers <file> --yes --approve <step>=<digest> --owner-words "<the owner's words>"`, with one `--approve` per step the owner said yes to.
   The run makes the steps that need no approval, records each approval in `setup-state.json` just before that step's changes, and makes them.
6. Tell the owner what was done and what is next, from the run's output.

## When a run stops

- `needs the owner's yes`: the run reached an approval step with no `--approve` for it, and stopped before its changes.
  Show the owner the preview above the message and run again with the digest it names once they say yes.
- `now plans <digest>, not the <digest> the owner approved`: the step's plan changed since the owner saw it, often because an earlier step's changes moved what it detects.
  Nothing of that step was changed and nothing was recorded; show the owner the new preview and ask again.
  The run exits 3 for this, so a caller can tell it from other refusals.
- `so from a session the owner's words do not make its changes`: the step is passkey-only; send the owner the setup page link the message names.
- An approval is used once: a later run that plans the same changes again (after a revert, for example) needs a fresh yes.
- A run whose `--approve` was not needed says so on stderr and records nothing for it.

## When the owner applies from the dashboard

The owner can apply a step from the dashboard's setup page on the tailnet with a passkey, without the lead.
Apply signs the step's plan digest as the page shows it and runs the step alone (`--only <step> --owner-passkey -`), so the record in `setup-state.json` carries the signed passkey and `by: owner:<device>` in place of words.
A page whose plan has changed since it loaded is refused with a prompt to reload, and so is a run whose step plans something else by the time it runs.

## What needs no approval

- `crewmill doctor`, `--plan --json` and `--dry-run`, which change nothing.
- Steps that make no change, and steps that are not approval steps (prerequisites, runtime, accounts, project, project file).
- Any step run from the owner's own shell, where the owner's `--yes` or confirmation is the yes.
