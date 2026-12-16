#!/bin/sh
# User-local Linux installer for Usine Desktop.
# Fetches the channel manifest (stable.json or next.json), verifies size,
# SHA-256, and Ed25519 signature, installs into
# ~/.local/share/usine-rune/versions/<version>, switches the current symlink
# atomically, writes install.json, and installs desktop icons and the .desktop entry.
set -eu

CHANNEL="${USINE_CHANNEL:-stable}"
REPO="${USINE_REPO:-basaltbytes/usine}"
INSTALL_ROOT="${USINE_INSTALL_ROOT:-${XDG_DATA_HOME:-$HOME/.local/share}/usine-rune}"
BIN_DIR="${USINE_BIN_DIR:-$HOME/.local/bin}"
XDG_DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}"
APPS_DIR="${USINE_APPLICATIONS_DIR:-${XDG_DATA_DIR}/applications}"
ICONS_DIR="${USINE_ICONS_DIR:-${XDG_DATA_DIR}/icons/hicolor}"

# Set USINE_LINUX_PUBLIC_KEY_PEM or USINE_LINUX_PUBLIC_KEY_HEX (or embed the
# production Ed25519 SPKI PEM here once the Linux signing keypair is provisioned).
DEFAULT_PUBLIC_KEY_PEM=""
PUBLIC_KEY_PEM="${USINE_LINUX_PUBLIC_KEY_PEM:-$DEFAULT_PUBLIC_KEY_PEM}"
PUBLIC_KEY_HEX="${USINE_LINUX_PUBLIC_KEY_HEX:-}"

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --channel)
      [ "$#" -ge 2 ] || die "--channel requires an argument"
      CHANNEL="$2"
      shift 2
      ;;
    --help|-h)
      printf 'Usage: install-linux.sh [--channel stable|next]\n'
      exit 0
      ;;
    *)
      die "unknown option: $1"
      ;;
  esac
done

case "$CHANNEL" in
  stable|next) ;;
  *) die "unsupported channel (expected stable or next): $CHANNEL" ;;
esac

case "$REPO" in
  */*) ;;
  *) die "invalid USINE_REPO (expected owner/name): $REPO" ;;
esac

case "$(uname -m)" in
  x86_64|amd64) TARGET="linux-x64" ;;
  aarch64|arm64) TARGET="linux-arm64" ;;
  *) die "unsupported Linux architecture: $(uname -m)" ;;
esac

for tool in curl openssl tar; do
  command -v "$tool" >/dev/null 2>&1 || die "required tool not found: $tool"
done

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    die "neither sha256sum nor shasum is available"
  fi
}

hex_to_ed25519_spki_pem() {
  key_hex="$1"
  printf '%s' "$key_hex" | grep -Eq '^[0-9a-f]{64}$' \
    || die "USINE_LINUX_PUBLIC_KEY_HEX must be 64 lowercase hex characters"
  # Ed25519 SubjectPublicKeyInfo DER header (12 bytes) + 32-byte raw public key.
  der_hex="302a300506032b6570032100${key_hex}"
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$der_hex" <<'PY'
import base64, sys
der = bytes.fromhex(sys.argv[1])
b64 = base64.b64encode(der).decode("ascii")
print("-----BEGIN PUBLIC KEY-----")
print(b64)
print("-----END PUBLIC KEY-----")
PY
  elif command -v node >/dev/null 2>&1; then
    node -e '
      const der = Buffer.from(process.argv[1], "hex");
      console.log("-----BEGIN PUBLIC KEY-----\n" + der.toString("base64") + "\n-----END PUBLIC KEY-----");
    ' "$der_hex"
  elif command -v xxd >/dev/null 2>&1; then
    printf '-----BEGIN PUBLIC KEY-----\n'
    printf '%s' "$der_hex" | xxd -r -p | openssl base64 -A
    printf '\n-----END PUBLIC KEY-----\n'
  else
    die "python3, node, or xxd is required to decode USINE_LINUX_PUBLIC_KEY_HEX"
  fi
}

if [ -z "$PUBLIC_KEY_PEM" ] && [ -n "$PUBLIC_KEY_HEX" ]; then
  PUBLIC_KEY_PEM=$(hex_to_ed25519_spki_pem "$PUBLIC_KEY_HEX")
fi

[ -n "$PUBLIC_KEY_PEM" ] || die "Linux release verification public key is not configured (set USINE_LINUX_PUBLIC_KEY_PEM or USINE_LINUX_PUBLIC_KEY_HEX)"

parse_manifest() {
  manifest_path="$1"
  target_key="$2"
  sig_key="${target_key}-sig"
  if command -v jq >/dev/null 2>&1; then
    jq -r --arg target "$target_key" --arg sig "$sig_key" '
      if .schema != 1 or .app != "usine" or .artifact != "desktop" then
        error("unexpected manifest header")
      else
        [
          .release.version,
          .release.targets[$target].url,
          (.release.targets[$target].size | tostring),
          .release.targets[$target].sha256,
          .release.targets[$sig].url
        ] | join("\t")
      end
    ' "$manifest_path"
  elif command -v python3 >/dev/null 2>&1; then
    python3 - "$manifest_path" "$target_key" "$sig_key" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    doc = json.load(fh)
if doc.get("schema") != 1 or doc.get("app") != "usine" or doc.get("artifact") != "desktop":
    sys.exit("unexpected manifest header")
rel = doc["release"]
t = rel["targets"][sys.argv[2]]
s = rel["targets"][sys.argv[3]]
print(f"{rel['version']}\t{t['url']}\t{t['size']}\t{t['sha256']}\t{s['url']}")
PY
  elif command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("node:fs");
      const [file, target, sig] = process.argv.slice(1);
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      if (doc.schema !== 1 || doc.app !== "usine" || doc.artifact !== "desktop") {
        throw new Error("unexpected manifest header");
      }
      const rel = doc.release;
      const t = rel.targets[target];
      const s = rel.targets[sig];
      if (!t || !s) throw new Error("missing target in manifest");
      process.stdout.write(`${rel.version}\t${t.url}\t${t.size}\t${t.sha256}\t${s.url}\n`);
    ' "$manifest_path" "$target_key" "$sig_key"
  else
    die "one of jq, python3, or node is required to parse the release manifest"
  fi
}

validate_version() {
  printf '%s' "$1" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$' \
    || die "manifest contains unsafe version string: $1"
}

validate_download_url() {
  label="$1"
  url="$2"
  case "$url" in
    *" "*|*"	"*|*"
"*) die "$label contains whitespace: $url" ;;
  esac
  if [ -z "${USINE_MANIFEST_URL:-}" ]; then
    expected_prefix="https://github.com/${REPO}/releases/download/"
    case "$url" in
      "${expected_prefix}"*) ;;
      *) die "$label points outside ${expected_prefix}: $url" ;;
    esac
  else
    case "$url" in
      https://*|http://127.0.0.1:*|http://\[::1\]:*|file://*) ;;
      *) die "$label must use HTTPS (or loopback/file when USINE_MANIFEST_URL is overridden): $url" ;;
    esac
  fi
}

fetch_url() {
  url="$1"
  dest="$2"
  if [ -n "${USINE_MANIFEST_URL:-}" ]; then
    curl -fsSL "$url" -o "$dest"
  else
    curl -fsSL --proto '=https' --tlsv1.2 "$url" -o "$dest"
  fi
}

TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/usine-install.XXXXXX")
trap 'rm -rf "$TMP_DIR"' EXIT

MANIFEST_URL="${USINE_MANIFEST_URL:-https://github.com/${REPO}/releases/download/desktop-${CHANNEL}/${CHANNEL}.json}"
MANIFEST_FILE="$TMP_DIR/manifest.json"
fetch_url "$MANIFEST_URL" "$MANIFEST_FILE"

PARSED=$(parse_manifest "$MANIFEST_FILE" "$TARGET")
TAB=$(printf '\t')
IFS="$TAB" read -r VERSION ARTIFACT_URL EXPECTED_SIZE EXPECTED_SHA256 SIG_URL <<EOF
$PARSED
EOF

[ -n "$VERSION" ] && [ -n "$ARTIFACT_URL" ] && [ -n "$EXPECTED_SIZE" ] && [ -n "$EXPECTED_SHA256" ] && [ -n "$SIG_URL" ] \
  || die "manifest is missing required target fields for $TARGET"

validate_version "$VERSION"
validate_download_url "artifact URL" "$ARTIFACT_URL"
validate_download_url "signature URL" "$SIG_URL"
printf '%s' "$EXPECTED_SIZE" | grep -Eq '^[0-9]+$' || die "manifest contains invalid size: $EXPECTED_SIZE"
printf '%s' "$EXPECTED_SHA256" | grep -Eq '^[0-9a-f]{64}$' || die "manifest contains invalid SHA-256: $EXPECTED_SHA256"

ARCHIVE_FILE="$TMP_DIR/artifact.tar.gz"
SIG_FILE="$TMP_DIR/artifact.tar.gz.sig"
PUBKEY_FILE="$TMP_DIR/release-pubkey.pem"
PAYLOAD_FILE="$TMP_DIR/sig-payload"

fetch_url "$ARTIFACT_URL" "$ARCHIVE_FILE"
fetch_url "$SIG_URL" "$SIG_FILE"

ACTUAL_SIZE=$(wc -c < "$ARCHIVE_FILE" | tr -d '[:space:]')
[ "$ACTUAL_SIZE" = "$EXPECTED_SIZE" ] || die "downloaded size mismatch: expected $EXPECTED_SIZE, got $ACTUAL_SIZE"

ACTUAL_SHA256=$(sha256_file "$ARCHIVE_FILE")
[ "$ACTUAL_SHA256" = "$EXPECTED_SHA256" ] || die "downloaded SHA-256 mismatch: expected $EXPECTED_SHA256, got $ACTUAL_SHA256"

printf '%s\n' "$PUBLIC_KEY_PEM" > "$PUBKEY_FILE"
printf 'dev.usine.desktop.linux-artifact.v1\n%s\n' "$ACTUAL_SHA256" > "$PAYLOAD_FILE"

openssl pkeyutl -verify \
  -pubin \
  -inkey "$PUBKEY_FILE" \
  -rawin \
  -in "$PAYLOAD_FILE" \
  -sigfile "$SIG_FILE" >/dev/null \
  || die "Ed25519 signature verification failed for $VERSION ($TARGET)"

VERSION_DIR="$INSTALL_ROOT/versions/$VERSION"
STAGE_DIR="$INSTALL_ROOT/versions/.stage-${VERSION}-$$"
rm -rf "$STAGE_DIR"
mkdir -p "$STAGE_DIR" "$BIN_DIR" "$APPS_DIR"

tar -xzf "$ARCHIVE_FILE" -C "$STAGE_DIR"
[ -f "$STAGE_DIR/usine-rune" ] || die "archive did not contain top-level usine-rune binary"
chmod 0755 "$STAGE_DIR/usine-rune"
if [ -f "$STAGE_DIR/resources/node/bin/node" ]; then
  chmod 0755 "$STAGE_DIR/resources/node/bin/node"
fi

rm -rf "$VERSION_DIR"
mv "$STAGE_DIR" "$VERSION_DIR"

# Install desktop icons when bundled in resources/icons.
if [ -f "$VERSION_DIR/resources/icons/usine.svg" ]; then
  mkdir -p "$ICONS_DIR/scalable/apps"
  cp "$VERSION_DIR/resources/icons/usine.svg" "$ICONS_DIR/scalable/apps/usine.svg"
  chmod 0644 "$ICONS_DIR/scalable/apps/usine.svg"
fi
if [ -f "$VERSION_DIR/resources/icons/usine-512.png" ]; then
  mkdir -p "$ICONS_DIR/512x512/apps"
  cp "$VERSION_DIR/resources/icons/usine-512.png" "$ICONS_DIR/512x512/apps/usine.png"
  chmod 0644 "$ICONS_DIR/512x512/apps/usine.png"
fi

# Atomically switch relative current symlink (matching in-app updater layout).
CURRENT_LINK="$INSTALL_ROOT/current"
TMP_LINK="$INSTALL_ROOT/.current.tmp.$$"
rm -f "$TMP_LINK"
ln -s "versions/${VERSION}" "$TMP_LINK"
if mv -Tf "$TMP_LINK" "$CURRENT_LINK" 2>/dev/null; then
  :
else
  rm -f "$CURRENT_LINK"
  mv -f "$TMP_LINK" "$CURRENT_LINK"
fi

BIN_LINK="$BIN_DIR/usine-rune"
TMP_BIN_LINK="$BIN_DIR/.usine-rune.tmp.$$"
rm -f "$TMP_BIN_LINK"
ln -s "$CURRENT_LINK/usine-rune" "$TMP_BIN_LINK"
mv -f "$TMP_BIN_LINK" "$BIN_LINK"

INSTALLED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
RECEIPT_TMP="$INSTALL_ROOT/.install.json.tmp.$$"
cat > "$RECEIPT_TMP" <<EOF
{
  "method": "script",
  "channel": "${CHANNEL}",
  "version": "${VERSION}",
  "target": "${TARGET}",
  "sha256": "${ACTUAL_SHA256}",
  "installed_at": "${INSTALLED_AT}"
}
EOF
mv -f "$RECEIPT_TMP" "$INSTALL_ROOT/install.json"

DESKTOP_TMP="$APPS_DIR/.dev.usine.desktop.desktop.tmp.$$"
cat > "$DESKTOP_TMP" <<EOF
[Desktop Entry]
Type=Application
Name=Usine
GenericName=Coding Agent Orchestrator
Comment=Native desktop client for usine
Exec=${BIN_LINK} %u
Icon=usine
Terminal=false
Categories=Development;
MimeType=x-scheme-handler/usine-desktop;
StartupNotify=true
StartupWMClass=dev.usine.desktop
EOF
mv -f "$DESKTOP_TMP" "$APPS_DIR/dev.usine.desktop.desktop"

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$APPS_DIR" >/dev/null 2>&1 || true
fi

printf 'Installed Usine %s (%s) to %s\n' "$VERSION" "$CHANNEL" "$VERSION_DIR"
