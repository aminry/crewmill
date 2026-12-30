# Linux session isolation trial

**Both engines handled at least 32 small synthetic sessions under 8 GiB and four CPUs.**
This does not predict real session capacity.
An agent, a type check and tests need far more memory than the 64 MiB fixture.
There is no assigned demand on this shared trial host.
Twelve concurrent builder sessions are an example for planning only.
One real checkout peaked at 2.61 GiB in the container and 2.51 GiB in the guest.
For a build that must run a nested rootless engine today, only the container completed that probe.
For other work the microVM offers a separate kernel at about 49 MiB of extra idle memory.
The placement decision also needs the independent desktop trial.

## Fixed cost of a session

The container used about 3.6 MiB at idle, compared with 52.9 MiB for a booted microVM.
The lightweight guest reached its first command sooner, but each option uses a different command channel.
Compare the checkout results before budgeting for builders.

| Measurement | Rootless Podman | Firecracker |
| --- | ---: | ---: |
| New session (ms) | 213.500 / 223.000 | 54.532 / 60.528 |
| Reused session (ms) | 115.000 / 123.000 | 0.124 / 0.184 |
| Graceful shutdown (ms) | 181.500 / 194.000 | 31.407 / 63.468 |
| Forced shutdown (ms) | 181.000 / 184.000 | 47.423 / 63.494 |
| Idle slice with an empty session (MiB) | 3.63 | 52.89 |
| Peak during the startup series (MiB) | 26.92 | 53.70 |

The idle container added 28 KiB in its upper directory and 28 KiB of metadata.
The shared image was 1,771,380 bytes.
The guest shared a 64 MiB read-only root with 5,840 KiB allocated, a 39,824 KiB kernel and a 3,940 KiB monitor binary.
It created no per-session disk image and used volatile private writes.
These figures exclude the shared engine database, the dependency mirror and durable user data.

Times are median / nearest-rank p95.
Each engine made 20 fresh starts with local images and 20 calls to an existing session.
A fresh start includes launching the runtime and receiving the first successful command, with no download or package install.
Podman starts an init and a sleeper, then launches a process for each probe.
The microVM boots a minimal shell and acknowledges commands over its serial console.
A serial reply costs less than launching a process and omits a production relay.
The startup guest used one virtual CPU and 256 MiB of configured memory.

Memory comes from the parent control group, including the monitor, helpers and charged file cache.
Idle is the median reading after the first reply, before adding any checkout or test data.
The peak is the high-water mark for the series, not an estimate of private resident memory.
At 32 sessions, subtracting 64 MiB per session from current usage gives about 1.5 MiB per container and 39.9 MiB per VM.
Shared pages and accounting differences make this a marginal cost estimate.

The first ten fresh sessions shut down gracefully and the other ten were killed.
Podman timings include record removal.
I timed the guest from a shutdown command or forced termination until the monitor exited.
An earlier container with a sleeper as process 1 took 10,166 ms to remove after ignoring the termination signal.
The measured containers used an init.

## One checkout at a time

I used the public source archive of the trial revision and checked the manifest and lockfile against the local checkout.
Both engines used Node 24.22.3, pnpm 10.22.0, a frozen install, both TypeScript checks and one child-process diagnostics test file.
The first minimal image lacked Git and the test failed with a missing executable.
I supplied Git to both sessions and used a fresh private store for the measured run.

Each session had an offline mirror of 225 public packages checked against the lockfile before use.
Cold means an empty package store with tarballs available locally.
Warm means a second extraction of the same source with the first store retained.
The original checkout remained in memory during the second run.
The microVM had four virtual CPUs and 6 GiB configured for this batch.
The container shared the four-CPU slice with its helpers and used a 4 GiB temporary work area.
The clock starts after unpacking and stops after the test.
The frozen install, both type checks and the selected test passed in all four measured runs.
The last column includes both the working tree and its local store.
These are single observations, with the engines running one at a time.
Peak memory samples cover the entire slice at 50 ms intervals during each phase.

| Engine | Cache | Install (s) | Type check (s) | Test (s) | Total (s) | Peak (GiB) | Working data (MiB) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Rootless Podman | cold | 1.831 | 19.607 | 1.109 | 22.547 | 2.61 | 267.2 |
| Rootless Podman | warm | 1.072 | 19.899 | 1.088 | 22.059 | 2.64 | 290.5 |
| Firecracker | cold | 1.377 | 21.124 | 1.129 | 23.630 | 2.51 | 267.2 |
| Firecracker | warm | 0.574 | 22.539 | 1.042 | 24.155 | 2.54 | 290.5 |

Twelve sessions at the same measured cold peak would consume about 31.4 GiB for containers or 30.2 GiB for guests before adding an agent.
Only one checkout ran at a time, so this multiplication assumes simultaneous peaks and ignores shared pages.
A private in-memory work area shifts storage cost into the memory budget.
A persistent workspace needs its own disk budget for edits, dependencies and build products.

## Browser, nested builds and cache isolation

| Probe | Rootless Podman | Firecracker |
| --- | --- | --- |
| Chromium 134 with the browser sandbox enabled | Rendered the local test title as an unprivileged account | Rendered the same title as an unprivileged account |
| Nested rootless build and run | Podman 6.2.1 built a scratch image with a single executable and successfully ran it | The user ID mapping utility failed before the build with a permission error |
| Locked synthetic dependency | Both installs passed checksum validation | Both installs passed checksum validation |

The browser ran headless without a sandbox bypass.
The nested build used private VFS storage, OCI isolation, no network and no outer engine socket.
Exporting the rootless builder image as an unprivileged account lost the guest mapping helper's required privilege.
A guest image that preserves the required privilege would need a fresh test before relying on nested builds.
A separate builder is another option.
The trial did not grant it additional privileges.

The synthetic fixture contained a checksum lock, a build script and a 4 MiB dependency.
The larger checkout verified the same lockfile against an empty store and a populated store.
Both sessions populated a private cache once and then copied from that cache.
Editing the second checkout left the first copy and cached dependency equal.
Both engines used read-only base filesystems and disposable private writes.
The two offline copies of the public source used the same manifest, and the frozen install checked dependency integrity.
No trial exposed an engine socket, credentials or a host checkout.

## Test inputs

The trial ran on Linux 6.8 with hardware virtualization on a 16-core x86-64 processor.
Rootless Podman 4.9.3 used a local store.
Firecracker 1.19.0 used unprivileged access to KVM, one read-only root disk and no network interface.
The checkout VM also had a second read-only dependency disk.
These are SHA-256 values for public artifacts.

| Input | SHA-256 |
| --- | --- |
| BusyBox musl image | `d08c8fa1bd2ff48a2e28bab531d5076edf66eed42730a526557206210ebe529c` |
| VMM release archive | `400ed33374acad0ab938d0462bfcc4b86a972ea0ae36c8caaab2cf9dc9df5d4a` |
| Guest kernel 6.1.102 | `49ba99a5299444ac59dda2efc3569cc2d58a5d72ea6475a6bfc37aa0bf322e54` |
| Browser image | `146d046a8d79a1b3a87596c4457b0b1c47f811bf4fc2cc1b99e873ae7f1cbbbd` |
| Nested builder image | `d444a2600621a0e81e26259fcb79addb4bcf57a64376ce32d91410aa31e28927` |
| Node image | `873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530` |
| Dependency lock | `341b3d617c6022337857f4a13694a1aaaf35299051d5ea8a14b5d457078585b2` |

Each image was downloaded once.
The Node pull took 2.737 seconds and the nested builder pull took 7.106 seconds.
The startup samples exclude network transfer.
The minimal image and browser pulls have no retained standalone timing.

## Concurrent sessions

| Engine | Sessions | Last start (ms) | All replies (ms) | Current (MiB) | Peak (MiB) | Throttle periods | Throttled (µs) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Podman | 1 | 206 | 165 | 72.73 | 95.04 | 0 | 0 |
| Podman | 2 | 199 | 165 | 137.79 | 180.52 | 0 | 0 |
| Podman | 4 | 253 | 165 | 268.63 | 350.92 | 0 | 0 |
| Podman | 8 | 258 | 393 | 538.75 | 671.21 | 1 | 113808 |
| Podman | 16 | 244 | 698 | 1051.69 | 1343.18 | 3 | 499759 |
| Podman | 32 | 209 | 1456 | 2096.81 | 2503.46 | 6 | 2661737 |
| Firecracker | 1 | 100 | 1 | 111.25 | 111.25 | 0 | 0 |
| Firecracker | 2 | 102 | 0 | 215.16 | 215.16 | 0 | 0 |
| Firecracker | 4 | 99 | 0 | 422.36 | 422.36 | 0 | 0 |
| Firecracker | 8 | 100 | 1 | 836.92 | 836.92 | 0 | 0 |
| Firecracker | 16 | 87 | 1 | 1665.95 | 1666.19 | 0 | 0 |
| Firecracker | 32 | 102 | 2 | 3324.53 | 3324.53 | 0 | 0 |

Both engines started sessions sequentially, then all active sessions answered one concurrent probe at each power of two.
Each session had one CPU, a 256 MiB limit, a 64 MiB private allocation and an eight-second response deadline.
A zero means less than one millisecond.
The counters are cumulative for the slice and swap stayed at zero.
The test stopped at 32 on both engines because the sum of their configured session limits reached the 8 GiB budget.
The observed peaks stayed below that ceiling.
This is a lower bound for one short probe per session.
The four-CPU quota contributed to the container response times.
Neither option failed the measured deadline.
The container engine showed CPU throttling from eight sessions onward under the four-CPU quota.
Its throttled time sums across threads.

One earlier guest probe missed the eight-second deadline after a single successful response.
Start requests were serial, so a burst of simultaneous starts cannot explain that failure.
The first harness lacked CPU and memory counters at the point of failure.
The instrumented two-guest retry showed no throttling and a peak below 100 MiB.
The timeout was seen once, not reproduced, and excluded from the table.
The cause is unclassified.
The retry provides no evidence of sustained CPU or memory exhaustion.

## Isolation and cleanup

All workloads ran in a dedicated user slice with a 400% CPU quota, CPU weight 20, an 8 GiB memory ceiling and swap disabled.
The user manager lacked I/O weight delegation.
A watcher sampled load, available memory and I/O pressure every three seconds.
A separate deadline survived loss of the client while the user manager stayed alive.
Losing the connection alone left processes alive.

Stopping the slice alone left a monitor and a process that ignored termination.
Killing the entire control group before stopping the slice removed two containers, both monitors and the service in 42 ms.
The same operation removed a running VMM, its virtual CPU and its KVM helper in 35 ms.
The slice disappeared and none of the recorded tasks remained.
The live guest used no control socket or virtual network interface.
Cleanup also removed stale labelled records.

The scratch budget was 20 GB and the worker lifetime was capped at 14 minutes.
Before each batch, the launcher required one-minute load below 16, at least 16 GiB available and ten-second I/O pressure at most 10%.
It checked for surviving labelled containers and active guards before admitting more work.
It stopped above load 24 or pressure 20%, below 10 GiB available or after 60 seconds without a heartbeat.
A timer outside the slice imposed a 16-minute deadline and the worker had a shorter lifetime.
On the disconnect proof a short deadline removed the container, monitor and service, and both guards ended.
A deliberately unreachable load threshold also stopped the trial without generating artificial load.
After cleanup, the dedicated store was reset, zero trial entries remained alongside the two preparation records and the slice, timer and watcher were inactive.

## Individual samples

Rows pair independent series by ordinal.
Rows 1 through 10 used graceful shutdown and rows 11 through 20 used forced shutdown.
The container exec series reused a single session.
The guest reuse samples ran after each boot.

| Run | New container (ms) | Container exec (ms) | Container idle (bytes) | Remove container (ms) | Boot (µs) | Guest reply (µs) | Guest idle (bytes) | Stop VM (µs) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 220 | 124 | 3903488 | 182 | 54809 | 142 | 55185408 | 63468 |
| 2 | 223 | 117 | 3338240 | 184 | 54529 | 85 | 55451648 | 31390 |
| 3 | 224 | 116 | 3297280 | 181 | 60528 | 115 | 55353344 | 63435 |
| 4 | 213 | 120 | 3715072 | 174 | 57012 | 184 | 55463936 | 63390 |
| 5 | 209 | 109 | 4009984 | 180 | 56023 | 146 | 54919168 | 31373 |
| 6 | 218 | 115 | 3072000 | 180 | 61369 | 133 | 55611392 | 31359 |
| 7 | 203 | 113 | 3678208 | 172 | 58932 | 143 | 55345152 | 31424 |
| 8 | 208 | 105 | 3874816 | 194 | 57773 | 142 | 55779328 | 31345 |
| 9 | 208 | 103 | 3792896 | 185 | 54447 | 242 | 56221696 | 31334 |
| 10 | 220 | 113 | 3649536 | 186 | 51203 | 99 | 55840768 | 63467 |
| 11 | 212 | 114 | 4005888 | 181 | 51949 | 102 | 55267328 | 63474 |
| 12 | 221 | 120 | 3452928 | 182 | 55012 | 161 | 55472128 | 31431 |
| 13 | 220 | 117 | 3784704 | 181 | 52189 | 103 | 55549952 | 63472 |
| 14 | 208 | 119 | 3977216 | 181 | 53899 | 110 | 55406592 | 31299 |
| 15 | 208 | 113 | 3665920 | 175 | 53800 | 113 | 55164928 | 31338 |
| 16 | 219 | 106 | 3817472 | 181 | 53911 | 109 | 55648256 | 63416 |
| 17 | 210 | 115 | 3989504 | 184 | 53831 | 147 | 55455744 | 31376 |
| 18 | 220 | 112 | 4616192 | 179 | 52332 | 106 | 55681024 | 63494 |
| 19 | 214 | 123 | 4894720 | 177 | 59107 | 170 | 55144448 | 31422 |
| 20 | 210 | 118 | 5206016 | 178 | 54535 | 114 | 56016896 | 63462 |
