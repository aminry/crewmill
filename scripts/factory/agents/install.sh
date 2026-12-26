#!/usr/bin/env bash
# The standalone runtime's supervisor as a job (`agents`), for an
# installation whose runtime is `standalone` (runtime/standalone/). It runs
# all the time, from the factory app release, and starts each session's
# turns; the scheduler starts it again if it stops, and it exits by itself when the
# app moves to a new release. Turns run in their own process groups, so
# reinstalling or stopping it leaves running turns alone.
#
#   agents/install.sh on            install or reinstall it, and load it
#   agents/install.sh off           unload and remove it (what --uninstall means)
#
# Sessions, their logs and the roles file stay in the installation home.
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
require_own_home "$factory_scripts"
load_factory_project "$factory_scripts"
home=${FACTORY_HOME:-$HOME/$project_home}
app="$home/app"
label="${project_jobs}agents"
mode=${1:-}
[[ $mode == --uninstall ]] && mode=off
[[ $mode =~ ^(on|off)$ ]] || {
  echo 'usage: agents/install.sh on|off|--uninstall' >&2
  exit 2
}

if [[ $mode == off ]]; then
  factory_job "$factory_scripts" remove "$label"
  echo "the standalone supervisor is off: $label removed; sessions in $home/sessions are kept"
  exit 0
fi
if [[ ! -f $app/scripts/factory/runtime/standalone/supervisor-main.ts ]]; then
  echo "agents/install.sh: no supervisor in $app; run scripts/factory/install.sh first" >&2
  exit 1
fi
# The scheduler starts jobs with a bare PATH: give it the tools' folders as they
# are found now (node runs the supervisor, which runs git and the provider
# CLIs), and before them the installation's own commands, which every session
# runs (`crewmill`, `crewmill-task`): another installation's would act for that one.
path=/usr/bin:/bin:/usr/sbin:/sbin
# The agent runtime's commands: the standalone runtime's provider CLIs.
runtime_text=$(runtime_tools "$factory_scripts" "$home" standalone)
read -r -a runtime_commands <<<"$runtime_text"
for tool in git node gh "${runtime_commands[@]}"; do
  found=$(command -v "$tool") || {
    echo "agents/install.sh: $tool is not on PATH" >&2
    exit 1
  }
  path="$(dirname "$found"):$path"
done
commands="$HOME/.local/bin"
task_command=crewmill-task${FACTORY_INSTALLATION:+-$FACTORY_INSTALLATION}
[[ -x $commands/$task_command ]] || {
  echo "agents/install.sh: no $commands/$task_command; run scripts/factory/install.sh first" >&2
  exit 1
}
path="$commands:$path"
node=$(command -v node)
factory_job "$factory_scripts" install "$label" --keep-alive 10 --log "$home/agents.log" --cwd "$home" \
  --env "PATH=$path" --env "FACTORY_HOME=$home" --env "FACTORY_PRODUCT_DIR=$home/product" \
  --env-if-set FACTORY_INSTALLATION \
  -- "$node" --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$app/scripts/factory/runtime/standalone/supervisor-main.ts"
echo "the standalone supervisor is on: $label, log $home/agents.log"
