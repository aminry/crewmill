#!/usr/bin/env bash
# Keep the installed path as a delegate to the project's runner-fleet hook.
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
load_factory_project "$factory_scripts"
home=${FACTORY_HOME:-$HOME/$project_home}
export FACTORY_PRODUCT_DIR="${FACTORY_PRODUCT_DIR:-$home/product}"
cd -- "$FACTORY_PRODUCT_DIR"
exec node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" fleet-tick "$@"
