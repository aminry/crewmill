#!/usr/bin/env bash
# One workspace-sweep tick, as launchd runs it every hour
# (workspace-sweep/install.sh), from the factory's own checkout of origin/main.
# The daily lane acts once a day; the quick lane (merged or closed PRs) on every tick.
# Then the opt-in session retention pass, on every tick.
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
load_factory_project "$factory_scripts"
home=${FACTORY_HOME:-$HOME/$project_home}
product="$home/product"
log="$home/workspace-sweep.log"
if [[ -f $log ]] && (($(wc -c <"$log") > 2000000)); then
  tail -n 5000 "$log" >"$log.tmp" && mv "$log.tmp" "$log"
fi
cd "$product"
status=0
# Let interactive work take both CPU and disk first.
priority=(nice -n 10)
if command -v taskpolicy >/dev/null && taskpolicy -b true 2>/dev/null; then
  priority=(taskpolicy -b "${priority[@]}")
elif command -v ionice >/dev/null && ionice -c 3 true 2>/dev/null; then
  priority=(ionice -c 3 "${priority[@]}")
fi
"${priority[@]}" node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" workspace-sweep || status=$?
# The session retention pass, once for each project (session-retention.sh). It
# runs after the sweep, whose own failure does not hold it back, and the tick
# fails when either fails.
retention=0
bash "$factory_scripts/workspace-sweep/session-retention.sh" || retention=$?
if ((status == 0)); then status=$retention; fi
if [[ ${FACTORY_BRANCH_SWEEP:-off} != off && ! -e $home/workspace-sweep.off && ! -L $home/workspace-sweep.off ]]; then
  branches=0
  bash "$factory_scripts/workspace-sweep/branches.sh" || branches=$?
  if ((status == 0)); then status=$branches; fi
fi
exit "$status"
