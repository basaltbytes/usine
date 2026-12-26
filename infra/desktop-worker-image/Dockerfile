# The attempt image of a worker that builds the desktop app (apps/rune): the
# published attempt image with Rust, the app's Linux libraries, a software
# Vulkan driver for its headless UI tests, and clones of the pinned Rune and
# PsychoScript repositories. Select it with `container.image` on the worker.
# README.md describes the build arguments.
ARG BASE_IMAGE
ARG RUST_VERSION=1.99.1
FROM rust:${RUST_VERSION}-slim-trixie AS rust
RUN rustup component add clippy rustfmt
ARG CARGO_NEXTEST_VERSION=0.9.154
ARG CARGO_DENY_VERSION=0.22.3
RUN cargo install --locked cargo-nextest@${CARGO_NEXTEST_VERSION} cargo-deny@${CARGO_DENY_VERSION}

FROM ${BASE_IMAGE}
USER root
RUN set -eu; \
    apt-get update; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      libvulkan1 libwayland-dev libxkbcommon-dev mesa-vulkan-drivers pkg-config python3; \
    rm -rf /var/lib/apt/lists/*
COPY --from=rust /usr/local/rustup /usr/local/rustup
COPY --from=rust /usr/local/cargo/bin /usr/local/cargo/bin

# Behind the gateway an attempt reaches only its own repository on GitHub, so
# cargo reads Rune, and the PsychoScript that Rune pins, from these clones. Git
# applies the longest matching insteadOf, so these rules win over the gateway's
# rule for https://github.com/.
ARG RUNE_REV
ARG PSYCHOSCRIPT_REV
RUN set -eu; \
    for pin in "rune ${RUNE_REV}" "psychoscript ${PSYCHOSCRIPT_REV}"; do \
      name=${pin% *}; rev=${pin#* }; \
      url="https://github.com/anomalyco/$name"; \
      mirror="/usr/local/share/usine/git/anomalyco/$name.git"; \
      git init --quiet --bare "$mirror"; \
      git -C "$mirror" fetch --quiet --no-tags "$url" "$rev:refs/heads/pinned"; \
      git -C "$mirror" config uploadpack.allowAnySHA1InWant true; \
      git config --system --add safe.directory "$mirror"; \
      git config --system "url.file://$mirror.insteadOf" "$url"; \
    done

# Debug information and incremental state would fill a worker's disk.
ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/home/usine/.cargo \
    CARGO_NET_GIT_FETCH_WITH_CLI=true \
    CARGO_INCREMENTAL=0 \
    CARGO_PROFILE_DEV_DEBUG=0 \
    CARGO_PROFILE_TEST_DEBUG=0 \
    PATH=/usr/local/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

USER usine
RUN cargo --version && cargo clippy --version && cargo fmt --version
