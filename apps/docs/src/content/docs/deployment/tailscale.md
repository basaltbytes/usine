---
title: "Tailscale: when to use it"
description: Decide whether Tailscale is the right way to open an instance, and set up HTTPS, sign-in, and workers over a tailnet.
---

[Tailscale](https://tailscale.com) connects your devices in a private network, called a tailnet. Its `serve` command gives a program on one of these devices an HTTPS address that only the tailnet can open. usine keeps listening on `127.0.0.1`, and Tailscale forwards the requests to it.

## Suitable setups

Use Tailscale when the people who open the instance can install it on their devices, and one of these applies:

- The instance runs on a Mac or a server at home or in an office, and you don't want to open a port on the router.
- The instance runs on a private server that has no public web address, or shouldn't have one.
- You want to open the instance from a laptop and a phone, wherever you are.

Use a public address instead when:

- Some of the people who open the instance can't join your tailnet, for example because their company manages their devices.
- Another service must send webhooks to the instance. The next section lists them.

For a public address, [put a reverse proxy or Cloudflare Tunnel in front of the instance](/guides/expose-an-instance/). usine has the same sign-in in both cases.

## Connections that need a public address

usine opens most of its connections itself, so GitHub and your workers don't need its address. Only webhook deliveries come from outside:

| Connection | Opened by | Works with Tailscale only |
| --- | --- | --- |
| Issues and pull requests on GitHub, read every 60 seconds by default | usine | Yes |
| GitHub webhook hints with `mode: deliveries` | usine | Yes |
| GitHub webhook hints with `mode: endpoint`, at `/webhooks/github` | GitHub | No |
| Sentry issues, read every 5 minutes by default with the [Sentry plugin](/reference/configuration/plugins/#sentry) | usine | Yes |
| Sentry webhook, at `/webhooks/sentry` | Sentry | No |
| Webhook of another plugin, at `/webhooks/<plugin>` | The plugin's service | No, unless the service is in the tailnet |
| Agents on local, SSH, or Cloudflare workers | usine | Yes |
| Sign-in with a GitHub App | Your browser | Yes, if the browser's device is in the tailnet |
| Web UI, desktop app, and `usine` commands with an instance URL | Your device | Yes, if the device is in the tailnet |

Webhooks only make usine read sooner. Without them, a labeled issue starts a run within about a minute.

### Faster GitHub reads without a public address

With a GitHub App, usine can read the App's list of webhook deliveries about every ten seconds. GitHub then doesn't need to open the instance. Turn this on from the instance folder:

1. Export the configuration:

   ```sh
   cd ~/factory
   usine config export config
   ```

2. In `config/usine.yaml`, replace the line `plugins: {}` with these lines. If `plugins` already has entries, keep them and add `github` beside them:

   ```yaml title="config/usine.yaml"
   plugins:
     github:
       webhooks:
         mode: deliveries
   ```

3. Import the folder:

   ```sh
   usine config import config
   ```

The webhook of the App must be active in the App's settings on GitHub, but its URL doesn't have to work. An App that setup created is ready. With [your own GitHub login](/guides/use-your-github-login/) instead of an App, usine has no webhook hints.

## Prerequisites

- A running instance with setup completed, such as from the [quickstart](/get-started/quickstart/) or the [Mac mini tutorial](/deployment/mac-mini-factory/)
- A Tailscale account, and permission to change the settings of the tailnet
- Shell access to the machine that runs usine

The examples use the address `mini.example-tailnet.ts.net` and the instance folder `~/factory`.

## Prepare the tailnet

1. [Install Tailscale](https://tailscale.com/download) on the machine that runs usine, and sign in. On a Mac, also install the [command-line tool](https://tailscale.com/docs/reference/tailscale-cli) from the settings of the app.
2. Check the name of the machine in the Tailscale admin console, and change it there if you need to. The name becomes part of the address. [Tailscale publishes the names of machines with HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) in a public ledger, so leave out anything confidential.
3. On the **DNS** page of the admin console, turn on MagicDNS, then select **Enable HTTPS** under **HTTPS Certificates**.
4. On the **Machines** page, open the menu of the machine and select **Disable Key Expiry**. Otherwise its key expires, [by default after 180 days](https://tailscale.com/kb/1028/key-expiry), and the address stops working until you sign in to Tailscale on the machine again.
5. Install Tailscale on each device that opens the instance, and sign in to the same tailnet.

## Publish the instance

1. On the machine that runs usine, start the HTTPS proxy. On Linux, put `sudo` before the command:

   ```sh
   tailscale serve --bg http://127.0.0.1:7331
   ```

   ```text
   Available within your tailnet:

   https://mini.example-tailnet.ts.net/
   |-- proxy http://127.0.0.1:7331

   Serve started and running in the background.
   To disable the proxy, run: tailscale serve --https=443 off
   ```

   With `--bg`, the proxy also [starts again after a restart](https://tailscale.com/docs/reference/tailscale-cli/serve) of the machine.

2. Set this address as the public address of the instance, without the last slash, and restart usine:

   ```sh
   cd ~/factory
   echo 'USINE_ORIGIN=https://mini.example-tailnet.ts.net' >> .env
   usine restart
   ```

   usine puts this address in sign-in links. It refuses sign-ins and changes from a web UI that you opened at another address. If `.env` already has the variable, change its value instead.

3. If usine acts as a GitHub App, set the callback URL of the App to `https://mini.example-tailnet.ts.net/api/auth/callback` in its settings on GitHub. GitHub never opens this address. It sends your browser there after you sign in.

4. From another device in the tailnet, check the address:

   ```sh
   curl -i https://mini.example-tailnet.ts.net/api/auth/session
   ```

   The first line has the status `401`: usine answers, and asks for a sign-in. On a device outside the tailnet, the same command can't connect.

If several people sign in, also tell usine to trust the proxy, so that it limits sign-in attempts for each device and not for all of them together. Run `EDITOR=vi usine config edit settings instance`, set these values, and run `usine restart`:

```yaml
auth:
  trusted_proxies: [127.0.0.1/32, ::1/128]
```

## Sign in from your devices

The browser and the desktop app use the same address, `https://mini.example-tailnet.ts.net`. How you sign in depends on the [GitHub identity](/reference/configuration/settings/#github-identity) of the instance:

- **With a GitHub App**, open the address and select **Continue with GitHub**. To let other people in, add them under **Instance > Members**. See [Grant member access](/guides/manage-members/).
- **With your own GitHub login**, only you can sign in, with a one-time link. Run this command in the instance folder, for example over SSH:

  ```sh
  usine sign-in-link
  ```

  ```text
  https://mini.example-tailnet.ts.net/sign-in#link=…
  ```

  Open the link within ten minutes on a device in the tailnet. To sign in on a phone, send the link to yourself over a private channel. Each link works once.

In the desktop app, enter the address as **Origin URL** under **Connect to a remote instance**, then select **Sign in in browser**. See [Sign in to a remote instance](/guides/use-the-desktop-app/#sign-in-to-a-remote-instance).

## Workers over the tailnet

An SSH worker can also be in the tailnet, such as a Linux machine in another room that has no public address. usine connects to it over SSH and needs nothing else from Tailscale.

Two rules apply before you add one. An instance with SSH workers needs a [GitHub App](/guides/run-usine-locally/#use-a-github-app), and all workers of an instance have the same kind, so SSH workers replace the local worker.

1. Install Tailscale on the worker, and prepare the machine as in [Add an SSH worker](/guides/add-an-ssh-worker/).
2. As the user that runs usine, connect once to check the host key and save it:

   ```sh
   ssh -i ~/.ssh/usine_worker usine@build-box.example-tailnet.ts.net true
   ```

3. Write the definition of the worker, with its name in the tailnet:

   ```yaml
   name: build-box
   kind: ssh
   destination: usine@build-box.example-tailnet.ts.net
   identity_file: ~/.ssh/usine_worker
   root: /home/usine/.usine
   max_concurrent_attempts: 1
   ```

4. Export the configuration, and stop usine:

   ```sh
   cd ~/factory
   usine config export config
   usine stop
   ```

5. In `config/usine.yaml`, replace the entries under `workers` with the definition from step 3.
6. Import the configuration, and start usine again:

   ```sh
   usine config import config
   usine up --detach
   ```

7. Open **Instance > Workers**, and check that the preflight of `build-box` passes.

If the worker gets its credentials from a gateway, set `tailnet.gateway_address` to the gateway's Tailscale address. [Home worker on a Mac](/guides/add-an-ssh-worker/#home-worker-on-a-mac) has a complete example with the firewall rules. Boat and boxd machines can [join the tailnet by themselves](/guides/connect-boat-to-a-gateway/) to use a gateway.

## Limits of Tailscale

- **Sign-in**: a device in the tailnet can open the sign-in page, but nobody gets into usine without a sign-in and a [role](/reference/access/).
- **Agents on a local worker**: they run on a machine in your tailnet, so the commands that they start can open the other devices that this machine can open. Limit the machine with your tailnet's [access controls](https://tailscale.com/docs/features/access-control).
- **Access between devices**: the same access controls decide who can open the instance. Allow TCP port 443 for the web UI and the apps, and port 22 for SSH.
- **Links on GitHub**: a link from GitHub to a run, such as **Details** on a check run, opens only on a device in the tailnet.
- **Availability**: Tailscale doesn't keep the machine awake, start usine after a restart, or back up its data. See [Keep the orchestrator running](/guides/keep-the-orchestrator-running/) and [Back up instance state](/guides/back-up-instance-state/).

## Stop publishing

1. Remove the proxy:

   ```sh
   tailscale serve --https=443 off
   ```

2. Remove `USINE_ORIGIN` from `.env`, or set it to the new address, and run `usine restart`.
