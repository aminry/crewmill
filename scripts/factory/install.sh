#!/usr/bin/env bash
# Install the factory on this Mac (step1-design.md section 1, step2-design.md),
# once the factory code is on main. Under the factory home:
# - app, a link to the prepared checkout of origin/main: the code the jobs run;
# - product, a separate clone of the product repository at origin/main: what they read and
#   where they run, so gh, the roster and the ledger resolve to the product;
# and:
# - ~/.local/bin/crewmill-task and crewmill, which run the app's code;
# - the collectors' launchd agent (tick.sh, every 2 minutes).
#
#   install.sh
#   install.sh --uninstall              removes the agents and wrappers, keeps the log and state
#
# Run it from any checkout of this repository; running it again updates it all.
# The first install needs FACTORY_PRODUCT_REPO=<a checkout of the product repository>,
# unless it replaces an app from before the split, which was such a worktree.
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
require_own_home "$factory_scripts"
load_factory_bootstrap "$factory_scripts" --skip-legacy
home=${FACTORY_HOME:-$HOME/$project_home}
app="$home/app"
product="$home/product"
source=$(CDPATH='' cd -- "$factory_scripts/../.." && pwd -P)
bin="$HOME/.local/bin"
agents="$HOME/Library/LaunchAgents"
read_project() {
  FACTORY_PRODUCT_DIR="$product" load_factory_project "$factory_scripts"
  collect="${project_jobs}collect"
  # A named installation has none: an empty array, which bash 3.2 (the Mac's) does not
  # let `set -u` expand, so every use below guards it.
  read -r -a retired_agents <<< "$project_retired_jobs"
}

remove_agent() {
  local label=$1
  local service
  service="gui/$(id -u)/$label"
  launchctl bootout "$service" 2>/dev/null || true
  if launchctl print "$service" >/dev/null 2>&1; then
    echo "install.sh: could not unload $label" >&2
    return 1
  fi
  rm -f "$agents/$label.plist"
}

if [[ ${1:-} == --uninstall ]]; then
  read_project
  for label in "$collect" ${retired_agents[@]+"${retired_agents[@]}"}; do
    remove_agent "$label"
  done
  bash "$factory_scripts/install-commands.sh" "$home" --uninstall
  echo "removed the launchd agents and the wrappers; $home is kept"
  # `crewmill offboard --new` sets FACTORY_OFFBOARD and frees the ports in its next step, so the line would be untrue there.
  if [[ -n ${FACTORY_INSTALLATION:-} && -z ${FACTORY_OFFBOARD:-} ]]; then
    # Its ports stay reserved for it: its settings keep them, and installing again must find the same ones.
    echo "its dashboard ports stay reserved; \`crewmill installations unregister $FACTORY_INSTALLATION\` frees them"
  fi
  exit 0
fi
if (( $# )); then
  echo 'usage: install.sh [--uninstall]' >&2
  exit 2
fi

# The checkout's main repository.
repository_of() {
  local common
  common=$(git -C "$1" rev-parse --path-format=absolute --git-common-dir)
  dirname "$common"
}

# Select and validate the intended product before creating any installation paths.
before="$home/app-before-split"
repository=
if [[ ! -d $product ]]; then
  repository=${FACTORY_PRODUCT_REPO:-}
  if [[ -z $repository ]]; then
    for worktree in "$before" "$app"; do
      if [[ -f $worktree/.git ]]; then
        repository=$(repository_of "$worktree")
        break
      fi
    done
  fi
  [[ -n $repository ]] || {
    echo "install.sh: set FACTORY_PRODUCT_REPO to a checkout of the project repository" >&2
    exit 1
  }
fi

# Fetch first: the guard below and the product clone must read the same commit,
# or a checkout from before the declaration hides the old installation.
selected=${repository:-$product}
project_product_base=$(project_default_branch "$factory_scripts" "$selected")
git -C "$selected" fetch --quiet origin "$project_product_base"

# The home migration also repairs registered worktrees and release links.
FACTORY_PRODUCT_DIR="$selected" load_factory_bootstrap "$factory_scripts"
legacy_home="$HOME/$project_legacy_home"
# Copying the old home does not retire it: its jobs still run from there, and the
# cutover refuses two homes too.
if [[ -n "$project_legacy_home" && $home == "$HOME/$project_home" && $home != "$legacy_home" && -d $legacy_home ]]; then
  if [[ -e $home/events.jsonl ]]; then
    echo "install.sh: move the existing factory installation, do not copy it: both $legacy_home and $home exist. Keep the one with the current event log, move the other aside, then run this again." >&2
  else
    echo "install.sh: move the existing factory installation at $legacy_home before installing at $home" >&2
  fi
  exit 1
fi
# Without any declaration, never start a second default installation either.
if [[ -z ${FACTORY_INSTALLATION:-} && $home == "$HOME/$project_home" ]]; then
  other=$(node --disable-warning=ExperimentalWarning --experimental-strip-types \
    "$factory_scripts/project-cli.ts" other-installation)
  if [[ -n $other ]]; then
    echo "install.sh: move the existing factory installation at $other before installing at $home" >&2
    exit 1
  fi
fi

mkdir -p "$home" "$bin" "$agents"
chmod 700 "$home"
# Moves a checkout to exactly origin/main.
latest() {
  git -C "$1" fetch --quiet origin "$2"
  git -C "$1" checkout --quiet --force --detach "origin/$2"
  git -C "$1" clean -fdq
}

# Before the split the app was a worktree of the product (its .git is a file). It
# is kept beside the new one, so that the old install can be put back.
if [[ -f $app/.git ]]; then
  git -C "$(repository_of "$app")" worktree move "$app" "$before"
fi
if [[ ! -d $product ]]; then
  (
    origin=$(git -C "$repository" config --local --get remote.origin.url)
    program_root=$(repository_of "$repository")
    product_candidate=$(mktemp -d "$home/product-candidate.XXXXXXXX")
    trap 'rm -rf -- "$product_candidate"' EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    git clone --quiet --no-local --no-checkout --single-branch \
      --branch "$project_product_base" -- "$origin" "$product_candidate"
    git -C "$product_candidate" remote set-head origin "$project_product_base"
    git -C "$product_candidate" config --local crewmill.programRoot "$program_root"
    git -C "$product_candidate" checkout --quiet --detach "origin/$project_product_base"
    # Rename to the exact path, even if another install created it meanwhile.
    python3 -I -c 'import os, sys; os.rename(sys.argv[1], sys.argv[2])' "$product_candidate" "$product"
  )
fi
project_product_base=$(project_default_branch "$factory_scripts" "$product")
if [[ -d $app ]]; then
  FACTORY_HOME="$home" bash "$factory_scripts/update.sh"
else
  latest "$product" "$project_product_base"
  candidate=$(mktemp -d "$home/app-release.XXXXXXXX")
  cleanup_candidate() {
    if [[ ! $app -ef $candidate && ! $home/app-previous -ef $candidate ]]; then
      rm -rf -- "$candidate"
    fi
  }
  trap cleanup_candidate EXIT
  git clone --quiet "$(git -C "$source" remote get-url origin)" "$candidate"
  project_factory_base=$(project_default_branch "$factory_scripts" "$candidate")
  latest "$candidate" "$project_factory_base"
  ensure_factory_dependencies "$candidate"
  node --disable-warning=ExperimentalWarning --experimental-strip-types \
    "$candidate/scripts/factory/project-cli.ts" check-runtime
  python3 -I "$factory_scripts/app-release.py" publish-initial "$home" "$candidate"
  trap - EXIT
fi
# The updater may have published a release with a different settings helper.
factory_scripts=$(CDPATH='' cd -- "$app/scripts/factory" && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
read_project

# A named installation is listed once its checkouts are in place, with the ports
# its dashboard will use; a failed install above leaves no entry behind.
if [[ -n ${FACTORY_INSTALLATION:-} ]]; then
  node --disable-warning=ExperimentalWarning --experimental-strip-types \
    "$factory_scripts/factory.ts" installations register "$FACTORY_INSTALLATION" "$home" >/dev/null
fi

bash "$factory_scripts/install-commands.sh" "$home"
# Unload retired jobs before removing their files from an upgraded installation.
for label in ${retired_agents[@]+"${retired_agents[@]}"}; do
  remove_agent "$label"
done
# launchd starts jobs with a bare PATH: give it the directories of the tools
# the collectors run, as they are found now. Nothing else
# from this shell is passed on: no credential variables (G6, step 2).
path=/usr/bin:/bin:/usr/sbin:/sbin
# The agent runtime's commands: `paseo`, or the standalone runtime's provider CLIs.
runtime_text=$(runtime_tools "$factory_scripts" "$home")
read -r -a runtime_commands <<<"$runtime_text"
for tool in python3 node gh "${runtime_commands[@]}" git curl pnpm; do
  found=$(command -v "$tool") || {
    echo "install.sh: $tool is not on PATH" >&2
    exit 1
  }
  path="$(dirname "$found"):$path"
done
# The dashboard's browser check and the staging resets use the product's packages;
# a product with no pnpm lockfile (no Node packages, or another package manager) has none to install.
if [[ -f $product/pnpm-lock.yaml ]]; then
  pnpm --dir "$product" install --frozen-lockfile --prefer-offline
else
  echo "install.sh: $product has no pnpm-lock.yaml, so no product packages are installed"
fi
# Older worktrees whose heavy.sh predates the machine-wide root count slots
# under ${TMPDIR:-/tmp}; launchd gives none, so set TMPDIR to the per-user
# temporary directory that current heavy.sh and agents share.
tmp=$(getconf DARWIN_USER_TEMP_DIR)

# plist <label> <script> <seconds> <log> [<key> <value>]...
plist() {
  local label=$1 script=$2 seconds=$3 log=$4
  shift 4
  local extra=''
  while (($#)); do
    extra+="    <key>$1</key><string>$2</string>"$'\n'
    shift 2
  done
  cat >"$agents/$label.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$app/scripts/factory/$script</string></array>
  <key>StartInterval</key><integer>$seconds</integer>
  <key>RunAtLoad</key><true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$path</string>
    <key>FACTORY_HOME</key><string>$home</string>$(installation_plist_env)
    <key>FACTORY_PRODUCT_DIR</key><string>$product</string>
    <key>TMPDIR</key><string>$tmp</string>
$extra  </dict>
  <key>StandardOutPath</key><string>$home/$log</string>
  <key>StandardErrorPath</key><string>$home/$log</string>
</dict>
</plist>
EOF
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$agents/$label.plist"
}

plist "$collect" tick.sh 120 collect.log
if [[ -n ${FACTORY_INSTALLATION:-} ]]; then
  commands="$bin/crewmill-$FACTORY_INSTALLATION, crewmill-task-$FACTORY_INSTALLATION"
else
  commands="$bin/crewmill, crewmill-task, crewmill-slots"
fi
echo "installed: $app at $(git -C "$factory_scripts" rev-parse --short HEAD), $product at $(git -C "$product" rev-parse --short HEAD); $commands; launchd $collect (2 min, $home/collect.log)"
