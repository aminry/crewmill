#!/usr/bin/env bash
# The standalone runtime's supervisor as a launchd agent (`agents`), for an
# installation whose runtime is `standalone` (runtime/standalone/). It runs
# all the time, from the factory app release, and starts each session's
# turns; launchd starts it again if it stops, and it exits by itself when the
# app moves to a new release. Turns run in their own process groups, so
# reinstalling or stopping it leaves running turns alone.
#
#   agents/install.sh on            install or reinstall it, and load it
#   agents/install.sh off           unload and remove it (what --uninstall means)
#
# Sessions, their logs and the roles file stay in the installation home.
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
require_own_home "$factory_scripts"
load_factory_project "$factory_scripts"
home=${FACTORY_HOME:-$HOME/$project_home}
app="$home/app"
label="${project_jobs}agents"
agents="$HOME/Library/LaunchAgents"
domain="gui/$(id -u)"
mode=${1:-}
[[ $mode == --uninstall ]] && mode=off
[[ $mode =~ ^(on|off)$ ]] || {
  echo 'usage: agents/install.sh on|off|--uninstall' >&2
  exit 2
}

launchctl bootout "$domain/$label" 2>/dev/null || true
if [[ $mode == off ]]; then
  rm -f "$agents/$label.plist"
  echo "the standalone supervisor is off: $label removed; sessions in $home/sessions are kept"
  exit 0
fi
if [[ ! -f $app/scripts/factory/runtime/standalone/supervisor-main.ts ]]; then
  echo "agents/install.sh: no supervisor in $app; run scripts/factory/install.sh first" >&2
  exit 1
fi
# launchd starts jobs with a bare PATH: give it the tools' folders as they
# are found now (node runs the supervisor, which runs git and the provider
# CLIs), and before them the installation's own commands, which every session
# runs (`crewmill`, `crewmill-task`): another installation's would act for that one.
path=/usr/bin:/bin:/usr/sbin:/sbin
# The agent runtime's commands: the standalone runtime's provider CLIs.
runtime_text=$(runtime_tools "$factory_scripts" "$home" standalone)
read -r -a runtime_commands <<<"$runtime_text"
for tool in git node gh "${runtime_commands[@]}"; do
  found=$(command -v "$tool") || {
    echo "agents/install.sh: $tool is not on PATH" >&2
    exit 1
  }
  path="$(dirname "$found"):$path"
done
commands="$HOME/.local/bin"
task_command=crewmill-task${FACTORY_INSTALLATION:+-$FACTORY_INSTALLATION}
[[ -x $commands/$task_command ]] || {
  echo "agents/install.sh: no $commands/$task_command; run scripts/factory/install.sh first" >&2
  exit 1
}
path="$commands:$path"
node=$(command -v node)
mkdir -p "$agents"
cat >"$agents/$label.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array>
    <string>$node</string>
    <string>--disable-warning=ExperimentalWarning</string>
    <string>--experimental-strip-types</string>
    <string>$app/scripts/factory/runtime/standalone/supervisor-main.ts</string>
  </array>
  <key>WorkingDirectory</key><string>$home</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$path</string>
    <key>FACTORY_HOME</key><string>$home</string>
    <key>FACTORY_PRODUCT_DIR</key><string>$home/product</string>$(installation_plist_env)
  </dict>
  <key>StandardOutPath</key><string>$home/agents.log</string>
  <key>StandardErrorPath</key><string>$home/agents.log</string>
</dict>
</plist>
PLIST
plutil -lint -s "$agents/$label.plist"
# bootout finishes in the background, so a bootstrap right after it can fail for a moment.
for _ in 1 2 3 4 5; do
  if launchctl bootstrap "$domain" "$agents/$label.plist" 2>/dev/null; then
    echo "the standalone supervisor is on: $label, log $home/agents.log"
    exit 0
  fi
  sleep 1
done
echo "agents/install.sh: launchctl bootstrap $domain $agents/$label.plist failed" >&2
exit 1
