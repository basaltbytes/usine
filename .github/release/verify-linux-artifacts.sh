#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
source "$script_dir/lib.sh"

usage() {
  echo "Usage: $0 <signed-linux-artifacts-root>" >&2
  exit 2
}

[ "$#" -eq 1 ] || usage
signed_root="$1"
[ -d "$signed_root" ] || die "signed Linux artifacts directory not found: $signed_root"

require_env VERSION USINE_LINUX_SIGNING_KEY USINE_DIGESTS
is_valid_version "$VERSION" || die "invalid VERSION: $VERSION"
[[ "$USINE_LINUX_SIGNING_KEY" =~ ^[0-9a-f]{64}$ ]] \
  || die "USINE_LINUX_SIGNING_KEY must be 64 lowercase hex characters"

"$script_dir/verify-artifacts.sh" "$signed_root"

tmp_dir=$(mktemp -d "${RUNNER_TEMP:-/tmp}/usine-verify-linux.XXXXXX")
trap 'rm -rf "$tmp_dir"' EXIT

pub_pem="$tmp_dir/linux-release-pub.pem"
if command -v python3 >/dev/null 2>&1; then
  python3 - "$USINE_LINUX_SIGNING_KEY" "$pub_pem" <<'PY'
import base64, sys
der = bytes.fromhex("302a300506032b6570032100" + sys.argv[1])
pem = "-----BEGIN PUBLIC KEY-----\n" + base64.b64encode(der).decode("ascii") + "\n-----END PUBLIC KEY-----\n"
with open(sys.argv[2], "w", encoding="utf-8") as fh:
    fh.write(pem)
PY
elif command -v node >/dev/null 2>&1; then
  node - "$USINE_LINUX_SIGNING_KEY" "$pub_pem" <<'JS'
const fs = require("node:fs");
const [keyHex, outPath] = process.argv.slice(2);
const der = Buffer.from(`302a300506032b6570032100${keyHex}`, "hex");
fs.writeFileSync(
  outPath,
  `-----BEGIN PUBLIC KEY-----\n${der.toString("base64")}\n-----END PUBLIC KEY-----\n`,
  "utf8",
);
JS
else
  die "python3 or node is required to derive Ed25519 SPKI PEM"
fi

arches="${USINE_VERIFY_ARCHES:-x64 arm64}"
for arch in $arches; do
  dir="$signed_root/desktop-signed-linux-${arch}"
  tarball="$dir/usine-${VERSION}-linux-${arch}.tar.gz"
  sig="$dir/usine-${VERSION}-linux-${arch}.tar.gz.sig"
  deb="$dir/usine-${VERSION}-linux-${arch}.deb"
  rpm="$dir/usine-${VERSION}-linux-${arch}.rpm"

  [ -f "$tarball" ] || die "missing Linux tarball: $tarball"
  [ -f "$sig" ] || die "missing Linux signature: $sig"
  [ -f "$deb" ] || die "missing Linux .deb package: $deb"
  [ -s "$rpm" ] || die "missing or empty Linux .rpm package: $rpm"

  digest=$(sha256 "$tarball")
  payload="$tmp_dir/payload-${arch}"
  printf 'dev.usine.desktop.linux-artifact.v1\n%s\n' "$digest" > "$payload"
  openssl pkeyutl -verify -pubin -inkey "$pub_pem" -rawin -in "$payload" -sigfile "$sig" >/dev/null

  # Write full listings to files before grepping so `grep -q` never triggers SIGPIPE under pipefail.
  tar_list="$tmp_dir/tar-list-${arch}.txt"
  tar -tzf "$tarball" > "$tar_list"
  grep -qx 'usine-rune' "$tar_list" || die "tarball missing usine-rune (${arch})"
  grep -qx 'resources/node/bin/node' "$tar_list" || die "tarball missing bundled node (${arch})"
  grep -qx 'resources/server/node_modules/@usine/server/dist/main.js' "$tar_list" \
    || die "tarball missing bundled @usine/server (${arch})"

  deb_list="$tmp_dir/deb-list-${arch}.txt"
  dpkg-deb --contents "$deb" > "$deb_list"
  grep -q '/usr/lib/usine/usine-rune' "$deb_list" || die ".deb missing /usr/lib/usine/usine-rune (${arch})"
  grep -q '/usr/bin/usine-rune -> /usr/lib/usine/usine-rune' "$deb_list" \
    || die ".deb missing /usr/bin/usine-rune symlink (${arch})"
  grep -q '/usr/lib/usine/resources/node/bin/node' "$deb_list" \
    || die ".deb missing bundled node (${arch})"
  grep -q '/usr/share/applications/dev.usine.desktop.desktop' "$deb_list" \
    || die ".deb missing desktop entry (${arch})"
done

printf 'Verified signed Linux artifacts for %s (%s).\n' "$VERSION" "$arches"
