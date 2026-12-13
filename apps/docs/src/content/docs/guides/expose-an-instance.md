---
title: Expose an instance over HTTPS
description: Publish a signed-in instance behind Caddy, Cloudflare Tunnel, or Tailscale.
---

Publish the loopback listener over HTTPS at a canonical instance URL.

## Prerequisites

- A running instance with first-admin enrollment completed
- Instance admin access
- A domain with a reverse proxy or a Tailscale tailnet with HTTPS enabled
- Confirmation that anonymous `GET /api/auth/session` returns HTTP 401 before sharing access

## Procedure

1. Set `USINE_ORIGIN=https://usine.example.com` in the instance's `.env` using your public URL, update the GitHub App callback URL to `<origin>/api/auth/callback`, and restart the orchestrator (`usine stop` followed by `usine up --detach` or a service restart). Keep the listener bound to `127.0.0.1`.

   With a [personal identity](/guides/use-your-github-login/), skip the callback URL: there is no GitHub App, GitHub sign-in is off, and only your own account signs in, with a link from `usine sign-in-link`. Webhook hints are off, so step 5 doesn't apply.

2. Configure a reverse proxy on the orchestrator machine.

   For Caddy, point DNS to the host, allow ports 80 and 443, and add:

   ```text
   usine.example.com {
       reverse_proxy 127.0.0.1:7331
   }
   ```

   For Cloudflare Tunnel, route the hostname to `http://127.0.0.1:7331` with HTTPS redirection enabled. For tailnet access, run `tailscale serve --bg http://127.0.0.1:7331` and use its printed HTTPS URL.

3. Ensure the proxy forwards `Host`, `Origin`, `Authorization`, `Cookie`, `Content-Type`, `X-Usine-CSRF`, and CORS preflight headers unchanged, permits `OPTIONS`, and preserves `Set-Cookie`, `Vary`, `Cache-Control`, CORS, security headers, and JSON error bodies. Disable response caching, script injection, and response buffering for `/api/changes` (which streams server-sent events with a 15-second heartbeat). Caddy, Cloudflare Tunnel, and `tailscale serve` handle these defaults automatically.

4. Configure `auth.trusted_proxies` so sign-in rate limits count each client IP address separately instead of sharing one loopback allowance. Run `usine config edit settings instance`, add the proxy's loopback addresses, and restart:

   ```yaml
   auth:
     trusted_proxies: [127.0.0.1/32, ::1/128]
   ```

   See [Trusted proxies](/reference/configuration/settings/#trusted-proxies).

5. If you use webhook hints, expose `/webhooks/github` with signature headers and the raw request body unchanged. In the `github` entry under `plugins`, set `webhooks.mode` to `endpoint` and `webhooks.public_url` to your public URL followed by `/webhooks/github`, and map `secrets.webhook_secret` to the variable that holds the App's webhook secret:

   ```yaml
   plugins:
     github:
       secrets: { webhook_secret: USINE_GITHUB_WEBHOOK_SECRET }
       webhooks:
         mode: endpoint
         public_url: https://usine.example.com/webhooks/github
   ```

   Set the variable in `.env` and restart usine first: in `endpoint` mode, the GitHub plugin refuses an entry whose variable isn't set. Then edit an existing entry with `usine config edit plugin github`, or add the entry with `usine config export` and `usine config import`. See [Webhook hints](/reference/configuration/plugins/#webhook-hints).

   Each plugin that declares a webhook receives its deliveries at `/webhooks/<plugin name>` in the same way, verified with the secret that its entry maps; `github` is the only bundled plugin that has one. See [Webhooks](/reference/configuration/plugins/#webhooks).

## Check the result

Verify the public URL without a browser session:

```sh
curl -I https://usine.example.com/
curl -i https://usine.example.com/api/auth/session
```

Confirm that the first response includes security headers and HSTS, and the second returns HTTP 401. Sign in through the public URL and verify that your projects load.

## Browser origins

The bundled web UI uses `USINE_ORIGIN`. To allow another browser client, run `usine config edit settings instance`, add its exact HTTPS origin to `auth.origins`, and restart. Loopback HTTP origins are allowed with explicit ports, while wildcards and `null` are invalid.

Requests from an allowed origin receive matching CORS headers; unknown origins return HTTP 403 without CORS headers. Cross-site clients should authenticate with a device token rather than cookies.

The server derives HTTPS and origin policy from `USINE_ORIGIN` rather than forwarded headers, reading `X-Forwarded-For` only from peers in `auth.trusted_proxies` for sign-in rate limiting. Network controls such as Cloudflare Access or Tailscale ACLs add an extra layer alongside usine authentication and role bindings.

## Host the UI separately

For example, serve the UI at `https://app.example.com` and the API at `https://usine.example.com`. The session cookie requires both addresses to share a site.

1. Copy the contents of `dist` from the matching release of `@usine/web` to the static host. Serve `index.html` for client routes.
2. Serve `{"api":"https://usine.example.com"}` as `/usine-client.json`. Set the response headers from `webSecurityHeaders("https://usine.example.com")`, exported by `@usine/web`, on the shell and assets. The image policy allows the UI origin, data URLs, and the GitHub hosts `https://github.com` and `https://avatars.githubusercontent.com` for repository marks and avatars.
3. Start the server with `usine up --origin https://usine.example.com --ui-url https://app.example.com --no-web`. Keep OAuth callbacks and webhooks on the API origin.
4. Run `usine sign-in-link` and open the link. Verify that Overview loads and you can sign out.

Omit `--no-web` to serve the installed UI on the server as well. If you omit both `--ui-url` and the web files, the API reports `uiUrl: null`, check runs omit the Details link, and browser setup needs a UI. The server still hosts the authorization pages for native clients.
