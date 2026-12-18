# The machine of the build probes: a Docker daemon of its own, Node.js, Git,
# and the Dev Containers CLI. Its daemon reaches registries only through the
# probe proxy, like the Docker daemon of a worker behind the gateway.
FROM docker:29-dind
ARG DEVCONTAINERS_CLI_VERSION=0.93.0
RUN apk add --no-cache nodejs npm git bash jq \
 && npm install -g "@devcontainers/cli@${DEVCONTAINERS_CLI_VERSION}" \
 && npm cache clean --force
