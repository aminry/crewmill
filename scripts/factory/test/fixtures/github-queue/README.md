# GitHub merge queue responses

Responses GitHub gave to the `github` merge-queue engine's own requests (`scripts/factory/merge-queue/github.ts`), recorded on 2026-12-25.
The repository, logins, node IDs and commit IDs are replaced with stand-ins, the same stand-in for the same value throughout; every field, its type, order and nesting are as GitHub returned them.

- `pull-landed.json`: a pull request the queue merged, read with the engine's pull request query.
- `pull-failed-checks.json`: an open pull request the queue took out after its checks failed.
- `queue-empty.json`: the queue entries of a branch with a queue and nothing in it.
