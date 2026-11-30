#!/usr/bin/env bash
# The startup script of a CI runner VM. It runs the VM's single just-in-time runner and powers the
# VM off when the runner exits. The workflow's cleanup job deletes the stopped VM.
set -uo pipefail
trap poweroff EXIT
for _ in $(seq 1 30); do
  docker info >/dev/null 2>&1 && break
  sleep 1
done
runuser -l runner -c '
  set -euo pipefail
  export RUNNER_TOOL_CACHE=/opt/hostedtoolcache
  cd /opt/actions-runner
  jit=$(curl -fsSL -H "Metadata-Flavor: Google" \
    http://metadata.google.internal/computeMetadata/v1/instance/attributes/jit-config)
  exec ./run.sh --jitconfig "$jit"
'
