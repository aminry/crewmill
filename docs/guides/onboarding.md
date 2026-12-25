# Putting a project under the factory

This guide takes a GitHub repository from nothing to a project the factory serves.
It covers the two places a project can go: into an installation that already runs on this Mac, or into an installation of its own.
The commands are `crewmill onboard` and `crewmill offboard`.

## Choose where the project goes

Join an installation when the project should share the dashboard, provider accounts and the Mac's session capacity with the projects already there.
Each project keeps its own desk, home, event log, roster, claims and checkout, and the installation runs the jobs once for each project in its priority order.

Take an installation of its own when the project must share nothing: its own home, jobs, commands (`crewmill-<name>`, `crewmill-task-<name>`), dashboard and ports, and its own desk.
See [Several installations on one Mac](installations.md#several-installations-on-one-mac) for what an installation owns.

Either way, nothing is deleted when a project leaves: its home and event log stay on disk.

## What you need

- A repository you can read with the GitHub CLI (`gh auth status`), with an initial commit.
- The factory installed on this Mac, so `crewmill` exists, and for a separate installation a checkout of the factory whose `install.sh` you run (the command finds it).
- To seat a project's first Lead, use the owner shell and a Paseo session with that project's team label, or let `crewmill --project <id> setup --only lead` start and seat one.

## Join an installation

```
crewmill onboard acme/shop --join default --dry-run     # read the plan first
crewmill onboard acme/shop --join default --lead <session-id>  # asks before it runs
crewmill onboard acme/shop --join default --check       # says which parts are done
```

`--join` takes `default` or the name of an installation from `crewmill installations`.
The project id is the repository's name in lowercase; `--id` chooses another one.

The parts run in this order, and a part that is done is left alone, so a command that stopped half way is run again:

1. `settings`: the repository has `.factory/project.yml` on its default branch.
   When it does not, the command runs `crewmill init <owner/repo>`, which opens the onboarding pull request with an agent session, and stops.
   For a repository whose CI needs nothing new, `crewmill setup <owner/repo> --only project-file` opens the same pull request with no agent session: it writes a starter project file from the preset and what it detects, previewed as a diff.
   Review and merge that pull request, then run the command again.
2. `checkout`: the repository is cloned into `projects/<id>/product` under the installation's folder.
3. `register`: the project is added to the installation's `projects.json` as the last in priority order (`crewmill project order` changes that).
   An installation that served one project before is first listed with that project, home `.`, so it stays served.
4. `seat`: `--lead <session-id>` assigns the project's Lead through `crewmill --project <id> seat assign lead <session>`.
   The command keeps an existing project Lead when no replacement is requested.
   Use `--skip seat` to register the project before its Lead session is ready.
   For a new project with no legacy program, initialize its private seat state once with `crewmill --project <id> seat init` before recycling runs (existing seat state is never overwritten).
   `crewmill --project <id> setup --only lead` does both: it initializes a missing seat state, keeps a seated Lead, seats a Lead session that already runs, or starts one through the runtime (`crewmill seat launch lead --model <route>`) and seats it.
   The project's reviewers and builders are seated afterwards, from its own sessions, with `crewmill --project <id> seat assign g5|g6 <session>` and the roster job.

Give each project of one installation its own `project.team` in `.factory/project.yml`, or the session cap cannot tell their builders apart; `crewmill project each -- true` says so.
Set a cap for the new project with `crewmill project cap <id> <n>` when it must not take all the capacity.

## Give a project an installation of its own

```
crewmill onboard acme/shop --new --name shop --dry-run
crewmill onboard acme/shop --new --name shop
crewmill onboard acme/shop --new --name shop --check
```

The name is lowercase letters, digits and single hyphens, starting with a letter, 24 characters at most.
The parts are `settings` as above, then:

- `checkout`: a clone of the repository in the factory scratch folder, which the installer uses as the project checkout.
- `install`: `FACTORY_INSTALLATION=<name> install.sh`, which makes the home, the jobs, `crewmill-<name>` and `crewmill-task-<name>`.
- `dashboard`: the dashboard installer, with the next free ports from `crewmill installations`.

The separate installation has its own desk: run `crewmill-<name> setup --only lead`, which initializes its seat state and starts and seats its Lead session, or start that session by hand in the Paseo workspace the new `crewmill-<name>` commands use and run `crewmill-<name> seat assign lead <session>` and `crewmill-<name> seat init`.

## Leave out a part, or check one

`--skip <part>...` leaves parts out, for example `--skip seat` when the desk is assigned later, or `--skip settings` when the repository's settings file is merged another way.
`--check` changes nothing, prints `ok` or `missing` for each part and exits 1 when one is missing.
`--dry-run` prints each step and the command it would run, and changes nothing.
`--yes` skips the question before the steps run, for a script.

## Take a project out

```
crewmill offboard shop --join default       # stops serving the project; its home stays
crewmill offboard --new --name shop         # unloads the installation and frees its ports; its home stays
```

The first runs `crewmill project remove`, which refuses to remove the last project of an installation.
The second runs the dashboard installer and the installer with `--uninstall` and then `crewmill installations unregister`.
Both keep the project's home, log and settings; delete them yourself when you are sure.

## When something goes wrong

- A command that stops says which part failed.
  Fix the cause and run the same command again.
- `cannot read <repo>`: `gh auth status` needs access to that repository.
- `use the owner shell or current lead session`: seat the project's first Lead from the owner shell, or use `--skip seat` and assign it later.
- `no installation named ...`: `crewmill installations` lists the installations of this Mac.
