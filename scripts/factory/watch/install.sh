#!/usr/bin/env bash
# The watcher's direct-send job, separate from install.sh. It reads
# state.json (and the staging and main push runs) and runs `paseo send` for each
# routed line (ROUTES in watch-notify.ts): to a pull request's owner, to the
# agent a line is about, or to the lead, each at most once per its interval.
#
#   watch/install.sh            install or update the job (every 2 minutes)
#   watch/install.sh --uninstall
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
require_own_home "$factory_scripts"
load_factory_project "$factory_scripts"
home=${FACTORY_HOME:-$HOME/$project_home}
app="$home/app"
label="${project_jobs}watch"
if [[ ${1:-} == --uninstall ]]; then
  factory_job "$factory_scripts" remove "$label"
  echo "direct watch sends removed: $label"
  exit 0
fi
[[ -d $app/.git || -f $app/.git ]] || {
  echo "watch/install.sh: run install.sh first ($app is missing)" >&2
  exit 1
}
path=/usr/bin:/bin:/usr/sbin:/sbin
# The agent runtime's commands: `paseo`, or the standalone runtime's provider CLIs.
runtime_text=$(runtime_tools "$factory_scripts" "$home")
read -r -a runtime_commands <<<"$runtime_text"
for tool in node git "${runtime_commands[@]}"; do
  found=$(command -v "$tool") || {
    echo "watch/install.sh: $tool is not on PATH" >&2
    exit 1
  }
  path="$(dirname "$found"):$path"
done
factory_job "$factory_scripts" install "$label" --every 120 --log "$home/watch.log" \
  --env "PATH=$path" --env "FACTORY_HOME=$home" --env-if-set FACTORY_INSTALLATION \
  --env "FACTORY_PRODUCT_DIR=$home/product" \
  -- /bin/bash "$app/scripts/factory/watch/tick.sh"
echo "direct watch sends: $label every 2 minutes (log $home/watch.log)"
