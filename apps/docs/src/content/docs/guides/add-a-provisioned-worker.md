---
title: Add a Hetzner worker
description: Create attempt machines from a Hetzner snapshot.
---

Add an SSH worker that provisions Hetzner Cloud servers from a snapshot for attempts and retires them after use.

## Prerequisites

- Instance admin access
- A Hetzner Cloud project, `hcloud`, `jq`, a matching usine checkout, and an SSH key pair
- A configured gateway or provider API keys (do not save subscription logins in the snapshot)

## Procedure

1. Create a Hetzner project API token with **Read & Write** access, save it as `HCLOUD_TOKEN` in the instance `.env`, and register the worker's public key in Hetzner:

   ```sh
   hcloud ssh-key create --name usine-worker --public-key-from-file ~/.ssh/usine_worker.pub
   ```

2. Build a snapshot from a matching release checkout:

   ```sh
   SSH_KEY=usine-worker ./infra/hetzner/snapshot.sh ~/.ssh/usine_worker.pub
   ```

   For a gateway worker, also set `NETWORK=usine-gateway` and `GATEWAY_SSH=usine-gateway` (plus any custom gateway address or domain). The script prints the snapshot ID, then deletes its temporary server. Match the snapshot architecture to the target server type.

3. Restart usine so it loads `HCLOUD_TOKEN`. Open **Instance > Workers**, select **New worker**, choose kind `ssh`, and set a name, **Working directory** (`/home/usine/.usine`), **SSH identity file** (`~/.ssh/usine_worker`), and **Concurrent attempts**. Leave fixed destination and port empty.
4. Select **Machine provider** `hetzner` and set token variable `HCLOUD_TOKEN`, server type (such as `cx33`), location (such as `fsn1`), the snapshot ID, and SSH key name `usine-worker`.
5. Configure provider API-key variable names, or select your gateway, its provider list, and the gateway network. Save.

## Check the result

Preflight validates the Hetzner token, server type, location, and snapshot without creating a server. Start a test run to confirm that usine creates a server, verifies preflight, runs the attempt, and deletes the server afterward (unless bounded reuse is configured). **Instance > Workers** lists the active server and its age.

Rebuild the snapshot and update the worker's snapshot ID whenever a usine release changes the attempt image. If a snapshot lacks the required attempt image, preflight pulls it on the new machine (retrying up to three times before failing and deleting the machine). See [Provisioner settings](/reference/configuration/workers/#provisioner) for reuse, backoff, and recovery details.
