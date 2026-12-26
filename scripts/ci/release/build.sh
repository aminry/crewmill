#!/usr/bin/env bash
# Build from a clean checkout. Keep the checkout itself private.
set -euo pipefail
out=${1:?output directory}
name=${PACKAGE_NAME:-crewmill}
version=$(git show HEAD:package.json | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version')
[[ $name =~ ^(@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*$ ]] || { echo "invalid package name" >&2; exit 1; }
[[ $version =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ && $version != 0.0.0 ]] || { echo "invalid release version" >&2; exit 1; }
[[ ${GITHUB_REF_NAME:-v$version} == "v$version" ]] || { echo "tag mismatch" >&2; exit 1; }

mkdir "$out"
mkdir "$out/source"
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
mv "$archive" release.tgz
sha=$(shasum -a 256 release.tgz | cut -d' ' -f1)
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
