#!/usr/bin/env bash
# The first install of the factory on a Mac, from a fresh clone of this
# repository (docs/getting-started.md). The `crewmill` command does not exist
# yet, so this checks what the factory's own code needs to start (macOS, Git,
# Node at the .nvmrc version or newer, and pnpm), installs the pinned
# dependencies, and runs `crewmill setup` from this checkout. Setup's own
# `prerequisites` step then checks the rest (Python 3, the GitHub CLI and its
# login) and every later step.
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

if [[ $(uname -s) != Darwin ]]; then
  echo "setup.sh: the factory runs on macOS (this is $(uname -s))" >&2
  exit 1
fi
command -v git >/dev/null 2>&1 || need git 'xcode-select --install (or brew install git)'

# Node at the version .nvmrc names, or newer, as the prerequisites step checks.
required=$(tr -d '[:space:]v' <"$root/.nvmrc")
if ! command -v node >/dev/null 2>&1; then
  need node "brew install node (setup needs Node $required or newer)"
else
  current=$(node -p 'process.versions.node')
  IFS=. read -r want_major want_minor want_patch <<<"$required"
  IFS=. read -r have_major have_minor have_patch <<<"$current"
  if ((have_major < want_major ||
    (have_major == want_major && (have_minor < want_minor ||
      (have_minor == want_minor && have_patch < want_patch))))); then
    need node "Node $current is older than $required from .nvmrc: brew upgrade node, or install $required with your Node version manager"
  fi
fi
command -v pnpm >/dev/null 2>&1 || need pnpm "brew install pnpm (or corepack enable pnpm)"

if ((${#missing[@]})); then
  echo 'setup.sh: install these first, then run scripts/setup.sh again:' >&2
  for line in "${missing[@]}"; do
    echo "  $line" >&2
  done
  exit 1
fi

echo "setup.sh: installing the factory's pinned dependencies in $root"
pnpm --dir "$root" install --frozen-lockfile

echo 'setup.sh: running crewmill setup from this checkout'
status=0
node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$root/scripts/factory/factory.ts" setup "$@" || status=$?
# Setup's own messages say `crewmill setup`, which exists once the installation
# step has made it; until then this script is the way back in.
command=crewmill${FACTORY_INSTALLATION:+-$FACTORY_INSTALLATION}
if ((status)) && ! command -v "$command" >/dev/null 2>&1 && [[ ! -x $HOME/.local/bin/$command ]]; then
  echo "setup.sh: $command does not exist yet: run scripts/setup.sh again with the same arguments to resume" >&2
fi
exit "$status"
