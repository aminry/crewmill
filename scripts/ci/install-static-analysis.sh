#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo 'Usage: install-static-analysis.sh <bin-directory>' >&2
  exit 2
fi

mkdir -p -- "$1"
bin_dir=$(cd -- "$1" && pwd -P)
download_dir=$(mktemp -d "${TMPDIR:-/tmp}/factory-static-analysis.XXXXXX")
trap 'rm -rf -- "$download_dir"' EXIT

# The checks job runs on an x86-64 Ubuntu runner.
shellcheck_version=0.11.0
shellcheck_sha256=8c3be12b05d5c177a04c29e3c78ce89ac86f1595681cab149b65b97c4e227198
archive="shellcheck-v${shellcheck_version}.linux.x86_64.tar.xz"
curl --fail --silent --show-error --location --retry 3 --output "$download_dir/$archive" \
  "https://github.com/koalaman/shellcheck/releases/download/v${shellcheck_version}/${archive}"
printf '%s  %s\n' "$shellcheck_sha256" "$download_dir/$archive" | sha256sum --check --strict
tar -xJf "$download_dir/$archive" -C "$download_dir" "shellcheck-v${shellcheck_version}/shellcheck"
install -m 0755 "$download_dir/shellcheck-v${shellcheck_version}/shellcheck" "$bin_dir/shellcheck"
"$bin_dir/shellcheck" --version

actionlint_version=1.7.12
actionlint_sha256=8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8
archive="actionlint_${actionlint_version}_linux_amd64.tar.gz"
curl --fail --silent --show-error --location --retry 3 --output "$download_dir/$archive" \
  "https://github.com/rhysd/actionlint/releases/download/v${actionlint_version}/${archive}"
printf '%s  %s\n' "$actionlint_sha256" "$download_dir/$archive" | sha256sum --check --strict
tar -xzf "$download_dir/$archive" -C "$download_dir" actionlint
install -m 0755 "$download_dir/actionlint" "$bin_dir/actionlint"
"$bin_dir/actionlint" -version
