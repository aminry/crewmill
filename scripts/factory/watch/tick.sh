#!/usr/bin/env bash
# The watcher's direct sends, as launchd runs them every 2 minutes (watch/install.sh):
# the watch lines whose answer is fixed go straight to the agent who acts on
# them, no model between (crewmill watch --only ... --notify).
set -euo pipefail
# Resolve the release once for the helper, settings and both Node calls.
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
# With several projects, this runs once for each of them (project-env.sh).
fan_out_projects "$factory_scripts" "${BASH_SOURCE[0]}" "$@"
load_factory_project "$factory_scripts"
home=${FACTORY_HOME:-$HOME/$project_home}
product="$home/product"
log="$home/watch.log"
if [[ -f $log ]] && (($(wc -c <"$log") > 1000000)); then
  tail -n 1000 "$log" >"$log.tmp" && mv "$log.tmp" "$log"
fi
cd "$product"
# First the nightly full run, dispatched when GitHub's schedule has not started
# it. A failed product hook must not hold up the sends.
node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" nightly ||
  echo "$(date -u +%FT%TZ) the nightly dispatch failed"
watch_status=0
node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" watch --push \
  --only routed --notify || watch_status=$?
# Keep CI notices separate from the incident routes so each gets a pass.
node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" pr-check-notices ||
  echo "$(date -u +%FT%TZ) the pull request check notice pass failed"
node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" dependency-notices ||
  echo "$(date -u +%FT%TZ) the dependency notice pass failed"
# The doctor's lead-safe repairs, every 10 minutes behind watch.repairs (off,
# dry or on; auto-repairs.ts), after the sends so a slow pass holds up none.
node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" doctor --auto ||
  echo "$(date -u +%FT%TZ) the doctor repair pass failed"
exit "$watch_status"
