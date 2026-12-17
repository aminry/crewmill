#!/usr/bin/env bash
# Install command wrappers independently of launchd so cutover can verify them
# before allowing the scheduled jobs to write to the moved state.
#
#   install-commands.sh <home>                   the commands, and the retired names
#                                                as forwarding aliases until the time
#                                                in <home>/legacy-cli-until
#   install-commands.sh <home> --refresh         the commands only, and only where this
#                                                home's commands are already installed
#                                                (the ticks, so a release can rename them)
#   install-commands.sh <home> --expire-aliases  removes the aliases once that time has passed
#
# A forwarding alias starts with the shebang, the alias marker and a line naming
# its deadline file. A product may forward older names of its own the same way;
# --expire-aliases removes those with the factory's.
#   install-commands.sh <home> --uninstall       removes the commands and the aliases
set -euo pipefail

home=${1:?factory home required}
if [[ $home != /* || ! -d $home || -L $home ]]; then
  printf '%s\n' 'install-commands.sh: expected an absolute, real factory home' >&2
  exit 2
fi
# shellcheck source=scripts/factory/retired-names.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/retired-names.sh"
bin="$HOME/.local/bin"
commands=(crewmill crewmill-task crewmill-slots)
retired=("$retired_command" "$retired_task_command" "$retired_slots_command")
# A named installation (FACTORY_INSTALLATION) has commands of its own, named
# after it. The default installation publishes the machine-wide crewmill-slots.
installation=${FACTORY_INSTALLATION:-}
if [[ -n $installation ]]; then
  if [[ ! $installation =~ ^[a-z][a-z0-9]*(-[a-z0-9]+)*$ || ${#installation} -gt 24 ||
    $installation =~ ^(default|app|task|slots|installations)$ ||
    $installation == task-* ]]; then
    printf '%s\n' "install-commands.sh: not an installation name: $installation" >&2
    exit 2
  fi
  commands=("crewmill-$installation" "crewmill-task-$installation")
  retired=("$retired_command-$installation" "$retired_task_command-$installation")
fi
marker='# Crewmill command wrapper'
alias_marker='# Crewmill forwarding alias'
deadline="$home/legacy-cli-until"
if [[ -L $deadline || ( -e $deadline && ! -f $deadline ) ]]; then
  printf '%s\n' 'install-commands.sh: expected a regular legacy-cli-until file' >&2
  exit 2
fi

until_line="# until: $deadline"

# Whether the file is a forwarding alias that ends with this home's deadline.
# Only its start is read: other programs in the folder can be large binaries.
alias_of_home() {
  local top
  [[ -f $1 && ! -L $1 ]] || return 1
  top=$(/usr/bin/head -c 1024 -- "$1" 2>/dev/null | /usr/bin/tr -d '\0') || return 1
  [[ $top == $'#!/usr/bin/env bash\n'"$alias_marker"$'\n'"$until_line"$'\n'* ]]
}

# Whether the file at this command name is one this installer wrote.
has_marker() {
  local path="$bin/$1" wanted
  shift
  [[ -f $path && ! -L $path ]] || return 1
  for wanted in "$@"; do
    ! /usr/bin/grep -Fxq -- "$wanted" "$path" || return 0
  done
  return 1
}

# Removes each of these names that holds a file with one of the markers.
remove_marked() {
  local name
  for name in "${names[@]}"; do
    ! has_marker "$name" "$@" || rm -- "$bin/$name"
  done
}

# Reads the deadline and the clock into cutoff and now; fails unless both are numbers.
read_clock() {
  [[ -f $deadline ]] || return 1
  cutoff=$(cat "$deadline" 2>/dev/null) || return 1
  now=$(date +%s) || return 1
  [[ $cutoff =~ ^[0-9]{1,12}$ && $now =~ ^[0-9]{1,12}$ ]]
}

aliases_active() {
  local cutoff now
  read_clock && (( 10#$now < 10#$cutoff ))
}

# Only a readable deadline and a clock that has reached it: an unreadable file
# or a clock that failed once must not remove aliases that are still due.
aliases_expired() {
  local cutoff now
  read_clock && (( 10#$now >= 10#$cutoff ))
}

# Whether a command of this home, under either name, is installed already.
installed_here() {
  local name script line
  script=$(printf '%q' "$home/app/scripts/factory/factory.ts")
  for name in "${commands[0]}" "${retired[0]}"; do
    has_marker "$name" "$marker" "$retired_marker" || continue
    # The whole path, not a tail of another home's: it must follow a space.
    while IFS= read -r line; do
      [[ $line == 'exec node '"$script"' "$@"' ||
        $line == 'exec node '*[!\\]" $script"' "$@"' ]] && return 0
    done <"$bin/$name"
  done
  return 1
}

mode=${2:-}
(( $# <= 2 )) || exit 2
case "$mode" in
  '') ;;
  --refresh)
    installed_here || exit 0
    ;;
  --uninstall)
    names=("${commands[@]}" "${retired[@]}")
    remove_marked "$marker" "$alias_marker" "$retired_marker"
    exit 0
    ;;
  --expire-aliases)
    if aliases_expired; then
      for path in "$bin"/*; do
        ! alias_of_home "$path" || rm -- "$path"
      done
    fi
    exit 0
    ;;
  *) exit 2 ;;
esac
mkdir -p "$bin"

# Keep unrelated programs (including symlinks to directories) at these names.
check_destination() {
  local path="$bin/$1"
  [[ ! -e $path && ! -L $path ]] && return 0
  has_marker "$1" "$marker" "$alias_marker" "$retired_marker" && return 0
  printf '%s\n' "install-commands.sh: $path already exists and is not a factory wrapper" >&2
  return 1
}

aliases=()
if [[ -z $mode ]] && aliases_active; then
  aliases=("${retired[@]}")
fi
# Refuse before writing any of them.
for name in "${commands[@]}" ${aliases[@]+"${aliases[@]}"}; do
  check_destination "$name"
done

# Runs as the end of a pipeline, so in a subshell of its own: the trap is set
# there, and a failure or a signal after mktemp leaves no half-written file.
publish() {
  local name=$1
  pending=$(mktemp "$bin/.$name.XXXXXXXX")
  trap 'rm -f -- "$pending"' EXIT
  cat >"$pending"
  chmod 755 "$pending"
  if [[ -x $bin/$name ]] && cmp -s "$pending" "$bin/$name"; then
    rm -- "$pending"
  else
    mv -f -- "$pending" "$bin/$name"
  fi
}

for name in "${commands[@]}"; do
  if [[ $name == crewmill-slots ]]; then
    {
      printf '#!/usr/bin/env bash\n%s\n' "$marker"
      printf 'exec %q slots "$@"\n' "$bin/crewmill"
    } | publish "$name"
  else
    script=factory
    [[ $name != crewmill-task && $name != "crewmill-task-$installation" ]] || script=task
    {
      printf '#!/usr/bin/env bash\n%s\n' "$marker"
      # A call from a session of another installation must not be taken back to it:
      # its project and capacity settings are dropped, and the name is this installation's own.
      # shellcheck disable=SC2016
      printf 'if [[ -n ${FACTORY_INSTALLATION_HOME:-} && $FACTORY_INSTALLATION_HOME != %q ]]; then\n' "$home"
      printf '  unset FACTORY_INSTALLATION_HOME FACTORY_PROJECT_ID FACTORY_PROJECT_MAX_SESSIONS FACTORY_INSTALLATION_MAX_SESSIONS FACTORY_SIBLING_BUILDERS\nfi\n'
      printf 'export FACTORY_HOME=%q FACTORY_PRODUCT_DIR=%q\n' "$home" "$home/product"
      if [[ -n $installation ]]; then
        printf 'export FACTORY_INSTALLATION=%q\n' "$installation"
      else
        printf 'unset FACTORY_INSTALLATION\n'
      fi
      printf 'exec node --disable-warning=ExperimentalWarning --experimental-strip-types %q "$@"\n' "$home/app/scripts/factory/$script.ts"
    } | publish "$name"
  fi
done

# Each retired name forwards to the command in the same position, arguments and
# exit status with it, and answers 127 from the deadline on.
for index in ${aliases[@]+"${!aliases[@]}"}; do
  name=${aliases[index]}
  replacement=${commands[index]}
  {
    printf '#!/usr/bin/env bash\n%s\n%s\n' "$alias_marker" "$until_line"
    printf 'deadline_file=%q\n' "$deadline"
    cat <<'ALIAS'
cutoff=''
if [[ -f $deadline_file && ! -L $deadline_file ]]; then
  cutoff=$(cat "$deadline_file" 2>/dev/null) || cutoff=''
fi
now=$(date +%s) || now=''
if [[ ! $cutoff =~ ^[0-9]{1,12}$ || ! $now =~ ^[0-9]{1,12}$ ]] ||
  (( 10#$now >= 10#$cutoff )); then
ALIAS
    printf '  printf "%%s\\n" %q >&2\n' "$name has expired. Use $replacement."
    printf '  exit 127\nfi\nexec %q "$@"\n' "$bin/$replacement"
  } | publish "$name"
done
