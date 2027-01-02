#!/usr/bin/env bash
# One collect pass, as launchd runs it every 2 minutes (install.sh). It runs
# the factory code from its own checkout (the app) in the factory's checkout of
# the product, both moved at most every 10 minutes (update.sh), so no agent's
# moving worktree decides which version collects.
set -euo pipefail
phase=all
if [[ ${1:-} == --phase ]]; then
  [[ $# == 2 && -n ${FACTORY_PROJECT_ID:-} ]] || exit 2
  case $2 in
    prepare|work|finish) phase=$2 ;;
    *) exit 2 ;;
  esac
fi
# The only writers to descriptor 3 are the profiled factory CLI processes.
# Do not export the opt-in to other shell commands or product hooks.
accounting=0
if [[ ${FACTORY_TICK_ACCOUNTING:-} == 1 && -n ${FACTORY_PROJECT_ID:-} &&
  ( $phase != all || ${FACTORY_COLLECT_ADMITTED:-} == 1 ) ]]; then
  accounting=1
fi
unset FACTORY_TICK_ACCOUNTING
owned_accounting=0
collect_reserved=0
collect_observed=0
# Report only fixed pass names, elapsed times and statuses. Keep the existing
# command output distinct from timing lines for readers of collect.log.
profile_pass() {
  local name=$1 started=$SECONDS status=0
  shift
  if [[ $accounting == 1 && $1 == node ]]; then
    FACTORY_TICK_ACCOUNTING=1 "$@" 4<&- || status=$?
  else
    "$@" 3>&- 4<&- || status=$?
  fi
  echo "$(date -u +%FT%TZ) tick profile $name: $((SECONDS - started)) s, exit $status"
  return "$status"
}
export FACTORY_TICK_PROFILE=1
tick_started=$(date +%s)
if [[ ${FACTORY_TICK_REEXEC:-} == 1 && ${FACTORY_TICK_STARTED:-} =~ ^[1-9][0-9]{0,11}$ ]]; then
  tick_started=$FACTORY_TICK_STARTED
fi
phase_label=
if [[ $phase != all ]]; then phase_label="$phase "; fi
finish_tick() {
  local status=$? accounting_status=0
  if [[ $owned_accounting == 1 ]]; then
    if [[ $collect_reserved == 1 ]]; then
      FACTORY_TICK_PROFILE=0 node --disable-warning=ExperimentalWarning --experimental-strip-types \
        "$factory_scripts/factory.ts" project collect-finish "$collect_observed" <&4 3>&- 4<&- ||
        accounting_status=$?
      if [[ $status == 0 ]]; then status=$accounting_status; fi
    fi
    exec 3>&- 4<&-
  fi
  echo "$(date -u +%FT%TZ) tick profile ${phase_label}total: $(($(date +%s) - tick_started)) s"
  exit "$status"
}
trap finish_tick EXIT
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
load_factory_bootstrap "$factory_scripts" --skip-legacy 3>&- 4<&-
# Keep shared app updates, usage polling and factory merges in project order;
# overlap only the per-project work between preparation and finishing.
fan_out_root=${FACTORY_INSTALLATION_HOME:-${FACTORY_HOME:-}}
if [[ -z ${FACTORY_PROJECT_ID:-} && -n $fan_out_root && -f $fan_out_root/projects.json ]]; then
  node --disable-warning=ExperimentalWarning --experimental-strip-types \
    "$factory_scripts/factory.ts" project collect-tick
  exit $?
fi
home=${FACTORY_HOME:-$HOME/$project_home}
# The app and its updates belong to the installation, the rest to the project.
app="${FACTORY_INSTALLATION_HOME:-$home}/app"
product="$home/product"
log="$home/collect.log"
stamp="$home/app-updated"

# Keep the log short even when the safety guard below stops the tick.
if [[ $phase == all || $phase == prepare ]]; then
  # Keep the log to its last 2,000 lines once it passes 2 MB.
  if [[ -f $log ]] && (($(wc -c <"$log") > 2000000)); then
    tail -n 2000 "$log" >"$log.tmp" && mv "$log.tmp" "$log"
  fi
fi

# A `product` inside the app is one no merge queue checked, and update.sh's
# clean leaves it (it is ignored). Stop until a person has looked at it: it may
# be somebody's checkout, so nothing here removes it.
if [[ -e $app/product || -L $app/product ]]; then
  echo "$(date -u +%FT%TZ) $app/product exists: the factory reads only $product. Nothing runs until it is moved away."
  exit 1
fi

if [[ $phase == all || $phase == prepare ]]; then
  if [[ ${FACTORY_TICK_REEXEC:-} != 1 ]] &&
    { [[ ! -f $stamp ]] || [[ -n $(find "$stamp" -mmin +10 2>/dev/null) ]]; }; then
    if profile_pass update bash "$factory_scripts/update.sh"; then
      touch "$stamp"
    else
      echo "$(date -u +%FT%TZ) could not move the checkouts to origin/main; collecting with $(git -C "$app" rev-parse --short HEAD)"
    fi
    updated_scripts=$(CDPATH='' cd -- "$app/scripts/factory" && pwd -P)
    if [[ $updated_scripts != "$factory_scripts" ]]; then
      if [[ $phase == prepare && ! -f $updated_scripts/tick-phase-v1.sh ]]; then
        # The app was replaced by a release without this phase protocol.
        # The parent will run complete ticks using that release.
        exit 75
      fi
      # Bash still has the previous tick open. Load the published shell and
      # skip the refresh on re-entry, even if the stamp is absent.
      FACTORY_HOME="$home" FACTORY_TICK_REEXEC=1 FACTORY_TICK_STARTED="$tick_started" FACTORY_TICK_ACCOUNTING="$accounting" exec bash "$updated_scripts/tick.sh" "$@"
    fi
  fi
  unset FACTORY_TICK_REEXEC FACTORY_TICK_STARTED
  # Before anything that names a command to a session: a release that renames the
  # commands publishes them here, and the retired names go once their time is up.
  for mode in --refresh --expire-aliases; do
    profile_pass "commands-${mode#--}" bash "$factory_scripts/install-commands.sh" "${FACTORY_INSTALLATION_HOME:-$home}" "$mode" ||
      echo "$(date -u +%FT%TZ) could not update the factory commands ($mode)"
  done
fi
# launchd starts in /: from inside the product checkout, gh, the roster and the
# ledger resolve to the product, as they do for agents.
cd "$product"
export FACTORY_PRODUCT_DIR="$product"
if [[ $phase == all || $phase == prepare ]]; then
  # The preceding release could update Git without installing app dependencies.
  if [[ ! -L $app ]]; then profile_pass dependencies ensure_factory_dependencies "$app"; fi
  if ! profile_pass project-config load_factory_project "$factory_scripts"; then
    # Most often a project file written for the next release, whose CI still
    # runs: try the app update again on the next tick, not up to 10 minutes on.
    rm -f -- "$stamp"
    echo "$(date -u +%FT%TZ) this project's file does not load with the app at $(git -C "$app" rev-parse --short HEAD); nothing else of this project runs, and the next tick tries the app update again"
    exit 1
  fi
  # Refresh the subscription snapshot at most once per poll interval.
  profile_pass capacity node --disable-warning=ExperimentalWarning --experimental-strip-types \
    "$factory_scripts/factory.ts" capacity --collect ||
    echo "$(date -u +%FT%TZ) the subscription usage pass failed"
  # Monitor the watch job even on ticks whose heavy collection is paced.
  profile_pass watch-job node --disable-warning=ExperimentalWarning --experimental-strip-types \
    "$factory_scripts/factory.ts" watch --watch-job --notify ||
    echo "$(date -u +%FT%TZ) the watch job health probe failed"
fi
if [[ $phase == prepare ]]; then exit 0; fi

if [[ $phase == all ]]; then
  # The multi-project driver reserves its start once for the installation.
  # A complete single-project tick reserves here, after preparation.
  if [[ ${FACTORY_COLLECT_ADMITTED:-} != 1 || -z ${FACTORY_PROJECT_ID:-} ]]; then
    # Use separate read/write descriptors on an unlinked private file. It
    # disappears even if the tick dies before it can settle its reservation.
    accounting_file=$(mktemp "$home/.collect-accounting.XXXXXXXX")
    exec 3>>"$accounting_file"
    exec 4<"$accounting_file"
    rm -f "$accounting_file"
    owned_accounting=1
    accounting=1
    pace_status=0
    profile_pass collect-start node --disable-warning=ExperimentalWarning --experimental-strip-types \
      "$factory_scripts/factory.ts" project collect-start || pace_status=$?
    if [[ $pace_status == 3 ]]; then exit 0; fi
    if [[ $pace_status != 0 ]]; then exit "$pace_status"; fi
    collect_reserved=1
  fi
  unset FACTORY_COLLECT_ADMITTED
fi

if [[ $phase == all || $phase == work ]]; then
  collect_status=0
  FACTORY_WRITE_FORK_SECURITY=1 FACTORY_REPAIR_PR_OWNERS=1 FACTORY_TICK_PARALLEL=1 profile_pass collect node --disable-warning=ExperimentalWarning --experimental-strip-types \
    "$factory_scripts/factory.ts" collect || collect_status=$?
  if [[ $collect_status == 132 || $collect_status == 139 ]]; then
    collect_signal=SIGILL
    if [[ $collect_status == 139 ]]; then collect_signal=SIGSEGV; fi
    echo "$(date -u +%FT%TZ) parallel collect terminated by $collect_signal (exit $collect_status); retrying serially"
    collect_status=0
    FACTORY_WRITE_FORK_SECURITY=1 FACTORY_REPAIR_PR_OWNERS=1 FACTORY_TICK_PARALLEL=0 profile_pass collect-serial node --disable-warning=ExperimentalWarning --experimental-strip-types \
      "$factory_scripts/factory.ts" collect || collect_status=$?
  fi
  if [[ $collect_status != 0 ]]; then exit "$collect_status"; fi
  collect_observed=1
  # Refresh stale pull-request test merges before considering queue admission.
  profile_pass refresh-workflows node --disable-warning=ExperimentalWarning --experimental-strip-types \
    "$factory_scripts/factory.ts" refresh-workflows --write ||
    echo "$(date -u +%FT%TZ) the workflow refresh pass failed; see its lines above"
  # Submit the initial product queue request for approved, green heads.
  profile_pass auto-queue node --disable-warning=ExperimentalWarning --experimental-strip-types \
    "$factory_scripts/factory.ts" auto-queue --write ||
    echo "$(date -u +%FT%TZ) the auto-queue pass failed"
  # Finish processing the pull requests Mergify merged: only
  # while MERGE_QUEUE is `mergify`, and `touch "$home/mergify-landed.off"` stops
  # every write. A failed pass must not hold back the task closing below.
  profile_pass landed node --disable-warning=ExperimentalWarning --experimental-strip-types \
    "$factory_scripts/factory.ts" landed --write ||
    echo "$(date -u +%FT%TZ) the landing pass failed; see its lines above"
  # Which hosts have no runner online, for CI placement. The product hook
  # writes the variable TRAIN_HOSTS_OFFLINE only while `host-offline.on` exists in
  # the factory home. A failed pass must not hold back the task closing below.
  profile_pass host-offline node --disable-warning=ExperimentalWarning --experimental-strip-types \
    "$factory_scripts/factory.ts" host-offline --write ||
    echo "$(date -u +%FT%TZ) the host-offline pass failed; see its lines above"
fi
if [[ $phase == work ]]; then exit 0; fi

# Merges this repository's pull requests that G5 (and G6 where needed) approved,
# green and containing main (factory-merge.ts): only with `factory-merge.on` in
# the factory home, at most every 5 minutes. A failed pass must not hold back
# the task closing below.
profile_pass factory-merge node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" factory-merge --write ||
  echo "$(date -u +%FT%TZ) the factory-merge pass failed; see its lines above"
# After the collect, so it judges what this pass saw. It paces itself, and
# `touch "$home/close-tasks.off"` stops every write.
profile_pass close-tasks node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" close-tasks --write
