#!/usr/bin/env bash
# The workspace and worktree sweep job (scripts/factory/workspace-sweep.ts),
# separate from install.sh. Once a day it archives finished product Paseo
# workspaces and removes unused product git worktrees under the scratch root
# and the project worktree directory.
#
#   workspace-sweep/install.sh off         no job (the default, and what --uninstall means)
#   workspace-sweep/install.sh dry         logs what it would archive, remove or stop, changes nothing
#   workspace-sweep/install.sh on          a dry day first, then acts, unless a listed item was used again
#   workspace-sweep/install.sh --uninstall
#
# Each tick then runs the session retention pass (session-retention.ts), which
# deletes nothing unless FACTORY_SESSION_RETENTION is dry or on when this runs:
#   FACTORY_SESSION_RETENTION=dry workspace-sweep/install.sh on
#
# `touch $FACTORY_HOME/workspace-sweep.off` stops it without uninstalling.
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
require_own_home "$factory_scripts"
load_factory_project "$factory_scripts"
home=${FACTORY_HOME:-$HOME/$project_home}
app="$home/app"
label="${project_jobs}workspace-sweep"
mode=${1:-off}
[[ ${FACTORY_SESSION_RETENTION:-off} =~ ^(off|dry|on)$ ]] || {
  echo 'workspace-sweep/install.sh: FACTORY_SESSION_RETENTION is off, dry or on' >&2
  exit 2
}
[[ $mode == --uninstall ]] && mode=off
[[ $mode =~ ^(off|dry|on)$ ]] || {
  echo 'usage: workspace-sweep/install.sh off|dry|on|--uninstall' >&2
  exit 2
}

if [[ $mode == off ]]; then
  factory_job "$factory_scripts" remove "$label"
  echo "the workspace sweep is off: $label removed"
  exit 0
fi
[[ -d $app/.git || -f $app/.git ]] || {
  echo "workspace-sweep/install.sh: run install.sh first ($app is missing)" >&2
  exit 1
}
path=/usr/bin:/bin:/usr/sbin:/sbin
# The agent runtime's commands: `paseo`, or the standalone runtime's provider CLIs.
runtime_text=$(runtime_tools "$factory_scripts" "$home")
read -r -a runtime_commands <<<"$runtime_text"
for tool in node "${runtime_commands[@]}" git lsof gh; do
  found=$(command -v "$tool") || {
    echo "workspace-sweep/install.sh: $tool is not on PATH" >&2
    exit 1
  }
  path="$(dirname "$found"):$path"
done
factory_job "$factory_scripts" install "$label" --every 3600 --log "$home/workspace-sweep.log" \
  --env "PATH=$path" --env "FACTORY_HOME=$home" --env-if-set FACTORY_INSTALLATION --env-if-set FACTORY_SESSION_RETENTION \
  --env "FACTORY_PRODUCT_DIR=$home/product" --env "FACTORY_WORKSPACE_SWEEP=$mode" \
  -- /bin/bash "$app/scripts/factory/workspace-sweep/tick.sh"
echo "the workspace sweep: $mode, session retention: ${FACTORY_SESSION_RETENTION:-off} ($label, log $home/workspace-sweep.log)"
