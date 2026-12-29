# Moving development to the public repository

Read this before a public release or the move of development from the private repository to the public one.
The owner decided on 2026-12-23 that all development moves to the public repository and the private one is archived, not deleted.

## What stays true

- The public history is the public repository's own: each release is one new commit on top of the public `main`, and the private history is never pushed.
- No real address of the owner or a seat lands in a public commit: the export uses the owner's name and noreply address, and Factory CI fails a public pull request whose branch commits carry any other author or committer email (`scripts/ci/check-commit-identities.ts`).
  The one exception is the committer Mergify signs its queue drafts' merge commits with, and only with Mergify's bot noreply address as author.
- The commit that lands on the public `main` is the squash commit GitHub makes, whose author email comes from the pull request author's GitHub account settings, not from the branch: the owner's account keeps "Keep my email addresses private" and "Block command line pushes that expose my email" on, and an outside contributor's own public email on their landed commit is their choice.
- No project's name, host, path or issue number appears in the public repository: not in files, commit messages, pull request text, issues or comments the factory or a reviewer posts.
- Not even the name check spells a project's name: `scripts/ci/project-names-policy.json` keeps each name only as a salted SHA-256 of its normalised form, with its length and how it is matched (`scripts/ci/project-names.ts`), so a search of the repository finds no name and the public repository's CI, a fork's run included, refuses the names with no secret.
  The hashes stop reading and searching, not a determined guess: anyone can run the same check over a word list, and a two-letter short name falls to that in seconds, so the policy keeps a name out of sight, not secret.
  A repository variable would hide no more, since a fork's pull request can change the workflow that reads it.
  Add a name with `node scripts/ci/project-names.ts --entry <kind> <name>`, which prints its entry and keeps the name nowhere, and say in the pull request only which kind was added.
- CI runs on GitHub-hosted runners, never on an installation's own machines, so a pull request from a fork runs no code where the owner's login is.
- A project's contract suite does not run in Factory CI, whose logs anyone can read.

## Prerequisites in the private repository

Land each of these through the merge job before the cutover:

1. Factory CI runs on GitHub-hosted runners and needs no secret for a pull request from a fork.
2. A project's contract suite runs on the installation and reports only its result to the factory pull request.
3. The name check covers commit messages, pull request titles and bodies, and the comments the factory and reviewers post on the factory repository, and its policy holds names only as hashes.
4. `AGENTS.md` tells every seat to describe a request in factory terms and to keep a project's evidence in that project's own issues.
5. `.factory/project.yml` holds no installation-local detail: the Claude Code memory folder, the Paseo project ID and the Paseo worktree folder come from the installation (`local` in `crewmill config apply`) or are derived from the checkout and Paseo's listing ([Change a project's operating settings](../guides/operating-settings.md)), and `.factory/crewmill-project.test.ts` keeps them out of the file.

## Rehearse on a scratch installation

1. Make a scratch installation with its own `FACTORY_HOME` under the scratch root, never a live one.
2. Make a scratch public repository: a bare clone of the public repository in the scratch root stands in for GitHub.
3. Run the export and every check below against it, push to the bare clone, and point the scratch installation's app and product clones at it.
4. Run one `update.sh` there and confirm it installs the exported commit only once its CI result reads as passed (a scratch repository has none, so expect it to stay on its release and say why).
5. Record each command and its result in the cutover pull request.

## Export the release

Work in a separate clone of the private repository, not in a worktree.

1. Prepare the cutover pull request, but never land it on the private `main`.
   It replaces the private repository's name with `aminry/crewmill` in `.factory/project.yml` (`product.repo`, `factory.repo` and `factory.landing.issueRepo`, which `.factory/crewmill-project.test.ts` keeps equal).
   Landing it would install the flip on every installation within about 10 minutes, while their app and product clones still track the private repository: each would drop its operating settings for this project and read and write the public repository before it is set up.
   Rebase it on the final private `main`, get the review gates the active policy requires on that head, and use its approved head as the release source.
   It stays a draft with the `hold` label until it is closed, and is never marked ready.
   `.mergify.yml` names no repository, since Mergify's `from-fork` tells a fork from a branch.
2. Read the public `main` SHA with `git ls-remote https://github.com/aminry/crewmill refs/heads/main`.
3. Export on top of it into a new folder under the scratch root:

   ```sh
   bash scripts/ci/export-public-release.sh \
     --parent https://github.com/aminry/crewmill <public-main-sha> \
     <cutover-head-sha> <scratch-root>/public-release
   ```

   The script refuses a public `main` that moved, a source tree the public `main` already holds, and an identity that is not one name and one address.
   `--identity '<name> <email>'` overrides the owner's identity.
4. Check the exported commit from inside the export:

   ```sh
   cd <scratch-root>/public-release
   python3 -I <private-clone>/scripts/ci/check-project-names.py
   node <private-clone>/scripts/ci/check-private-details.ts --release <owner>/<private-repository> HEAD
   node <private-clone>/scripts/ci/check-commit-identities.ts HEAD^ HEAD
   git log --format='%an <%ae> | %cn <%ce> | %s' -3
   ```

   The release scan keeps `.factory/`, which the private repository's own CI skips, so it fails while the project file still names the private repository.
5. Ask G6 to reproduce the export from the same two SHAs and compare the tree ID the script printed.

## Before the owner's go

With the lead, on each installation, after the scratch rehearsal:

1. Copy the installation's operating settings for this project to the public name: they are kept per repository (`operations-<owner>%2F<name>.json` in the installation folder), and nothing reads the copy until the switch, so this is safe in advance.
   Check with `crewmill config show` once the installation runs the public release.
2. Set `commitIdentity` in this project's installation settings before starting seats on the public repository.
   Put `{"commitIdentity":{"name":"<public name>","email":"<GitHub noreply address>"}}` with the owner's public details in a private patch file outside the checkout.
   Run `crewmill config apply --file <patch> --reason 'Use the public commit identity'` for the project and check `crewmill config show`.
   Each new session gets the author and committer name and email, even in fresh clones.
   Restart existing seats through the lead to pick up the setting.
   The session's Git pre-push hook checks new commits against the same address rule as CI and names any commit to rewrite before retrying.
   Run `crewmill doctor` to check for a public project missing the setting.
   Applying `{"commitIdentity":null}` restores the machine defaults for new sessions.

3. Set the public identity in each existing seat clone and each installation's product clone before the first public commit:

   ```sh
   git -C <clone> config user.name '<public name>'
   git -C <clone> config user.email '<GitHub noreply address>'
   ```

   Hold the public cutover until the job that saves unfinished work on recycle and the job that reverts a broken main branch both use the public identity and check their commits before pushing.
   Both jobs run outside sessions and bypass Git hooks.
   The revert job creates a fresh checkout, so configuring the product clone alone cannot cover it.

## Push and set up the public repository

Only after the owner's explicit go for this release:

1. Push the exported commit as a fast-forward: `git -C <scratch-root>/public-release push https://github.com/aminry/crewmill main`.
   Never force-push the public `main`.
2. Set up the public repository:
   - the `main` ruleset requires a pull request, the squash method and `Factory CI result`, and blocks force pushes and deletion;
   - Actions: workflows get a read-only `GITHUB_TOKEN`, and a workflow run from a first-time or outside contributor's fork needs approval;
   - no repository or environment secrets, and no self-hosted runner registered to the repository;
   - Mergify installed with the same `.mergify.yml` and the `FACTORY_MERGE_QUEUE` variable set once the merge job runs there;
   - private vulnerability reporting stays on;
   - the owner's GitHub account keeps "Keep my email addresses private" and "Block command line pushes that expose my email" on, since the squash commit's author email comes from there.
3. Copy each open issue that is still current, reworded as a generic factory capability, with no project name, path or number and with the original's labels.
   Note the new number on the private issue, then close the private one.
4. Before a branch moved from the private repository opens its public pull request, rewrite its `Fixes:` and `Refs:` lines to the new public issue numbers: `Fixes: issue N` names no repository, so an unchanged line would close the unrelated public issue N.

## Switch the installations

With the lead, one installation at a time, in one window straight after the public push and setup:

1. Hold the installation's update and tick jobs with the lead, or do steps 2 and 3 before its next tick, so no installation runs between the push and the switch with one remote public and the other private.
2. Point the installation's app at the public repository: `git -C <installation>/app remote set-url origin https://github.com/aminry/crewmill.git`.
   The next `update.sh` fetches the public `main`, waits for its CI result and publishes it as a new release; the public `main` does not descend from the installed commit, which `update.sh` accepts.
3. Point this repository's product clone in the installation at the public repository the same way, then let the jobs run again.
4. Ask each project's lead to change `factory.repo` in its own project file to the public repository in one pull request of its own.
5. Confirm with `crewmill status`, `crewmill config show` and one `crewmill review` dry run that the factory reads and writes only the public repository, with this project's operating settings in place.
6. Confirm that the first public pull request's Factory CI log shows `Commit identities check passed.` from the commit email step, not a skip: the step runs only on a public repository, so no private run exercises it.
7. Close the cutover pull request on the private repository: the public `main` holds it, and the private `main` never gets the flip.

## Lessons from the first cutover

- Switch an installation only once `Factory CI result` passed on the exported commit on the public `main`: until then `update.sh` installs the newest commit whose CI passed, which can be an older release that refuses the current project files.
- Change this project's `repo` in the installation's `projects.json` to the public repository in the same switch: otherwise the public text guard reads the factory's own name as another project's and refuses every post on the public repository.
- Give the merge queue app access to the public repository before the first pull request is pushed: Mergify queues only a head whose push it saw, and holds an earlier one at "Waiting to learn when the head commit was pushed" until it is dequeued and queued again.

## Turn on pull requests from forks

Forks stay off (`factory.forks` unset) until every item below has landed, and the lead switches them on in a pull request of its own:

1. Factory CI and `Public text` run on GitHub-hosted runners in the public repository, with no secret.
2. The contract suites run on the installation, and a fork's head, or a queue draft holding one, runs only once G6 approved that exact head and the lead released it (`crewmill fork-release`).
3. The contract runs list the factory's own pull requests from a complete, paginated search of its head repository, track only the 20 newest forks and hold the rest with no reads, and `crewmill status` shows how many are held.
4. A fork's `Fixes:` lines close only the issues the lead linked to it (`crewmill fork-link`), the merge job refuses a fork whose GitHub `closingIssuesReferences` hold any other issue, and Mergify's fork rule squashes a fork to its title and number, with no body, trailer or commit message of its own.
5. The fork follow-ups G6 asked for on the fork boundary have landed: no reader takes an owner from a fork's body or branch, and the merge job refuses a fork whose body has owner-marker lines.

## Tell the project leads

Send each project lead one line: the factory repository is now `aminry/crewmill`, links to the private repository's issues and pull requests stay readable but frozen, new factory requests go to the public repository in factory terms, and their project evidence stays in their own issues.

## Archive the private repository

After every installation reads the public repository and one pull request has landed there:

1. Confirm no open pull request or claimed issue is left in the private repository.
2. Archive it in its settings (`gh repo archive <owner>/<private-repository>`), which keeps every link readable.
   Never delete it.

## Roll back

- Before the push, delete the scratch export; nothing public changed.
- After the push and before an installation switches, nothing reads the public repository; fix forward there with a pull request, never a force push.
- After an installation switches, point its app and product clone back at the private repository with `git remote set-url` and let the next `update.sh` reinstall the private `main`; a release already installed keeps working meanwhile.
- An archived repository can be unarchived in its settings, so the private repository stays a fallback until the owner says otherwise.
