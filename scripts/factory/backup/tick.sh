#!/usr/bin/env bash
# One backup tick, as launchd runs it every hour (backup/install.sh), from the
# factory's own checkout of origin/main. The backup itself acts once a day
# (a dated snapshot of the program folder; scripts/factory/backup.ts).
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
# A registered installation must reach the backup pass even when its
# installation-level product checkout is missing or has broken settings.
if [[ -n ${FACTORY_HOME:-} && -f $FACTORY_HOME/projects.json ]]; then
  home=$FACTORY_HOME
  workdir=$home
else
  load_factory_project "$factory_scripts"
  home=${FACTORY_HOME:-$HOME/$project_home}
  workdir="$home/product"
fi
log="$home/backup.log"
if [[ -f $log ]] && (($(wc -c <"$log") > 2000000)); then
  tail -n 2000 "$log" >"$log.tmp" && mv "$log.tmp" "$log"
fi
cd "$workdir"
exec node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" backup
