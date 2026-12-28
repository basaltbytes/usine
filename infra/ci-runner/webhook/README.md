# Ephemeral CI Runner Webhook Service

Provisions and deletes single-use GCP Compute Engine Spot VMs in response to GitHub `workflow_job` webhooks, and runs a periodic Cloud Scheduler reconciliation loop to reap stale or terminated VMs and retry stranded jobs.

## Architecture

- `POST /webhook` verifies GitHub `X-Hub-Signature-256` HMAC-SHA256 signatures, fetches the authoritative workflow run from the GitHub API to verify trust (`push` to `main`, `workflow_dispatch`, or same-repository `pull_request`, excluding `dependabot[bot]`), mints a single-use JIT runner configuration, and launches an isolated Spot VM. On `workflow_job.completed`, it deletes matching VMs immediately.
- `POST /reconcile` verifies a Google RS256 OIDC JWT issued for `REAPER_SERVICE_ACCOUNT` with exact audience `REAPER_AUDIENCE`, deletes `TERMINATED`, stale (`> STALE_VM_MINUTES`), and completed-job VMs, and retries trusted queued jobs older than `MIN_QUEUED_AGE_SECONDS` (cancelling runs that exceed `MAX_QUEUED_AGE_MINUTES` when the GitHub token permits `actions: write`).
- Every Spot VM launches with no service account (`serviceAccounts: []`), `SPOT` provisioning, `20m` `maxRunDuration` with `DELETE` termination action, `block-project-ssh-keys=true`, `enable-oslogin=false`, isolated `ci-runners` networking, and `/opt/actions-runner/hooks/job-started.sh` context verification.

## One-time setup

1. **Enable Google Cloud APIs** in `<project-id>`:

   ```bash
   gcloud services enable \
     compute.googleapis.com \
     run.googleapis.com \
     secretmanager.googleapis.com \
     cloudscheduler.googleapis.com \
     artifactregistry.googleapis.com \
     cloudbuild.googleapis.com \
     --project="<project-id>"
   ```

2. **Create isolated VPC networking** (`ci-runners`, subnet `ci-runners-eu-west1`, zero ingress firewall rules) and bake the runner image using `../bake-image.sh`.

3. **Create dedicated service accounts** (keep the Cloud Run runtime account separate from any Workload Identity Federation binding):

   - `ci-runner-webhook@<project-id>.iam.gserviceaccount.com`: grant a minimal custom Compute role (`compute.disks.create`, `compute.images.useReadOnly`, `compute.instances.create`, `compute.instances.delete`, `compute.instances.get`, `compute.instances.list`, `compute.instances.setLabels`, `compute.instances.setMetadata`, `compute.instances.setTags`, `compute.subnetworks.use`, `compute.subnetworks.useExternalIp`, `compute.zoneOperations.get`).
   - `ci-runner-reaper@<project-id>.iam.gserviceaccount.com`: grant no project IAM roles. Cloud Scheduler uses this account only to mint OIDC tokens for `/reconcile` (ensure the deployer has `iam.serviceAccounts.actAs` on this account).

4. **Create Secret Manager secrets** and grant `roles/secretmanager.secretAccessor` only to `ci-runner-webhook@<project-id>.iam.gserviceaccount.com`:

   ```bash
   gcloud secrets create ci-runner-webhook-secret \
     --replication-policy=user-managed --locations=europe-west1 --project="<project-id>"
   openssl rand -hex 32 | tr -d '\n' | \
     gcloud secrets versions add ci-runner-webhook-secret --project="<project-id>" --data-file=-

   gcloud secrets create ci-runner-github-token \
     --replication-policy=user-managed --locations=europe-west1 --project="<project-id>"
   # Store a fine-grained PAT scoped to <org>/<repo> with Administration: Read and write
   # and Actions: Read-only (or Read and write to let /reconcile cancel expired runs).
   read -rs TOKEN && printf '%s' "$TOKEN" | \
     gcloud secrets versions add ci-runner-github-token --project="<project-id>" --data-file=- && unset TOKEN
   ```

5. **Deploy Cloud Run and Cloud Scheduler**:

   ```bash
   GCP_PROJECT="<project-id>" \
   GCP_RUNNER_IMAGE="<baked-image-name>" \
   GCP_WEBHOOK_SA="ci-runner-webhook@<project-id>.iam.gserviceaccount.com" \
   REAPER_SERVICE_ACCOUNT="ci-runner-reaper@<project-id>.iam.gserviceaccount.com" \
   GITHUB_REPOSITORY="<org>/<repo>" \
     ./deploy.sh
   ```

6. **Register the GitHub repository webhook** pointing to `<SERVICE_URL>/webhook` with content type `application/json`, secret from `ci-runner-webhook-secret`, and only the `workflow_job` event enabled. Enable repository Actions approval for outside contributors so unapproved fork pull requests do not queue jobs.

7. **Enable ephemeral runners** in GitHub Actions repository variables:

   ```bash
   gh variable set CI_EPHEMERAL_RUNNERS --repo "<org>/<repo>" --body true
   ```

## Operations

### Kill switch and fallback

If jobs still need ephemeral runners after six minutes, the CI watchdog waits for the other jobs to finish, up to 22 minutes from the start of the watchdog. If any jobs still need runners at that point, the watchdog lists them and cancels the first attempt.

The `Retry queued CI jobs` workflow makes one retry on `ubuntu-latest`. It reruns the queued jobs, any jobs the watchdog interrupted, and the aggregate `ci` check.

Manual cancellations stay cancelled. If another job failed, CI skips the automatic retry because GitHub's `--failed` option would also rerun that job.

- **Immediate per-run fallback:** Re-run any workflow run (`github.run_attempt > 1`) or trigger `CI` with `workflow_dispatch` and `hosted: true`. Both route all jobs to `ubuntu-latest`.
- **Global kill switch:** Set `CI_EPHEMERAL_RUNNERS=false` (or delete the variable) to route all runs to `ubuntu-latest`:

  ```bash
  gh variable set CI_EPHEMERAL_RUNNERS --repo "<org>/<repo>" --body false
  ```

### Blacksmith runners

With the [Blacksmith](https://docs.blacksmith.sh/blacksmith-runners/overview) GitHub app installed on the repository, two repository variables move CI jobs to its runners. They take effect at the next workflow run, for the branches whose `ci.yml` has them.

- `CI_BLACKSMITH=true` runs `static` and the `test` legs on `blacksmith-8vcpu-ubuntu-2404`, in every attempt. The ephemeral runners and the watchdog aren't used while it is set, whatever `CI_EPHEMERAL_RUNNERS` says.
- `CI_BLACKSMITH_DESKTOP=true` runs `rune` on `blacksmith-8vcpu-ubuntu-2404` and `rune-windows` on `blacksmith-16vcpu-windows-2025`. In a public repository GitHub's runners run these two jobs at no charge, so the variable trades money for time. Blacksmith's Windows runners are a public beta.

```bash
gh variable set CI_BLACKSMITH --repo "<org>/<repo>" --body true
gh variable set CI_BLACKSMITH_DESKTOP --repo "<org>/<repo>" --body true
```

To go back, set a variable to `false` or delete it. A `CI` dispatch with `hosted: true` still routes `static` and `test` to `ubuntu-latest`. On Blacksmith, the cache actions use Blacksmith's cache, which is separate from the repository's 10 GB on GitHub.

### Secret rotation

- **GitHub token (`ci-runner-github-token`):** Add a new secret version with `gcloud secrets versions add`, then trigger a Cloud Run revision rollout (`gcloud run services update ci-runner-webhook ...`) so instances pick up `:latest`.
- **Webhook secret (`ci-runner-webhook-secret`):** Add a new secret version, roll out a new Cloud Run revision, and update the secret in the GitHub repository webhook settings.

### Decommissioning workflow-based provisioning

After migrating a repository off workflow-side provisioning:

```bash
gh secret delete RUNNER_JIT_TOKEN --repo "<org>/<repo>"
gh variable delete GCP_PROJECT --repo "<org>/<repo>"
gh variable delete GCP_WIF_PROVIDER --repo "<org>/<repo>"
gh variable delete GCP_LAUNCHER_SA --repo "<org>/<repo>"
gh variable delete GCP_RUNNER_IMAGE --repo "<org>/<repo>"
gcloud iam workload-identity-pools providers delete "<provider-id>" \
  --workload-identity-pool="<pool-id>" --location=global --project="<project-id>"
```
