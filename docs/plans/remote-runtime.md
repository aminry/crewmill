# Plan: a remote runtime that runs sessions on another machine

Design for issue 271, for G6 to rule on before anything is built.
It is the "Remote runners" later phase of [the runtimes plan](easy-setup-and-runtimes.md#later-phases), and it changes no code.

## Why

Every session runs on the installation's own host today: the lead, every builder and every review, with each one's provider CLI, its tools, its builds and its test runs.
The host's CPU therefore caps how many builders can run.
This has already shown up as failures: as the builder count rose, timing-bound contract tests ran past their bounds because a test's child processes got a fraction of the CPU time they asked for (issue 148, and the host-pace sampler that `contract-runs.ts` runs since).
Adding builders should mean adding a machine, not buying a bigger one.

## Goals

- An installation runs some of its sessions on other machines (remote hosts) that it reaches over SSH, with the same roles, caps, routing, reviews, messages, cost report and handover protocol as on its own host.
- The installation stays the one source of truth: everything the factory reads about a session is in the installation home, and a remote host holds only what a running turn needs.
- No long-lived GitHub credential and no factory secret is kept on a remote host.
- A dropped connection, a restart of either machine, or a remote host that stays away loses no session state the installation had, and a lost turn is handled the way a lost local turn is today.
- A remote host is added, checked and removed with setup steps and `crewmill doctor`, as the rest of an installation is.
- No behaviour of an installation changes until its operator adds a host.

## Non-goals

- Moving the installation itself, its jobs, its state or the lead off its host.
- A remote host shared by several installations' owners, or a hosted fleet: a remote host is the owner's own machine (or a VM the owner runs), used by one installation.
- Remote hosts for the Paseo runtime in this plan (see [Paseo installations](#paseo-installations)).
- Moving a running provider session from one host to another with its history.
- Windows remote hosts.

## Facts the design stands on

These hold for the code on `main` at the time of writing.

- The standalone runtime already runs every session as a series of turns, each one provider CLI process in its own process group with its output going straight to files (`runtime/standalone/supervisor.ts`).
  The supervisor keeps nothing in memory that the session records do not also hold, a supervisor restart leaves a running turn running, and the next supervisor ends it from its output.
- The supervisor finds a turn's CLI by a path in the session's folder on its command line (`groupLeadersNaming`), signals every process below the CLI as well as its group, and settles a turn that no record names by adopting its process or handing its messages back.
- A turn's cost, tokens and quota come from the CLI's JSON output, read after the turn ends (`endTurn`); `crewmill chat` and the dashboard follow a turn by reading `turns/<n>/output.jsonl` as it grows.
- A provider keeps its session's history on the machine its CLI ran on (Claude Code under its own config folder, Codex under `CODEX_HOME`, Antigravity and the Gemini CLI under their own homes), so `--resume` works only on that machine.
- A session runs `crewmill` and `crewmill-task`, which read and write the installation home (claims, the roster, the review queue, sends, verdicts, pull request markers).
  It runs `gh` and `git` with the owner's login, as every session does.
- The factory reads files a session writes outside its worktree: the slot's handover in the program folder (`recycle.ts` reads its status line and `RECYCLE-OK`, and saves a copy under `task-handovers/` for a resumed task), and a session's prompt names files the factory wrote (the saved handover, the app release's `docs/notes/`).
- Before it archives a session, the recycle job looks for its running tests and landings by `CREWMILL_SESSION_ID` in process environments on the installation's host (`session-work.ts`, with `ps -E`, which is macOS's).
- Jobs are behind the scheduler interface, with launchd and systemd user units (`platform/`), and the factory is a packable npm package whose setup runs from a tarball (#310).
- Paseo's CLI takes `--host` to talk to a daemon on another machine.

## The shape of the change

A remote host is a place where the standalone runtime runs turns, not a runtime of its own.
The supervisor on the installation keeps every record, inbox, log and roster entry; for a session placed on a remote host it starts, watches and stops the turn through a small program on that host, `crewmill-runner`, instead of spawning the CLI itself.
Everything a turn does that needs GitHub or the installation goes back to the installation through one SSH connection, which the installation opens.

```mermaid
flowchart LR
  subgraph inst["Installation host"]
    jobs["Jobs: recycle, reviews, watch, merge"]
    rt["Standalone runtime<br/>records, inboxes, logs"]
    sup["Supervisor"]
    th["TurnHost: local | ssh"]
    relay["Relay<br/>commands, gh, git"]
    gh[("GitHub<br/>owner's login")]
  end
  subgraph remote["Remote host (dedicated user)"]
    runner["crewmill-runner daemon"]
    turns["Turn CLIs<br/>own process groups"]
    wt["Clones and worktrees"]
    clients["crewmill, crewmill-task,<br/>gh, git-remote-crewmill<br/>(relay clients)"]
  end
  jobs --> rt
  rt --> sup
  sup --> th
  th -- "SSH: start, poll, signal" --> runner
  runner --> turns
  turns --> wt
  turns --> clients
  clients -- "forwarded socket" --> relay
  relay --> rt
  relay --> gh
```

## Hosts

An installation's hosts are a list in `installation-settings.json` in its home, beside `runtime`, which must be `standalone` when the list is not empty:

```json
{
  "runtime": "standalone",
  "hosts": [
    {
      "name": "build-1",
      "ssh": "crewmill-runner@build-1.example",
      "maxTurns": 6,
      "roles": ["builder", "review"],
      "providers": ["claude", "codex"]
    }
  ]
}
```

- `name` is the host's ID in records, listings and notices; `local` is reserved for the installation's own host, which is always there and keeps today's `maxTurns` from `runtime-roles.json`.
- `ssh` is the destination the installation's own SSH configuration resolves; the key is a dedicated one (see [Credentials](#credentials)).
- `maxTurns` caps the turns running at once on that host, as `maxTurns` caps the local ones.
- `roles` names which kinds of session may be placed there: `builder` and `review` (a session of any review gate), never the lead or another standing seat in this plan.
- `providers` are the CLIs signed in on that host; the `hosts` setup step checks them (see [Setup and the doctor](#setup-and-the-doctor)).
- Removing a host from the list stops new placements there; sessions already there keep running until they end, and the doctor names them.

## The interface

`AgentRuntime` keeps its shape; a placement is data on the specs and the listings, as the workspace is.

```ts
interface SessionSpec {
  // ...today's fields
  /** The host the session's turns run on; omitted, `local`. */
  host?: string;
  /** Files the factory and the session share outside its worktree. */
  files?: SharedFile[];
}

interface SharedFile {
  /** The file's path on the installation. */
  path: string;
  /** `in`: the factory writes it and the session reads it; `both`: the session writes it too. */
  direction: 'in' | 'both';
}

type WorkspaceSpec = (/* today's local or worktree spec */) & { host?: string };

interface RuntimeSession {
  // ...today's fields
  host?: string;
}

interface RuntimeWorkspace {
  // ...today's fields
  host?: string;
}

interface AgentRuntime {
  // ...today's members
  /** The providers this runtime can start on a host (`local` when omitted). */
  providers(host?: string): ProviderInfo[];
  /** Where a file, the app release and the scratch root are as a session on that host sees them. */
  paths?(host: string): HostPaths;
  /** Each host's reachability, its running turns and its free turn slots. */
  hosts?(): HostHealth[];
}
```

- Placement is the factory's decision, above the interface, as routing is (see [Placement](#placement)); the runtime only runs a session where its spec says.
- The prompt builders (`slotPrompt`, `reviewSessionSpec`) take paths from `paths(host)`, so a session on a remote host is told the paths it can open there; on `local` every path is today's.
- The Paseo runtime refuses a spec or a workspace with a `host` other than `local` (`not-implemented`), so a placement can never land on a runtime that would run it on the installation's host by mistake.

## Inside the standalone runtime

### The turn-host seam

Every place the supervisor touches a process or a worktree moves behind one interface inside `runtime/standalone/`, with today's code as its `local` implementation:

```ts
interface TurnHost {
  readonly name: string;
  /** Start a turn; a second start with the same key answers the first one's state. */
  start(turn: TurnLaunch): TurnState;
  /** The state of these turns, and the output each wrote since the offset the installation holds. */
  poll(turns: readonly TurnPoll[]): TurnState[];
  /** Signal a turn's group and every process below its CLI. */
  signal(key: TurnKey, signal: NodeJS.Signals): void;
  /** The group leaders whose command line names a session's folder (adoption). */
  leaders(marker: string): number[];
  /** What a session still has running there (session-work.ts). */
  work(sessionId: string): SessionWork[];
  /** Git in a clone or worktree there: add, status, remove. */
  git(cwd: string, args: readonly string[]): RunResult;
  /** The scratch root's folders: name, the newest change time in each tree, and the keep reasons found. */
  scratch(): ScratchEntry[];
  /** Remove a folder the installation's sweep chose, only under the runner home's scratch/ or worktrees/. */
  remove(path: string): RemoveResult;
  /** Copy shared files out before a turn, and back while and after it runs. */
  sync(files: readonly SyncedFile[]): SyncResult;
}
```

- A `TurnLaunch` is what `startTurn` hands `spawn` today, as data: the turn key (`<session>/<n>`), the argument list, the session's variables, the folder, and standard input.
- On the local host the environment is today's (`turnEnvironment`: the supervisor's own environment plus the session's variables).
  On a remote host the supervisor's environment never leaves the installation: the launch carries only an allow-listed set of the session's variables (`CREWMILL_SESSION_ID`, `CREWMILL_RUNTIME`, `CREWMILL_RELAY_TOKEN`, `FACTORY_AGENT_ROLE`, and `FACTORY_SCRATCH` as the host's path), and the runner builds the turn's environment on the host from its own user's base environment, then applies the adapter's `turnEnv` and `turnVariables` there, since it runs the same release and so the same adapter code.
  Any other variable of the session's spec (`FACTORY_HOME` among them) is dropped, so provider keys, a token exported to the supervisor's job and installation paths stay on the installation.
- The adapters build argument lists from a turn input whose paths (the MCP file, the turn folder) are the host's, so an adapter does not know where it runs.
- The local host writes the turn's output straight into the installation's turn folder, as today; a remote host writes it on the remote, and `poll` returns the new bytes, which the supervisor appends to the installation's `output.jsonl` and `stderr.log`.
  Everything that reads a turn's output (`endTurn`, cost, `crewmill chat`, the dashboard) keeps reading the installation's copy.
- `scratch` walks each folder as the local sweep's `walk` does and returns the newest change time anywhere in its tree and the keep reasons it found (a git checkout inside, a mounted volume, something it cannot read, a process that has it open or names it on its command line), and the installation keeps every folder with a reason, as the local sweep's `judge` does.
  Its answer is untrusted like every host answer: a reason can only keep a folder, and a missing one at worst has the installation remove the host's own folders inside the two roots `remove` enforces.
- `remove` is the only way the installation deletes anything on a host: the runner resolves the path's real path and refuses one outside its home's `scratch/` and `worktrees/` roots, a root itself, and a path that reaches outside them through a link.
- This first step changes no behaviour: the supervisor's tests run unchanged against the `local` host.

### The runner on a remote host

`crewmill-runner` ships in the same npm package as the factory and runs under the remote host's scheduler (launchd or a systemd user unit, through `platform/`), as one long-lived daemon per installation the host serves, with its own home (`~/.local/share/crewmill-runner/<installation>/`).

| Path on the remote host | What it holds |
| --- | --- |
| `turns/<session>/<n>/` | The turn's launch record (the key, the argument list, the folder, a hash of its environment), standard input, the CLI's output and standard error, and the exit the daemon saw. |
| `sessions/<session>/` | The session folder the adapters' paths point into: the role's MCP file and the turn folders' marker paths. |
| `checkouts/<project>/` | One clone per project, whose `origin` is the git relay. |
| `worktrees/<slug>/` | The worktrees of the sessions placed there. |
| `shared/` | The shared files, under paths derived from their installation paths. |
| `scratch/` | The scratch root sessions there get as `FACTORY_SCRATCH`, swept by the installation's sweeps through `TurnHost.remove` (see [Workspaces and pushes](#workspaces-and-pushes)). |
| `bin/` | The relay clients, first on every turn's `PATH`. |
| `release/` | The factory release the runner runs, the same version as the installation's. |

- The installation calls the daemon with `ssh <host> crewmill-runner call`, one short request in JSON over a multiplexed SSH connection (`ControlMaster`, `ControlPersist`), with the protocol's version in each request; the daemon refuses another version with the one it speaks.
- `start` is idempotent by turn key: the daemon writes the launch record before it spawns the CLI and answers a repeated key with that turn's state, so a start whose answer was lost never runs a second CLI.
  It refuses a turn number lower than the last it started for the session, so a stale request cannot start an old turn.
- A turn's CLI is the daemon's child in its own process group with its output going to files, as on the installation, so a dropped SSH connection or a daemon restart leaves it running; a new daemon finds running turns by their folder on the command line, as the supervisor's adoption does today.
- The daemon keeps a turn's output until the installation has polled past its end (each `poll` carries the offset the installation holds), then removes the turn's files.
- `work` reads process environments with `ps -E` on macOS and `/proc/<pid>/environ` on Linux, and returns only the session IDs and the matched commands, as `session-work.ts` does.

### A turn on a remote host

```mermaid
sequenceDiagram
  participant S as Supervisor (installation)
  participant R as Runner daemon (remote)
  participant P as Provider CLI (remote)
  participant L as Relay (installation)
  S->>S: claim messages, write prompt, record turn n "starting on host"
  S->>R: start(key, args, env, folder, stdin, shared files)
  R->>R: write launch record, sync files in
  R->>P: spawn in its own process group
  R-->>S: started (pid)
  S->>S: record turn n running on host, pid
  P->>L: crewmill-task, gh, git push (through the forwarded socket)
  L-->>P: output and exit code
  loop every tick
    S->>R: poll(key, offset)
    R-->>S: alive, new output bytes, changed shared files
    S->>S: append output, update shared files
  end
  P-->>R: exits
  S->>R: poll(key, offset)
  R-->>S: ended, last bytes, exit
  S->>S: endTurn as today: cost, tokens, quota, status
```

- The supervisor writes the turn into the record as starting on the host before it calls `start`, so a supervisor that stops in between finds the turn and calls `start` again with the same key, which the daemon answers with the turn it already runs or starts it once.
- One `poll` per host per tick covers all of that host's running turns, so the SSH cost does not grow with the number of sessions.
- A turn past its role's limit, or with an `interrupt` waiting, is stopped with `signal`, SIGTERM then SIGKILL after the grace, as today.

### Bounds on a remote turn

A runner could answer that a turn still runs, or hand over full chunks of output, for ever, so the installation bounds what one remote turn can cost it: a slot, the wait, and its disk.
The numbers are `REMOTE_TURN_LIMITS` (`runtime/standalone/remote-limits.ts`), and the [factory reference](../../scripts/factory/README.md#bounds-on-a-remote-turn) gives them and why.

- Each `poll` answer carries, per stream, the new bytes and the stream's size on the host, so a CLI that has ended with output still to hand over (draining) is told from one whose output has all arrived.
- The installation keeps at most a cap of bytes per turn for `output.jsonl` and for `stderr.log`; an answer whose stream size passes its cap keeps none of its bytes.
- A draining turn holds no slot of its host's `maxTurns` and has no deadline, since its CLI has ended; it gets a drain grace from the first answer that said so, kept in the record so a restart does not renew it.
- A turn that still runs a kill grace after its SIGKILL is one the runner cannot stop or will not admit stopped.
- On a cap, the drain grace or the kill grace, the supervisor stops waiting: the turn ends as lost, its messages go back to the inbox as for a host that stays unreachable, the session is held with the reason, its slot is free at once, and the bytes that arrived stay.
- The turn's key stays as a pending stop, which gets SIGKILL at the next tick and again while the host answers that the turn still runs, through an outage too, until the host answers that it no longer runs; no turn of the session starts until then.

## Commands, `gh` and git: the relay

A turn on a remote host has no GitHub login and no installation home.
Its `crewmill`, `crewmill-task`, `gh` and git's `origin` are relay clients that send each request back to the installation, which runs it for the session and returns its output and exit code.

- **The channel**: the installation's SSH connection to the host forwards a Unix socket on the remote (`ssh -R <runner home>/relay.sock:<installation home>/relay/<host>.sock`, with `StreamLocalBindUnlink`) to the relay, a long-lived process on the installation under the scheduler (`relay` job, installed when the list of hosts is not empty).
  The remote host cannot open a connection to the installation, and the socket exists only while the installation keeps the connection up.
  The relay process owns each host's SSH master connection: it opens it with the forward, keeps it up (`ServerAliveInterval`, no `ControlPersist` expiry) and reopens it when it drops, and the supervisor's calls to the runner share it through its control socket, so no gap between ticks can drop the forward under a running turn.
  When the master is down, the supervisor's calls fail and the host is treated as unreachable.
- **When the channel is gone**: a relay client whose socket is absent waits up to 60 seconds for it, then exits with a code of its own (`75`) and `relay unavailable: nothing was sent`.
  A client never sends a request twice: once a request is sent, a lost answer exits with another code (`76`) and `outcome unknown: check before running it again`, so a command that is not idempotent (a push, a verdict, a comment) cannot run twice by a retry.
  A request the relay has taken runs to its end on the installation whether or not its client is still there.
- **When the relay restarts**: an installation moves to a new release within minutes of each landing, so the relay restarts often; before it exits it drains: it stops taking requests, answering each one it receives with `draining, not taken` (which the client reads as nothing sent, waiting for the new relay and exiting `75` if it does not come), since the forwarded socket still accepts connections while the relay drains; lets the running ones finish within their time limit, and only then closes the hosts' connections.
  The new relay reopens each host's master and forward, and clients that were waiting carry on.
- **Which session asks**: each turn gets a random token in its environment (`CREWMILL_RELAY_TOKEN`), which the supervisor records (hashed) with the running turn.
  The relay serves a request only when its token is that of a turn running on the host whose socket it came from, and runs it with that session's `CREWMILL_SESSION_ID`, so a request can never act for a session placed elsewhere or for one whose turn ended.
  Processes of one user can read each other's environments, so the token does not keep two sessions on the same host apart; that is no weaker than today, where every local session runs as the owner, and a host's `roles` decide which sessions share it.
- **What a request may carry**: the command's name from a fixed list, its arguments, standard input up to a size limit, the contents of its file arguments, and the session's token; the relay takes no environment variable, working folder or path from it.
  It runs the command without a shell, in the checkout of the project the session's record names, with a time limit and a cap on the requests a session runs at once.
- **Who the command runs as**: the relay sets `CREWMILL_SESSION_ID` and `FACTORY_AGENT_ROLE` from the token's session record on every request, and removes every other runtime's session variable from its own environment, so a relayed command always runs as that session and role, and the owner's path (no session, no role) can never be reached through the relay.
  It also applies the session spec's own variables that the allow-list keeps off the host (`FACTORY_PROJECT_ID`, and a review's `FACTORY_HOME`) and clears any of its own, so a relayed command addresses the session's project in an installation that serves several, never the relay job's.
- **Arguments**: each served command has an allow-list of its options, and the relay refuses any option not on it, so no argument can make a command read an installation path.
  A file argument the command needs (`--body-file` of `crewmill verdict`, `crewmill-task pr-open` and `pr-edit`, `gh pr comment` and `gh issue comment`, `gh api --input`) is read by the relay client on the host and sent as its content, up to a size limit; the relay writes it to a private temporary file of its own, puts that path in its place, and removes the file after the command.
  A field read from a file (`gh api -F key=@path`) and any other form that reads a path the request names are refused, each with the reason.
- **Factory commands**: `crewmill` and `crewmill-task` run on the installation with its own environment, in the project's checkout, as the session.
  The relay step lists every factory command a session runs and what each reads from its working folder; a command that reads the session's worktree takes what it needs from the session's record (its branch) or as an explicit argument instead.
  The landing commands (`crewmill release`, `factory-merge`, `landed`, and `gh pr merge`) are refused: builders and reviewers never land, the merge job does.
- **`gh`**: API commands run on the installation with the owner's login, in the project's checkout, so `gh` infers the same repository as in the worktree.
  It would infer the branch of the installation's checkout, not the session's, so the relay adds the session's branch (from its record) to the forms that infer it (`gh pr view`, `gh pr checks`, `gh pr diff` with no pull request named), and refuses the ones it cannot complete (`gh pr status`, and `gh pr create`, since sessions open pull requests with `crewmill-task pr-open`).
  The few `gh` commands that read or write the local repository (`gh pr checkout`) run in the relay client itself, as the git commands they stand for, through the git relay.
  The relay serves an allow-list of `gh` commands and `gh api` methods and paths, built from the factory's own prompts and a recorded rehearsal; it refuses `gh auth token` and every other way to read the login, and any call that would make a credential that lasts (keys, deploy keys, tokens, webhooks, secrets, collaborators), with the reason.
  `gh api graphql` serves queries, and only the mutations the allow-list names, since one GraphQL call can otherwise write anything the login can.
- **Git**: the remote clone's `origin` is `crewmill::<project>`, and `git-remote-crewmill` (a git remote helper with the `connect` capability) carries git's own protocol through the relay to a bare relay repository on the installation (`relay/<host>/<project>.git`, borrowing the product checkout's objects as alternates).
  - A fetch first brings the relay repository up to date from GitHub (its branches and the pull request heads, at most once every 30 seconds and one fetch at a time), then serves it.
  - A push lands in the relay repository, whose `pre-receive` hook accepts it only from a builder session (a review session's push is refused, as reviews push nothing today) and only as an update of that session's own branch: its workspace's branch, or the head branch of the pull request its claim names when that pull request's head repository is its base repository (never a fork's head, whose branch name can match an unrelated branch of the base).
    It refuses a delete, a tag and the base branch, then pushes the update to GitHub with the installation's login and `--force-with-lease` on the old value.
    The hook fails the push with GitHub's own answer when GitHub refuses it, so a session sees the same success or error as from a local push.
    Pushes to one branch run one at a time, so two pushes cannot race between the relay repository and GitHub.
- **What it records**: one line per request in `relay.log` in the home: the time, the host, the session, the command and its arguments with the values of `-f`, `--field`, `-F`, `--raw-field`, `-b` and `--body` cut and each file argument shown by its size, the exit code and the duration, never its output.

## Credentials

| Credential | Where it is | Why |
| --- | --- | --- |
| The owner's GitHub login | The installation only. | Every use goes through the relay, per request and for a running turn, and is logged. |
| Factory secrets (passkeys, the review-gate app's key, keychain items) | The installation only. | No remote command reads them; the relay refuses the commands that would. |
| The SSH key that reaches the host | The installation, a key of its own for the runner's user. | The host holds no key to the installation and never gets the installation's agent (`ForwardAgent no`). |
| Provider logins (Claude, Codex, Antigravity, Gemini) | The remote host, signed in by the operator for the runner's user. | The CLI talks to its provider from where it runs; see the open question on accounts. |
| A project's own test secrets | Nowhere on the host. | A project whose tests need them does not list the roles that run them in the host's `roles`. |

- The runner runs as a user of its own on the remote host, so a session there cannot read the operator's other files, keys or browser state.
- The installation pins each host's own key: the hosts setup step records it in a known-hosts file of the installation's own (`hosts/known_hosts` in the home), and every connection uses that file with `StrictHostKeyChecking yes`, since anything that answered as the host would get live relay tokens and the relay.
  A changed host key stops every call to that host, which is then treated as unreachable, and the doctor reports the change; only the operator pins a new key, with `crewmill hosts trust <host>`.
- The installation's key is pinned in the runner user's `authorized_keys` with a forced command (`crewmill-runner ssh-serve`) and only the forwarding the relay needs (`restrict` with the streamlocal forwarding re-enabled), which the first host step checks against the host's OpenSSH version.
- A compromised remote host can still act for the sessions running there through the relay while the connection is up, as any local session can; it cannot keep a credential, act for another host's sessions, act once the installation drops the connection, or push anything but those sessions' own branches.

### What the installation trusts from a host

A session on a host can change anything its user owns there, the runner's own release and the relay clients included, so the installation treats every answer from a host as untrusted input.

- A `poll` answer is checked against the turns the installation asked about: output for another key, or an offset that does not follow the one it holds, is refused, and each answer has a size limit.
- Turn output is read as a local CLI's is today (JSON lines, every shown line made printable), so a forged result can misstate the turn's own cost and text, and the quota reading it carries, as a local CLI could.
  A quota reading feeds routing per provider account, so a forged one can mark an account every host shares as used up or as fresh; the status report names the host each account's reading came from, so a reading that disagrees with the others can be traced.
- A shared file comes back only for a path the session's spec declared as `both`, as a regular file under a size limit, written by the installation to its own path for it; a name, a link or another path in the answer is refused.
- A `work` answer can only delay an archive (a session that looks busy) or let it go ahead, which the archive's own checks (a clean worktree, pushed work) still guard.
  The commands a remote session runs through the relay are processes on the installation that carry its `CREWMILL_SESSION_ID`, so before it archives a remote session the recycle job reads both the host's `work` answer and the relay's count of the session's requests in flight, which the relay keeps per session (in `relay/in-flight.json`, written atomically, by a write then a rename, as each request starts and ends, each entry naming the request's process by its ID and start time; whoever reads the file, the recycle job and a starting relay alike, treats an entry whose process (by ID and start time, so a reused ID does not count) is gone as ended, and a starting relay drops such entries, so neither a relay that died without draining nor a request that outlived it holds an archive for ever): any relay request in flight, a `git push`, a verdict or a `gh` call as much as a test, holds the archive until it ends, since `session-work.ts`'s patterns would not see those as work.
- The host's answers never choose what the relay runs, which repository it pushes to, or what the installation writes beyond the turn folders and the declared files.

## State and recovery

The installation's records stay the truth for everything the factory reads; a remote host holds only the running turns' spools, its clones and worktrees, the provider sessions' history and the shared files' copies.

| What happens | What the installation does |
| --- | --- |
| The SSH connection drops during a turn | Nothing is lost: the turn runs on, the relay reopens the host's master and forward, and the supervisor's next tick polls from the offset it holds. |
| The relay restarts (a new release) | It drains first: no new request is taken, running ones finish within their time limit, then the connections close; the new relay reopens them. A client that could not reach it meanwhile exits `75` with nothing sent. |
| The connection drops while a relay request runs | The request runs to its end on the installation; its client exits `76` (`outcome unknown`) and the session checks before running it again. A client that had not sent its request waits up to 60 seconds for the relay, then exits `75` with nothing sent. |
| The installation or its supervisor restarts | The records name each running turn and its host; the next tick polls them and carries on. |
| The runner daemon restarts | Its turns run on; the new daemon adopts them by their folders and answers the next poll. |
| The remote host restarts | The turn's CLI is gone with no result: its messages go back to the inbox once, marked as possibly repeated, as for a local turn the Mac's restart ended. The worktree and the provider's history are still there, so the next turn resumes on the same host. |
| The host answers that a turn runs or hands over output for ever | The turn's caps, drain grace and kill grace bound it ([Bounds on a remote turn](#bounds-on-a-remote-turn)): the session is held with the reason, its slot is free, and its key keeps getting SIGKILL until the host says the turn ended. |
| The host stays unreachable | Polls fail and the turn stays running for the factory until its deadline and a grace (10 minutes); then the supervisor records it lost (`host-unreachable`), hands its messages back, holds the session with that reason, and the watch tells the lead. |
| A start's answer is lost | The record says starting on the host, so the next tick starts the same key again, which the daemon answers once. |
| The host comes back after its sessions were moved | The installation tells the daemon to stop any turn of a session it no longer places there, and refuses their output; their worktrees stay until the workspace sweep finds them clean and no record names them. |

- A session's host is set when it starts and never changes: its provider history and its worktree are there.
- A task whose session was held as `host-unreachable` is restarted by the task runner as a stopped task is today: on the same host once it is back, or on another host (or `local`) after the resume window, from its pushed branch and its saved handover, with a note that commits not pushed may be on the old host.
- The installation's backup covers everything the factory needs to recover; a remote host needs no backup, since what only it has is a running turn and unpushed work, which the handover protocol already asks builders to push.

## Shared files

A session reads and writes some files outside its worktree, and the factory reads and writes them on the installation.

- The prompt builders declare them in `SessionSpec.files`: the slot's handover (`both`), a resumed task's saved handover (`in`), and anything else a prompt names on the installation.
  The app release's documents need no copy: the runner's `release/` is the same version, and `paths(host)` maps the folder.
- Before each turn the supervisor sends an `in` file, or a `both` file that changed on the installation since the last copy, with the start; each `poll` returns a `both` file the session changed, which the supervisor writes on the installation atomically.
  As built (issue 354), every start carries each declared file's installation copy, so the runner needs no `sync` request of its own, and each poll asks with the hash of the copy last agreed on, kept in the installation's turn folder.
- While a turn runs, the session's copy wins; between turns, the installation's copy wins and goes out with the next start.
  The relay step checks that the factory writes a slot's handover only between its session's turns, and makes any writer that does not hold off until the turn ends.

## Workspaces and pushes

- A builder's worktree on a remote host is added from that host's clone of the project, `git worktree add -b <branch> worktrees/<slug> origin/<base>`, after a fetch through the git relay, by `TurnHost.git`.
- `WorkspaceSpec.host` places it; the workspace record on the installation holds the host and the remote folder.
- Archiving a session removes its worktree on the host with `git worktree remove` when `git status` is clean and no other live session runs in it, as today, and keeps it with the reason otherwise.
- A replacement or a resumed task opens its local workspace on its predecessor's worktree on the same host; when that host is gone, it gets a fresh worktree from the pushed branch where it is placed.
- A review's folder (`review-<id>`) is in the host's scratch root, and the review fetches the pull request's head through the git relay.
- The installation's workspace sweep covers each host through `TurnHost.git` and `TurnHost.remove`: it removes the host's clean worktrees that no record names (`git worktree remove`) and its old scratch folders (read with `scratch`, removed with `remove`), on the rules it uses locally, and reports what it kept; the runner holds no records, so it never decides what to remove.

## Placement

Placement is a factory rule above the interface, beside routing.

- The lead, the owner's other interactive sessions and the standing seats stay on `local`.
- A new builder or review session goes to the host, `local` included, with a free turn slot that lists its role and has the routed entry's provider signed in, preferring the one with the most free slots; when none has room, it waits as it waits for a slot today.
- The installation cap and the per-role caps count every host's sessions, as one listing; each host's `maxTurns` caps only the turns running there.
- Routing skips an entry whose provider is not signed in on any host with room, with the reason in the status report.
- Usage readings are per provider account, not per host, so two hosts signed in to the same account share its quota in routing.
- `crewmill status` and the dashboard show each session's host, and the status report each host's running turns and free slots.

## Releases and versions

- `crewmill hosts install <host>` copies the installation's release tarball to the host over SSH, installs it as the runner's `release/`, installs the daemon's scheduler job and the relay clients, and prints the provider sign-ins still missing.
- When the installation moves to a new release, the supervisor upgrades each host's runner between its turns: the new release goes in beside the old one, and the daemon restarts on it once no `start` is in flight; running turns are separate processes and run on.
- The protocol version in each request stops a mismatched runner from doing anything but answer with its version, which the supervisor upgrades.

## Setup and the doctor

A `hosts` setup step follows the `runtime` step and plans nothing while the list of hosts is empty.

- It detects each host's SSH reachability with the installation's key, the forced command, the runner's user, the platform and its scheduler, Git and the Node version, the runner's release and protocol, each provider CLI and its login there (the adapters' own checks, run on the host), the relay socket's round trip, and a `git ls-remote` of the project through the git relay.
- It plans `crewmill hosts install` for a host without a runner or with another release, and prints the manual parts (the runner user, the `authorized_keys` line, the provider sign-ins) with their exact commands.
- `crewmill doctor` runs the same checks and reports each host, the sessions placed on a host that is no longer listed, and turns the installation holds as lost.
- The watch reports a host with running turns that has not answered for 5 minutes (`HOST ACTION: <host> has not answered since ...`), at most once an hour.

## Paseo installations

Paseo can already talk to a daemon on another machine (`--host`), so a Paseo installation could place sessions on a remote Paseo daemon behind the same `host` fields.
This plan leaves that out: the remote daemon's sessions would still need the owner's GitHub login on the remote host, the factory would merge listings from several daemons, and the direction since 2026-12-24 is that the factory runs without Paseo.
The fields are runtime-neutral, so a later Paseo placement adds an adapter, not a new interface.

## Alternatives considered

- **A third runtime kind that proxies the whole `AgentRuntime` to a standalone installation on the other host.**
  Two homes would each hold part of the truth (records, inboxes, claims), the roster and the caps would need merging, and the remote installation would need the owner's GitHub login to run its commands.
- **Running the whole supervisor on the remote host.**
  The same split truth, and the installation could no longer recover a session from its own home.
- **Moving only heavy test runs to another machine.**
  Smaller and useful, but the CLIs, their tools, builds, type checks and lint spend the host's CPU too, and every project would have to route its own test commands; it is an open question below whether it should come first.
- **A shared network folder for worktrees, with the CLIs still on the installation's host.**
  It moves no CPU, and Git's locks and file watching are unreliable on network filesystems.
- **Giving the remote host a scoped GitHub token (a fine-grained token or a GitHub App installation token) instead of the relay.**
  Simpler for git and `gh`, but a token on the host lasts as long as its expiry after the host is compromised, the factory's commands would still need the installation home, and pushes would not be limited to the session's own branch.

## Risks

- **The relay is a new path to the owner's login.**
  It serves only tokens of running turns on the host the socket belongs to, an allow-list of `gh` calls, and pushes of the session's own branch, and it logs every request; its tests cover each refusal.
- **A remote turn's output reaches the installation one tick late**, so `crewmill chat` and the dashboard lag by the poll interval on remote sessions; the lead, which the owner talks to, stays local.
- **Provider CLIs on two platforms**: a Linux host runs CLIs whose flags and output the contract test has checked only on macOS; the CLI contract test runs on each host's platform before a host takes that provider.
- **Process handling differs on Linux** (`ps` columns, `/proc` environments, process group signals); the runner's process functions get their own tests on Linux, as the scheduler's did.
- **A stuck SSH connection stalls a tick**: every call has a timeout, a host's calls run apart from other hosts' and from local turns, and a host whose calls time out is treated as unreachable.
- **Clock skew between hosts**: the installation stamps every time in the records from its own clock, and uses the runner's times only for durations.
- **Shared files written on both sides**: the rule that the session's copy wins during a turn depends on the factory writing them only between turns, which the relay step checks.
- **Disk on the remote host fills with worktrees and spools**: the installation's sweeps remove what no record names there, the runner removes a turn's spool once the installation has polled past its end, and the doctor reports the host's free space.

## Open questions for the owner

1. **Provider accounts on a remote host**: sign the same provider accounts in on the remote host (they share quota with the installation's sessions), or give each host accounts of its own?
   Recommendation: the same accounts at first, since routing already reads quota per account, if the providers' terms allow one account on two machines.
2. **The `gh` policy**: an allow-list of the calls sessions make (safer, but a new call fails until it is added), or today's full login with only credential-making calls refused?
   Recommendation: the allow-list, built from a recorded rehearsal, since the relay's point is to keep the login's reach off the host.
3. **The first remote host's platform**: another Mac, or a Linux machine or VM?
   Recommendation: Linux, since CPU is cheaper there and the scheduler already supports it; it adds the Linux process and CLI checks to the first steps.
4. **Heavy tests first**: build a smaller "run this project's heavy tests on another machine" step before remote sessions?
   Recommendation: no, since builders' own CPU use grows with them, but it is a fair cheaper first answer to the timing failures if the owner wants relief sooner.
5. **Reviews first**: place reviews on remote hosts before builders, since they need no handover and no long-lived worktree?
   Recommendation: yes, as the roadmap below does.

## Roadmap

Each task below is one pull request and one issue, and a task starts only once the tasks it depends on have landed.

```mermaid
flowchart LR
  seam["turn-host-seam"] --> runner["runner-daemon"]
  hosts["host-registry"] --> ssh["ssh-turn-host"]
  runner --> ssh
  ssh --> relay["command-relay"]
  relay --> git["git-relay"]
  ssh --> files["shared-files"]
  git --> ws["remote-workspaces"]
  relay --> step["hosts-setup-step"]
  ws --> reviews["remote-reviews"]
  step --> reviews
  reviews --> builders["remote-builders"]
  files --> builders
  ssh --> watch["host-watch"]
```

The first buildable step is `turn-host-seam` with `host-registry`, beside it: both change no behaviour, and together they let every later step be tested against a runner on the same machine before any remote host exists.
The first step a user sees is `remote-reviews`.

```crewmill-tasks
version: 1
wave: factory
epic: FAC
tasks:
  - key: turn-host-seam
    title: Move the standalone supervisor's process and git work behind a turn-host seam
    role: backend
    size: M
    acceptance:
      - Every spawn, signal, process listing and git call the standalone supervisor makes goes through one TurnHost interface, with today's code as its local implementation.
      - Provider adapters build a turn's arguments from paths the turn host gives, and no adapter names an installation path itself.
      - The supervisor's existing tests pass unchanged against the local host, and no installation's behaviour changes.
      - A turn launch for a remote host carries only the allow-listed session variables, with a test that no other supervisor or spec variable reaches it.
  - key: host-registry
    title: Read remote hosts from the installation settings and carry a host on sessions and workspaces
    role: platform
    size: M
    acceptance:
      - installation-settings.json takes a hosts list with name, ssh, maxTurns, roles and providers, checked by a schema, and refuses it unless the runtime is standalone.
      - SessionSpec, WorkspaceSpec, RuntimeSession and RuntimeWorkspace carry an optional host, defaulting to local, and the Paseo runtime refuses any other host.
      - crewmill hosts lists the configured hosts, and an installation with no hosts behaves as before.
  - key: runner-daemon
    title: Run turns for an installation with a crewmill-runner daemon
    role: backend
    size: L
    depends: [turn-host-seam]
    acceptance:
      - crewmill-runner runs as a scheduler job with its own home and answers versioned start, poll, signal, leaders, work, git and sync requests.
      - A start with a turn key it has seen answers that turn's state and never runs a second CLI, and a lower turn number for a session is refused.
      - A daemon restart leaves running turns running, and the new daemon adopts them by their folders, proven by a test that restarts it during a turn.
      - Process work reads environments with ps on macOS and from proc on Linux, with tests on both.
  - key: ssh-turn-host
    title: Start, watch and stop turns on a remote host over SSH
    role: backend
    size: L
    depends: [runner-daemon, host-registry]
    acceptance:
      - The supervisor runs a session placed on a host through the runner over one multiplexed SSH connection per host, with one poll per host per tick.
      - A remote turn's output is appended to the installation's turn folder, so cost, tokens, quota, crewmill chat and the dashboard read it as they read a local turn's.
      - A poll answer for a key not asked about, an offset that does not follow the one held, or over the size limit is refused, with a test.
      - Every connection uses the installation's own known-hosts file with strict checking, and a changed host key stops calls to that host until crewmill hosts trust pins it, with a test.
      - A dropped connection, a supervisor restart and a lost start answer each lose no turn, and a host unreachable past the turn's deadline and grace holds the session as host-unreachable, each proven against a runner on the same machine.
  - key: command-relay
    title: Relay a remote session's crewmill, crewmill-task and gh calls to the installation
    role: backend
    size: L
    depends: [ssh-turn-host]
    acceptance:
      - A relay process on the installation serves a forwarded socket per host and runs each request only for a turn running on that host, by its token.
      - crewmill and crewmill-task run on the installation with the session's identity, and the commands that read a session's working folder take what they need from its record or an argument instead.
      - gh calls outside the allow-list, gh auth token, GraphQL mutations not listed and calls that would make a lasting credential are refused with the reason, each with a test.
      - A request's environment, working folder and paths are never used, the command runs without a shell, and a token of an ended turn or of another host's turn is refused, each with a test.
      - The relay sets the session ID, role and the spec's project variables from the token's record on every request, and a remote builder's crewmill fork-release, crewmill verdict --as g6 and the landing commands are refused, each with a test.
      - The relay drains before it restarts, letting running requests finish and refusing new ones, and reopens every host's master and forward after, with a test.
      - File arguments travel as content into a private temporary file, and an option off a command's allow-list or a field read from a path is refused, each with a test.
      - The relay process owns each host's SSH master and its forward, a client with no relay exits 75 having sent nothing, a lost answer exits 76 and is never retried, and a request whose client went away runs to its end, each with a test.
      - Branch-inferring gh forms get the session's branch, and gh pr status and gh pr create are refused, with a test.
      - Every request writes one line to relay.log without its output.
  - key: git-relay
    title: Fetch and push a remote session's branch through the installation
    role: backend
    size: M
    depends: [command-relay]
    acceptance:
      - A remote clone's origin is a crewmill remote whose fetches and pushes reach a relay repository on the installation through the relay.
      - A push lands on GitHub only from a builder session, for its own branch or the head of a same-repository pull request its claim names.
      - A review session's push, a fork's head, a delete, a tag and the base branch are refused, and a push GitHub refuses fails with GitHub's own answer, each with a test.
      - Fetches bring the relay repository up to date from GitHub at most once every 30 seconds, one at a time.
  - key: shared-files
    title: Mirror the files a remote session shares with the factory
    role: backend
    size: M
    depends: [ssh-turn-host]
    acceptance:
      - SessionSpec.files declares shared files, and the prompt builders declare the slot handover and a resumed task's saved handover there.
      - An in file goes out before each turn, and a both file the session changed comes back with each poll and is written on the installation atomically.
      - A host answer that names an undeclared path, a link, a non-regular file or a file over the size limit is refused, with a test.
      - Prompts name the paths a session can open on its host, and every factory writer of a slot handover writes it only between its session's turns.
  - key: remote-workspaces
    title: Add, archive and sweep worktrees on a remote host
    role: backend
    size: M
    depends: [git-relay]
    acceptance:
      - A worktree workspace placed on a host is added from that host's clone after a fetch through the git relay, and its record holds the host and folder.
      - Archiving removes a clean worktree on the host as today and keeps a dirty one with the reason.
      - TurnHost.remove refuses a path outside the runner home's scratch and worktrees roots, a root itself and a path through a link, each with a test.
      - The installation's workspace sweep removes a host's clean worktrees no record names and its old scratch folders, read through TurnHost.scratch on the local sweep's rules, keeping one with a checkout inside or a recent file deep inside (a test of each), and reports what it kept.
  - key: hosts-setup-step
    title: Install, check and upgrade remote hosts from setup and the doctor
    role: platform
    size: M
    depends: [command-relay]
    acceptance:
      - crewmill hosts install puts the installation's release, the daemon job and the relay clients on a host over SSH and prints the missing manual steps.
      - The step records each host's key in the installation's own known-hosts file, and the doctor reports a changed key.
      - The hosts setup step and crewmill doctor check reachability, the forced command, the runner's release and protocol, each provider login there, the relay round trip and a git ls-remote through it.
      - A new installation release upgrades each host's runner between its turns without stopping a running turn.
  - key: remote-reviews
    title: Place review sessions on remote hosts
    role: platform
    size: M
    depends: [remote-workspaces, hosts-setup-step]
    acceptance:
      - A review session goes to a host with a free slot that lists the review role and its provider, and its folder is in that host's scratch root.
      - A G5 review runs end to end on a scratch installation with a remote host (a VM is enough) and posts its verdict through the relay, recorded in a docs/notes page.
      - crewmill status and the dashboard show each session's host and each host's free slots.
  - key: remote-builders
    title: Place builders on remote hosts with host affinity
    role: platform
    size: M
    depends: [remote-reviews, shared-files]
    acceptance:
      - The task runner places a new builder on a host with room, keeps a replacement or resumed task on its predecessor's host while it is reachable, and restarts a host-unreachable task elsewhere from its pushed branch after the resume window.
      - A builder runs end to end on a scratch installation with a remote host, from claim to landing, and the run is recorded in a docs/notes page.
      - Session caps count every host's sessions as one listing.
      - Before archiving a remote builder, the recycle job checks the host's work answer and any relay request in flight for its session, with a test, including a relay that died with a request in flight, and a request that outlives the old relay and ends after the new one starts.
      - The status report names the host each provider account's quota reading came from.
  - key: host-watch
    title: Tell the lead when a remote host with running turns stops answering
    role: platform
    size: S
    depends: [ssh-turn-host]
    acceptance:
      - The watch reports a host with running turns that has not answered for 5 minutes, at most once an hour, and reports when it answers again.
      - crewmill doctor names sessions placed on a host that is no longer listed and turns the installation holds as lost.
```
