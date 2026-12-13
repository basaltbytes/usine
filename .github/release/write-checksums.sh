#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
source "$script_dir/lib.sh"

dir="${1:-}"
[ -n "$dir" ] || die "Usage: write-checksums.sh <dir>"
[ -d "$dir" ] || die "directory not found: $dir"
[ ! -L "$dir" ] || die "directory must not be a symlink: $dir"

tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/usine-checksums.XXXXXX")
trap 'rm -rf "$tmp_dir"' EXIT

symlinks=$(find "$dir" -type l)
if [ -n "$symlinks" ]; then
  die "refusing to checksum symlinks in $dir: $symlinks"
fi

non_regular=$(find "$dir" ! -type d ! -type f)
if [ -n "$non_regular" ]; then
  die "refusing to checksum non-regular files in $dir: $non_regular"
fi

(
  cd "$dir"
  find . -type f ! -path './SHA256SUMS' | sed 's|^\./||' | LC_ALL=C sort
) > "$tmp_dir/files"

if [ ! -s "$tmp_dir/files" ]; then
  die "no artifact files found in $dir"
fi

sums_tmp="$tmp_dir/SHA256SUMS"
: > "$sums_tmp"

while IFS= read -r relpath; do
  [ -n "$relpath" ] || continue
  digest=$(sha256 "$dir/$relpath")
  is_hex64 "$digest" || die "unexpected sha256 output for $relpath: $digest"
  printf '%s  %s\n' "$digest" "$relpath" >> "$sums_tmp"
done < "$tmp_dir/files"

mv "$sums_tmp" "$dir/SHA256SUMS"
sha256 "$dir/SHA256SUMS"
