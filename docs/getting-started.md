# Getting started

Once the owner confirms the first public release under the default name, start with Node and npm on a fresh machine and run:

```sh
npx crewmill setup OWNER/REPOSITORY
```

**Publishing is off.**
Until the owner confirms the name and release, use the checkout instructions below to avoid running an unrelated registry package.
After publication, repeat the same npx command at step 4.
With the default Homebrew tap, `brew install aminry/crewmill/crewmill` installs the same version and its Node and pnpm prerequisites.

This tutorial takes one GitHub repository from nothing to a factory that picks up its issues, builds them, reviews them and lands them.
One command does the setup, `scripts/setup.sh`, and it asks before every change it makes.
Most of your time goes into reviewing the onboarding pull request.

```mermaid
flowchart LR
  a["1. Prepare the machine"] --> b["2. Run setup"]
  b --> c["3. Merge the onboarding pull request"]
  c --> d["4. Run setup again"]
  d --> e["5. Switch the task runner on"]
  e --> f["6. File the first issue"]
```

## 1. Prepare the machine

The factory runs on macOS, or on Linux with systemd, which runs its jobs there as your user's units.
On Linux, run setup in a login session where `systemctl --user` answers, and run `loginctl enable-linger` once, so the jobs keep running after you log out.
Setup checks everything it needs and says how to install what is missing, but it starts from four things it cannot install for you:

- Git, the Node version in [`.nvmrc`](../.nvmrc) or newer, and pnpm, which the setup script itself runs on.
- Something to run the agent sessions: [Paseo](https://github.com/getpaseo/paseo) with its daemon running and at least one provider account signed in (Claude or Codex), or a provider CLI signed in (Claude Code's `claude`, Codex's `codex` or Antigravity's `agy`), which the factory's own standalone runtime runs without Paseo.
  The `runtime` step suggests Paseo when its daemon runs, and the standalone runtime otherwise.
- A GitHub account with admin access to the repository, since setup writes its labels, branch ruleset and merge settings.
- A repository with an initial commit and a CI workflow that runs on its pull requests.

## 2. Run setup

Clone the factory and run its setup script with your repository in place of `OWNER/REPOSITORY`:

```sh
git clone https://github.com/aminry/crewmill.git
cd crewmill
scripts/setup.sh OWNER/REPOSITORY
```

The script installs the factory's pinned dependencies and runs `crewmill setup` from this checkout.
To run setup without a clone, from the factory's npm package, see [Set up from the npm package](guides/package.md).
Setup works through its steps in order.
Each step says what it found, asks what it cannot detect (with a suggestion you take with Enter), summarizes each change with full details on request, and asks before it makes them.
It stops at the first step that fails, with the fix to apply, and keeps your answers, so running the same command again resumes where it stopped.

To read every step's findings and preview first without changing anything, add `--dry-run`.

The first run stops at the `project-file` step.
That step writes a starter `.factory/project.yml` from the preset you choose and the CI checks it finds, adds starter agent notes where the repository has none, and opens the onboarding pull request on the `factory/onboard` branch.
It runs no agent session; the `custom` preset instead sends you to `crewmill init`, which has an agent session write the file.

## 3. Merge the onboarding pull request

The project file is how the repository tells the factory its CI checks, builder seats, review policy and merge settings.
[Configure a project](guides/project-file.md) explains every part of it, and [the example configuration](../scripts/factory/example-project/.factory/project.yml) shows a complete one.
Review the pull request, change what you want on its branch, wait for its CI, and merge it.

## 4. Run setup again

Run the same command from the factory checkout:

```sh
scripts/setup.sh OWNER/REPOSITORY
```

Run it from your own terminal: the `lead` step seats the lead, which only the owner's shell may do, so it refuses inside an agent session.
The run goes through the remaining steps:

| Step | What it does |
| --- | --- |
| `installation` | Asks where your project's own checkout goes (it suggests a folder beside the factory checkout), clones it there, and installs the factory: its home in `~/.local/share/crewmill`, the `crewmill` and `crewmill-task` commands, and the collect job. The factory keeps that checkout, since its program folder and the builders' worktrees live there. |
| `accounts` | Asks which provider accounts serve the builders, the reviewers and the lead, from a routing preset. |
| `github-settings` | Creates the labels, sets the merge method, writes the default branch ruleset and the repository variables, and on a public repository makes every outside contributor's fork pull request wait for approval before its workflows run. |
| `merge-queue` | Suggests how pull requests land (no queue, GitHub's merge queue or Mergify) from the repository's last 14 days, and sets that up. |
| `lead` | On Paseo, registers your project's checkout as a Paseo project when it is not one yet; then starts the lead session (the desk you talk to) on the checkout on the model you choose, seats it and initializes the seat state. |
| `first-work` | Lists the open task issues, or prints a template for the first one. |
| `jobs` | Installs the factory's jobs for the preset (launchd agents on macOS, systemd user units on Linux), with the task runner `dry`; on the standalone runtime, first the supervisor that runs every session's turns. |
| `state` | Checks the product checkout, the owner keys and the runner exposure of a public repository. |
| `verify` | Waits for the task runner's first dry pass and shows what it logged. |

From here on the `crewmill` command exists: `crewmill setup` runs setup again and `crewmill doctor` checks every step without changing anything.

Talk to the lead in the Paseo app, or, on the standalone runtime, in a terminal:

```sh
crewmill chat
```

Each line you type goes to the lead, and its replies show as they come; Ctrl-D leaves.

## 5. Switch the task runner on

The task runner starts a fresh builder session for each open task issue a builder seat can take, and `dry` only logs what it would start.
Once its first dry pass finishes, the `verify` step asks whether to switch it on.
In the terminal wizard, Enter enables paid builder sessions on open task issues.
Choose No to keep it dry.
Setup asks again on each dry run that passes verification.
Use the arrow keys to select, Space to toggle multiple accounts and Enter to accept the selection or approve changes.

To read the dry pass's log first and switch it on later, run:

```sh
crewmill setup --only verify
```

## 6. File the first issue

Open an issue in the repository with the labels the template from the `first-work` step names: a wave, an epic and the role of the builder seat that should take it.
You can also ask the lead to plan the work and file the issues.
On its next pass the task runner starts a builder session for the issue.
Follow it with:

```sh
crewmill status
```

or, with the `team` preset's jobs, on the dashboard.
The builder opens a draft pull request, asks the review gates the policy requires, and marks it ready once approved; the factory's merge job lands it.

## Set up without questions

Setup also runs from a script with an answers file, a YAML mapping keyed by question ID:

```sh
scripts/setup.sh OWNER/REPOSITORY --answers setup.yml --yes
```

A run with an answers file stops at the first question the file does not answer and names its ID.
`--plan --json` prints every question with its suggestion and reason.
The `taskRunner` approval is never kept between runs, so put it in the answers file each time you want a yes.

## Next steps

- [How the factory works](concepts/overview.md): the parts and the life of a task.
- [Put a project under the factory](guides/onboarding.md): a second project, or an installation of its own.
- [Operate an installation](guides/operating.md): the day-to-day commands and switches.
- [Change a project's operating settings](guides/operating-settings.md): more seats, caps and routing.
