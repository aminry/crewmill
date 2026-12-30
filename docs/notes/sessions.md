# Sessions and recycling

## Start team sessions in their own workspace

Start team sessions from a shell with `env -u PASEO_AGENT_ID paseo run --workspace <workspace> ...` and use the configured team and role labels.
Use a workspace in the team's existing Paseo project.
When starting any seat by hand, check the team and role labels before sending it work.
Paseo archives a session's children with their parent, and the factory uses those labels to recognize seats.
The lead's `--cwd` launches once landed in the main checkout, while `--workspace` selected the intended checkout.

## Check a session's work before acting on its status

Check the handover, open PRs and any background runs before assigning more work or acting on a recycle notice.
When two sessions share a role, compare their Paseo creation times and the factory roster before acting on the notice.
An idle session can be waiting for checks, and a notice has named an older session after its replacement started.

## Reconcile sessions after a daemon restart

After a restart or power loss, compare Paseo's listing with the roster and check each open PR.
The task runner replaces unloaded builders when it observes new work, and the standing-seat recycle path follows the handover.
A daemon restart once left approved PRs waiting while their closed builders were absent from the idle report.
When every session is closed, recycle uses the roster's closed lead to confirm the listing, leaves archives alone and can start a builder for a ready issue.
After a restart it resumes interrupted assignments in their original sessions, within the tick's start limit.
Check `recycle-restart-revivals.json` before sending a second wake, since doctor and recycle share that record.
Paseo keeps a closed session's `updatedAt` across a restart, which is what tells the restart's closures from later ones; check by hand any session that closed again after its revival.

## Let a job skip a tick while the daemon is down

A new scheduled job command that reads the runtime is a `job` command (`command-registry.ts`), and a read it would otherwise turn into a refusal rethrows a `runtimeDaemonDown` error.
Its tick then ends with one `DOUBT:` line and exit 0 while the daemon is down, and the watch's `runtime-down` line tells the lead once it stays down 15 minutes.
After a host restart, before the Paseo daemon was back, the review and cost jobs exited 1 with a stack trace and the watch raised a job-failing incident for each, for a daemon that came back minutes later.

## Hand over at a safe point

Use `RECYCLE-OK <item> <YYYY-MM-DDTHH:MMZ>` as the first line, with one item token and the timestamp from `date -u +%Y-%m-%dT%H:%MZ`.
Write it as the last action and remove it when taking up the handover.
A time-only marker twice left a review seat waiting for a replacement, and a marker left by a predecessor made a new builder eligible for recycling.

Check local processes before handing over a session or archiving it.
Wait for active local checks and record any read-only monitor a successor needs to restore.
Paseo archiving ended a builder's local monitor while the remote check kept running.

## Hand back tasks that need another person

If work ends waiting for the owner, post the question and options on the issue and send the decision to the desk through the existing decision route.
The desk registers the owner question so it appears under **Waiting on you**.
If your PR has landed and the rest belongs to another person, post the handoff on the issue with the PR and the remaining work.
After posting either handoff, add the `blocked` label with the reason on the issue, run `crewmill-task release <issue>`, and end the session.
While waiting on another change, write a line such as `Depends on: #123, PR #456` in your handover's current section or your last reply, so recycle can tell when both have closed.

## Archive a retired workspace

When retiring a seat for good, verify that its worktree is clean and its commits are saved, then archive both the session and the workspace without force.
Check for other live agents and local changes before any bulk cleanup.
An audit found dozens of workspaces still holding worktrees after the agents had been archived.

A finished builder may leave a draft even after a squash merge deletes the remote branch.
Recycle verifies the exact merged head, moves untracked files outside the worktree and logs their names and location.
For a workspace listed by `crewmill doctor`, check the local branch, the remote tip and the issue comment before resolving the hold.
A rejected push can leave a clean worktree with a local WIP commit that still needs publishing.

## Reorient after Claude Code compaction

When a seat appears in the factory home's `autocompact-roles`, the Claude Code hook resolves the Paseo role, names the checkout rules and handover, and asks the seat to check live state.
The Paseo label distinguishes seats with the same `FACTORY_AGENT_ROLE`.
The owner extended compaction after the trial showed it could preserve ongoing work without the startup cost of a fresh session.
Use the checkout's current handover rules for providers with no Claude Code hook.

## Check the recycle job's environment

When a dry recycle reports `FACTORY_RECYCLE=off`, inspect the installed launchd job and `recycle.log` before concluding the job is disabled.
The interactive dry run has its own environment and once reported recycling off while the installed job used `FACTORY_RECYCLE=on`.

## Keep a task's scratch across replacements

Keep every scratch file in your session's `FACTORY_SCRATCH`, including temporary clones and verdict files.
A successor on the same issue receives that folder, even when the builder slot changes.
Leave the `.factory-session` ownership marker in place so commands can identify the shared root.
Only the installation scratch root holds `.factory-scratch-root`.
A session folder cannot serve as another scratch root.
Keep the PR draft beside your other session files so the task CLI finds it.
Builders and standing roles also use that path for temporary files.
Reviews use their existing review workspace for scratch and inherit the usual temporary directory for socket paths.
