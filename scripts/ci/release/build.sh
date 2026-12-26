#!/usr/bin/env bash
# Build from a clean checkout. Keep the checkout itself private.
set -euo pipefail
out=${1:?output directory}
name=${PACKAGE_NAME:-crewmill}
version=$(node -p 'require("./package.json").version')
[[ $name =~ ^(@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*$ ]] || exit 1
[[ $version =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || exit 1
[[ ${GITHUB_REF_NAME:-v$version} == "v$version" ]] || exit 1

mkdir -p "$out/source"
git archive HEAD | tar -x -C "$out/source"
cd "$out"
(
  cd source
  npm pkg set "name=$name"
  npm pkg delete private
  npm pack --ignore-scripts --silent --pack-destination ..
)
archive="${name#@}"
archive="${archive//\//-}-$version.tgz"
sha=$(shasum -a 256 "$archive" | cut -d' ' -f1)
cat > crewmill.rb <<RUBY
class Crewmill < Formula
  desc "Run agent sessions to build, review and land GitHub issues"
  homepage "https://github.com/aminry/crewmill"
  url "https://registry.npmjs.org/$name/-/${name##*/}-$version.tgz"
  version "$version"
  sha256 "$sha"
  license "Apache-2.0"

  depends_on "node"
  depends_on "pnpm"

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink libexec/"bin/crewmill"
  end

  test do
    assert_match "crewmill #{version}", shell_output("#{bin}/crewmill --version")
  end
end
RUBY
