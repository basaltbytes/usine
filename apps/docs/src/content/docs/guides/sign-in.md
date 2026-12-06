---
title: Sign in to an instance
description: Open a browser session with a one-time link or GitHub.
---

Open an authenticated browser session for an instance.

## Prerequisites

- A running instance
- An enrolled GitHub identity, or shell access to the instance machine for a one-time sign-in link
- For an existing GitHub App: Device Flow enabled, callback set to `<instance-origin>/api/auth/callback`, and client ID and secret configured in `.env`

## Procedure

1. Open the instance URL (for a local instance, `http://127.0.0.1:7331` with its configured port).
2. Select **Sign in with GitHub** and authorize the App. For first-admin enrollment or local recovery, generate a one-time sign-in link from the instance folder instead:

   ```sh
   usine sign-in-link
   ```

   Open the printed link within ten minutes. Public GitHub sign-in cannot enroll the first instance admin.

3. Complete GitHub verification when prompted to open the instance.

## Check the result

Confirm that the sidebar lists the projects permitted by your role bindings (the first enrolled member receives instance `admin` access). Select **Sign out** in the sidebar footer to end the browser session.

Browser sessions expire after 30 days and use `HttpOnly`, `SameSite=Strict` cookies (with `Secure` over HTTPS). See [Grant member access](/guides/manage-members/) for additional users, or [Create a device token](/guides/create-a-device-token/) for API clients.
