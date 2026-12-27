#!/usr/bin/env bash
# The command relay as a job (`relay`), for a standalone installation with
# remote hosts (relay/server.ts): it holds each host's SSH master connection
# and the forward of the host's relay socket, and runs the crewmill,
# crewmill-task and gh calls of the turns on those hosts. It runs all the
# time, from the factory app release; the scheduler starts it again if it
# stops, and it drains and exits by itself when the app moves to a new release.
#
#   relay/install.sh on            install or reinstall it, and load it
#   relay/install.sh off           unload and remove it (what --uninstall means)
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
require_own_home "$factory_scripts"
load_factory_project "$factory_scripts"
home=${FACTORY_HOME:-$HOME/$project_home}
app="$home/app"
label="${project_jobs}relay"
mode=${1:-}
[[ $mode == --uninstall ]] && mode=off
[[ $mode =~ ^(on|off)$ ]] || {
  echo 'usage: relay/install.sh on|off|--uninstall' >&2
  exit 2
}

if [[ $mode == off ]]; then
  factory_job "$factory_scripts" remove "$label"
  echo "the command relay is off: $label removed"
  exit 0
fi
if [[ ! -f $app/scripts/factory/relay/relay-main.ts ]]; then
  echo "relay/install.sh: no relay in $app; run scripts/factory/install.sh first" >&2
  exit 1
fi
# The scheduler starts jobs with a bare PATH: the relay runs ssh to the hosts,
# gh with the installation's login, and node for the factory's own commands.
path=$(job_path relay/install.sh ssh git node python3 gh)
node=$(command -v node)
factory_job "$factory_scripts" install "$label" --keep-alive 10 --log "$home/relay.out" --cwd "$home" \
  --env "PATH=$path" --env "FACTORY_HOME=$home" --env "FACTORY_PRODUCT_DIR=$home/product" \
  --env-if-set FACTORY_INSTALLATION \
  -- "$node" --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$app/scripts/factory/relay/relay-main.ts"
echo "the command relay is on: $label, log $home/relay.out"
