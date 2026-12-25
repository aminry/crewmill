#!/usr/bin/env bash
# The session-recycling launchd job (step5-design.md section 2) and, when on,
# the review dispatch job, separate from install.sh. Recycling replaces an idle builder whose handover starts with a checked
# `RECYCLE-OK <issue:N|pr:N> <utc>` line, one per run, once per role in 30 minutes.
#
#   recycle/install.sh off       no job (the default, and what --uninstall means)
#   recycle/install.sh dry       every 10 minutes: prints who is due and the command, changes nothing
#   recycle/install.sh on        replaces builders: the lead's to run, after an evening of dry.
#                                Also every 20 seconds: queued reviews start in free slots
#   recycle/install.sh --uninstall
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
require_own_home "$factory_scripts"
load_factory_project "$factory_scripts"
home=${FACTORY_HOME:-$HOME/$project_home}
app="$home/app"
agents="$HOME/Library/LaunchAgents"
label="${project_jobs}recycle"
reviews="${project_jobs}reviews"
mode=${1:-off}
[[ $mode == --uninstall ]] && mode=off
[[ $mode =~ ^(off|dry|on)$ ]] || {
  echo 'usage: recycle/install.sh off|dry|on|--uninstall' >&2
  exit 2
}

launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
launchctl bootout "gui/$(id -u)/$reviews" 2>/dev/null || true
if [[ $mode == off ]]; then
  rm -f "$agents/$label.plist" "$agents/$reviews.plist"
  echo "session recycling is off: $label and $reviews removed"
  exit 0
fi
[[ -d $app/.git || -f $app/.git ]] || {
  echo "recycle/install.sh: run install.sh first ($app is missing)" >&2
  exit 1
}
path=/usr/bin:/bin:/usr/sbin:/sbin
# The agent runtime's commands: `paseo`, or the standalone runtime's provider CLIs.
runtime_text=$(runtime_tools "$factory_scripts" "$home")
read -r -a runtime_commands <<<"$runtime_text"
for tool in node "${runtime_commands[@]}" git gh; do
  found=$(command -v "$tool") || {
    echo "recycle/install.sh: $tool is not on PATH" >&2
    exit 1
  }
  path="$(dirname "$found"):$path"
done
mkdir -p "$agents"

# job <label> <script> <seconds> <log>
job() {
  cat >"$agents/$1.plist" <<EOT
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$1</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$app/scripts/factory/$2</string></array>
  <key>StartInterval</key><integer>$3</integer>
  <key>RunAtLoad</key><true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$path</string>
    <key>FACTORY_HOME</key><string>$home</string>$(installation_plist_env)
    <key>FACTORY_PRODUCT_DIR</key><string>$home/product</string>
    <key>FACTORY_RECYCLE</key><string>$mode</string>
  </dict>
  <key>StandardOutPath</key><string>$home/$4</string>
  <key>StandardErrorPath</key><string>$home/$4</string>
</dict>
</plist>
EOT
  launchctl bootstrap "gui/$(id -u)" "$agents/$1.plist"
}

job "$label" recycle/tick.sh 600 recycle.log
echo "session recycling: $mode ($label every 10 min, log $home/recycle.log)"
# A dry recycle starts nothing, so it has no review job.
if [[ $mode == on ]]; then
  job "$reviews" recycle/reviews-tick.sh 20 reviews.log
  echo "review dispatch: on ($reviews every 20 s, log $home/reviews.log)"
else
  rm -f "$agents/$reviews.plist"
fi
