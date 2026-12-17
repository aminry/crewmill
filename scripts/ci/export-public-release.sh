#!/usr/bin/env bash
# Copy a reviewed commit into a new, local one-commit repository.
set -euo pipefail
umask 077
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_NAMESPACE GIT_INDEX_FILE
unset GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT
unset GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_AUTHOR_DATE
unset GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL GIT_COMMITTER_DATE EMAIL
unset GIT_CONFIG_SYSTEM GIT_CONFIG GIT_TEMPLATE_DIR
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 TZ=UTC

if [[ $# != 2 ]]; then
  echo "usage: bash scripts/ci/export-public-release.sh <commit> <new-output-directory>" >&2
  exit 2
fi

source_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source_sha="$(git -C "$source_root" --no-replace-objects rev-parse --verify --end-of-options "$1^{commit}")"
object_format="$(git -C "$source_root" rev-parse --show-object-format)"
output="$2"

# Compare committed modes and blob IDs, even for ignored files and symlinks.
expected="$(git -C "$source_root" --no-replace-objects ls-tree -rz --full-tree "$source_sha" |
  python3 -I -c 'import sys
entries = sys.stdin.buffer.read().split(b"\0")
for entry in filter(None, entries):
    _, path = entry.split(b"\t", 1)
    if path != b".factory" and not path.startswith(b".factory/"):
        sys.stdout.buffer.write(entry + b"\0")
' | git -C "$source_root" hash-object --stdin)"

mkdir -- "$output"
trap 'rm -rf -- "$output"' EXIT
git -C "$source_root" --no-replace-objects archive --format=tar "$source_sha" -- . ':(top,exclude).factory' |
  tar -xf - -C "$output"
git -C "$output" init -q --template= --object-format="$object_format" -b main
git -C "$output" -c core.autocrlf=false -c core.filemode=true \
  -c core.symlinks=true -c core.attributesFile=/dev/null add -f -A
tree="$(git -C "$output" write-tree)"
actual="$(git -C "$output" ls-tree -rz --full-tree "$tree" |
  git -C "$output" hash-object --stdin)"
if [[ "$actual" != "$expected" ]]; then
  echo 'Exported entries differ from the reviewed source.' >&2
  exit 1
fi
author_name='Crewmill contributors'
author_email='contributors@example.invalid'
identity="$author_name <$author_email>"
git -C "$output" -c "user.name=$author_name" -c "user.email=$author_email" \
  -c commit.gpgSign=false -c core.hooksPath=/dev/null \
  commit -qm 'Initial Crewmill release'
test "$(git -C "$output" show -s --format='%an <%ae>' HEAD)" = "$identity"
test "$(git -C "$output" show -s --format='%cn <%ce>' HEAD)" = "$identity"
test "$(git -C "$output" rev-list --count HEAD)" = 1
test -z "$(git -C "$output" remote)"
test -z "$(git -C "$output" status --porcelain)"
trap - EXIT
printf 'Source %s\nRoot   %s\nTree   %s\n' "$source_sha" "$(git -C "$output" rev-parse HEAD)" "$tree"
