#!/usr/bin/env bash
# The first install of the factory on a Mac, or on Linux with systemd, from a
# fresh clone of this repository (docs/getting-started.md). The `crewmill`
# command does not exist yet, so this checks what the factory's own code needs
# to start (the system, Git, Node at the .nvmrc version or newer, and pnpm),
# installs the pinned dependencies, and runs `crewmill setup` from this
# checkout. Setup's own `prerequisites` step then checks the rest (Python 3,
# the GitHub CLI and its login) and every later step.
#
#   scripts/setup.sh OWNER/REPOSITORY             the wizard, in a terminal
#   scripts/setup.sh OWNER/REPOSITORY --dry-run   every step's preview, no changes
#   scripts/setup.sh --answers setup.yml --yes    no questions, for scripts
#
# Every argument goes to `crewmill setup` as it is. Run it again after a step
# stops (for the onboarding pull request, a merge): it resumes where it stopped.
# FACTORY_INSTALLATION=<name> makes a separate, named installation.
set -euo pipefail
root=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)

if [[ ${1:-} == -h || ${1:-} == --help ]]; then
  sed -n '2,16p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit 0
fi

missing=()
need() {
  missing+=("$1: $2")
}

# On Linux the jobs are systemd user units (scripts/factory/platform/systemd.ts).
system=$(uname -s)
case $system in
  Darwin)
    git_hint='xcode-select --install (or brew install git)'
    node_hint='brew install node'
    upgrade_hint='brew upgrade node'
    pnpm_hint='brew install pnpm (or corepack enable pnpm)'
    ;;
  Linux)
    command -v systemctl >/dev/null 2>&1 || {
      echo 'setup.sh: on Linux the factory runs its jobs as systemd user units, and this system has no systemctl' >&2
      exit 1
    }
    git_hint="sudo apt install git (or your system's package manager)"
    node_hint='install it with your Node version manager'
    upgrade_hint='install a newer one with your Node version manager'
    pnpm_hint='corepack enable pnpm'
    ;;
  *)
    echo "setup.sh: the factory runs on macOS, or Linux with systemd (this is $system)" >&2
    exit 1
    ;;
esac
command -v git >/dev/null 2>&1 || need git "$git_hint"

# Node at the version .nvmrc names, or newer, as the prerequisites step checks.
required=$(tr -d '[:space:]v' <"$root/.nvmrc")
if ! command -v node >/dev/null 2>&1; then
  need node "$node_hint (setup needs Node $required or newer)"
else
  current=$(node -p 'process.versions.node')
  IFS=. read -r want_major want_minor want_patch <<<"$required"
  IFS=. read -r have_major have_minor have_patch <<<"$current"
  if ((have_major < want_major ||
    (have_major == want_major && (have_minor < want_minor ||
      (have_minor == want_minor && have_patch < want_patch))))); then
    need node "Node $current is older than $required from .nvmrc: $upgrade_hint, or install $required with your Node version manager"
  fi
fi
command -v pnpm >/dev/null 2>&1 || need pnpm "$pnpm_hint"

if ((${#missing[@]})); then
  echo 'setup.sh: install these first, then run scripts/setup.sh again:' >&2
  for line in "${missing[@]}"; do
    echo "  $line" >&2
  done
  exit 1
fi

echo "setup.sh: installing the factory's pinned dependencies in $root"
# From the clone, not with --dir: Corepack picks the pnpm version from the
# package.json of the folder it runs in, and outside the clone it takes its
# latest, which refuses the clone's pinned packageManager.
(cd "$root" && pnpm install --frozen-lockfile)

echo 'setup.sh: running crewmill setup from this checkout'
status=0
node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$root/scripts/factory/factory.ts" setup "$@" || status=$?
# Setup's own messages say `crewmill setup`, which exists once the installation
# step has made it; until then this script is the way back in.
command=crewmill${FACTORY_INSTALLATION:+-$FACTORY_INSTALLATION}
if ((status)) && ! command -v "$command" >/dev/null 2>&1 && [[ ! -x $HOME/.local/bin/$command ]]; then
  echo "setup.sh: the current step was not applied; run scripts/setup.sh again with the same arguments to resume" >&2
fi
exit "$status"
