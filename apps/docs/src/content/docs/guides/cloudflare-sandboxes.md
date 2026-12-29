---
title: Run attempts in Cloudflare sandboxes
description: Deploy the sandbox Worker and connect a Cloudflare worker.
---

Deploy a Cloudflare sandbox Worker and run each attempt inside its own Cloudflare container.

## Prerequisites

- Instance admin access
- A Cloudflare Workers Paid account with Zero Trust Access, Wrangler authentication, Docker (for building the container image), and a matching usine checkout with dependencies installed
- Provider API keys for your rostered harnesses

All workers in the instance must use the `cloudflare` kind. Antigravity, Claude Code, and Codex child sessions are supported; Pi and OpenCode child sessions are not supported in Cloudflare sandboxes.

## Procedure

1. Build the sandbox Worker and its dependencies:

   ```sh
   pnpm --filter @usine/cloudflare... build
   cd packages/cloudflare
   ```

2. Set the Worker name in `wrangler.jsonc` and set `ALLOWED_HOSTS` to a comma-separated list of package registries your repositories need (such as `registry.npmjs.org`). GitHub and model provider hosts use dedicated outbound handlers.
3. In Cloudflare Zero Trust, create an Access service token, store its client ID and secret as Worker secrets, and deploy:

   ```sh
   npx wrangler secret put ACCESS_CLIENT_ID
   npx wrangler secret put ACCESS_CLIENT_SECRET
   npx wrangler deploy
   ```

   Record the printed HTTPS origin. Deployment builds the container image from `image/Dockerfile`.

4. Add `USINE_CF_ACCESS_CLIENT_ID`, `USINE_CF_ACCESS_CLIENT_SECRET`, and your model provider API keys (such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `GEMINI_API_KEY`) to the instance `.env`, then restart usine.
5. Open **Instance > Workers** and select **New worker**. Choose kind `cloudflare`, set the deployed Worker origin, Access variable names, image `usine`, an instance type (such as `standard-4`), and each model provider (`anthropic`, `openai`, or `google`) with its API-key variable name. Save.
6. If you are switching an existing instance from another worker kind to `cloudflare`, replace the worker configuration while the orchestrator is stopped and restart; see [Configuration revisions](/reference/configuration/config/).

## Check the result

Preflight verifies the Access token, container image, provider keys, and harness versions in a temporary sandbox. Start a test run and confirm it executes in a Cloudflare sandbox and reports API-key usage. The container receives placeholder credentials while the Worker's outbound handlers inject real tokens (stripping cookies and provider auth headers/query parameters from forwarded requests).

If a Codex or Antigravity version check fails after upgrading usine, update the harness versions in `packages/cloudflare/image/Dockerfile` and redeploy the Worker.

A sandbox has no interactive terminal; dropped command streams reattach to stored output, while a stopped container loses its disk and retries from the latest pushed salvage branch. Retained sandboxes remain billable while held for recovery, so check orchestrator and Worker logs before deleting orphaned sandboxes. See [Cloudflare settings](/reference/configuration/workers/#cloudflare-connection) for all options.
