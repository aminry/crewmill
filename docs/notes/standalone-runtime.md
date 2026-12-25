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

## What the code relies on

- On macOS, `kill(-pgid)` answers EPERM when the group's only member has exited and is not yet reaped; treat it as nothing left to signal.
- A recorded pid may be another process after a restart, so the supervisor signals a turn only after `ps` shows its command line still holds the session's provider ID, and signals a leftover group only when it saw that CLI alive itself.
- The supervisor serves the whole installation and runs with only `FACTORY_HOME`: modules it imports must not load a project file at import time (`log.ts` and `project.ts` do), and a test imports them with no project checkout.
