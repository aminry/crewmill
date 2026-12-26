#!/usr/bin/env bash
# The session-recycling job (step5-design.md section 2) and, when on,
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
label="${project_jobs}recycle"
reviews="${project_jobs}reviews"
mode=${1:-off}
[[ $mode == --uninstall ]] && mode=off
[[ $mode =~ ^(off|dry|on)$ ]] || {
  echo 'usage: recycle/install.sh off|dry|on|--uninstall' >&2
  exit 2
}

if [[ $mode == off ]]; then
  factory_job "$factory_scripts" remove "$label" "$reviews"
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

# job <label> <script> <seconds> <log>
job() {
  factory_job "$factory_scripts" install "$1" --every "$3" --log "$home/$4" \
    --env "PATH=$path" --env "FACTORY_HOME=$home" --env-if-set FACTORY_INSTALLATION \
    --env "FACTORY_PRODUCT_DIR=$home/product" --env "FACTORY_RECYCLE=$mode" \
    -- /bin/bash "$app/scripts/factory/$2"
}

# A dry recycle starts nothing, so it has no review job: it goes before the
# task runner changes, so no review dispatch outlives an `on`.
if [[ $mode != on ]]; then
  factory_job "$factory_scripts" remove "$reviews"
fi
job "$label" recycle/tick.sh 600 recycle.log
echo "session recycling: $mode ($label every 10 min, log $home/recycle.log)"
if [[ $mode == on ]]; then
  job "$reviews" recycle/reviews-tick.sh 20 reviews.log
  echo "review dispatch: on ($reviews every 20 s, log $home/reviews.log)"
fi
