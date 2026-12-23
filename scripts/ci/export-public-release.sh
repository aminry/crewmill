#!/usr/bin/env bash
# Copy a reviewed commit into a new local repository as one commit: the first
# release's root commit, or with --parent one commit on top of the public
# repository's current main (docs/notes/going-public.md).
set -euo pipefail
umask 077
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_NAMESPACE GIT_INDEX_FILE
unset GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT
unset GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_AUTHOR_DATE
unset GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL GIT_COMMITTER_DATE EMAIL
unset GIT_CONFIG_SYSTEM GIT_CONFIG GIT_TEMPLATE_DIR
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 TZ=UTC

usage() {
  echo "usage: bash scripts/ci/export-public-release.sh [--parent <public-repository> <public-main-sha>] [--identity '<name> <email>'] <commit> <new-output-directory>" >&2
  exit 2
}

parent_repository='' parent_sha=''
# The owner's name and GitHub noreply address (owner, 2026-12-23), so no real
# address lands in a public commit; --identity overrides it.
identity='Amin Roudaki <6414758+aminry@users.noreply.github.com>'
while [[ $# -gt 0 && "$1" == --* ]]; do
  case "$1" in
    --parent)
      [[ $# -ge 3 ]] || usage
      parent_repository="$2" parent_sha="$3"
      shift 3
      ;;
    --identity)
      [[ $# -ge 2 ]] || usage
      identity="$2"
      shift 2
      ;;
    *) usage ;;
  esac
done
[[ $# == 2 ]] || usage
if [[ -n "$parent_repository" && ! "$parent_sha" =~ ^[0-9a-f]{40}([0-9a-f]{24})?$ ]]; then
  echo 'The public main commit must be a full SHA.' >&2
  exit 2
fi
# One name and one address, with nothing Git would read as a second field.
identity_pattern='^([^<>[:cntrl:]]*[^<>[:cntrl:][:space:]]) <([^<>[:cntrl:][:space:]]+@[^<>[:cntrl:][:space:]]+)>$'
if [[ ! "$identity" =~ $identity_pattern ]]; then
  echo "The identity must read '<name> <email>'." >&2
  exit 2
fi
author_name="${BASH_REMATCH[1]}"
author_email="${BASH_REMATCH[2]}"

source_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source_sha="$(git -C "$source_root" --no-replace-objects rev-parse --verify --end-of-options "$1^{commit}")"
source_tree="$(git -C "$source_root" --no-replace-objects rev-parse --verify "$source_sha^{tree}")"
object_format="$(git -C "$source_root" rev-parse --show-object-format)"
output="$2"

mkdir -- "$output"
trap 'rm -rf -- "$output"' EXIT
git -C "$source_root" --no-replace-objects archive --format=tar "$source_sha" |
  tar -xf - -C "$output"
git -C "$output" init -q --template= --object-format="$object_format" -b main
git -C "$output" -c core.autocrlf=false -c core.filemode=true \
  -c core.symlinks=true -c core.attributesFile=/dev/null add -f -A
# The same object format and entries give the same tree ID as the source.
tree="$(git -C "$output" write-tree)"
if [[ "$tree" != "$source_tree" ]]; then
  echo 'Exported entries differ from the reviewed source.' >&2
  exit 1
fi

message='Initial Crewmill release'
if [[ -n "$parent_repository" ]]; then
  # Read only the public main branch, as the unborn main: no tags, no remote.
  git -C "$output" fetch -q --no-tags --no-write-fetch-head --update-head-ok \
    -- "$parent_repository" "+refs/heads/main:refs/heads/main"
  fetched="$(git -C "$output" rev-parse --verify 'main^{commit}')"
  if [[ "$fetched" != "$parent_sha" ]]; then
    echo "The public main is at $fetched, not $parent_sha." >&2
    exit 1
  fi
  if [[ "$(git -C "$output" rev-parse "$parent_sha^{tree}")" == "$tree" ]]; then
    echo 'The public main already holds this tree.' >&2
    exit 1
  fi
  message='Crewmill release'
fi
git -C "$output" -c "user.name=$author_name" -c "user.email=$author_email" \
  -c commit.gpgSign=false -c core.hooksPath=/dev/null \
  commit -q --no-verify -m "$message"
test "$(git -C "$output" rev-parse 'HEAD^{tree}')" = "$tree"
test "$(git -C "$output" show -s --format='%an <%ae>' HEAD)" = "$identity"
test "$(git -C "$output" show -s --format='%cn <%ce>' HEAD)" = "$identity"
if [[ -n "$parent_repository" ]]; then
  test "$(git -C "$output" rev-parse HEAD^)" = "$parent_sha"
  test "$(git -C "$output" show -s --format=%P HEAD)" = "$parent_sha"
else
  test "$(git -C "$output" rev-list --count HEAD)" = 1
fi
test "$(git -C "$output" rev-list --count --all)" = "$(git -C "$output" rev-list --count HEAD)"
test -z "$(git -C "$output" remote)"
test -z "$(git -C "$output" status --porcelain)"
trap - EXIT
printf 'Source %s\nCommit %s\nParent %s\nTree   %s\n' "$source_sha" "$(git -C "$output" rev-parse HEAD)" "${parent_sha:-none}" "$tree"
