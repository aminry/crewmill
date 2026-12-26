#!/usr/bin/env bash
# The contract-runs job (contract-runs.ts), separate from install.sh.
# It runs each other project's contract suite on the factory's own pull
# requests, every minute (a queue draft starts at once; pull requests at most
# every 5 minutes, in a process of their own), and does anything only while contract-runs.on is
# in the factory project's home, the same file that makes the merge job
# require the runs.
#
#   contract-runs/install.sh on          install the job
#   contract-runs/install.sh off         remove it (the default, and what --uninstall means)
#   contract-runs/install.sh --uninstall
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
require_own_home "$factory_scripts"
load_factory_project "$factory_scripts"
home=${FACTORY_HOME:-$HOME/$project_home}
app="$home/app"
label="${project_jobs}contract-runs"
mode=${1:-off}
[[ $mode == --uninstall ]] && mode=off
[[ $mode =~ ^(off|on)$ ]] || {
  echo 'usage: contract-runs/install.sh on|off|--uninstall' >&2
  exit 2
}

if [[ $mode == off ]]; then
  factory_job "$factory_scripts" remove "$label"
  echo "contract runs are off: $label removed"
  exit 0
fi
[[ -d $app/.git || -f $app/.git ]] || {
  echo "contract-runs/install.sh: run install.sh first ($app is missing)" >&2
  exit 1
}
# The scheduler starts jobs with a bare PATH: only the tools the job runs.
path=/usr/bin:/bin:/usr/sbin:/sbin
# paseo sends the lead the incident for a red run on the base branch.
# The agent runtime's commands: `paseo`, or the standalone runtime's provider CLIs.
runtime_text=$(runtime_tools "$factory_scripts" "$home")
read -r -a runtime_commands <<<"$runtime_text"
for tool in node gh git pnpm "${runtime_commands[@]}"; do
  found=$(command -v "$tool") || {
    echo "contract-runs/install.sh: $tool is not on PATH" >&2
    exit 1
  }
  path="$(dirname "$found"):$path"
done
factory_job "$factory_scripts" install "$label" --every 60 --log "$home/contract-runs.log" \
  --env "PATH=$path" --env "FACTORY_HOME=$home" --env-if-set FACTORY_INSTALLATION \
  --env "FACTORY_PRODUCT_DIR=$home/product" \
  -- /bin/bash "$app/scripts/factory/contract-runs/tick.sh"
echo "contract runs: $label every minute, log $home/contract-runs.log; they run only while contract-runs.on is in the factory project's home"
