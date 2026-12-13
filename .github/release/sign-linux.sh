#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
source "$script_dir/lib.sh"

subject="${1:-}"
private_key="${2:-}"
out_sig="${3:-}"

if [ -z "$subject" ] || [ -z "$private_key" ] || [ -z "$out_sig" ]; then
  die "Usage: sign-linux.sh <binary-or-sha256> <private-key-pem> <out-sig>"
fi

[ -f "$private_key" ] || die "private key file not found: $private_key"

if [ -f "$subject" ]; then
  digest=$(sha256 "$subject")
elif is_hex64 "$subject"; then
  digest="$subject"
else
  die "first argument must be an existing file or a 64-char lowercase hex SHA-256: $subject"
fi

is_hex64 "$digest" || die "invalid SHA-256 digest: $digest"

tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/usine-sign-linux.XXXXXX")
trap 'rm -rf "$tmp_dir"' EXIT

payload="$tmp_dir/payload"
printf 'dev.usine.desktop.linux-artifact.v1\n%s\n' "$digest" > "$payload"

mkdir -p "$(dirname "$out_sig")"
openssl pkeyutl -sign -inkey "$private_key" -rawin -in "$payload" -out "$out_sig"

sig_bytes=$(file_size "$out_sig")
[ "$sig_bytes" -eq 64 ] || die "expected 64-byte Ed25519 signature, got ${sig_bytes} bytes"
