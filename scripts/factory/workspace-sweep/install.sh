#!/usr/bin/env bash
# The workspace and worktree sweep job (scripts/factory/workspace-sweep.ts),
# separate from install.sh. Once a day it archives finished product Paseo
# workspaces and removes unused product git worktrees under the scratch root
# and the project worktree directory.
#
#   workspace-sweep/install.sh off         no job (the default, and what --uninstall means)
#   workspace-sweep/install.sh dry         logs what it would archive, remove or stop for workspaces
#   workspace-sweep/install.sh on          a dry day first, then acts, unless a listed item was used again
#   workspace-sweep/install.sh --uninstall
#
# Each tick then runs the session retention pass (session-retention.ts), which
# deletes nothing unless FACTORY_SESSION_RETENTION is dry or on when this runs:
#   FACTORY_SESSION_RETENTION=dry workspace-sweep/install.sh on
#
# Branch cleanup is independent of the workspace mode, even with dry.
# FACTORY_BRANCH_SWEEP=off|dry|on defaults to off. Only the owner may enable
# FACTORY_BRANCH_REMOTE=owner-approved for GitHub deletion (default off).
# A project's branch-sweep.off stops its branch pass.
# `touch $FACTORY_HOME/workspace-sweep.off` stops it without uninstalling.
set -euo pipefail
mode=${1:-off}
if [[ ${FACTORY_BRANCH_REMOTE:-off} == owner-approved && $mode != off && $mode != --uninstall ]] &&
   [[ -n ${PASEO_AGENT_ID:-}${CREWMILL_SESSION_ID:-}${FACTORY_AGENT_ROLE:-} ]]; then
  echo 'workspace-sweep/install.sh: only the owner shell may enable remote branch deletion' >&2
  exit 2
fi
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
require_own_home "$factory_scripts"
load_factory_project "$factory_scripts"
home=${FACTORY_HOME:-$HOME/$project_home}
app="$home/app"
label="${project_jobs}workspace-sweep"
[[ ${FACTORY_SESSION_RETENTION:-off} =~ ^(off|dry|on)$ ]] || {
  echo 'workspace-sweep/install.sh: FACTORY_SESSION_RETENTION is off, dry or on' >&2
  exit 2
}
[[ ${FACTORY_BRANCH_SWEEP:-off} =~ ^(off|dry|on)$ && ${FACTORY_BRANCH_REMOTE:-off} =~ ^(off|owner-approved)$ ]] || {
  echo 'workspace-sweep/install.sh: FACTORY_BRANCH_SWEEP is off, dry or on and FACTORY_BRANCH_REMOTE is off or owner-approved' >&2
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
# The agent runtime's commands: `paseo`, or the standalone runtime's provider CLIs.
runtime_text=$(runtime_tools "$factory_scripts" "$home")
read -r -a runtime_commands <<<"$runtime_text"
path=$(job_path workspace-sweep/install.sh node python3 "${runtime_commands[@]}" git lsof gh)
factory_job "$factory_scripts" install "$label" --every 3600 --log "$home/workspace-sweep.log" \
  --env "PATH=$path" --env "FACTORY_HOME=$home" --env-if-set FACTORY_INSTALLATION --env-if-set FACTORY_SESSION_RETENTION \
  --env-if-set FACTORY_BRANCH_SWEEP --env-if-set FACTORY_BRANCH_REMOTE --env-if-set FACTORY_BRANCH_KEEP \
  --env "FACTORY_PRODUCT_DIR=$home/product" --env "FACTORY_WORKSPACE_SWEEP=$mode" \
  -- /bin/bash "$app/scripts/factory/workspace-sweep/tick.sh"
echo "the workspace sweep: $mode, session retention: ${FACTORY_SESSION_RETENTION:-off}, branch sweep: ${FACTORY_BRANCH_SWEEP:-off}, remote deletion: ${FACTORY_BRANCH_REMOTE:-off} ($label, log $home/workspace-sweep.log)"
