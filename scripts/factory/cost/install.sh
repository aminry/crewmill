#!/usr/bin/env bash
# The hourly cost-snapshot job (step 6). It only reads Paseo and the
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
label="${project_jobs}cost"
if [[ ${1:-} == --uninstall ]]; then
  factory_job "$factory_scripts" remove "$label"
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
factory_job "$factory_scripts" install "$label" --every 3600 --log "$home/cost.log" \
  --env "PATH=$path" --env "FACTORY_HOME=$home" --env-if-set FACTORY_INSTALLATION \
  --env "FACTORY_PRODUCT_DIR=$home/product" \
  -- /bin/bash "$app/scripts/factory/cost/tick.sh"
echo "cost snapshots: $label every hour (log $home/cost.log); report: crewmill cost week"
