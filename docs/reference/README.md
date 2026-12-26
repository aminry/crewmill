# Reference

The reference pages list every command, job and setting.
They are exact and complete rather than introductory; read [How the factory works](../concepts/overview.md) first.

| Reference | What it covers |
| --- | --- |
| [Factory reference](../../scripts/factory/README.md) | Every `crewmill` and `crewmill-task` command (the generated [command reference](../../scripts/factory/README.md#command-reference)), the event log, collectors, reviews, the task runner, the watcher, main health, staging resets, the release command and the sweeps. |
| [Project file schema](../../scripts/factory/project.schema.json) | Every field of `.factory/project.yml`, with what the factory does when it is absent. |
| [Setup plan schema](../../scripts/factory/setup/plan.schema.json) | What `crewmill setup --plan --json` prints: each step's detection, questions, exact changes, previews and approval. |
| [Project file defaults](project-file-defaults.md) | The default of every section and field a project file leaves out, and the presets. |
| [Example project](../../scripts/factory/example-project/.factory/project.yml) | A complete project file, the one the factory's own tests run against. |
| [Contract suites](../../scripts/factory/contract/README.md) | How a project's contract suite runs its hooks against the factory, and the versioned formats a project publishes (fleet spend, test areas). |
| [Dashboard](../../scripts/factory/dashboard/README.md) | The owner's live view, its several-project mode and passkey access. |

## Files in an installation home

| Path | Holds |
| --- | --- |
| `app/`, `app-previous` | The live factory release and the previous one, for rollback. |
| `product/` | The project's checkout (`projects/<id>/product` for a project registered after the first). |
| `projects.json` | The project registry, when the installation serves more than one project. |
| `events.jsonl`, `state.json` | The append-only event log and its folded state. |
| `*.log` | Each job's log. |
| `*.on`, `*.off` | The switches [Operate an installation](../guides/operating.md#switches) lists. |
| `operations-<owner>%2F<name>.json` | A project's local operating settings ([Change a project's operating settings](../guides/operating-settings.md)). |
| `setup-state.json` | `crewmill setup`'s answers so far (never a secret's), the steps it completed, and each owner approval the lead recorded with its time and words. |
