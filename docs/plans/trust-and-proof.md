# Wave 4 - Session isolation, recovery, proof and review App setup

The owner narrowed [the roadmap](factory-roadmap.md) in [issue 412](https://github.com/aminry/crewmill/issues/412).
Start the four tracks independently after approval.
Keep the current review policy, single owner, merge queue and check publisher.
No track requires a bot migration, a second human, a fresh rebuild on every base push or a new online authority for landing.

## What can go wrong

A dependency, patch, browser page or tool reply can run code, steal a sign-in, corrupt another checkout or leave processes behind.
A container shares a kernel and a VM still trusts its monitor and host.
The installation, its runner and approved images remain trusted.
Sessions still act on GitHub with the owner's login.
Even perfect guest isolation leaves the owner's GitHub rights available through permitted operations.
Keep the existing relay, branch policy and pre-push identity checks from #758, #762 and #770, including on recovery pushes.
Design restricted bot identities separately later with as few Apps as possible.

A crash can lose the only copy of a change.
A PR can supply misleading proof or trick a viewer into running code.
A setup callback can target the wrong account or expose a publisher key.
The following tests use disposable installations and selected test repositories with owner consent.

## Compare the four placements

### Session boundary

Build on [elastic hosts](elastic-hosts.md) and the private scratch directories of #625.
Give every builder, reviewer and lead its own private home, independent Git metadata, workspace, scratch, browser profile and process tree across turns.
Remove shared-root fallback in enforced mode and keep owner credentials outside the workspace.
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

Publish a reproducible trial table with OS, architecture, image digest, host RAM, CPU, raw samples and failures for all four combinations.
Use the same locked checkout, cold and populated dependency caches, a real browser test with its sandbox enabled and a nested image build and run.
Report delegated builds separately and mark unsupported combinations explicitly.
Include the shared machine start and memory once on Mac and count delegated resources in capacity.
Prefer one small VM per session if concurrent trials meet the existing pool's turn deadlines and required seat count.
Keep the container option for trusted workloads when VM capacity falls short.
Require owner selection before enabling a pool and roll back by draining it and restoring the previous placement setting.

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
If mediation is unavailable, block that placement.
For admitted turns deliver the approved subscription token at turn start only, remove temporary copies on exit and crash recovery and verify real start and resume against account limits.
Guest tools may steal that sign-in even in a VM.
Stop affected turns, revoke at the provider and require fresh sign-in on suspected exposure.

Keep placement disabled until a real subscription start, resume and crash cleanup pass for that provider on that driver.
Do not copy a local login into a guest to make a benchmark pass.

## Save before deletion

Retain the same guest between turns.
At final release, recycle or expiry, the installation owns this restartable sequence.

1. Record desired deletion by installation, host, session, generation and immutable machine ID before stopping admissions.
   Close the session channel, drain admitted operations to deadline, resolve uncertain pushes and freeze descendants.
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

Keep the deletion record until a fresh inventory confirms absence, including helper processes, network rules and volumes.
Use installation-owned labels and recorded IDs together, and never follow a guest-provided path for deletion.
Exercise a crash between each pair of steps and restore an unpushed commit plus a dirty file before enabling automatic retirement.

## Evidence on the pull request

The installation resolves the repository ID, PR number and full head SHA directly from GitHub.
Capture from a clean detached checkout of that commit in a disposable guest with no publisher credentials.
Record the actual base SHA at capture and run the same scenario there in a separate guest for before and after images.
Use project-selected commands, browser viewport, seed and fixtures.
Record command, exit status, scenario, capture time and revision beside each artifact.
Show failed tests and partial captures explicitly.
These are records of what ran and what the application displayed.
A malicious application can stage its own output.

Use a separate bounded artifact reader with the same path checks as recovery so capture can ship independently.
Redact test output, review screenshots for private data before sharing and use synthetic inputs.
Decode and re-encode images in an isolated helper with pixel limits.
Store PNGs and plain text downloads in existing access-controlled project storage with immutable keys by repository, PR, head and attempt.
Verify repository-reader access and deny anonymous access to private proof.
Use a separate origin with sandbox CSP, nosniff and attachment disposition for logs.
Keep secrets and temporary access URLs out of comments.
If storage is unavailable or visibility cannot be verified, report missing proof.
Expire artifacts after the project's retention period and show expired links as missing on reconciliation.

Publish a compact PR comment with the full head, base, test result, screenshots and paired links.
Escape untrusted text and allow only configured storage origins.
Update only the factory's recorded comment ID after checking its author and PR.
Ignore unrelated comments, even those that imitate the report.
Serialize updates per PR, reread the head before and after writing and reconcile on push, completion and retry.
Mark previous attempts stale and never count them for another SHA.
Base movement alone leaves the recorded comparison intact.

Default to informational reporting, including missing evidence.
A project may explicitly list required artifacts in protected main settings.
Only then have the existing merge job check its own completed capture records for the current head and artifact availability before admission, including direct landing.
A missing required pair or failed required test holds that PR with a retry reason.
Repeat after a head change using existing queue admission rules.
Use only installation records for this admission decision.
As with other local admission rules, a session using the owner login can bypass it by asking the queue directly.
Keep the existing queue audit and report this limitation when enabling the option.
Removing the opt-in restores ordinary admission.
Keep today's queue throughput and allow a single owner to run the entire flow without visual sign-off.

## Register the review App

Run the existing doctor and preserve the [existing publisher boundary](review-gates-check.md).
If the installed publisher passes the existing guard, source checks and live check probes, finish without registering, uploading or rotating anything.
For an unreadable or failing installation show the repair step and require explicit replacement approval.
Use [setup approvals](../notes/setup.md) for the exact account, repository, grants and settings changes before each privileged step.
Keep all manual steps available when guided setup fails.

For a new registration, show the target account, repository and permissions before the owner submits a local browser form to GitHub's [manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest).
Request a private App with checks write and mandatory metadata read only, webhooks inactive, no events, device flow or user authorization on installation.
Bind single-use random state to the owner setup session and exact loopback redirect and check host, path and expiry.
Accept one bounded URL-safe code with no delimiters or escapes and exchange once within one hour at POST /app-manifests/{code}/conversions on the fixed GitHub API origin without redirects or Authorization.
Suppress request and response logs.
Check the returned owner ID, private visibility (public false), exact checks write and metadata read, empty events and inactive webhook before any persistence.
Where conversion omits a field, require authenticated owner inspection of the actual App settings through a trusted read or stop.
Erase the PEM and unused secrets on mismatch or exit.

Have the owner install on the selected repository and verify the installation's actual grant.
Before transferring any new key verify active main rulesets with no bypass, protected publisher code, and an environment restricted to exactly main branches with no tags and can_admins_bypass false.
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

Protect .mergify.yml, scripts/ci/review-gates-publish.ts, review workflows, project settings, CODEOWNERS itself and any trusted proof or visual harness through the existing protected change process.
Include these paths in CODEOWNERS where used and verify coverage during setup.
Keep the existing single-owner review model and avoid any new requirement for a second approver or strict up-to-date branches.

## Work the lead can file after approval

The lead files only after the owner approves this exact revision.
Large tasks include host integration, destructive recovery testing or privileged setup.
Budget these separately from the historical median and reserve both physical hosts for trials.
Keep driver modules independent, with shared placement wiring in rollout and wizard wiring in setup.
Proof can use the existing isolated runner while VM work proceeds.

```crewmill-tasks
version: 1
wave: factory
epic: FAC
tasks:
  - key: guest-contract
    title: Bind each runner and private workspace to one session generation
    role: platform
    size: M
    acceptance:
      - Resume the same session and deny sibling scratch, sockets, host mounts and stale channels in a two-seat trial.
  - key: trial-kit
    title: Record comparable browser and build trials
    role: backend
    size: M
    acceptance:
      - Reproduce the workload, raw timing samples, peak memory, cache behavior and failure report on a disposable runner.
  - key: linux-vm
    title: Run a session in a disposable KVM guest
    role: platform
    size: L
    depends: [guest-contract]
    acceptance:
      - Boot, resume and remove a Linux guest with isolated networking and private overlays and reject missing acceleration.
  - key: mac-vm
    title: Run a session in a dedicated Linux guest on Mac
    role: platform
    size: L
    depends: [guest-contract]
    acceptance:
      - Boot, resume and remove a Mac-hosted guest and demonstrate denial of home sharing and sibling access.
  - key: containers
    title: Enforce private rootless sessions on Linux and Mac
    role: platform
    size: L
    depends: [guest-contract]
    acceptance:
      - Exercise two isolated seats on each host including the shared machine and deny engine sockets and shared writable dependencies.
  - key: save-work
    title: Restore unfinished work from an isolated snapshot
    role: backend
    size: L
    acceptance:
      - Recover detached and unpushed work, dirty files, logs and evidence from a stopped session and quarantine unsafe or incomplete exports.
      - Prove malicious Git configuration and path escapes cannot execute on the installation.
  - key: retire
    title: Reconcile session deletion after a crash
    role: platform
    size: L
    depends: [save-work, guest-contract]
    acceptance:
      - Inject crashes at every retirement step and show recovery before removal, verified release, safe sweeps and escalation for a stuck machine.
  - key: measure-linux
    title: Measure rootless and VM sessions on Linux
    role: platform
    size: L
    depends: [trial-kit, linux-vm, containers, retire]
    acceptance:
      - Publish real Linux samples and safe concurrent counts for both placements including browser and nested build trials and teardown.
  - key: measure-mac
    title: Measure shared and dedicated Linux guests on Mac
    role: platform
    size: L
    depends: [trial-kit, mac-vm, containers, retire]
    acceptance:
      - Publish real Mac samples and safe concurrent counts for both placements including browser and nested build trials and teardown.
  - key: placement
    title: Recommend a placement and enable eligible pools by owner choice
    role: platform
    size: L
    depends: [measure-linux, measure-mac]
    acceptance:
      - Compare all four results against capacity and deadlines and demonstrate drain and rollback.
      - Prove subscription admission, real start and resume, host tool isolation and crash credential cleanup or leave the lane disabled.
  - key: capture
    title: Capture test output and paired screenshots at fixed revisions
    role: backend
    size: L
    acceptance:
      - Run a real change and its base separately and record matching scenario inputs, failures, partial results and exact commits without publisher access.
  - key: proof-store
    title: Restrict access and expiry for proof files
    role: backend
    size: M
    acceptance:
      - Show a permitted download and denied anonymous read, unsafe file rejection, redaction, image conversion and expiry.
  - key: proof-comment
    title: Link the current evidence on the pull request
    role: backend
    size: M
    depends: [capture, proof-store]
    acceptance:
      - Show a real PR with tests and paired screenshots and reconcile a late result, missing file and spoofed comment after a push.
  - key: proof-option
    title: Let projects opt into required proof at admission
    role: backend
    size: M
    depends: [proof-comment]
    acceptance:
      - Prove missing proof allows default landing and holds only opted-in heads until retry on both admission paths.
      - Exercise consecutive queued heads with a moving base and unchanged queue rules.
  - key: reuse-app
    title: Detect a working review publisher before setup
    role: platform
    size: M
    acceptance:
      - Verify live success and failure sources on test heads and show reruns preserve the working installation and key.
  - key: manifest
    title: Validate the owner manifest callback and App grants
    role: backend
    size: L
    acceptance:
      - Exercise real private registration and reject replay, redirect, excess grants and owner mismatch before persistence with secret-free logs.
  - key: setup-app
    title: Guide protected installation and reversible publisher switching
    role: platform
    size: L
    depends: [reuse-app, manifest]
    acceptance:
      - Demonstrate recorded approvals, path protection, blocked unsafe uploads, encrypted setup and verified first publication on a test repository.
      - Interrupt a staged replacement and restore the original publisher and queue sources before reopening.
```

## For the owner

You still have one GitHub login with all its current rights, even inside a VM.
Keep your subscriptions and the current queue.
Approve this plan before the lead files work.

- Choose a small VM for each session if the Mac and Linux tests show enough seats at today's speed.
  Authorize trials on both machines and keep trusted work in containers where needed.
- Save unfinished work automatically before deleting a session.
  Ask the lead to recover any copy that failed verification.
- Start with screenshots, comparisons and test results linked from each PR.
  Turn on blocking only for projects that need it.
- Keep a working review App.
  If one is missing, confirm the account and permissions in GitHub and install it on the selected repository.
  Approve any replacement separately.
