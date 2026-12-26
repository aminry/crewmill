# Linux installations and the scheduler

These notes apply when changing how a job is installed, removed or read (`scripts/factory/platform/`, a job's `install.sh`, the `jobs` and `verify` setup steps, or the watch's job checks), or how a script or job runs pnpm.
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

The first step of Factory CI's `Setup on Linux` job (`scripts/ci/linux-setup-plan.ts`) runs setup from a fresh clone, an empty home folder and that home as the working folder, as a person on a new machine does.
Its first runs on Ubuntu 24.04 found three faults that the Mac and the tests had never shown (issue 270).

- A probe of `systemctl --user` needs XDG_RUNTIME_DIR as the scheduler does.
  A CI step, a job and some remote shells have none, and the prerequisites step then said systemd's user manager did not answer while it ran.
  Build the environment with `systemctlEnv` (`platform/systemd.ts`).
- Corepack runs the pnpm that the `package.json` of its working folder pins, and anywhere else wants its latest.
  Outside the clone its latest refused the pinned version, so `setup.sh` failed to install and the probe found no pnpm.
  So `setup.sh` installs from inside the clone rather than with `pnpm --dir`, and the prerequisites step asks for pnpm's version from the factory checkout (the runner's `cwd`).
- A path under `~/Library` belongs to macOS alone: Corepack's cache on Linux is under `XDG_CACHE_HOME` (or `~/.cache`).

When a change touches what setup runs or prints, run the driver on Linux before asking for a review (`node scripts/ci/linux-setup-plan.ts` in a Lima VM), since the Mac never runs that path.

## Run pnpm from inside the folder it works on

Corepack runs the pnpm that the `package.json` of its working folder pins, and anywhere else its latest, which refuses a checkout's pinned `packageManager` with `ERR_PNPM_BAD_PM_VERSION`.
A job starts in `/` (systemd's `WorkingDirectory=/`, launchd's default) and an installer in its caller's folder, often the home folder, so `pnpm --dir <checkout>` from there stopped `install.sh` and `update.sh` on a Linux machine that got pnpm with `corepack enable pnpm` (issue 315).
So a script installs with `pnpm_install_in <folder>` (`scripts/factory/project-env.sh`), which runs `pnpm install` in a subshell inside the folder, and TypeScript gives the runner a `cwd` (`runSuite` in `contract-runs.ts`).
`scripts/factory/test/pnpm-working-folder.test.ts` fails on any factory script or workflow that points pnpm at another folder (`--dir`, `-C`, `--prefix`), and the fixtures' pnpm stand-ins refuse those options too.
A Mac with Homebrew's pnpm never shows this, since that pnpm switches to the pinned version itself.

## Give a job the programs its installer found

An installer checks each tool a job runs with `command -v` and gives the job a `PATH` of their folders.
Prepending each folder in turn let a later tool's folder shadow an earlier one: on a hosted Ubuntu runner `/usr/bin`, which holds git and curl, came ahead of the folder of the `gh` found first, so the collect job ran the system's `gh` (found by `Setup on Linux`, issue 315).
`job_path` (`scripts/factory/project-env.sh`) lists each tool's folder once, in the installing shell's `PATH` order, so every tool resolves in the job to the very program the installer found; `scripts/factory/test/job-path.test.ts` holds it.
It matches a folder to a `PATH` entry as bash searches the entry (a leading `~`, repeated slashes, links), and stops the installer, naming the tool, when no entry names a found folder or the job's `PATH` would run another copy.
Every job installer builds its job's `PATH` with it (issue 347), and `scripts/factory/test/job-path-installers.test.ts` runs each one on a `PATH` where every tool's folder holds a copy of each tool found before it.
`--first <folder>` puts a folder ahead of the tools' folders, as the standalone supervisor's job needs for the installation's own commands, and stops the installer when that folder holds another copy of a tool it found.
The dashboard's job also gets the provider CLIs and Homebrew that the installing shell finds, through the same helper.

## Check a real install on Linux

The second step of `Setup on Linux` (`scripts/ci/linux-install.ts`) applies the `installation` step for real, as a new user from their home folder, and then lets the collect job publish the next release from `/`.
It makes that user with `useradd` and `loginctl enable-linger`, so the install gets a home folder, a Corepack cache and a systemd user manager of its own, and removes the user at the end (`--keep` keeps it, to look into a failure).
A scratch `HOME` for the caller's own user would not do: that user's systemd reads units from the real home, not from the scratch one.
A hosted runner's `/etc/environment` gives every user manager the runner user's `XDG_CONFIG_HOME`, which a new user cannot read (git and pnpm warn of `Permission denied`).
`systemctl --user unset-environment` does not remove a value the manager inherited, so the check sets the XDG default, the new user's own `~/.config`, with `set-environment` and checks that a unit started by `systemd-run` sees it.
It needs passwordless sudo, so run it in a Lima VM or on a CI runner, never on a machine whose own installation you want to keep.
A shallow checkout (CI's) is copied into the factory's bare repository as one commit with no parent, since `update.sh`'s local clone of a shallow app lacks the commit it fetched.

## Keep what a job started alive

The default `KillMode=control-group` stops every process in the unit's group when its main process exits, which would stop what a pass started to outlive it (a contract run's own process, a session a supervisor started).
`KillMode=process` stops only the job's own process, as launchd does with a process that left the job's group, so keep it.
