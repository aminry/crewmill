#!/usr/bin/env bash
# The production release command (Phase 2 step 3, .superpowers/program/factory/step3-design.md).
# Only the lead runs it, in their own shell and wrangler login.
#
#   scripts/program/release.sh plan   <sha> --name <n>
#   scripts/program/release.sh deploy <sha> --name <n> --confirm <digest> [--approved-by "<where the owner OK'd it>"] [--stop-runs]
#
# `plan` checks the SHA, the gate and the change list and prints a digest; `deploy` redoes the
# checks, refuses a stale digest, holds both heavy slots, records the rollback points, runs the
# unchanged scripts/deploy.sh, awaits the production smoke and writes the ledger line.
# It never rolls anything back: on a failure it prints the levers.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
location=$(node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$here/../factory/project-cli.ts" operator-command release --with-home </dev/null)
if [[ -z "$location" ]]; then
  printf '%s\n' 'operator command: release is not declared in the product factory configuration' >&2
  exit 1
fi
if [[ "$location" != *$'\n'* ]]; then
  printf '%s\n' 'operator command: release did not resolve a factory home' >&2
  exit 1
fi
# The reviewed project config supplies the home across factory installations.
entry=${location%$'\n'*}
export FACTORY_HOME=${location##*$'\n'}
# Replace the wrapper so the release owns the operator's streams and signals.
case "$entry" in
  *.sh) exec /bin/bash "$entry" "$@" ;;
  *) exec node --disable-warning=ExperimentalWarning --experimental-strip-types "$entry" "$@" ;;
esac
