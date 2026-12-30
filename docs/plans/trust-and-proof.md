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
Run these pairs on real hardware and publish the raw results.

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
On retirement persist a deletion request keyed by installation, host, session, generation and container ID, stop new turns, drain pushes and freeze processes.
Use a disposable offline helper on a read-only snapshot to rebuild validated Git objects and refs including detached HEAD, with guest configuration, hooks and filters disabled.
Verify unpushed commits in a fresh isolated clone and restore dirty and untracked files from a bounded archive.
Read regular files through root-relative descriptors without following links or crossing mounts.
Preserve redacted logs, handover and evidence in private installation storage and exclude credentials.
On incomplete export isolate the stopped workspace and alert the lead before deletion.

After verified recovery remove the process tree, container, checkout, private scratch, volumes, sockets and temporary credentials.
Confirm absence before releasing capacity.
At restart and every five minutes match recorded identities against the host inventory, retry owned leftovers and alert on ambiguous ownership or repeated failure.
Sweep unused images and caches separately and remove remote branches only after landing with a matching tip and no other claim.
Retain recovery copies until confirmed handoff.

## Proof beside the change

Use an existing isolated project job on a clean checkout of the exact PR head with no publishing credentials in the application.
Record repository, PR, full head and base SHAs, command, exit status and attempt.
Capture screenshots for the same scenario, viewport and synthetic inputs on base and head in separate clean runs.
Redact test output and check images for sensitive content before release.
Treat all files as untrusted and limit file size, reject links and serve only sanitized PNGs and plain text downloads.

| Existing destination | What readers get | Cost and limit |
| --- | --- | --- |
| [GitHub Actions artifacts](https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-workflow-runs/downloading-workflow-artifacts) | Link to the exact run and named artifact for signed-in repository readers. | Downloads cost a click and use Actions storage. Links expire with retention or deletion. |
| Project's existing private artifact host | Direct paired links or previews where repository access is enforced. | The project maintains access checks, isolated viewing, storage and expiry. |

Use immutable attempt paths and stable links without embedded credentials.
The trusted publisher updates its recorded comment ID after checking author, PR and current head.
Ignore lookalike comments and escape project text.
Serialize updates and recheck the head after writing so a late run cannot replace current results.
Use the job result and artifact inventory for the reported attempt and treat screenshots as illustrations a hostile page could fake.
Show test failures, missing or expired artifacts and stale comparisons on reconciliation.
If neither destination is available, show missing evidence.
Queue admission stays independent of proof, even when storage fails.
Optional blocking for missing proof belongs to later work.

## Guide first installation

Run doctor first and reuse a working [review publisher](review-gates-check.md) after verifying its installation, pins and live passing and failing check sources on disposable heads.
Leave replacement and repair to the manual procedure.
For a missing App obtain [owner approval](../notes/setup.md) of the account, repository, permissions and settings changes.
Guide the owner through GitHub's [manifest form](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest) and selected repository installation.
Bind a single-use expiring state to the owner session and exact loopback callback.
Exchange one bounded URL-safe code within an hour at the fixed GitHub conversion endpoint without redirects, logging or ambient authorization.
Verify owner ID, private visibility, checks write and metadata read only, inactive webhook, empty events and actual installation scope before saving anything.
Stop on unreadable settings or mismatch and discard secrets.

Before key upload verify the existing main ruleset without bypass and a main-only review-gates environment excluding tags and administrator bypass.
Include .mergify.yml, publisher, workflows, project pins, CODEOWNERS itself and trusted proof harnesses in protected paths and CODEOWNERS where used.
Encrypt REVIEW_GATES_APP_KEY in memory with the environment public key and upload it through the environment secrets API.
Set REVIEW_GATES_APP_ID as the environment variable.
Never expose the PEM in arguments or logs.
Read back workflow, project, queue and required check source and repeat live probes before enabling landing.
On interruption report the completed steps and resume from verified state without overwriting an existing key.
Keep the current single-owner policy and queue settings.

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
      - Publish raw Linux samples, startup percentiles, memory, density, browser and nested build outcomes, cache and teardown results with disposable tools.
  - key: mac-trial
    title: Compare Podman machine and Apple container on a scratch Mac
    role: platform
    size: M
    acceptance:
      - Publish corresponding Mac samples including shared baseline and per-container VM cost and browser and nested build outcomes.
  - key: save-work
    title: Recover unfinished work from the current container host
    role: backend
    size: L
    acceptance:
      - Restore detached and unpushed commits, dirty files, logs and proof from private scratch and the stopped container and quarantine unsafe exports.
  - key: retire
    title: Finish container and scratch removal after crashes
    role: platform
    size: L
    depends: [save-work]
    acceptance:
      - Kill the runner between retirement steps and show recovery, removal, safe external sweeps and detection of a stuck or unknown container.
  - key: capture
    title: Capture test output and paired screenshots at fixed revisions
    role: backend
    size: L
    acceptance:
      - Show two clean runs of a real scenario with matching inputs, exact revisions and explicit failures without publisher credentials in the app.
  - key: proof-links
    title: Store and link evidence using project facilities
    role: backend
    size: L
    depends: [capture]
    acceptance:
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
