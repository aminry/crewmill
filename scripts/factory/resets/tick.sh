#!/usr/bin/env bash
# One launchd staging-reset pass, at the interval set by the project's declaration.
# The factory command dispatches the reviewed product operation and shares its
# lock and event log with the commands operators run manually. The job still
# uses only the PATH, factory home, product checkout and FACTORY_RESETS from launchd.
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
load_factory_project "$factory_scripts"
home=${FACTORY_HOME:-$HOME/$project_home}
product="$home/product"
log="$home/resets.log"

# Keep the log to its last 2,000 lines once it passes 2 MB.
if [[ -f $log ]] && (($(wc -c <"$log") > 2000000)); then
  tail -n 2000 "$log" >"$log.tmp" && mv "$log.tmp" "$log"
fi

cd "$product"
# wrangler comes from the product checkout's install; follow its lockfile when main's changed.
if [[ ! -d node_modules ]] || [[ pnpm-lock.yaml -nt node_modules/.modules.yaml ]]; then
  pnpm install --frozen-lockfile --prefer-offline 9<&- >>"$log" 2>&1
fi
exec node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" staging-reset
