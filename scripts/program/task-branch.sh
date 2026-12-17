#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo 'Usage: task-branch.sh <task-id> [--issue <n> | --title <plan-title>]' >&2
  echo 'Pass --issue for a new task branch, or --title before its issue exists.' >&2
  exit 2
}

task_id=${1:-}
source=${2:-}
value=${3:-}
[[ $task_id =~ ^(0|2[a-f])-[A-Z][A-Z0-9]*-[0-9]{2}$ ]] || usage
if [[ $# -ne 1 ]]; then
  [[ $# -eq 3 ]] || usage
  case "$source" in
    --issue) [[ $value =~ ^[1-9][0-9]*$ ]] || usage ;;
    --title) [[ -n $value ]] || usage ;;
    *) usage ;;
  esac
fi

status=$(git status --porcelain=v1 --untracked-files=all --ignore-submodules=none)
if [[ -n $status ]]; then
  echo 'Worktree has uncommitted changes.' >&2
  exit 1
fi

git fetch --prune origin
remote=$(git for-each-ref --format='%(refname)' "refs/remotes/origin/$task_id-*")
if [[ $remote == *$'\n'* ]]; then
  echo "Multiple remote task branches match $task_id:" >&2
  printf '%s\n' "$remote" >&2
  exit 1
fi

if [[ -n $remote ]]; then
  branch=${remote#refs/remotes/origin/}
  if git show-ref --verify --quiet "refs/heads/$branch"; then
    git switch --no-guess "$branch"
    git merge --ff-only "origin/$branch"
    git branch --set-upstream-to="origin/$branch" "$branch"
  else
    git switch --create "$branch" --track "origin/$branch"
  fi
  exit 0
fi

local_branch=$(git for-each-ref --format='%(refname:strip=2)' "refs/heads/$task_id-*")
if [[ $local_branch == *$'\n'* ]]; then
  echo "Multiple local task branches match $task_id:" >&2
  printf '%s\n' "$local_branch" >&2
  exit 1
fi
if [[ -n $local_branch ]]; then
  git switch --no-guess "$local_branch"
  exit 0
fi

case "$source" in
  --issue) title=$(gh issue view "$value" --json title --jq '.title') ;;
  --title) title=$value ;;
  *) usage ;;
esac
title=${title#"$task_id "}
slug=$(printf '%s' "$title" | LC_ALL=C tr '[:upper:]' '[:lower:]' |
  LC_ALL=C tr -cs 'a-z0-9' '-' | sed 's/^-//; s/-$//' | cut -c 1-40 | sed 's/-$//')
if [[ -z $slug ]]; then
  echo 'The task title has no ASCII words for a branch slug.' >&2
  exit 1
fi
git switch --create "$task_id-$slug" --no-track origin/main
