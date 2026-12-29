#!/bin/sh
# Only install into this checkout. Avoid changing the user's default toolchain.
set -eu
cd "$(dirname "$0")/.."
version=0.0.26
root="$PWD/.tools/blood"
if [ -x "$root/bin/blood" ] && "$root/bin/blood" --version | grep -Fq "blood $version "; then
  "$root/bin/blood" --version
  exit 0
fi
installer=$(mktemp "${TMPDIR:-/tmp}/flow-install.XXXXXXXX")
trap 'rm -f "$installer"' EXIT
curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 \
  "https://raw.githubusercontent.com/anomalyco/blood/v$version/tools/install/install.sh" -o "$installer"
expected=274a4dcb8b763c0f565110f77aa764f26b1d46dd071cbed569ecf195ede8adb3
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
