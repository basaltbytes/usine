---
title: Run the orchestrator in a Hetzner gateway network
description: Create a Hetzner orchestrator with systemd and tailnet HTTPS access.
---

Deploy an always-on orchestrator inside a gateway's Hetzner private network. For a general VPS or Linux machine without this gateway topology, [host usine on a Linux server](/guides/host-usine-on-linux/).

## Prerequisites

- A configured Hetzner gateway and private network
- A matching usine repository checkout with `hcloud` installed and SSH keys registered in the Hetzner project
- Tailscale with MagicDNS and HTTPS certificates enabled
- Remote workers (this server image does not include local coding-agent harnesses)

## Procedure

1. In your tailnet policy, allow your devices to access `tag:usine-orchestrator` on TCP ports 22 and 443, and restrict who can apply that tag.
2. Provision the server from the checkout:

   ```sh
   SSH_KEY=usine-worker ./infra/hetzner/gateway/gateway.sh orchestrator ~/.ssh/id_ed25519.pub
   ```

   The script configures the private network interface, firewall, `usine` user, Node.js, global `@usine/server`, and systemd units, then prints the server's private IP address.

3. Wait for cloud-init via the gateway, join the tailnet, and enable HTTPS (replacing `10.42.0.4` with the printed private address):

   ```sh
   ssh -J usine-gateway -i ~/.ssh/usine_worker root@10.42.0.4 cloud-init status --wait
   GATEWAY_SSH=usine-gateway ./infra/hetzner/gateway/gateway.sh orchestrator-tailnet-up -i ~/.ssh/usine_worker
   ```

   Complete the Tailscale login URL. The script enables nftables (restricting SSH to the tailnet) and prints the HTTPS URL.

4. Connect as `usine` over the tailnet, configure gateway and worker SSH aliases, private keys, and known-hosts entries in `/home/usine/.ssh/`, and verify `ssh usine-gateway true` plus each fixed worker connection.
5. Create `/home/usine/factory` and initialize it from the [quickstart](/get-started/quickstart/) or [move an existing instance](/guides/move-an-instance/). Configure remote workers and set `USINE_ORIGIN` in `.env` to the printed HTTPS URL.
6. Start the service from `/home/usine/factory`:

   ```sh
   systemctl start usine.service
   journalctl -u usine.service -f
   ```

   Complete setup and first-admin enrollment using the local sign-in link before sharing access.

## Check the result

Confirm that `usine status` reports `usine.service` as managed with systemctl and that the HTTPS web UI requires sign-in and lists your projects and workers. Keep the listener bound to loopback; Tailscale controls network access while usine role bindings govern instance access. See [Upgrade an instance](/guides/upgrade-an-instance/) for managed upgrades.
