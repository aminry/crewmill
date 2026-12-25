# Putting a project under the factory

This guide puts a GitHub repository under the factory, for the first project on a Mac or for one more.
It covers the two places a project can go: into an installation that already runs on this Mac, or into an installation of its own.
The commands are `scripts/setup.sh` and `crewmill setup` for an installation, and `crewmill onboard` and `crewmill offboard` for a project that joins or leaves one.

## Choose where the project goes

The first project on a Mac takes the default installation: follow [Getting started](../getting-started.md).

Join an installation when the project should share the dashboard, provider accounts and the Mac's session capacity with the projects already there.
Each project keeps its own desk, home, event log, roster, claims and checkout, and the installation runs the jobs once for each project in its priority order.

Take an installation of its own when the project must share nothing: its own home, jobs, commands (`crewmill-<name>`, `crewmill-task-<name>`), dashboard and ports, and its own desk.
See [Several installations on one Mac](installations.md#several-installations-on-one-mac) for what an installation owns.

Either way, nothing is deleted when a project leaves: its home and event log stay on disk.

## What you need

- A repository you can administer with the GitHub CLI (`gh auth status`), with an initial commit and a CI workflow.
- A checkout of the factory, whose `scripts/setup.sh` makes an installation; joining one also needs its `crewmill` command.
- Your own terminal for seating a project's lead: `crewmill setup` and `crewmill seat` refuse to seat one from inside an agent session other than the current lead.

## Give a project an installation of its own

From a checkout of the factory, name the installation and run setup for the repository:

```sh
FACTORY_INSTALLATION=shop scripts/setup.sh acme/shop
```

The name is lowercase letters, digits and single hyphens, starting with a letter, 24 characters at most.
Setup runs as [Getting started](../getting-started.md) describes, for that installation only: its home is `~/.local/share/crewmill-shop`, its commands are `crewmill-shop` and `crewmill-task-shop`, and its launchd jobs are labelled `io.github.crewmill-shop.*`.
Its `installation` step asks where the project's own checkout goes, which cannot be inside the factory scratch root (`~/.cache/crewmill`) or the installation's home.
Once it has run, `crewmill-shop setup` runs setup again and `crewmill-shop doctor` checks it.

`crewmill onboard acme/shop --new --name shop --checkout <path>` makes the same installation with its dashboard, from the `crewmill` command of the default installation.
`--checkout` names where the project's own checkout goes, by the same rules: never in or above the scratch root or an installation's home, and not your home folder itself.
Left out, a run at the terminal asks for it, and a run with `--yes` stops before it changes anything; once the installation is made, later runs find the checkout it keeps.

When the default installation already serves another repository, `scripts/setup.sh` without a name stops at the `installation` step and names both ways on: this one, or joining that installation.

## Join an installation

Open and merge the repository's onboarding pull request first, as the `project-file` step of setup does for a first project:

```sh
crewmill setup acme/shop --only project-file
```

Then join the installation:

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

Once the project is registered, apply the repository's labels, ruleset and merge settings and check the rest:

```sh
crewmill --project shop setup --only github-settings
crewmill --project shop doctor
```

Give each project of one installation its own `project.team` in `.factory/project.yml`, or the session cap cannot tell their builders apart; `crewmill project each -- true` says so.
Set a cap for the new project with `crewmill project cap <id> <n>` when it must not take all the capacity.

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

- A command that stops says which part or step failed and the fix to apply.
  Fix the cause and run the same command again: setup keeps its answers and resumes, and `scripts/setup.sh` says so while the `crewmill` command does not exist yet.
- `installation default serves <repo>, not <repo>`: the default installation already serves another repository; join it, or give the project an installation of its own with `FACTORY_INSTALLATION=<name>`.
- `the checkout cannot be in or above the factory scratch root`: answer the `checkout` question with a folder outside `~/.cache/crewmill` and the installation's home.
- `installation: not made, since .factory/project.yml is not on <default branch> yet`: merge the onboarding pull request, then run setup again.
- `cannot read <repo>`: `gh auth status` needs access to that repository.
- `use the owner shell or current lead session`: run setup, or seat the project's first Lead, from your own terminal rather than an agent session, or use `--skip seat` and assign it later.
- `no installation named ...`: `crewmill installations` lists the installations of this Mac.
