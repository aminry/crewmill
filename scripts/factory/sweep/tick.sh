#!/usr/bin/env bash
# One sweep tick, as launchd runs it every hour (sweep/install.sh), from the
# factory's own checkout of origin/main, with PATH, the factory home and
# FACTORY_SWEEP only. Each hour continues any unfinished part of the daily sweep.
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
load_factory_project "$factory_scripts"
home=${FACTORY_HOME:-$HOME/$project_home}
product="$home/product"
log="$home/scratch-sweep.log"
if [[ -f $log ]] && (($(wc -c <"$log") > 2000000)); then
  tail -n 5000 "$log" >"$log.tmp" && mv "$log.tmp" "$log"
fi
cd "$product"
priority=(nice -n 12)
if command -v taskpolicy >/dev/null && taskpolicy -b true 2>/dev/null; then
  priority=(taskpolicy -b "${priority[@]}")
elif command -v ionice >/dev/null && ionice -c 3 true 2>/dev/null; then
  priority=(ionice -c 3 "${priority[@]}")
fi
exec "${priority[@]}" node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" sweep
