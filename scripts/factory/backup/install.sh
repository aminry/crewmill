#!/usr/bin/env bash
# The program-folder backup launchd job (scripts/factory/backup.ts), separate
# from install.sh. It keeps a dated snapshot of .superpowers/program, which is in
# no git repository, once a day, and the last 14.
#
#   backup/install.sh on
#   backup/install.sh off        (also --uninstall) no job; the snapshots are kept
#
# `touch $FACTORY_HOME/backup.off` stops it without uninstalling.
# Restore: `cp -a $FACTORY_HOME/backup/program/<date>/. <folder>/` (copy, never
# edit a snapshot in place: unchanged files are hard links shared between days).
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
require_own_home "$factory_scripts"
load_factory_project "$factory_scripts"
home=${FACTORY_HOME:-$HOME/$project_home}
app="$home/app"
agents="$HOME/Library/LaunchAgents"
label="${project_jobs}backup"
plist="$agents/$label.plist"
mode=${1:-on}
[[ $mode == --uninstall ]] && mode=off
[[ $mode =~ ^(off|on)$ ]] || {
  echo 'usage: backup/install.sh on|off|--uninstall' >&2
  exit 2
}

launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
if [[ $mode == off ]]; then
  rm -f "$plist"
  echo "the program backup is off: $label removed, $home/backup is kept"
  exit 0
fi
[[ -d $app/.git || -f $app/.git ]] || {
  echo "backup/install.sh: run install.sh first ($app is missing)" >&2
  exit 1
}
path=/usr/bin:/bin:/usr/sbin:/sbin
for tool in node git; do
  found=$(command -v "$tool") || {
    echo "backup/install.sh: $tool is not on PATH" >&2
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
  <array><string>/bin/bash</string><string>$app/scripts/factory/backup/tick.sh</string></array>
  <key>StartInterval</key><integer>3600</integer>
  <key>RunAtLoad</key><true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$path</string>
    <key>FACTORY_HOME</key><string>$home</string>$(installation_plist_env)
    <key>FACTORY_PRODUCT_DIR</key><string>$home/product</string>
  </dict>
  <key>StandardOutPath</key><string>$home/backup.log</string>
  <key>StandardErrorPath</key><string>$home/backup.log</string>
</dict>
</plist>
EOT
launchctl bootstrap "gui/$(id -u)" "$plist"
echo "the program backup: on ($label, hourly check, one snapshot a day, log $home/backup.log)"
