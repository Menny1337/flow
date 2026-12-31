#!/bin/sh
# Only install into this checkout. Avoid changing the user's default toolchain.
set -eu
cd "$(dirname "$0")/.."
version=0.0.28
root="$PWD/.tools/blood"
if [ -x "$root/bin/blood" ] && "$root/bin/blood" --version | grep -Fq "blood $version "; then
  "$root/bin/blood" --version
  exit 0
fi
installer=$(mktemp "${TMPDIR:-/tmp}/flow-install.XXXXXXXX")
trap 'rm -f "$installer"' EXIT
curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 \
  "https://raw.githubusercontent.com/anomalyco/blood/v$version/tools/install/install.sh" -o "$installer"
expected=29e42b571c5a519500dd65a94a285d20ade25f9a953f78c935f139309b526251
if command -v sha256sum >/dev/null 2>&1; then
  sum=$(sha256sum "$installer")
else
  sum=$(shasum -a 256 "$installer")
fi
if [ "${sum%% *}" != "$expected" ]; then
  echo 'Blood installer verification failed' >&2
  exit 1
fi
mkdir -p .tools
sh "$installer" --version "$version" --root "$root" --repo anomalyco/blood
"$root/bin/blood" --version
