#!/usr/bin/env bash
# One recycle pass, as launchd runs it every 10 minutes (recycle/install.sh), from
# the factory's own checkout of origin/main, with PATH, the factory home and
# FACTORY_RECYCLE only.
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
log="$home/recycle.log"
if [[ -f $log ]] && (($(wc -c <"$log") > 2000000)); then
  tail -n 2000 "$log" >"$log.tmp" && mv "$log.tmp" "$log"
fi
# The sessions this pass starts are told to run these commands.
bash "$factory_scripts/install-commands.sh" "${FACTORY_INSTALLATION_HOME:-$home}" --refresh ||
  echo "$(date -u +%FT%TZ) could not update the factory commands"
cd "$product"
exec node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" recycle
