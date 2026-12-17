#!/usr/bin/env bash
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../factory" && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
load_factory_project "$factory_scripts"

task_id=${1:-}
if [[ $# -ne 1 || ! $task_id =~ $project_report_id ]]; then
  echo 'Usage: report-path.sh <task-id>' >&2
  exit 2
fi

root=$(git rev-parse --show-toplevel)
path="$root/$project_program/$task_id"
mkdir -p -- "$path"
printf '%s\n' "$path"
