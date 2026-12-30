---
title: Add an SSH worker
description: Connect a fixed Linux worker and verify its attempt container.
---

Run attempts on a fixed Linux machine over SSH inside isolated attempt containers.

## Prerequisites

- Instance admin access
- A Linux host with Git, rootless Podman or Docker, a writable worker directory, and an SSH key
- Harness credentials on the worker host (unless a gateway supplies them)

Pi child sessions require a local worker.

## Procedure

1. Prepare the machine using the [worker image and cloud-init scripts](https://github.com/basaltbytes/usine/tree/main/infra/hetzner). On Hetzner, create a key pair and run the helper script from a matching usine checkout:

   ```sh
   ssh-keygen -t ed25519 -f ~/.ssh/usine_worker -C usine-worker
   ./infra/hetzner/create-worker.sh worker-one fsn1 203.0.113.10 ~/.ssh/usine_worker.pub
   ```

   Replace `203.0.113.10` with your orchestrator's public IP address, and note the worker IP address printed by the script.

2. Connect over SSH to record the host key and wait for cloud-init:

   ```sh
   ssh -i ~/.ssh/usine_worker usine@203.0.113.20 cloud-init status --wait
   ```

3. Sign in as the worker user for each rostered harness using host logins (skip this step if a gateway or provisioner API key supplies those credentials):

   ```sh
   ssh -t -i ~/.ssh/usine_worker usine@203.0.113.20
   AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login --no-browser
   claude auth login
   codex login --device-auth
   ```

   Setting `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` stores the Antigravity OAuth token in `~/.gemini/antigravity-cli/antigravity-oauth-token` instead of an OS keyring. usine mounts that file read-write into the containers of Antigravity attempts; see [What attempts can read](#what-attempts-can-read) before you sign in. When running Antigravity host logins behind a gateway without a `google` slot, add `daily-cloudcode-pa.googleapis.com`, `cloudcode-pa.googleapis.com`, `oauth2.googleapis.com`, and `accounts.google.com` to the gateway's `egress-allowlist`.

4. Open **Instance > Workers** and select **New worker**. Enter a name, select kind `ssh`, and set **SSH destination** (`usine@203.0.113.20`), **SSH identity file** (`~/.ssh/usine_worker`), **Working directory** (`/home/usine/.usine`), and **Concurrent attempts** (`1`). Save.
5. Check the worker's preflight status. Saving checks whether the attempt image exists without blocking to pull it; if the machine does not have the image yet, preflight pulls it after saving and verifies UIDs, container limits, tools, and logins before admitting work.

## Check the result

Confirm that the worker reports passing preflight along with its container runtime and limits, then run a test attempt and verify it executes on the SSH worker.

After pulling a new attempt image, usine prunes older images from that repository while keeping the active image, the most recently built previous image, and any image in use. Preflight and each attempt also require at least 10 GiB free on the worker root and image storage (`min_free_disk_gib` changes this threshold; see [Free disk space and older images](/reference/configuration/workers/#free-disk-space-and-older-images)).

For later edits, use the web UI or `EDITOR=vi usine config edit worker worker-one`. See [Attempt containers](/reference/configuration/workers/#attempt-container) for image and cache details, or [Configure a gateway](/guides/configure-a-gateway/) to keep credentials off the worker.

## What attempts can read

With a host login, an attempt's container mounts the sign-in file of the harness that the attempt runs, and no other harness's file. The code that the agent runs can read that file:

| Harness | File |
| --- | --- |
| Antigravity | `~/.gemini/antigravity-cli/antigravity-oauth-token` |
| Claude Code | `~/.claude/.credentials.json` |
| Codex | `~/.codex/auth.json` |

After you sign in on the worker, treat each file as a long-lived credential. The Antigravity file holds a Google refresh token, which stays valid after the attempt ends.

A private boxd machine with boxd-managed sign-ins (`boxd manage integrations connect`) has files at the same paths, with these contents:

- **Claude Code**: an access token only.
- **Codex**: an access token valid for 10 days, and a placeholder instead of a refresh token.
- **Antigravity**: an access token valid for one hour **and a real Google refresh token**. An Antigravity attempt that gets this file has the same credential exposure as one on a fixed SSH worker with a host login.

Use host logins only for repositories and loops that you trust, and keep untrusted work off the worker. To keep credentials off the worker, [configure a gateway](/guides/configure-a-gateway/).

## Use the desktop image

Attempts that build the usine desktop app need Rust and the app's Linux libraries, which the default attempt image doesn't have. Set the desktop image on the worker:

```yaml
container:
  image: ghcr.io/basaltbytes/usine-worker:desktop
```

The `desktop` tag moves to the latest image built from `main`. usine pulls it at preflight and before each new attempt, and the worker's page shows the digest in use. Pin a full `desktop-…` tag if your usine release is older than `main`, or to keep the same tools in every attempt. See [Moving tags](/reference/configuration/workers/#moving-tags).

## Home worker on a Mac

To run an SSH worker on a Mac, use an always-on Linux VM in OrbStack or Lima (arm64 on Apple Silicon, which the default attempt image supports). Allocate at least 3 GiB per concurrent attempt plus memory for the VM, and use NAT networking rather than bridged networking.

1. Install Debian or Ubuntu in the VM with rootless Podman (with UID mapping, cgroup delegation, and lingering) or Docker with host networking, plus OpenSSH server, `curl`, Tailscale, `nftables`, and `systemd-socket-proxyd`. Create the writable worker root and grant the orchestrator's SSH user passwordless `sudo` for gateway host setup (attempt containers run without `sudo`).
2. Join the VM to Tailscale with a long-lived tag such as `tag:usine-worker`, disabling subnet routes and Tailscale DNS:

   ```sh
   sudo tailscale up --accept-routes=false --accept-dns=false --advertise-tags=tag:usine-worker
   ```

   Authorize the tag in your tailnet policy, use public DNS resolvers in the VM, and keep the VM clock synchronized.

3. In your tailnet policy, allow the orchestrator to connect to the worker on TCP port 22 and allow the worker to connect only to the gateway on TCP port 80 (removing broader additive grants). Configure the gateway's Tailscale reverse proxy as described in [Connect Boat to a gateway](/guides/connect-boat-to-a-gateway/).
4. Install persistent `nftables` rules in the VM so non-root attempt containers cannot reach your Mac, home LAN, or other tailnet hosts (replacing `100.64.0.2` with your gateway's tailnet IP):

   ```text
   table inet usine_home_worker {
     set private_v4 {
       type ipv4_addr
       flags interval
       elements = { 10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16 }
     }
     set private_v6 {
       type ipv6_addr
       flags interval
       elements = { fc00::/7, fe80::/10 }
     }
     chain output {
       type filter hook output priority filter; policy accept;
       oifname "lo" accept
       ct state established,related accept
       meta skuid 0 accept
       ip daddr 100.64.0.2 tcp dport 80 accept
       ip daddr @private_v4 reject
       ip6 daddr @private_v6 reject
     }
     chain forward {
       type filter hook forward priority filter; policy drop;
     }
   }
   ```

   Keep sensitive services off the VM's loopback interface, and verify that a non-root user cannot reach private IPv4 or IPv6 addresses before admitting attempts.

5. Verify the VM's SSH host key, configure an SSH alias (`usine-home`) on the orchestrator, and test `ssh usine-home true` and `ssh usine-home sudo -n true`.
6. Configure the worker with `usine config edit worker home` (or in the web UI):

   ```yaml
   name: home
   kind: ssh
   destination: usine-home
   root: /home/usine/.usine
   max_concurrent_attempts: 1
   gateway:
     domain: gw.internal
     destination: usine-gateway
     admin_token_env: USINE_GATEWAY_ADMIN_TOKEN
     llm_providers: [anthropic-messages, openai-responses]
   tailnet:
     gateway_address: 100.64.0.2
   ```

   Set `llm_providers` to the slots configured on your gateway, save, and verify preflight. Each preflight configures gateway host entries and verifies that `http://git.<domain>/` returns `x-usine-gateway-refusal: missing-caller-token`.

Run a test attempt to confirm that GitHub and model traffic route through the gateway while package downloads use direct internet access, and private addresses remain blocked inside the container.

## Connection recovery

Remote Antigravity, Codex, and Claude Code sessions continue running through transient SSH disconnects. usine reconnects, replays buffered output and unacknowledged input, and resumes saved threads (including after an unexpected app-server exit, once per session). If a second transport failure occurs, the attempt ends as an infrastructure failure and triggers an automatic retry within the run's attempt limit. Ensure Node.js is on `PATH` both on the worker host and inside the attempt container.
