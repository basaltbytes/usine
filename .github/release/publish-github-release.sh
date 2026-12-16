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

verify_retry_seconds="${USINE_VERIFY_RETRY_SECONDS:-5}"
[[ "$verify_retry_seconds" =~ ^[0-9]+$ ]] || die "invalid USINE_VERIFY_RETRY_SECONDS: $verify_retry_seconds"

tmp_dir=$(mktemp -d "${RUNNER_TEMP:-/tmp}/usine-publish.XXXXXX")
trap 'rm -rf "$tmp_dir"' EXIT

rendered_installer=""
if [ "${USINE_INCLUDE_LINUX:-false}" = "true" ]; then
  require_env USINE_LINUX_SIGNING_KEY
  rendered_installer="$tmp_dir/install-linux.sh"
  "$script_dir/render-install-linux.sh" "$USINE_LINUX_SIGNING_KEY" "$rendered_installer"
fi

parse_release_asset_names() {
  if command -v jq >/dev/null 2>&1; then
    jq -sr '
      if (length == 1) and ((.[0] | type) == "object") and ((.[0].assets | type) == "array") then
        .[0].assets[]
        | if (type == "object") and ((.name | type) == "string") and ((.name | length) > 0) and (.name | test("[\r\n]") | not) then
            .name
          else
            error("invalid asset entry")
          end
      else
        error("invalid release assets JSON")
      end
    '
  elif command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("node:fs");
      const data = JSON.parse(fs.readFileSync(0, "utf8"));
      if (!data || typeof data !== "object" || !Array.isArray(data.assets)) {
        throw new Error("invalid release assets JSON");
      }
      for (const asset of data.assets) {
        if (
          !asset ||
          typeof asset !== "object" ||
          typeof asset.name !== "string" ||
          asset.name.length === 0 ||
          /[\r\n]/.test(asset.name)
        ) {
          throw new Error("invalid asset entry");
        }
        process.stdout.write(asset.name + "\n");
      }
    '
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys
data = json.load(sys.stdin)
if not isinstance(data, dict) or not isinstance(data.get("assets"), list):
    raise SystemExit("invalid release assets JSON")
for asset in data["assets"]:
    if not isinstance(asset, dict):
        raise SystemExit("invalid asset entry")
    name = asset.get("name")
    if not isinstance(name, str) or not name or "\n" in name or "\r" in name:
        raise SystemExit("invalid asset entry")
    print(name)
'
  else
    die "one of jq, node, or python3 is required to inspect GitHub release assets"
  fi
}

# Returns 0 only for assets owned by the desktop release publisher so retries
# reconcile stale desktop assets without deleting separate attachments such as
# SBOMs or provenance bundles. Keep versioned artifact names in sync with
# TARGET_SUFFIXES in generate-manifest.mjs.
is_managed_desktop_asset() {
  local name="$1"
  case "$name" in
    install-linux.sh | SHA256SUMS | stable.json | next.json)
      return 0
      ;;
    "usine-${USINE_VERSION}-macos-arm64.zip" | "usine-${USINE_VERSION}-macos-arm64.dmg" | \
      "usine-${USINE_VERSION}-macos-x64.zip" | "usine-${USINE_VERSION}-macos-x64.dmg")
      return 0
      ;;
    "usine-${USINE_VERSION}-linux-x64.tar.gz" | "usine-${USINE_VERSION}-linux-x64.tar.gz.sig" | \
      "usine-${USINE_VERSION}-linux-x64.deb" | "usine-${USINE_VERSION}-linux-x64.rpm" | \
      "usine-${USINE_VERSION}-linux-arm64.tar.gz" | "usine-${USINE_VERSION}-linux-arm64.tar.gz.sig" | \
      "usine-${USINE_VERSION}-linux-arm64.deb" | "usine-${USINE_VERSION}-linux-arm64.rpm")
      return 0
      ;;
    "usine-${USINE_VERSION}-windows-x64.zip" | "usine-${USINE_VERSION}-windows-x64-setup.exe" | \
      "usine-${USINE_VERSION}-windows-arm64.zip" | "usine-${USINE_VERSION}-windows-arm64-setup.exe")
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

reconcile_release_assets() {
  local tag="$1"
  local expected_dir="$2"

  local assets_json
  assets_json=$(gh release view "$tag" --repo "$GITHUB_REPOSITORY" --json assets) \
    || die "failed to inspect existing assets for GitHub release $tag"
  [ -n "$assets_json" ] || die "empty response while inspecting assets for GitHub release $tag"

  local expected_list="$tmp_dir/reconcile-expected-files"
  (
    cd "$expected_dir"
    find . -mindepth 1 -maxdepth 1 -type f | sed 's|^\./||' | LC_ALL=C sort
  ) > "$expected_list"

  local remote_names
  remote_names=$(printf '%s\n' "$assets_json" | parse_release_asset_names | LC_ALL=C sort -u) \
    || die "failed to parse existing assets for GitHub release $tag"

  local asset_name
  while IFS= read -r asset_name; do
    [ -n "$asset_name" ] || continue
    if ! grep -Fxq -- "$asset_name" "$expected_list"; then
      if is_managed_desktop_asset "$asset_name"; then
        gh release delete-asset "$tag" "$asset_name" \
          --repo "$GITHUB_REPOSITORY" \
          --yes
      else
        printf 'Preserving unmanaged release asset on %s: %s\n' "$tag" "$asset_name"
      fi
    fi
  done <<< "$remote_names"
}

verify_downloaded_dir() {
  local tag="$1"
  local expected_dir="$2"
  local download_dir="$3"

  local expected_list="$tmp_dir/verify-expected-files"
  local actual_list="$tmp_dir/verify-actual-files"
  (
    cd "$expected_dir"
    find . -mindepth 1 -maxdepth 1 -type f | sed 's|^\./||' | LC_ALL=C sort
  ) > "$expected_list"

  local attempt ok=0 last_error=""
  for attempt in 1 2 3 4; do
    rm -rf "$download_dir"
    mkdir -p "$download_dir"
    if gh release download "$tag" --repo "$GITHUB_REPOSITORY" --dir "$download_dir" >/dev/null 2>&1; then
      (
        cd "$download_dir"
        find . -mindepth 1 | sed 's|^\./||' | LC_ALL=C sort
      ) > "$actual_list"

      local all_match=1
      local missing stale_managed actual_entry actual_path
      missing=$(LC_ALL=C comm -23 "$expected_list" "$actual_list" | tr '\n' ',' | sed 's/,$//' || true)
      stale_managed=""

      while IFS= read -r actual_entry; do
        [ -n "$actual_entry" ] || continue
        actual_path="$download_dir/$actual_entry"
        if [ ! -f "$actual_path" ] || [ -L "$actual_path" ]; then
          last_error="non-regular or symlink asset $actual_entry"
          all_match=0
          break
        fi
        if ! grep -Fxq -- "$actual_entry" "$expected_list" && is_managed_desktop_asset "$actual_entry"; then
          if [ -n "$stale_managed" ]; then
            stale_managed="${stale_managed},${actual_entry}"
          else
            stale_managed="$actual_entry"
          fi
        fi
      done < "$actual_list"

      if [ "$all_match" -eq 1 ] && { [ -n "$stale_managed" ] || [ -n "$missing" ]; }; then
        last_error="asset inventory mismatch (extra=[${stale_managed:-none}] missing=[${missing:-none}])"
        all_match=0
      fi

      if [ "$all_match" -eq 1 ]; then
        while IFS= read -r expected_file; do
          [ -n "$expected_file" ] || continue
          local base expected_size expected_sha actual_file actual_size actual_sha
          base=$(basename "$expected_file")
          actual_file="$download_dir/$base"
          if [ ! -f "$actual_file" ] || [ -L "$actual_file" ]; then
            last_error="missing or non-regular asset $base"
            all_match=0
            break
          fi
          expected_size=$(file_size "$expected_file")
          actual_size=$(file_size "$actual_file")
          expected_sha=$(sha256 "$expected_file")
          actual_sha=$(sha256 "$actual_file")
          if [ "$expected_size" != "$actual_size" ] || [ "$expected_sha" != "$actual_sha" ]; then
            last_error="size or checksum mismatch for $base"
            all_match=0
            break
          fi
        done < <(find "$expected_dir" -maxdepth 1 -type f | LC_ALL=C sort)
      fi

      if [ "$all_match" -eq 1 ]; then
        ok=1
        break
      fi
    else
      last_error="gh release download failed"
    fi
    if [ "$attempt" -lt 4 ] && [ "$verify_retry_seconds" -gt 0 ]; then
      sleep $((attempt * verify_retry_seconds))
    fi
  done

  [ "$ok" -eq 1 ] || die "post-publish verification failed for GitHub release $tag: ${last_error:-unknown error}"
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
    reconcile_release_assets "$USINE_RELEASE_TAG" "$stage_versioned"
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
    reconcile_release_assets "$USINE_CHANNEL_TAG" "$stage_channel"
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
