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
Generate a different bearer at each turn start.
Only the supervisor confirming a live assignment over a private runner channel may extend its server-side lease, for up to ten minutes from each confirmation.
The bearer stays fixed within the turn, so ten minutes bounds disconnected use and the turn deadline bounds a compromised live turn.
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
Give the trusted recorder its own private App and signing service.
Deny worker creation of reserved verdict syntax and all edits and deletions of recorder comments across REST, GraphQL and CLI aliases.
Bind edits to a recorded worker-owned comment ID and current claim.
Serialize the recorder's append-only stream per repository ID, PR, head and control.
Sign each action including its decision, unique increasing sequence, predecessor digest, key ID and GitHub comment ID after posting a pending marker.
Expose the signature in a separate signed checkpoint covering the complete ordered stream through that sequence.
Have the judge obtain a fresh checkpoint directly from the recorder over a fixed read-only endpoint with a one-use judge nonce, and read every comment page.
Verify exact App identity, IDs, bytes and contiguous signed sequence through the checkpoint.
A missing, edited, unverified, duplicate or extra verdict, stale checkpoint or unavailable recorder blocks the gate.
Use only the highest signed sequence, so removing a withdrawal or copying an earlier approval cannot restore approval.
Apply the same verification to fold-in land-as-is deferrals, fork-fixes issue links and product G6 approval labels.
Require a live lead delegation or verified owner decision for the first two and the assigned G6 receipt for the last.
Treat labels only as projections.
The Actions judge reads pinned role keys, App IDs and a finite legacy repository/PR/head inventory from the same protected main commit as its code.
Only exact inventoried heads use the old login rules, expiring on head change or drain.
Scope legacy processing to the original owner login and recorded comment IDs and digests, never worker posts.
Deny worker writes on those heads.

### Installation identities

Keep each job's signer off the guest network and issue one-repository tokens only for its operation, plus mandatory metadata read.
Use separate installations of distinct Apps with these ceilings.

- The recorder writes issues for comments and labels and reads pull requests to validate targets.
- The guard reads administration, environments, contents, pull requests and checks to verify rulesets, deployment restrictions and publisher identity.
- The dispatcher writes actions solely through a fixed review-gates workflow dispatch on protected main.
- Contract runs reads contents and pull requests and writes commit statuses for its own context.
- The merge job writes contents, pull requests and issues for approved landing and follow-up, reads checks, actions and statuses and requires a fresh guard result.
- The review publisher writes checks only, while release and emergency revert each require a separate owner-approved job profile before activation.
  Keep both disabled until their exact endpoints pass a least-rights rehearsal.

Verify each job against its real endpoints with its own grant and deny every cross-job write.
Never widen worker privileges to repair a failed job.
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
Give each installation-side CLI session a distinct unprivileged OS identity with isolated home, configuration, transcript, temporary files, processes and resume state.
Launch in an empty trusted directory with a pinned CLI and administrator settings.
Never mount the checkout there or discover instructions, Git settings, extensions, hooks, MCP servers or configuration from guest paths or tool replies.
Treat replies as data and mediate every tool into the guest.
Require verified denial of direct host tools on start and resume.

Allow in-guest Claude sign-in only for factory-initiated turns on an owner-allowlisted repository and host with verified trusted authors for every input commit, reviewed prompts, approved dependency digests and trusted data.
Bind admission to exact revisions and revoke it on input changes.
Deny forks, outside triggers, unverified contributions, review of adversarial patches and unknown provenance even inside a VM.
Route these to an eligible installation-side CLI with credential-free guest tools or refuse and request manual review.
If mediation is unavailable, block that work and retire unsupported lanes before final cutover.
For admitted turns deliver the approved subscription token at turn start only, remove temporary copies on exit and crash recovery and verify real start and resume against account limits.
Guest tools may steal that sign-in even in a VM.
Stop affected turns, revoke at the provider and require fresh sign-in on suspected exposure.

### Retirement and audit

1. Record desired deletion by installation, host, session, generation and immutable machine ID before stopping admissions.
   Revoke the grant, drain admitted operations to deadline, resolve uncertain pushes and freeze descendants.
2. Give a disposable unprivileged helper a read-only snapshot without network, credentials or host files.
   Never run host Git on guest paths.
   Inside the helper rebuild metadata in a fresh bare repository from bounded regular object files and validated refs, including detached HEAD.
   Ignore guest configuration, disable system and global configuration, hooks, monitors, filters, alternates, submodules and external transports, and run strict fsck before bundling.
   Compare against independently fetched upstream tips and verify the bundle in a second isolated clean clone.
   Save dirty tracked and untracked files through root-relative directory descriptors with O_NOFOLLOW at each component.
   Reject traversal, mount crossings, hard links, symlinks, special files and excess depth, file count or byte limits, and quarantine on any refusal.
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
Alert on sink outage and buffer durably for at most five minutes or 64 MiB, then stop new admissions and effects until caught up.
On startup compare the journal to the independent checkpoint and verify the tail before resuming.
Freeze mutations and alert the owner on truncation, divergence or an unverifiable checkpoint.
Never record tokens, bodies, raw arguments, environment or tool output.
Capture tool invocations at the runner boundary and label missing telemetry.
Arbitrary instructions inside a guest shell have no trustworthy per-command attribution.
Expose a redacted task timeline to the lead and restrict raw records to the owner.

### Policy and cutover

Make protected main the sole policy authority for the Actions judge with empty FACTORY_HOME, merge job and dashboard.
Retain review.policy and review.scriptReadMarkdown, gate unions, default floors, round limits and approval carry.
Inventory operating overrides and move required restrictions into protected main before enabling the policy.
Reject conflicting local reviewPolicy overrides at startup and config apply.
Version the effective snapshot, validate against the installed schema and record its digest with each decision.
Evaluate trusted base settings on complete paths including both sides of renames.
Reject partial reads and invalidate affected pending decisions on policy changes.
Before enabling this model remove .factory/project.yml from the settings exemption.
Bootstrap a no-bypass main ruleset requiring independent owner code review with stale approvals dismissed for project settings, CODEOWNERS itself, workflows, judge code, visual policy, key pins and legacy inventory.
Enforce G6 for those paths through a mandatory check using the previous protected snapshot even when a class specifies no gates.
Block weakening changes until the authenticated owner approves that exact head.
Route config apply changes to these fields through the same protected PR path and refuse direct writes.
Stop landing when the protection guard detects drift.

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
Load the required criteria, journeys, seeds, assertions, masks and comparator from pinned protected main in an external controller.
Require owner and G6 review of harness edits and apply them only after landing.
Run the proposed application alone in a disposable sandbox without credentials or outbound access.
Keep the driver and clean browser outside that sandbox on an isolated network with only the application reachable and no storage access.
Repeat for the base with independent state.
The controller measures the observations itself and asks an external signer to attest the immutable index.

Serve only re-encoded PNG and MP4 after MIME and magic-byte checks on a separate origin with Content-Security-Policy: sandbox and X-Content-Type-Options: nosniff.
Force raw logs to download and refuse HTML, SVG and script content.
Authorize every fetch against the viewer session and repository, and put only viewer routes in comments.
A new head requires new evidence.
Missing, expired or mismatched required artifacts block admission and require recapture.

Classify user-visible paths from trusted project policy with a reviewer escalation for missed surfaces.
Require classification on every head, default unknowns to review and record an explicit reason for exempt changes.
Capture base and head in separate clean environments with identical seeded data, browser, fonts, clock and viewports.
Show paired images, overlay and changed regions per journey, including mobile and failure states.
Retry an unstable baseline once and block persistent noise.
Require a human on the protected visual reviewer list, distinct from the author, submitting seat and contributors, to inspect and accept the exact head, baseline and index digest.
Authenticate with a fresh owner-enrolled passkey assertion over a single-use challenge including that tuple and decision.
Verify the assertion, enrolled identity, independence and current role against base policy in the judge.
Refuse unknown human attribution, missing journeys, stale decisions and unapproved masks.

The read-only Actions judge challenges a fixed attestation service with a fresh nonce.
That service checks every object digest and storage lease with private credentials and returns a signed statement binding nonce, repository, PR, head, base, index, harness and policy digests, visual decision, issuance and expiry within five minutes.
Verify against protected main keys, require the same decision receipt and reject missing objects, expiry, clock errors or service failure.
Lock objects against deletion through the lease and renew before expiry.
On storage fault, deletion request, revoked acceptance or missed renewal immediately dispatch a failing recheck and freeze landing until fresh proof exists.

Add a main push trigger that enumerates open and queued heads, supersedes success with pending and dispatches fresh judgement.
Also dispatch on verdict and artifact changes and schedule reconciliation before expiry.
Both judge and publisher independently reread current main and PR head and reject differences from the signed pair before success.
Make strict up-to-date protection mandatory and disable autonomous queue admission based solely on a green head check.
Require the merge job to serialize all base updates, including reverts, under one repository lock, verify the latest checkpoint and proof lease again and submit only the exact checked head.
For queued projects require a synchronous final admission check of that pair and lease while holding the lock through confirmed landing.
If the queue cannot enforce this, drain and disable that route before enabling proof and use guarded direct merge.
A failed refresh, lost lock or uncertain landing freezes further submissions until reconciled.
Keep the existing publisher as sole writer of Review gates.
Exercise an intentional change, a regression, an unchanged screen and a stale approval on disposable PRs.

## Register the review App

Offer reuse first and preserve the [existing publisher boundary](review-gates-check.md).
For a new registration, show the target account, repository and permissions before the owner submits a local browser form to GitHub's [manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest).
Request a private App with checks write and mandatory metadata read only, webhooks inactive, no events, device flow or user authorization on installation.
Bind single-use random state to the owner setup session and exact loopback redirect and check host, path and expiry.
Accept one bounded URL-safe code with no delimiters or escapes and exchange once within one hour at POST /app-manifests/{code}/conversions on the fixed GitHub API origin without redirects or Authorization.
Suppress request and response logs.
Check the returned owner ID, private visibility (public false), exact checks write and metadata read, empty events and inactive webhook before any persistence.
Where conversion omits a field, require authenticated owner inspection of the actual App settings through a trusted read or stop.
Erase the PEM and unused secrets on mismatch or exit.

Have the owner install on the selected repository and verify the installation's actual grant.
Before transferring any key verify active main rulesets with no bypass, protected publisher code, and an environment restricted to exactly main branches with no tags and can_admins_bypass false.
Refuse missing or unreadable protections and repeat the checks before switching.
For a first install use review-gates, for replacement use a distinct equally protected staging environment and a separate staged ID.
Encrypt the in-memory PEM with the target environment public key and use the [encrypted secrets API](https://docs.github.com/en/rest/actions/secrets#create-or-update-an-environment-secret) to set REVIEW_GATES_APP_KEY without shell arguments.
Scope REVIEW_GATES_APP_ID to that environment and verify the actual slug and ID.
Drain merges, test the staged publisher on isolated heads, switch the trusted workflow environment, project pins, queue source and required check source together under a landing freeze.
Read back all four before reopening.
On failure restore the old references and recheck with the untouched old environment, key, ID and installation.
Verify permissions, installation, protected environment and a real passing and failing check from the expected publisher before declaring success.
On timeout or partial setup report the completed steps, reuse verified state or rotate a lost key by hand, and retain the old publisher until a drained switch with a tested rollback.
Retire the old registration only after successful verification and owner confirmation.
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
  - key: protect-policy
    title: Protect review settings and reconcile the Actions judge with local policy
    role: platform
    size: M
    depends: [session-policy]
    acceptance:
      - Deny a settings-only key swap and local downgrade and demonstrate identical policy digests on main in Actions and the installation.
  - key: audit-view
    title: Journal authorized actions and refusals across restarts
    role: backend
    size: L
    depends: [session-policy]
    acceptance:
      - Reconcile a lost response and a missing checkpoint in scratch, show the redacted task timeline and refuse mutations on disk failure.
      - Stop immediately on local journal failure, enforce both sink limits and freeze on divergent checkpoints.
  - key: worker-app
    title: Provision repository scoped worker credentials
    role: platform
    size: L
    depends: [session-policy]
    acceptance:
      - Exercise read, write, expiry and revocation against an owner-approved disposable repository and prove the guest receives no GitHub credential.
  - key: job-grants
    title: Exercise separate installation identities for privileged jobs
    role: backend
    size: M
    depends: [worker-app]
    acceptance:
      - Verify guard reads, dispatch, contract status, recorder writes and landing with individual grants and reject cross-job writes and absent roles.
  - key: guest-host
    title: Isolate local turns and measure container and VM capacity
    role: platform
    size: M
    acceptance:
      - Publish Linux and Mac measurements from the placement matrix and demonstrate browser isolation, denied host access and subscription-only start and resume for each enabled adapter.
      - Deny guest credentials for fork and hostile review inputs and prove session histories and host configuration remain isolated on resume.
  - key: retire-guest
    title: Recover work and reconcile failed session deletions
    role: backend
    size: L
    depends: [guest-host, audit-view]
    acceptance:
      - Restore detached commits and dirty work from a real stopped guest and inject a failed delete, proving cleanup after restart and preservation of a sibling.
      - Reject poisoned Git configuration, alternate objects, symlink escapes and oversized archives without host execution or sibling reads.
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
    depends: [job-grants, protect-policy]
    acceptance:
      - Demonstrate correct routing for legacy and App drafts and refuse a copied verdict, edited approval and a wrong gate on the same bot account.
      - Block deletion of a withdrawal, replay after changes, forged deferrals, forged fork links and unsigned gate labels under separate recorder identity.
  - key: migrate-seats
    title: Rehearse and stage the switch to scoped sessions
    role: platform
    size: L
    depends: [relay-enforce, role-receipts, retire-guest, job-grants, protect-policy]
    acceptance:
      - Record a landing and rollback at each reversible stage, inventory job access and require owner authorization before retirement and a fresh scoped landing.
  - key: proof-store
    title: Bind private proof uploads to the current pull request
    role: backend
    size: L
    depends: [migrate-seats]
    acceptance:
      - Attach real output and media to a draft, verify trusted rerun and deny stale heads, unsafe files and unauthorized downloads.
      - Reject an expired or deleted artifact through the read-only judge and prevent active media and unauthenticated viewing.
  - key: visual-runner
    title: Capture reproducible before and after browser journeys
    role: platform
    size: L
    depends: [migrate-seats]
    acceptance:
      - Repeat a real browser journey at two widths and distinguish an intentional change, unstable baseline and missing capture.
      - Show that proposed journey, seed and mask edits cannot affect the trusted comparison.
  - key: proof-view
    title: Show proof and enforce visual decisions on every landing path
    role: backend
    size: L
    depends: [proof-store, visual-runner]
    acceptance:
      - Demonstrate the viewer and both merge modes on disposable changes including stale base, bypass attempt and independent acceptance.
      - Reject replayed passkey assertions and prevent a previously green queued head landing after a base push or lost proof lease.
  - key: review-manifest
    title: Register and verify the review publisher through setup
    role: platform
    size: L
    depends: [migrate-seats]
    acceptance:
      - With owner consent exercise creation and reuse, reject replay and excess permissions, recover partial installation and show both check outcomes with no secret in logs.
      - Assert zero key uploads for wrong owner, unexpected permissions or weak protection and restore the old publisher after a failed staged switch.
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
| Who can act | Install separate worker, recorder, guard, dispatch, contract and merge Apps on selected repositories, approve their rights and keep signing keys and emergency access private. |
| Where code and sign-ins may travel | Allow only reviewed inputs on owned Linux for guest sign-in, keep Codex local, authorize eligible Claude sign-in by hand and require a separate VM for each additional trust domain. |
| Who protects the rules | Appoint independent owners for settings and key changes, enable branch protection before uploading keys and suspend automatic landing wherever final checks cannot run. |
| What to save | Choose private storage and readers, keep audit records 90 days and proof 30 days after closure, review recovery holds weekly and keep unpublished work until handed off. |
| What counts as visual approval | Select journeys and independent reviewers, require acceptance for every visible difference and keep evidence private by default. |
| How to publish checks | Reuse a working review App, or confirm the manifest in GitHub, install it, protect the environment and select its check in the ruleset. |
| When to retire the login | Review the pilot landing and rollback, authorize any temporary return to legacy mode yourself and revoke the old grants only after the final rehearsal passes. |
