# Mac session isolation trial

**Both engines ran the full checkout, sandboxed browser and nested rootless build probes on macOS with host home sharing disabled.**
Podman machine reached all 32 small synthetic sessions inside its shared 8 GiB Linux VM, while Apple `container` stopped at 26 sessions when per-VM host memory hit the 8.5 GiB trial ceiling.
Neither synthetic count predicts real builder capacity.
An agent, a type check and tests need far more memory than a 64 MiB fixture.
One real checkout peaked at 2.24 GiB cold (2.48 GiB warm) inside its Podman container cgroup, while the shared libkrun VM's macOS physical footprint reached 13.74 GiB cold (13.80 GiB warm) after image pulls and checkout I/O.
On Apple `container`, one real checkout ran in 13.557 s cold (13.954 s warm) with a peak per-VM host physical footprint of 3.55 GiB cold (3.87 GiB warm) and a separate Linux kernel per session.
On Apple `container`, nested rootless Podman build and run succeeded under default unprivileged flags with no host socket.
On Podman machine, the same nested build needed relaxed outer seccomp and label options while still running rootless with no host socket.
Neither option may be called production-ready from this trial alone; see the untested items below.

## Fixed cost of a session

Podman machine pays a large one-time shared Linux VM baseline on macOS and adds about 0.29 MiB of guest cgroup memory per idle container.
Apple `container` runs lightweight shared host services (336.16 MiB footprint after image pulls, settling to 54.77 MiB during the concurrency run) and pays about 274.66 MiB of host physical footprint per idle 256 MiB Linux VM.
Podman started new containers faster because its Linux kernel was already booted, while Apple `container` answered reused-session commands more than twice as fast.

| Measurement | Podman machine (libkrun) | Apple container |
| --- | ---: | ---: |
| New session (ms) | 206.362 / 245.322 | 611.510 / 743.611 |
| Reused session (ms) | 114.936 / 126.095 | 50.540 / 72.374 |
| Graceful shutdown (ms) | 155.079 / 169.313 | 96.719 / 3100.263 |
| Forced shutdown (ms) | 156.957 / 207.128 | 97.391 / 828.948 |
| Shared host baseline before sessions (MiB) | 2242.59 fresh / 10030.45 post-pull | 336.16 post-pull / 54.77 settled |
| Per-session idle memory (MiB) | 0.29 guest cgroup | 274.66 host VM (2.30 guest) |
| Peak host footprint during startup series (MiB) | 10061.23 shared VM | 278.45 single VM (614.55 with services) |

Times are median / nearest-rank p95 across 20 runs with local images already pulled.
A fresh start covers launching a detached `--init` session with `--network=none` (or `--network none`), one CPU and a 256 MiB memory limit, then receiving the first successful `echo ok` exec reply.
Reused session timing measures 20 sequential exec calls against one already-running session.
Runs 1 through 10 shut down gracefully and runs 11 through 20 were force-killed; both timings include record removal.
On Apple `container`, graceful run 1 (3100.263 ms) and forced run 19 (828.948 ms) were isolated outliers while the remaining 18 stops finished in 87.304 to 118.340 ms.

Host memory values use macOS kernel physical footprint (`ri_phys_footprint` via `proc_pid_rusage`), summing `krunkit` and `gvproxy` for Podman machine and summing `container-runtime-linux` plus the trial's `VirtualMachine` XPC process for Apple `container` while excluding pre-existing unrelated VMs on the shared host.
Podman's fresh 8 GiB libkrun VM started at 2242.59 MiB host physical footprint (2260.67 MiB RSS) and 1.90 GiB allocated disk before pulling images.
After pulling the four trial images (3.37 GiB unpacked) and running checkouts, its macOS physical footprint grew to 10030.45 MiB idle and peaked at 13.80 GiB even though the VM was configured with 8192 MiB RAM and its guest `MemAvailable` remained above 7 GiB; host resident memory (RSS) peaked at 9.75 GiB post-pull and compressed to 5.18 to 5.61 GiB during later steps.
The Podman machine disk image was a 20 GiB sparse file with 6.30 GiB allocated after image pulls, and one idle BusyBox container added 24.9 kB of writable layer.
Apple `container` created a 246.1 MB per-container block image for one active BusyBox VM and reclaimed 6.16 GB total when trial images and the 61.5 MB init image were pruned.
At 32 sessions on Podman machine, subtracting 64 MiB per session from aggregate guest cgroup usage gives about 0.44 MiB per container inside the shared VM.
At 26 sessions on Apple `container`, subtracting 64 MiB per session from aggregate VM host physical footprint gives about 275.47 MiB of marginal host memory per VM.

## One checkout at a time

Both engines ran the same public `aminry/crewmill` source archive, Node 24.22.3, pnpm 10.22.0, Git, an offline store of 176 public Linux arm64 packages checked against the lockfile, a frozen offline install (`--package-import-method=copy`), both TypeScript checks (`tsc -p .` and `tsc -p tsconfig.bin.json`) and one child-process diagnostics test file (`checkout-doctor.test.ts`).
Both engines built a local Node-plus-Git derivative image once before timing (6.255 s on Podman machine and 13.343 s on Apple `container`).
Each engine mounted its offline package mirror read-only (`ro`) from a dedicated internal volume and confirmed writes to the mirror failed with a read-only filesystem error.
Cold means a fresh private store seeded from the read-only mirror and an empty `node_modules` directory; warm means a second extraction of the same source reusing the populated private store while the cold checkout remained on disk.
Both checkout sessions ran with four virtual CPUs, a 6 GiB memory limit and no network interface.
The clock started after unpacking the source archive and stopped after all seven tests in the diagnostics file passed.
Peak host memory was sampled every 50 ms across each run.

| Engine | Cache | Install (s) | Type check (s) | Test (s) | Total (s) | Guest peak (GiB) | Host VM peak (GiB) | Working data (MiB) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Podman machine | cold | 1.818 | 24.191 | 3.105 | 29.113 | 2.24 | 13.74 | 453.67 |
| Podman machine | warm | 1.821 | 21.688 | 2.405 | 25.914 | 2.48 | 13.80 | 453.67 |
| Apple container | cold | 0.692 | 11.173 | 1.692 | 13.557 | 1.11 | 3.55 | 458.26 |
| Apple container | warm | 0.629 | 11.803 | 1.522 | 13.954 | 1.41 | 3.87 | 458.26 |

These are single observations on a shared host with engines running one at a time.
Host 1-minute load averaged about 16 during the recorded Podman checkout and about 10 during the Apple `container` checkout because other host workloads ran intermittently.
An earlier quieter Podman cold run on the same tree completed in 20.449 s (1.396 s install, 16.335 s type check, 2.718 s test, 2.46 GiB guest cgroup peak), which was still about 1.5x slower than Apple `container`'s 13.557 s cold run.
Working data sums the checked-out working tree with `node_modules` (about 236 to 240 MiB) and the private pnpm store (about 218 MiB).
For Podman machine, the host VM peak column is the shared libkrun VM's total macOS physical footprint (RSS peaked at 5.12 GiB cold and 5.18 GiB warm); for Apple `container`, it is the single checkout VM's host physical footprint (RSS peaked at 4.43 GiB cold and 5.24 GiB warm), and the guest column is the highest `container stats` point sample taken between phases rather than a continuous cgroup peak.
Twelve simultaneous cold checkouts at these single-session peaks would exceed 26.9 GiB of guest memory inside Podman (requiring a much larger shared VM) or 42.6 GiB of host physical footprint on Apple `container` before adding any agent processes.

## Browser, nested builds, network egress and cache isolation

| Probe | Podman machine (libkrun) | Apple container |
| --- | --- | --- |
| Host home sharing disabled | Verified via `machine inspect` (zero mounts) and in-guest check (no host home directory or virtiofs mounts) | Verified via in-guest check (no host home directory or virtiofs mounts) |
| Chromium 159 headless with browser sandbox enabled | Rendered the local test title as unprivileged user (UID 1001) in 0.765 s with default flags and no network | Rendered the local test title as unprivileged user (UID 1001) in 1.320 s with default flags and no network |
| Nested rootless build and run (no host socket) | Default strict flags failed running inner `crun` (`Connection reset by peer`); succeeded in 0.368 s as UID 1000 with `seccomp=unconfined` and `label=disable` | Succeeded in 0.327 s as unprivileged UID 1000 with default flags, VFS storage, OCI isolation and no network |
| Outbound HTTPS and egress block (no sign-in) | Default network returned HTTP 200 and resolved the host bridge hostname; `--network=none` left loopback only and blocked DNS/HTTPS (`EAI_AGAIN`) | Default network returned HTTP 200 over a private NAT subnet; `--network none` left loopback only and blocked DNS/HTTPS (`EAI_AGAIN`) |
| Read-only mirror and private cache isolation | Read-only mirror rejected writes; mutating the warm checkout and a warm dependency left cold, mirror and store SHA-256 digests unchanged | Read-only mirror rejected writes; mutating the warm checkout and a warm dependency left cold, mirror and store SHA-256 digests unchanged |

Both browser probes ran `Google Chrome for Testing 159.0.8154.6` headless with the browser sandbox intact and without passing `--no-sandbox`.
Both nested builds ran Podman 6.2.1 inside `quay.io/podman/stable` using private VFS storage, OCI isolation, no network and no outer engine socket, building a `FROM scratch` image containing a static arm64 BusyBox executable and executing it to print a confirmation string.
On Apple `container`, running that nested probe as unprivileged user `podman` (UID 1000) passed out of the box, whereas running it as guest root (UID 0) failed because `/proc/sys/net/ipv4/ping_group_range` is mounted read-only inside the VM.
On Podman machine, default container networking also exposes a DNS name pointing to the host bridge gateway, so strict egress isolation requires `--network=none` or an explicit restricted network.

## Test inputs

The trial ran on macOS 26.6.2 (Build 25G83) on an 18-core Apple Silicon (arm64) workstation with 64 GiB RAM.
Podman 6.2.1 used its default `libkrun` (`krunkit`) rootless machine running Linux 7.2.11 arm64 with cgroup v2 and overlay storage.
Apple `container` 1.8.0 used macOS Virtualization.framework with its recommended Linux 6.18.56 arm64 kernel and ext4 root disks.
All artifacts below are public and verified by SHA-256 digest.

| Input | SHA-256 | Podman pull (s) | Apple container pull (s) |
| --- | --- | ---: | ---: |
| BusyBox 1.37 musl (multi-arch index) | `ab3c17bffe320906cb217e1ef8d840a2c188a4a133b53216f6f10acb6360981d` | 0.995 | 1.784 |
| BusyBox 1.37 musl (arm64 manifest) | `f9007078e71733edbd64ace99a0e8bd605222ac8a106685e81f1afc0240359a6` | - | - |
| Node 24.22.3 bookworm-slim (multi-arch index) | `873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530` | 2.938 | 3.636 |
| Node 24.22.3 bookworm-slim (arm64 manifest) | `221646a62126710eec41d5acdb3e220ce1f16fa0a5ae223ebe339853a78b4824` | - | - |
| Playwright v1.65.1 noble (multi-arch index) | `1507cbfc550a63a6b7396791ca4f00df17beb56342d2447b3f106c306f525579` | 18.954 | 36.218 |
| Playwright v1.65.1 noble (arm64 manifest) | `56be08aca06bf736a928da2e3235a3b63ef71ee97313beb18c6019fea791aba4` | - | - |
| Podman stable nested builder (multi-arch index) | `cdbbfd31cbd30fc82321f4e231d548d83982296155723ce6e4af73f3eebe604b` | 25.432 | 8.064 |
| Podman stable nested builder (arm64 manifest) | `7c56e377fc612b4af83f76b8f2fce7cba10ebb69725fa5ea556c8148438e7cf4` | - | - |
| Apple container guest kernel 6.18.56 | `98a1005f8cc395e99b85775b9dce2b239190520b102bf549f4225104dcd7f511` | - | 14.000 |
| Trial dependency lockfile (`pnpm-lock.yaml`) | `6c4508b93e07ebb10b730e2306d5fc4aadcfd8c0af0939e3ddf2c344e34ae7b6` | - | - |
| Trial source archive (`source.tar.gz`) | `3b03d80ca472063ea8b29c094b3f9530635f8f48210efc5f93cc6d1905596067` | - | - |
| Offline Linux arm64 pnpm store archive | `991d3e25f41a2ae763d527aea0dab74df3b6b510530a08cc09dee81d04bfd1cf` | - | - |

Each image was pulled once before running the timed series.
Apple `container` also downloaded its 61.5 MB `vminit:0.60.1` init image once on the first smoke container start before the timed series began.

## Concurrent sessions

| Engine | Sessions | Last start (ms) | All replies (ms) | Guest memory (MiB) | Host VM footprint (MiB) | Host VM peak (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Podman machine | 1 | 212.6 | 146.9 | 64.45 | 14150.89 | 14150.89 |
| Podman machine | 2 | 247.9 | 117.2 | 128.89 | 14150.92 | 14150.92 |
| Podman machine | 4 | 231.3 | 172.9 | 257.76 | 14150.94 | 14150.95 |
| Podman machine | 8 | 273.5 | 419.0 | 515.53 | 14151.04 | 14151.04 |
| Podman machine | 16 | 240.1 | 617.9 | 1031.10 | 14153.11 | 14153.18 |
| Podman machine | 32 | 223.1 | 854.6 | 2062.24 | 14163.64 | 14163.71 |
| Apple container | 1 | 536.0 | 38.1 | 66.29 | 338.61 | 338.75 |
| Apple container | 2 | 590.6 | 70.1 | 133.04 | 677.66 | 677.94 |
| Apple container | 4 | 570.2 | 120.7 | 265.88 | 1356.41 | 1357.07 |
| Apple container | 8 | 571.4 | 230.2 | 531.55 | 2718.03 | 2718.86 |
| Apple container | 16 | 574.7 | 444.6 | 1062.68 | 5429.87 | 5432.93 |
| Apple container | 26 | 747.7 | 779.3 | 1726.28 | 8826.24 | 8830.21 |

Both engines started sessions sequentially with one CPU, a 256 MiB memory limit, `--network=none` (or `--network none`) and a 64 MiB private allocation in `/dev/shm`, then answered one concurrent `echo ok` probe across all active sessions with an 8-second deadline.
Every active session replied within the deadline at every step.
Podman machine ran inside its 4-CPU, 8 GiB shared VM and reported zero cgroup CPU throttling across all 32 sessions (aggregate guest memory reached 2062.24 MiB, while the shared VM's host physical footprint rose only 12.75 MiB from N=1 to N=32 because guest RAM was already faulted).
Apple `container` does not enforce an aggregate 4-CPU host slice across independent VMs, so the harness enforced the 8 GiB trial memory ceiling by stopping new starts once total trial VM host physical footprint reached 8.5 GiB.
That cap stopped Apple `container` cleanly at 26 concurrent VMs (8826.24 MiB host physical footprint, 11401.77 MiB RSS, 1726.28 MiB guest memory, 779.3 ms for all 26 concurrent replies) with macOS memory pressure normal, 73% host memory free and zero swap growth.

## Isolation, host guards and cleanup

The two engines ran sequentially, never at the same time, and Podman's `crewmill-trial` VM was stopped and deleted before Apple `container` started.
A 3-second host health watchdog monitored macOS memory pressure level, free memory percentage (minimum 25% / 16 GiB), free disk space (minimum 150 GiB), 1-minute load and a 15-minute batch timeout.
During an earlier Podman checkout attempt, a separate host workload pushed 1-minute load past the initial 12.0 threshold; the watchdog aborted the trial batch immediately and removed the trial container with zero residue.
Because macOS load averages include sleeping kernel and I/O threads on an 18-core machine (hovering near 10 to 16 even with 67% free RAM and under 20% CPU use), the load abort threshold was raised to 27.0 (1.5x core count, matching the Linux trial's ratio) while keeping the strict memory pressure, free memory and disk guards unchanged.
No trial mounted host directories, credentials, SSH keys, keychains or host engine sockets.
After each phase, all labelled trial containers, named volumes, images and services were stopped and deleted, returning free disk to baseline and leaving unrelated host VMs untouched.

## Not tested

This trial did not test the following items, so neither engine may be considered ready without follow-up verification:

- Outbound egress filtering or a host-side proxy/relay policy that allows only specific provider endpoints while blocking arbitrary internet and local-network traffic.
- Real coding-agent sign-in, session start, message delivery and session resume inside an isolated session.
- A durable workspace persisted across session restarts, upgrades or host reboots, including filesystem performance and disk reclamation.
- A multi-session soak running concurrent full-toolchain builds, tests and browser suites alongside real agent processes.

## Individual samples

Rows pair independent series by ordinal.
Rows 1 through 10 used graceful shutdown and rows 11 through 20 used forced shutdown.
Reused exec timings come from 20 sequential calls on one idle session per engine.
Podman idle memory is the per-container guest cgroup `memory.current`; Apple `container` idle memory is the per-VM macOS host physical footprint (`ri_phys_footprint`).

| Run | Podman new (ms) | Podman exec (ms) | Podman cgroup idle (bytes) | Podman stop (ms) | Apple new (ms) | Apple exec (ms) | Apple VM idle (bytes) | Apple stop (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 239.379 | 125.661 | 315392 | 161.435 | 549.620 | 45.501 | 288097816 | 3100.263 |
| 2 | 226.903 | 121.538 | 307200 | 146.537 | 638.552 | 69.918 | 288147016 | 91.609 |
| 3 | 199.869 | 131.907 | 303104 | 152.175 | 599.194 | 72.374 | 286803528 | 87.304 |
| 4 | 206.377 | 117.409 | 303104 | 167.340 | 743.611 | 39.308 | 287655496 | 103.951 |
| 5 | 192.915 | 117.316 | 307200 | 154.537 | 628.285 | 53.625 | 288196144 | 96.077 |
| 6 | 197.742 | 117.809 | 311296 | 144.201 | 599.470 | 43.549 | 286688816 | 97.361 |
| 7 | 192.549 | 115.596 | 303104 | 151.620 | 615.165 | 50.011 | 287770160 | 101.997 |
| 8 | 213.296 | 112.066 | 303104 | 169.313 | 647.792 | 54.309 | 289277488 | 90.342 |
| 9 | 217.197 | 116.249 | 307200 | 155.621 | 580.398 | 43.859 | 288212528 | 97.509 |
| 10 | 225.829 | 113.220 | 299008 | 164.928 | 679.738 | 64.188 | 288949784 | 95.288 |
| 11 | 237.876 | 106.558 | 299008 | 156.385 | 572.285 | 50.968 | 287901232 | 97.602 |
| 12 | 199.838 | 114.276 | 299008 | 157.529 | 689.570 | 51.618 | 288196144 | 108.372 |
| 13 | 192.771 | 126.095 | 303104 | 157.561 | 589.793 | 43.785 | 288802352 | 99.293 |
| 14 | 188.980 | 107.977 | 307200 | 154.134 | 677.778 | 52.980 | 287671880 | 97.179 |
| 15 | 206.346 | 118.242 | 299008 | 146.183 | 625.795 | 52.187 | 287770160 | 96.534 |
| 16 | 200.394 | 107.032 | 307200 | 144.267 | 598.717 | 89.127 | 286983752 | 94.198 |
| 17 | 203.014 | 108.162 | 294912 | 153.579 | 607.856 | 50.111 | 286918192 | 94.017 |
| 18 | 210.269 | 108.192 | 303104 | 165.591 | 488.236 | 44.466 | 288589312 | 92.055 |
| 19 | 245.322 | 104.206 | 299008 | 207.128 | 603.360 | 46.378 | 288966192 | 828.948 |
| 20 | 284.051 | 103.969 | 299008 | 183.237 | 1128.375 | 41.715 | 287868488 | 118.340 |
