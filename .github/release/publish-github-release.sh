#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
source "$script_dir/lib.sh"

phase="all"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --phase)
      [ "$#" -ge 2 ] || die "--phase requires an argument (all, versioned, or channel)"
      phase="$2"
      shift 2
      ;;
    *)
      die "unknown option: $1"
      ;;
  esac
done

case "$phase" in
  all|versioned|channel) ;;
  *) die "invalid --phase (expected all, versioned, or channel): $phase" ;;
esac

require_env \
  GH_TOKEN \
  GITHUB_REPOSITORY \
  USINE_CHANNEL \
  USINE_VERSION \
  USINE_COMMIT_SHA \
  USINE_RELEASE_TAG \
  USINE_CHANNEL_TAG

[[ "$GITHUB_REPOSITORY" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || die "invalid GITHUB_REPOSITORY: $GITHUB_REPOSITORY"
is_valid_version "$USINE_VERSION" || die "invalid USINE_VERSION: $USINE_VERSION"
is_hex40 "$USINE_COMMIT_SHA" || die "invalid USINE_COMMIT_SHA: $USINE_COMMIT_SHA"
[ "$USINE_RELEASE_TAG" = "desktop-v${USINE_VERSION}" ] || die "USINE_RELEASE_TAG mismatch: $USINE_RELEASE_TAG"

if [ "$phase" = "all" ] || [ "$phase" = "versioned" ]; then
  require_env USINE_ARTIFACTS_DIR
  [ -d "$USINE_ARTIFACTS_DIR" ] || die "artifacts directory not found: $USINE_ARTIFACTS_DIR"
fi

if [ "$phase" = "all" ] || [ "$phase" = "channel" ]; then
  require_env USINE_MANIFEST_FILE
  [ -f "$USINE_MANIFEST_FILE" ] || die "manifest file not found: $USINE_MANIFEST_FILE"
fi

case "$USINE_CHANNEL" in
  stable)
    [ "$USINE_CHANNEL_TAG" = "desktop-stable" ] || die "USINE_CHANNEL_TAG must be desktop-stable for stable channel"
    versioned_flags=(--latest)
    channel_flags=(--latest=false)
    ;;
  next)
    [ "$USINE_CHANNEL_TAG" = "desktop-next" ] || die "USINE_CHANNEL_TAG must be desktop-next for next channel"
    versioned_flags=(--prerelease --latest=false)
    channel_flags=(--prerelease --latest=false)
    ;;
  *)
    die "USINE_CHANNEL must be stable or next, got: $USINE_CHANNEL"
    ;;
esac

tmp_dir=$(mktemp -d "${RUNNER_TEMP:-/tmp}/usine-publish.XXXXXX")
trap 'rm -rf "$tmp_dir"' EXIT

rendered_installer=""
if [ "${USINE_INCLUDE_LINUX:-false}" = "true" ]; then
  require_env USINE_LINUX_SIGNING_KEY
  rendered_installer="$tmp_dir/install-linux.sh"
  "$script_dir/render-install-linux.sh" "$USINE_LINUX_SIGNING_KEY" "$rendered_installer"
fi

verify_downloaded_dir() {
  local tag="$1"
  local expected_dir="$2"
  local download_dir="$3"

  local attempt ok=0
  for attempt in 1 2 3 4; do
    rm -rf "$download_dir"
    mkdir -p "$download_dir"
    if gh release download "$tag" --repo "$GITHUB_REPOSITORY" --dir "$download_dir" >/dev/null 2>&1; then
      local all_match=1
      while IFS= read -r expected_file; do
        [ -n "$expected_file" ] || continue
        local base expected_size expected_sha actual_file actual_size actual_sha
        base=$(basename "$expected_file")
        actual_file="$download_dir/$base"
        if [ ! -f "$actual_file" ]; then
          all_match=0
          break
        fi
        expected_size=$(file_size "$expected_file")
        actual_size=$(file_size "$actual_file")
        expected_sha=$(sha256 "$expected_file")
        actual_sha=$(sha256 "$actual_file")
        if [ "$expected_size" != "$actual_size" ] || [ "$expected_sha" != "$actual_sha" ]; then
          all_match=0
          break
        fi
      done < <(find "$expected_dir" -maxdepth 1 -type f | LC_ALL=C sort)

      if [ "$all_match" -eq 1 ]; then
        ok=1
        break
      fi
    fi
    if [ "$attempt" -lt 4 ]; then
      sleep $((attempt * 5))
    fi
  done

  [ "$ok" -eq 1 ] || die "post-publish verification failed for GitHub release $tag"
}

if [ "$phase" = "all" ] || [ "$phase" = "versioned" ]; then
  stage_versioned="$tmp_dir/versioned"
  verify_versioned="$tmp_dir/verify-versioned"
  mkdir -p "$stage_versioned" "$verify_versioned"

  # Flatten verified release assets (excluding per-leg SHA256SUMS) into a unified versioned staging dir.
  while IFS= read -r file_path; do
    [ -n "$file_path" ] || continue
    base=$(basename "$file_path")
    [ "$base" != "SHA256SUMS" ] || continue
    [ ! -e "$stage_versioned/$base" ] || die "duplicate asset filename while staging release: $base"
    cp "$file_path" "$stage_versioned/$base"
  done < <(find "$USINE_ARTIFACTS_DIR" -type f | LC_ALL=C sort)

  # Stage the Linux user-local installer with the embedded Ed25519 verification key when Linux artifacts are published.
  if [ -n "$rendered_installer" ]; then
    cp "$rendered_installer" "$stage_versioned/install-linux.sh"
  fi

  "$script_dir/write-checksums.sh" "$stage_versioned" >/dev/null

  versioned_files=()
  while IFS= read -r staged_file; do
    [ -n "$staged_file" ] && versioned_files+=("$staged_file")
  done < <(find "$stage_versioned" -maxdepth 1 -type f | LC_ALL=C sort)
  [ "${#versioned_files[@]}" -ge 2 ] || die "expected at least one release asset plus SHA256SUMS"

  # Publish and verify versioned release assets first so channel manifests and Homebrew casks never point at 404s.
  if gh release view "$USINE_RELEASE_TAG" --repo "$GITHUB_REPOSITORY" >/dev/null 2>&1; then
    gh release upload "$USINE_RELEASE_TAG" \
      --repo "$GITHUB_REPOSITORY" \
      --clobber \
      "${versioned_files[@]}"
    gh release edit "$USINE_RELEASE_TAG" \
      --repo "$GITHUB_REPOSITORY" \
      "${versioned_flags[@]}"
  else
    gh release create "$USINE_RELEASE_TAG" \
      --repo "$GITHUB_REPOSITORY" \
      --target "$USINE_COMMIT_SHA" \
      --title "Usine Desktop ${USINE_VERSION}" \
      --generate-notes \
      "${versioned_flags[@]}" \
      "${versioned_files[@]}"
  fi

  verify_downloaded_dir "$USINE_RELEASE_TAG" "$stage_versioned" "$verify_versioned"
fi

if [ "$phase" = "all" ] || [ "$phase" = "channel" ]; then
  stage_channel="$tmp_dir/channel"
  verify_channel="$tmp_dir/verify-channel"
  mkdir -p "$stage_channel" "$verify_channel"

  # Stage channel manifest, rendered Linux installer script (when Linux is published), and SHA256SUMS.
  manifest_name="${USINE_CHANNEL}.json"
  cp "$USINE_MANIFEST_FILE" "$stage_channel/$manifest_name"
  if [ -n "$rendered_installer" ]; then
    cp "$rendered_installer" "$stage_channel/install-linux.sh"
  fi
  "$script_dir/write-checksums.sh" "$stage_channel" >/dev/null

  channel_files=()
  while IFS= read -r staged_file; do
    [ -n "$staged_file" ] && channel_files+=("$staged_file")
  done < <(find "$stage_channel" -maxdepth 1 -type f | LC_ALL=C sort)

  # Move the static channel tag pointer to the released commit SHA cleanly.
  if gh api "repos/${GITHUB_REPOSITORY}/git/ref/tags/${USINE_CHANNEL_TAG}" >/dev/null 2>&1; then
    gh api -X PATCH "repos/${GITHUB_REPOSITORY}/git/refs/tags/${USINE_CHANNEL_TAG}" \
      -f sha="$USINE_COMMIT_SHA" \
      -F force=true >/dev/null
  else
    gh api -X POST "repos/${GITHUB_REPOSITORY}/git/refs" \
      -f ref="refs/tags/${USINE_CHANNEL_TAG}" \
      -f sha="$USINE_COMMIT_SHA" >/dev/null
  fi

  channel_notes="Latest ${USINE_CHANNEL} desktop channel manifest pointer (version ${USINE_VERSION})."
  if gh release view "$USINE_CHANNEL_TAG" --repo "$GITHUB_REPOSITORY" >/dev/null 2>&1; then
    gh release upload "$USINE_CHANNEL_TAG" \
      --repo "$GITHUB_REPOSITORY" \
      --clobber \
      "${channel_files[@]}"
    gh release edit "$USINE_CHANNEL_TAG" \
      --repo "$GITHUB_REPOSITORY" \
      --notes "$channel_notes" \
      "${channel_flags[@]}"
  else
    gh release create "$USINE_CHANNEL_TAG" \
      --repo "$GITHUB_REPOSITORY" \
      --target "$USINE_COMMIT_SHA" \
      --title "Usine Desktop (${USINE_CHANNEL} channel)" \
      --notes "$channel_notes" \
      "${channel_flags[@]}" \
      "${channel_files[@]}"
  fi

  verify_downloaded_dir "$USINE_CHANNEL_TAG" "$stage_channel" "$verify_channel"
fi

case "$phase" in
  versioned)
    printf 'Published %s with verified checksums.\n' "$USINE_RELEASE_TAG"
    ;;
  channel)
    printf 'Updated %s (%s.json) with verified checksums.\n' "$USINE_CHANNEL_TAG" "$USINE_CHANNEL"
    ;;
  all)
    printf 'Published %s and updated %s (%s.json) with verified checksums.\n' \
      "$USINE_RELEASE_TAG" \
      "$USINE_CHANNEL_TAG" \
      "$USINE_CHANNEL"
    ;;
esac
