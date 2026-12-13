# Debian 12 (bookworm) build container for Linux usine-rune releases.
# Building on bookworm pins the glibc 2.36 compatibility floor so release
# binaries run on Debian 12+, Ubuntu 24.04+, Fedora 38+, and rolling distros.
#
# Example:
#   docker build -f apps/rune/packaging/linux/build.Dockerfile -t usine-rune-linux-builder .
#   docker run --rm -v "$PWD:/work" -w /work usine-rune-linux-builder \
#     cargo build --release --locked --manifest-path apps/rune/Cargo.toml
FROM debian:bookworm-slim

ARG RUST_TOOLCHAIN=stable

ENV DEBIAN_FRONTEND=noninteractive \
    RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    PATH=/usr/local/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

RUN set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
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
      pkg-config; \
    rm -rf /var/lib/apt/lists/*; \
    curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain "${RUST_TOOLCHAIN}"; \
    rustc --version; \
    cargo --version

WORKDIR /work
