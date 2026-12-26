# Run several installations or projects

One Mac can run more than one factory, and one factory can serve more than one project.
Use a separate installation for projects that must share nothing; use several projects in one installation to share the dashboard, the provider accounts and the Mac's session capacity.
[Put a project under the factory](onboarding.md) does either in one command.

## Several installations on one Mac

A second installation is a separate factory with its own home, launchd agents, settings, commands and dashboard, for projects that must share nothing with the first.
Name it with `FACTORY_INSTALLATION=<name>` (lower-case letters, digits and single hyphens, at most 24 characters) while running the installers, and every name it owns carries the name:

| What                 | Default installation         | Installation `demo`                                  |
| -------------------- | ---------------------------- | ---------------------------------------------------- |
| Home                 | `~/.local/share/crewmill`    | `~/.local/share/crewmill-demo`                       |
| Settings and secrets | `~/.config/crewmill`         | `~/.config/crewmill-demo` (mode 700, files 600)      |
| launchd agents       | `io.github.crewmill.<job>`   | `io.github.crewmill-demo.<job>`                      |
| Commands             | `crewmill`, `crewmill-task`  | `crewmill-demo`, `crewmill-task-demo`                |
| Dashboard            | port 8796, tailnet port 8791 | the next free ports, written to its `dashboard.json` |

```sh
FACTORY_INSTALLATION=demo FACTORY_PRODUCT_REPO=<checkout> scripts/factory/install.sh
FACTORY_INSTALLATION=demo scripts/factory/dashboard/install.sh
FACTORY_INSTALLATION=demo scripts/factory/install.sh --uninstall   # keeps the home
```

### Remove a named installation

Record the installation home and its Paseo project before removal.
Run the uninstall command above from a separate checkout with the same installation name and any custom `FACTORY_HOME` used during setup.
It removes the installation's core and optional jobs and command wrappers.
Check that `launchctl list` on macOS or `systemctl --user list-timers --all` on Linux has no remaining jobs for that prefix.
Run `crewmill installations unregister demo` from the default installation to release the registry entry and ports.
After saving any state you need, remove the named installation's home and remove its project in Paseo after checking that no other installation uses it.

- The installers write the name into each agent's environment and into the commands, so the installation's jobs, sessions and doctor all use its names.
  The default installation's agents and commands are not touched by a named install, and the other way round.
- `crewmill installations` lists this Mac's installations with their dashboard addresses and commands (`--json` for scripts).
  The list is `installations.json` in the default settings folder, which also hands each new installation the lowest free ports.
- An uninstall keeps the installation's ports reserved, because its settings still name them and installing again must find the same ones.
  `crewmill installations unregister <name>` frees them.
- `crewmill --installation <name> <command>...` runs a command through that installation's own `crewmill`, whatever home and settings the current session has (only who is asking and the shared scratch and heavy-slot settings pass through); `default` names the first installation.
- The heavy-test slots and the scratch folder are the Mac's and stay shared.
- Retired jobs belong to the default installation; a named one has none.
  A named installation that had `factory-<name>` and `factory-task-<name>` keeps them as forwarding aliases of `crewmill-<name>` and `crewmill-task-<name>` until its own home's deadline, and only the default installation publishes `crewmill-slots`.

## Several projects in one installation

By default an installation serves the one project whose checkout is `product/` in its home.
An installation can serve several, each as an instance of exactly that kind, so each job pass, command and test uses one project's settings and state.
A registry file, `projects.json` in the installation's home, lists them in priority order.
Without the file nothing is different from what is described above.

```json
{
  "version": 1,
  "maxSessions": 6,
  "projects": [
    { "id": "shop", "repo": "acme/shop", "home": ".", "enabled": true },
    {
      "id": "blog",
      "repo": "acme/blog",
      "home": "projects/blog",
      "enabled": true,
      "maxSessions": 2
    }
  ]
}
```

- **A project's home** (`projects/<id>`, or `.` for the project that was there first) holds what a single-project home holds: `product/`, the event log, the roster, handovers, claims and the per-job state.
  One project never reads another's.
- **The installation's folder** holds what the projects share: `app/` and its updates, the launchd agents, the provider accounts' limits and the subscription usage, and the heavy test slots and scratch folder, which are machine-wide anyway.
- **The jobs** (`collect`, `watch` and `recycle`) run their script for each enabled project.
  Watch and recycle run one project after another, in priority order.
  Collect prepares each project and probes watch health in that order, runs the project-local work for up to two at a time, then runs factory merge and task closing in priority order.
  Heavy collection and its finish passes start at least 400 seconds apart across the installation, with a longer interval after a tick that exceeds the projected budget of 1,600 direct GitHub commands per hour.
  Preparation runs on every scheduled tick.
  Each run gets that project's `FACTORY_HOME`, `FACTORY_PRODUCT_DIR` and `FACTORY_PROJECT_ID`, and every output line in the job's log starts with `[<project id>]`.
  A project that fails does not stop the ones after it.
- **Priority** is that order.
  An earlier project takes free session capacity first.
  `maxSessions` caps a project's builder sessions, and the registry's `maxSessions` caps all the projects' builder and fresh review sessions together, counted by each project's own session team label, builder roles and review roles, so a project cannot starve the others and the Mac is not overloaded.
  A cap below what a project's operating settings allow binds silently, so `crewmill project cap`, `crewmill config apply`, `crewmill config show` and `crewmill status` warn when a project's `maxSessions` is below its `maxBuilderSessions`, or the registry's `maxSessions` is below its `maxBuilderSessions` plus its G5 and G6 review session limits, naming both values and the `crewmill project cap` command that raises the cap.
  The task runner's `not started:` line names the limit that refused a start and what it counts: `maxBuilderSessions`, this project's cap (builder sessions) or the installation's cap (builder and review sessions).
  Two projects of one installation need different `project.team` values, or their builders cannot be told apart; `crewmill project each` says so.
- **Commands** choose their project from `--project <id>`, then the job or session environment (`FACTORY_PROJECT_ID`), then the caller's seated session (`PASEO_AGENT_ID` in a single project's roster or active review sessions), then the repository of the current folder, then the home `FACTORY_HOME` names.
  From a seated session, `crewmill status` shows that seat's project; from the owner shell without `--project`, `crewmill status` shows every project, each line starting with its id, and any other command that names no project is refused with the list.
  `crewmill-task` chooses the same way, so a builder session of one project writes to that project's log.
- **Each project has its own desk.**
  From the owner shell, use `crewmill --project <id> seat assign lead <session>` to seat a Lead with that project's team label.
  For a new project with no legacy program, run `crewmill --project <id> seat init` once from the owner shell or that Lead session to initialize its private seat state before recycling runs; an existing `seat-state.json` is never overwritten.
  The project's desk receives its notices and owner answers, and its replacement starts in the same project.
  A desk notice in a shared installation starts with `[<project id>]`.
- **One dashboard** serves all the projects: its page is the first project's, with a row of project pills (each with what waits for the owner) to switch, and `/?project=<id>` opens one.
  See [`scripts/factory/dashboard/README.md`](../../scripts/factory/dashboard/README.md).

See the [command reference](../../scripts/factory/README.md#command-reference) for the project commands.

The first `add` in an installation that already serves a project must be that project, with `--home .`, so it stays served.
`crewmill project each` is what the watch and recycle jobs use; it is also the way to run any command once per project in priority order.
