#!/usr/bin/env bash
# GCE startup script that prepares an immutable Ubuntu 24.04 CI runner image
# with Docker, Buildx, Node.js 22 & 24 toolcache, pre-warmed pnpm store, GitHub
# CLI, GitHub Actions Runner, the job-started context hook, and pre-pulled CI
# container images.
set -euxo pipefail

export DEBIAN_FRONTEND=noninteractive

RUNNER_VERSION="2.338.2"
PLAYWRIGHT_IMAGE="mcr.microsoft.com/playwright:v1.64.1-noble@sha256:2f05f8a734509a7b3f26a912639488ee08f58a7b292d14d62271bcff9038768f"
SANDBOX_IMAGE="docker.io/library/node:22-slim"
NODE_MAJORS=(22 24)
PNPM_WARM_REPO="https://github.com/basaltbytes/usine.git"

echo "=== USINE_RUNNER_BAKE_START ==="

# 1. Base packages
apt-get update
apt-get upgrade -y
apt-get install -y --no-install-recommends \
  build-essential \
  ca-certificates \
  curl \
  git \
  gnupg \
  iptables \
  jq \
  lsb-release \
  lsof \
  openssh-client \
  python3 \
  ripgrep \
  sqlite3 \
  tar \
  unzip \
  xz-utils \
  zip \
  zstd

# 2. Docker Engine + Buildx plugin, GitHub CLI, and system Node.js 22
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  > /etc/apt/sources.list.d/docker.list

curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg
chmod a+r /etc/apt/keyrings/githubcli-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
  > /etc/apt/sources.list.d/github-cli.list

curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key -o /etc/apt/keyrings/nodesource.asc
chmod a+r /etc/apt/keyrings/nodesource.asc
echo "deb [signed-by=/etc/apt/keyrings/nodesource.asc] https://deb.nodesource.com/node_22.x nodistro main" \
  > /etc/apt/sources.list.d/nodesource.list

apt-get update
apt-get install -y --no-install-recommends \
  docker-ce \
  docker-ce-cli \
  containerd.io \
  docker-buildx-plugin \
  gh \
  nodejs

systemctl enable docker
systemctl start docker

# 3. Dedicated runner user
id -u runner >/dev/null 2>&1 || useradd -m -s /bin/bash -G docker runner

# 4. GitHub Actions Runner binary and job-started hook
mkdir -p /opt/actions-runner/hooks /opt/hostedtoolcache
curl -fsSL -o /tmp/actions-runner.tar.gz \
  "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-linux-x64-${RUNNER_VERSION}.tar.gz"
tar xzf /tmp/actions-runner.tar.gz -C /opt/actions-runner
rm -f /tmp/actions-runner.tar.gz
/opt/actions-runner/bin/installdependencies.sh

cat <<'HOOK_EOF' > /opt/actions-runner/hooks/job-started.sh
#!/usr/bin/env bash
set -euo pipefail

expected_file=${USINE_RUNNER_EXPECTED_ENV:-/run/usine-runner-expected.env}
if [ ! -r "$expected_file" ]; then
  echo "Expected job context file not readable: $expected_file" >&2
  exit 1
fi

# shellcheck source=/dev/null
source "$expected_file"

if [ "${GITHUB_REPOSITORY:-}" != "${EXPECTED_REPOSITORY:-}" ]; then
  echo "Repository mismatch: got '${GITHUB_REPOSITORY:-}', expected '${EXPECTED_REPOSITORY:-}'." >&2
  exit 1
fi

if [ "${GITHUB_RUN_ID:-}" != "${EXPECTED_RUN_ID:-}" ]; then
  echo "Run ID mismatch: got '${GITHUB_RUN_ID:-}', expected '${EXPECTED_RUN_ID:-}'." >&2
  exit 1
fi

if [ "${GITHUB_RUN_ATTEMPT:-}" != "${EXPECTED_RUN_ATTEMPT:-}" ]; then
  echo "Run attempt mismatch: got '${GITHUB_RUN_ATTEMPT:-}', expected '${EXPECTED_RUN_ATTEMPT:-}'." >&2
  exit 1
fi

if [ "${GITHUB_EVENT_NAME:-}" = "pull_request" ]; then
  if [ -z "${GITHUB_EVENT_PATH:-}" ] || [ ! -r "$GITHUB_EVENT_PATH" ]; then
    echo "Pull request event payload is missing." >&2
    exit 1
  fi
  head_repo=$(jq -r '.pull_request.head.repo.full_name // empty' "$GITHUB_EVENT_PATH")
  if [ "$head_repo" != "${EXPECTED_REPOSITORY:-}" ]; then
    echo "Pull request head repository mismatch: got '${head_repo}', expected '${EXPECTED_REPOSITORY:-}'." >&2
    exit 1
  fi
fi
HOOK_EOF

chmod 0755 /opt/actions-runner/hooks/job-started.sh

# 5. Pre-populate actions/setup-node toolcache (Node 22 and 24)
curl -fsSL https://raw.githubusercontent.com/actions/node-versions/main/versions-manifest.json \
  -o /tmp/node-versions-manifest.json
for major in "${NODE_MAJORS[@]}"; do
  entry=$(jq -er --arg m "$major" '
    [.[] | select(.version | startswith($m + "."))
         | {version, url: (.files[] | select(.platform == "linux" and .arch == "x64") | .download_url)}]
    | .[0] | "\(.version)\t\(.url)"
  ' /tmp/node-versions-manifest.json)
  node_ver=${entry%%$'\t'*}
  node_url=${entry#*$'\t'}
  node_dir="/opt/hostedtoolcache/node/${node_ver}/x64"
  mkdir -p "$node_dir"
  curl -fsSL "$node_url" | tar -xz --strip-components=1 -C "$node_dir"
  touch "/opt/hostedtoolcache/node/${node_ver}/x64.complete"
done
rm -f /tmp/node-versions-manifest.json

# 6. Pre-warm pnpm content-addressable store in /opt/hostedtoolcache/pnpm-store
warm_dir=$(mktemp -d)
git clone --depth=1 "$PNPM_WARM_REPO" "$warm_dir"
pnpm_spec=$(jq -er '.packageManager' "${warm_dir}/package.json")
npm install -g "$pnpm_spec"
(cd "$warm_dir" && pnpm fetch --frozen-lockfile --ignore-scripts --store-dir=/opt/hostedtoolcache/pnpm-store)
rm -rf "$warm_dir"

chown -R runner:runner /opt/actions-runner /opt/hostedtoolcache
chown root:root /opt/actions-runner/hooks/job-started.sh

# 7. Pre-pull CI container images
docker pull "$PLAYWRIGHT_IMAGE"
docker pull "$SANDBOX_IMAGE"

# Verify installed tools, caches, and images
node --version
pnpm --version
gh --version
docker --version
docker buildx version
docker images --digests
ls -la /opt/hostedtoolcache/node/*/* /opt/actions-runner/run.sh /opt/actions-runner/hooks/job-started.sh
du -sh /opt/hostedtoolcache/pnpm-store

# 8. Clean caches before snapshotting
apt-get clean
rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/*
sync

echo "=== USINE_RUNNER_BAKE_SUCCESS ==="
poweroff
