# @usine/server

Members who can post to the supervisor can upload files to `POST /api/conversations/:conversation/attachments`. Readers can retrieve them at `GET /api/conversations/:conversation/attachments/:attachment`. A message accepts up to eight files totaling 2 MiB before base64 encoding.

The server bundles `@usine/plugin-webhook`. Configure `plugins.webhook.endpoints` in `usine.yaml` and map bearer secrets through `plugins.webhook.secrets`. Only the server sends these POST requests.

The foreground CLI for a local [usine](https://github.com/basaltbytes/usine) factory: a thin Node adapter over `@usine/orchestrator`. The library does the polling, schedule triggers, durable execution, worker composition, and operator actions; this package serves their JSON and web surfaces. The [CLI reference](https://docs.usine.dev/reference/cli/) lists every command, flag, and variable, and [Operate runs](https://docs.usine.dev/guides/operate-runs/) covers day-to-day use.

`usine create-issue <project> <owner/repo> --title <title> --body <body> [--lane <lane>] [--origin <url>]` calls `POST /api/projects/:project/issues` and prints the GitHub URL. The command uses the running instance's admin token locally or `USINE_TOKEN` with `--origin`. Project operators can also ask the supervisor to call `createIssue` and review the issue before allowing it once.

The overview and desk API responses contain run and attempt summaries. A queued event behind another loop shows the blocking run and loop. A conflicting retry or run again returns HTTP 409 with `openRunId` and `openLoop`. Read run or task detail for prompts and result text. The board loads the saved task from run detail when **Run again** is clicked.

`GET /api/conversations/unread` returns the signed-in member’s unread conversation count. The web header can show the count without requesting the inbox list. `POST` and `DELETE /api/conversations/:conversation/archive` archive a conversation for the signed-in member and end the archive. A credential without a member gets HTTP 403 `access.denied`. The web UI restricts remote images to `https://github.com` and `https://avatars.githubusercontent.com`.

Saved harness session records include the home location and optional Codex `modelProvider` ID used to validate continuation. A moved home or changed provider ID refuses the resume before another turn starts.

The run reader matches GitHub changes to each attempt's worker identity, including exe.dev's integration bot. Board moves retain their operator attribution.

Create an instance folder and run its pinned installation:

```sh
npm create usine@latest my-factory
cd my-factory
npm run usine -- up
```

With pnpm, use `pnpm create usine my-factory`, then `pnpm usine up` from that folder. The first start saves an empty configuration revision and opens GitHub App setup. Commands below use `usine`; for the local installation, invoke them with `npm run usine --` or `pnpm usine`.

It prints `http://127.0.0.1:7331` and stays attached to the terminal. Every command reads `.env` in the instance folder for the variables that the environment doesn't set, as dotenv does, so keep tokens there to run the commands from any shell. `--port <port>` or `USINE_PORT` changes the port; if the port is taken, the CLI names the conflict and suggests the override. `--origin <url>` or `USINE_ORIGIN` names the URL at which a proxy, such as `tailscale serve`, publishes the UI; the operator API then accepts browser requests from pages there too. `--log-level <level>` or `USINE_LOG_LEVEL` sets the lowest level it logs, `info` by default; `debug` adds the lines that say why something was skipped. Each log line starts with its date and time in UTC. `usine --version` prints the `@usine/server` version that the instance pins. On macOS, `usine up` warns if the Mac can sleep, which drops the SSH connections to workers: run `caffeinate -s` while runs are open, or turn off sleep on AC power with `sudo pmset -c sleep 0`.

One `usine up` runs per instance folder. It holds `.usine/instance.lock` from startup until every store closes, writes its pid to `.usine/instance.pid`, and writes its pid, port, version, start time, and command line to `.usine/instance.json`. It removes both files when it exits. It reads the instance ID from `.usine/instance-id`, and writes a new UUID there at its first start; the ID labels its attempt containers on SSH workers, so that another instance with the same GitHub App doesn't remove them. A second `usine up` there names the running process and exits nonzero before opening a store. A stopping process keeps the folder until it exits.

`GET /api/version` returns HTTP 503 with `Retry-After: 1` until migrations are applied, configuration is loaded, and the admin token is written, then answers before worker preflight and checkout reconciliation. In setup mode, it answers once the setup routes are installed and the sign-in line is logged. `usine up --detach` and `usine restart` wait for it. `GET /api/ready` returns HTTP 503 with `Retry-After: 1` until the runtime routes are installed, then HTTP 200 with `{"ok":true}`. It doesn't wait for worker checks or attempt recovery, which run in the background. Both endpoints accept requests without credentials. Other routes return HTTP 503 during startup. The listener keeps the same socket when runtime routes become available. For each worker, recovery logs its attempt count, progress every 50 attempts, and completion at Info, including for a worker that answers only a later check.

The server starts whether or not its workers answer. Each startup check ends within 60 seconds, and a worker's attempts resume as soon as its own check, or a later one, passes. A worker whose check fails or doesn't answer in time takes no attempts. After the checks, `usine up` prints a line for each such worker, such as `Worker build is unavailable: The check didn't answer within 60 seconds.`, and **Needs attention** shows the worker and its preflight message. Checks retry after 1, 2, 5, and 10 minutes, then every 10 minutes; a passing check restores scheduling and clears the entry. A configuration revision that changes the worker's slot count checks it immediately. Configuration writes still refuse a revision whose preflight fails. Startup exits with an error if a database, GitHub App, or listen-address error prevents startup.

`GET /api/configuration/capabilities` returns registered harness IDs, the reasoning efforts that forms suggest, `harnessDetails` with each harness’s label and terminal resume metadata, and the `pools` that the operator routes read from `BillingPools` when they're built. The suggested efforts are a constant of the server (`SUGGESTED_EFFORTS` in `src/http.ts`), and an agent accepts any other text. The other values come from `@usine/agents/harness`: the server provides the harness catalog's pools.

## Run repositories

A run's work repository determines its checkout, token scope, and access checks. The triggering item can belong to a different repository. Startup migrates stored item projections, cycle budgets, schedule keys, and step outputs in `runtime.sqlite`.

## Manage the instance

When the runtime starts, the server installs one HTTP dispatcher for the requests it sends with `fetch`, such as GitHub's. It uses five-minute stream timeouts and respects `http_proxy`, `https_proxy`, `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY`, where the lowercase variables take precedence; Pi's global `httpProxy` setting fills unset `HTTP_PROXY` and `HTTPS_PROXY`. The SSH executor's gateway administration, gateway model, and machine provisioner requests use Node's HTTP client, which doesn't use the dispatcher, its proxy, or its timeouts. Restart the server after changing proxy settings.

```sh
usine up --detach   # start in the background, with the output in .usine/usine.log
usine status        # running or not, pid, address, version, uptime, open runs; exit 3 if stopped
usine stop          # send SIGTERM and wait for the handover; --wait waits for the running attempts first
usine restart       # stop, then start the recorded command line in the background
usine upgrade       # stop, back up, move the @usine/server pin, install, commit, and restart
```

`stop`, `restart`, and `upgrade` wait six minutes, or `--timeout` seconds, for each stop. They then send a second `SIGTERM`, which skips the rest of the handover, and `SIGKILL` if the process still runs a minute later, or after `--timeout` when that is shorter. With `--wait`, they first write the process's pid to `.usine/wait-for-attempts`, which tells the stopping server to wait for its running attempts; the wait has no limit by default, and a timeout leaves the server waiting. A later `usine stop` without `--wait` removes the file, and the server hands over at once. As the server exits, it leaves the runs whose attempts stay unfinished in `.usine/unfinished-attempts.json`, and `stop`, `restart`, and an upgrade of a package pin print them. A server that was killed or runs an older release leaves no count, and the command says so. A parent process that can't send signals, such as the desktop app on Windows, starts `usine up` with `USINE_STOP_REQUESTS=stdin` and writes a line `stop` to its standard input for each `SIGTERM`. For an instance that a service manager supervises, `usine upgrade` only requests the upgrade and prints no count. Each start, including `usine up --detach`, waits until the new process listens, which it does before startup recovery, and gives up only when the process writes no line to `.usine/usine.log` for `--timeout` seconds (120 by default). Without a readable `.usine/instance.json`, `restart` checks the pid in `.usine/instance.pid` on the port where it answers, stops it, and starts `usine up` as `usine up --detach` without flags would. `restart` and `upgrade` refuse when neither the shell nor `.env` sets a gateway's admin token variable, because the new process inherits the shell's environment and reads `.env`. `upgrade` applies to an instance that installs `@usine/server` from its own `package.json` pin; for a checkout, pull and build it, then run `usine restart`.

`usine up` records the systemd service whose cgroup it runs in, such as `usine.service`. If systemd reports the process as that service's main process, `stop`, `restart`, and `upgrade` stop it with `systemctl stop --no-block` and start it with `systemctl start`, so that systemd keeps managing it, and `status` names the service. A start whose service fails or waits to restart is stopped, so that it doesn't repeat.

On macOS, [install the two LaunchAgents](https://docs.usine.dev/guides/host-usine-on-macos/) and set `USINE_LAUNCHD_SERVICE=gui/<uid>/<label>` in the instance `.env`. The CLI verifies the job's PID with `launchctl print`; `stop` uses `bootout`, and `restart` reloads the plist and uses `kickstart`. `up --detach` starts that job with its plist arguments. The server logs to `.usine/usine.log`; the independent `<label>-upgrade` job logs to `.usine/upgrade/helper.log` and uses the shared package-install, health-check, backup, and rollback helper. Both jobs run as the login user and require Homebrew GNU coreutils, findutils, and flock on PATH. A login is required after reboot.

Without GitHub App credentials, `usine up` serves setup with idle pollers. Open its one-time sign-in link, or run `usine sign-in-link` from the instance folder. `/setup` creates the App through GitHub's manifest flow, saves its credentials with mode 0600, discovers its installation, and opens the repository picker after the first admin signs in. It resumes missing-key and missing-installation states and accepts restored credential JSON. Setup reads saved credentials live. After sign-in, its final action activates the runtime and waits for readiness before opening the repository picker. Existing environment overrides and manual credential files remain supported; restart after changing those outside setup.

## Rerun a workflow

Use `usine rerun-workflow acme/api 43098104121` in the running instance folder. Add `--failed` for failed jobs and their dependents. With `--origin <url>`, the command uses `USINE_TOKEN` and requires project `operate` access. The GitHub App needs the optional `actions: write` permission.

## Configuration commands

The first start imports `usine.yaml`, `agents/`, and `loops/` as revision 1, with the operator as actor and the message `Imported from the instance folder`. Invalid files prevent the import. Later starts read configuration only from `.usine/runtime.sqlite`. Keep `.env`, `.usine/github-app.json`, and the listen address in files or environment variables.

```sh
usine config export ./configuration
usine config import ./configuration --message "Update worker slots"
usine config edit agent developer
usine config log
usine config log agent developer
```

Importing an unchanged export prints `No configuration changes.` and saves no revision. Adding or removing a worker records only that worker; unchanged loops and other entities keep their existing history.

These commands work while `usine up` runs and while it is stopped. `edit` uses `$EDITOR` and refuses an edit if another revision was committed meanwhile. Entity kinds are `settings` (name `instance`), `worker`, `repository`, `label`, `loop`, `agent`, `binding`, and `plugin` (named after the plugin). Imports print the changed entities and save one revision, or report all validation problems without saving. A configuration with no differences saves no revision. Revisions apply live after worker preflight; restart-required changes remain stored until restart.

The [configuration revisions API](../../packages/orchestrator/README.md#configuration-revisions-api) reads history and accepts JSON or export-format entity edits. API writes check runtime compatibility before saving and apply accepted revisions without a reload. New loops created by API writes or CLI imports start paused; the initial migration preserves existing pause states. The server commits loop creation and its pause state in one SQLite transaction.

## Web UI

An empty instance folder starts with an empty configuration revision in the database. Setup creates no git repository or configuration skeleton. Existing bootstrap files still import when the configuration store is empty.

On startup and every 10 minutes during polling, usine checks issues that the board shows as open against GitHub. If GitHub reports a close or a newer update time, usine updates the card and reevaluates its loops.

Each project opens as a board of authored or proposed lanes; proposed lanes are read-only. To enable moves, edit the repository with `usine config edit repository <owner/name>` (see the [lane example](../../packages/config/README.md)). Moving an item to an authored label-backed lane swaps only the labels in that map and keeps other labels; polling then evaluates label-driven loops. Cards show the latest run and open its drawer. Retry controls describe the saved harness and model. The drawer flags a changed agent definition, and **Edit and retry** uses the current loaded definition even with the same task and agent name. `POST /api/runs/:id/cancel` returns 409 for failed and succeeded runs and preserves their outcomes; repeating it on a canceled run succeeds.

The UI can approve, retry, or cancel a run, pause or unpause a loop, page back through older transcript rows, and tail parent and first-level child activity.

Run conversations remember the reader's filter, opened disclosures, and reading position across drawer reopens and page refreshes. Bookmarks are per run and browser origin, and unread activity stays pending while a saved position is restored. See [Returning to a conversation](../web/README.md#returning-to-a-conversation) for retention and history-recovery limits. Adjacent completed tools are summarized by their recorded actions, such as files read or changed and recognized test or build commands; expand a group to see each tool and result.

Direct browser requests for UI routes serve the app shell, so refreshing or sharing a project or configuration URL works. Unknown `/api/*` routes, missing `/assets/*` files, and other file-like paths return 404.

`POST /api/cycle-budgets/reset` takes an ask identity, with the same origin guard and typed errors as other interventions, and returns `replayedCiFixEventIds`, the blocked CI fix events the reset replayed. A repeated answer returns an empty list. A stale ask returns 409, and setup mode rejects resets.

Cycle-budget attention entries identify the most recently blocked loop. A later refused event changes the entry's revision and raises it again after dismissal. Repeated sightings of the recorded events preserve dismissal, and later blocks keep the same ask identity for reset.

After `pnpm build`, reload the page to use the new web bundle; no restart is needed.

## Plugins

`usine up` loads the plugins in `src/plugins/` before it builds the runtime: the bundled `github` and `schedule` plugins from the server's own dependencies (`bundledPluginPackages`), and the plugins that the instance declares under `plugins`, read from the stored `plugin` entities, or from `usine.yaml` before the first import. `usine config` commands load them the same way, so that a save checks each plugin's entry. The loader resolves a declared plugin's package from the instance's `package.json` with `createRequire`, and refuses it, before any of its code runs, when the instance's `package.json` doesn't list it, it isn't installed, its peer range on `@usine/plugin` isn't one that the server serves (`compatibility`), or it would load a second copy of `effect`, `@usine/plugin`, or `@usine/github`. It then imports the package's default export, through the contract adapter that its range needs, and fails the plugin when its import throws, its manifest's name differs from its entry's, its `uses` and its `package.json` disagree about `@usine/github`, its entry's settings or secrets don't match its manifest, its manifest doesn't encode, or the registry's checks refuse it. Each plugin ends `Loaded`, `Refused`, or `Failed` in `LoadedPlugins`, and the server starts without the plugins that aren't loaded, each shown as a need. See the [plugins reference](https://docs.usine.dev/reference/configuration/plugins/).

A plugin runs in the server process with the server's authority. Install one only when you trust its author as much as usine.

## Webhook delivery hints

Set `webhooks.mode: deliveries` in the `github` plugin's entry with `usine config edit plugin github`, or add the entry with `usine config export` and `usine config import`, to check the GitHub App's delivery summaries about every 10 seconds. The App webhook must be active, but it does not need a reachable endpoint. The plugin persists its delivery cursor and uses hints to refresh registered repositories sooner; the normal poll remains active. **Configuration > Settings** shows the last hint received since startup.

For endpoint mode, save the full public delivery URL, and map the webhook secret to the variable that holds it:

```yaml
plugins:
  github:
    secrets: { webhook_secret: USINE_GITHUB_WEBHOOK_SECRET }
    webhooks:
      mode: endpoint
      public_url: https://usine.example/webhooks/github
```

Set that variable in the instance `.env` to the webhook secret configured for the GitHub App. The server reads the webhook secret only from the variable that `plugins.github.secrets.webhook_secret` names. Keep the App webhook **active** and subscribe it to the issue, pull request, comment, review, push, and check events that your loops use. The App's webhook settings control its active flag, secret, and subscriptions; the `github` plugin sets its URL and JSON content type when it starts in endpoint mode and after a change of its entry.

Each plugin that declares a webhook receives its deliveries at `POST /webhooks/<plugin name>` (`src/webhooks.ts`), including `POST /webhooks/github`. Expose it through your HTTPS reverse proxy to the existing operator HTTP server. The route does not require an operator token; other operator routes still require authentication. It reads the body within the plugin's declared size, 25 MiB for `github`, and ten seconds, verifies the signature that the plugin declares over the exact request bytes, `X-Hub-Signature-256` with HMAC-SHA256 for `github`, with the secret that the plugin's entry maps, and hands the delivery to the plugin's source within two seconds. It reads the secret's variable for each delivery, so a reload applies a new mapping. It returns 204 for a delivery that the plugin took, including an ignored `ping` and unregistered repositories for `github`; 400 for a body over the limits or one that the plugin refuses, such as a delivery without an `X-GitHub-Event` header; 401 for a missing or invalid signature; 404 for an unknown plugin, one without a webhook, or a running plugin that takes no delivery, such as `github` outside endpoint mode; and 503 when the plugin's secret isn't mapped or set, the plugin isn't running, or its source didn't take the delivery in time.

A failed hook configuration request is logged; the endpoint and normal polling remain available. **Needs attention** shows **No webhook delivery received** (`github.webhook_silent`) when the plugin receives no verified delivery in the ten minutes after it starts or its entry changes. Check the public URL, active flag, the variable that `plugins.github.secrets.webhook_secret` names, and the logs. Mode and URL changes restart the `github` plugin without restarting the server. Restart the server after changing the secret's value in `.env`.

## Change the configuration

The web UI edits stored entities in their export format, validates each save, and shows revision history and diffs. Concurrent writes return a conflict; the editor retains the draft while the operator reviews the newer text. Create, delete, and revert actions use the same API as other configuration writes. New loops start paused.

The reload HTTP endpoint has been removed. Revisions apply automatically; `SIGHUP` remains available to explicitly re-read the store without stopping the process. A configuration write that requires a restart or fails worker preflight stores nothing and returns the reason. Existing worker connection changes require a restart so retained attempts keep their machine. App signing credentials are read at startup and after setup saves them. GitHub sign-in reads the client ID and secret from the runtime file when their environment overrides are unset.

## Back up and export

While the orchestrator runs, `usine backup` copies `.usine/runtime.sqlite` to the path you give. It doesn't copy `.usine/durable.sqlite`, where versions with a Pi parent kept its tasks: usine doesn't open that file, and you can delete it.

```sh
usine backup /path/to/runtime-backup.sqlite
```

The copy includes committed WAL data and is owner-only. The command opens the source read-only, needs no GitHub credentials, and never overwrites a file. Use a new name in an existing writable directory on a file system with hard links. Errors give the path and cause.

Keep backups outside the instance folder. The runtime backup includes authored configuration and revisions; back up credentials and bootstrap files separately. To restore, stop the orchestrator and restore the backup:

1. Move `.usine/runtime.sqlite` aside, with its `-wal` and `-shm` files.
2. Copy the runtime backup to `.usine/runtime.sqlite`.
3. Restart with the matching instance configuration and engine version.

An attempt that was running at backup time reattaches if its checkout under `.usine/workers` still exists. Without its checkout, it fails as interrupted and the run retries. An older backup has an older dedup ledger, so work done after it can run again.

`usine export-run` writes one run to a local JSON file:

```sh
usine export-run <runId>
usine export-run <runId> --output /path/to/evidence.json
```

The default is `run-<encoded-runId>.json` in the current directory, with characters such as `/` percent-encoded; the output directory must exist. The command writes a complete owner-only file, never overwrites one, and prints its path. A missing run, unreadable store, encoding failure, or write failure exits nonzero.

The versioned JSON has `exportedAt`, the full run `snapshot` (event, effective task and agent, revision, step result, and all attempts), and every saved transcript envelope in append order, from one transaction, including history past the drawer's page. Active runs keep adding history, so export a settled run. The export opens `.usine/runtime.sqlite` read-only, without creating tables, migrating, starting attempts, or polling. Transcripts can contain repo content and tool output; check the file before you share it. For a restorable database, use `usine backup`.

## Stop the server

Run `usine stop`, press Ctrl+C, or send `SIGTERM` once to stop polling and hand over (`src/handover.ts`). The server starts no attempt and no supervisor turn, waits up to two minutes for its running turns (`SupervisorHandover.finish`), then for the short phases of its attempts, for up to five minutes in total (`RunEngine.handover`), and exits. While it exits, the worker commands that release a checkout kept for its attempt's reattachment get 20 seconds in total. The rollback of a new preparation, and requests to a gateway's admin API or to Cloudflare, keep their own limits. The next start resumes the attempts whose agents still ran and the turns that were cut. After `usine stop --wait`, the server first waits for its running attempts, up to `max_attempt_minutes` from the request, or indefinitely if unset. A second signal skips the handover. Queued runs and automatic retries stay saved. Start the next `usine up` after the process exits; `usine stop` returns when it has.

To clear a handled failure, select **Mark resolved** in the run drawer, opened from Needs attention or run history. Resolution survives restarts and keeps the failed outcome, transcript, and retry. A later failed attempt asks for attention again. After a question the button reads **Mark answered**; after a question or blocker, the loop then acts on the item's newest state.

Failure resolution through `POST /api/runs/:runId/resolve-failure` records the current instance's operator login and resolution time. The next `GET /api/statistics/runs` reflects the resolution, including when the previous response was cached.

Every Needs attention entry has **Dismiss**. The overview's collapsed **Dismissed** section lists acknowledged entries with **Undo**. Dismissals persist across refreshes and restarts, and a changed entry appears again. Attention counts and badges exclude dismissed entries. Dismissing an approval, failure, or cycle-budget ask leaves its state and actions available on the run and task pages and board cards. Dismiss and Undo also work while GitHub credentials need setup.

After the first poll cycle and schedule check finish, refreshing the overview removes dismissals for entries it no longer reports or whose content changed. Until both sources report, including while GitHub credentials need setup, the overview retains dismissals so that startup does not clear them. If an entry disappears during a refresh and later returns, dismiss it again to hide it.

## Server upgrades

For an instance that pins `@usine/server` in `package.json`, `usine status` and `usine upgrade --check` compare the pin with the newest release on `settings.upgrade_channel`. Run `usine upgrade` to install a newer release. To change the pin to an older release, specify a version or pass `--channel latest` or `--channel next`.

A global npm installation managed by systemd or launchd checks for upgrades every five minutes. Run `usine config edit settings instance` to configure `settings.upgrade_channel: latest` or `next` and `settings.upgrade_mode: off`, `propose`, or `automatic`. The defaults are `latest` and `propose`. Before offering or requesting an upgrade, the server checks that every `@usine/*` dependency, including transitive dependencies, resolves on the registry. If a package is unavailable, the server keeps admitting attempts and checks again in the next cycle.

Instance admins can send `POST /api/upgrade/check` without a body to refresh the release shown in Settings and by `GET /api/upgrade`. The response contains the updated status. Only the scheduled check can start an automatic upgrade.

Upgrade status retains the last fully verified version for the selected channel while a check is running or a newer release is incomplete. Registry probe details stay in the server log; the status message explains pending upgrade waits and upgrade failures.

Managed upgrades are available after GitHub App setup finishes. During setup, upgrade requests explain that setup must finish first. If the service stops during the helper's health check, the recorded failure includes its state and exit status or signal. A failed start reports the start command's exit status; a readiness timeout means the service kept running until the deadline passed.

In **Configuration → Settings**, select **Upgrade now** to restart after the handover, or **Wait for running attempts** to upgrade after they finish. The server admits no attempt from the request on, with either choice. `GET /api/upgrade` lists each running attempt with what a restart now does to it (`resumes` or `waits`) and why, and has the sentences that the apps show (`src/upgrade/effect.ts`). `POST /api/upgrade` takes `"timing":"now"` (the default) or `"idle"`. `usine upgrade [<version> | --channel <latest|next>]` requests the same operation; `--wait` selects `"idle"`, and `--check` only reports versions. Automatic mode upgrades now. The CLI prints when the request is accepted; Settings and the helper's journal or log report its outcome.

While an upgrade waits, deferred runs keep worker slots free. Settings shows the requested version and offers **Cancel pending upgrade**; authenticated clients can send `DELETE /api/upgrade`. Cancellation resumes deferred runs without a restart and prevents automatic mode from requesting that version again in this process. A manual request can retry it. Cancellation is rejected once installation starts. An upgrade wait with deferred runs appears in Needs attention after ten minutes.

Install the helper service and polkit rule in the [server guide](https://docs.usine.dev/guides/run-the-orchestrator-on-a-server/) before using app upgrades. Before stopping the server, the independent helper downloads the target and uses `usine backup` to copy the runtime database into a private `.usine/upgrade/backup.*` directory, so that a failed download or backup leaves the server and packages unchanged. It then sends the server one stop signal, waits up to 390 seconds for the handover, and replaces the copy with one of the stopped server's database. If a question about the server's state fails, it asks again until that time is over. If the stop or that copy fails, it starts the previous version again. The helper installs into the same npm prefix and allows the target 180 elapsed seconds to report the expected version and return HTTP 200 from `/api/ready`. The new server answers `/api/ready` without touching an attempt or a supervisor turn (`src/upgrade/hold.ts`): it starts no attempt container, stops no child, and reattaches nothing until the helper records the upgrade as good in `.usine/upgrade/result.json`. The helper writes the target to `.usine/upgrade/unaccepted` before it installs it and removes that file with its result, so the server also waits when the helper was killed in between. The file stays when a rollback can't stop the target or can't save which backup to restore, and when `recover.sh` can't finish a rollback: a target that still runs then also waits after a crash, until the operator restarts it. On systemd, the server also writes `.usine/upgrade/recover.sh`, which the unit's `ExecStopPost` runs: without a recorded result, it finishes the database restore of a rollback and starts the service. It waits up to 30 seconds for the lock of the helper, which a process of the killed helper can still hold, and does nothing if the lock is held for longer. If it can't confirm that the server stopped, or can't restore the database, it starts nothing and records the manual steps, so the previous version never runs on the database of the rejected one. The helper writes the backup to restore to `.usine/upgrade/restore-plan` before it installs the target, and a rollback renames that file to `restore-pending`, which needs no space on a full disk. If the rename fails, the rollback stops the server without reinstalling the previous version. A helper that leaves the server stopped exits with status 90, and `recover.sh` then starts nothing, also when the result couldn't be recorded; the helper's output has the reason and the manual steps. A rollback thus finds the attempts as the previous server left them. Worker preflight, which can start its own check containers, still runs before readiness. If installation or readiness fails, it stops the service, restores the previous package and the runtime database, removes its WAL and SHM files from the failed version, and verifies the previous version endpoint. Rollback uses the version endpoint so it can restore releases that predate readiness checks. A rollback leaves `.usine/durable.sqlite` as it is. After a successful upgrade, the helper keeps the newest three backups, including the current upgrade backup, and removes older ones. Failed upgrades and rollbacks retain all backups. Before copying data, the helper requires free space on both the backup and instance filesystems equal to at least twice the runtime database and WAL file sizes, so rollback can stage database copies locally even with external backups. Insufficient space records a failure with the folder to clean and leaves the server and packages unchanged.

Set `USINE_UPGRADE_BACKUP_DIR` to an absolute, instance-specific backup directory, `USINE_UPGRADE_BACKUP_KEEP` to the retention count (1–999999999), and optionally `USINE_UPGRADE_BACKUP_HOOK` to an executable script that archives each backup after the upgrade is recorded as good (called with `<snapshot> <previous> <target>`) in the upgrade helper service’s environment. The defaults are `.usine/upgrade/` in the instance folder, `3`, and unset. See [Upgrade an instance](https://docs.usine.dev/guides/upgrade-an-instance/) for a systemd drop-in example.

The result is in `.usine/upgrade/result.json`; inspect `journalctl -u usine-upgrade.service`, or `.usine/upgrade/helper.log` on macOS, for progress and the backup path. If rollback fails, the helper stops the service and records a failure for manual recovery. For npm `ETARGET` or `E404` errors, the helper tries installation up to three times, 60 seconds apart. After a successful rollback from an install failure, automatic mode can retry that version. A version that failed its health check, or whose rollback record does not identify the failure stage, requires a manual retry.

If a failed installation leaves the previous version in the installed `package.json`, the helper restarts it without reinstalling. If a rollback installation fails but leaves the previous version installed, the helper also restarts it. Both paths verify the previous version's API and record `status=failed` with the original upgrade failure reason, so retry the upgrade manually. Recovery errors advise reinstalling only when the installed version matches neither the target nor the previous version, including an unreadable package manifest.

Configuration forms for agents, workers, settings, and repositories save revisions through the operator API. The server supplies supported harnesses, suggested efforts, installation repositories, and live repository labels. GitHub choices return an availability error in setup mode or when GitHub cannot answer; configuration editing remains available.

The loop form checks CEL and prompt expressions as you type and previews matches from stored GitHub items. New loops start paused. **Resume** shows a fresh preview count before allowing the loop to open runs. The check and preview endpoints are available in setup mode, using configuration and items already stored by the instance.

## Projects

At startup, version 1 stored configuration migrates in one revision to one project per repository. For example, `basaltbytes/usine` becomes `basaltbytes-usine`. Selected loops become `project/loop`; their runs, pauses, cycle budgets, and attention acknowledgements migrate in the same transaction. Exported configuration uses version 2 with a `projects` block and loops under `projects/<project>/loops/`. Legacy imports convert automatically.

`GET /api/configuration` and the overview include projects. `GET /api/projects/:project` returns the project board. `GET /api/projects/:project/tasks/:item?repository=owner/repo` reads a member repository's task, and `POST /api/projects/:project/items/:item/lane` accepts `repository` and `toLane`. Existing owner/repository task and move routes remain available. Task pages, history, run lists, and pull request merge checks use the same cached overview as the project board. A task read loads the run history of the items on that card.

Configuration entity writes accept kind `project`. CLI and API loop operations accept `project/loop`; a short loop name works while unique. The single-repository configuration editor continues to read and write lanes through the repository form.

## Sign-in

Operator API requests require an instance token or a browser session, including requests from loopback. Health, sign-in, and API schema endpoints are public. A member's role bindings set its access; see [Access control](#access-control).

`GET /api/version` is an upgrade health endpoint that returns only the running release string. It remains public so helpers copied by releases before member authentication can verify the new server during a managed upgrade. `GET /api/ready` also accepts requests without credentials and returns HTTP 200 once the runtime routes are installed. Upgrade status and upgrade requests require authentication.

`GET /api/versions` returns the running release, installed `@usine/api` version, and 0.x contract fingerprint without authentication. The desktop app, `usine sign-in`, and `usine provider` send their fingerprint in `X-Usine-Api-Version`. The bundled web UI and older clients send their release. The server answers in the same format and rejects mismatches with HTTP 426 `api.version_mismatch` before authentication. Requests without the header and requests to `GET /api/version`, `GET /api/versions`, `/api/mcp`, and `/webhooks/*` bypass the check. The lifecycle commands (`usine status`, `stop`, `restart`, and `upgrade`) and `usine mcp` omit the header so they can work across upgrades.

When `usine up` writes to a terminal, open the printed **Sign in** URL. The link expires after 10 minutes and works once. For a detached instance, a system service, or a new link, run `usine sign-in-link` in the instance folder. This also works before GitHub user authorization is configured. Keep these URLs private.

`usine up` writes `.usine/admin-token` with mode `0600` and replaces it on each start. Local status and lifecycle commands require this file to be owned by the current user, have mode `0600`, and be a regular file rather than a symbolic link. An unreadable or unsafe file fails the command before stop or restart sends a signal. Configuration commands access the local database directly; access to the instance folder is required.

### GitHub App settings

For an existing App, open **GitHub > Settings > Developer settings > GitHub Apps > your App**:

1. Under user authorization, enable **Device Flow**.
2. Set the callback URL to `<instance-origin>/api/auth/callback`, for example `https://usine.example.com/api/auth/callback`.
3. For a manually created App, copy its client ID and generate a client secret. Add `USINE_GITHUB_CLIENT_ID` and `USINE_GITHUB_CLIENT_SECRET` to the instance's `.env` file. These differ from the App ID and private key.
4. Set `USINE_ORIGIN` to the same instance origin, then restart `usine up`.

Use HTTPS for remote access through a reverse proxy. With Tailscale, publish the loopback listener with `tailscale serve --bg http://127.0.0.1:7331` and set `USINE_ORIGIN` to the HTTPS address it prints. Leave `--host` at its default of `127.0.0.1` for this setup.

On upgrade, the configured `operator` becomes the first member after the instance resolves that login to a GitHub user ID. If GitHub is unavailable, the instance logs a warning and retries enrollment on the next start; the local sign-in link remains available. On a new instance, open the one-time link after configuring the App's user authorization and complete GitHub sign-in to become the first member. A public sign-in cannot enroll the first member.

Add members by GitHub login on **Members**. The last instance admin cannot be removed. Removing a member revokes that member's tokens. GitHub identity checks use the numeric user ID; a different GitHub account cannot sign in by reusing a member's former login.

### Device tokens

Run `usine sign-in <instance-origin>` and approve the request in your browser. The CLI listens for the answer on loopback. Use `--code` for GitHub device authorization on a headless machine. With a personal identity, use `--browser` and paste the output of `usine sign-in-link`. After authorization, the CLI prints an instance token once. Store it in a secret manager and send it as `Authorization: Bearer <token>`. The instance stores only its hash. After reading identity, usine requests revocation of the GitHub user token and wipes its local copy. A failed revocation logs a warning and preserves the sign-in result.

**Tokens** lists the signed-in member's browsers and devices, creation times, and last use, updated at most once a minute per token. Listing tokens deletes expired credentials and excludes them from the response. Revoke an entry to end access. A device token remains valid until revoked unless it was created with an expiry; browser sessions expire after 30 days. A device token can also carry an operation ceiling, the operation IDs it may call, such as `operator.approve`, and a list of plugin operations, the loaded plugins' operations it may call, empty by default; **Tokens** shows the ceiling, the plugin operations, and the expiry, and lets the member pick plugin operations from `GET /api/operations`. Creating or editing a token refuses a plugin operation that no loaded plugin declares (`auth.unknown_plugin_operations`), and one whose permission the member holds nowhere (`auth.plugin_operations_exceeded`); a name that the token lists already stays, and admits nothing once its plugin is gone. **Sign out** revokes the current browser session.

Browser sessions use an `HttpOnly`, `SameSite=Strict` cookie, with `Secure` on HTTPS origins. Browser writes require `X-Usine-CSRF`. The UI sends the CSRF value returned by the session read. Health and sign-in endpoints are public; the plugin webhook routes on the same listener, `POST /webhooks/<plugin>`, verify delivery signatures. Sign-in initiation, link issuance, GitHub exchanges, and invalid challenges each allow 60 requests per minute from one client address, and 600 per minute for the whole instance. App sign-in requests allow 120 per minute per client and keep at most 64 pending requests. A client over its limit doesn't consume the instance allowance. The client address is the socket peer address. When the peer is in `auth.trusted_proxies`, the server reads `X-Forwarded-For` from the right, skips trusted proxies, and uses the first other address. Behind a reverse proxy, list the proxy in `auth.trusted_proxies` so that one client can't lock other clients out. With the default empty list, every client behind the proxy counts as the proxy's address and shares one allowance. Invalid challenges do not consume the limits for valid sign-ins. Device polls also honor GitHub's interval.

The Overview’s worker utilization uses stored configuration revisions to account for slot changes over the selected window. Revision 1 supplies the slot count before recorded history. Statistics Details also clarifies that repeated successful rebase runs count against first time right.

## Supervisor turns on a member's computer

`src/computers/` serves a member's computers: `GET /api/computers` and its operations, the WebSocket at `/api/computers/link`, and the sources of open turns at `/api/computers/:computer/sources/:owner/:repository/:revision`. `linkAccess` accepts only a device token with all of its member's current access: every grant, no list of operations, and every plugin operation that the member can call. On all of these routes, a token refused for having less access than its member gets the reason `full_access_required`, whether `linkAccess`, the route policy, or a handler refuses it. The link makes the same check at each ping, every 15 seconds, and before each turn, and closes when the token no longer passes or the check fails, such as when the store doesn't answer; the turn then waits. A side that hears nothing for 45 seconds closes the link. The instance refuses the ID of a computer that its member removed, so a removed computer returns only under a new ID. `@usine/api/computer/link` sets the limits of a link: the size of a frame, the open turns, and the bytes and tool calls of a turn. `source.ts` answers 429 when a computer already downloads `LINK_MAX_DOWNLOADS` archives.

`src/computer/` is the other end, `usine computer <instance-url>`, which the desktop app or a member starts. It reads the token from standard input and never writes it. `folder.ts` picks the data folder and holds a lock in it, since the source downloads count their holds in memory: a folder has one link at a time. The default folder is named after the address and the computer's ID, with a number when a running link has it already, as when two members share an ID. A folder from `--data` that is in use fails the start. Without `--id`, the ID is in `<hash>.id` beside the default folders, with a hash of the address, or in the file `id` of a folder from `--data`. `src/computer/turns.ts` opens a seat for each turn, runs the harness, and forwards tool calls to the instance. One turn of a conversation runs at a time, `LINK_MAX_TURNS` in all, and all of them stop when the link closes. `link.ts` checks the harnesses before it connects. A retry sends the last report instead, unless that is 10 minutes old, and the harnesses are checked again once the instance has accepted the computer. That check says `Hello` again, with the new report, only when something changed. It never sends `HarnessesChecked`, which the instance takes as the answer to its own request, and it stops when such a request arrives. A turn that the instance sends meanwhile opens its seat only after the new report, so that the instance records the sign-in that the turn runs with, also when it can't store that report. `instance.ts` follows no redirect, so another origin never gets the token. With `--report`, `report.ts` writes the state of the link to standard output for the desktop app. `usine computer check` and `usine computer sign-in` find a harness's binary as the link does, and use no instance. All three fail when a path from `--claude` or `--codex` has no program.

`test/computer/computer.test.ts` starts a server and a `usine computer` process with `test/fixtures/codex.mjs`, a Codex app-server that answers from the prompt. It covers a turn's events, usage, and place, a permission request, waiting, moving, a canceled turn, a killed process, another member's message, and a protocol mismatch. `link.test.ts` speaks for the computer over a real WebSocket, for the token checks and the limits, and `process.test.ts` for the instance.

`test/lifecycle/server-restart.test.ts` runs an attempt with the server's shutdown, engine, SSH executor, coordinator, and process owner, a scripted Claude Code (`test/fixtures/restart-agent.mjs`), and an `ssh` that runs its commands on this machine. It stops the server with two signals or `SIGKILL` during a model turn, a foreground command, a background command, and between turns, starts it again, and checks that the same attempt and conversation push the work. One case also leaves the first two credential requests after the restart unanswered. Another runs the attempt in a container of a stand-in for the docker CLI (`test/fixtures/restart-docker.mjs`), whose first listing of the old containers after the restart fails. It runs on Linux.

## Test storage

Tests that pass a port to another process take it from the shared [test port helper](../../tooling/test/port.mts), never from a closed port-0 listener.

The SQLite storage, configuration, and export tests use the shared [SQLite fixture directory helper](../../tooling/test/sqlite.mts). Export fixture seeding receives the test cancellation signal, and directory removal retries transient filesystem errors.

See [Development](../../CONTRIBUTING.md#development) for temporary storage selection and worker concurrency.

**Configuration > Workers** provides **Run preflight** on each worker row and detail page. The action displays progress and refreshed checks, with remediation for failures. It is disabled with a reason while an attempt or preflight runs on the worker. `POST /api/workers/:worker/preflight` returns the stored checks and updates overview and Needs attention without a restart; busy workers return 409 `WorkerPreflightRejectedError`.

Loop checks at `/api/configuration/loops/check` validate integer CEL priorities. `/api/configuration/loops/preview` returns each matching item’s evaluated `priority`; evaluation errors appear in `failures` and use zero. `/api/desk` includes the scheduler’s captured priority for runs waiting for a worker slot.

## API schema

`GET /api/openapi.json` publicly serves the generated OpenAPI 3.1 contract, including sign-in, members, and tokens. It describes request and response schemas and authentication requirements without reading instance state. Each operation's `x-usine-permission` names the permission it requires: `public`, `read`, `operate`, `maintain`, `admin`, `session`, `tokens`, `local`, or `setup`. The `@usine/api` build fails when an operation has none. `GET /api/catalog/messages` (permission `read`) serves the message catalog of the instance: the core's codes and those of every loaded plugin, in the format of the `messages/en.json` that `@usine/api` ships. See the [HTTP API reference](https://docs.usine.dev/reference/operator-api/) for endpoint descriptions and the downloadable document.

Route definitions and schema annotations generate the contract. The routes, their schemas, and the permission of each operation are in `@usine/api`, which builds the document (`operatorOpenApi` in `@usine/api/openapi`) and ships it as `openapi.json`; the server serves it at the version of the `@usine/api` that it runs with. A change to the contract needs a changeset that bumps `@usine/api`, which CI checks against the latest version on npm; see [API compatibility](../../docs/releasing.md#api-compatibility).

## MCP tools

`src/mcp/` serves each operator operation as an MCP tool named by its endpoint identifier, such as `approve`, generated from the OpenAPI document. `POST /api/mcp` serves the tools over Streamable HTTP with the request's bearer token, and `usine mcp` serves them over stdio. A caller lists only the tools that its grants and operation ceiling permit. Each call goes through the operator API with the caller's credential, so the route permissions and audit apply. Results are JSON text cut at 100 KB, with a hint that names a narrower operation. `callOperation`, built from the operations route, is listed only for a token whose plugin operations aren't empty, and its description names each with its label and the JSON Schema of its parameters; it stays registered, unlisted, for every other session, and refuses an operation that the token doesn't list with `operation.not_listed` before it calls the route. See the [MCP guide](https://docs.usine.dev/guides/connect-an-mcp-client/).

`OperatorToolCatalog` loads the operator tools once for the HTTP MCP endpoint, supervisor turns, and allowed calls. A follow-up turn also has `readPermissionResult`, which reads a single stored result or error from the requests that turn reports. It takes the request ID and never repeats the operation.

The supervisor checks board moves before storing a permission request. If the item is missing or the lane cannot accept the move, the tool returns the reason. A valid request stores the resolved lane ID. When an approved call fails, the conversation displays the API error message when available.

`src/supervisor/` builds the supervisor's operator toolkit from the same tools. `memberOperatorToolkit` authenticates the member's credential, keeps the tools that its grants and operation ceiling permit, and answers each call through the operator API with that credential, so the route policy checks every call again and the supervisor can do no more than the member. A refused operation, invalid arguments, or an unreachable API reach the model as an error result. `watchPosting` checks the access that posted the turn's message before each tool call, every 30 seconds, and before it accepts the answer. A refusal, such as a revoked token or a removed member, from one of these checks or from the operator API's own authentication of the turn's credential, stops the session and fails the turn with the refusal's message. Reduced grants refuse single calls only, and a check that the member store can't answer logs a warning and doesn't stop the session. A turn's call that needs more than `read` never reaches the API with the turn's credential: `operationCall` decodes its arguments with the endpoint's schemas, and `Operator.resolveWrite` states its target, scope, and permission for the permission request; `ConfigurationEditor.resolveWrite` states them for a configuration write. The turn's toolkit also offers `callOperation` with the loaded plugins' operations that need more than `read`: `pluginOperationCall` stores the call as `callOperation` with the operation's label as its summary, its label, repository, and parameters as its target, and the permission and scope that `PluginOperations.resolve` finds from its descriptor. `callOperation` isn't grantable, so only `once` or `deny` answers it, and `actingCallsLayer` runs it through the operations route with a call credential that lists the one plugin operation.

Apps created through `/setup` already have the web callback and client credentials. Enable the device flow in the App settings before using CLI device sign-in.

`POST /api/configuration/loops/check` validates conditional approval as a boolean
CEL expression in the trigger's environment. Approval diagnostics use the
`approval` field path. Run and overview responses include the saved decision.

## Public HTTPS access

Publish the loopback listener through Caddy, Cloudflare Tunnel, or Tailscale Serve and set `USINE_ORIGIN` to its HTTPS address. See [Expose an instance over HTTPS](../docs/src/content/docs/guides/expose-an-instance.md) for enrollment, credential permissions, webhook secrets, proxy headers, and examples.

The server installs `@usine/web` at the same version. Use `--web <dir>` for another build with a matching `build.json`, or `--no-web` for API-only service. With a separate same-site static host, set `--ui-url` to its origin. See [the web package](../web/README.md). Browser authorization for apps and GitHub App creation with a return address work in either mode.

`--host` changes the bind address. An off-loopback listener requires an HTTPS origin unless you pass `--allow-insecure-http` on an encrypted network. The canonical origin and UI URL are allowed automatically. The server accepts `usine-desktop://app` and configured app origins with Bearer authentication only. Configure additional exact browser origins in the top-level `auth.origins` list through `usine config edit settings instance`, then restart. HTTP origins are limited to loopback; development origins require an explicit entry. Unknown origins receive 403 before handlers run. Allowed web origins support credentialed CORS with `GET`, `POST`, `PUT`, and `DELETE`, and the `Authorization`, `Content-Type`, and `X-Usine-CSRF` headers. Cookie writes still require CSRF verification.

The shell and assets use the web package’s CSP. API responses deny all sources. Authorization pages allow a nonce-bound style and the form destination. HSTS follows the configured canonical HTTPS origin, independent of forwarded request headers.


## Access control

Members receive access through configuration role bindings. Browser sessions use current bindings on every request, so grants and removals apply without signing in again. Device token requests intersect current bindings with the token permission ceiling; device sign-in snapshots current grants. Only device tokens have editable scopes. The first member and migrated members receive instance admin bindings; later members need explicit grants. Local admin credentials and configuration CLI writes use `local admin` attribution. See the sign-in guide for roles and scoped token management.

`GET /api/views/overview` returns compact board cards and every open run plus the latest 50 closed runs across the instance; `GET /api/overview` returns lane counts without cards or runs. Cards retain counts, aggregate usage, and summaries needed for their current state and actions. The overview, `GET /api/views/navigation`, and `GET /api/views/overview` keep `webPages`, the instance's `settings.web_pages`. Task and run endpoints provide complete history and prompts.

`POST /api/operations/:operation` (`src/operator/operations.ts`) calls an operation of a loaded plugin or of the core through `PluginOperations`, as the button of a need or of a stalled item does, with the member's login and the device token's name as the caller. It checks the token's operation ceiling first: `operations.callOperation`, and, for an operation of the core, the ID of its typed endpoint, such as `operator.retry`; for a plugin's operation, its name in `RequestPluginOperations`, the token's list of plugin operations that the auth guard sets. A supervisor turn and a credential without a member can't call it. `GET /api/operations` lists the loaded plugins' operations with their labels and the JSON Schema of their parameters. An operation's own refusal answers 409 with its code, data, and sentence. See [Calling an operation](https://docs.usine.dev/reference/operator-api/#calling-an-operation).

The web UI uses `GET /api/changes` for entity invalidation. The authenticated stream supports `Last-Event-ID`, bounded replay, and 15-second heartbeats. Reverse proxies must allow streaming responses without buffering. JSON reads support private ETags and conditional 304 responses. See [Change notices](../../docs/architecture/operator-surfaces.mdx#change-notices).

A new transcript entry normally sends only `attempt`, `run`, and `activity` targets, including on replay. The run view, desk, and statistics refresh with each entry. Worker connectivity reports, session events that affect background waits, and pool rate-limit reports also refresh Needs attention. Applied interventions refresh boards, tasks, attention, and navigation immediately. Increases in token usage trigger those wider refreshes at most once every 30 seconds per attempt.

## Event-loop delay

`usine up` logs `Event-loop delay` once per minute, including `p99Millis`, `maxMillis`, and `intervalSeconds`. The values describe the preceding minute with a 10 ms sampling resolution. Use maximum delay to detect isolated stalls; p99 describes the slowest 1% of samples. The monitor stops when the server scope closes. Runtime reads use the SQLite read worker so a long standalone read permits transcript appends and HTTP health responses to continue.

If the SQLite read worker stops, the server logs the cause at Error and fails its in-flight reads. Later reads use the main connection, where long reads can delay appends and HTTP responses. The server retries worker startup after 1 second, 5 seconds, 30 seconds, and then every 5 minutes. A replacement serves reads after a successful probe; successful recovery resets the retry delay.

Read `GET /api/health` to check `sqliteReader`: `worker` means standalone reads use the worker, `fallback` means they use the main connection while waiting to retry, and `respawning` means a replacement is starting and reads still use the main connection. The endpoint remains a liveness check and returns HTTP 200 in each state.

## Schema contracts

Operator request and response records use nominal Schema brands. TypeScript integrations construct records with their schema’s `make` method or decode JSON with `Schema.decodeUnknownEffect`. HTTP request and response formats remain unchanged.

Run `pnpm --filter @usine/server check` after building dependencies to check TypeScript and Effect diagnostics with the patched compiler.

## Tests

`test/configuration.test.ts` runs configuration commands in process against a temporary SQLite database. Its editor stub changes the file the command opens. Use `test/configuration.process.test.ts` for checks that start the built CLI or the server.

`test/http.test.ts` discovers credential writes from the payload fields of the authentication and operator APIs. The read-only and admin devices have the same operation ceiling and expiry. Only the admin device can create tokens and edit scopes. The test also sends both requests from a project maintainer’s browser session to check that neither handler grants permissions the maintainer lacks.

`pnpm turbo run test --filter=@usine/server` builds the server and runs the functional Vitest project. `pnpm --filter @usine/server test:latency` runs the latency project, the 500 ms concurrent overview and desk read budget; its result depends on the machine, so it isn't part of the local gate. CI runs the functional project on pull requests and `main`, and the latency project in a separate job on `main`.

Use `formPage` for each server-rendered form. Add its name to `FormPage` in [auth/page.ts](src/auth/page.ts) and its Chromium test to [forms.browser.test.ts](test/forms.browser.test.ts). Submit the form with its button so Chromium supplies the origin and cookies. Only the GitHub App test intercepts requests, and only to `github.com`.

CI also runs the functional project on macOS for changes to the server, agents, or executor and nightly on `main`. Add `// @module-tag git` to test files that run Git, including the upgrade tests, so CI checks them with Git 2.39.

The upgrade helper shell scenarios require GNU coreutils, GNU findutils, and `flock` on PATH. They skip when these tools are unavailable, including on a standard macOS checkout. The upgrade HTTP health checks run independently of these tools.

Provider connections are available in setup and Configuration > Settings. They list each provider that a destination serves, with the credentials it takes: every provider of a gateway's catalog, described by the gateway or, for a gateway up to 0.3.0, by the server's catalog; and without a gateway, the providers of the local Claude Code and Codex. `usine login claude` and `usine login chatgpt` authorize subscription logins; `--api-key` reads a masked API key, also for a provider without a login, such as `usine login <provider ID> --api-key`. `usine logout <provider>` disconnects one. A name that matches none of the destination's providers fails with a list of them, and a `--target` that matches no destination fails with a list of the instance's destinations. Worker routing changes only for the providers that the server's harnesses use, because configuration lists only their slots. Run these commands from the instance folder while the server runs. The server sends completed logins to configured gateways over their authenticated admin APIs, or writes the local harness credential files when no gateway is configured. Those are the files that the supervisor's model route reads without a gateway, so after each local connect and disconnect the server publishes a `configuration` notice for `instance` to readers, and clients read the supervisor's status again. A gateway whose admin API answers 404 for the provider-credentials route is older than the server: its status names the `@usine/gateway` version that the server's package depends on, which is the version to install on it. Settings polls this status; the server logs a destination's error when it changes, not on every poll.

Provider reports preserve the gateway's `refreshable` capability. Local Claude setup tokens also report `refreshable: false`; native Claude OAuth logins keep their reported expiry. Settings explains that setup tokens cannot refresh and that their expiry date is not included with the token.

With a gateway configured, the supervisor uses the gateway's provider credentials, so the orchestrator host needs no provider login.

Local provider status checks report missing Claude Code and Codex commands separately, with an installation instruction for the affected provider. Availability changes log once at Info, including recovery; unchanged errors remain quiet across polls. ChatGPT authorization reports a missing Codex command before starting sign-in.

## Step outputs

Attempts can return typed JSON documents from `.usine/outputs/`. The runtime database stores gzip bodies separately from run snapshots, while run evidence and `usine export-run` include output refs. See [agent step outputs](https://docs.usine.dev/reference/configuration/agents/#step-outputs) for the format and limits. `GET /api/runs/:runId/outputs/:name` sends the stored gzip body with an immutable `ETag`, and answers `410` with `StepOutputPrunedError` when `settings.output_retention_days` deleted the body. The conditional-reads middleware validates `If-None-Match` against an `ETag` that a handler sets, and keeps the handler's `Cache-Control`.

`GET /api/activity` serves the activity log, and `GET /api/projects/:project/checks/:repository/:head` reads the checks of a commit from GitHub, after the same project and repository checks as the file read below. See [Activity log](../../apps/docs/src/content/docs/reference/operator-api.mdx#activity-log).

The task page's **Changes** disclosure reads `GET /api/projects/:project/pull-requests/:repository/:item/files`, with the repository encoded as one path segment. The query's `scope` selects `PullRequestFiles` for the whole PR or `CommitRangeFiles` for an attempt. Both require full `base` and `head` commit SHAs: the projected PR base and head, or the attempt's recorded checkout base and pushed head. Project read access and repository membership are checked before cached or GitHub reads. The response reports missing patches, truncated patches, and file-list limits. Unavailable PRs and commit comparisons return 404, unless the GitHub App installation doesn't cover the repository, which returns 503 with `ProjectNotInstalledError`; stale whole-PR selections return 409 with refresh instructions; rate limits return 503. Concurrent reads of one selection share their GitHub requests. The shared server cache holds up to 64 MiB of file paths and patch text and evicts the least recently read responses first; a diff larger than the budget is returned without server caching.

## Supervisor event rules

The server records a supervisor rule's authenticated saver on its configuration revision. The supervisor uses that member's current access for event turns. New rules start paused, and upgrades add no rules. See [Start turns from events](../docs/src/content/docs/guides/ask-the-supervisor.md#start-turns-from-events).
