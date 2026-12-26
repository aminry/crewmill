#!/usr/bin/env bash
# The staging-reset job (step4-design.md), separate from install.sh so
# the collectors and the slot scheduler never depend on it. Run it after
# install.sh has made the app worktree:
#
#   resets/install.sh off        no job (the default, and what --uninstall means)
#   resets/install.sh dry        the job runs every 2 minutes, reads staging, writes nothing
#   resets/install.sh on         the job resets staging counters, within owner decision 3
#   resets/install.sh --uninstall
#
# The lead's own manual reset takes the job's lock: `crewmill lock -- <command>`;
# `crewmill reset-end <gate>-<recipe> --reason <why>` ends an unfinished reset.
# `on` is the lead's to run, in the same step as the team brief's "No remote D1
# writes by agents" naming this job as the owner-approved exception (G6 condition 9).
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
require_own_home "$factory_scripts"
load_factory_project "$factory_scripts"
home=${FACTORY_HOME:-$HOME/$project_home}
app="$home/app"
product="$home/product"
label="${project_jobs}resets"
mode=${1:-off}
[[ $mode == --uninstall ]] && mode=off
[[ $mode =~ ^(off|dry|on)$ ]] || {
  echo 'usage: resets/install.sh off|dry|on|--uninstall' >&2
  exit 2
}

if [[ $mode == off ]]; then
  factory_job "$factory_scripts" remove "$label"
  echo "staging resets are off: $label removed"
  exit 0
fi
[[ -d $app/.git || -f $app/.git ]] || {
  echo "resets/install.sh: run install.sh first ($app is missing)" >&2
  exit 1
}

# Resolve the reviewed interval before replacing an installed job.
interval=$(FACTORY_PRODUCT_DIR="$product" node --disable-warning=ExperimentalWarning \
  --experimental-strip-types "$factory_scripts/project-cli.ts" interval staging-resets)

# The scheduler starts jobs with a bare PATH: only the tools the job runs.
path=/usr/bin:/bin:/usr/sbin:/sbin
for tool in node gh git pnpm; do
  found=$(command -v "$tool") || {
    echo "resets/install.sh: $tool is not on PATH" >&2
    exit 1
  }
  path="$(dirname "$found"):$path"
done
# wrangler is installed into the product checkout, once; tick.sh follows the lockfile.
pnpm --dir "$product" install --frozen-lockfile --prefer-offline

factory_job "$factory_scripts" install "$label" --every "$interval" --log "$home/resets.log" \
  --env "PATH=$path" --env "FACTORY_HOME=$home" --env-if-set FACTORY_INSTALLATION \
  --env "FACTORY_PRODUCT_DIR=$home/product" --env "FACTORY_RESETS=$mode" \
  -- /bin/bash "$app/scripts/factory/resets/tick.sh"
echo "staging resets: $mode ($label every ${interval}s, log $home/resets.log)"
