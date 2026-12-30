---
title: Add a boxd worker
description: Restore boxd machines from prepared snapshots and run attempts over boxd's Exec API.
---

Add an SSH worker that restores a boxd machine from a snapshot for each attempt. usine runs commands over boxd's gRPC `Exec` API using the worker's API key, so no SSH key is required.

## Prerequisites

- Instance admin access
- A boxd account with a payment method, available machine slots, and the `boxd` CLI
- An enabled region for both the snapshot and restored machines (run `boxd manage regions` to list enabled regions, or `boxd manage regions request <id>` to request another; hosted regions include `fra` and `nyc`)
- A gateway for subscription credentials, provider API keys, or [boxd-managed sign-ins](#use-boxd-managed-sign-ins) for Antigravity, Claude Code, and Codex on private non-isolated machines

For a self-hosted or bring-your-own-cloud boxd cluster, see [Connect to another boxd cluster](#connect-to-another-boxd-cluster).

## Prepare the snapshot

1. Sign in with `boxd auth login` and create a member API key:

   ```sh
   boxd auth keys create usine --kind member
   ```

   Store the key as `BOXD_API_KEY` in the instance `.env` and restart usine.

2. From a usine source checkout (after `pnpm install`), build a snapshot in your target region:

   ```sh
   BOXD_API_KEY=bxd_... node infra/boxd/build-snapshot.mjs --size 2x8 --region fra usine-attempt
   ```

   `--size` takes `<vcpu>x<GiB>` and defaults to `2x8` (hosted sizes are `1x4`, `2x8`, `4x16`, and `8x32`). Every restored machine keeps its snapshot's size. The script creates a temporary Ubuntu machine with Docker, pulls the current attempt image, installs Tailscale, applies the gateway's checked-in egress allowlist, saves the snapshot, and deletes the temporary machine.

   Optional flags and environment variables:

   - `--region <id>`: target region (defaults to `fra` on hosted boxd).
   - `--endpoint <url>`: custom cluster endpoint.
   - `--no-isolated`: omit snapshot-level isolation. (An isolated snapshot always restores isolated machines.)
   - `--no-egress`: omit the gateway's checked-in egress allowlist so the snapshot leaves egress unrestricted. Use this for gateway-less workers that reach GitHub and provider hosts directly without setting `provisioner.egress`.
   - `USINE_CONTAINER_RUNTIME=podman`: install Podman instead of Docker.
   - `ATTEMPT_IMAGE=<image>`: bake a custom attempt image.

## Create the worker

1. Open **Instance > Workers** and select **New worker**. Choose kind `ssh`, set **Working directory** to `/home/boxd/.usine`, set **Concurrent attempts**, and leave **SSH identity file** empty.
2. Select **Machine provider** `boxd`, set the token variable to `BOXD_API_KEY`, and enter snapshot `usine-attempt`.
   - Leave **Size** empty to accept the snapshot's size, or set `<vcpu>x<GiB>` to require an exact match at preflight.
   - Set **Region** to the snapshot's region (or leave empty for `fra` on hosted boxd, or on single-region clusters that list no regions).
   - Leave **Endpoint** empty for hosted boxd.
   - Keep **Isolated** checked to exclude the in-machine boxd CLI, integrations, and default private network (applies to `--no-isolated` snapshots). Clear **Isolated** and enable **Use boxd-managed sign-ins** only when using [boxd-managed harness sign-ins](#use-boxd-managed-sign-ins) with a `--no-isolated` snapshot.
3. For subscription credentials, select your gateway (`usine-gateway`) and configure the tailnet gateway address and Tailscale OAuth client variables (`auth_keys` write scope for `tag:usine-attempt`; see [Connect Boat to a gateway](/guides/connect-boat-to-a-gateway/)). Without a gateway, configure your provider API-key variables or enable [boxd-managed sign-ins](#use-boxd-managed-sign-ins) instead.
4. Optionally configure an egress allowlist (see [Restrict egress](#restrict-egress)), then save.

## Use boxd-managed sign-ins

boxd can sign harnesses in on your private, non-isolated machines, including machines restored from a snapshot. Antigravity, Claude Code, and Codex attempts can use these sign-ins instead of a gateway slot or an API key. boxd places each sign-in in a file at the [harness's usual path](/guides/add-an-ssh-worker/#what-attempts-can-read), and an attempt's code can read the file of the harness that it runs:

- **Claude Code**: an access token only.
- **Codex**: an access token valid for 10 days, and a placeholder instead of a refresh token.
- **Antigravity**: an access token valid for one hour **and a real Google refresh token**, which stays valid after the attempt ends.

Antigravity on such a pool has the same credential exposure as on a fixed SSH worker with a host login: use it only for repositories and loops that you trust. To keep the refresh token away from attempts, don't connect the Antigravity integration, and give Antigravity a gateway slot or a key in `provisioner.api_keys`.

A harness without a login of its own, such as OpenCode, needs a gateway slot or a key in `provisioner.api_keys`.

To use boxd-managed sign-ins:

1. Connect each harness integration once in boxd:

   ```sh
   boxd manage integrations connect claude
   boxd manage integrations connect codex
   boxd manage integrations connect antigravity
   ```

   You can also connect integrations in the boxd console. Connect only the integrations that your attempts use: boxd places every connected sign-in on all your private machines.

2. Build a non-isolated snapshot with `--no-isolated` (and `--no-egress` when running without a gateway):

   ```sh
   BOXD_API_KEY=bxd_... node infra/boxd/build-snapshot.mjs --no-isolated --no-egress --size 2x8 --region fra usine-attempt-private
   ```

   An isolated snapshot always restores isolated machines, which receive no boxd-managed sign-ins. Without `--no-egress`, `build-snapshot.mjs` bakes the gateway's egress allowlist into the snapshot, which omits `github.com` and `api.github.com`. When using a snapshot with a baked allowlist on a gateway-less worker, set `provisioner.egress` explicitly to include `github.com`, `api.github.com`, package registries, and the login and API hosts for your harnesses.

3. Configure the worker with `isolated: false` and `managed_sign_ins: true`:

   ```yaml
   name: boxd-private
   kind: ssh
   root: /home/boxd/.usine
   provisioner:
     provider: boxd
     token_env: BOXD_API_KEY
     region: fra
     snapshot: usine-attempt-private
     isolated: false
     managed_sign_ins: true
   ```

   A gateway slot for the model's provider comes first, then a key in `provisioner.api_keys`, and then the boxd-managed sign-in. An attempt container mounts only the login files of the harness that it runs, and only when that harness uses the sign-in.

   Each attempt on this worker must run in a container, whichever credential it uses. If a restored machine has neither Podman nor Docker, usine refuses to run the attempt, because the machine's user can read every sign-in on it. The snapshot that `build-snapshot.mjs` saves has Docker.

> **Security trade-off:** Unlike `isolated: true` paired with `usine-gateway`, a non-isolated private boxd machine is not cut off from the member's boxd account, and it holds the sign-in of every connected integration, including Antigravity's refresh token. An attempt's code can read the sign-in file of the harness that it runs. Use `managed_sign_ins: true` only in an instance where you trust every repository and workload. By default, a new run takes the first available worker, so an `isolated: true` pool in the same instance doesn't keep untrusted work off this one. [Worker targeting](/reference/configuration/loops/#worker-targeting) can send the runs of an agent or a loop to that pool, but a project maintainer can change the `agent` and `workers` of a loop.

## Connect to another boxd cluster

Create the API key on the target cluster and pass `--endpoint` when building the snapshot:

```sh
BOXD_API_KEY=bxd_... node infra/boxd/build-snapshot.mjs --endpoint https://boxd.example.com:9443 usine-attempt
```

Set `endpoint` under `provisioner` in the worker configuration:

```yaml
provisioner:
  provider: boxd
  token_env: BOXD_API_KEY
  endpoint: https://boxd.example.com:9443
  snapshot: usine-attempt
```

Pass `region` only if `boxd manage regions` lists regions on that cluster. Endpoints must use `https://` except on loopback (`localhost`, `127.0.0.0/8`, `[::1]`). If the cluster uses a private CA certificate, set `NODE_EXTRA_CA_CERTS` to its PEM file in the orchestrator's environment and restart usine.

## Restrict egress

Machines restored from the builder's snapshot start with the snapshot's allowlist. Setting `provisioner.egress` replaces that allowlist on each restored machine; leaving it empty keeps the snapshot's allowlist (or leaves the machine unrestricted if the snapshot has none).

Generate a boxd allowlist from the gateway's egress file:

```sh
node infra/boxd/egress.mjs
node infra/boxd/egress.mjs /path/to/egress-allowlist
```

Paste the printed `egress:` block under `provisioner`, or enter comma-separated hosts in the worker form's **Egress allowlist** field. Boxd allowlists do not accept port numbers, private/reserved IP ranges, or CIDR prefixes shorter than `/8`.

When using a gateway, omit GitHub (`github.com`, `api.github.com`) and the direct API/login hosts of any provider slot served by the gateway (`api.anthropic.com`, `platform.claude.com`, `api.openai.com`, `chatgpt.com`, `auth.openai.com`, `generativelanguage.googleapis.com`, `daily-cloudcode-pa.googleapis.com`, `cloudcode-pa.googleapis.com`, `oauth2.googleapis.com`, `accounts.google.com`, `opencode.ai`); usine rejects configurations that include them so caller tokens cannot leave the gateway path. Include:

- `*.tailscale.com` for Tailscale coordination and DERP relays (restricted boxd machines block UDP, so tailnet traffic tunnels through DERP over HTTPS).
- Package registries and container registries (`ghcr.io`, `pkg-containers.githubusercontent.com`).
- Direct provider API and login hosts (such as `api.anthropic.com`, `platform.claude.com`, `api.openai.com`, `chatgpt.com`, `auth.openai.com`, `generativelanguage.googleapis.com`, `daily-cloudcode-pa.googleapis.com`, `cloudcode-pa.googleapis.com`, `oauth2.googleapis.com`, or `accounts.google.com`) only for providers not routed through the gateway (including Antigravity, Claude Code, and Codex with `managed_sign_ins: true`).

## Check the result

Worker preflight checks the API key, snapshot state (`local`), region, slot quota, and optional size match without creating a machine. Start a test run to confirm that usine restores a machine with SSH disabled, runs commands as `boxd` over `Exec` (passing secrets over stdin rather than arguments), and deletes the machine after the attempt finishes. **Instance > Workers** lists the active machine while the attempt runs.

If a boxd machine is deleted or fails mid-attempt, the attempt fails as an infrastructure error and retries automatically from the latest pushed salvage branch. Rebuild your snapshot whenever a usine release updates the attempt image so preflight does not have to pull the new image on every restored machine. See [boxd provisioner](/reference/configuration/workers/#boxd-provisioner) for all fields.
