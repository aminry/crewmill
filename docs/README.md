# Crewmill documentation

The documentation follows four kinds of page: a tutorial to get going, concepts that explain how the factory works, guides for specific jobs, and reference for every command and setting.
Start with the tutorial, read the overview once, and come back to the guides and reference as you need them.

```mermaid
flowchart LR
  t["Tutorial<br/>Getting started"] --> c["Concepts<br/>how it works"]
  c --> g["Guides<br/>do one job"]
  g --> r["Reference<br/>every command and field"]
```

## Tutorial

- [Getting started](getting-started.md): one repository from nothing to a factory that lands its first issue.

## Concepts

- [How the factory works](concepts/overview.md): the parts, the life of a task and the design principles.
- [Architecture](concepts/architecture.md): an installation's home, jobs, updates and projects.
- [Tasks and seats](concepts/tasks-and-seats.md): the desk, the task runner, builder seats and account routing.
- [Reviews](concepts/reviews.md): gates, the review policy, verdicts and carried approvals.
- [Landing](concepts/landing.md): the merge queue, the queue gate, main health and releases.
- [Monitoring and incidents](concepts/monitoring.md): the watcher, alert routing, the status report and the dashboard.

## Guides

- [Configure a project](guides/project-file.md): `.factory/project.yml`, the hooks the factory runs and the checks a project publishes.
- [Put a project under the factory](guides/onboarding.md): join an installation or give a project one of its own, and take it out again.
- [Operate an installation](guides/operating.md): reading the state, the switches, updates and alerts.
- [Change a project's operating settings](guides/operating-settings.md): local overrides of seats, caps, review policy and routing.
- [Run several installations or projects](guides/installations.md): what each owns and how they share a Mac.
- [Set up from the npm package](guides/package.md): build the package, run setup from its tarball, and where an installation it makes keeps the factory.

## Reference

- [Reference index](reference/README.md): commands, jobs, the project file schema, contract formats and the dashboard.

## Contributing

- [Contributing](../CONTRIBUTING.md): setup, checks and how a change lands.
- [Factory CI and the contract suites](contributing/ci.md): what CI runs and how project suites guard a factory change.
- [Landing a factory pull request](contributing/landing.md): the merge job, the merge queue and outside contributions.
- [Writing docs](contributing/writing-docs.md): how these pages are written and kept true.

## Operating notes

[`notes/`](notes/README.md) records the practices behind the factory's jobs, each with when it applies and why, for the agents that run and change the factory.

- [Sessions and recycling](notes/sessions.md)
- [Messaging and reviews](notes/messaging.md)
- [Capacity and costs](notes/capacity.md)
- [Verification and maintenance](notes/maintenance.md)
- [Seat state, cutover and restore](notes/seat-cutover.md)
- [Moving development to the public repository](notes/going-public.md)
