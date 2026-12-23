#!/usr/bin/env bash
# List a project for Factory CI's contract suites (README, "Working on the
# factory"): give the factory repository a read-only deploy key of the project's
# repository, and add the project to FACTORY_CONTRACT_PROJECTS.
#
#   bash scripts/factory/contract-key-setup.sh <owner/project repo> [<owner/factory repo>]
#
# The owner runs it, since it changes the project repository's settings. The
# factory repository defaults to this checkout's GitHub repository. Run again to
# rotate the key: the new key replaces the project's earlier ones of the same
# title once the secret holds it.
#
# The secret is CONTRACT_KEY_<OWNER>_<NAME>, upper case, with each other
# character as `_`.
#
# The key pair lives only in a private temp folder that the script removes. The
# private half goes from that file to `gh secret set` on stdin and is never
# printed or passed as an argument.
set -euo pipefail
umask 077

if [[ $# -lt 1 || $# -gt 2 ]]; then
  echo 'usage: bash scripts/factory/contract-key-setup.sh <owner/project repo> [<owner/factory repo>]' >&2
  exit 2
fi
project=$1
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
factory=${2:-$(cd "$root" && gh repo view --json nameWithOwner --jq .nameWithOwner)}
pattern='^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$'
for repo in "$project" "$factory"; do
  if [[ ! $repo =~ $pattern ]]; then
    echo "Not an <owner>/<name> repository: $repo" >&2
    exit 2
  fi
done
# Owner and name, so two owners' projects of one name get two secrets; the
# list refuses one secret for two projects (`my-app` and `my.app`). macOS's
# bash 3.2 has no ${name^^}.
name=$(printf '%s' "$project" | tr '[:lower:]' '[:upper:]')
secret=CONTRACT_KEY_${name//[^A-Z0-9]/_}
title="Factory contract read ($factory)"

# Read the current list first: a malformed one stops the script before any key
# exists. A missing variable is no project yet; any other failure stops it.
listed=$(gh variable list -R "$factory" --json name,value \
  --jq '.[] | select(.name == "FACTORY_CONTRACT_PROJECTS") | .value')
if ! variable=$(FACTORY_CONTRACT_PROJECTS=$listed \
  node "$root/scripts/ci/contract-projects.ts" with "$project" "$secret"); then
  echo "$variable" >&2
  exit 1
fi

earlier=$(gh api "repos/$project/keys" --paginate \
  --jq ".[] | select(.title == \"$title\") | .id")

folder=$(mktemp -d "${TMPDIR:-/tmp}/contract-key.XXXXXX")
trap 'rm -rf -- "$folder"' EXIT
ssh-keygen -q -t ed25519 -N '' -C "$title" -f "$folder/key" </dev/null >/dev/null

# Read-only: the job only fetches.
gh api "repos/$project/keys" --method POST \
  -f title="$title" -F key=@"$folder/key.pub" -F read_only=true \
  --jq '"Added read-only deploy key \(.id) to '"$project"'."'
gh secret set "$secret" -R "$factory" <"$folder/key"
rm -f -- "$folder/key" "$folder/key.pub"
echo "Stored the private half as the Actions secret $secret of $factory."

for id in $earlier; do
  gh api "repos/$project/keys/$id" --method DELETE
  echo "Removed the earlier deploy key $id."
done

gh variable set FACTORY_CONTRACT_PROJECTS -R "$factory" --body "$variable"
echo "FACTORY_CONTRACT_PROJECTS of $factory is now $variable"
