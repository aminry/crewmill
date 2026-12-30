#!/usr/bin/env bash
# Install the factory dashboard as jobs on this machine, after the
# factory itself (scripts/factory/install.sh, which makes the two checkouts):
# - the dashboard, run from the factory app release, restarted if it stops;
#   the server exits when the collector publishes a factory app release, and
#   the scheduler starts it again on the new code;
# - the truth check (truth.ts), run at install and every 15 minutes, so a
#   collector or dashboard deploy is checked within 15 minutes: it compares
#   what the page shows with GitHub, production and Actions and writes
#   truth-latest.json, which the page shows (what it found, or that it is
#   clean, with its age).
# Both log to the factory home.
#
# It does not publish anything: the dashboard listens on 127.0.0.1 only. To
# reach it from the owner's phone, see README.md (tailscale serve, never funnel).
# Running it again rewrites and reloads both jobs. `install.sh --uninstall`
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
if [[ ${1:-} == --uninstall ]]; then
  factory_job "$factory_scripts" remove "$label" "$truth_label"
  echo "removed the dashboard's jobs; the config and $home are kept"
  exit 0
fi

if [[ ! -f $app/scripts/factory/dashboard/server.ts || ! -d $product ]]; then
  echo "install.sh: no dashboard in $app; run scripts/factory/install.sh first" >&2
  exit 1
fi
# The scheduler starts jobs with a bare PATH: give it the tools' directories as
# they are found now (node runs both; the truth check runs git and gh). The
# setup page runs `crewmill setup --plan --json`, which checks the tools the
# collect job runs and the provider CLIs and Homebrew wherever they are
# installed, so it finds them as a terminal does: each of those found here
# resolves in the job to the same program too.
runtime_text=$(runtime_tools "$factory_scripts" "$home")
read -r -a runtime_commands <<<"$runtime_text"
installed=()
for tool in brew claude codex agy gemini; do
  if [[ $(command -v "$tool") == /* ]]; then installed+=("$tool"); fi
done
path=$(job_path install.sh python3 gh git curl pnpm "${runtime_commands[@]}" node ${installed[@]+"${installed[@]}"})
node=$(command -v node)

# A named installation (FACTORY_INSTALLATION) has its own settings file and its own
# ports, handed out and written by `crewmill installations register`.
dashboard_env=()
if [[ -n ${FACTORY_INSTALLATION:-} ]]; then
  dashboard_config="$HOME/$project_config"
  ports=$(node --disable-warning=ExperimentalWarning --experimental-strip-types \
    "$factory_scripts/factory.ts" installations register "$FACTORY_INSTALLATION" "$home" \
    --dashboard-config "$dashboard_config")
  dashboard_env=(--env "FACTORY_DASHBOARD_CONFIG=$dashboard_config")
  dashboard_port=${ports%%$'\t'*}
fi

# Installs and (re)loads one job: its label, its script, its log, and its
# schedule (the dashboard runs all the time; the truth check every 15 minutes).
job() {
  local name=$1 script=$2 log=$3
  shift 3
  factory_job "$factory_scripts" install "$name" "$@" --log "$home/$log" --cwd "$product" \
    --env "PATH=$path" --env "FACTORY_DATA=$home" --env "FACTORY_PRODUCT_DIR=$product" \
    --env-if-set FACTORY_INSTALLATION ${dashboard_env[@]+"${dashboard_env[@]}"} \
    -- "$node" --disable-warning=ExperimentalWarning --experimental-strip-types \
    "$app/scripts/factory/dashboard/$script"
}

job "$label" server.ts dashboard.log --keep-alive 10
job "$truth_label" truth.ts truth.log --every 900
dashboard_url=$(FACTORY_HOME="$home" FACTORY_DASHBOARD_CONFIG="$HOME/$project_config" FACTORY_PRODUCT_DIR="$product" "$node" --experimental-strip-types --input-type=module - "$factory_scripts" <<'NODE'
import { pathToFileURL } from 'node:url';
const {ownerDashboardUrl}=await import(pathToFileURL(process.argv[2]+'/dashboard/src/config.ts'));
console.log(ownerDashboardUrl() ?? '');
NODE
) || dashboard_url=''
if [[ -n $dashboard_url ]]; then
  echo "installed $label: $dashboard_url"
else
  echo "installed $label: http://127.0.0.1:${dashboard_port:-<port>}/ (port from $HOME/$project_config, default 8796)"
fi
echo "installed $truth_label: at install and every 15 minutes, report in $home/truth-latest.json"
