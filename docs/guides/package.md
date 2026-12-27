# Set up from the npm package

The factory packs into an npm package whose `crewmill` command runs setup without a clone of this repository.
This guide is for whoever builds, tries or publishes that package: what it holds, where an installation it makes keeps the factory, and what its command does once one exists.

The package is published as [`crewmill`](https://www.npmjs.com/package/crewmill) on npm, with provenance, and as `aminry/crewmill/crewmill` on Homebrew:

```sh
npx crewmill setup OWNER/REPOSITORY
```

[`package.json`](../../package.json) in the checkout stays `private`, so `npm publish` refuses it there and only the [release workflow](#publish-it) publishes.
To try a change before its release, build the tarball from a checkout and run it from there.

## Build and try the tarball

From a checkout of this repository:

```sh
pnpm pack
```

This writes `crewmill-<version>.tgz`.
Run setup's preview from it in any folder outside a checkout, with your repository in place of `OWNER/REPOSITORY`:

```sh
npm exec --package=/path/to/crewmill-<version>.tgz -- crewmill setup OWNER/REPOSITORY --dry-run
```

`npx` installs the tarball into a folder of its own and runs its `crewmill` command, which runs `crewmill setup` exactly as [`scripts/setup.sh`](../../scripts/setup.sh) does from a checkout: the same steps, previews, questions and answers file.
Drop `--dry-run` to set up for real, as [Getting started](../getting-started.md) describes, with `npm exec --package=/path/to/crewmill-<version>.tgz -- crewmill setup` wherever it says `scripts/setup.sh`.
Whatever a package serves runs with your login, so run only `crewmill` from the registry or a tarball you built, never a similar name.
While setup runs from the package, its messages say to run the package's `crewmill setup` again the way you started it, and name no registry package.

The package needs the Node version in [`.nvmrc`](../../.nvmrc) or newer, and refuses to start on an older one.
Setup's `prerequisites` step checks everything else (pnpm, Python 3, the GitHub CLI and its login).

## What the tarball holds

The `files` list in `package.json` decides it: the `crewmill` command (`bin/crewmill.js`), the factory's `scripts/`, `.nvmrc`, the licence files and the README.
It leaves out every test, test fixture and test helper (`test/` folders, `*.test.ts`, `scripts/testing/`), the example project, staged contract suites, the dashboard's browser-check tools (`dashboard/check*.ts`, `dashboard/fixture.ts`), `scripts/setup.sh` and the lockfile.
[`scripts/factory/test/package.test.ts`](../../scripts/factory/test/package.test.ts) packs the repository on every CI run, lists the tarball's files and fails on any of those, on a `.factory` folder, or on a file Git ignores.

## Where an installation keeps the factory

The package is only the way in: an installation never runs the factory from the package.

| Part | Where | Made and moved by |
| --- | --- | --- |
| The factory the jobs and commands run | `app/` in the installation's home, a clone of this repository at its default branch | The `installation` step's `install.sh`, then `update.sh` on every collect tick |
| The repository the clone comes from | The `repository` URL in the package's `package.json` | `install.sh`, through `project-cli.ts factory-origin` |
| The `crewmill` and `crewmill-task` commands | `~/.local/bin`, wrappers that run `app/` | `install-commands.sh` |
| The package's own copy, for setup before an installation exists | `~/.cache/crewmill-package/<version>-<digest>` (under `$XDG_CACHE_HOME` when set) | `bin/crewmill.js` |

So an installation made from the package is the same as one made from a clone: its app is a Git clone whose `origin` is this repository, it updates to each release whose CI passed, and `app-previous` keeps the last one for rollback ([Architecture](../concepts/architecture.md)).
From a clone, `install.sh` clones the app from the clone's own `origin`; from the package, which has no Git folder, it uses the repository its `package.json` names.

## What the package's command does

```mermaid
flowchart TB
  run["the package's crewmill"] --> has{"an installation's<br/>~/.local/bin/crewmill?"}
  has -->|yes| own["runs that command:<br/>the installation's app"]
  has -->|no| stage["copies the package to<br/>~/.cache/crewmill-package/..."]
  stage --> setup["runs the copy's factory.ts<br/>(setup, --version, ...)"]
  setup --> install["setup's installation step:<br/>install.sh clones app/"]
```

- **With an installation**, it hands every command, its arguments and its exit status to the installation's own `crewmill` (`crewmill-<name>` with `FACTORY_INSTALLATION`, a name install-commands.sh accepts), so an older package does not run its own code against an installation that has its commands.
  The hand-off goes by the command, as from a checkout: a home whose commands are gone (after `install.sh --uninstall`, or an install that stopped before writing them) gets the package's own setup, which finishes or repairs it.
  Only a wrapper `install-commands.sh` wrote counts, so a link to the package at that name is not handed the command back.
- **Without one**, it runs the factory from a copy of the package.
  Node strips TypeScript types only outside `node_modules`, so the command copies the package's files once into `~/.cache/crewmill-package/<version>-<digest>`, beside links to the package's dependencies, and runs `scripts/factory/factory.ts` from there.
  The digest covers the package's files and each dependency's name, version and folder, so the same install of a package always gets the same folder, and a setup preview's commands and its approval digest stay the same from run to run, while two installs of one tarball (npx's cache and a global install) get a copy each.
  A copy whose files no longer match is repaired file by file, each file written beside it and moved in with one rename, and is never removed as a whole, so runs started at the same time, or one already running from it, are not disturbed.
  The folder is outside the factory's scratch root (`~/.cache/crewmill`), whose sweep deletes folders, and any copy in it can be deleted at any time.
  Since the copy is code the command runs, it refuses a `crewmill-package` folder that is a link, another user's, or writable by anyone but its user.

`crewmill --version` prints the version in `package.json`; from a checkout or an installation's app it adds the commit, such as `crewmill 0.0.0 (0123456789ab)`.

## Publish it

Publishing defaults to off.
Set the stable version in the private manifest before landing, wait for push CI on main, then tag that exact commit `v<version>`.
Run [Release](../../.github/workflows/release.yml) manually on that tag for a dry run.
It checks the CI result, makes a temporary public manifest, packs it, previews publication and runs setup from a local install.
The generated formula pins the archive by SHA-256.
The protected publisher rebuilds from the same commit with lifecycle scripts disabled and requires the exact preview digest before publishing.
Only the checksum and formula travel as job outputs, so the rehearsal needs no billed artifact storage.

Only after owner approval, configure the following repository settings before publishing a stable GitHub release.
For the first publication under a name, follow the [owner checklist](#owner-checklist-for-the-first-publication) below.

- Set `NPM_PACKAGE_NAME` (default `crewmill`) and configure npm trusted publishing for this repository and `release.yml` on GitHub-hosted runners.
  Use a public source repository for provenance.
- Prepare an initialized tap with a writable default branch and set `HOMEBREW_TAP` (default `<repository owner>/homebrew-crewmill`).
  Create a protected `release` environment with required owner review and deployment restricted to reviewed release tags.
  Bind the npm trusted publisher to that environment and supply `TAP_TOKEN` as an environment secret with contents write access limited to that tap.
- Set `PUBLISH_RELEASE` to `true` to enable both writes.
  A manual run always rehearses.
  If the tap update fails after publication, use Re-run failed jobs to retry only the tap update.

### Owner checklist for the first publication

These steps were completed for `crewmill` with 0.1.1, and only a first publication under another name needs them again.
After the `v0.1.1` rehearsal passes, keep `PUBLISH_RELEASE` unset until the owner completes these steps.

1. Turn on two-factor authentication for the npm account, since npm refuses to publish or to add a trusted publisher without it.
   Then sign in to the public npm registry with `npm login` and confirm the account with `npm whoami`.
   In a new empty directory outside the checkout, create the two placeholder files and check that `npm pack --dry-run` lists only those files.

   ```sh
   cat > package.json <<'EOF'
   {
     "name": "crewmill",
     "version": "0.0.1-bootstrap.0"
   }
   EOF
   cat > README.md <<'EOF'
   # Crewmill

   This placeholder reserves the package name for trusted publishing.
   The first usable release, 0.1.1, will follow.
   EOF
   npm pack --dry-run
   ```

2. Publish the placeholder under the `bootstrap` tag so npm can register the trusted publisher.
   `npm trust` needs npm 11.15 or later, which `npx` runs without changing the installed npm.
   Verify the repository, workflow and environment with `npm trust list`, then deprecate only the placeholder.

   ```sh
   npm publish --access public --tag bootstrap
   npx -y npm@^11.15.0 trust github crewmill --file release.yml --repo aminry/crewmill --env release --allow-publish
   npx -y npm@^11.15.0 trust list crewmill
   npm deprecate crewmill@0.0.1-bootstrap.0 "Placeholder for trusted publishing. Use crewmill 0.1.1 once released."
   ```

3. Create a fine-grained GitHub token limited to `aminry/homebrew-crewmill` with Contents read and write.
   Save it as the `TAP_TOKEN` secret in the `release` environment of `aminry/crewmill`.
   Tell the lead when both npm trust and the environment secret are ready.

The lead then enables `PUBLISH_RELEASE` and publishes the stable GitHub release for the rehearsed tag.
The owner approves the `release` environment twice on the workflow run, first for npm and then for the tap.
The workflow then publishes `crewmill@0.1.1` as `latest` with provenance and updates the tap.
npm can take several minutes to serve a version after the publish job succeeds.
Compare the SHA-256 of the registry tarball with the rehearsal formula before checking both installs.
