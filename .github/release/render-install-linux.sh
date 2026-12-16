#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
source "$script_dir/lib.sh"

usage() {
  echo "Usage: $0 <ed25519-public-key-hex> <out-file>" >&2
  exit 2
}

[ "$#" -eq 2 ] || usage
pub_hex="$1"
out_file="$2"

[[ "$pub_hex" =~ ^[0-9a-f]{64}$ ]] \
  || die "USINE_LINUX_SIGNING_KEY must be 64 lowercase hex characters"

template="$script_dir/install-linux.sh"
[ -f "$template" ] || die "installer template not found: $template"

mkdir -p "$(dirname "$out_file")"

if command -v node >/dev/null 2>&1; then
  node - "$template" "$pub_hex" "$out_file" <<'JS'
const fs = require("node:fs");
const [templatePath, keyHex, outPath] = process.argv.slice(2);
const der = Buffer.from(`302a300506032b6570032100${keyHex}`, "hex");
const pem = `-----BEGIN PUBLIC KEY-----\n${der.toString("base64")}\n-----END PUBLIC KEY-----`;
const src = fs.readFileSync(templatePath, "utf8");
const marker = 'DEFAULT_PUBLIC_KEY_PEM=""';
if (!src.includes(marker)) {
  throw new Error(`installer template is missing ${marker}`);
}
const rendered = src.replace(marker, `DEFAULT_PUBLIC_KEY_PEM="${pem}"`);
if (rendered.includes(marker)) {
  throw new Error("installer template contained duplicate DEFAULT_PUBLIC_KEY_PEM placeholders");
}
fs.writeFileSync(outPath, rendered, { mode: 0o755 });
JS
elif command -v python3 >/dev/null 2>&1; then
  python3 - "$template" "$pub_hex" "$out_file" <<'PY'
import base64, os, sys
template_path, key_hex, out_path = sys.argv[1:4]
der = bytes.fromhex("302a300506032b6570032100" + key_hex)
pem = "-----BEGIN PUBLIC KEY-----\n" + base64.b64encode(der).decode("ascii") + "\n-----END PUBLIC KEY-----"
with open(template_path, "r", encoding="utf-8") as fh:
    src = fh.read()
marker = 'DEFAULT_PUBLIC_KEY_PEM=""'
if src.count(marker) != 1:
    sys.exit(f"installer template must contain exactly one {marker} placeholder")
rendered = src.replace(marker, f'DEFAULT_PUBLIC_KEY_PEM="{pem}"', 1)
with open(out_path, "w", encoding="utf-8") as fh:
    fh.write(rendered)
os.chmod(out_path, 0o755)
PY
else
  die "node or python3 is required to render install-linux.sh"
fi

grep -q 'BEGIN PUBLIC KEY' "$out_file" || die "rendered installer is missing embedded public key"
! grep -q '^DEFAULT_PUBLIC_KEY_PEM=""$' "$out_file" || die "rendered installer still has empty public key"
sh -n "$out_file"
chmod 0755 "$out_file"
