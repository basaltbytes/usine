---
title: Upgrade an instance
description: Upgrade a managed server, a global installation without a service manager, or a project-local package installation.
---

Install a new usine release and verify the restarted instance.

## Prerequisites

- Shell access to the instance machine and a recoverable backup
- Completed GitHub App setup (the server refuses managed upgrades while in setup mode)
- One of these installation types: a global npm installation managed by systemd or launchd with the upgrade helper, an unmanaged global installation, or an instance-local package pin

If your instance uses a gateway, upgrade the gateway first; see [Upgrade the gateway](/guides/configure-a-gateway/#upgrade-the-gateway).

## Procedure

1. From the instance folder, check the running and available versions:

   ```sh
   usine upgrade --check
   ```

2. For a managed server, open **Instance > Settings** to select the upgrade channel (`latest` or `next`) and mode (`propose`, `automatic`, or `off`). Proposed upgrades appear there, and automatic upgrades wait for active attempts to finish.
3. Start the upgrade:

   ```sh
   usine upgrade
   ```

   Pass `usine upgrade <version>` to install a specific release, or `--force` to restart immediately and reattach active attempts instead of waiting for idle.
4. Monitor the outcome:
   - **systemd**: inspect **Instance > Settings** and `journalctl -u usine-upgrade.service -f`.
   - **launchd**: inspect **Instance > Settings** and `.usine/upgrade/helper.log`.
   - **Instance-local pin**: inspect command output and `.usine/usine.log`.

## Check the result

Confirm that `usine status` reports the target version and the web UI loads after sign-in.

During a managed upgrade, the helper downloads the target package into the npm cache, backs up `.usine/runtime.sqlite` (requiring free space equal to twice the database and WAL size on both the backup and instance filesystems), installs the new release, and waits up to 180 seconds for `/api/ready` and `/api/version`. If installation or readiness fails, the helper restores the prior package and database backup and records the failure in **Instance > Settings**. Fix the reported cause before retrying; automatic mode skips a failed version and tries the next newer release.

## Clients after an upgrade

Before v1 of the API, a client must have the release of its instance. A browser tab that stays open while the instance is upgraded shows a **Version mismatch** screen on its next request, which names both versions; select **Reload** to load the web UI of the new release. `usine status`, `usine stop`, `usine restart`, and `usine upgrade` keep working against the running instance after you install another release: they send no version, so the instance answers them, and they read only the fields that they need. `usine stop` and `usine restart` still check the running attempts and gateway variables of the instance before they stop it. `usine sign-in` and `usine provider` send their own release, so an instance of another release refuses them with `This app (<cli>) and this instance (usine <instance>) must have the same version.` until it runs the release that you installed. See [Paths and versions](/reference/operator-api/#paths-and-versions).

## Upgrade a global installation without a service manager

When you run `usine up` directly in a terminal (as in [Run usine locally](/guides/run-usine-locally/) and [Run usine on Windows](/guides/run-usine-on-windows/)), managed upgrades are unavailable. Upgrade manually:

1. Back up the runtime database from the instance folder:

   ```sh
   usine backup ~/usine-backups/before-upgrade.sqlite
   ```

2. Stop the instance so active attempts can finish:

   ```sh
   usine stop
   ```

3. Install the target release:

   ```sh
   npm install --global @usine/server@<version>
   ```

4. Restart the instance from the instance folder:

   ```sh
   usine up
   ```

5. Verify the version from a second terminal:

   ```sh
   usine status
   ```

To roll back, install the earlier version the same way. If startup applied database migrations, see [Restore instance state](/guides/restore-instance-state/).

## Upgrade from a version with a Pi parent session

usine does not read `.usine/durable.sqlite`. Upgrades, backups, and rollbacks leave the file untouched; once the upgrade succeeds and you don't plan to roll back, you can delete `.usine/durable.sqlite` along with its `-wal` and `-shm` files.

An idle upgrade drains active work cleanly. After a forced upgrade, any open attempt started under a Pi parent session cannot reattach: startup salvages its checkout, marks the attempt as an infrastructure failure, and retries on the event-driven coordinator from the salvage branch. Resend any queued operator messages if they still apply.

## Managed upgrade backups

The helper stores private `backup.XXXXXXXX` directories under `.usine/upgrade/`. After a successful upgrade, it keeps the three newest backups and removes older ones; failed upgrades and rollbacks keep every backup.

To change backup location, retention, or add an off-host archive hook on Linux, edit the helper unit with `sudo systemctl edit usine-upgrade.service`:

```ini
[Service]
Environment="USINE_UPGRADE_BACKUP_DIR=/var/backups/usine/factory"
Environment="USINE_UPGRADE_BACKUP_KEEP=3"
Environment="USINE_UPGRADE_BACKUP_HOOK=/usr/local/bin/archive-usine-backup"
```

Run `sudo systemctl daemon-reload` after saving. On macOS, set the same variables in the upgrade LaunchAgent's `EnvironmentVariables` dictionary and reload that job while idle (see [Host usine on a Mac](/guides/host-usine-on-macos/)).

- `USINE_UPGRADE_BACKUP_DIR`: dedicated absolute directory writable by the helper user.
- `USINE_UPGRADE_BACKUP_KEEP`: number of successful backups to retain (`1` or greater).
- `USINE_UPGRADE_BACKUP_HOOK`: executable called with `<backup-dir> <previous-version> <target-version>` after readiness succeeds (15-minute timeout; hook errors are logged without rolling back the upgrade).

These variables apply to the upgrade helper service, not the instance `.env`. See the [CLI upgrade reference](/reference/cli/#usine-upgrade) for flags and options.
