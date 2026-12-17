#!/usr/bin/env bash
# One collect pass, as launchd runs it every 2 minutes (install.sh). It runs
# the factory code from its own checkout (the app) in the factory's checkout of
# the product, both moved at most every 10 minutes (update.sh), so no agent's
# moving worktree decides which version collects.
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
load_factory_bootstrap "$factory_scripts" --skip-legacy
# With several projects, this runs once for each of them (project-env.sh).
fan_out_projects "$factory_scripts" "${BASH_SOURCE[0]}" "$@"
home=${FACTORY_HOME:-$HOME/$project_home}
# The app and its updates belong to the installation, the rest to the project.
app="${FACTORY_INSTALLATION_HOME:-$home}/app"
product="$home/product"
log="$home/collect.log"
stamp="$home/app-updated"

# Keep the log to its last 2,000 lines once it passes 2 MB.
if [[ -f $log ]] && (($(wc -c <"$log") > 2000000)); then
  tail -n 2000 "$log" >"$log.tmp" && mv "$log.tmp" "$log"
fi

# A `product` inside the app is one no merge queue checked, and update.sh's
# clean leaves it (it is ignored). Stop until a person has looked at it: it may
# be somebody's checkout, so nothing here removes it (issue 2616).
if [[ -e $app/product || -L $app/product ]]; then
  echo "$(date -u +%FT%TZ) $app/product exists: the factory reads only $product. Nothing runs until it is moved away."
  exit 1
fi

if [[ ${FACTORY_TICK_REEXEC:-} != 1 ]] &&
  { [[ ! -f $stamp ]] || [[ -n $(find "$stamp" -mmin +10 2>/dev/null) ]]; }; then
  if bash "$factory_scripts/update.sh"; then
    touch "$stamp"
  else
    echo "$(date -u +%FT%TZ) could not move the checkouts to origin/main; collecting with $(git -C "$app" rev-parse --short HEAD)"
  fi
  updated_scripts=$(CDPATH='' cd -- "$app/scripts/factory" && pwd -P)
  if [[ $updated_scripts != "$factory_scripts" ]]; then
    # Bash still has the previous tick open. Load the published shell and
    # skip the refresh on re-entry, even if the stamp is absent.
    FACTORY_HOME="$home" FACTORY_TICK_REEXEC=1 exec bash "$updated_scripts/tick.sh" "$@"
  fi
fi
unset FACTORY_TICK_REEXEC
# Before anything that names a command to a session: a release that renames the
# commands publishes them here, and the retired names go once their time is up.
for mode in --refresh --expire-aliases; do
  bash "$factory_scripts/install-commands.sh" "${FACTORY_INSTALLATION_HOME:-$home}" "$mode" ||
    echo "$(date -u +%FT%TZ) could not update the factory commands ($mode)"
done
# launchd starts in /: from inside the product worktree, gh, the roster and the
# ledger resolve to the product, as they do for agents.
cd "$product"
export FACTORY_PRODUCT_DIR="$product"
# The preceding release could update Git without installing app dependencies.
if [[ ! -L $app ]]; then ensure_factory_dependencies "$app"; fi
load_factory_project "$factory_scripts"
# Refresh the subscription snapshot at most once per poll interval.
node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" capacity --collect ||
  echo "$(date -u +%FT%TZ) the subscription usage pass failed"
# Monitor the watch job from a separate tick, even if the watcher is down.
node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" watch --watch-job --notify ||
  echo "$(date -u +%FT%TZ) the watch job health probe failed"
FACTORY_WRITE_FORK_SECURITY=1 FACTORY_REPAIR_PR_OWNERS=1 node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" collect
# Refresh stale pull-request test merges before considering queue admission.
node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" refresh-workflows --write ||
  echo "$(date -u +%FT%TZ) the workflow refresh pass failed; see its lines above"
# Submit the initial product queue request for approved, green heads.
node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" auto-queue --write ||
  echo "$(date -u +%FT%TZ) the auto-queue pass failed"
# Finish processing the pull requests Mergify merged: only
# while MERGE_QUEUE is `mergify`, and `touch "$home/mergify-landed.off"` stops
# every write. A failed pass must not hold back the task closing below.
node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" landed --write ||
  echo "$(date -u +%FT%TZ) the landing pass failed; see its lines above"
# Which hosts have no runner online, for CI placement. The product hook
# writes the variable TRAIN_HOSTS_OFFLINE only while `host-offline.on` exists in
# the factory home. A failed pass must not hold back the task closing below.
node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" host-offline --write ||
  echo "$(date -u +%FT%TZ) the host-offline pass failed; see its lines above"
# Merges this repository's pull requests that G5 (and G6 where needed) approved,
# green and containing main (factory-merge.ts): only with `factory-merge.on` in
# the factory home, at most every 5 minutes. A failed pass must not hold back
# the task closing below.
node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" factory-merge --write ||
  echo "$(date -u +%FT%TZ) the factory-merge pass failed; see its lines above"
# After the collect, so it judges what this pass saw. It paces itself, and
# `touch "$home/close-tasks.off"` stops every write.
exec node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" close-tasks --write
