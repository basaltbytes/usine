---
title: Workers
description: Worker connections, containers, gateways, provisioners, and Cloudflare settings.
---

Manage workers in **Instance > Workers**, or edit one with `usine config edit worker <name>`. Every worker in an instance must share the same executor `kind`. Omitting `workers` creates one local worker named `local` with one slot. With a [personal identity](/reference/configuration/settings/#github-identity), every worker must be `local`, because attempts get your own GitHub token.

`exe.dev` workers are unsupported; saving one or starting runtime mode with one fails until you remove it or switch its `kind` (use `usine config edit worker <name>` or `usine config import`).

## Worker

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | kebab-case string | required | Unique worker identifier used by attempts and recovery. |
| `kind` | `local`, `ssh`, or `cloudflare` | required | Executor adapter and connection settings. |
| `max_concurrent_attempts` | integer ≥ 1 | `1` | Maximum concurrent attempts (including machines being provisioned). |
| `paused` | boolean | `false` | When `true`, stops new attempt admissions while active attempts finish. |

```yaml
name: local
kind: local
max_concurrent_attempts: 2
```

A paused worker retains its slots and preflight results, accepting only reattaching attempts while new runs route to the next unpaused eligible worker in `workers` order (applied live without restart or preflight; see [Pause a worker](/guides/pause-a-worker/)).

Each worker admits and preflights only the agents eligible to run on it, as determined by `workers` on [agents](/reference/configuration/agents/) and [loops](/reference/configuration/loops/). A worker with no eligible agents checks only its own prerequisites. Deleting a worker still referenced by an agent or loop fails configuration validation.

Local children run under the orchestrator's Unix user with checkouts under `.usine/workers/<name>/` and share that user's pnpm store; Pi children require a local worker. Each attempt's GitHub credential is in its own folder under `.usine/credentials/` that only that user can read; the folder is removed when the attempt ends, and `usine up` removes the folders that a crash left. Each worker maintains a cached repository clone (attempts share remote-tracking refs in that clone without moving an attempt's base commit). Preflight requires at least 1.5 GiB of memory per slot and warns below 3 GiB.

## SSH connection

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `destination` | SSH destination | required without `provisioner` | Host, address, `user@host`, or SSH config alias. |
| `port` | integer, 1–65535 | SSH config | Port for a fixed destination (rejected with `provisioner`). |
| `identity_file` | path | SSH config or agent | Private key on the orchestrator (required for Boat; unused by boxd). |
| `root` | absolute path | required | Writable remote base directory for `workers/<name>/`. |
| `min_free_disk_gib` | integer ≥ 0 | `10` | Minimum free disk space in GiB before starting an attempt (`0` disables the check). |
| `container` | container settings | derived limits | Attempt container image and resource limits. |
| `gateway` | gateway settings | omitted | GitHub and model credential proxy. |
| `tailnet.gateway_address` | IPv4 in `100.64.0.0/10` | omitted | Gateway tailnet address for a long-lived SSH worker (requires `gateway` and `destination`). |
| `provisioner` | provisioner settings | omitted | On-demand machine provider (`hetzner`, `boat`, or `boxd`). |

```yaml
name: worker-one
kind: ssh
destination: usine@203.0.113.20
identity_file: ~/.ssh/usine_worker
root: /home/usine/.usine
max_concurrent_attempts: 1
```

Set exactly one of `destination` or `provisioner`. SSH workers require trusted host keys (pinned in `.usine/known-hosts/` for Hetzner and Boat; boxd uses gRPC `Exec` with no SSH). Gateway tokens and provisioner API keys pass over stdin rather than command-line arguments or `AcceptEnv`, requiring POSIX `sh` and `base64` on the worker.

## Attempt container

Fields belong to `container` on an SSH worker.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `image` | image reference | release worker image | Container image with Git, `gh`, Node.js, and child harnesses (content-addressed tag per release). See [Moving tags](#moving-tags). |
| `cpus` | number > 0 | host CPUs ÷ slots | CPU quota per attempt (minimum `0.01`). |
| `memory_mib` | integer ≥ 256 | (host MiB − 1024) ÷ slots | Memory limit per attempt. |
| `pids` | integer ≥ 64 | (host process cap − 1024) ÷ slots | Process limit per attempt. |
| `shm_size_mib` | integer ≥ 1 | `tmpfs_size_mib` | `/dev/shm` size in MiB (capped at `memory_mib`; shares container memory). |
| `tmpfs_size_mib` | integer ≥ 1 | `2048` | `/dev/shm` size in MiB when `shm_size_mib` is unset. Doesn't limit `/tmp`, which is on the worker's disk. |

```yaml
container:
  memory_mib: 6144
  tmpfs_size_mib: 2048
```

`/tmp` in the container (`TMPDIR=/tmp`) is a directory on the worker's disk, under `<root>/workers/<name>/container-tmp`. It has no size limit of its own, and the kernel frees the memory that caches its files when the container needs it. It's empty when the container starts, and usine removes it with the container. After you change the worker's container runtime, the Docker daemon that the SSH user's Docker context selects, or the GitHub App, usine keeps the directories of the earlier one, because its containers can still run, and logs a warning with their paths. Remove them after those containers are gone. A worker machine must keep the same container runtime and daemon store while usine uses it: usine detects a change when the next container starts, and a change during a start is unsupported. `/tmp` is mounted with `exec,nosuid,nodev`. With Docker, it's an overlay mount, so the filesystem that holds `root` must support overlay upper layers, as ext4 and XFS do, and network filesystems and overlay filesystems don't. If Docker can't mount it, preflight fails with Docker's message. If the filesystem that holds `root` is mounted with `noexec`, preflight reports a `container` error and the worker starts no attempts.

**Instance > Workers** displays applied and derived limits. `/etc/usine/container-runtime` selects Podman or Docker (defaulting to Podman if both exist); without a container runtime, fixed SSH workers run in degraded shared-user mode.

Each container mounts only its attempt checkout, credentials, persistent session directory (such as `<root>/workers/<name>/claude/<attempt>` for Claude Code resume across restarts), and shared `usine-pnpm-store` and `usine-turbo-cache` volumes (and omits host login files when a gateway or provisioner supplies credentials). Custom images must match the SSH user's UID with home `/home/usine` and pre-create `~/.cache/turbo`, `~/.local/share/pnpm/store`, `~/.config`, and `~/.local/state`.

### Moving tags

The tag of `container.image` decides when usine pulls the image:

| Reference | Examples | Pulled |
| --- | --- | --- |
| A tag without a digit, or no tag | `desktop`, `latest` | At preflight and before each new attempt. |
| A tag with a digit, or a digest | `node-24`, `1.2`, `desktop-claude-2.1.354-…`, `@sha256:…` | At preflight, and before an attempt only if the machine doesn't have the image. |

With a moving tag, the next attempt after a build uses the new image, and running attempts keep theirs. If a pull fails, attempts use the image on the machine, and usine logs a warning. Saving a configuration doesn't pull a moving tag: usine checks the image that the machine has, and the next attempt pulls the tag before its checkout. If the machine doesn't have the image, a preflight pulls it after the save, before the worker takes attempts. An attempt's pull has no time limit of its own.

usine checks the user ID of each new image before an attempt uses it. It also checks the attempt's harness in the attempt's container. If the image can't write the attempts' checkouts, or the harness is missing or has an unsupported version, the worker takes no attempts until a preflight passes. usine retries preflight after `1`, `2`, and `5` minutes, then every `10` minutes. The attempt that got the image fails as an infrastructure failure, and usine retries it.

On a provisioned worker, usine also deletes a new machine whose image has the wrong user ID. Preflight of a provisioned worker creates no machine, so it can pass while the image is still wrong. The machine of the next attempt then checks the image again.

When a pull changes the image, usine logs the old and the new digest at Info. **Instance > Workers** shows the digest in use: the registry's digest, or the image ID for an image that you built on the machine or whose digest the container runtime can't tell.

Use a full tag or a digest to keep the same tools in every attempt, or when the latest image has harness versions that your usine release doesn't support.

### Free disk space and older images

Preflight and attempt startup check free space on `root`, which also holds the `/tmp` of each attempt container, and container image storage against `min_free_disk_gib` (default `10` GiB; `0` disables the check), which is **Min free disk (GiB, optional)** in the worker's form. Below the threshold (or on `ENOSPC`), **Needs attention** reports a `disk` error and blocks new attempts on that worker while retrying preflight (`1`, `2`, `5`, then every `10` minutes).

After each image pull, usine prunes older tags in the attempt image repository, retaining the active image, the most recently built other image, and any image in use by a container.

## Gateway

Fields belong to `gateway` on an SSH worker.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `domain` | lowercase domain | required | Private DNS suffix for `git.<domain>`, `llm.<domain>`, and the forward proxy. |
| `destination` | SSH destination | required | Gateway host for forwarding the admin API. |
| `admin_port` | integer, 1–65535 | `7070` | Admin API port on the gateway's loopback interface. |
| `admin_token_env` | environment variable name | required | Orchestrator variable containing the gateway admin token. |
| `llm_providers` | unique list of slots | `[]` | Provider slots injected by the gateway: `anthropic-messages`, `openai-responses`, `google`, `opencode-go`. |

```yaml
gateway:
  domain: gw.internal
  destination: usine-gateway
  admin_token_env: USINE_GATEWAY_ADMIN_TOKEN
  llm_providers: [anthropic-messages, openai-responses]
```

Each catalog provider maps to one gateway slot served under `http://llm.<domain>/<slot>`:

- `anthropic-messages`: Anthropic Messages API (Claude subscription or API key)
- `openai-responses`: OpenAI Responses API or ChatGPT backend. With a ChatGPT login, the gateway also accepts Pi's `POST /openai-responses/v1/codex/responses` and forwards it to `/responses`. With an API key, this path returns `404`.
- `google`: Google Gemini API (`generativelanguage.googleapis.com`, API key via `GEMINI_API_KEY`, used by Antigravity and OpenCode)
- `opencode-go`: OpenCode Go plan (routes OpenAI, Anthropic, and Google wire protocols with session headers preserved)

Attempts receive short-lived caller tokens while real GitHub installation tokens and provider credentials remain on the gateway (and each harness gets an isolated attempt home under `<root>/workers/<worker>/<harness>/<attempt>` that persists across restarts while the checkout exists). Upgrade `@usine/gateway` before `@usine/server` so slot routes match; see [Upgrade the gateway](/guides/configure-a-gateway/#upgrade-the-gateway).

For long-lived SSH workers on Tailscale, set `tailnet: { gateway_address: 100.64.0.2 }` alongside `gateway` (requires passwordless `sudo -n`, `systemd-socket-proxyd`, and `curl`; see [Home worker on a Mac](/guides/add-an-ssh-worker/#home-worker-on-a-mac)).

## Provisioner

Fields belong to `provisioner` on an SSH worker.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `provider` | `hetzner`, `boat`, or `boxd` | required | Machine provider. |
| `token_env` | environment variable name | required | Orchestrator variable containing the provider API token. |
| `api_keys.<provider>` | environment variable name | omitted | Attempt API key by provider ID (`anthropic`, `openai`, or `google`) when not injected by a gateway. |
| `timings.ssh_wait` | integer seconds | `600` | Maximum wait for endpoint, SSH, and gateway readiness. |
| `timings.creation_backoff_min` | integer seconds | `30` | Initial delay after a machine creation failure. |
| `timings.creation_backoff_max` | integer seconds | `600` | Maximum creation retry delay. |
| `timings.machine_check_interval` | integer seconds | `86400` | Interval between repeated machine checks. |
| `reuse.attempts` | integer, 1–100000 | omitted | Maximum attempts per machine (Hetzner and Boat only; required with `reuse.max_age`). |
| `reuse.max_age` | duration up to `24d` | omitted | Maximum machine age (`s`, `m`, `h`, or `d`; Hetzner and Boat only). |

Preflight validates provider credentials and settings without creating a machine; creation failures back off exponentially while other workers continue, except when a new machine [refuses the attempt image](#moving-tags) (failed machine checks mark the worker's preflight failed on **Instance > Workers** and **Overview** until a machine succeeds). Machine reuse requires containers, cleans checkouts and credentials between attempts, and retires machines on age limits, cleanup failures, or shutdown. Orphan machines are swept every three minutes.

## Hetzner provisioner

Additional fields under `provisioner` when `provider` is `hetzner`:

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `server_type` | string | required | Hetzner server type (such as `cx33` or `cax21`). |
| `location` | string | required | Hetzner location (such as `fsn1`). |
| `image` | string | required | Snapshot ID, name, or description selecting the newest matching snapshot. |
| `ssh_key` | string | required | Hetzner SSH key name matching the orchestrator's key. |
| `ssh_user` | Unix username | `usine` | User authorized in the snapshot. |
| `network` | string | omitted | Private network name (required with `gateway`). |
| `firewall` | string | omitted | Firewall attached to provisioned servers. |
| `labels` | map of strings | `{}` | Extra Hetzner labels (keys cannot start with `usine-`). |

```yaml
provisioner:
  provider: hetzner
  token_env: HCLOUD_TOKEN
  server_type: cx33
  location: fsn1
  image: usine-worker
  ssh_key: usine-worker
  api_keys: { anthropic: USINE_ANTHROPIC_API_KEY }
```

Requires a Read & Write Hetzner token and a cloud-init snapshot matching the server architecture. See [Add a Hetzner worker](/guides/add-a-provisioned-worker/).

## Boat provisioner

Additional fields under `provisioner` when `provider` is `boat`:

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `size` | `small`, `default`, `large`, or `xlarge` | `default` | Sandbox size. |
| `snapshot` | string | omitted | Saved snapshot name (required with `gateway`). |
| `tailnet.gateway_address` | IPv4 in `100.64.0.0/10` | required with `gateway` | Gateway tailnet address. |
| `tailnet.client_id_env` | environment variable name | required with `gateway` | Tailscale OAuth client ID variable. |
| `tailnet.client_secret_env` | environment variable name | required with `gateway` | Tailscale OAuth secret variable (`auth_keys` write for `tag:usine-attempt`). |

```yaml
provisioner:
  provider: boat
  token_env: BOAT_API_KEY
  size: default
  api_keys: { anthropic: USINE_ANTHROPIC_API_KEY }
```

Requires `identity_file` and its adjacent `.pub` key; `tailnet` requires `gateway`. See [Add a Boat worker](/guides/add-a-boat-worker/) and [Connect Boat to a gateway](/guides/connect-boat-to-a-gateway/).

## boxd provisioner

Additional fields under `provisioner` when `provider` is `boxd`:

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `endpoint` | `https://` URL (or loopback `http://`) | `https://boxd.sh:9443` | Account gRPC endpoint of the boxd cluster. |
| `region` | region ID | endpoint default (`fra` on hosted) | Enabled region ID from `boxd manage regions` (omit on single-region clusters). |
| `size` | `<vcpu>x<GiB>` | omitted | Optional assertion checked against the snapshot's CPU and memory at preflight. |
| `snapshot` | lowercase name (1–63 chars) | required | Ready local snapshot containing the attempt image. |
| `isolated` | boolean | `true` | Excludes in-machine boxd CLI, integrations, and default private network (applies to `--no-isolated` snapshots). |
| `managed_sign_ins` | boolean | `false` | Allows Antigravity, Claude Code, and Codex to use boxd-managed sign-ins on private machines when neither `gateway.llm_providers` nor `api_keys` serves the model's provider. Requires `isolated: false`. Antigravity's sign-in gives an attempt's code a Google refresh token; see [Use boxd-managed sign-ins](/guides/add-a-boxd-worker/#use-boxd-managed-sign-ins). |
| `egress` | list of 1–256 hosts, `*.` wildcards, public IPv4/CIDR (`/8`+), or `[none]` | snapshot allowlist | Replaces the restored machine's egress allowlist. |
| `tailnet.gateway_address` | IPv4 in `100.64.0.0/10` | required with `gateway` | Gateway tailnet address. |
| `tailnet.client_id_env` | environment variable name | required with `gateway` | Tailscale OAuth client ID variable. |
| `tailnet.client_secret_env` | environment variable name | required with `gateway` | Tailscale OAuth secret variable (`auth_keys` write for `tag:usine-attempt`). |

```yaml
provisioner:
  provider: boxd
  token_env: BOXD_API_KEY
  region: fra
  snapshot: usine-attempt
  isolated: true
  api_keys: { anthropic: USINE_ANTHROPIC_API_KEY }
```

boxd workers run commands over gRPC `Exec` with SSH disabled (ignoring `identity_file` and `reuse`; each attempt restores a fresh machine and deletes it afterward). Setting `managed_sign_ins: true` requires `isolated: false` and a snapshot that was built with `--no-isolated` and has Podman or Docker; unlike isolated pools behind `usine-gateway`, non-isolated private machines retain access to the member's boxd account and connected integrations, so use them only in an instance where you trust every repository and workload. See [Add a boxd worker](/guides/add-a-boxd-worker/).

### boxd endpoints and authentication

Account calls and `ListRegions` use `endpoint`, while machine and `Exec` calls use the region's API endpoint (or `endpoint` when `region` is omitted). Calls authenticate with the API key as a bearer token over TLS (or exchange it for a session at `https://app.<host>/api/v1/auth/token` if the cluster requires session tokens). For clusters signed by a private CA, set `NODE_EXTRA_CA_CERTS` in the orchestrator environment.

When `egress` is set with a gateway, it must include `*.tailscale.com` and must exclude `github.com`, `api.github.com`, and direct API/login hosts for any slot listed in `gateway.llm_providers`; usine enforces the exact allowlist on each restored machine before connecting. Private, CGNAT, loopback, link-local, multicast, reserved ranges, and CIDR prefixes shorter than `/8` are rejected. See [Restrict egress](/guides/add-a-boxd-worker/#restrict-egress).

## Cloudflare connection

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `worker_url` | HTTPS origin | required | Deployed Cloudflare sandbox Worker origin (no path or query). |
| `access_client_id_env` | environment variable name | required | Cloudflare Access service-token client ID variable. |
| `access_client_secret_env` | environment variable name | required | Cloudflare Access service-token secret variable. |
| `image` | image name | required | Container image name from `wrangler.jsonc`. |
| `instance_type` | instance type | `standard-4` | `lite`, `basic`, or `standard-1` through `standard-4`. |
| `llm_providers` | list of `{ provider, api_key_env }` | `[]` | Unique API-key provider mappings (such as `anthropic`, `openai`, or `google`). |

```yaml
name: cf-one
kind: cloudflare
worker_url: https://usine-sandboxes.acme.workers.dev
access_client_id_env: USINE_CF_ACCESS_CLIENT_ID
access_client_secret_env: USINE_CF_ACCESS_CLIENT_SECRET
image: usine
llm_providers:
  - provider: anthropic
    api_key_env: ANTHROPIC_API_KEY
```

Containers receive placeholder credentials while the Worker's outbound handlers inject real GitHub tokens and provider keys. Antigravity, Claude Code, and Codex are supported; Pi children, OpenCode children, and interactive terminals are not supported. See [Run attempts in Cloudflare sandboxes](/guides/cloudflare-sandboxes/).

SSH and Cloudflare connection edits apply to new attempts, while retained attempts keep their original connection details through reattachment, salvage, and cleanup. See [Revision application](/reference/configuration/config/#revision-application).
