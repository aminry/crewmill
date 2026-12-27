#!/usr/bin/env bash
# Moves the factory's two checkouts, as tick.sh runs it at most every 10 minutes:
# - product to its default branch, which its merge queue keeps green;
# - app to its default branch only when CI passed on its tree (main's own run,
#   or a pull request run of that exact tree) and the release can start.
set -euo pipefail
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
# A broken product compatibility file must not prevent updating its checkout.
load_factory_bootstrap "$factory_scripts" --skip-legacy
home=${FACTORY_HOME:-$HOME/$project_home}
# The app, its releases and the update lock belong to the installation, the
# product checkout to the project (they are one folder with a single project).
installation=${FACTORY_INSTALLATION_HOME:-$home}
app="$installation/app"
product="$home/product"

if [[ ${1:-} != --locked ]]; then
  exec python3 -I "$factory_scripts/app-release.py" lock "$installation" "$factory_scripts/update.sh"
fi

project_product_base=$(project_default_branch "$factory_scripts" "$product")
project_factory_base=$(project_default_branch "$factory_scripts" "$app")
git -C "$product" fetch --quiet origin "$project_product_base"
git -C "$product" checkout --quiet --force --detach "origin/$project_product_base"
git -C "$product" clean -fdq

git -C "$app" fetch --quiet origin "$project_factory_base"
target=$(git -C "$app" rev-parse "origin/$project_factory_base")
previous=$(git -C "$app" rev-parse HEAD)
conclusion=
if [[ $target != "$previous" ]]; then
  # gh takes {owner}/{repo} from the checkout it runs in: the app's.
  runs="repos/{owner}/{repo}/actions/workflows/$project_factory_ci/runs?head_sha=$target&branch=$project_factory_base&event=push&per_page=1"
  conclusion=$(cd "$app" && gh api "$runs" --jq '.workflow_runs[0].conclusion // empty') ||
    conclusion=unreadable
fi

# A landing from the merge queue, or one merged in place, already passed this
# workflow on a pull request whose head has exactly the tree of the new main
# (issue 352): that run counts instead of a wait of about 20 minutes for main's
# own. The tree decides, never a branch name. The pull request's run tested its
# head merged with the main of the time, which is the head's own tree only when
# that main brought nothing the head lacks: main gained no more commits since
# their merge base than the head's history has. Any doubt waits for main's run,
# and a failed main run is never overridden.
tested_tree_run() {
  local checkout=$1 commit=$2 tree runs run sha found base on_main on_head
  tree=$(git -C "$checkout" rev-parse --verify --quiet "$commit^{tree}") || return 1
  runs=$(cd "$checkout" && gh api "repos/{owner}/{repo}/actions/workflows/$project_factory_ci/runs?event=pull_request&status=success&per_page=20" \
    --jq ".workflow_runs[] | select(.path == \".github/workflows/$project_factory_ci\" and .event == \"pull_request\" and .conclusion == \"success\" and .head_repository.full_name == .repository.full_name) | \"\(.id) \(.head_sha)\"") ||
    return 1
  while read -r run sha; do
    [[ $run =~ ^[1-9][0-9]*$ && $sha =~ ^[0-9a-f]{40}$ ]] || continue
    found=$(cd "$checkout" && gh api "repos/{owner}/{repo}/git/commits/$sha" --jq .tree.sha) || continue
    [[ $found == "$tree" ]] || continue
    git -C "$checkout" fetch --quiet origin "$sha" || continue
    [[ $(git -C "$checkout" rev-parse --verify --quiet "$sha^{tree}") == "$tree" ]] || continue
    base=$(git -C "$checkout" merge-base "$sha" "$commit") || continue
    on_main=$(git -C "$checkout" rev-list --count --first-parent "$base..$commit") || continue
    on_head=$(git -C "$checkout" rev-list --count --first-parent "$base..$sha") || continue
    if ((on_main <= on_head)); then
      echo "$run"
      return 0
    fi
  done <<<"$runs"
  return 1
}
if [[ $target != "$previous" && -z $conclusion ]] && tested=$(tested_tree_run "$app" "$target"); then
  echo "$(date -u +%FT%TZ) the app moves to ${target:0:9}: pull request CI run $tested passed on its tree"
  conclusion=success
fi

# Share the existing CI result across the installation's projects and watch.
block="$installation/app-ci-block"
case "$conclusion" in
  failure|timed_out|startup_failure|action_required|cancelled)
    (
      pending=$(mktemp "$block.XXXXXXXX") || exit 1
      trap 'rm -f -- "$pending"' EXIT
      printf '%s %s %s\n' "$previous" "$target" "$conclusion" >"$pending" &&
        mv -f -- "$pending" "$block"
    ) || echo "could not record the factory app CI blocker" >&2
    ;;
  *)
    rm -f -- "$block" || echo "could not clear the factory app CI blocker" >&2
    ;;
esac

# While main's newest commit is still in CI, install the newest commit after
# the current release whose own push run passed: landings that come faster
# than one CI run would otherwise keep every installation on its old release
# (issue 377). A failed or unreadable newest run still holds the app back.
newest=$target
if [[ $target != "$previous" && -z $conclusion ]]; then
  while read -r commit; do
    if [[ $commit == "$target" ]]; then continue; fi
    earlier=$(cd "$app" && gh api "repos/{owner}/{repo}/actions/workflows/$project_factory_ci/runs?head_sha=$commit&branch=$project_factory_base&event=push&per_page=1" --jq '.workflow_runs[0].conclusion // empty') || break
    if [[ $earlier == success ]]; then
      echo "$(date -u +%FT%TZ) CI of ${target:0:9} on main is not finished; installing ${commit:0:9}, the newest commit whose CI passed"
      target=$commit
      conclusion=success
      break
    fi
  done < <(git -C "$app" rev-list --first-parent --max-count=10 "$previous..$target")
fi

if [[ $target != "$previous" && $conclusion != success ]]; then
  echo "$(date -u +%FT%TZ) the app stays at ${previous:0:9}: CI of ${newest:0:9} on main is ${conclusion:-not finished}"
  target=$previous
fi

if [[ $target == "$previous" ]]; then
  if [[ ! -L $app ]]; then
    # Preserve cleanup and dependency recovery on old in-place installations.
    git -C "$app" checkout --quiet --force --detach "$previous"
    git -C "$app" clean -fdq
    ensure_factory_dependencies "$app"
    exit 0
  fi
  # A release is immutable. Restore any drift by publishing a clean copy.
  changes=$(git -C "$app" status --porcelain)
  if [[ -z $changes ]]; then
    python3 -I "$factory_scripts/app-release.py" prune "$installation"
    exit 0
  fi
fi

# Use the objects already fetched from origin. The release is an independent
# clone with its own dependencies and keeps origin for the next update.
candidate=$(mktemp -d "$installation/app-release.XXXXXXXX")
cleanup() {
  if [[ ! $app -ef $candidate ]]; then rm -rf -- "$candidate"; fi
}
trap cleanup EXIT
git clone --quiet --no-checkout --no-hardlinks "$app" "$candidate"
# The stored URL: `remote get-url` would show it after any rewrite rule.
git -C "$candidate" remote set-url origin "$(git -C "$app" config --get remote.origin.url)"
git -C "$candidate" update-ref "refs/remotes/origin/$project_factory_base" "$target"
git -C "$candidate" symbolic-ref refs/remotes/origin/HEAD "refs/remotes/origin/$project_factory_base"
git -C "$candidate" checkout --quiet --detach "$target"

# Provision the candidate with the helper shipped in that release.
bash -euo pipefail -c '
  . "$1/scripts/factory/project-env.sh"
  ensure_factory_dependencies "$1"
' bash "$candidate"
node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$candidate/scripts/factory/project-cli.ts" check-runtime
python3 -I "$factory_scripts/app-release.py" publish "$installation" "$candidate"
