---
title: Configure a gateway
description: Proxy SSH workers' GitHub and model credentials through a gateway.
---

Deploy a gateway so real GitHub and model credentials stay off private SSH workers.

## Prerequisites

- Instance admin access
- A matching usine checkout, a Hetzner project, `hcloud`, an SSH key registered as `usine-worker`, Tailscale on the orchestrator, and your provider credentials
- Network and firewall setup from the [gateway setup reference](https://github.com/basaltbytes/usine/blob/main/infra/hetzner/gateway/README.md)

## Procedure

1. Create the private network and gateway from the checkout, replacing `203.0.113.10/32` with your orchestrator's public IP address:

   ```sh
   ssh-add ~/.ssh/usine_worker
   ORCHESTRATOR_CIDR=203.0.113.10/32 SSH_KEY=usine-worker \
     ./infra/hetzner/gateway/gateway.sh create
   ```

2. Wait for cloud-init at the printed gateway address, then join the gateway to your orchestrator's tailnet:

   ```sh
   ssh root@203.0.113.30 cloud-init status --wait
   ./infra/hetzner/gateway/gateway.sh tailnet-up
   ```

   Complete the Tailscale login URL. Add an SSH alias `usine-gateway` using the gateway's tailnet IP, `User root`, your identity file, and `HostKeyAlias` set to the trusted public address. Verify `ssh usine-gateway true` before removing the public SSH firewall rule.

3. Install the gateway package. During the beta, use the `next` tag, as for `@usine/server`:

   ```sh
   GATEWAY_SSH=usine-gateway ./infra/hetzner/gateway/gateway.sh install @usine/gateway@next
   ```

4. Install the pinned harnesses on the orchestrator so usine can run their login commands:

   ```sh
   npm install --global @anthropic-ai/claude-code@2.1.354 @openai/codex@0.177.1
   ```

   To use `claude-opus-5-6` or `claude-sonnet-5-6`, make sure the worker also runs Claude Code 2.1.354 or later and the provider account has access to the model.

   Linux also requires `script` (from `util-linux`) and `curl` on the gateway.

5. Create your private workers following the [worker cloud-init instructions](https://github.com/basaltbytes/usine/blob/main/infra/hetzner/gateway/README.md) and configure their SSH aliases with `ProxyJump usine-gateway`.
6. Copy the gateway admin token into the instance `.env` without printing it, then restart usine:

   ```sh
   (umask 077; ssh usine-gateway "grep '^USINE_GATEWAY_ADMIN_TOKEN=' /etc/usine-gateway/secrets.env" >> .env)
   chmod 600 .env
   usine restart
   ```

7. In **Instance > Workers**, edit your SSH worker, set gateway domain `gw.internal`, destination `usine-gateway`, and admin-token variable `USINE_GATEWAY_ADMIN_TOKEN`, leave provider slots empty until connected, and save.
8. Open **Instance > Settings** and locate **Provider connections**. Select **Connect Claude** or **Connect ChatGPT** for the gateway (or **Use an API key** for per-token billing). ChatGPT shows a device code; Claude opens an authorization URL and asks you to paste the returned code.

   On a headless orchestrator, run the CLI login commands from the instance folder while `usine up` is running:

   ```sh
   usine login claude
   usine login chatgpt
   ```

   Pass `--target usine-gateway` when multiple gateways exist, or `--api-key` for masked API-key input (for example, `usine login google --api-key` or `usine login opencode-go --api-key`). usine transfers credentials over SSH to the gateway admin API, saves them with mode `0600`, and updates the workers' `llm_providers` automatically. Use **Replace** or **Disconnect** on the provider row (or `usine logout claude` / `usine logout chatgpt` / `usine logout google`) to rotate or remove a credential.

   Claude subscription tokens from `claude setup-token` expire after one year without automatic refresh (the info icon shows **Not included with token** for expiry); ChatGPT OAuth logins refresh automatically and report both expiry and last refresh.

## Check the result

Confirm that worker preflight passes and connects to the gateway admin API. Run a test attempt and verify it uses `git.gw.internal` and `llm.gw.internal` with a caller token, and that the run page attributes usage to the configured API key or subscription plan.

Omit `LocalForward` from the `usine-gateway` SSH alias, because the executor manages its own tunnel. Each provider has one gateway slot configured in `gateway.llm_providers`: `anthropic-messages`, `openai-responses`, `google`, or `opencode-go`. See [Workers](/reference/configuration/workers/#gateway) for slot fields, [Connect Boat to a gateway](/guides/connect-boat-to-a-gateway/) for Boat workers, and [Home worker on a Mac](/guides/add-an-ssh-worker/#home-worker-on-a-mac) for fixed workers outside the private network.

## Upgrade the gateway

Upgrade the gateway before upgrading the orchestrator, matching the `@usine/gateway` version that your target `@usine/server` release depends on:

1. Check the required `@usine/gateway` version:

   ```sh
   npm view @usine/server@<version> dependencies
   ```

2. Install that version on the gateway:

   ```sh
   GATEWAY_SSH=usine-gateway ./infra/hetzner/gateway/gateway.sh install @usine/gateway@<gateway-version>
   ```

3. [Upgrade the orchestrator](/guides/upgrade-an-instance/).

If the orchestrator is upgraded ahead of the gateway, existing attempts continue running while **Needs attention** reports a gateway upgrade warning for workers behind the older gateway. Running [worker preflight](/guides/run-worker-preflight/) after upgrading the gateway clears the warning and switches traffic to the updated slot routes.

## Orchestrator credentials

When the instance has SSH workers with a gateway, the supervisor routes model requests through an SSH forward to the first configured gateway, so the orchestrator host needs no local provider login. Restart usine if you change which gateway appears first. Without a gateway, the orchestrator uses its own host's harness logins; see [Model route](/reference/configuration/settings/#model-route).

## Manual credential configuration

You can also set credentials in `/etc/usine-gateway/secrets.env` (`ANTHROPIC_API_KEY` or `USINE_GATEWAY_ANTHROPIC_SUBSCRIPTION_TOKEN`, `OPENAI_API_KEY` or `USINE_GATEWAY_CHATGPT_AUTH_FILE`, `GEMINI_API_KEY`, and `OPENCODE_GO_API_KEY`), update `llm_providers` on your workers, and reload the gateway service. Generate a Claude token with `claude setup-token`; for ChatGPT, run `codex login --device-auth` with a fresh `CODEX_HOME`, copy `auth.json` to the gateway (`0600`, owned by the gateway user), and remove the temporary copy so the refresh token has one owner. Managed connections from **Provider connections** take precedence over environment variables. See [usine-gateway](/reference/cli/#usine-gateway) for all gateway variables.
