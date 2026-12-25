#!/usr/bin/env bash
# The workspace and worktree sweep launchd job (scripts/factory/workspace-sweep.ts),
# separate from install.sh. Once a day it archives finished product Paseo
# workspaces and removes unused product git worktrees under the scratch root
# and the project worktree directory.
#
#   workspace-sweep/install.sh off         no job (the default, and what --uninstall means)
#   workspace-sweep/install.sh dry         logs what it would archive, remove or stop, changes nothing
#   workspace-sweep/install.sh on          a dry day first, then acts, unless a listed item was used again
#   workspace-sweep/install.sh --uninstall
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
agents="$HOME/Library/LaunchAgents"
label="${project_jobs}workspace-sweep"
plist="$agents/$label.plist"
mode=${1:-off}
[[ $mode == --uninstall ]] && mode=off
[[ $mode =~ ^(off|dry|on)$ ]] || {
  echo 'usage: workspace-sweep/install.sh off|dry|on|--uninstall' >&2
  exit 2
}

launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
if [[ $mode == off ]]; then
  rm -f "$plist"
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
mkdir -p "$agents"
cat >"$plist" <<EOT
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$app/scripts/factory/workspace-sweep/tick.sh</string></array>
  <key>StartInterval</key><integer>3600</integer>
  <key>RunAtLoad</key><true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$path</string>
    <key>FACTORY_HOME</key><string>$home</string>$(installation_plist_env)
    <key>FACTORY_PRODUCT_DIR</key><string>$home/product</string>
    <key>FACTORY_WORKSPACE_SWEEP</key><string>$mode</string>
  </dict>
  <key>StandardOutPath</key><string>$home/workspace-sweep.log</string>
  <key>StandardErrorPath</key><string>$home/workspace-sweep.log</string>
</dict>
</plist>
EOT
launchctl bootstrap "gui/$(id -u)" "$plist"
echo "the workspace sweep: $mode ($label, log $home/workspace-sweep.log)"
