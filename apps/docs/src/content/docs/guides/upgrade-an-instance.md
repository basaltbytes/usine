---
title: Upgrade an instance
description: Upgrade a managed server, a global installation without a service manager, or a project-local package installation.
---

Install a selected usine release and verify the restarted instance.

## Prerequisites

Access to the instance machine, a recoverable backup, and one of these installations: a global installation managed by systemd or launchd with the upgrade helper, a global installation that no service manager runs, or an instance-local registry pin. For a global installation without a service manager, see [Upgrade a global installation without a service manager](#upgrade-a-global-installation-without-a-service-manager). A checkout installation must be pulled and built separately.

Complete GitHub App setup before requesting a managed upgrade. During setup, the server refuses upgrade requests with a message that setup must finish first.

An instance with a gateway upgrades the gateway first; see [Upgrade the gateway](/guides/configure-a-gateway/#upgrade-the-gateway).

## Procedure

1. From the instance folder, inspect the running and available versions:

   ```sh
   usine upgrade --check
   ```

2. For a managed global server, choose **Configuration > Settings** and set upgrade channel `latest` or `next` and mode `propose`, `automatic`, or `off`. Proposed upgrades appear there. Automatic upgrades wait for admitted attempts to finish.
3. Request the upgrade:

   ```sh
   usine upgrade
   ```

   Use `usine upgrade <version>` to select a release. `--force` requests immediate restart and reattachment. Local pin upgrades refuse running attempts unless forced; global managed upgrades wait for idle by default.
4. For systemd, inspect **Settings** and `journalctl -u usine-upgrade.service -f` for the final outcome. For launchd, inspect **Settings** and `.usine/upgrade/helper.log`. For local pins, inspect the command output and `.usine/usine.log`.

## Check the result

`usine status` reports the selected version, and the authenticated UI loads. The managed helper verifies `/api/version` and waits up to 180 seconds for `/api/ready` after recovery. Failed managed installation or readiness restores the prior package and database backup; inspect its recorded failure before retrying.

If the service stops during its health check, the recorded failure includes the service state and exit status or signal. A failed service start reports the start command's exit status. The helper reports a readiness timeout only when the service keeps running until the readiness deadline passes.

Managed upgrades check that required packages resolve before draining. Before it backs up the stores and stops the server, the helper downloads the target version and its dependencies into the npm cache. When the registry answers `E404` or `ETARGET`, it retries the download up to three times, 60 seconds apart, while the server keeps running. If the download fails, the helper records a failed upgrade and leaves the server and packages unchanged. After the stop, the helper installs from the npm cache. The helper backs up the runtime database before changing packages and requires free space on both the backup and instance filesystems equal to at least twice the database and WAL file sizes, so rollback can stage database copies locally even with external backups. If space is insufficient, it records a failed upgrade with the folder to clean and leaves the server and packages unchanged. Instance-local upgrades back up stores, change package pins, install dependencies, commit the pin change, and restart. A failed local installation restores manifests and lockfiles; follow the CLI’s recovery instructions if startup fails.

Startup applies runtime database migrations before readiness. The transcript migration builds an index over stored envelope tags and backfills session usage and billing-pool limits. This requires a one-time pass over historical transcripts and adds disk space for the index and summary tables. It preserves conversations and reported usage. Allow startup to finish within the managed helper's readiness window.

## Upgrade a global installation without a service manager

When you run `usine up` in a terminal, as in [Run usine locally](/guides/run-usine-locally/) and [Run usine on Windows](/guides/run-usine-on-windows/), no service manager runs the instance, so managed upgrades aren't available. **Configuration > Settings** says that app upgrades require a global npm install managed by systemd or launchd. Upgrade the package yourself:

1. From the instance folder, back up the runtime database to a new file in an existing directory:

   ```sh
   usine backup ~/usine-backups/before-upgrade.sqlite
   ```

2. Stop the instance. `usine stop` waits for running attempts to finish, up to its timeout:

   ```sh
   usine stop
   ```

3. Install the release:

   ```sh
   npm install --global @usine/server@<version>
   ```

4. Start the instance again from the instance folder:

   ```sh
   usine up
   ```

5. In a second terminal, from the instance folder, check the version:

   ```sh
   usine status
   ```

   `usine status` reports the new version. To roll back, install the previous version the same way. If startup applied migrations, see [Restore instance state](/guides/restore-instance-state/).

## Upgrade from a version with a Pi parent session

usine doesn't read `.usine/durable.sqlite`, where versions with a Pi parent session kept the parent's tasks. Upgrades, `usine backup`, and rollbacks leave the file as it is. After the upgrade succeeds, and once you don't need to roll back to such a version, you can delete it with its `-wal` and `-shm` files.

An upgrade that waits for idle leaves no open attempt. After a forced upgrade, an open attempt that a Pi parent session ran isn't reattached:

- Startup salvages its checkout, and its run fails it as an infrastructure failure.
- The run's next attempt starts on the event-driven coordinator from the salvage. The failed attempt counts toward the run's automatic attempts.
- A report that the parent finished just before the upgrade is dropped. The work in the checkout is kept.
- Queued operator input, holds, and pauses of that attempt aren't carried over. Send a message again if it still applies.

## Managed upgrade backups

The helper creates private `backup.XXXXXXXX` directories under `.usine/upgrade/` in the instance folder. After a successful upgrade, it keeps the newest three backups, always including the current upgrade backup, and removes older ones. Failed upgrades and rollbacks retain all backups. The helper output reports backup paths and cleanup failures. After a download, backup, or space-check failure, the server resumes attempt admission within a few seconds and **Settings** shows the recorded failure. Fix the recorded cause before you request the upgrade again. Automatic mode doesn't retry the failed version, but it requests the next newer version.

On macOS, set the variables below in the upgrade LaunchAgent's `EnvironmentVariables` dictionary and reload that job while idle, as described in [macOS hosting](/guides/host-usine-on-macos/).

On Linux, to store backups outside the instance folder or change the retention count, run `sudo systemctl edit usine-upgrade.service` and add a drop-in:

```ini
[Service]
Environment="USINE_UPGRADE_BACKUP_DIR=/var/backups/usine/factory"
Environment="USINE_UPGRADE_BACKUP_KEEP=3"
Environment="USINE_UPGRADE_BACKUP_HOOK=/usr/local/bin/archive-usine-backup"
```

Use an absolute directory dedicated to this instance. The helper service user must be able to create and write the directory. `USINE_UPGRADE_BACKUP_KEEP` accepts integers from 1 to 999999999. Optionally set `USINE_UPGRADE_BACKUP_HOOK` to the absolute path of an executable to archive each backup off-host after the upgraded server becomes ready; the helper invokes it with the backup directory path, previous version, and target version, times it out after 15 minutes, and logs hook failures without rolling back the healthy upgrade. These variables belong to the helper service environment; adding them to the instance’s `.env` does not configure the helper. Run `sudo systemctl daemon-reload` after saving the drop-in. The next upgrade uses the new values.

Changing the backup directory leaves backups in the previous directory available for manual removal. Keep any backups you need for longer-term recovery in separate storage.

[CLI upgrade reference](/reference/cli/#usine-upgrade) describes flags and installation requirements.
