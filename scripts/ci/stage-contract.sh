#!/usr/bin/env bash
# Stage a project's contract suite into this factory checkout: copy the
# project's `.factory/contract/*.ts` into scripts/factory/contract/, replacing
# what an earlier run staged (scripts/factory/contract/README.md).
#
#   bash scripts/ci/stage-contract.sh <project checkout>
#
# Run it from the factory checkout's root. The suite's relative imports resolve
# from scripts/factory/contract/, and `pnpm test:contract` reads the project
# from ./product, which the caller provides as a clone or a link.
set -euo pipefail

if [[ $# != 1 ]]; then
  echo 'usage: bash scripts/ci/stage-contract.sh <project checkout>' >&2
  exit 2
fi
product=$1
source=$product/.factory/contract
destination=scripts/factory/contract

if [[ ! -f package.json || ! -f $destination/README.md ]]; then
  echo 'Run this from the root of a factory checkout.' >&2
  exit 1
fi
# A link could stage files from, or write them to, anywhere on the runner.
for directory in "$product/.factory" "$source" "$destination"; do
  if [[ -L $directory || ! -d $directory ]]; then
    echo "Contract staging needs a real directory at $directory." >&2
    exit 1
  fi
done

shopt -s nullglob
files=("$source"/*.ts)
if [[ ${#files[@]} == 0 ]]; then
  echo "The project has no contract suite: no $source/*.ts." >&2
  exit 1
fi
for file in "${files[@]}"; do
  if [[ -L $file || ! -f $file ]]; then
    echo "Contract staging needs regular files: $file is not one." >&2
    exit 1
  fi
done

stale=("$destination"/*.ts)
if [[ ${#stale[@]} -gt 0 ]]; then
  rm -f -- "${stale[@]}"
fi
cp -- "${files[@]}" "$destination/"
echo "Staged ${#files[@]} contract files from $source."
