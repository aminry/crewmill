#!/usr/bin/env bash
# The program-folder backup job (scripts/factory/backup.ts), separate
# from install.sh. It keeps a dated snapshot of .superpowers/program, which is in
# no git repository, once a day, and the last 14.
#
#   backup/install.sh on
#   backup/install.sh off        (also --uninstall) no job; the snapshots are kept
#
# `touch $FACTORY_HOME/backup.off` stops it without uninstalling.
# Restore: `cp -a $FACTORY_HOME/backup/program/<date>/. <folder>/` (copy, never
# edit a snapshot in place: unchanged files are hard links shared between days).
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
require_own_home "$factory_scripts"
load_factory_project "$factory_scripts"
home=${FACTORY_HOME:-$HOME/$project_home}
app="$home/app"
label="${project_jobs}backup"
mode=${1:-on}
[[ $mode == --uninstall ]] && mode=off
[[ $mode =~ ^(off|on)$ ]] || {
  echo 'usage: backup/install.sh on|off|--uninstall' >&2
  exit 2
}

if [[ $mode == off ]]; then
  factory_job "$factory_scripts" remove "$label"
  echo "the program backup is off: $label removed, $home/backup is kept"
  exit 0
fi
[[ -d $app/.git || -f $app/.git ]] || {
  echo "backup/install.sh: run install.sh first ($app is missing)" >&2
  exit 1
}
path=/usr/bin:/bin:/usr/sbin:/sbin
for tool in node git; do
  found=$(command -v "$tool") || {
    echo "backup/install.sh: $tool is not on PATH" >&2
    exit 1
  }
  path="$(dirname "$found"):$path"
done
factory_job "$factory_scripts" install "$label" --every 3600 --log "$home/backup.log" \
  --env "PATH=$path" --env "FACTORY_HOME=$home" --env-if-set FACTORY_INSTALLATION \
  --env "FACTORY_PRODUCT_DIR=$home/product" \
  -- /bin/bash "$app/scripts/factory/backup/tick.sh"
echo "the program backup: on ($label, hourly check, one snapshot a day, log $home/backup.log)"
