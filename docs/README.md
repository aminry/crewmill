# Factory documentation

Start with the [repository README](../README.md): what the factory is, how a project connects to it, and how to install it.

## Guides

- [Putting a project under the factory](onboarding.md): `crewmill onboard` into an installation that runs or into one of its own, checking it, and taking a project out.

## Reference

- [Factory reference](../scripts/factory/README.md): the event log and `crewmill-task`, collectors, reviews, the task runner, the watcher, staging resets, the release command and the sweeps.
- [Dashboard](../scripts/factory/dashboard/README.md): the owner's live view and its passkey access.
- [Project file schema](../scripts/factory/project.schema.json): every setting a project declares in `.factory/project.yml`.

## Operating notes

[`notes/`](notes/README.md) records the practices behind the factory's jobs, each with when it applies and why.

- [Sessions and recycling](notes/sessions.md)
- [Messaging and reviews](notes/messaging.md)
- [Capacity and costs](notes/capacity.md)
- [Verification and maintenance](notes/maintenance.md)
- [Seat state, cutover and restore](notes/seat-cutover.md)
