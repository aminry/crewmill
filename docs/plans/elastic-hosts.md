# Elastic hosts for the remote runtime

Design for issue 404, extending [remote placement](remote-runtime.md#placement) for standalone builders.
Implement containers after remote builders (#358), then reuse that container host on disposable machines.
Keep both options disabled until the owner selects a pool, and keep the lead, scheduler, claims, routing, accounting and relay on the installation.

## Where a session lives

Start with rootless Podman on an owner-managed Linux runner and one session per cloud VM.
An existing machine can pack several containers under its normal turn ceiling.
A dedicated VM costs more per turn but can be deleted as soon as its one session retires and limits the effect of a compromised guest.

The host daemon implements the existing SSH runner protocol and records the installation ID, session ID, generation, image digest and container ID before acknowledging a start.
Serialize creation by that identity and reconcile a deterministic container name after a crash.
Within it, start each numbered turn once using the remote runner's durable turn records and duplicate-start checks.
Run the provider and its tools as an unprivileged user behind a small init process.
Stream output and transfer shared files through the same runner channels, preserving offsets and final usage across a disconnect.
Stop the turn's descendants on cancellation and kill the whole container if any survive the grace period.

Mount only that session's private checkout at a stable path.
Materialize it from the remote git relay with private Git metadata so a linked worktree cannot reach sibling checkouts.
Keep provider history in the container's writable layer across turns, with temporary storage for the turn request and relay client socket.
Pass only the remote plan's allow-listed variables with guest paths and a fresh turn token.
An idle session keeps its container and placement for resume.
On retirement, collect final output, verify the branch and handover on the installation, revoke access and remove the container and checkout.
Hold dirty or unconfirmed work for recovery and report it before expiry.
Require frequent pushes since destroying a VM loses every unpushed edit and the CLI history.

## Trust and images

Treat the host administrator, kernel, hypervisor and cloud operator as able to read the work and any credential delivered there.
Use separate VMs for different trust domains since containers share a kernel.
Accept only projects cleared for that provider and region.
Drop capabilities, forbid privilege escalation, retain seccomp, bound CPU, memory, processes and disk, and deny host namespaces, engine sockets, metadata, sibling traffic and private networks.
Keep cloud API keys, unrelated owner logins, test secrets and signing keys on the installation.
Validate remote replies as untrusted and enforce role, branch and command permissions at the relay even after a container escape.

## Subscription access (proposal, waits for owner approval)

Under this proposal the agent can read the installation owner's provider sign-in.
“CLI-only” describes delivery at turn start.
Tools the unmodified CLI starts run as the same user and may read its environment, process memory or files.
Even with restricted networking a tool could copy a token into a commit, a message or provider traffic and someone could reuse it until revocation.
Keep placement disabled pending owner approval and a real subscription start and resume in #662.

Admit only factory-initiated work with trusted code, prompts, dependencies and inputs.
Reject outside triggers and untrusted contributions.
Factory control of dispatch still leaves public repository content under outside influence.
Apply [OpenAI's private automation guidance](https://developers.openai.com/codex/auth/ci-cd-auth) conservatively and exclude public repositories from Codex subscription placement even when only the factory can start a session.

Deny outbound traffic except to the session relay and that CLI's approved provider endpoints.
A proxy adding authorization outside the guest would keep tokens out of reach.
[Anthropic's terms for developers](https://code.claude.com/docs/en/legal-and-compliance) restrict intermediating subscription credentials, and [Codex documents CLI-managed refresh](https://developers.openai.com/codex/auth/ci-cd-auth) separately from external integrations.
Neither documents permission and CLI support for a proxy injecting the owner's subscription, so leave authentication to the CLI.

- Keep the owner's [`claude setup-token`](https://code.claude.com/docs/en/env-vars) result in the host secret store and supply `CLAUDE_CODE_OAUTH_TOKEN` only to Claude at turn start.
- Give each Codex slot its own `codex login --device-auth` and hold an exclusive session lease across turns and runner restarts.
  At each turn start stage only that slot's sign-in in guest memory-backed storage for the CLI.
  After stopping tools, accept only a bounded regular file with valid subscription fields and the original account identity.
  Atomically replace the private host copy before releasing the lease.
  Quarantine an uncertain refresh and require a fresh login.
- Destroy temporary credentials at turn end and on crash recovery.
  Keep them out of arguments, logs, images, history and saved workspaces.
  On suspected exposure stop the session, revoke access through the provider's account security controls, clear the slot and sign in again.
- Charge turns to the same account limits as local turns.
  Preserve the existing API proxy's turn, model and request limits.
  Require explicit project selection for API mode and omit API key variables otherwise.
  Refuse missing sign-ins with the corresponding setup command and never fall back to API billing.

## Release verification

Build a secret-free Linux image from pinned base, toolchain, CLI and relay client versions.
Publish signed immutable digests and pin the VM bootstrap image separately.
Verify signatures and release compatibility before admitting work, then canary a fresh session through doctor, relay fetch, resume and push.
Pin existing sessions to their digest and drain old machines between sessions.
On failure restore the previous approved pair for new starts.
For a revoked digest block starts and resumes, revoke tokens, stop affected turns and recover on a patched image from pushed work and handover.

## When to rent a machine

Recommend one EC2 on-demand Linux shape in one approved region first, using a dedicated account and a fixed launch template.
A client request token lets the controller retry an uncertain create with the same parameters.
Defer a second adapter such as DigitalOcean until it passes the same recovery and billing proofs.
Avoid spot interruption during the first recovery trials.

1. Under the installation's placement lock, check eligible queued work, role and account caps, and free slots under CPU, memory and disk thresholds on local and configured remote hosts.
   Reuse ready capacity first and count pending allocations against demand.
   When all suitable hosts are full, reserve one builder slot and its budget before issuing a create.
   Recheck demand before dispatch so two ticks cannot assign the same task.
2. Persist a unique request ID and deadline before calling the API and tag the machine with installation, pool, request and expiry at creation.
   Use encrypted delete-on-termination storage, no instance role, and SSH restricted to the installation.
   Bind the SSH host key to the returned instance through an authenticated bootstrap channel, for example a fresh public host key read from that instance's provider console over the control API before admitting work.
   Reject missing or mismatched identity.
3. Run remote doctor including the forced command, image, release, provider probe, work report and git relay.
   On timeout, failed probe or vanished demand, drain the unused machine and terminate it.
   Report the failed stage and back off before another attempt.
   After an ambiguous create reconcile by request ID before retrying within the provider's idempotency window.
   Keep unresolved requests charged and block replacements after that window.
4. Start the idle timer only when no placement, pending start, recoverable workspace or outstanding output remains.
   After ten minutes by default, recheck under the same lock and mark the host draining before deletion.
   A quiet resumable session still owns its slot.
   Before the absolute lifetime expires, stop admitting turns, request handover and warn of any outstanding work.
   At expiry revoke relay access and terminate even a disconnected guest.
5. On every tick and restart compare the ledger with provider inventory, including disks and addresses.
   Retry deletion until absence is confirmed, reporting orphaned resources and quarantining ambiguous ownership for operator action.
   Run a separate provider-side expiry job with deletion rights confined to the pool so an installation outage cannot leave machines running indefinitely.
   Fence a lost generation before replacement, settle relay writes and check claims and branch tips before handing messages back to a fresh session.

## Spending limit

Default the monthly infrastructure allowance and maximum machine count to zero.
Require an approved currency, upper price bounds, lifetime, cleanup margin and concurrency ceiling.
Reserve the full lifetime rounded up to billing units, including boot, idle, disk, addresses, bounded traffic and cleanup.
Reject shapes with missing rates or unbounded extras.
For example, with 10 units allowed, 6 spent and 3 reserved, a two-unit launch waits.
Serialize the durable ledger update across projects and split reservations across UTC months before admitting a machine that crosses midnight.
Replace reservations with conservative accrued charges as time passes and release unused funds only after confirmed cleanup.
Keep unresolved liabilities across month boundaries.
Show accrued estimates, reservations, remaining allowance, expiry, cleanup failures and the reason a start waits in `crewmill status`.
Track model usage separately under existing account limits.

This limit controls admissions.
Delayed deletion, provider outages or price changes can still raise the invoice above the estimate.
Freeze creates on stale inventory, stale prices, missing expiry protection or overruns and alert the operator while cleanup continues.
Require a provider-enforced ceiling for an owner who needs an absolute invoice cap.

## Proof before enabling either pool

Run the [remote runtime proofs](remote-runtime.md#roadmap) on each backend with a real builder from claim through push and review.
On a fixed host run two sessions together, probe sibling files and sockets, inspect mounts and environment names, interrupt SSH mid-turn, restart the daemon and verify one delivery, correct usage and resume on the pinned image.
Rotate the image during a turn and exercise rollback.
In an approved disposable account fill fixed slots, race two starts against one reservation, lose the create response, break bootstrap and restart the controller during deletion.
Compare status with provider inventory and charges, verify idle removal and exercise expiry with the installation offline.
Require zero surviving resources and a recorded reason for every refused start before rollout.
