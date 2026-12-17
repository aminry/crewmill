#!/usr/bin/env bash
set -euo pipefail

pr=${1:-}
if [[ $# -ne 1 || ! $pr =~ ^[1-9][0-9]*$ ]]; then
  echo 'Usage: review-package.sh <pr-number>' >&2
  exit 2
fi

root=$(git rev-parse --show-toplevel)
cd "$root"
metadata=$(gh pr view "$pr" --json title,baseRefName,headRefName,headRefOid,closingIssuesReferences --jq '
  [.title, .baseRefName, .headRefName, .headRefOid,
   ((.closingIssuesReferences // []) | map(.url) | join(", ") |
    if . == "" then "No closing issue recorded." else . end)] | .[]
')
{
  IFS= read -r title
  IFS= read -r base_branch
  IFS= read -r head_branch
  IFS= read -r expected_head
  IFS= read -r issues
} <<< "$metadata"

if [[ ! $head_branch =~ ^((0|2[a-f])-[A-Z][A-Z0-9]*-[0-9]{2})-.+$ ]]; then
  echo 'Expected a PR head branch named <task-id>-<slug>.' >&2
  exit 1
fi
task_id=${BASH_REMATCH[1]}
git check-ref-format "refs/heads/$base_branch"
git fetch --no-tags origin "refs/heads/$base_branch" >&2
base=$(git rev-parse --verify FETCH_HEAD)
git fetch --no-tags origin "refs/pull/$pr/head" >&2
head=$(git rev-parse --verify FETCH_HEAD)
if [[ $head != "$expected_head" ]]; then
  echo 'PR head changed while fetching. Run review-package.sh again.' >&2
  exit 1
fi
merge_base=$(git merge-base "$base" "$head")
# A UI pull request lists its local screenshots under a "Screenshots" heading.
screenshots=$(gh pr view "$pr" --json body --jq .body | tr -d '\r' |
  awk '/^##[ \t]+Screenshots[ \t]*$/ { found = 1; next }
    found && /^##?[ \t]/ { exit }
    found && (NF || printed) { print; printed = 1 }')

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
output=$("$script_dir/report-path.sh" "$task_id")
package="$output/review-package.md"
temp=$(mktemp "$output/.review-package.XXXXXX")
trap 'rm -f -- "$temp"' EXIT

paths=(
  ':(exclude,glob)**/.env*'
  ':(exclude,glob)**/.env*/**'
  ':(exclude,glob)**/.dev.vars*'
  ':(exclude,glob)**/.dev.vars*/**'
)
diff_options=(--no-color --no-ext-diff --no-textconv --no-renames)
fence='```'
{
  printf '# %s\n\n## Linked issue\n\n%s\n\n' "$title" "$issues"
  if [[ -n $screenshots ]]; then
    printf '## Screenshots\n\n%s\n\n' "$screenshots"
  fi
  printf '## Commits\n\n%stext\n' "$fence"
  git log --no-notes --no-show-signature --format='%H %s' "$merge_base..$head"
  printf '%s\n\n## Diff stat\n\n%stext\n' "$fence" "$fence"
  git diff "${diff_options[@]}" --stat=200,160 "$merge_base" "$head" -- "${paths[@]}"
  printf '%s\n\n## Diff\n\n%sdiff\n' "$fence" "$fence"
  git diff "${diff_options[@]}" --patch --unified=10 "$merge_base" "$head" -- "${paths[@]}"
  printf '%s\n' "$fence"
} > "$temp"
mv -f -- "$temp" "$package"
printf '%s\n' "$package"
