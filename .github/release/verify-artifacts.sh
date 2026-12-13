#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
source "$script_dir/lib.sh"

dir="${1:-}"
[ -n "$dir" ] || die "Usage: verify-artifacts.sh <dir>"
[ -d "$dir" ] || die "artifacts directory not found: $dir"
[ ! -L "$dir" ] || die "artifacts directory must not be a symlink: $dir"

require_env USINE_DIGESTS

tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/usine-verify.XXXXXX")
trap 'rm -rf "$tmp_dir"' EXIT

expected_names=()
expected_digests=()

# Parse space/newline-separated name=digest pairs.
while IFS= read -r token; do
  [ -n "$token" ] || continue
  case "$token" in
    *=*)
      name="${token%%=*}"
      digest="${token#*=}"
      ;;
    *)
      die "invalid USINE_DIGESTS entry (expected name=digest): $token"
      ;;
  esac
  if [ "$name" != "." ]; then
    [[ "$name" =~ ^[A-Za-z0-9._-]+$ ]] || die "invalid artifact name in USINE_DIGESTS: $name"
    [ "$name" != ".." ] || die "invalid artifact name in USINE_DIGESTS: $name"
  fi
  is_hex64 "$digest" || die "invalid SHA-256 digest for artifact '$name': $digest"
  if [ "${#expected_names[@]}" -gt 0 ]; then
    for existing in "${expected_names[@]}"; do
      [ "$existing" != "$name" ] || die "duplicate artifact name in USINE_DIGESTS: $name"
    done
  fi
  expected_names+=("$name")
  expected_digests+=("$digest")
done < <(printf '%s\n' "$USINE_DIGESTS" | tr '[:space:]' '\n')

[ "${#expected_names[@]}" -gt 0 ] || die "USINE_DIGESTS did not contain any name=digest entries"

verify_single_dir() {
  local label="$1"
  local art_dir="$2"
  local expected_sums_digest="$3"

  [ -d "$art_dir" ] || die "missing artifact directory for '$label': $art_dir"
  [ ! -L "$art_dir" ] || die "artifact directory '$label' must not be a symlink: $art_dir"

  local sums_file="$art_dir/SHA256SUMS"
  [ -f "$sums_file" ] || die "missing SHA256SUMS in artifact '$label'"
  [ ! -L "$sums_file" ] || die "SHA256SUMS must not be a symlink in artifact '$label'"

  local actual_sums_digest
  actual_sums_digest=$(sha256 "$sums_file")
  if [ "$actual_sums_digest" != "$expected_sums_digest" ]; then
    die "SHA256SUMS digest mismatch for '$label': expected $expected_sums_digest, got $actual_sums_digest"
  fi

  local symlinks
  symlinks=$(find "$art_dir" -type l)
  if [ -n "$symlinks" ]; then
    die "unexpected symlink in artifact '$label': $symlinks"
  fi

  local non_regular
  non_regular=$(find "$art_dir" ! -type d ! -type f)
  if [ -n "$non_regular" ]; then
    die "unexpected non-regular file in artifact '$label': $non_regular"
  fi

  local listed_file="$tmp_dir/listed"
  local listed_sorted="$tmp_dir/listed.sorted"
  local actual_sorted="$tmp_dir/actual.sorted"
  : > "$listed_file"

  local line_count=0
  while IFS= read -r line || [ -n "$line" ]; do
    line_count=$((line_count + 1))
    [[ "$line" =~ ^([0-9a-f]{64})\ \ (.+)$ ]] || die "malformed SHA256SUMS line $line_count in '$label'"
    local expected_hash="${BASH_REMATCH[1]}"
    local relpath="${BASH_REMATCH[2]}"

    [ "$relpath" != "SHA256SUMS" ] || die "SHA256SUMS must not list itself in '$label'"
    case "$relpath" in
      /*|./*|*../*|*/..|..|*/./*|*//*)
        die "unsafe relative path in SHA256SUMS for '$label': $relpath"
        ;;
    esac

    local target="$art_dir/$relpath"
    [ -f "$target" ] || die "missing listed file in artifact '$label': $relpath"
    [ ! -L "$target" ] || die "listed file must not be a symlink in artifact '$label': $relpath"

    local actual_hash
    actual_hash=$(sha256 "$target")
    if [ "$actual_hash" != "$expected_hash" ]; then
      die "checksum mismatch for '$label/$relpath': expected $expected_hash, got $actual_hash"
    fi

    printf '%s\n' "$relpath" >> "$listed_file"
  done < "$sums_file"

  [ "$line_count" -gt 0 ] || die "SHA256SUMS is empty for artifact '$label'"

  LC_ALL=C sort "$listed_file" > "$listed_sorted"
  local unique_count
  unique_count=$(LC_ALL=C sort -u "$listed_file" | wc -l | tr -d '[:space:]')
  if [ "$unique_count" -ne "$line_count" ]; then
    die "duplicate file path in SHA256SUMS for artifact '$label'"
  fi

  (
    cd "$art_dir"
    find . -type f ! -path './SHA256SUMS' | sed 's|^\./||' | LC_ALL=C sort
  ) > "$actual_sorted"

  if ! cmp -s "$listed_sorted" "$actual_sorted"; then
    local extra missing
    extra=$(comm -13 "$listed_sorted" "$actual_sorted" || true)
    missing=$(comm -23 "$listed_sorted" "$actual_sorted" || true)
    die "file inventory mismatch in artifact '$label' (extra=[${extra:-none}] missing=[${missing:-none}])"
  fi
}

if [ "${#expected_names[@]}" -eq 1 ] && [ "${expected_names[0]}" = "." ]; then
  verify_single_dir "." "$dir" "${expected_digests[0]}"
  exit 0
fi

for name in "${expected_names[@]}"; do
  [ "$name" != "." ] || die "cannot combine '.' with named artifact entries in USINE_DIGESTS"
done

# Fail closed if any unexpected top-level entry exists in $dir.
printf '%s\n' "${expected_names[@]}" | LC_ALL=C sort > "$tmp_dir/expected-top"
(
  cd "$dir"
  find . -mindepth 1 -maxdepth 1 | sed 's|^\./||' | LC_ALL=C sort
) > "$tmp_dir/actual-top"

if ! cmp -s "$tmp_dir/expected-top" "$tmp_dir/actual-top"; then
  extra_top=$(comm -13 "$tmp_dir/expected-top" "$tmp_dir/actual-top" || true)
  missing_top=$(comm -23 "$tmp_dir/expected-top" "$tmp_dir/actual-top" || true)
  die "unexpected artifact directories in $dir (extra=[${extra_top:-none}] missing=[${missing_top:-none}])"
fi

idx=0
while [ "$idx" -lt "${#expected_names[@]}" ]; do
  name="${expected_names[$idx]}"
  digest="${expected_digests[$idx]}"
  verify_single_dir "$name" "$dir/$name" "$digest"
  idx=$((idx + 1))
done
