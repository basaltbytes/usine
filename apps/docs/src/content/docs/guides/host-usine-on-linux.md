---
title: Host usine on a Linux server
description: Run an instance on any Linux server with systemd, HTTPS, managed upgrades, and backups.
---

Run an always-on instance on a VPS or Linux server. This setup runs one instance per server using a global npm installation owned by the `usine` user, managed by systemd at boot.

## Prerequisites

- A Linux machine with systemd, cgroup v2, SSH access, administrator privileges, and persistent storage
- Node.js 22.22 or later and npm installed system-wide (`node` and `npm` in `/usr/local/bin` or `/usr/bin`)
- Git, Bash, curl, `timeout`, `flock`, and polkit (on Debian or Ubuntu: `coreutils`, `util-linux`, and `polkitd`)
- A GitHub account that can create and install a GitHub App
- A domain with a reverse proxy, or a Tailscale tailnet with MagicDNS and HTTPS enabled (keep port 7331 bound to loopback)

On an instance without a local worker, the [supervisor](/reference/configuration/settings/#supervisor-placement) runs each turn in a read-only container on this server and needs Docker. On an instance with a local worker, the supervisor runs directly on the server with the harness's login and needs no container runtime. Use Docker rather than rootless Podman, because rootless Podman requires setuid helpers (`newuidmap` and `newgidmap`) that `NoNewPrivileges=yes` blocks.

## Procedure

1. As an administrator, create the service user and instance folder:

   ```sh
   sudo useradd --create-home --shell /bin/bash usine
   sudo usermod --append --groups systemd-journal usine
   sudo install -d -o usine -g usine -m 0700 /home/usine/factory
   sudo -iu usine
   ```

   During the beta, usine is published as pre-releases, under the `next` tag on npm. Inside that `usine` login shell, install `@usine/server` without root access:

   ```sh
   npm config set prefix /home/usine/.local
   npm install --global @usine/server@next
   /home/usine/.local/bin/usine --version
   exit
   ```

2. If you run the supervisor without a local worker, install Docker and add `usine` to the `docker` group. On Debian 13, the daemon and CLI are separate packages:

   ```sh
   sudo apt-get install docker.io docker-cli
   sudo usermod --append --groups docker usine
   ```

   Members of the `docker` group have root-equivalent control over the host, so dedicate this server to usine. If `usine.service` is already running, restart it after changing group membership. Skip this step if you do not run the supervisor sandbox.

3. As an administrator, create `/etc/systemd/system/usine.service`:

   ```ini
   [Unit]
   Description=usine orchestrator
   Wants=network-online.target
   After=network-online.target docker.service
   ConditionPathIsDirectory=/home/usine/factory

   [Service]
   Type=exec
   User=usine
   Group=usine
   WorkingDirectory=/home/usine/factory
   Environment=PATH=/home/usine/.local/bin:/usr/local/bin:/usr/bin:/bin
   ExecStart=/home/usine/.local/bin/usine up
   KillMode=mixed
   KillSignal=SIGTERM
   TimeoutStopSec=1h
   SuccessExitStatus=130
   Restart=on-failure
   RestartSec=10s
   NoNewPrivileges=yes

   [Install]
   WantedBy=multi-user.target
   ```

   With `After=docker.service`, when systemd starts both services, such as at boot, it starts usine after Docker's startup finishes. The line doesn't start Docker, and has no effect on a server without Docker.

   Keep `usine up` in the foreground so systemd tracks the main process, and use `KillMode=mixed` so usine can hand its running attempts over before remaining processes exit. systemd kills usine after `TimeoutStopSec`, so raise it before you use `usine stop --wait` or `usine restart --wait` while attempts run longer than an hour. Store service credentials in `/home/usine/factory/.env` (mode `0600`) instead of `EnvironmentFile=`; the server reads `.env` directly.

4. Create `/etc/systemd/system/usine-upgrade.service` for the upgrade helper:

   ```ini
   [Unit]
   Description=usine package upgrade and rollback
   After=network-online.target

   [Service]
   Type=exec
   User=usine
   Group=usine
   WorkingDirectory=/home/usine/factory
   Environment=PATH=/home/usine/.local/bin:/usr/local/bin:/usr/bin:/bin
   ExecStart=/bin/bash /home/usine/factory/.usine/upgrade/run.sh
   ExecStopPost=-/bin/bash /home/usine/factory/.usine/upgrade/recover.sh
   TimeoutStartSec=infinity
   TimeoutStopSec=5min
   NoNewPrivileges=yes
   ```

   Leave this unit disabled at boot. The orchestrator writes `run.sh` and `recover.sh`, and starts the unit on demand so package replacement and rollback continue while `usine.service` stops. If the helper is killed before it records a result, `ExecStopPost` starts `usine.service` again. When the helper was rolling back, `TimeoutStopSec` gives it time to stop the server and restore the database first.

5. Create `/etc/polkit-1/rules.d/50-usine.rules` so `usine` can manage only these two units:

   ```js
   polkit.addRule(function (action, subject) {
     if (
       action.id === "org.freedesktop.systemd1.manage-units" &&
       ["usine.service", "usine-upgrade.service"].indexOf(action.lookup("unit")) >= 0 &&
       subject.user === "usine" &&
       ["start", "stop", "restart"].indexOf(action.lookup("verb")) >= 0
     ) {
       return polkit.Result.YES;
     }
   });
   ```

   Reload systemd and start the orchestrator:

   ```sh
   sudo systemctl daemon-reload
   sudo systemctl enable --now usine.service
   sudo journalctl -u usine.service -n 80
   ```

6. From your workstation, forward the loopback port over SSH:

   ```sh
   ssh -N -L 7331:127.0.0.1:7331 your-user@server.example.com
   ```

   In a second SSH session on the server, generate a sign-in link as `usine`:

   ```sh
   sudo -iu usine
   cd /home/usine/factory
   /home/usine/.local/bin/usine sign-in-link
   ```

   Open the printed link on your workstation, complete GitHub App creation, installation, and first-admin sign-in, and select **Open usine**. See [Open the web UI](/guides/open-the-web-ui/) for daily access.

7. Configure [workers](/guides/workers/). If you use a local worker, install and authenticate its harnesses as `usine` and make sure the service's `PATH` includes them.
8. [Expose the instance over HTTPS](/guides/expose-an-instance/) using Caddy, another reverse proxy, or Tailscale Serve. Set `USINE_ORIGIN` in `/home/usine/factory/.env`, update the GitHub App callback URL, and restart the service after completing first-admin enrollment.
9. [Back up instance state](/guides/back-up-instance-state/) to another machine before relying on [managed upgrades](/guides/upgrade-an-instance/). Check available releases with `/home/usine/.local/bin/usine upgrade --check` as `usine`, and configure proposed or automatic upgrades in **Instance > Settings**.

## Check the result

Confirm that systemd reports the service as enabled and active, and check readiness on the server:

```sh
systemctl is-enabled usine.service
systemctl is-active usine.service
curl --fail http://127.0.0.1:7331/api/ready
```

`usine status` (run as `usine` in `/home/usine/factory`) should report `usine.service` as managed with systemctl, and `/api/ready` should return `{"ok":true}`. Also verify that:

- Anonymous requests to `https://<your-domain>/api/auth/session` return HTTP 401.
- `journalctl -u usine.service` and `journalctl -u usine-upgrade.service` show no unexpected errors.
- Your backup includes every database file reported by `usine backup` and passes a test [restore](/guides/restore-instance-state/) into a separate folder.

For a server inside a Hetzner gateway's private network, see [Run the orchestrator in a Hetzner gateway network](/guides/run-the-orchestrator-on-a-server/).
