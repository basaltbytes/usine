# The same toolchains from hosts of infra/hetzner/gateway/egress-allowlist only:
# the attempt image from ghcr.io, Debian packages, rustup-init and the toolchain
# from static.rust-lang.org, crates from crates.io, wheels from PyPI, and Go
# modules from the Go proxy.
FROM ghcr.io/basaltbytes/usine-worker:claude-2.1.335-codex-0.177.1-opencode-2.3.2-c6e8fa487431
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends golang-go pkg-config libssl-dev python3 python3-pip \
 && rm -rf /var/lib/apt/lists/*
ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PATH=/usr/local/cargo/bin:$PATH
RUN curl -fsSL "https://static.rust-lang.org/rustup/dist/$(uname -m)-unknown-linux-gnu/rustup-init" -o /tmp/rustup-init \
 && chmod +x /tmp/rustup-init \
 && /tmp/rustup-init -y --no-modify-path --profile minimal --default-toolchain stable \
 && rm /tmp/rustup-init
RUN cargo new /tmp/probe && cd /tmp/probe && cargo add serde && cargo fetch
RUN pip download --no-deps --dest /tmp/wheels requests
# With `@latest`, the module needs a newer Go than Debian's, and Go downloads
# that toolchain from storage.googleapis.com, which the allowlist doesn't have.
RUN mkdir /tmp/gomod && cd /tmp/gomod && go mod init probe && GOTOOLCHAIN=local go get golang.org/x/text@v0.14.0
USER usine
