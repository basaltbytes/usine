---
title: Sign in to an instance
description: Open a browser session with a one-time link or GitHub.
---

Open an authenticated browser session for an instance.

## Prerequisites

- A running instance
- A GitHub login enrolled as a member, or shell access to the instance machine for a one-time sign-in link
- For an existing GitHub App: Device Flow enabled, callback set to `<instance-origin>/api/auth/callback`, and client ID and secret configured in `.env`

## Procedure

1. Open the instance URL (for a local instance, `http://127.0.0.1:7331` with its configured port).
2. Select **Continue with GitHub** and authorize the App. For first-admin enrollment or local recovery, generate a one-time sign-in link from the instance folder instead:

   ```sh
   usine sign-in-link
   ```

   Open the printed link within ten minutes. Public GitHub sign-in cannot enroll the first instance admin.

3. Complete GitHub verification when prompted to open the instance.

## Check the result

Confirm that the sidebar lists the projects permitted by your role bindings (the first enrolled member receives instance `admin` access). Select **Sign out** in the sidebar footer to end the browser session.

## Authorize an app or the CLI

When an app or `usine sign-in --browser` opens a sign-in page, sign in with GitHub or paste a one-time link from `usine sign-in-link`. The instance serves this page even when it hosts the web UI separately or runs with `--no-web`.

Check the app name, your account, the instance, the return destination, the permissions, and the token expiry. The app supplies its own name. Select **Approve** only if you started the request and recognize the destination. Otherwise, select **Deny**.

## Sign in with a personal identity

When the instance acts on GitHub as your own account ([`github.identity: personal`](/guides/use-your-github-login/)), GitHub sign-in is off and the sign-in page shows only the command that prints a sign-in link, in the form that works in the instance folder, such as `npm run usine -- sign-in-link`. Run it in the instance folder and open the printed link: it signs you in as the GitHub account of the token, which usine enrolls as an instance admin at startup.

Only that account can sign in. Device tokens of other members are refused with HTTP 403 `access.denied` and `This instance acts on GitHub as the account of its personal identity, and only that account can sign in. You can read your session and sign out.` Their browser shows **Sign-in not allowed** with `This instance acts on GitHub as octocat, so only octocat can sign in.` and **Sign out**. usine keeps their membership, role bindings, and tokens, and they work again after you switch the instance back to a GitHub App.

## Session lifetime

Browser sessions expire after 30 days and use `HttpOnly`, `SameSite=Strict` cookies (with `Secure` over HTTPS). See [Grant member access](/guides/manage-members/) for additional users, or [Create a device token](/guides/create-a-device-token/) for API clients.
