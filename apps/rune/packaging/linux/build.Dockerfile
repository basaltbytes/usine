# Debian 12 (bookworm) build container for Linux usine-rune releases.
# Building on bookworm pins the glibc 2.36 compatibility floor so release
# binaries run on Debian 12+, Ubuntu 24.04+, Fedora 38+, and rolling distros.
#
# Example:
#   docker build -f apps/rune/packaging/linux/build.Dockerfile -t usine-rune-linux-builder .
#   docker run --rm -v "$PWD:/work" -w /work usine-rune-linux-builder \
#     cargo build --release --locked --manifest-path apps/rune/Cargo.toml
FROM rust:1-slim-bookworm

ENV DEBIAN_FRONTEND=noninteractive

ARG NFPM_VERSION=2.49.2
ARG NFPM_SHA256_X86_64=494554fc9105c0bcea5c5e8e6cb9b4ac155ff5b22f27501c9e9e8d8803ca1c15
ARG NFPM_SHA256_ARM64=c8fbda66464c76d0dff238ac6edbca5d818c14b333a10611f7dd9a492b7cefde

RUN set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      binutils \
      build-essential \
      ca-certificates \
      curl \
      git \
      libdbus-1-dev \
      libfontconfig1-dev \
      libvulkan-dev \
      libvulkan1 \
      libwayland-dev \
      libx11-dev \
      libxcb1-dev \
      libxcursor-dev \
      libxi-dev \
      libxkbcommon-dev \
      libxkbcommon-x11-dev \
      libxrandr-dev \
      pkg-config \
      xz-utils; \
    rm -rf /var/lib/apt/lists/*; \
    arch=$(dpkg --print-architecture); \
    case "$arch" in \
      amd64) nfpm_arch="x86_64"; nfpm_sha="$NFPM_SHA256_X86_64" ;; \
      arm64) nfpm_arch="arm64"; nfpm_sha="$NFPM_SHA256_ARM64" ;; \
      *) echo "unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/goreleaser/nfpm/releases/download/v${NFPM_VERSION}/nfpm_${NFPM_VERSION}_Linux_${nfpm_arch}.tar.gz" -o /tmp/nfpm.tar.gz; \
    printf '%s  %s\n' "$nfpm_sha" "/tmp/nfpm.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/nfpm.tar.gz -C /usr/local/bin nfpm; \
    chmod 0755 /usr/local/bin/nfpm; \
    rm -f /tmp/nfpm.tar.gz; \
    rustup toolchain install stable --profile minimal; \
    rustup default stable; \
    chmod -R a+rX "${RUSTUP_HOME:-/usr/local/rustup}"; \
    rustc --version; \
    cargo --version; \
    nfpm --version

WORKDIR /work
