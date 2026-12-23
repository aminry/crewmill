#!/usr/bin/env bash
# One contract-runs tick, as launchd runs it every minute
# (contract-runs/install.sh): it starts a pulls pass apart when one is due and
# runs the merge-queue lane itself, from the factory's own checkout of origin/main.
# Only the factory's own project runs anything (contract-runs.ts), and only
# while contract-runs.on is in its home.
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
load_factory_bootstrap "$factory_scripts" --skip-legacy
# With several projects, this runs once for each of them (project-env.sh).
fan_out_projects "$factory_scripts" "${BASH_SOURCE[0]}" "$@"
home=${FACTORY_HOME:-$HOME/$project_home}
product="$home/product"
FACTORY_PRODUCT_DIR="$product" load_factory_project "$factory_scripts"
log="$home/contract-runs.log"
if [[ -f $log ]] && (($(wc -c <"$log") > 2000000)); then
  # In place, not by a rename: a detached pulls pass may still append to it.
  tail -n 2000 "$log" >"$log.tmp" && cat "$log.tmp" >"$log" && rm -f "$log.tmp"
fi
cd "$product"
exec node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" contract-runs --write
