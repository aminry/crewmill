#!/usr/bin/env bash
# Keep the installed path as a delegate to the project's runner-fleet hook.
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
require_own_home "$factory_scripts"
# A named installation (FACTORY_INSTALLATION) has its own home and checkout.
load_factory_bootstrap "$factory_scripts"
home=${FACTORY_HOME:-$HOME/$project_home}
if [[ -z ${FACTORY_PRODUCT_DIR:-} && -d $home/product ]]; then
  export FACTORY_PRODUCT_DIR="$home/product"
fi
exec node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" fleet-install "$@"
