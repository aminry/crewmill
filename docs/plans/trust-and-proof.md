# Wave 4 - Measure session isolation, recover work and show proof

The [owner's decision on issue 412](https://github.com/aminry/crewmill/issues/412) narrows [the roadmap](factory-roadmap.md).
Start measurements, cleanup, proof and guided review App setup in parallel.
Keep one owner, the existing queue and today's landing rules.

## What isolation buys

A hostile dependency, patch or browser page can steal a sign-in, damage a sibling session or leave a process behind.
Containers share a kernel and separate VMs still trust the host.
Sessions still act with the owner's GitHub login and can exercise its rights through allowed operations.
Keep the relay, branch restrictions and push identity checks (#758, #762 and #770).
Limited bot rights belong in a later design with as few Apps as possible.

Keep host mounts, engine sockets, sibling workspaces and ambient credentials out of sessions and restrict egress to the relay and approved provider endpoints.
Keep the [subscription rules](elastic-hosts.md#subscription-access) on every placement.
Keep Codex on the installation with the existing public repository limit.
Only admit Claude in a guest for approved hosts and repositories with verified trusted revisions, prompts, dependencies and data on factory-initiated turns.
Exclude forks, outside triggers, unverified inputs and hostile review patches even in a VM.
Guest tools can steal the sign-in.
Supply the host-held setup token only to Claude for the turn, clear it on exit or crash and revoke on suspected exposure.
Require real subscription start and resume before enabling placement.
Use no provider API keys.

## Measure before building a driver

Use throwaway scripts, disposable images and synthetic work in scratch with no production mounts or credentials.
Disable the default Podman machine home mount and verify the Mac guest cannot read the owner's home.
Strip hostnames, usernames, paths, network addresses, private network names and project identifiers from every report and sample before sharing.
Run these pairs on real hardware and publish sanitized measurements.

| Host | Shared kernel option | One VM per session |
| --- | --- | --- |
| Linux | Rootless Podman shares the Linux host kernel. | Boot a small Linux guest using Firecracker on KVM. |
| Apple silicon Mac | Rootless Podman containers share one Podman machine Linux kernel. | Apple's [container](https://github.com/apple/container/blob/main/docs/technical-overview.md) starts a lightweight Linux VM per container, so give each session one container. |

Use [macOS 26 or later](https://github.com/apple/container#requirements) for the Apple trial.
Record hardware, OS, tool versions and image digests.
Compare the same locked checkout with a cold and warm dependency cache, verified read-only layers and private writes.
Time image download separately and report median and p95 time to first command over 20 cold starts and 20 warm launches.
Measure idle and peak incremental host memory including monitors, count the shared machine baseline once and record teardown time.
Run sandboxed Chromium and a nested rootless image build and run without a host engine socket.
Record failures and any need for an external builder.
Increase concurrent sessions within host reserves until deadlines, swap or resource limits constrain them.
Publish the last sustainable count and compare it with the existing seat demand on each host.

**Decision after both trials.**
Prefer a VM per session where it meets today's deadlines and seat demand.
The owner chooses from measured results once both independent reports are available.
Only then does the lead file a separate driver task for the selected placement behind the [container host's runner lifecycle](elastic-hosts.md#where-a-session-lives).
Reuse the existing driver where it wins.
The trial issues end with results even if a candidate fails.

## Recover before removing a session

Extend today's container host and private scratch independently of any VM work.
Keep the session alive across turns.
Replace guest tmpfs for durable scratch with a verified host-backed private directory for each session and refuse shared-root fallback.
Before export or deletion require markedSession and the recorded installation, host, session, generation and container ID to agree.
Never delete the scratch root.
Persist the retirement request, stop new turns, drain admitted pushes to deadline, invalidate the relay grant even after a timeout and freeze descendants.
Reconcile uncertain pushes before removal.
Keep host Git off guest paths.
In a disposable offline helper rebuild objects and refs including detached HEAD from a read-only snapshot with fresh configuration and no hooks, filters, alternates, submodules, fsmonitor or external transports.
Run strict git fsck before bundling and before importing from a fresh verification clone.
Archive dirty and untracked files through root-relative descriptors, rejecting traversal, links including multiple hard links, mount crossings, special files and excessive depth, count or bytes.
Treat every recovered file as untrusted.
Preserve redacted logs, handover and evidence in private installation storage and exclude credentials.
On any refusal or incomplete export isolate the stopped workspace and alert the lead before deletion.

After verified recovery remove the process tree, container, checkout, private scratch, volumes, sockets and temporary credentials.
Confirm absence before releasing capacity.
At restart and every five minutes match recorded identities against the host inventory, retry owned leftovers and alert on ambiguous ownership or repeated failure.
Sweep unused images and caches separately and remove remote branches only after landing with a matching tip and no other claim.
Retain recovery copies until confirmed handoff.

## Proof beside the change

Pin the harness to protected main and use separate ephemeral read-only jobs without secrets, comment rights or private storage writes.
Run the exact protected base alone in one job and the untrusted PR head in another with identical scenarios, viewport and fixtures.
Keep caches and workspaces independent.
Transfer only bounded outputs to an isolated sanitizer and give storage writes exclusively to the trusted upload step.
Record both SHAs, command, exit status and attempt.
Redact test output and check images for sensitive content before release.
Treat all files as untrusted and limit file size, reject links and serve only sanitized PNGs and plain text downloads.

| Existing destination | What readers get | Cost and limit |
| --- | --- | --- |
| [GitHub Actions artifacts](https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-workflow-runs/downloading-workflow-artifacts) | Link to the exact run and named artifact for signed-in repository readers. | Downloads cost a click and use Actions storage. Links expire with retention or deletion. |
| Project's existing private artifact host | Direct paired downloads where repository access is enforced. | The project maintains access checks, isolated viewing, storage and expiry. |

Run the publisher from protected main via workflow_run without fetching or executing PR code.
Use GitHub's API to bind the expected workflow, repository ID, PR, base, head, attempt, conclusion and artifact inventory and reject missing or ambiguous matches.
Give github-actions[bot] only Actions and PR read access plus issues write for comments.
Refuse a match with factory.reviewerLogin and never use the owner's login or the review App key.
Update only the recorded bot comment on that PR.
Build links from fixed GitHub or configured private origins and immutable numeric IDs.
Render fixed labels and validated scalars only, excluding verdict headers, HTML comments, mentions and queue commands from all supplied text.
Serialize updates and recheck the head after writing so a late run cannot replace current results.
A hostile page can fake a screenshot.
Show test failures, missing or expired artifacts and stale comparisons on reconciliation.
If neither destination is available, show missing evidence.
Queue admission stays independent of proof, even when storage fails.
Optional blocking for missing proof belongs to later work.

## Guide first installation

Run doctor first and reuse a working [review publisher](review-gates-check.md) after verifying its installation, pins and live passing and failing check sources on disposable heads.
Leave replacement and repair to the manual procedure.
For a missing App obtain [owner approval](../notes/setup.md) of the account, repository, permissions and settings changes.
Check protections before registration and again immediately before upload.
Require a main ruleset without bypass and a review-gates environment limited to main with tags and administrator bypass disabled.
Check main's effective review.policy for full G6 risk coverage without settings exemptions or delta shortcuts on .factory/project.yml, .mergify.yml, scripts/ci/review-gates-publish.ts, workflows, CODEOWNERS itself and trusted proof harnesses.
On gaps list each path and point to manual policy repair, leaving policy untouched.
Require CODEOWNERS approval only where already enabled with multiple people.
One owner needs no CODEOWNERS approval.
[Require a security review for changes to the review policy and the gate's own settings](https://github.com/aminry/crewmill/issues/828) must land here before first-app.

Guide the owner through GitHub's [manifest form](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest).
Set request_oauth_on_install false, callback_urls empty and device flow off and verify all three in the registered App.
Request no user authorization during installation.
Bind a single-use expiring state to the owner session and exact loopback callback.
Exchange one bounded URL-safe code within an hour at the fixed GitHub conversion endpoint without redirects, logging or ambient authorization.
Discard client_secret and webhook_secret immediately.
Leave the single generated client secret unused in GitHub and stop if the owner sees a second or unknown secret.
Keep pem in memory only and exclude all three secrets from logs, disk and setup-state.json.
Verify owner ID, private visibility, checks write and metadata read only, inactive webhook and empty events.
After installation require repository_selection equal to selected, total_count equal to one and the exact approved numeric repository ID.
Stop on unreadable settings or mismatch and clear secrets.
Encrypt REVIEW_GATES_APP_KEY in memory with the environment public key and upload it through the environment secrets API.
Set REVIEW_GATES_APP_ID as the environment variable.
Never expose the PEM in arguments or logs.
Read back workflow, project, queue and required check source and repeat live probes before enabling landing.
Record only nonsecret progress and clear key material on every exit.
If registration succeeded but the environment key is missing, stop for manual generation and upload or removal of the unused App.
Never repeat registration automatically.
After upload verify the environment secret exists and resume remaining checks without replacing it.
Keep the queue and single-owner rules.
## Filing plan

The lead files these eight tasks after owner approval of this head.
The trials need access to real machines, while recovery and setup need disposable installations.
Keep independent changes in separate modules.

```crewmill-tasks
version: 1
wave: factory
epic: FAC
tasks:
  - key: linux-trial
    title: Measure rootless Podman and Firecracker on scratch Linux
    role: platform
    size: M
    acceptance:
      - Inspect every report and sample for host, user, path, network and project identifiers before release.
      - Publish sanitized Linux samples, startup percentiles, memory, density, browser and nested build outcomes, cache and teardown results with disposable tools.
  - key: mac-trial
    title: Compare Podman machine and Apple container on a scratch Mac
    role: platform
    size: M
    acceptance:
      - Verify home sharing is disabled and every published sample omits host, user, path, network and project identifiers.
      - Publish sanitized Mac samples including shared baseline and per-container VM cost and browser and nested build outcomes.
  - key: save-work
    title: Recover unfinished work from the current container host
    role: backend
    size: L
    acceptance:
      - Prove scratch survives a crash, reject shared fallback, malicious Git metadata and unsafe archives and run strict object checks before import.
      - Restore detached and unpushed commits, dirty files, logs and proof from private scratch and the stopped container and quarantine unsafe exports.
  - key: retire
    title: Finish container and scratch removal after crashes
    role: platform
    size: L
    depends: [save-work]
    acceptance:
      - Reject sibling markers and stale generations and prove the drained relay grant fails before removal.
      - Kill the runner between retirement steps and show recovery, removal, safe external sweeps and detection of a stuck or unknown container.
  - key: capture
    title: Capture test output and paired screenshots at fixed revisions
    role: backend
    size: L
    acceptance:
      - Try a hostile head that changes the harness and verify a clean protected base and denial of write credentials in both jobs.
      - Show two clean runs of a real scenario with matching inputs, exact revisions and explicit failures without publisher credentials in the app.
  - key: proof-links
    title: Store and link evidence using project facilities
    role: backend
    size: L
    depends: [capture]
    acceptance:
      - Inject verdicts, commands and forged links and show only API-bound links and fixed text from the separate workflow bot.
      - Link sanitized output and images on a real PR, exercise private access, expiry, late completion and missing storage and demonstrate unchanged queue admission.
  - key: reuse-app
    title: Check the existing publisher before offering registration
    role: platform
    size: M
    acceptance:
      - Verify real passing and failing sources, preserve a working App and route broken installations to manual repair.
  - key: first-app
    title: Guide first registration and installation from a manifest
    role: platform
    size: L
    depends: [reuse-app]
    acceptance:
      - Verify exact repository selection, disabled OAuth, discard of the local copy and refusal of extra client secrets and distinct recovery before and after upload without disk secrets.
      - Name every missing full G6 path before registration without changing policy and reject protection drift before upload.
      - Complete a first install on a test repository and verify the check source and protected paths with one owner.
      - Refuse replay, owner mismatch, excess grants and unsafe uploads and resume safely after interruption without logging secrets.
```

## For the owner

First you get measurements on your Mac and Linux host, recovery for today's sessions, evidence on PRs and help setting up the review App.
You still use your GitHub login with its full rights.
The three medium and five large tasks use your subscriptions.
Comparable large tasks recently cost about $14 to $20 each at list price, or $70 to $100 for the five alone, plus the trials and reuse check.
A new driver costs extra after you choose.

- **Placement.** Lend both machines for trials, then choose one small VM per session if it fits the current workload.
  Separate kernels may cost memory and seats, while shared containers give up that isolation.
- **Cleanup.** Save work automatically before deletion.
  This uses private disk space and a failed save holds a seat until recovery.
- **Proof.** Start with Actions downloads where available and accept an extra click and expiring links.
  Use an existing private host for longer access if you can maintain it.
  Missing images never delay landing.
- **Review App.** Keep a working one at no setup cost.
  If missing, approve the permissions and select the repository in GitHub once.
  Replacing a working App stays manual.
