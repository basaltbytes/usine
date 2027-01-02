---
title: Connect Boat to a gateway
description: Use gateway credentials from Boat sandboxes over Tailscale.
---

Route Boat sandbox GitHub and model traffic through your gateway over Tailscale so real credentials stay on the gateway.

## Prerequisites

- A configured Boat worker and a paid Boat plan supporting saved snapshots
- A gateway with the required provider credentials configured
- Instance admin access, a matching usine checkout, and Tailscale admin access

## Procedure

1. Join the gateway and orchestrator to your tailnet and note the gateway's `100.64.0.0/10` IPv4 address. On the gateway, set `USINE_GATEWAY_PROXY_HOST=0.0.0.0`, allow TCP port 80 on `tailscale0` in `nftables`, and restart the gateway while keeping the admin and forward-proxy ports private.
2. Create a Tailscale OAuth client with `auth_keys` write scope for `tag:usine-attempt`, save its credentials as `TAILSCALE_CLIENT_ID` and `TAILSCALE_CLIENT_SECRET` in the instance `.env`, and restart usine.
3. Configure tag ownership and a tailnet grant allowing attempt nodes to connect only to TCP port 80 on the gateway (removing broader additive grants):

   ```json
   { "src": ["tag:usine-attempt"], "dst": ["tag:usine-gateway"], "ip": ["tcp:80"] }
   ```

   Also grant the orchestrator, here `tag:usine-orchestrator`, TCP port 22 for its SSH connection to the gateway and TCP port 80 for the worker preflight:

   ```json
   { "src": ["tag:usine-orchestrator"], "dst": ["tag:usine-gateway"], "ip": ["tcp:22", "tcp:80"] }
   ```

4. Build a Boat snapshot with Tailscale installed (`BOAT_API_KEY` must be set in your shell; requires `curl`, `jq`, and OpenSSH):

   ```sh
   infra/boat/build-snapshot.sh usine-attempt ~/.ssh/usine_boat
   ```

   The script installs Tailscale, clears its node identity before saving, verifies the snapshot in a temporary sandbox, and deletes both temporary sandboxes on exit. Keep credentials and repository checkouts out of the snapshot. Because Boat snapshots do not retain container images, enable [machine reuse](/reference/configuration/workers/#provisioner) if you want to share pulled attempt images across attempts.

5. Edit the Boat worker in **Instance > Workers**, configure the gateway domain, SSH destination, admin-token variable, and provider slots, set provisioner snapshot `usine-attempt`, enter the tailnet gateway address and OAuth client variables (`TAILSCALE_CLIENT_ID` and `TAILSCALE_CLIENT_SECRET`), and save.

## Check the result

Confirm that preflight validates the snapshot, OAuth tag access, and gateway address. Run a test attempt and verify that gateway port 80 responds while ports 22, 3128, and 7070 remain blocked, and that usage appears under the gateway credential's plan.

Boat sandboxes keep direct internet access for package downloads. During cleanup, usine revokes the gateway attachment, logs the sandbox out of Tailscale, and deletes the sandbox; after an outage, delete any orphaned sandboxes so they leave the tailnet.
