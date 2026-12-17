#!/usr/bin/env bash
# One cost snapshot, as launchd runs it every hour (cost/install.sh): record every
# session's cumulative dollars and the day's tokens by billing class, and write
# yesterday's report once.
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
load_factory_project "$factory_scripts"
home=${FACTORY_HOME:-$HOME/$project_home}
product="$home/product"
log="$home/cost.log"
if [[ -f $log ]] && (($(wc -c <"$log") > 1000000)); then
  tail -n 1000 "$log" >"$log.tmp" && mv "$log.tmp" "$log"
fi
cd "$product"
exec node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" cost
