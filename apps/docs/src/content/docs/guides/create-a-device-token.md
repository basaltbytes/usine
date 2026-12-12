---
title: Create a device token
description: Authorize a CLI or API client and limit its access.
---

Create a bearer token for a CLI tool or external API client and optionally narrow its permissions.

## Prerequisites

- A GitHub login enrolled as a member, with the required role bindings
- GitHub Device Flow enabled on the App if you use `--code`
- HTTPS access for a remote instance
- Full web pages enabled (`settings.web_pages: all`) to manage tokens in the **Tokens** page in the sidebar footer

## Procedure

1. Request a token from the CLI:

   ```sh
   usine sign-in https://usine.example.com
   ```

2. In your browser, check the instance, client, account, return address, permissions and expiry. Select **Approve**. The browser returns to the CLI on this computer. If the browser does not open automatically, open the printed URL on the same computer. Save the token in a secret manager. The CLI prints it once.

   On SSH connections and on Linux without a display, the CLI selects `--code`. Open the printed GitHub URL and enter the code. With a [personal identity](/guides/use-your-github-login/), run `usine sign-in --browser` on the computer with the browser and paste the link or token from `usine sign-in-link` on the instance machine.

3. Send `Authorization: Bearer <token>` on API requests. To restrict the token's permissions, open **Tokens** in the sidebar footer, select **Edit scopes**, and optionally list allowed operation IDs under **Operations** (for example, `operator.overview, operator.approve`). Under **Plugin operations**, pick the operations of loaded plugins that the token may call; the list is empty by default.

## Check the result

Confirm that `GET /api/auth/session` with `Authorization: Bearer <token>` returns the expected effective permissions and allowed operations. Every request must satisfy both the token's ceiling and the member's current role bindings; adding new roles later does not expand an existing token's ceiling.

Device tokens remain valid until revoked under **Tokens** or until their optional expiration date passes. See [Operator HTTP API](/reference/operator-api/) for token endpoints.
