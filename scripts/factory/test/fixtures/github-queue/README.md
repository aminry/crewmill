# GitHub merge queue responses

Responses GitHub gave to the `github` merge-queue engine's own requests (`scripts/factory/merge-queue/github.ts`), recorded on 2026-12-25: the first three from a public repository that lands through GitHub's queue, the rest from the live proof on a scratch repository with a merge queue rule.
The repository, logins, node IDs and commit IDs are replaced with stand-ins, the same stand-in for the same value throughout; every field, its type, order and nesting are as GitHub returned them.

- `pull-landed.json`: a pull request the queue merged, read with the engine's pull request query.
- `pull-failed-checks.json`: an open pull request the queue took out after its checks failed.
- `queue-empty.json`: the queue entries of a branch with a queue and nothing in it.
- `pull-open.json`, `pull-queued.json` and `pull-left-manual.json`: one pull request before admission, in the queue, and after the engine took it out (GitHub names that removal `manual`).
- `enqueue.json` and `dequeue.json`: the answers to `enqueuePullRequest` and `dequeuePullRequest`.
- `queue-one.json`: the queue entries while that pull request was in the queue.
- `rules.json` and `ruleset.json`: the base branch's rules, with the merge queue rule, and the ruleset that holds it.

`pull-open.json`, `pull-queued.json` and `pull-left-manual.json` were recorded before the engine's query asked for the type of a removal's actor (`actor { __typename login }`), so their removal actor has a login alone; the engine reads that type only for a `merged` removal, and the other files were recorded again with it.
