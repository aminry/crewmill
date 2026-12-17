#!/usr/bin/env bash
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../factory" && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
load_factory_project "$factory_scripts"

usage() {
  echo "Usage: role-worktree.sh <role> (see $project_team_doc)" >&2
  exit 2
}

[[ $# -eq 1 && $1 =~ ^[a-z-]+$ ]] || usage
root=$(git rev-parse --show-toplevel)
# The project keeps its role table on the reviewed branch, alongside the
# base commit the new worktree will use.
base=$(git --no-replace-objects -C "$root" rev-parse --verify "refs/remotes/origin/${project_product_base}^{commit}")
entry=$(git --no-replace-objects -C "$root" ls-tree "$base" -- "$project_team_doc")
read -r mode kind blob table_path <<< "$entry"
[[ $mode =~ ^100(644|755)$ && $kind == blob && $blob =~ ^[0-9a-f]+$ && $table_path == "$project_team_doc" ]] || usage
table=$(git --no-replace-objects -C "$root" cat-file blob "$blob")
slug=$(awk -F '|' -v role="$1" -v prefix="$project_prefix" '
  { cell = $2; gsub(/^[ \t]+|[ \t]+$/, "", cell) }
  cell == role && match($3, "`" prefix "-[a-z-]+`") {
    print substr($3, RSTART + 1, RLENGTH - 2)
  }
' <<< "$table")
[[ $slug =~ ^${project_prefix}-[a-z-]+$ ]] || usage

parent=$(cd "$root/.." && pwd -P)
path="$parent/$slug"
if [[ -e $path || -L $path ]]; then
  common_dir=$(git rev-parse --path-format=absolute --git-common-dir)
  if [[ -L $path ]] ||
    [[ $(git -C "$path" rev-parse --show-toplevel 2>/dev/null) != "$path" ]] ||
    [[ $(git -C "$path" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) != "$common_dir" ]]; then
    echo "Not a worktree of this repository: $path" >&2
    exit 1
  fi
  status=$(git -C "$path" status --porcelain=v1 --untracked-files=all --ignore-submodules=none)
  if [[ -n $status ]]; then
    echo "Worktree has uncommitted changes: $path" >&2
    exit 1
  fi
else
  git --no-replace-objects worktree add --detach "$path" "$base" >&2
fi

printf '%s\n' "$path"
