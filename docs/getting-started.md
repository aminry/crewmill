# Getting started

This tutorial takes one GitHub repository from nothing to a factory that picks up its issues, builds them, reviews them and lands them.
It takes about an hour, most of it reviewing the onboarding pull request.

```mermaid
flowchart LR
  a["1. Prepare the Mac"] --> b["2. Onboard the repository"]
  b --> c["3. Install the factory"]
  c --> d["4. Seat the desk"]
  d --> e["5. Start the task runner"]
  e --> f["6. File the first issue"]
```

## 1. Prepare the Mac

The factory runs on macOS.
Install Git, the GitHub CLI, the Node version in [`.nvmrc`](../.nvmrc), the pnpm version in [`package.json`](../package.json), and [Paseo](https://github.com/getpaseo/paseo) with a working Codex provider for onboarding.
Sign in with `gh auth login` using an account that can create branches and pull requests in your repository.
The repository needs an initial commit and a working CI workflow.

Clone the factory and install its pinned dependencies:

```sh
git clone https://github.com/aminry/crewmill.git
cd crewmill
pnpm install --frozen-lockfile
```

## 2. Onboard the repository

Replace `OWNER/REPOSITORY` with your repository:

```sh
node scripts/factory/factory.ts init OWNER/REPOSITORY
```

The command opens one isolated Paseo session in a scratch checkout and waits for its draft pull request on `factory/onboard`.
A fixed brief asks the session to use the repository's CI, add the project file and agent notes, and put the labels and the review and merge policy in the same pull request.
Review that pull request's CI changes and apply repository settings with the repository's own settings automation or the pull request's administrator checklist.
The pull request stays a draft for review.

The command fetches the pull request's exact commit and validates `.factory/project.yml` with the schema and checks of normal startup.
It reads Git objects and never checks out or runs the pull request's code.
Run it again to revalidate an open draft after edits, or to wait for a session that is still running.
If the session finishes without a pull request, inspect and resume it in Paseo, or archive it before starting a new attempt.

The project owns its CI commands, roles, review requirements and merge settings.
[Configure a project](guides/project-file.md) explains every part of the file the pull request adds, and [the example configuration](../scripts/factory/example-project/.factory/project.yml) shows a complete one.
Review the draft, wait for its CI, follow the administrator checklist in its description, and merge it.

## 3. Install the factory

From the factory checkout, point the installer at a clone of your repository:

```sh
git clone https://github.com/OWNER/REPOSITORY.git ../project-checkout
FACTORY_PRODUCT_REPO="$PWD/../project-checkout" scripts/factory/install.sh
```

The installer creates the home (`~/.local/share/crewmill`), a separate clone of the project repository as `product/`, the live `app/` link, the `crewmill`, `crewmill-task` and `crewmill-slots` commands and the collect job.
Then install the further jobs you want, from the same checkout:

```sh
scripts/factory/watch/install.sh
scripts/factory/dashboard/install.sh
scripts/factory/cost/install.sh
scripts/factory/backup/install.sh
```

The recycle, resets, sweep and workspace-sweep installers take `off`, `dry` or `on`, and `dry` prints what the job would do without starting or changing anything.
`scripts/factory/install.sh --uninstall` removes the launchd agents and wrappers and keeps the event log.

An installed factory has the `crewmill` command, so later projects onboard with `crewmill init OWNER/REPOSITORY`, or join this installation with `crewmill onboard` ([Put a project under the factory](guides/onboarding.md)).

## 4. Seat the desk

The desk (the lead) is the one agent session you talk to.
Start a Paseo session for it with the project's team label, then seat it and initialize the seat state once:

```sh
crewmill seat assign lead <session-id>
crewmill seat init
```

## 5. Start the task runner

Run the task runner dry first: it logs which seat it would start for which issue, and starts nothing.

```sh
scripts/factory/recycle/install.sh dry
```

Read its log, then switch it on.
`on` also starts the review job, which starts queued reviews in free review slots.

```sh
scripts/factory/recycle/install.sh on
```

## 6. File the first issue

Open an issue in the repository with the labels the project file declares for a task: a wave, an epic and the role of the builder seat that should take it.
On its next pass the task runner starts a fresh builder session for it.
Follow it with:

```sh
crewmill status
```

or on the dashboard.
The builder opens a draft pull request, asks the review gates the policy requires, and marks it ready once approved; the merge queue lands it.

## Next steps

- [How the factory works](concepts/overview.md): the parts and the life of a task.
- [Operate an installation](guides/operating.md): the day-to-day commands and switches.
- [Change a project's operating settings](guides/operating-settings.md): more seats, caps and routing.
