#!/usr/bin/env bash
# Deploy the ephemeral CI runner Cloud Run webhook service and its periodic
# Cloud Scheduler reconciler/reaper.
#
# Required environment variables:
#   GCP_PROJECT             Target Google Cloud project ID
#   GCP_RUNNER_IMAGE        Baked GCE runner image name in GCP_PROJECT
#   GCP_WEBHOOK_SA          Dedicated Cloud Run service account (no WIF binding)
#   REAPER_SERVICE_ACCOUNT  Zero-privilege service account used by Cloud Scheduler OIDC
#   GITHUB_REPOSITORY       Repository full name (e.g. org/repo)
#
# Optional environment variables:
#   GCP_REGION              Cloud Run and GCE region (default: europe-west1)
#   SERVICE_NAME            Cloud Run service name (default: ci-runner-webhook)
#   SCHEDULER_JOB_NAME      Cloud Scheduler job name (default: ci-runner-reconcile)
#   SCHEDULER_SCHEDULE      Cron schedule for reaping/reconciling (default: */2 * * * *)
#   GITHUB_TOKEN_SECRET     Secret Manager secret for GitHub token (default: ci-runner-github-token)
#   WEBHOOK_SECRET_NAME     Secret Manager secret for webhook HMAC (default: ci-runner-webhook-secret)
#   MAX_ACTIVE_VMS          Global active Spot VM cap (default: 8)
set -euo pipefail

: "${GCP_PROJECT:?Set GCP_PROJECT}"
: "${GCP_RUNNER_IMAGE:?Set GCP_RUNNER_IMAGE}"
: "${GCP_WEBHOOK_SA:?Set GCP_WEBHOOK_SA}"
: "${REAPER_SERVICE_ACCOUNT:?Set REAPER_SERVICE_ACCOUNT}"
: "${GITHUB_REPOSITORY:?Set GITHUB_REPOSITORY}"

GCP_REGION=${GCP_REGION:-europe-west1}
SERVICE_NAME=${SERVICE_NAME:-ci-runner-webhook}
SCHEDULER_JOB_NAME=${SCHEDULER_JOB_NAME:-ci-runner-reconcile}
SCHEDULER_SCHEDULE=${SCHEDULER_SCHEDULE:-*/2 * * * *}
GITHUB_TOKEN_SECRET=${GITHUB_TOKEN_SECRET:-ci-runner-github-token}
WEBHOOK_SECRET_NAME=${WEBHOOK_SECRET_NAME:-ci-runner-webhook-secret}
MAX_ACTIVE_VMS=${MAX_ACTIVE_VMS:-8}

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

# Preserve REAPER_AUDIENCE across updates so /reconcile never drops its audience check.
EXISTING_URL=$(gcloud run services describe "$SERVICE_NAME" \
  --project="$GCP_PROJECT" \
  --region="$GCP_REGION" \
  --format="value(status.url)" 2>/dev/null || true)

ENV_UPDATES="GITHUB_REPOSITORY=${GITHUB_REPOSITORY},GCP_PROJECT=${GCP_PROJECT},GCP_REGION=${GCP_REGION},GCP_RUNNER_IMAGE=${GCP_RUNNER_IMAGE},REAPER_SERVICE_ACCOUNT=${REAPER_SERVICE_ACCOUNT},MAX_ACTIVE_VMS=${MAX_ACTIVE_VMS}"
if [ -n "$EXISTING_URL" ]; then
  ENV_UPDATES="${ENV_UPDATES},REAPER_AUDIENCE=${EXISTING_URL}"
fi

gcloud run deploy "$SERVICE_NAME" \
  --project="$GCP_PROJECT" \
  --region="$GCP_REGION" \
  --source="$SCRIPT_DIR" \
  --service-account="$GCP_WEBHOOK_SA" \
  --allow-unauthenticated \
  --ingress=all \
  --min-instances=0 \
  --max-instances=10 \
  --concurrency=16 \
  --cpu=1 \
  --memory=256Mi \
  --timeout=60s \
  --update-env-vars="$ENV_UPDATES" \
  --update-secrets="GITHUB_TOKEN=${GITHUB_TOKEN_SECRET}:latest,GITHUB_WEBHOOK_SECRET=${WEBHOOK_SECRET_NAME}:latest"

SERVICE_URL=$(gcloud run services describe "$SERVICE_NAME" \
  --project="$GCP_PROJECT" \
  --region="$GCP_REGION" \
  --format="value(status.url)")

if [ "$SERVICE_URL" != "$EXISTING_URL" ]; then
  gcloud run services update "$SERVICE_NAME" \
    --project="$GCP_PROJECT" \
    --region="$GCP_REGION" \
    --update-env-vars="REAPER_AUDIENCE=${SERVICE_URL}"
fi

if gcloud scheduler jobs describe "$SCHEDULER_JOB_NAME" \
  --project="$GCP_PROJECT" \
  --location="$GCP_REGION" >/dev/null 2>&1; then
  gcloud scheduler jobs update http "$SCHEDULER_JOB_NAME" \
    --project="$GCP_PROJECT" \
    --location="$GCP_REGION" \
    --schedule="$SCHEDULER_SCHEDULE" \
    --uri="${SERVICE_URL}/reconcile" \
    --http-method=POST \
    --oidc-service-account-email="$REAPER_SERVICE_ACCOUNT" \
    --oidc-token-audience="$SERVICE_URL" \
    --attempt-deadline=60s
else
  gcloud scheduler jobs create http "$SCHEDULER_JOB_NAME" \
    --project="$GCP_PROJECT" \
    --location="$GCP_REGION" \
    --schedule="$SCHEDULER_SCHEDULE" \
    --uri="${SERVICE_URL}/reconcile" \
    --http-method=POST \
    --oidc-service-account-email="$REAPER_SERVICE_ACCOUNT" \
    --oidc-token-audience="$SERVICE_URL" \
    --attempt-deadline=60s
fi

echo "Deployed ${SERVICE_NAME} at ${SERVICE_URL}"
