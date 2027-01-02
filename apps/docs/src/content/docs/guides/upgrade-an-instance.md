---
title: Upgrade an instance
description: Upgrade a managed server, a global installation without a service manager, or a project-local package installation.
---

Install a new usine release and verify the restarted instance.

## Prerequisites

- Shell access to the instance machine and a recoverable backup
- Completed setup (the server refuses managed upgrades while in setup mode)
- One of these installation types: a global npm installation managed by systemd or launchd with the upgrade helper, an unmanaged global installation, or an instance-local package pin

If your instance uses a gateway, upgrade the gateway first; see [Upgrade the gateway](/guides/configure-a-gateway/#upgrade-the-gateway).

## Procedure

In a folder that installs the server itself, such as one from `create-usine`, run each `usine <command>` on this page as `npm run usine -- <command>` or `pnpm usine <command>`.

1. Choose the npm channel for the instance. During the beta, choose `next`: with `latest`, `usine upgrade` doesn't install newer pre-releases.
   - For an instance-local pin, run `usine config edit settings instance` in the instance folder. Set `upgrade_channel` under `settings` to `latest` (the default) or `next`.
   - For a managed server, open **Instance > Settings** to select the channel (**Stable** for `latest`, or **Pre-release** for `next`) and mode (`propose`, `automatic`, or `off`). Proposed upgrades appear there, and automatic upgrades install as soon as a check finds one.
2. From the instance folder, check the running and available versions:

   ```sh
   usine upgrade --check
   ```

   On a managed server, the CLI checks npm independently. To check before the next five-minute check, select **Check** under **Server upgrades** in **Instance > Settings**, or send `POST /api/upgrade/check` with [instance admin access](/reference/operator-api/#authentication) and no request body. The response includes the newest verified release in `available`, or `null` if there is no upgrade. The request never starts an installation, even in automatic mode.

   If a dependency is missing, the check returns HTTP 409 `usine.upgrade_refused` and the server keeps the last verified release. If upgrades are off or unsupported, the server skips the lookup and returns `available: null`.

   For an instance-local pin, check the channel in the output. If the pin or the installed release is newer than the channel release, `usine upgrade` leaves the pin unchanged. To switch channels for one upgrade, pass `--channel latest` or `--channel next` to both commands.
3. Start the upgrade:

   ```sh
   usine upgrade
   ```

   usine starts no other attempt, and the instance restarts after a [short handover](#what-happens-to-running-attempts). Pass `usine upgrade <version>` to install a specific release. If the version or the `--channel` release is older than the installed one, `usine upgrade` changes nothing and exits with status 1, and `POST /api/upgrade` returns HTTP 409 `usine.upgrade_refused`. To go back, [restore a backup](/guides/restore-instance-state/). Pass `--wait` to upgrade only after every running attempt finishes.
4. Monitor the outcome:
   - **systemd**: inspect **Instance > Settings** and `journalctl -u usine-upgrade.service -f`.
   - **launchd**: inspect **Instance > Settings** and `.usine/upgrade/helper.log`.
   - **Instance-local pin**: inspect command output and `.usine/usine.log`.

## What happens to running attempts

A restart, a stop, and an upgrade hand the running attempts over to the next start:

1. usine starts no other attempt from the moment you ask.
2. It finishes the short phases of its attempts, for at most five minutes in total: preparing a checkout, collecting results, saving unfinished work, and applying labels. It doesn't wait for a running agent, but it does wait for the results of an agent that finishes during step 3.
3. It gives the supervisor up to two minutes to finish its turns. A turn that still runs is stopped, and continues by itself in the same conversation after the start. An action that a member approved runs once.
4. The server stops, and with it the command that each agent runs. The next start resumes each attempt in its checkout and session. When the worker of an attempt that resumes doesn't answer, the cleanup commands on that worker get 20 seconds in total, and the next start cleans up what is left. Requests to a gateway or to Cloudflare, and the rollback of a checkout that usine was still preparing, have their own limits and can delay the stop for longer.

An attempt that is still preparing after the five minutes, for example because it waits for a machine, ends with the restart, and its run starts another one, which shows **Started again after a restart**. The ended attempt doesn't count toward the run's [three automatic attempts](/guides/retry-a-run/).

While the server restarts, a run stays **Running** and shows **Reconnecting**. Afterward, its attempt shows **Resumed; the command in progress was stopped**.

**Instance > Settings** says what an upgrade does to the running attempts before you start it, and `GET /api/upgrade` lists each one with the reason. Wait for them with `--wait`, or with **Wait for running attempts**, when an attempt runs a command that you don't want to run again, such as a long test suite or a migration. The wait lasts as long as the longest attempt, and no other attempt starts until then.

## Install the first release with the handover

The server and the upgrade helper that run now perform the upgrade, so the first upgrade to a release with this handover still follows the earlier rules. Install that release once after the running attempts finish: select **Upgrade when idle** in **Instance > Settings**, or send `POST /api/upgrade` with `{"timing":"idle"}`. In automatic mode, the earlier release already waits for them.

## From 0.10 to 0.11

An instance that runs 0.10.0 keeps its projects, loops, agents, and run history. Before you start, read [Install the first release with the handover](#install-the-first-release-with-the-handover): 0.10.0 performs this upgrade, with its own rules.

In a folder that installs the server itself, 0.10.0 ignores `upgrade_channel`: to test a prerelease, pass `--channel next` to `usine upgrade`.

If you installed the instance folder with pnpm 12, upgrade it with these steps:

1. Allow the build scripts of the dependencies. Without this step, the upgrade stops with `ERR_PNPM_IGNORED_BUILDS`, restores the earlier pin, and leaves the instance stopped.

   ```sh
   pnpm approve-builds --all
   ```

2. Upgrade the instance:

   ```sh
   pnpm usine upgrade
   ```

3. Stop the instance and start it again. The upgrade code of 0.10.0 starts the old version again from pnpm's store, even though it reports success.

   ```sh
   pnpm usine stop
   pnpm usine up --detach
   ```

4. Check that the instance runs the new version:

   ```sh
   pnpm usine status
   ```

These steps also work on the day of a release. To create a new folder on that day, name the version: `pnpm create usine@<version>`. Without it, pnpm 12 skips versions published in the last 24 hours and installs an older one ([`minimumReleaseAge`](https://pnpm.io/settings/dependency-resolution#minimumreleaseage)).

After the upgrade, do the following where it applies:

- **Plugins in the instance's `package.json`**: they keep working, and you have nothing to do. An upgrade keeps their versions. To manage one with `usine plugin`, [move it](/guides/install-a-plugin/#move-a-plugin-out-of-packagejson).
- **Codex CLI**: on a local worker, or on an SSH worker without a container runtime, you have nothing to do: usine accepts `0.164.0` or later, which includes the `0.172.0` that 0.10.0 uses. If you set your own `container.image`, rebuild it with `0.177.1` after the upgrade, then select **Run preflight** on the worker. An image must have `0.177.1` or `0.164.0`: with `0.172.0`, the worker takes no attempts while an agent that uses Codex can run on it. For Cloudflare workers, [redeploy the Worker](/guides/cloudflare-sandboxes/#check-the-result) for the same reason.
- **Server on macOS**: set `ExitTimeOut` to `420` in the LaunchAgent of the server, so that launchd doesn't kill it during the handover. See [Host usine on a Mac](/guides/host-usine-on-macos/).
- **Upgrade helper on Linux**: add `ExecStopPost` to `usine-upgrade.service`. See [Start the server again after a killed helper](#start-the-server-again-after-a-killed-helper).
- **Scripts that pass `--force`**: remove the flag from `usine stop`, `usine restart`, and `usine upgrade`, which refuse it. Without a flag, each command [hands the running attempts over](#what-happens-to-running-attempts) to the next start. To let the running attempts finish first, pass `--wait`, also to a plain `usine stop`, which waits for them in 0.10.0. Without `--wait`, a command whose `--timeout` passes kills the server, and the next start resumes its attempts.
- **Automatic upgrades**: with `upgrade_mode: automatic`, usine installs a release as soon as a check finds it, and doesn't wait for the running attempts. To choose the moment yourself, set `upgrade_mode` to `propose`.
- **Exported configuration folders**: `usine config import` refuses a folder that 0.10.0 exported, because these keys moved. The upgrade moves them in the instance's stored configuration, so run `usine config export <folder>` again, or edit `usine.yaml` and the agent files:

  | 0.10 | 0.11 |
  | --- | --- |
  | `settings.poll_interval` | `plugins.github.poll_interval` for GitHub, and `settings.ci_poll_interval` for CI |
  | `webhooks` | `plugins.github.webhooks` |
  | `effort: high` in an agent file, its `decision`, and `settings.supervisor` | `options: { effort: high }`; see [Options](/reference/configuration/agents/#options) |

  With `mode: endpoint`, also set `plugins.github.secrets.webhook_secret` to `USINE_GITHUB_WEBHOOK_SECRET`. See [Moved keys](/reference/configuration/plugins/#moved-keys). In loops, `on: issue` and `on: pr` are now `on: github.issue` and `on: github.pr`. usine still reads the earlier names, and exports the new ones.
- **SSH workers that set `container.tmpfs_size_mib`**: the key now sets the size of `/dev/shm`, unless `container.shm_size_mib` is set. The `/tmp` of an attempt is on the worker's disk, under the worker's `root`, without a size limit. The filesystem of `root` must let programs run: preflight fails when it's mounted with `noexec`.
- **API clients**: update the clients that read these fields:

  | 0.10 | 0.11 |
  | --- | --- |
  | Error body `{ error, message }` | `{ code, data, message }`; see [Errors](/reference/operator-api/#errors) |
  | A run's `state`, such as `"Running"` | `state._tag` |
  | A run's `canApprove`, `canRetry`, `canResolveFailure`, `canApplyCiLabels`, `canCancel`, and `canRunAgain` | `can.approve.allowed`, `can.retry.allowed`, and so on; see [What you can do](/reference/operator-api/#what-you-can-do-can) |
  | A run's `approvalReason` | `approvalDecision` |
  | `effort` beside a `harness` and `model`, such as in a run's `agentBrain` or an attempt's `brain` | The entry of `options` with the ID `effort`; see [Brains](/reference/operator-api/#brains) |
  | The `X-Usine-View` header | Ignored. For a transcript, read `GET /api/runs/:runId/transcript`. For the data of a web UI page, read the [views](/reference/operator-api/#views), whose shape can change in any release. |

The first start also replaces some [reasoning efforts](/reference/configuration/agents/#reasoning-effort) in agents, their `decision` settings, and `settings.supervisor` with the value that 0.10.0 sent to the harness: `minimal` becomes `low` for Claude Code, and `off` becomes `none` for Codex and OpenCode. Then it moves each `effort` under `options`, where 0.11 reads it. You have nothing to do for the stored configuration, and each change is a revision in the configuration history.

To go back to 0.10.0 after the upgrade, stop the instance, [restore the database backup](/guides/restore-instance-state/) from before the upgrade, and install `@usine/server@0.10.0`. Start the instance only after you install 0.10.0, because the new version upgrades the restored database again. `usine upgrade 0.10.0` refuses to go back. On the upgraded database, 0.10.0 doesn't start: it stops with a message that begins with `Configuration store error: could not upgrade stored values`, or with `Configuration store error: could not read configuration` after a configuration import on the new version. The backup is in `.usine/upgrade/` for a [managed upgrade](#managed-upgrade-backups) and in `.usine/backups/` for an instance-local pin. For a global installation without a service manager, it's the file that you wrote with `usine backup`, or else the one that `usine up` named when it first started the new version, in the line `Backed up the runtime store to <path>` or `The runtime store is already backed up to <path>`. 0.10.0 accepts only Codex `0.172.0` or `0.164.0` on every worker: install `0.172.0` again wherever you changed the version, including your own `container.image` and the Cloudflare Worker's image.

## Check the result

Confirm that `usine status` reports the target version and the web UI loads after sign-in.

During a managed upgrade, the helper downloads the target package into the npm cache and backs up `.usine/runtime.sqlite` to check that a backup works (requiring free space equal to twice the database and WAL size on both the backup and instance filesystems). It then stops the server, copies the database again, installs the new release, and waits up to 180 seconds for `/api/ready` and `/api/version`. Until the helper records the upgrade as good, the new server touches no attempt. If installation or readiness fails, the helper restores the prior package and the last copy, so the prior server finds the attempts as it left them, and records the failure in **Instance > Settings**. If the helper can't stop the server, it starts the prior version again and changes no package. The helper saves which backup a rollback restores before it installs the new release; if it can't, it starts the prior version again and changes no package. If a rollback can't use that file, the helper stops the server, doesn't reinstall the prior version, and records the steps to recover. Fix the reported cause before retrying; automatic mode skips a failed version and tries the next newer release.

If the helper itself is killed before it records a result, what runs next depends on when that happened:

- **Before the new release is installed**: on systemd, the helper's unit starts the prior server again, and its attempts resume.
- **After the new release is installed**: the new server answers but starts no attempt, and a crash of the server doesn't change that. On systemd, the helper's unit starts the server if it was stopped. Check the output of the helper's service, then restart usine to run the version that is installed.
- **During a rollback**: on systemd, the helper's unit stops the new server if it still runs, finishes restoring the last copy of the database, and then starts the version that is installed. If it can't confirm the stop or can't restore the copy, it starts nothing, and records the folder of the backup. A new server that still runs then starts no attempt, also after a crash, until you restart it. Stop the server, reinstall the prior version, [restore that backup](/guides/restore-instance-state/), and start the server.

If the helper can't save its result, for example on a full disk, **Instance > Settings** doesn't show the reason or the steps to recover. Find them in the output of the helper's service: `journalctl -u usine-upgrade.service` on systemd, or `.usine/upgrade/helper.log` on macOS. A server that the helper left stopped after a failed rollback stays stopped in that case too.

The systemd unit recovers from a killed helper with `ExecStopPost`. If your `usine-upgrade.service` doesn't have that line, [add it](#start-the-server-again-after-a-killed-helper). On macOS, and on systemd without that line, a server that the helper stopped stays stopped until you start it.

The recovery waits up to 30 seconds for the remaining processes of the killed helper. If one still runs after that, the recovery does nothing, and the output of the helper's service has a line that ends with `action=none reason=lock-held`. In that case, wait until the helper's processes are gone, then run the recovery again as the service's user: `bash /home/usine/factory/.usine/upgrade/recover.sh`, with your instance folder. Don't start `usine-upgrade.service` for this: it begins a new upgrade and drops an unfinished restore.

## Start the server again after a killed helper

The unit in [Host usine on a Linux server](/guides/host-usine-on-linux/) starts `usine.service` again when the upgrade helper is killed. To add this to a `usine-upgrade.service` that you installed earlier, run `sudo systemctl edit usine-upgrade.service` while no upgrade is active, and replace `/home/usine/factory` with your instance folder:

```ini
[Service]
ExecStopPost=-/bin/bash /home/usine/factory/.usine/upgrade/recover.sh
TimeoutStopSec=5min
```

Run `sudo systemctl daemon-reload` after saving. The running server writes `recover.sh` when it starts an upgrade, so this protects the upgrades that a server with this feature starts. After an upgrade that recorded its result, `recover.sh` does nothing.

## Clients after an upgrade

The desktop app, `usine sign-in`, and `usine provider` can use different releases from the instance if their API fingerprints match. If the API changes, update the older side. Older instances without a fingerprint require clients from the same release. See [Paths and versions](/reference/operator-api/#paths-and-versions).

If a browser tab shows **Version mismatch** after an upgrade, select **Reload** to load the new web UI.

`usine status`, `usine stop`, `usine restart`, and `usine upgrade` send no version header, so you can still manage the instance across an upgrade. They read the runs and the gateway variables from the views under `/api/views`, which an instance older than the CLI's release doesn't have. Against such an instance, `usine restart` and `usine upgrade` stop it without checking its gateway variables, no command names its running attempts, and `usine status` shows the runs as unknown. Each prints a line that starts with `The running usine is older than this CLI's release`.

## Upgrade an instance that declares plugins

When the instance's `package.json` pins `@usine/server`, `usine upgrade` checks the plugins that the instance declares under `plugins` before it installs anything. The plugins that ship with the server aren't checked.

For each declared plugin, the command reads the plugin's peer range on `@usine/plugin` from the installed package, in the `plugins` folder or in the instance's `node_modules`. When the package isn't installed, it reads the range from the npm registry, at the version that `plugins/package.json` lists. For a plugin that isn't there, it takes the version in the instance's `package.json`, or `latest`. A plugin from GitHub must be installed: when its package is missing, `usine upgrade` changes nothing and names the `usine plugin add` command that installs it. It compares each range with the `@usine/plugin` version that the target `@usine/server` release depends on.

- **During 0.x and 1.x**, a plugin must accept the release's `@usine/plugin` version. A release at 1.x serves no plugin for 0.x. If a declared plugin doesn't, `usine upgrade` changes nothing and names the plugin and the range it accepts. Update the plugin with `usine plugin add` to a version that accepts the release, remove it with `usine plugin remove`, or upgrade to a release that it accepts.
- **From 2.0.0**, a release at major N also serves a plugin whose range accepts only N−1, through the adapter that ships in the server. `usine upgrade` goes ahead and says which plugins run through the adapter. A plugin for N−2 or older is refused like a plugin that doesn't accept the release during 0.x.

An upgrade keeps the version of each plugin. To update a plugin, see [Update or remove a plugin](/guides/install-a-plugin/#update-or-remove-a-plugin).

`usine upgrade --check` lists the plugins that run through the adapter and those that refuse the release.

The rest of this section applies only to plugins that the instance's own `package.json` lists.

npm reports a plugin of the previous major as a peer conflict, because its range excludes the installed `@usine/plugin`. For each plugin that the adapter serves, `usine upgrade` writes an entry in the `overrides` of the instance's `package.json` that pins the plugin's `@usine/plugin` peer to the version that the release ships, then installs:

```json
{
  "overrides": {
    "example-plugin": { "@usine/plugin": "2.0.0" }
  }
}
```

npm then installs the plugin without `--legacy-peer-deps` or `--force`, and the server's plugin loader, which reads the plugin's own peer range, decides whether the plugin loads and through which adapter. `usine upgrade` removes an entry when the plugin's range accepts the release's `@usine/plugin` version, or when the instance doesn't declare the plugin. It leaves the other `overrides` entries as they are.

The command updates the entries each time it runs, also when `@usine/server` is already pinned to the target release. In that case, if an entry changes, it installs, commits `package.json`, the lockfile, and `pnpm-workspace.yaml` if the install changed it, and asks you to run `usine restart` when the instance is running.

## Upgrade a global installation without a service manager

When you run `usine up` directly in a terminal (as in [Run usine locally](/guides/run-usine-locally/) and [Run usine on Windows](/guides/run-usine-on-windows/)), managed upgrades are unavailable. Upgrade manually:

1. Optional: back up the runtime database to a place of your choice, from the instance folder. If the new release migrates the database, `usine up` first writes a backup to `.usine/backups/` by itself.

   ```sh
   usine backup ~/usine-backups/before-upgrade.sqlite
   ```

2. Stop the instance. Its running attempts resume when you start it again; to let them finish first, pass `--wait`:

   ```sh
   usine stop
   ```

3. Install the target release. During the beta, use `next` as the version to install the newest pre-release:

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

`usine up` prints `Backed up the runtime store to <path>` when it writes a backup, and keeps the two newest ones. If a backup with the same content already exists, it writes no other one and prints `The runtime store is already backed up to <path>`. After `usine restart` or `usine up --detach`, find the line in `.usine/usine.log`. If it can't write the backup, it stops and leaves the database as it was, so you can still start the earlier version.

To roll back, install the earlier version the same way. If startup applied database migrations, [restore](/guides/restore-instance-state/) a backup from before the upgrade first: the file that you wrote in step 1, or the one whose path `usine up` printed when it first started the new version.

## Upgrade from a version with a Pi parent session

usine does not read `.usine/durable.sqlite`. Upgrades, backups, and rollbacks leave the file untouched; once the upgrade succeeds and you don't plan to roll back, you can delete `.usine/durable.sqlite` along with its `-wal` and `-shm` files.

With `--wait`, active work finishes before the upgrade. Otherwise, each open attempt resumes after it. The coordinator that runs an attempt has no Pi parent session: it keeps the attempt's progress in a journal in `.usine/runtime.sqlite` and restarts from it. An open attempt with a journal reattaches to its checkout under the same attempt number, and its agent continues the saved conversation; see [Stop and restart](/guides/keep-the-orchestrator-running/#stop-and-restart).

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
- `USINE_UPGRADE_BACKUP_HOOK`: executable called with `<backup-dir> <previous-version> <target-version>` after the upgrade succeeds (15-minute timeout; hook errors are logged without rolling back the upgrade). It starts once the upgrade is recorded as good, which also lets the attempts resume. You can't start another upgrade until it ends.

These variables apply to the upgrade helper service, not the instance `.env`. See the [CLI upgrade reference](/reference/cli/#usine-upgrade) for flags and options.
