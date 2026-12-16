#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd "$script_dir/../../.." && pwd)
cd "$repo_root"

# shellcheck source=../../../.github/release/lib.sh
source ".github/release/lib.sh"

require_env \
  VERSION \
  USINE_RELEASE \
  USINE_API_CONTRACT_HASH \
  USINE_BUILD_CHANNEL \
  USINE_DIGESTS \
  ARCH \
  RUNNER_TEMP

case "$ARCH" in
  x64|arm64) ;;
  *) die "ARCH must be x64 or arm64, got: $ARCH" ;;
esac

.github/release/verify-artifacts.sh "$RUNNER_TEMP/staged-server"
rm -rf "$RUNNER_TEMP/server" "$RUNNER_TEMP/node" "$RUNNER_TEMP/linux-out"
mkdir -p "$RUNNER_TEMP/server" "$RUNNER_TEMP/linux-out" "$HOME/.cargo"
tar -xzf "$RUNNER_TEMP/staged-server/desktop-staged-server/usine-server-staged.tar.gz" -C "$RUNNER_TEMP/server"
node apps/rune/scripts/stage-node.mjs \
  --target "linux-${ARCH}" \
  --out-dir "$RUNNER_TEMP/node" \
  --cache-dir "$RUNNER_TEMP/node-cache"

docker build -f apps/rune/packaging/linux/build.Dockerfile -t usine-rune-linux-builder apps/rune/packaging/linux
docker run --rm \
  --user "$(id -u):$(id -g)" \
  -e CARGO_HOME=/cargo-home \
  -e RUSTUP_HOME=/usr/local/rustup \
  -e CARGO_INCREMENTAL="${CARGO_INCREMENTAL:-0}" \
  -e CARGO_TERM_COLOR="${CARGO_TERM_COLOR:-always}" \
  -e USINE_RELEASE="$USINE_RELEASE" \
  -e USINE_API_CONTRACT_HASH="$USINE_API_CONTRACT_HASH" \
  -e USINE_BUILD_CHANNEL="$USINE_BUILD_CHANNEL" \
  -e USINE_LINUX_SIGNING_KEY="${USINE_LINUX_SIGNING_KEY:-}" \
  -e VERSION="$VERSION" \
  -e ARCH="$ARCH" \
  -v "$HOME/.cargo:/cargo-home" \
  -v "$PWD:/work" \
  -v "$RUNNER_TEMP:/runner-temp" \
  -w /work \
  usine-rune-linux-builder \
  bash -euo pipefail -c '
    cargo build --manifest-path apps/rune/Cargo.toml --release --locked
    .github/release/check-glibc-floor.sh apps/rune/target/release/usine-rune 2.36
    .github/release/check-glibc-floor.sh /runner-temp/node/bin/node 2.36
    apps/rune/scripts/package-linux.sh \
      --binary apps/rune/target/release/usine-rune \
      --version "$VERSION" \
      --arch "$ARCH" \
      --node-dir /runner-temp/node \
      --server-dir /runner-temp/server \
      --out-dir /runner-temp/linux-out
  '

smoke_unpack="$RUNNER_TEMP/smoke-linux-unpack"
rm -rf "$smoke_unpack"
mkdir -p "$smoke_unpack"
tar -xzf "$RUNNER_TEMP/linux-out/usine-${VERSION}-linux-${ARCH}.tar.gz" -C "$smoke_unpack"
# Runs --smoke-test for both zero-setup bundled startup and an instance-installed plugin.
apps/rune/scripts/smoke-packaged.sh \
  --binary "$smoke_unpack/usine-rune" \
  --bundled-server-dir "$smoke_unpack/resources/server"
rm -rf "$smoke_unpack"
