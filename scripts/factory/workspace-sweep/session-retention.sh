#!/usr/bin/env bash
# The session retention pass (session-retention.ts), which each workspace-sweep
# tick runs after the sweep (tick.sh). Nothing runs unless the job's
# FACTORY_SESSION_RETENTION is dry or on. In an installation with several
# projects it runs once for each enabled project (fan_out_projects), each with
# its own team label, retention setting, roster and home.
set -euo pipefail
[[ ${FACTORY_SESSION_RETENTION:-off} != off ]] || exit 0
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
fan_out_projects "$factory_scripts" "${BASH_SOURCE[0]}"
exec node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" session-retention
