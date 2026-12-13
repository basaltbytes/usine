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

RUN set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      build-essential \
      ca-certificates \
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
      pkg-config; \
    rm -rf /var/lib/apt/lists/*; \
    rustc --version; \
    cargo --version

WORKDIR /work
