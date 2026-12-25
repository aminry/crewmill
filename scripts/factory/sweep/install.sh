#!/usr/bin/env bash
# The scratch sweep launchd job (scripts/factory/sweep.ts), separate from
# install.sh. It deletes agent scratch folders in /private/tmp that nothing
# uses, once a day.
#
#   sweep/install.sh off         no job (the default, and what --uninstall means)
#   sweep/install.sh dry         once a day: logs what it would delete, deletes nothing
#   sweep/install.sh on          a dry day first, then deletes, unless a listed folder was used again
#   sweep/install.sh --uninstall
#
# `touch $FACTORY_HOME/scratch-sweep.off` stops it without uninstalling.
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
require_own_home "$factory_scripts"
load_factory_project "$factory_scripts"
home=${FACTORY_HOME:-$HOME/$project_home}
app="$home/app"
agents="$HOME/Library/LaunchAgents"
label="${project_jobs}sweep"
plist="$agents/$label.plist"
mode=${1:-off}
[[ $mode == --uninstall ]] && mode=off
[[ $mode =~ ^(off|dry|on)$ ]] || {
  echo 'usage: sweep/install.sh off|dry|on|--uninstall' >&2
  exit 2
}

launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
if [[ $mode == off ]]; then
  rm -f "$plist"
  echo "the scratch sweep is off: $label removed"
  exit 0
fi
[[ -d $app/.git || -f $app/.git ]] || {
  echo "sweep/install.sh: run install.sh first ($app is missing)" >&2
  exit 1
}
path=/usr/bin:/bin:/usr/sbin:/sbin
# The agent runtime's commands: `paseo`, or the standalone runtime's provider CLIs.
runtime_text=$(runtime_tools "$factory_scripts" "$home")
read -r -a runtime_commands <<<"$runtime_text"
for tool in node "${runtime_commands[@]}" git lsof; do
  found=$(command -v "$tool") || {
    echo "sweep/install.sh: $tool is not on PATH" >&2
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
  <array><string>/bin/bash</string><string>$app/scripts/factory/sweep/tick.sh</string></array>
  <key>StartInterval</key><integer>3600</integer>
  <key>RunAtLoad</key><true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$path</string>
    <key>FACTORY_HOME</key><string>$home</string>$(installation_plist_env)
    <key>FACTORY_PRODUCT_DIR</key><string>$home/product</string>
    <key>FACTORY_SWEEP</key><string>$mode</string>
  </dict>
  <key>StandardOutPath</key><string>$home/scratch-sweep.log</string>
  <key>StandardErrorPath</key><string>$home/scratch-sweep.log</string>
</dict>
</plist>
EOT
launchctl bootstrap "gui/$(id -u)" "$plist"
echo "the scratch sweep: $mode ($label, log $home/scratch-sweep.log)"
