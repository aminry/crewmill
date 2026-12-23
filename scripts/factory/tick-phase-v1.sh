#!/usr/bin/env bash
# The versioned entrypoint lets the multi-project runner know the newly
# published app still understands the same collect phases after an update.
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/." && pwd -P)
exec bash "$factory_scripts/tick.sh" --phase "$@"
