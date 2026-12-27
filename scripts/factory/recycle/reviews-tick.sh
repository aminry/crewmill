#!/usr/bin/env bash
# One review dispatch pass, as launchd runs it every 20 seconds (recycle/install.sh
# on): queued reviews start in free slots without waiting for the recycle pass
# (tick.sh here), which still dispatches them when this job is down.
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
load_factory_bootstrap "$factory_scripts" --skip-legacy
home=${FACTORY_HOME:-$HOME/$project_home}
log="$home/reviews.log"
# Refresh the installation's log even on a quiet pass or before a long fan-out.
if [[ -d $home ]]; then touch "$log"; fi
# With several projects, this runs once for each of them (project-env.sh).
fan_out_projects "$factory_scripts" "${BASH_SOURCE[0]}" "$@"
product="$home/product"
if [[ -f $log ]] && (($(wc -c <"$log") > 1000000)); then
  tail -n 1000 "$log" >"$log.tmp" && mv "$log.tmp" "$log"
fi
# The 20-second job also picks up the handoff after a contract suite.
# Most installations' passes are this short until reviews get sessions.
retry=${FACTORY_INSTALLATION_HOME:-$home}/contract-builders.json
[[ -f $home/review-sessions.on || -f $retry ]] || exit 0
FACTORY_PRODUCT_DIR="$product" load_factory_bootstrap "$factory_scripts"
cd "$product"
export FACTORY_PRODUCT_DIR="$product"
factory=(node --disable-warning=ExperimentalWarning --experimental-strip-types "$factory_scripts/factory.ts")
result=0
if [[ -f $retry ]]; then
  FACTORY_RETRY_BUILDERS=1 "${factory[@]}" recycle || result=$?
fi
if [[ -f $home/review-sessions.on ]]; then
  "${factory[@]}" reviews || result=$?
fi
exit "$result"
