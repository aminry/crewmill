# How the factory works

Crewmill is a software factory: it runs a team of AI coding agents on your GitHub repository.
It turns issues into reviewed, landed and installed changes, and asks a human only for decisions.
This page is the map: the moving parts, how one task flows through them, and where each part is described in depth.

## The parts

| Part | What it is |
| --- | --- |
| **Installation** | One factory on one Mac: a home folder, a set of launchd jobs, the `crewmill` commands and a dashboard. See [Architecture](architecture.md). |
| **Project** | A GitHub repository the installation serves. Everything the factory knows about it comes from the repository's `.factory/project.yml` and the commands that file declares. See [Configure a project](../guides/project-file.md). |
| **Desk (lead)** | The one agent the owner talks to. It reads the status report, rules on escalations and runs the steps that need the owner's authority. See [Tasks and seats](tasks-and-seats.md#the-owners-desk-and-the-dashboard). |
| **Builder seats** | Slots of the task runner, one per builder role the project declares. Each runs one fresh agent session per issue. See [Tasks and seats](tasks-and-seats.md). |
| **Review gates** | Reviewer sessions (G5 quality, G6 security) that post a verdict for an exact head. Which gates a change needs is the project's review policy. See [Reviews](reviews.md). |
| **Landing** | A merge queue, plus gates and safety nets around it, that lands approved heads and keeps the base branch green. See [Landing](landing.md). |
| **Watch** | Probes and fixed-word alerts routed to the session that should act. See [Monitoring and incidents](monitoring.md). |

The factory uses GitHub for the project's issues, pull requests and CI, and [Paseo](https://github.com/getpaseo/paseo) to run the agent sessions.
It holds no project code of its own and never imports a project's code: it runs the entrypoints the project declares, from the reviewed checkout, and reads JSON back.

## One task, end to end

```mermaid
sequenceDiagram
  autonumber
  participant I as GitHub issue
  participant R as Task runner
  participant B as Builder session
  participant G as Review gates
  participant M as Merge job and queue
  participant W as Watch
  participant D as Desk
  I->>R: eligible issue (labels, wave, dependencies)
  R->>B: fresh session, branch and prompt
  B->>B: claim, build, run checks
  B->>G: draft pull request, ask the required gates
  G-->>B: APPROVE or CHANGES for the exact head
  B->>M: mark ready once approved and green
  M->>M: queue draft on top of the base branch
  M-->>B: landed, or dequeued with the reason
  M->>W: base branch health after the landing
  W-->>D: only what needs a decision
```

1. **Pick.** The task runner picks the next eligible issue for a free builder seat, by urgency, rank labels, the project's wave order and the seat's label, and honours `Depends on:` lines and the session caps.
2. **Build.** A fresh builder session claims the issue, builds it on its own branch and opens a draft pull request with a proof plan.
3. **Review.** The builder asks once, on the head it considers final, for the gates the review policy requires for the changed paths. Each gate's reviewer is a fresh session that posts a verdict for that exact head.
4. **Land.** An approved, green head goes to the merge queue, which tests it on top of the base branch and the pull requests ahead of it, then lands it.
5. **Watch.** The factory follows the landing: a red base branch reaches the landing's builder, and a reviewed revert follows if nobody fixes it.
6. **Escalate.** A decision the team cannot settle reaches the desk as one ask with options and a recommendation, and the owner answers it.

## Design principles

- **One fresh session per task.** A builder never carries a long context from task to task; a stalled or exhausted session is replaced from its handover file.
- **Verdicts bind to an exact head.** A push that changes the pull request's own patch needs the gates again.
  An approval carries to a later head only when the pull request's own patch is unchanged, for G6 only once the clean-merge verifier reproduces the merge, and never for a fork.
- **The project declares, the factory runs.** Roles, CI names, review policy, hooks and merge settings live in the project's file, never in the factory's code.
- **Facts over messages.** Agents record workflow state in an append-only event log, and collectors and watchers read it, so a status message never has to wake a paid session.
- **Fail closed.** Anything missing, invalid or unreadable stops the step that needs it and says why, rather than guessing.
