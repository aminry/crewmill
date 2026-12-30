# Wave 4 - Session authority and proof

This proposal for [wave 4](factory-roadmap.md#wave-4-trust-and-proof) starts with the damage a single turn can do.
When a reviewer runs a patch that tries to push itself, read a sibling's files or publish a check, all three operations must fail.
A malicious patch can still influence that reviewer's judgement.
Keep independent gates, CI and the factory merge job.

## Who can act

Assume an attacker controls the checkout, tests, dependencies, issue text, tool arguments, guest processes and every byte they return.
Protect unpublished work, other repositories, the owner's accounts, subscription, budget, merge decisions and evidence.
Trust the installation supervisor, policy and credential services, protected default branch, host administrator, kernel and hypervisor, GitHub and the configured provider.
A compromised installation or vendor can defeat these controls.
A container escape exposes peers sharing its kernel.
A stolen turn grant can spend its remaining rights, and anyone with read access can copy source through an allowed channel.
Limit time, bytes, requests and spend, alert on denials and unusual volume, and stop and revoke a suspect placement.
A VM with the owner's GitHub login could still change everything the owner can.

### Two credentials and one decision per operation

Extend the [relay](../../scripts/factory/README.md#remote-hosts-hosts-in-installation-settingsjson) to local and remote turns.
Keep the random turn token, hash-only record and host socket binding.
Give each session generation a server-side lease, rotate its bearer every turn and expire it after at most ten minutes even during a long turn.
Only a supervisor confirming the same live assignment may renew over a private runner channel.
Invalidate on exit, cancellation, reassignment, drain for cutover or policy change.
Reject expired grants, operation IDs reused with different inputs, cross-host requests and stale generations before dispatch.
Serialize mutations by target, record an operation ID before sending and reconcile unknown outcomes against GitHub before any retry.

Use a separate private worker GitHub App installed on selected repositories.
A trusted signer mints a fresh [installation token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app) per session and permission subset for one repository ID, records expiry and revokes it at retirement.
GitHub's hour-long credential scopes repositories and permissions.
The relay enforces branch and task scope, keeping that credential in the installation's transport process.
Never place it in a checkout, remote URL, guest, command line, cache or log.
Run Git with a private credential helper, clean configuration and fixed upstream, and API calls with fixed origins and redirects disabled.
Fail closed on unknown installation, widened grant, refresh failure or missing rights.
Only the review publisher may write checks among factory Apps.

| Caller | Maximum worker rights beyond metadata read | Relay decision |
| --- | --- | --- |
| Reviewer | Contents, issues, pull requests, actions and checks read | Fetch assigned change and checks, submit one role's verdict through the trusted recorder. |
| Builder | Same reads plus contents, issues and pull requests write | Claim assigned work, update its draft, comment, request review and mark ready after fresh gates and CI. |
| Lead | Reads and explicitly delegated issue writes | Route work and decisions through typed commands, reserve approvals and configuration for authenticated owner actions. |
| Installation jobs | Separate identities per job | Keep merge, release, emergency revert, settings and check publication off all turn sockets. |

Start from relay/policy.ts and intersect each parsed form with live project, role, claim, issue, PR and head.
Resolve every REST target, GraphQL node, alias and nested command server-side, refusing unrecognized forms and cross-repository reads.
Use fixed templates for writes and neutralize bot commands in free text, including edited bodies.
Keep server-owned routing markers and reserved labels out of caller control.
Check out trusted command code separately and treat uploaded files only as bounded data.
Replace owner-login comparisons for PR ownership, requests and verdicts with verified App IDs plus a trusted role/session receipt bound to repository, PR, head, gate and payload digest.
A shared bot login alone proves no role.
Have the judge verify signed receipts with a pinned public key and reject copied, edited, withdrawn or superseded verdicts.
Keep old reviews valid only for explicitly inventoried pre-cutover heads under the old rules.
Test every workflow triggered by a bot push or draft for accidental privilege escalation.
Run proposed code with read-only job permissions on disposable runners, isolate protected environments and reject any project where untrusted jobs can reach signing keys or privileged runners.

Keep pre-receive's single workspace branch or held same-repository PR branch, base and delete refusals, quarantine author and committer checks and exact upstream lease.
Bind one permitted branch per grant, recheck the claim and previous tip under lock just before transfer and rotate on approved reassignment.
Preserve the project Git identity checks of #758, #762 and #770 across relay, local recovery, recycle and revert.
Identity checks prevent accidental attribution, while the relay authorizes the push.
Reject workflow edits lacking a separately authorized trusted path.
On ambiguous transfer read upstream before retrying.

### Session boundary

Build on [elastic hosts](elastic-hosts.md) and the private scratch directories of #625.
Give every builder, reviewer and lead its own private home, independent Git metadata, workspace, scratch, browser profile and process tree across turns.
Remove shared-root fallback in enforced mode.
Exchange only named files through bounded, symlink-safe copies and a session socket.
Deny host mounts, engine sockets, owner browser, SSH agent, cloud metadata, sibling networks and ambient GitHub or provider configuration.
Apply the container host's capability drops, seccomp, user namespaces, resource limits and default-deny egress with per-provider destinations and relay access.
Apply the same relay policy inside every VM.

| Placement | Isolation and startup | Memory and density | Browser, nested builds and dependencies |
| --- | --- | --- | --- |
| Linux rootless Podman | Shared host kernel, start namespaces from a pinned local image. | Share image pages and charge incremental cgroup memory, expected highest density. | Run sandboxed Chromium with bounded shared memory, send image builds to a disposable isolated worker, mount verified read-only dependency layers with private writes. |
| Linux microVM | Separate guest kernel per session on KVM, boot a minimal image and wait for the runner. | Reserve guest RAM plus monitor overhead, expect fewer seats and slower cold starts. | Include browser libraries and a guest-only rootless engine for nested containers, clone a sealed dependency disk per guest. |
| macOS rootless Podman | [Podman machine](https://docs.podman.io/en/stable/markdown/podman-machine-init.1.html) boots Linux once, then sessions share that kernel. | Deduct the shared VM baseline and cap seats by both guest and Mac headroom. | Linux browser and cache rules apply inside the machine, disable automatic home sharing and delegate nested builds. |
| macOS per-session VM | Boot a minimal Linux guest per seat with Virtualization.framework on supported hardware, measure separately from KVM. | Charge each guest and monitor against unified memory, expect lower density than a warm shared machine. | Use native architecture browser images, a guest engine for containers and private disk overlays, route native Apple tests to trusted CI. |

Start with rootless Linux for trusted work and dedicated VMs for separate trust domains.
Add a VM driver beside the container host behind the same runner lifecycle, with a per-guest relay channel bound to the recorded machine identity.
Refuse placement when isolation or hardware acceleration is unavailable.
Avoid promising a host count from an idle process sample.
On each supported host measure cold image pull separately, then p50 and p95 dispatch to first tool for cold boot, warm start and resume over 20 trials each.
Record peak incremental resident MiB through install, browser capture and nested build, swap, teardown time and cache hits.
For example, with 16 GiB free after reserves and a measured 2 GiB per busy container or 4 GiB per VM including overhead, the memory ceilings would be eight or four sessions.
Treat these as planning examples.
Use the minimum of memory, CPU, disk, provider and configured turn limits, reduce until concurrent trials pass without sustained swap or timeouts, and publish counts and hardware before enabling each pool.
Never promote guest-written caches directly into trusted layers.

Follow [subscription access](elastic-hosts.md#subscription-access) including #662.
Use existing CLI sign-ins only, with no provider API key or billing fallback.
Keep Codex on the installation under the existing public-repository restriction.
For local isolation run the signed-in CLI under a dedicated account on the installation with all tools mediated into the guest.
Require a verified way to disable direct shell, file, browser, extension and MCP access outside that boundary, including resume, before admitting that adapter.
If unavailable, keep that lane explicitly legacy during migration and block final cutover until supported or retired.
For eligible trusted Claude turns deliver the approved subscription token at turn start only, erase temporary copies on exit and crash recovery, and test real start and resume against account limits.
Guest tools may steal that sign-in even in a VM.
Stop affected turns, revoke at the provider and require fresh sign-in on suspected exposure.

### Retirement and audit

1. Record desired deletion by installation, host, session, generation and immutable machine ID before stopping admissions.
   Revoke the grant, drain admitted operations to deadline, resolve uncertain pushes and freeze descendants.
2. Compare local refs with upstream, verify a recoverable bundle including unpushed and detached commits in a clean clone, and save dirty tracked and untracked work separately when needed.
   Export redacted logs, usage, handover and evidence with hashes to private installation storage.
   Exclude auth files and treat recovered content as untrusted.
   Quarantine incomplete exports with networking disabled and alert the lead for recovery.
3. Kill the entire process group and remove the container or VM, writable disks, checkout, sockets and temporary credentials.
   Verify absence before releasing capacity.
   Reconcile recorded intents against engine and cloud inventories at startup and every five minutes, retry owned leftovers by exact identity and page the lead after two failures.
   Quarantine unknown ownership for inspection.
4. Sweep unused images and bounded caches separately, expire recovered work only after confirmed handoff, and delete a remote branch only after landing, absence of other claims and a matching tip lease.

Extend relay.log with a durable installation journal for every mediated request, refusal, lifecycle transition, policy edit, credential issuance, proof and privileged job action.
Record UTC, sequence, actor, role, generation, target, policy digest, operation ID, sanitized action, before and after refs, result and duration.
Journal intent before effects, append completion or unknown after, and reconcile gaps on restart.
Fail closed on journal failure while preserving emergency stop and a separate alarm.
Forward chained records to a restricted append-only sink with independently stored checkpoints.
Never record tokens, bodies, raw arguments, environment or tool output.
Capture tool invocations at the runner boundary and label missing telemetry.
Arbitrary instructions inside a guest shell have no trustworthy per-command attribution.
Expose a redacted task timeline to the lead and restrict raw records to the owner.

### Policy and cutover

Use the existing `review.policy` and `review.scriptReadMarkdown` in protected project settings, including operating overrides, gate unions, default floors, round limits and approval carry.
Version the effective snapshot, validate against the installed schema and record its digest with each decision.
Evaluate trusted base settings on complete paths including both sides of renames.
Reject partial reads and invalidate affected pending decisions on policy changes.
Require verified owner approval for weakening policy and reconcile the judge, merge job and dashboard to the same snapshot.

| Stage | Working state and exit test | Recovery |
| --- | --- | --- |
| Observe | Keep current login, replay sanitized real requests through shadow policy and reconcile audit counts. | Disable shadow evaluation. |
| Canary | On a scratch installation exercise one complete builder and reviewer pair with the worker App and sandbox, including lost replies and resume. | Drain and revoke canary grants, restore prior routing and recover work. |
| Expand | Opt in one project and role at a time, pin existing assignments to one mode and inventory every remaining owner credential consumer including jobs and browser sessions. | Freeze admissions, export work and restart through the prior explicit profile after owner approval. |
| Rehearse removal | Move lead and jobs to dedicated grants, drain old heads, disable legacy launch and rehearse a full landing and recovery with owner credentials inaccessible. | Restore the sealed previous profile and assignment map with owner approval. |
| Retire | After owner sign-off revoke legacy GitHub grants, remove shared credential paths and legacy dispatch, verify denial from every seat and complete a fresh landing. | Recover forward with replacement scoped grants and the owner-only emergency procedure. |

Never downgrade a refused turn automatically.
Legacy sessions with owner access can still undermine a mixed installation, so claim enforcement only after retirement.

## Proof on the pull request

At draft creation record each criterion, real input, expected observation and capture method.
Publish a stable PR comment linking an immutable index by repository ID, PR, full head and attempt.
Each entry names the criterion, command or interaction, environment, input revision, outcome, MIME type, size, content digest and authenticated artifact link.
Collect test output, screenshots and recordings through a bounded relay upload to private storage.
Reject path traversal, oversized or active content and secret matches, strip metadata and require human inspection before public release.
Treat builder output as a claim.
Have an isolated trusted runner repeat required observations without write credentials, sign the index outside the guest and render links through an access-checked viewer.
A new head requires new evidence.
Missing, expired or mismatched required artifacts block admission and require recapture.

Classify user-visible paths from trusted project policy with a reviewer escalation for missed surfaces.
Require classification on every head, default unknowns to review and record an explicit reason for exempt changes.
Capture base and head in separate clean environments with identical seeded data, browser, fonts, clock and viewports.
Show paired images, overlay and changed regions per journey, including mobile and failure states.
Retry an unstable baseline once and block persistent noise.
Require a designated independent reviewer to accept intended differences against the exact head, baseline and index digest.
Reject self-approval, missing journeys, stale decisions and unapproved masks.
Let the existing judge and direct merge path consume the same result, recomputing on base movement and checking freshness at queue admission and publication.
Keep the existing publisher as sole writer of Review gates.
Exercise an intentional change, a regression, an unchanged screen and a stale approval on disposable PRs.

## Register the review App

Offer reuse first and preserve the [existing publisher boundary](review-gates-check.md).
For a new registration, show the target account, repository and permissions before the owner submits a local browser form to GitHub's [manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest).
Request a private App with checks write and mandatory metadata read only, webhooks inactive, no events, device flow or user authorization on installation.
Bind a single-use random state to the owner setup session and exact loopback redirect, check host, path and expiry and exchange the code once server-side at POST /app-manifests/{code}/conversions within the one-hour window.
Suppress request and response logging, discard unused secrets and keep the PEM in memory only through transfer to the main-only review-gates environment as REVIEW_GATES_APP_KEY.
Set REVIEW_GATES_APP_ID from the verified registration and pin the actual slug and App ID in trusted configuration and required check source.
The owner installs on the selected repository and confirms the ruleset.
Verify permissions, installation, protected environment and a real passing and failing check from the expected publisher before declaring success.
On timeout or partial setup report the completed steps, reuse verified state or rotate a lost key by hand, and retain the old publisher until a drained switch with a tested rollback.
Never create another App on retry without explicit owner action.

## Work after owner approval

All ten [wave 3 tasks](dashboard-wave-three.md) have landed.
Serialize any backport of setup-answers or setup-wizard with review-manifest, task-state or room with audit-view and proof-view, and chat-runtime with guest-host.
Use separate modules for the parallel tasks below and leave shared wiring to their dependents.
The lead files these only after owner approval.

```crewmill-tasks
version: 1
wave: factory
epic: FAC
tasks:
  - key: session-policy
    title: Define session grants and protected policy snapshots
    role: backend
    size: M
    acceptance:
      - Replay real relay decisions in shadow mode and reject cross-project targets, changed roles, expired grants and stale policy without changing dispatch.
  - key: audit-view
    title: Journal authorized actions and refusals across restarts
    role: backend
    size: L
    depends: [session-policy]
    acceptance:
      - Reconcile a lost response and a missing checkpoint in scratch, show the redacted task timeline and refuse mutations on disk failure.
  - key: worker-app
    title: Provision repository scoped worker credentials
    role: platform
    size: L
    depends: [session-policy]
    acceptance:
      - Exercise read, write, expiry and revocation against an owner-approved disposable repository and prove the guest receives no GitHub credential.
  - key: guest-host
    title: Isolate local turns and measure container and VM capacity
    role: platform
    size: M
    acceptance:
      - Publish Linux and Mac measurements from the placement matrix and demonstrate browser isolation, denied host access and subscription-only start and resume for each enabled adapter.
  - key: retire-guest
    title: Recover work and reconcile failed session deletions
    role: backend
    size: L
    depends: [guest-host, audit-view]
    acceptance:
      - Restore detached commits and dirty work from a real stopped guest and inject a failed delete, proving cleanup after restart and preservation of a sibling.
  - key: relay-enforce
    title: Enforce grants at command dispatch and upstream push
    role: backend
    size: L
    depends: [worker-app, audit-view]
    acceptance:
      - Run a claimed draft through the relay, refuse sibling refs, stale leases, spoofed identities and forbidden command forms and resolve an interrupted push.
  - key: role-receipts
    title: Verify bot ownership and gate receipts in the judge
    role: backend
    size: L
    depends: [worker-app]
    acceptance:
      - Demonstrate correct routing for legacy and App drafts and refuse a copied verdict, edited approval and a wrong gate on the same bot account.
  - key: migrate-seats
    title: Rehearse and stage the switch to scoped sessions
    role: platform
    size: L
    depends: [relay-enforce, role-receipts, retire-guest]
    acceptance:
      - Record a landing and rollback at each reversible stage, inventory job access and require owner authorization before retirement and a fresh scoped landing.
  - key: proof-store
    title: Bind private proof uploads to the current pull request
    role: backend
    size: L
    depends: [migrate-seats]
    acceptance:
      - Attach real output and media to a draft, verify trusted rerun and deny stale heads, unsafe files and unauthorized downloads.
  - key: visual-runner
    title: Capture reproducible before and after browser journeys
    role: platform
    size: L
    depends: [migrate-seats]
    acceptance:
      - Repeat a real browser journey at two widths and distinguish an intentional change, unstable baseline and missing capture.
  - key: proof-view
    title: Show proof and enforce visual decisions on every landing path
    role: backend
    size: L
    depends: [proof-store, visual-runner]
    acceptance:
      - Demonstrate the viewer and both merge modes on disposable changes including stale base, bypass attempt and independent acceptance.
  - key: review-manifest
    title: Register and verify the review publisher through setup
    role: platform
    size: L
    depends: [migrate-seats]
    acceptance:
      - With owner consent exercise creation and reuse, reject replay and excess permissions, recover partial installation and show both check outcomes with no secret in logs.
```

## For the owner

Builders and reviewers will appear under a bot account.
You can trace a change to a seat and see its proof on the pull request.
You keep your subscriptions and may need to sign in again.
A provider that cannot run safely may have fewer available seats.
You still control which repositories participate and when to remove your old login.

| Choice for you | Recommendation and manual action |
| --- | --- |
| Scope and spend | Approve this plan before the lead files work, choose a disposable pilot repository and set a host and subscription ceiling before expansion. |
| Who can act | Create and install a separate worker App on selected repositories, secure the signing keys, approve the role matrix and keep emergency access yourself. |
| Where code and sign-ins may travel | Start on owned Linux with trusted inputs, keep Codex local, authorize eligible Claude sign-in by hand and require a separate VM for each additional trust domain. |
| What to save | Choose private storage and readers, keep audit records 90 days and proof 30 days after closure, review recovery holds weekly and keep unpublished work until handed off. |
| What counts as visual approval | Select journeys and independent reviewers, require acceptance for every visible difference and keep evidence private by default. |
| How to publish checks | Reuse a working review App, or confirm the manifest in GitHub, install it, protect the environment and select its check in the ruleset. |
| When to retire the login | Review the pilot landing and rollback, authorize any temporary return to legacy mode yourself and revoke the old grants only after the final rehearsal passes. |
