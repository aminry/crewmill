#!/usr/bin/env bash
# The hourly cost-snapshot launchd job (step 6). It only reads Paseo and the
# Claude Code transcripts, and writes files under the factory home
# (cost-snapshots.jsonl, cost/<day>.md).
#
#   cost/install.sh          install or update the job
#   cost/install.sh --uninstall
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
require_own_home "$factory_scripts"
load_factory_project "$factory_scripts"
home=${FACTORY_HOME:-$HOME/$project_home}
app="$home/app"
agents="$HOME/Library/LaunchAgents"
label="${project_jobs}cost"
plist="$agents/$label.plist"
launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
if [[ ${1:-} == --uninstall ]]; then
  rm -f "$plist"
  echo "cost snapshots removed: $label"
  exit 0
fi
[[ -d $app/.git || -f $app/.git ]] || {
  echo "cost/install.sh: run install.sh first ($app is missing)" >&2
  exit 1
}
path=/usr/bin:/bin:/usr/sbin:/sbin
# The agent runtime's commands: `paseo`, or the standalone runtime's provider CLIs.
runtime_text=$(runtime_tools "$factory_scripts" "$home")
read -r -a runtime_commands <<<"$runtime_text"
for tool in node "${runtime_commands[@]}"; do
  found=$(command -v "$tool") || {
    echo "cost/install.sh: $tool is not on PATH" >&2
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
  <array><string>/bin/bash</string><string>$app/scripts/factory/cost/tick.sh</string></array>
  <key>StartInterval</key><integer>3600</integer>
  <key>RunAtLoad</key><true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$path</string>
    <key>FACTORY_HOME</key><string>$home</string>$(installation_plist_env)
    <key>FACTORY_PRODUCT_DIR</key><string>$home/product</string>
  </dict>
  <key>StandardOutPath</key><string>$home/cost.log</string>
  <key>StandardErrorPath</key><string>$home/cost.log</string>
</dict>
</plist>
EOT
launchctl bootstrap "gui/$(id -u)" "$plist"
echo "cost snapshots: $label every hour (log $home/cost.log); report: crewmill cost week"
