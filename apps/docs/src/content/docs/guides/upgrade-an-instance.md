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

1. Choose the npm channel for the instance.
   - For an instance-local pin, run `usine config edit settings instance` in the instance folder. Set `upgrade_channel` under `settings` to `latest` (the default) or `next`.
   - For a managed server, open **Instance > Settings** to select the channel (**Stable** for `latest`, or **Pre-release** for `next`) and mode (`propose`, `automatic`, or `off`). Proposed upgrades appear there, and automatic upgrades wait for active attempts to finish.
2. From the instance folder, check the running and available versions:

   ```sh
   usine upgrade --check
   ```

   On a managed server, the CLI checks npm independently. To refresh **Instance > Settings** and `GET /api/upgrade` before the next five-minute check, send `POST /api/upgrade/check` with [instance admin access](/reference/operator-api/#authentication) and no request body. The response includes the newest verified release in `available`, or `null` if there is no upgrade. The request never starts an installation, even in automatic mode.

   If a dependency is missing, the check returns HTTP 409 `usine.upgrade_refused` and the server keeps the last verified release. If upgrades are off or unsupported, the server skips the lookup and returns `available: null`.

   For an instance-local pin, check the channel in the output. If the pin is newer than the channel release, `usine upgrade` leaves the pin unchanged. To switch channels for one upgrade, pass `--channel latest` or `--channel next` to both commands. This can install an older release.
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

The desktop app, `usine sign-in`, and `usine provider` can use different releases from the instance if their API fingerprints match. If the API changes, update the older side. Older instances without a fingerprint require clients from the same release. See [Paths and versions](/reference/operator-api/#paths-and-versions).

If a browser tab shows **Version mismatch** after an upgrade, select **Reload** to load the new web UI.

`usine status`, `usine stop`, `usine restart`, and `usine upgrade` send no version header, so you can still manage the instance across an upgrade. They read the runs and the gateway variables from the views under `/api/views`, which an instance older than the CLI's release doesn't have. Against such an instance, `usine restart` and `usine upgrade` stop it without checking its running attempts and gateway variables, `usine stop` doesn't name the runs that its drain waits for, and `usine status` shows the runs as unknown. Each prints a line that starts with `The running usine is older than this CLI's release`.

## Upgrade an instance that declares plugins

When the instance's `package.json` pins `@usine/server`, `usine upgrade` checks the plugins that the instance declares under `plugins` before it installs anything. The plugins that ship with the server aren't checked.

For each declared plugin, the command reads the plugin's peer range on `@usine/plugin` from the package installed in the instance's `node_modules`. When the package isn't installed yet, it reads the range from the npm registry, at the version that `package.json` lists, or at `latest`. It compares each range with the `@usine/plugin` version that the target `@usine/server` release depends on.

- **During 0.x and 1.x**, a plugin must accept the release's `@usine/plugin` version. A release at 1.x serves no plugin for 0.x. If a declared plugin doesn't, `usine upgrade` changes nothing and names the plugin and the range it accepts. Update the plugin to a version that accepts the release, remove it from `plugins`, or upgrade to a release that it accepts.
- **From 2.0.0**, a release at major N also serves a plugin whose range accepts only N−1, through the adapter that ships in the server. `usine upgrade` goes ahead and says which plugins run through the adapter. A plugin for N−2 or older is refused like a plugin that doesn't accept the release during 0.x.

npm reports a plugin of the previous major as a peer conflict, because its range excludes the installed `@usine/plugin`. For each plugin that the adapter serves, `usine upgrade` writes an entry in the `overrides` of the instance's `package.json` that pins the plugin's `@usine/plugin` peer to the version that the release ships, then installs:

```json
{
  "overrides": {
    "example-plugin": { "@usine/plugin": "2.0.0" }
  }
}
```

npm then installs the plugin without `--legacy-peer-deps` or `--force`, and the server's plugin loader, which reads the plugin's own peer range, decides whether the plugin loads and through which adapter. `usine upgrade` removes an entry when the plugin's range accepts the release's `@usine/plugin` version, or when the instance doesn't declare the plugin. It leaves the other `overrides` entries as they are.

The command updates the entries each time it runs, also when `@usine/server` is already pinned to the target release. In that case, if an entry changes, it installs, commits `package.json` and the lockfile, and asks you to run `usine restart` when the instance is running. To add a plugin of the previous major to an instance, declare it under `plugins`, list its package in `package.json`, and run `usine upgrade`.

`usine upgrade --check` lists the plugins that run through the adapter and those that refuse the release.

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

An idle upgrade drains active work cleanly. The coordinator that runs an attempt has no Pi parent session: it keeps the attempt's progress in a journal in `.usine/runtime.sqlite` and restarts from it. After a forced upgrade, each open attempt with a journal reattaches to its checkout under the same attempt number, and its agent continues the saved conversation; see [Stop and restart](/guides/keep-the-orchestrator-running/#stop-and-restart).

An open attempt whose only record is in `.usine/durable.sqlite` has no journal. Startup salvages its checkout and retries from the salvage branch. Resend any queued operator messages if they still apply.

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
