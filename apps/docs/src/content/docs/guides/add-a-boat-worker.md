---
title: Add a Boat worker
description: Create Boat sandboxes for SSH attempts.
---

Add an SSH worker that provisions on-demand Boat sandboxes for attempts.

## Prerequisites

- Instance admin access
- A Boat account and the `boat` CLI
- An SSH key pair
- API keys for your rostered harnesses, or [a gateway](/guides/connect-boat-to-a-gateway/) for subscription credentials

## Procedure

1. Create a Boat API key and store it as `BOAT_API_KEY` in the instance `.env`:

   ```sh
   boat api-key create usine-boat --ttl 365d
   ```

   The key needs sandbox creation, listing, deletion, and SSH-key permissions. Create a dedicated SSH key pair if you do not have one:

   ```sh
   ssh-keygen -t ed25519 -f ~/.ssh/usine_boat -C usine-boat
   ```

2. Add provider API keys (such as `USINE_ANTHROPIC_API_KEY`, `USINE_OPENAI_API_KEY`, and `GEMINI_API_KEY`) to `.env` if you are not using a gateway, then restart usine to load the new variables.
3. Open **Instance > Workers** and select **New worker**. Choose kind `ssh`, set **Working directory** to `/home/user/.usine`, set **SSH identity file** to `~/.ssh/usine_boat`, set **Concurrent attempts**, and leave the fixed destination and port empty.
4. Select **Machine provider** `boat`, set the token variable to `BOAT_API_KEY`, choose an account-supported size (such as `default`), set any required API-key variable names, and save.

## Check the result

Preflight validates the Boat API key and account limits without creating a sandbox. Start a test run to confirm that usine creates a sandbox, installs the public key, pins the SSH host key, and starts an attempt container. **Instance > Workers** lists the machine until cleanup retires it.

Boat does not expose a region setting, and without a gateway the attempt can read its configured API keys directly. See [Boat provisioner](/reference/configuration/workers/#boat-provisioner) for snapshots and machine reuse.

## Recovery and image preparation

Transient SSH disconnects reconnect to running remote sessions and resume saved work. If a Boat sandbox is lost, the attempt ends as an infrastructure failure and usine retries automatically (up to the run's attempt limit) from the latest pushed salvage branch; unpushed changes on a deleted sandbox cannot be recovered.

Because Boat snapshots do not retain container images, each new sandbox pulls the attempt image during preflight (shown as **Preparing the attempt image** on the run page), retrying up to three times before failing and deleting the sandbox. Configure [machine reuse](/reference/configuration/workers/#provisioner) to amortize image pulls across attempts.
