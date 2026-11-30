#!/usr/bin/env bash
# Runner job-started hook verifying that the assigned workflow run matches
# the instance's expected repository, run ID, attempt, and head repository.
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
