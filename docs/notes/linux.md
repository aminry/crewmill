# Linux installations and the scheduler

These notes apply when changing how a job is installed, removed or read (`scripts/factory/platform/`, a job's `install.sh`, the `jobs` and `verify` setup steps, or the watch's job checks).
The files and behaviour are in the [factory reference](../../scripts/factory/README.md#the-jobs-scheduler-platform).

## Keep every job behind the scheduler

An installer writes no property list or unit file and runs neither launchctl nor systemctl: it calls `factory_job` (`scripts/factory/project-env.sh`).
A reader asks a `Scheduler` (`platform/index.ts`) for a job's state, its interval and its environment.
Both macOS and Linux then get each new job and each fix, and a test can run either scheduler on any host with `FACTORY_SCHEDULER`.

Factory CI runs on Linux, so a test that models a Mac's launchd sets `FACTORY_SCHEDULER: 'launchd'` in the environment it builds; without it the code under test picks systemd there and the test fails only in CI.
Before asking for a review, run the touched tests on Linux too (a container or a VM), since passing on the Mac says nothing about that.

## What systemd 255 showed

These held for systemd 255 on Ubuntu 24.04 (a Lima VM) on 2026-12-25.

- With `Restart=always`, `NRestarts` counts every restart after a clean exit too, and goes back to 0 on a `start` or `restart` by hand, as launchd's `runs` does on a bootstrap.
- `ExecMainCode` and `ExecMainStatus` hold the last exit only until the next pass starts, and `Result` goes back to `success` then; the exit record that `ExecStopPost` writes keeps it, as launchd does.
- A `restart` runs `ExecStopPost` for the pass it stops, so the installer stops, deletes the record, then starts, or a fresh install reads the old pass's `killed TERM`.
- `systemctl --user show` of a unit that does not exist exits 0 with `LoadState=not-found`, so only the properties say whether a job is loaded.
- In a unit, `%` is a specifier and `$` a variable in a command line, so the writer doubles both (`%%`, `$$`); `Environment=` expands no `$`.
- `StandardOutput=append:<file>` appends both streams to the job's log as launchd's `StandardOutPath` does.
- `systemctl --user` needs `XDG_RUNTIME_DIR`; the scheduler sets `/run/user/<uid>` when a job's environment has none.

## Check the setup plan on Linux from a person's shell

Factory CI's `Setup plan on Linux` job (`scripts/ci/linux-setup-plan.ts`) runs setup from a fresh clone, an empty home folder and that home as the working folder, as a person on a new machine does.
Its first runs on Ubuntu 24.04 found three faults that the Mac and the tests had never shown (issue 270).

- A probe of `systemctl --user` needs XDG_RUNTIME_DIR as the scheduler does.
  A CI step, a job and some remote shells have none, and the prerequisites step then said systemd's user manager did not answer while it ran.
  Build the environment with `systemctlEnv` (`platform/systemd.ts`).
- Corepack runs the pnpm that the `package.json` of its working folder pins, and anywhere else wants its latest.
  Outside the clone its latest refused the pinned version, so `setup.sh` failed to install and the probe found no pnpm.
  So `setup.sh` installs from inside the clone rather than with `pnpm --dir`, and the prerequisites step asks for pnpm's version from the factory checkout (the runner's `cwd`).
- A path under `~/Library` belongs to macOS alone: Corepack's cache on Linux is under `XDG_CACHE_HOME` (or `~/.cache`).

When a change touches what setup runs or prints, run the driver on Linux before asking for a review (`node scripts/ci/linux-setup-plan.ts` in a Lima VM), since the Mac never runs that path.

## Keep what a job started alive

The default `KillMode=control-group` stops every process in the unit's group when its main process exits, which would stop what a pass started to outlive it (a contract run's own process, a session a supervisor started).
`KillMode=process` stops only the job's own process, as launchd does with a process that left the job's group, so keep it.
