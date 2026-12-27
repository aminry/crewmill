#!/usr/bin/env bash
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
fan_out_projects "$factory_scripts" "${BASH_SOURCE[0]}"
priority=(nice -n 15)
if command -v taskpolicy >/dev/null; then
  priority=(taskpolicy -b)
elif command -v ionice >/dev/null; then
  priority+=(ionice -c 3)
else
  echo 'branch sweep kept all branches: no disk priority control'
  exit 0
fi
exec "${priority[@]}" node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/branch-sweep-job.ts"
