# CI runners on GCP

The CI workflow (`.github/workflows/ci.yml`) runs the `static` job and the `test` legs of pushes to `main` and of `workflow_dispatch` runs on `main` on single-use GCP Spot VMs. Pull requests, other branches, and forks without the settings below run every job on `ubuntu-latest`.

## How a run uses the VMs

1. The `runners` job runs `node scripts/ci/gcp-runners.mjs provision`. For each job it asks GitHub for a just-in-time runner configuration, labelled with the VM's name `ci-<run>-<attempt>-<job>`, and creates a Spot VM from the `usine-runner` image family. It tries three zones of `europe-west1` per machine type, and moves to the next machine type on a quota error.
2. Each VM runs `scripts/ci/gcp-runner-startup.sh`, which starts the runner once and powers the VM off when the runner exits. VMs have no service account, and GCP deletes a VM that runs for 20 minutes or is preempted.
3. A job whose VM wasn't created runs on `ubuntu-latest`, as does every job when authentication, gcloud, or the script fails. "Re-run failed jobs" keeps the `runners` job's outputs, but each runner served one job only, so a re-run job runs on `ubuntu-latest`.
4. The `cleanup` job runs `node scripts/ci/gcp-runners.mjs cleanup`, which deletes the VMs of the run attempt, after every job has finished, failed, or been cancelled.

## Settings

Only jobs that use the `ci-runners` environment can reach the runner token and the launcher identity. A pull request can change `ci.yml`, so these settings, not the workflow file, keep pull requests away from them.

- **Environment `ci-runners`.** Under **Deployment branches and tags**, allow the `main` branch only.
- **Environment secret `RUNNER_JIT_TOKEN`.** A token that can call [`generate-jitconfig`](https://docs.github.com/en/rest/actions/self-hosted-runners#create-configuration-for-a-just-in-time-runner-for-a-repository) on this repository, which requires admin access to it. Don't store it as a repository secret: every workflow run, pull requests included, can read repository secrets.
- **Repository variables.** `GCP_PROJECT`, `GCP_WIF_PROVIDER` (the full name of the Workload Identity provider), and `GCP_LAUNCHER_SA` (the launcher service account's email). When `GCP_PROJECT` is empty, every job runs on `ubuntu-latest`.
- **Workload Identity provider.** Set the attribute condition to `assertion.repository == 'basaltbytes/usine' && assertion.environment == 'ci-runners'`, so that only jobs in the environment can impersonate the launcher.
- **Launcher service account.** It needs permission to create, list, and delete Compute Engine instances in `GCP_PROJECT`, and to use the project's `usine-runner` images.

## The `usine-runner` image

The image family isn't built from this repository. The startup script expects:

- Docker, started at boot.
- A `runner` user in the `docker` group.
- The GitHub Actions runner in `/opt/actions-runner`, owned by `runner`.
- `/opt/hostedtoolcache`, writable by `runner`.
- `curl` and `runuser`.
