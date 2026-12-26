#!/bin/sh
# Read the reviewed config without evaluating the values as shell code.
load_factory_project() {
  project_checkout=${FACTORY_PRODUCT_DIR:-}
  if [ -z "$project_checkout" ] && [ -n "${FACTORY_HOME:-}" ] && [ -d "$FACTORY_HOME/product" ]; then
    project_checkout="$FACTORY_HOME/product"
  fi
  # A named installation's checkout is in its own home, which its name gives.
  if [ -z "$project_checkout" ] && [ -n "${FACTORY_INSTALLATION:-}" ] && [ -n "${HOME:-}" ]; then
    installation_settings=$(node --disable-warning=ExperimentalWarning --experimental-strip-types "$1/project-cli.ts" bootstrap) || return
    installation_home=${installation_settings%%"$(printf '\t')"*}
    if [ -d "$HOME/$installation_home/product" ]; then
      project_checkout="$HOME/$installation_home/product"
    fi
  fi
  if [ -n "$project_checkout" ]; then
    factory_project_settings=$(FACTORY_PRODUCT_DIR="$project_checkout" node --disable-warning=ExperimentalWarning --experimental-strip-types "$1/project-cli.ts" shell) || return
  else
    factory_project_settings=$(node --disable-warning=ExperimentalWarning --experimental-strip-types "$1/project-cli.ts" shell) || return
  fi
  # These variables are used by the scripts that source this file.
  # shellcheck disable=SC2034
  IFS="$(printf '\t')" read -r project_home project_config project_jobs project_name project_repo project_program project_rules project_areas project_factory_base project_factory_ci project_product_base project_team_doc project_prefix project_report_id project_fields_warned project_retired_jobs <<EOF_SETTINGS
$factory_project_settings
EOF_SETTINGS
  # The commands a job runs after this report the fields this factory version
  # ignores in the project file once per tick, not once each (project-file.ts).
  if [ "$project_fields_warned" != - ]; then
    export FACTORY_PROJECT_FIELDS_WARNED="$project_fields_warned"
  fi
}

# Updating the checkouts must still work when their last project config is broken.
load_factory_bootstrap() {
  factory_bootstrap_cli=$1/project-cli.ts
  shift
  factory_bootstrap_settings=$(node --disable-warning=ExperimentalWarning --experimental-strip-types "$factory_bootstrap_cli" bootstrap "$@") || return
  # shellcheck disable=SC2034
  IFS="$(printf '\t')" read -r project_home project_factory_ci project_legacy_home <<EOF_BOOTSTRAP
$factory_bootstrap_settings
EOF_BOOTSTRAP
}

# A named installation (FACTORY_INSTALLATION) works only in its own home, with its own
# checkout. An inherited FACTORY_HOME, FACTORY_INSTALLATION_HOME or FACTORY_PRODUCT_DIR of
# another installation would make its installer read, update or write that one. Run it
# before anything reads a project's settings. $1 is scripts/factory.
own_state() {
  if [ -n "$2" ] && [ "$2" != "$3" ]; then
    echo "install: installation $FACTORY_INSTALLATION uses $3, but $1 is $2: unset $1" >&2
    return 1
  fi
}
require_own_home() {
  [ -n "${FACTORY_INSTALLATION:-}" ] || return 0
  own_settings=$(node --disable-warning=ExperimentalWarning --experimental-strip-types "$1/project-cli.ts" bootstrap) || return 1
  own_home="$HOME/${own_settings%%"$(printf '\t')"*}"
  own_state FACTORY_HOME "${FACTORY_HOME:-}" "$own_home" &&
    own_state FACTORY_INSTALLATION_HOME "${FACTORY_INSTALLATION_HOME:-}" "$own_home" &&
    own_state FACTORY_PRODUCT_DIR "${FACTORY_PRODUCT_DIR:-}" "$own_home/product"
}

project_default_branch() {
  node --disable-warning=ExperimentalWarning --experimental-strip-types "$1/project-cli.ts" default-branch "$2"
}

# Runs `pnpm install` from inside a folder, never with --dir from another one:
# Corepack runs the pnpm that the package.json of its working folder pins, and
# anywhere else its latest, which refuses the folder's pinned packageManager
# (ERR_PNPM_BAD_PM_VERSION). A job starts in / and an installer in its
# caller's folder, often the home folder.
#   pnpm_install_in <folder> [pnpm install option]...
pnpm_install_in() {
  (cd -- "$1" && shift && pnpm install "$@")
}

# The PATH a job gets from its installer: the folder of each tool as this
# shell finds it, each once, in this shell's PATH order, then the system
# folders. So every tool resolves in the job to the very program found here:
# a later tool's folder (git's /usr/bin) can never shadow an earlier one's
# copy (a newer gh in a user folder), as prepending each folder in turn did.
#   path=$(job_path <installer> <tool>...)
job_path() {
  job_path_name=$1
  shift
  job_path_found=
  for job_path_tool in "$@"; do
    job_path_program=$(command -v -- "$job_path_tool") || {
      echo "$job_path_name: $job_path_tool is not on PATH" >&2
      return 1
    }
    case $job_path_program in
      /*) ;;
      *)
        echo "$job_path_name: $job_path_tool is not a program on PATH ($job_path_program)" >&2
        return 1
        ;;
    esac
    job_path_found="$job_path_found:$(dirname -- "$job_path_program")"
  done
  job_path_found="$job_path_found:"
  job_path_dirs=
  job_path_rest=$PATH:
  while [ -n "$job_path_rest" ]; do
    job_path_entry=${job_path_rest%%:*}
    job_path_rest=${job_path_rest#*:}
    [ "$job_path_entry" = / ] || job_path_entry=${job_path_entry%/}
    case $job_path_found in *":$job_path_entry:"*) ;; *) continue ;; esac
    case ":$job_path_dirs:" in *":$job_path_entry:"*) continue ;; esac
    job_path_dirs="$job_path_dirs:$job_path_entry"
  done
  printf '%s\n' "${job_path_dirs#:}:/usr/bin:/bin:/usr/sbin:/sbin"
}

ensure_factory_dependencies() {
  if [ -f "$1/pnpm-lock.yaml" ] && { [ ! -f "$1/node_modules/.modules.yaml" ] || [ "$1/pnpm-lock.yaml" -nt "$1/node_modules/.modules.yaml" ]; }; then
    CI=true pnpm_install_in "$1" --ignore-workspace --prod --frozen-lockfile --ignore-scripts --prefer-offline
  fi
}

# In an installation with several projects (a projects.json), runs the script
# that called this once for each enabled project, in priority order, with that
# project's home and checkout (crewmill project each), and exits with the result.
# It returns at once for a project's own run and where there is no registry, so
# an installation of one project runs exactly as before (the jobs' launchd
# agents all set FACTORY_HOME). Call it before anything reads the project.
#   fan_out_projects <factory scripts> <this script> [arguments]...
fan_out_projects() {
  [ -z "${FACTORY_PROJECT_ID:-}" ] || return 0
  fan_out_root=${FACTORY_INSTALLATION_HOME:-${FACTORY_HOME:-}}
  [ -n "$fan_out_root" ] && [ -f "$fan_out_root/projects.json" ] || return 0
  fan_out_scripts=$1
  shift
  node --disable-warning=ExperimentalWarning --experimental-strip-types \
    "$fan_out_scripts/factory.ts" project each -- bash "$@"
  exit $?
}

# The installation's job scheduler (platform/scheduler-cli.ts): launchd on macOS,
# systemd user units on Linux. Installers install, remove and read their jobs
# only through it.  $1 is scripts/factory.
#   factory_job <factory scripts> install <label> --every <seconds> --log <file> [--env NAME=value]... -- <program> [argument]...
#   factory_job <factory scripts> remove <label>...
factory_job() {
  factory_job_scripts=$1
  shift
  node --disable-warning=ExperimentalWarning --experimental-strip-types "$factory_job_scripts/platform/scheduler-cli.ts" "$@"
}

# The commands an agent runtime runs, one per word, which a job needs on its
# PATH: `paseo`, or the standalone runtime's provider CLIs (`claude`). $1 is
# scripts/factory, $2 the home the installer works in, and $3 a runtime to
# name instead of the installation's own.
#   runtime_tools <factory scripts> <home> [paseo|standalone]
runtime_tools() {
  FACTORY_HOME=${FACTORY_HOME:-$2} node --disable-warning=ExperimentalWarning --experimental-strip-types "$1/project-cli.ts" runtime-tools ${3:+"$3"}
}
