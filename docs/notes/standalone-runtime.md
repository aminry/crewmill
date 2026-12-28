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
- The `result` event's `modelUsage` counts the same way: per model, the session's tokens by billing class and its `costUSD` so far, every earlier turn's included after `--resume`.
  `model_usage_since_last_result` holds only this process's, so a stopped turn's tokens would be lost with it; the supervisor counts the growth of `modelUsage` instead.
- `modelUsage` counts more than the assistant events show (Claude Code 2.1.358 made a second call of its own in a one-word turn), and its `costUSD` matched the factory's price table to the micro-dollar on two real turns: read the tokens from it, not from the assistant events.
- Every turn writes a `rate_limit_event` with the account's `five_hour` and `seven_day` utilization (a share, 0.49) and reset times (epoch seconds) under `unifiedWindows`, before the model answers.
- At the limit, the CLI's refusal carries `status: rejected`, the `rateLimitType` and its `resetsAt`, and the turn's result text is the same "You've hit your weekly limit · resets ..." line Paseo records as the session's error.

## What Codex and Antigravity showed

These held for `codex-cli 0.171.0` and `agy 1.6.4` on 2026-12-25; the CLI contract test (`scripts/factory/test/standalone-cli-contract.test.ts`) checks them again on a new version.

- Neither CLI takes a session ID before its first turn: Codex names its thread in `thread.started`, Antigravity its conversation in `init`, so the record's provider ID is empty until a turn ends, and the supervisor finds a running turn by the session folder on its command line, not by that ID.
- `codex exec resume` has no `--sandbox` flag, so modes go as `-c sandbox_mode=...`, `-c approval_policy=...` and `-c approvals_reviewer="auto_review"` (what `--approve-for-me` sets); Codex rejects an unknown value of those three at config load, but not an unknown reasoning effort.
- `--ignore-user-config` also drops the operator's default model, so a resumed Codex thread runs on another model unless every turn passes `-m`; the entry's model goes on every turn.
- `-c mcp_servers={...}` starts exactly the servers in the table (a marker server proved it); the value is parsed as TOML, and one that does not parse becomes a plain string that Codex rejects.
- `codex exec resume` of a thread Codex never recorded prints `no rollout found` on standard error and exits 1 with no JSON, so that turn reads as lost and hands its messages back once.
- A Codex account at its usage limit fails a turn in about three seconds with `turn.failed` and the reset time in its message, after `thread.started`: the thread exists and resumes once the limit resets.
- `turn.completed` usage is that turn's own (summed within the process, per the Codex source), `input_tokens` holds the cached input, and a turn stopped by a signal writes none.
- `agy -p` takes its prompt as the flag's value: `-p -` sends the text `-`, and a plain `-p` takes the next flag as its prompt.
  `-p=` with `--input-format stream-json` reads `{"event":"user","message":{"role":"user","content":"..."}}` from standard input instead, which keeps the prompt off the command line.
- `--mode accept-edits|auto|plan` sets the agent's mode and leaves its permission mode `request-review`; only `--dangerously-skip-permissions` gives `always-proceed`.
  In print mode a shell command ran in `request-review` with no one to ask.
- Antigravity runs a tool in a process group of its own, as Claude Code does; on SIGTERM it stops the tool and still writes a `result` (status `ERROR`, error `interrupted`) with the turn's usage, and the next `--conversation` turn may carry on with the interrupted task before it answers.
- Antigravity's usage is the turn's own, and its `input_tokens` holds the `cache_read_tokens`.
- Antigravity has no flag or setting that replaces the operator's global `~/.gemini/config/mcp_config.json` for one turn (`--settings` refuses `mcpServers`), so the adapter refuses a role with its own servers.
  Its turns would also load every server the operator's global and plugin `mcp_config.json` files name, with the operator's credentials, so the adapter runs no turn while any of them names a server, and fails closed on a file it cannot read.
  Whether `--settings '{"allowedMcpServers":[]}'` keeps those servers out was not checked, since that needs the operator's login in a scratch home or a change to the operator's config; if it does, the adapter could pass it and drop the refusal.
- With `--ignore-user-config`, a marker server named in the workspace's own `.codex/config.toml` did not start (Codex warns `Untrusted project-local configuration is disabled`); the contract test checks it again on a new version.
- Any `agy` command but `--version` writes `~/.gemini/antigravity-cli` and `~/.gemini/config` into an empty home, so the probes run `agy usage` only when the sign-in token file (`~/.gemini/antigravity-cli/antigravity-oauth-token`) is there.
- The Gemini CLI (`gemini`) is a different CLI from Antigravity's `agy`; the factory's own Gemini entries run on Antigravity, and the `gemini` adapter runs Google's CLI on its own account.

## What the Gemini CLI showed

Gemini CLI 0.74.1 passed the scratch supervisor contract with the stored API key.
The first reply, the remembered word after resume, the interrupt during `sleep 120`, the next reply and the recorded cost all passed.
Use `CREWMILL_CLI_CONTRACT=gemini pnpm exec vitest run scripts/factory/test/standalone-cli-contract.test.ts` to check a new line.
Each run uses API quota.
The host calls Keychain with the host user's home even when the test process has an empty home.

- `--session-id <uuid>` starts a new session with that ID and refuses one that exists; `--resume <uuid>` finds a recorded one, and one it never recorded fails before any output with `Error resuming session: Invalid session identifier "<id>"` on standard error.
  So, unlike Codex and Antigravity, the runtime fixes the ID up front, as it does for Claude Code.
- A CLI whose standard input or output is not a terminal runs headless and reads its prompt from standard input, so a turn needs no `-p`.
- Headless in a folder it does not trust, the CLI refuses to run at all; untrusted, it would also start no MCP server and hold every approval mode at `default`, so a turn passes `--skip-trust`.
- An empty `--allowed-mcp-server-names` value produced an invalid policy with an empty server name and no result.
  A role with no servers passes an unused random name so the CLI still filters workspace servers.
- The CLI rejected a system settings file because the file and all its parents must be root-owned on this host.
  The turn still reported success, but its role's marker server never started.
  Give each session private user settings instead.
  The workspace can override a user server by name, so the host prefixes the role's names with a fresh random namespace per session and passes those exact names on the command line.
  Resume keeps the prefix.
  The real contract started the role's marker with the key and relay credentials absent, and neither workspace marker for either role, including a workspace naming its own allow list and a server under the role's original name.
- The host writes the settings as 0600 under a 0700 directory in the session, outside the worktree.
  The turn removes them on exit and archive removes the local CLI home.
  Keep the session home stable for resume.
- No flag names a file the CLI writes, so `--policy <turn folder>` marks the turn's process: a policy folder with no `.toml` file adds no rule.
- The stream-json `result` carries the process's own stats (a headless resume does not restore the session's earlier totals), and a turn stopped by SIGTERM still writes one, with status `error` and `Operation cancelled.`.
  Per model, `input_tokens` holds the cached part (`cached`), and `output_tokens` leaves out the thinking that `total_tokens` counts.
- There is no per-turn effort flag; Gemini 3 chat models default to `thinkingLevel` HIGH in the CLI's model configs.
- The CLI relaunches itself as a child Node process with the same arguments in the same process group and forwards signals to it.

### Startup inputs checked for 0.74.1

A checkout can start a discovery command before any shell-tool redaction, or interpolate a variable into a setting as the CLI reads the file.
Compare these lookups with the installed bundle on every new release.
The known-version check in setup and doctor flags a new CLI line for an operator to inspect before extending the list.
It reports a new version, so never treat a green availability probe alone as proof that the startup inputs stayed the same.

- `loadSettings` reads the private user's `.gemini/settings.json` and the trusted working folder's `.gemini/settings.json`.
  The CLI expands variables in settings before filtering tool environments.
  The host accepts only a Markdown basename in `context.fileName`, MCP name lists in `mcp.allowed` and `mcp.excluded`, and unprefixed workspace server definitions containing a literal `command` and literal `args` array.
  The CLI ignores these workspace servers because its own command-line allow list has the session's prefixed names only.
  The host rejects dollar signs even when JSON escaping spells them, private server names, links, malformed settings, and every other key.
  This includes `tools.discoveryCommand`, `tools.callCommand`, `mcp.serverCommand`, `hooks`, `hooksConfig`, telemetry and changes to redaction.
  User settings also disable hooks.
- `findEnvFile` walks up from the working folder for `.gemini/.env` and `.env` and can fall back to the same paths under the account home.
  Refuse either on the way to the filesystem root, including the host user's home on that path.
  The private CLI home has no shared login or extensions.
  In 0.74.1 only `findEnvFile` walks the parents for startup configuration.
  `Storage.getWorkspaceSettingsPath`, project commands, policy, agents and skill folders resolve against the working directory.
  `GEMINI_CLI_HOME` points the user lookups at the private session home.
  A parent folder with ordinary user settings, skills or a linked `.gemini` folder is common on a turn host.
  Hold a linked parent's `.gemini/.env` too if it exists or the check fails.
  The installed CLI contract keeps discovery and session-start markers in the parent's settings while the nested workspace runs both role controls.
- The CLI's storage paths name `.gemini/commands`, `.gemini/policies`, `.gemini/agents`, `.gemini/skills` and `.agents/skills`.
  Command discovery, policy compilation, project agents and both skill sources are refused, even when a noninteractive run would skip a particular loader.
  The turn's own `--policy` folder is outside the checkout.
- Extension discovery uses the user's extensions folder, and `--extensions none` turns extensions off.
  Refuse workspace `.gemini/extensions`, `.gemini/gemini-extension.json`, `.gemini/hooks`, `.gemini/hooks.json` and `.gemini/tools` as well.
  The hold also covers `.gemini/system.md`, `.gemini/theme.json`, `.gemini/policy`, `.gemini/plugins`, `.gemini/agent-skills`, `.agents/agents` and `.agents/commands` as a precaution.
  The CLI can use a system prompt from `GEMINI_SYSTEM_MD`.
- The memory loader reads `GEMINI.md` in the worktree and its parents as model context, and the file searcher uses `.geminiignore` and `.gitignore` as patterns.
  They are data here.
  The guard covers both the lexical and resolved path to the worktree.
  It runs before asking the store, again before spawning the detached process, and inside it before spawning the CLI, on resume too.

## Reviews on it

- A G5 review ran end to end on a scratch installation set to `standalone`, with the real `claude` CLI, the supervisor run by hand from the worktree, and a throwaway draft pull request in a disposable repository: the review job opened a standalone workspace and session, the supervisor ran one turn (`--permission-mode auto`, no MCP server loaded), the reviewer read the pull request with `gh`, ran its tests, and posted its verdict with `crewmill verdict`, and the next pass archived the session and its workspace and recorded the turn's cost.
- That `crewmill verdict` exited 1 after posting (`comment posted, but the notice failed`) while `crewmill send` still failed closed on this runtime, before builders ran there; the reviewer read it as posted and ended its turn.
- A supervisor started from an agent's shell has that agent's `PASEO_AGENT_ID`; a turn that kept it would post as that agent, and `crewmill verdict` would refuse it, so turns drop another runtime's session variables.
- Give the supervisor the installation's own `crewmill` command first on its `PATH`: the installed wrapper sets `FACTORY_HOME` to its own installation, so another installation's wrapper would post for that one.
- Stop a scratch supervisor by its own pid: other seats run supervisors for their own scratch homes, and `pkill -f supervisor-main.ts` stops theirs too.
- The factory reads a project's file from its checkout's `origin` default branch, not the working tree: to rehearse on a scratch installation with a project file of its own, make the product's `origin` a local bare clone with the file committed on its default branch.

- A builder ran end to end on a scratch installation set to `standalone`, with the real `claude` CLI and the supervisor run by hand: two recycle ticks five minutes apart started it in a fresh worktree, it claimed its issue with `crewmill-task claim` and opened a draft pull request with `crewmill-task pr-open` whose owner markers named its standalone session, a `crewmill send` reached it as its next turn, and once the issue closed the next pass archived it, released its claim, removed its clean worktree and started the next issue's session at once.
- The task runner's two ticks must be at least five minutes apart (`AGREE_MIN_MS`) before a fresh builder starts, so a rehearsal waits between them or seeds `recycle-seen.json`.

## The lead and a whole installation on it

- A whole scratch installation ran with no Paseo: `paseo` on its `PATH` was a stub that logged every call, and the log stayed empty.
  `crewmill seat launch lead --model opus` started and seated the lead; the owner talked to it with `crewmill chat lead` from a terminal and from a pipe; it filed a task issue; two task runner ticks started a builder; `crewmill review` queued G5 and `crewmill reviews` started it; the verdict notice reached the builder, which marked its pull request ready; `crewmill factory-merge --write` landed it; and the next tick archived the builder and released its claim.
- A review session is not a roster seat, so `crewmill chat` does not follow it; read its turns under `sessions/<id>/turns/`.
- Run a job by hand from the product checkout, as the scheduler does: the history collector runs `git log origin/<base>` in its working folder.
- The review session queue needs `review-sessions.on` in the home: without it, `crewmill review` without `--as` refuses, and with `--as g5` it sends to a roster seat that a fresh installation does not have.
- A scratch repository owned by an organization needs a `factory` block whose `reviewerLogin` is the login the installation runs with (the block's other required fields too): the default is the repository's owner, so `crewmill verdict` posts its comment and then refuses to record it or tell the builder.
- With a one-job CI and no `draft-checks.yml`, the check-result notice comes from the project's required checks (`product.queueChecks`), so the rehearsal needs no relay with `crewmill send` (issue 204).
- `crewmill factory-merge --write` paces itself five minutes between writing passes, and its first pass merges `main` into a pull request that is behind, so a landing takes two passes and a CI run.

## What the code relies on

- On macOS, `kill(-pgid)` answers EPERM when the group's only member has exited and is not yet reaped; treat it as nothing left to signal.
- A recorded pid may be another process after a restart, so the supervisor signals a turn only after `ps` shows its command line still holds the session's provider ID, and signals a leftover group only when it saw that CLI alive itself.
- Every process and git call the supervisor makes goes through its turn host (`turn-host.ts`): add a new one to `TurnHost` and its local implementation, not to `supervisor.ts`, so a remote host's runner can answer it too.
  A host's turn folder sits inside its session folder, since Codex's `last-message.txt`, Antigravity's `cli.log` and the Gemini CLI's `--policy` folder are the only paths on those CLIs' command lines that mark them as the session's.
- The supervisor serves the whole installation and runs with only `FACTORY_HOME`: modules it imports must not load a project file at import time (`log.ts` and `project.ts` do), and a test imports them with no project checkout.
- The supervisor moves messages between a session's inbox and a turn's folder by rename at any time, while `crewmill` commands in other processes list and read the same folders.
  A reader skips a message file that is gone between the listing and its read (the move took it to the other folder), and a check for waiting work reads the inbox again after the turn's folder, so a message handed back in between is still seen.

## Remote hosts and the relay

- For a first install follow [Installing a remote runner](../../scripts/factory/README.md#installing-a-remote-runner).
  Compare the proposed host key fingerprint with the console before running the trust command, including after a key change.
  Only the forced command gateway is copied by hand.
  Use a private runner account per installation, with its own provider logins.
- An unprivileged scratch sshd can authenticate the forced command and still refuse a remote Unix socket forward.
  Check the server's ability to forward before troubleshooting the Git login.
  The relay and Git checks use the same socket the clients use.
  The command uses the installed Git remote helper with a host and project grant for HEAD only, passed to the forced command through standard input.
- For a release rehearsal, start one long turn on a scratch runner, send the new archive, check exit 75 and the same live PID by polling, end the turn and retry.
  The idle check in the daemon is serialized with launches.
  Keep that check immediately before installing the replacement job, even when an earlier preflight saw an idle host.


- Only the relay opens a host's SSH master; every other call passes `ControlMaster=no` and `ProxyCommand=false`, and first checks that the control socket is there (`masterUp`).
  With no live master behind the control socket (none, or one a SIGKILL left), `ControlMaster=no` quietly opens a direct connection, which works but carries no relay forward, so a turn started over it could not reach the relay; ssh tries the master before the proxy command, so `ProxyCommand=false` fails only that fallback, and it outranks an operator's `ProxyJump`.
- `ClearAllForwardings=yes` on the master drops the forwards an ssh configuration names, and `ssh -O forward -R` through it still works (checked against a scratch sshd).
- The relay's policy must read a command line as the command does: `crewmill` and `crewmill-task` take `--project` from anywhere before their parser runs, `gh api` sends `-f` fields before `-F` ones (a later `query` wins), and GraphQL's block strings take `\"""` as four characters; each mismatch let a request run something the policy never saw.
- A Unix socket's path is at most 103 bytes on macOS (107 on Linux), and `listen` fails with `EINVAL`: the relay refuses a longer path with its own message, ssh is run from the hosts folder with a relative `ControlPath`, and tests use a short home (`testTempDir('r-')`) and short host names.
- Node runs the factory's `.ts` files with `--experimental-strip-types`, which refuses syntax that needs code generated (a constructor's parameter properties, `enum`, `namespace`) with `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`, only once the module loads.
  vitest transpiles them and passes, so `tsconfig.json` sets `erasableSyntaxOnly`, and `pnpm typecheck` reports them (TS1294).
- A relayed command must not read the installation's working folder for the session: `gh` forms that infer the branch get the session's branch from its workspace record, and `crewmill-task request-checks` takes the worktree's head as `--worktree-head` from the client.
- Rehearse the relay with a stand-in `ssh` that runs `crewmill-runner call` locally and forwards `-O forward -R` with a small socket proxy, a scratch installation and a hand-written turn record, and the clients in the runner home's `bin/` run with `env -i` and only the token: it shows the clients, the policy, the drain and reopen and an ended turn's refusal without starting a provider turn.

## A G5 review on a runner

Keep rehearsals on a scratch installation with a private VM or container.
Before enabling a remote host on any live installation or using the shared Linux host, wait for issue 586 to land and the lead to confirm.
Landing the review code alone enables no host.

On 2026-12-27 a scratch standalone installation sent a queued G5 review to a separate Ubuntu 24.04 arm64 Lima VM running the runner daemon with Node 24.
The guest had its own private home, with no installation checkout or credentials from the Mac.
SSH carried the runner calls and forwarded the runner's Unix socket back to the scratch relay.
I used the full head of the workspaces change at 468a7838 and the diff of its workspace implementation from the checkout.
The scripted reviewer checked the pinned prompt and wrote its body file under the runner's `scratch/review-<id>` with the directory mode checked as 0700.
The installed `crewmill verdict` client sent the body, gate and head through the forward.
The relay authenticated the live turn, and a test bridge passed the command to the verdict handler with its session ID and G5 role.
The GitHub double received one approval, the command exited zero and the queue showed the finished review.
After I removed the host from the scratch settings the next pass still archived the session and workspace record.
The integration test in `test/review-sessions.test.ts` repeats the runner, client, relay and queue steps with a local socket link.

When the queue reports a host wait, compare the Agents page or `crewmill status` with `crewmill hosts`.
Queued turns already reserve slots, and a host needs both the review role and the routed entry's provider.
Check the relay connection if a host with room takes no review.
A remote folder is created by the daemon on the first turn, so a workspace record may precede its folder.

## Files a session shares with the factory

- A spec declares every file outside the worktree that its prompt names (`SessionSpec.files`): a builder's slot handover as `both`, and a stopped session's saved handover and a bundle's members file as `in` (`slotFiles` in `task-runner.ts`).
  A new file a prompt names on the installation goes in that list, and the prompt names it through `HostPaths.file`, or a session on a remote host is told a path it cannot open.
- A session on a remote host opens a copy under its runner home's `shared/`, at the file's installation path below it (`runtime/standalone/shared-files.ts`).
  Every start carries the installation's copies, and each poll brings back a `both` file the session changed, which the installation writes whole to its own path, never through a link there.
  A host keeps one copy per installation path, so declare a path for one session only: a second session's starts would overwrite the copy the first is editing (a seat's second session is told of the other's handover by name, not path).
- While a turn runs the session's copy wins, and between turns the installation's does.
  A factory write to a shared file while a turn runs reaches the host only at the next start; when the session changes the file in that turn too, its copy replaces the factory's and the session's log says so.
  So a factory writer of a shared file writes it between its session's turns; at the time of writing no factory code writes a slot's handover at all (issue 354 checked every writer).
- A host's answer is untrusted: a copy for a path the poll did not ask about refuses the whole answer, and a link, a non-regular file or one over the size limit is refused for that file alone, with one log line a turn.

## Who a caller is

- Read the caller's session through `callerSessionId` and decide a lead-only command with `leadOrOwner` (`scripts/factory/lead-check.ts`), never from `PASEO_AGENT_ID` alone.
  A check of `PASEO_AGENT_ID` alone refuses a standalone lead and takes a standalone session with no role for the owner's shell: before issue 311 the check had seven copies, and four of them did that.

## Running builders on a runner

Give the host the `builder` role and list each provider signed in there.
The task tick counts running and queued turns across projects and roles on each host before it opens a worktree.
An idle predecessor keeps its host for a replacement or a resumed task.
The installation cap counts sessions on every host together.
The status report prints the source host next to the observation time of each quota window.

A lost turn marked `host-unreachable` gets the builder's two-hour resume wait from the end of the turn.
When the host answers, the replacement takes the existing worktree there.
After the wait, when the runner still cannot be reached, a replacement can fetch the workspace branch on another host and read the slot handover.
Push before handing over because only pushed work follows the builder.
A runner reporting work or an unreadable process list still holds the archive.
An active relay command or Git transfer also holds the archive, including across a relay restart.
The hard stop of a running turn cancels the request's process group and records its outcome as unknown.
Read the issue, pull request or upstream ref before retrying a write.
An idle builder on an offline host keeps its seat until the lead runs `crewmill release-builder <session-id> --reason "<reason>"`.
Check the last observed head and changes before accepting possible loss with `--accept-loss`.
The old checkout stays on its runner for manual recovery.
The installation checks each child PID and start time in `relay/in-flight.json`.

### Scratch builder run on 2026-12-27

A scratch standalone installation chose an Ubuntu 24.04 arm64 Lima runner with the builder role, four turn slots and Node 24.
The runner had its own checkout and no host mounts.
SSH carried runner calls and forwarded its relay socket to the scratch installation.
The standalone runtime opened a worktree from the example checkout's main branch through the Git relay and started a builder session on it.
A scripted turn used the runner's installed task client to claim the fixture issue, committed a result file, pushed its branch through the Git relay, opened a draft with a body file and marked it ready.
The scratch task command double received claim, draft and ready in that order under the turn's session identity.
The factory merge job ran with its GitHub double, approval and green check fixtures at the exact head read back from the scratch Git upstream.
The job recorded the pull request as merged at that head.
The rehearsal used a scripted turn and command doubles for the task service and GitHub.
