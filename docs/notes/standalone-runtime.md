# The standalone runtime

These notes apply when changing `scripts/factory/runtime/standalone/` or a provider adapter for it.
The design is "The standalone runtime" in [the runtimes plan](../plans/easy-setup-and-runtimes.md), and the files and behaviour are in the [factory reference](../../scripts/factory/README.md#the-standalone-runtime-runtimestandalone).

## What the real CLI showed

- `claude -p --strict-mcp-config --mcp-config <file>` loads only the file's servers: the `init` event's `mcp_servers` lists them and none of the operator's plugin or user-scope servers, which the same resume without the flag loads.
  Check a role's isolation by reading that event in the turn's `output.jsonl`, not only the argument list.
- `--session-id <uuid>` fixes the provider's session ID on the first turn, so the record holds it before the CLI answers; `--resume` of an ID the CLI never recorded fails with "No conversation found", so a turn resumes only once an `init` event was seen.
- Claude Code runs its Bash tool in a process group of its own, so a signal to the CLI's group alone does not reach a running tool; the supervisor signals every process below the CLI as well.
- The `result` event's `total_cost_usd` is the provider session's cost so far, not the turn's: after `--resume` it counts every earlier turn, a turn stopped by a signal (which has no `result`) included.
  A turn's cost is what that total grew by since the last result, so a stopped turn's cost shows up in the next turn's, and summing the totals counts it twice.

## Reviews on it

- A G5 review ran end to end on a scratch installation set to `standalone`, with the real `claude` CLI, the supervisor run by hand from the worktree, and a throwaway draft pull request in a disposable repository: the review job opened a standalone workspace and session, the supervisor ran one turn (`--permission-mode auto`, no MCP server loaded), the reviewer read the pull request with `gh`, ran its tests, and posted its verdict with `crewmill verdict`, and the next pass archived the session and its workspace and recorded the turn's cost.
- That `crewmill verdict` exited 1 after posting (`comment posted, but the notice failed`) while `crewmill send` still failed closed on this runtime, before builders ran there; the reviewer read it as posted and ended its turn.
- A supervisor started from an agent's shell has that agent's `PASEO_AGENT_ID`; a turn that kept it would post as that agent, and `crewmill verdict` would refuse it, so turns drop another runtime's session variables.
- Give the supervisor the installation's own `crewmill` command first on its `PATH`: the installed wrapper sets `FACTORY_HOME` to its own installation, so another installation's wrapper would post for that one.
- Stop a scratch supervisor by its own pid: other seats run supervisors for their own scratch homes, and `pkill -f supervisor-main.ts` stops theirs too.
- The factory reads a project's file from its checkout's `origin` default branch, not the working tree: to rehearse on a scratch installation with a project file of its own, make the product's `origin` a local bare clone with the file committed on its default branch.

- A builder ran end to end on a scratch installation set to `standalone`, with the real `claude` CLI and the supervisor run by hand: two recycle ticks five minutes apart started it in a fresh worktree, it claimed its issue with `crewmill-task claim` and opened a draft pull request with `crewmill-task pr-open` whose owner markers named its standalone session, a `crewmill send` reached it as its next turn, and once the issue closed the next pass archived it, released its claim, removed its clean worktree and started the next issue's session at once.
- `claude -p --resume` reports the session's cumulative cost in each `result` event's `total_cost_usd`, not the turn's: a one-word second turn reported the first turn's cost plus its own.
- The task runner's two ticks must be at least five minutes apart (`AGREE_MIN_MS`) before a fresh builder starts, so a rehearsal waits between them or seeds `recycle-seen.json`.

## The lead and a whole installation on it

- A whole scratch installation ran with no Paseo: `paseo` on its `PATH` was a stub that logged every call, and the log stayed empty.
  `crewmill seat launch lead --model opus` started and seated the lead; the owner talked to it with `crewmill chat lead` from a terminal and from a pipe; it filed a task issue; two task runner ticks started a builder; `crewmill review` queued G5 and `crewmill reviews` started it; the verdict notice reached the builder, which marked its pull request ready; `crewmill factory-merge --write` landed it; and the next tick archived the builder and released its claim.
- A review session is not a roster seat, so `crewmill chat` does not follow it; read its turns under `sessions/<id>/turns/`.
- Run a job by hand from the product checkout, as launchd does: the history collector runs `git log origin/<base>` in its working folder.
- The review session queue needs `review-sessions.on` in the home: without it, `crewmill review` without `--as` refuses, and with `--as g5` it sends to a roster seat that a fresh installation does not have.
- A scratch repository owned by an organization needs a `factory` block whose `reviewerLogin` is the login the installation runs with (the block's other required fields too): the default is the repository's owner, so `crewmill verdict` posts its comment and then refuses to record it or tell the builder.
- The check-result notice reads only a `draft-checks.yml` workflow (issue 204), so with a one-job CI the rehearsal relays the result with `crewmill send`.
- `crewmill factory-merge --write` paces itself five minutes between writing passes, and its first pass merges `main` into a pull request that is behind, so a landing takes two passes and a CI run.

## What the code relies on

- On macOS, `kill(-pgid)` answers EPERM when the group's only member has exited and is not yet reaped; treat it as nothing left to signal.
- A recorded pid may be another process after a restart, so the supervisor signals a turn only after `ps` shows its command line still holds the session's provider ID, and signals a leftover group only when it saw that CLI alive itself.
- The supervisor serves the whole installation and runs with only `FACTORY_HOME`: modules it imports must not load a project file at import time (`log.ts` and `project.ts` do), and a test imports them with no project checkout.
