# A plain Dockerfile as a Rust and Python project would write it.
FROM rust:slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git pkg-config libssl-dev python3 python3-pip \
 && rm -rf /var/lib/apt/lists/*
RUN cargo new /tmp/probe && cd /tmp/probe && cargo add serde && cargo fetch
RUN pip download --no-deps --dest /tmp/wheels requests
