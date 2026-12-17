#!/usr/bin/env bash
# Install the factory dashboard as launchd agents on this Mac, after the
# factory itself (scripts/factory/install.sh, which makes the two checkouts):
# - the dashboard, run from the factory app release, restarted if it stops;
#   the server exits when the collector publishes a factory app release, and
#   launchd starts it again on the new code;
# - the truth check (truth.ts), run at install and every 15 minutes, so a
#   collector or dashboard deploy is checked within 15 minutes: it compares
#   what the page shows with GitHub, production and Actions and writes
#   truth-latest.json, which the page shows (what it found, or that it is
#   clean, with its age).
# Both log to the factory home.
#
# It does not publish anything: the dashboard listens on 127.0.0.1 only. To
# reach it from the owner's phone, see README.md (tailscale serve, never funnel).
# Running it again rewrites and reloads both agents. `install.sh --uninstall`
# removes them and leaves the config and the data alone.
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
require_own_home "$factory_scripts"
load_factory_project "$factory_scripts"
home=${FACTORY_HOME:-$HOME/$project_home}
app="$home/app"
product="$home/product"
label="${project_jobs}dashboard"
truth_label="${project_jobs}truth"
agents="$HOME/Library/LaunchAgents"
domain="gui/$(id -u)"
if [[ ${1:-} == --uninstall ]]; then
  for name in "$label" "$truth_label"; do
    launchctl bootout "$domain/$name" 2>/dev/null || true
    rm -f "$agents/$name.plist"
  done
  echo "removed the dashboard's launchd agents; the config and $home are kept"
  exit 0
fi

if [[ ! -f $app/scripts/factory/dashboard/server.ts || ! -d $product ]]; then
  echo "install.sh: no dashboard in $app; run scripts/factory/install.sh first" >&2
  exit 1
fi
# launchd starts jobs with a bare PATH: give it the tools' directories as
# they are found now (node runs both; the truth check runs git and gh).
path=/usr/bin:/bin:/usr/sbin:/sbin
for tool in gh git node; do
  found=$(command -v "$tool") || {
    echo "install.sh: $tool is not on PATH" >&2
    exit 1
  }
  path="$(dirname "$found"):$path"
done
node=$(command -v node)

# A named installation (FACTORY_INSTALLATION) has its own settings file and its own
# ports, handed out and written by `crewmill installations register`.
dashboard_env=''
if [[ -n ${FACTORY_INSTALLATION:-} ]]; then
  dashboard_config="$HOME/$project_config"
  ports=$(node --disable-warning=ExperimentalWarning --experimental-strip-types \
    "$factory_scripts/factory.ts" installations register "$FACTORY_INSTALLATION" "$home" \
    --dashboard-config "$dashboard_config")
  dashboard_env="
    <key>FACTORY_DASHBOARD_CONFIG</key><string>$dashboard_config</string>"
  dashboard_port=${ports%%$'\t'*}
fi

# Writes one agent's plist: its label, its script, and its schedule (empty
# for the dashboard, which runs all the time).
write_plist() {
  local name=$1 script=$2 log=$3 schedule=$4
  local keep='<key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>'
  [[ -n $schedule ]] && keep=$schedule
  mkdir -p "$agents"
  cat >"$agents/$name.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$name</string>
  <key>ProgramArguments</key>
  <array>
    <string>$node</string>
    <string>--disable-warning=ExperimentalWarning</string>
    <string>--experimental-strip-types</string>
    <string>$app/scripts/factory/dashboard/$script</string>
  </array>
  <key>WorkingDirectory</key><string>$product</string>
  $keep
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$path</string>
    <key>FACTORY_DATA</key><string>$home</string>
    <key>FACTORY_PRODUCT_DIR</key><string>$product</string>$(installation_plist_env)$dashboard_env
  </dict>
  <key>StandardOutPath</key><string>$home/$log</string>
  <key>StandardErrorPath</key><string>$home/$log</string>
</dict>
</plist>
PLIST
  plutil -lint -s "$agents/$name.plist"
}

# Loads an agent again from its plist. bootout finishes in the background,
# so a bootstrap right after it can fail for a moment.
reload() {
  local name=$1
  launchctl bootout "$domain/$name" 2>/dev/null || true
  for _ in 1 2 3 4 5; do
    if launchctl bootstrap "$domain" "$agents/$name.plist" 2>/dev/null; then
      return 0
    fi
    sleep 1
  done
  echo "install.sh: launchctl bootstrap $domain $agents/$name.plist failed" >&2
  exit 1
}

write_plist "$label" server.ts dashboard.log ''
write_plist "$truth_label" truth.ts truth.log '<key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>900</integer>'
reload "$label"
reload "$truth_label"
echo "installed $label: http://127.0.0.1:${dashboard_port:-<port>}/ (port from $HOME/$project_config, default 8796)"
echo "installed $truth_label: at install and every 15 minutes, report in $home/truth-latest.json"
