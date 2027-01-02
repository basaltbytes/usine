---
title: CLI
description: Commands, arguments, environment variables, lifecycle behavior, and exit statuses.
---

The `@usine/server` package provides the `usine` CLI. Run commands from the instance folder, where `.usine/runtime.sqlite` stores configuration and run history. Every command reads `.env` before resolving its environment. Run `usine --help` for usage or `usine --version` for the installed release. Every command needs Node.js 22.22 or later, and exits with status 1 on an older version. `usine sign-in` and `usine provider` send the installed API fingerprint in the `X-Usine-Api-Version` header. They work across releases with the same fingerprint. An incompatible instance responds with `api.version_mismatch`. `usine status`, `usine stop`, `usine restart`, `usine upgrade`, and `usine mcp` send no version, so the running instance of any release answers them, as across an upgrade. Against an instance older than the CLI's release, which has no views, `usine restart` and `usine upgrade` run without checking its running attempts and gateway variables, and say so. See [Paths and versions](/reference/operator-api/#paths-and-versions).

## usine up

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `-p`, `--port` | integer, 1–65535 | `USINE_PORT`, then `7331` | HTTP port. |
| `--host` | IP address without a zone ID or `localhost` | `USINE_HOST`, then `127.0.0.1` | Listen address. Local commands use loopback for wildcard addresses. |
| `--allow-insecure-http` | flag | `USINE_ALLOW_INSECURE_HTTP=1` enables it | Allow HTTP off loopback on a network that encrypts traffic. |
| `--ui-url` | same-site origin | `USINE_UI_URL`, then the server origin if serving the UI | Public address for sign-in, setup and task links. |
| `--no-web` | flag | `USINE_NO_WEB=1` enables it | Disable the static UI. |
| `--web` | directory | `USINE_WEB`, then the installed web package | Serve a build whose `build.json` version matches the server. Mutually exclusive with `--no-web`. |
| `--origin` | HTTP or HTTPS origin | `USINE_ORIGIN`, then the listen address or loopback for wildcard addresses | Public API address without a path, query, or fragment. |
| `--log-level` | `trace`, `debug`, `info`, `warn`, or `error` | `USINE_LOG_LEVEL`, then `info` | Minimum log level (case-insensitive). |
| `--allow-volatile-instance` | flag | off | Permit an instance folder under temporary storage. |
| `--detach` | flag | off | Start a detached process logging to `.usine/usine.log`. |

Open the built-in UI at the exact server origin. For example, a server at `http://127.0.0.1:7331` treats `http://localhost:7331` as a different origin.

When you listen on `0.0.0.0` or `::`, set `--origin` to an address that browsers on other machines can reach. Otherwise, the client configuration points each browser to its own loopback address, even with `--allow-insecure-http`.

```sh
usine up
usine up --detach --origin https://usine.example.com
```

The server speaks HTTP. When listening off loopback, set an HTTPS `--origin` and terminate TLS at a reverse proxy. Use the insecure override only when the network already encrypts the connection. The server warns at each insecure start. Restart preserves the launch options.

The public UI must use the same scheme and host or registrable domain as the API. Ports can differ. See [Host the UI separately](/guides/expose-an-instance/#host-the-ui-separately).

Startup acquires the instance lock, for which it waits up to one second, opens the HTTP listener, applies database migrations, loads stored configuration, reads the credentials of the [GitHub identity](/reference/configuration/settings/#github-identity) and the workers, and then serves while it checks the workers and reconciles retained attempts in the background (removing finished checkouts once salvage is pushed and leaving active or retained checkouts tracked). The server also starts when no worker answers: `usine up` prints `Worker <name> is unavailable:` with the reason for each one (with `--detach`, in `.usine/usine.log`), and checks it again (see [Run worker preflight](/guides/run-worker-preflight/#checks-at-startup)). Empty configuration tables import bootstrap files from the folder (see [Import and export format](/reference/configuration/import-export/)) or initialize empty setup configuration; subsequent starts read the database.

The listener answers immediately with HTTP 503 (`Retry-After: 1`) until migrations complete, configuration loads, and the admin token is written. Once started, `GET /api/version` returns HTTP 200; in runtime mode, `GET /api/ready` returns HTTP 200 once every route is available, without waiting for worker checks or attempt recovery. Missing or invalid GitHub App credentials open setup mode (polling stays idle until setup finishes). `.usine/github-app.json` must be a regular file with mode `0600`; environment variables override matching file fields. With `github.identity: personal`, startup reads your GitHub token instead; when GitHub or `gh` refuses it, setup mode opens and shows the reason (for example, `gh isn't signed in to github.com. Run gh auth login as the user that runs usine.`) with **Check again**. See [Use your GitHub login](/guides/use-your-github-login/).

Only one process can own an instance folder. `usine up` rejects temporary paths by default, and on Linux under WSL2 rejects folders on Windows drives (such as `/mnt/c`) with no override because those mounts cannot enforce `0600` credential permissions or safe SQLite locking; see [Run usine on Windows](/guides/run-usine-on-windows/). On macOS, startup warns if system sleep can interrupt remote sessions. Logs use ISO 8601 UTC timestamps, and `--log-level debug` adds per-report session usage and billing-window projection logs.

### Backup before a migration

When a release has new database migrations, `usine up` first writes a backup to `.usine/backups/runtime-<time>-<version>.sqlite` and prints `Backed up the runtime store to <path>`. `<version>` is the release that last migrated the database. For 0.10.0 and earlier, the name is `runtime-<time>.sqlite`. In an instance that is still in setup mode, some migrations run only when setup is complete, and `usine up` writes the backup at that time.

`usine up` keeps the two newest of these backups. If a migration fails and you start the release again, it keeps the backup of the earlier release and the newest one. It never removes a backup that `usine upgrade`, the upgrade helper, or `usine backup` wrote.

It writes none when `.usine/backups/` or the upgrade helper's folder already has a backup with the same content, as after `usine upgrade`. It then prints `The runtime store is already backed up to <path>`, and needs no space for another copy. If it can't write the backup, `usine up` exits with the path and the reason, and doesn't change the database.

### Background start

`usine up --detach` preserves the Node binary, entry point, and launch flags, returning once the child acquires the lock and `GET /api/version` returns HTTP 200 (poll `GET /api/ready` to wait until every route is available). An answer from another instance on the same port doesn't count: the child exits, and the command fails with the busy port, and the process that has it if `lsof` finds one. If the process exits early or produces no startup progress within 120 seconds, the command fails and prints the log tail. `.usine/usine.log` has owner-only permissions and requires operator-managed rotation.

### Instance record

`.usine/instance.json` records the PID, release, start time, launch flags, service target (systemd or launchd), whether the process answers on its port, and drain start time; the next start replaces stale records once it acquires the lock. `usine up` exits with an error if it can't write the record. Preserve `.usine/instance-id` during moves and restores so attempt containers remain associated with the instance.

### systemd instances

Lifecycle commands verify that the recorded systemd unit owns the process and invoke `systemctl stop --no-block` and `systemctl start` to preserve service supervision. The service user needs polkit permission for the unit; see [Host usine on a Linux server](/guides/host-usine-on-linux/).

### launchd instances

Set `USINE_LAUNCHD_SERVICE=gui/<uid>/<label>` in `.env` with a matching `~/Library/LaunchAgents/<label>.plist`. Run lifecycle commands as the owning user in the login session: `stop` runs `launchctl bootout`, `restart` runs `bootout`, `bootstrap`, and `kickstart`, and `up --detach` loads and starts the configured plist. See [Host usine on a Mac](/guides/host-usine-on-macos/).

## usine login and usine logout

Connect or disconnect a model provider while `usine up` runs, from the instance folder:

| Argument or option | Type | Default | Description |
| --- | --- | --- | --- |
| `<provider>` | provider ID, gateway slot, or subscription login (`claude`, `chatgpt`) | required | Provider to connect or disconnect. |
| `--api-key` | flag | off | Prompt for a masked API key instead of subscription sign-in (`login` only). |
| `--target <destination>` | SSH destination | sole gateway, or local host | Target gateway when multiple gateways are configured. |

```sh
usine login claude
usine login chatgpt
usine login chatgpt --api-key
usine login google --api-key
usine login <provider> --api-key
usine logout claude
usine logout chatgpt --target usine-gateway
```

Both commands authenticate with `.usine/admin-token` as the user running the instance. When one gateway is configured, usine selects it automatically; with multiple gateways, pass `--target`. When no gateway is configured, credentials are saved locally for Claude Code and Codex (honoring `CLAUDE_CONFIG_DIR` and `CODEX_HOME`, and also used by the [supervisor](/reference/configuration/settings/#model-route)); `google` and `opencode-go` apply to gateway targets.

- **Claude Code**: subscription sign-in runs `claude setup-token` (requiring `script` on Linux) and prompts for the authorization code; disconnect runs `claude auth logout` and clears managed overrides.
- **Codex**: subscription sign-in runs `codex login --device-auth` with file credential storage (`$CODEX_HOME/auth.json`, overriding `cli_auth_credentials_store`); disconnect removes that file without touching keyring credentials.
- **Gateways**: usine transfers credentials over SSH to the gateway admin API (requiring `curl` on the gateway), saves them with mode `0600` (taking precedence over gateway environment variables), and updates worker `llm_providers` in a configuration revision.

Instance admins have the same controls in `/setup` and **Instance > Settings** (**Provider connections**). Pi uses its own `/login` flow.

## usine status

| Argument | Type | Default | Description |
| --- | --- | --- | --- |
| none | none | instance folder | Report owning PID, listener, version, GitHub identity and access, uptime, open runs, and supervising service. |

```sh
usine status
```

Exits with `0` when running and `3` when stopped, reporting stale process records and active drains.

For an instance that runs from a local `@usine/server` pin, the `update` line compares the pin in `package.json` with the newest release on `settings.upgrade_channel` (`latest` by default). It shows the channel and suggests `usine upgrade` only when the channel has a newer release.

The `github` line names the account that usine acts as on GitHub, from `GET /api/github`:

```text
  github    octocat, personal identity, token from gh
  github    octocat, personal identity, token from USINE_GITHUB_TOKEN
  github    usine-acme[bot], GitHub App
```

When the request fails, as in setup mode, the line reads `github    unavailable: <reason>`.

With a GitHub App, the lines under it give the latest check of the App's access to the repositories in the registry, from `GET /api/github/access`. The check doesn't run again for `usine status`. Without a problem:

```text
  github    usine-acme[bot], GitHub App
            access ok, checked 3m ago
```

With problems, each one has a line with the cause and the fix, then a line with the link to the page where you make the fix. This is the same text as the **GitHub access** entry in **Needs attention**:

```text
  github    usine-andril[bot], GitHub App
            1 access problem, checked 1m ago
            GitHub App can't be installed on Humans-Connexion. andril-huco owns the App, and Humans-Connexion owns Humans-Connexion/OSports_Odoo. GitHub installs a private App only on the account that owns it. Transfer the App to Humans-Connexion under Advanced in the App settings, then ask an owner of Humans-Connexion to install it. To create another App under Humans-Connexion instead, stop usine and run usine replace-github-app.
            Open advanced settings: https://github.com/settings/apps/usine-andril/advanced
```

Before the first check ends, the line reads `access not checked yet`. When the access can't be read, it reads `access unavailable: <reason>`. When the running engine reports a problem that this `usine` version doesn't know, the count includes it, and a last line points to **Needs attention** in the web UI. A personal identity has no access line. See [Fix GitHub access](/guides/fix-github-access/) for each problem.

When the running instance has plugins that aren't loaded, the `plugins` line names them, from `GET /api/configuration/plugins`. **Needs attention** shows the reason for each one. There is no line when all plugins are loaded:

```text
  plugins   sentry isn't loaded
```

When the request fails, the line reads `plugins   unavailable: <reason>`. When the running instance is of an earlier release that doesn't list its plugins, it reads `plugins   unknown: the running usine is older than this CLI's release`.

## usine stop

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `--wait` | flag | off | Wait until every running attempt finishes before stopping. |
| `--timeout` | integer seconds > 0 | `360`, or no limit with `--wait` | Longest wait for the instance to exit. |

```sh
usine stop
```

Starts no other attempt, stops after a [short handover](/guides/upgrade-an-instance/#what-happens-to-running-attempts), and prints how many attempts stay unfinished, once the instance has exited. The next start resumes them. An instance that had to be killed, or that runs an older release, leaves no count, and the command says so.

If the instance still runs after the timeout, the command sends a second signal, which skips the rest of the handover, and then `SIGKILL`. With `--wait`, the timeout only ends the command, and the instance keeps waiting. To stop such an instance without waiting longer, run `usine stop`.

### Shutdown

Ctrl+C or `SIGTERM` starts the same handover. A second signal skips it. `usine stop --wait` waits at most `settings.max_attempt_minutes` for the running attempts when that setting is set.

## usine restart

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `--wait` | flag | off | Wait until every running attempt finishes before the restart. |
| `--timeout` | integer seconds > 0 | as for `usine stop`, then `120` for the start | Longest wait for the instance to exit, and for the new process to listen or log a line. |

```sh
usine restart
```

Restarts a running instance while keeping its launch flags, reloading `.env`, and verifying gateway credential variables before stopping. Stops the instance as `usine stop` does, and returns once the new process meets the [background start](#background-start) readiness check.

## usine upgrade

| Argument or option | Type | Default | Description |
| --- | --- | --- | --- |
| `<version>` | registry version, range, or tag | configured channel, or `latest` for unmanaged global installs | Release to install (mutually exclusive with `--channel`). |
| `--channel` | `latest` or `next` | configured channel, or `latest` for unmanaged global installs | npm channel for this command (mutually exclusive with `<version>`). |
| `--check` | flag | off | Print current and available versions without changing anything. |
| `--wait` | flag | off | Upgrade only after every running attempt finishes. |
| `--timeout` | integer seconds > 0 | as for `usine restart` | Longest wait for each stop and start of a local pin upgrade. |

```sh
usine upgrade --check
usine upgrade
```

For an instance-local pin or a managed global installation, `usine upgrade` uses `settings.upgrade_channel` (`latest` by default). For a local pin, the CLI reads the stored setting even when the instance is stopped. If it can't read the setting, it logs a warning and uses `latest`.

With a local pin, `--check` shows the channel and its newest release. If the pin or the installed release is newer, `usine upgrade` leaves the pin unchanged and exits with status 0. An explicit `<version>` or `--channel` overrides the setting for one command.

On a local pin and on a managed global installation, `usine upgrade <version>` and `usine upgrade --channel <channel>` refuse a release older than the installed one and exit with status 1. With `--check`, they print the refusal and exit with status 0. To go back, [restore a backup](/guides/restore-instance-state/).

For an unmanaged global installation, `usine upgrade --check` defaults to `latest`. You can check a release, but `usine upgrade` can't install it.

For systemd- or launchd-managed global installations, `usine upgrade` triggers the upgrade helper, which downloads the package, stops the instance after its handover, backs up databases, installs, restarts, checks `/api/version` and `/api/ready`, and rolls back on failure; monitor progress in **Instance > Settings** and the helper logs. For instance-local package pins (`create-usine`), `usine upgrade` stops the instance, backs up stores in `.usine/backups/`, updates and commits the pin and lockfile (and `pnpm-workspace.yaml` if the install changed it), and restarts if running. It keeps the version of each plugin. The restart runs the `@usine/server` that the pin installed. If the restarted instance runs another version, the command fails, names both versions and the script that ran, and prints the rollback steps. Before it installs, it refuses a release whose `@usine/plugin` version a declared plugin doesn't accept, and writes the `overrides` entries of the plugins of the previous major that the release serves through an adapter. See [Upgrade an instance](/guides/upgrade-an-instance/#upgrade-an-instance-that-declares-plugins).

## usine backup

| Argument | Type | Default | Description |
| --- | --- | --- | --- |
| `<path>` | new file path | required | Destination for the runtime database backup. |

```sh
usine backup /backups/instance.sqlite
```

Creates a compact `VACUUM INTO` snapshot of `.usine/runtime.sqlite` with owner-only permissions while the orchestrator runs, refusing existing paths and requiring a directory that supports hard links. Excludes `.env`, credentials, and recovery files; see [Back up instance state](/guides/back-up-instance-state/).

## usine export-run

| Argument or option | Type | Default | Description |
| --- | --- | --- | --- |
| `<runId>` | run ID | required | Run to export from the runtime store. |
| `-o`, `--output` | new file path | URL-encoded `run-<runId>.json` | Destination file path. |

```sh
usine export-run <run-id> --output /evidence/run.json
```

Reads `.usine/runtime.sqlite` directly without starting the orchestrator and writes a mode `0600` JSON file containing `version`, `exportedAt`, `snapshot`, and `transcript`.

## usine replace-github-app

| Argument | Type | Default | Description |
| --- | --- | --- | --- |
| none | none | none | Move the GitHub App credentials aside so that setup creates another App. |

```sh
usine stop
usine replace-github-app
usine up
```

Renames `.usine/github-app.json` to `.usine/github-app.replaced-<UTC time>.json`, such as `.usine/github-app.replaced-20261208T143005Z.json`, with mode `0600`, and removes `.usine/github-app-setup`. It prints `Moved the GitHub App credentials to <path>. Run usine up and create the new App in setup.` The next `usine up` opens setup on **Connect GitHub** with **Create a GitHub App** selected and **Organization** filled in when an organization owns the repositories; **Use my GitHub login** stays available. To keep the App and only change its private key, paste its credentials with the new key under **I already have an App**. In setup mode, **Create another App** on a **GitHub App can't be installed on** or **GitHub rejected the credentials of App** problem does the same without stopping usine. See [Create another App](/guides/fix-github-access/#create-another-app).

The command changes nothing and exits with status `1` when:

- `usine up` runs in the folder: `usine is running in <folder>. Stop it with usine stop, then run usine replace-github-app again.`
- The folder has no credential file: `No GitHub App credentials in <folder>/.usine/github-app.json.`
- `USINE_GITHUB_APP_ID` or `USINE_GITHUB_PRIVATE_KEY` is set in the environment or `.env`, because they override the file: `USINE_GITHUB_APP_ID and USINE_GITHUB_PRIVATE_KEY set this instance's App. Unset them to create another App.`

The backup file contains the old App's private key and secrets. Delete it after the new App works.

## usine sign-in

| Argument | Type | Default | Description |
| --- | --- | --- | --- |
| `<origin>` | instance origin | Running instance record, then `USINE_ORIGIN`, then the local address from `USINE_HOST` and `USINE_PORT` | Instance that issues the device token. |
| `--browser` | flag | selected on a graphical desktop | Open the authorization page and wait up to ten minutes for a loopback return. |
| `--code` | flag | selected over SSH or on Linux without a display | Use GitHub device authorization. Requires a GitHub App. |

```sh
usine sign-in https://usine.example.com
```

Prints the issued bearer token once. See [Create a device token](/guides/create-a-device-token/).

## usine sign-in-link

| Argument | Type | Default | Description |
| --- | --- | --- | --- |
| none | none | local running instance | Issue a one-time browser sign-in URL (valid for ten minutes) using `.usine/admin-token`. |

```sh
usine sign-in-link
```

When the instance has no UI URL, the command prints the bare token. Paste it into the browser authorization page. Requires a regular `.usine/admin-token` file owned by the current user with mode `0600`. In a folder where usine never started, the command prints `usine is not running here. Start it with usine up.` With a [personal identity](/guides/use-your-github-login/), the link is the only way to sign in, and it signs in as the GitHub account of the token. See [Access](/reference/access/).

## usine create-issue

```sh
usine create-issue <project> <owner/repo> --title <title> --body <body> [--lane <lane>] [--origin <url>]
```

Creates a GitHub issue in a repository of the named project and prints the issue URL. Pass the project ID and the full repository name. Use `--body ""` for an empty body. To apply labels and trigger matching loops in the same request, pass a writable lane ID or exact, unique name.

```sh
usine create-issue tools acme/api --title "Add online backups" --body "Keep reads available during backup." --lane Ready
```

Run the command from the running instance folder to use its local admin token. For a remote instance, pass `--origin` and set `USINE_TOKEN` to a device token with `operate` on the project. A token with an operation ceiling needs `operator.createIssue`.

## usine rerun-workflow

```sh
usine rerun-workflow <owner/repo> <run-id> [--failed] [--origin <url>]
```

Reruns a GitHub Actions workflow for a pull request or the default branch of a project repository. Use the numeric run ID from the workflow URL. The command repeats every job by default. Pass `--failed` to repeat only failed jobs and their dependents.

Run the command from the running instance folder to use its local admin token. For a remote instance, pass `--origin` and set `USINE_TOKEN` to a device token with `operate` access on the project. A token with an operation ceiling needs `operator.rerunWorkflow`.

For example, `usine rerun-workflow acme/api 43098104121` requests a rerun and prints the GitHub link. See [CI wait behavior](/guides/review-fix-loops/#ci-wait-behavior) for permissions, limits, and completion labels.

## usine mcp

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `--origin <url>` | instance origin | local running instance | Instance whose operator API to expose over stdio MCP (uses `USINE_TOKEN` with `--origin`, or `.usine/admin-token` without it). |

```sh
USINE_TOKEN=<token> usine mcp --origin https://usine.example.com
```

Loads `/api/openapi.json` and the token's session at startup, exposing only the operations allowed by that token over stdio while logging to standard error. Tokens are sent only to the configured origin. See [Connect an MCP client](/guides/connect-an-mcp-client/).

## usine computer

| Argument | Type | Default | Description |
| --- | --- | --- | --- |
| `<instance-url>` | instance origin | required | Instance whose supervisor turns this computer runs for you. |
| `--name` | text, up to 100 characters | host name | Name of the computer on the instance. After you rename the computer there, that name stays. |
| `--claude` | path | `claude` on your login shell's `PATH` | Claude Code binary to run. The command fails if the path has no program. |
| `--codex` | path | `codex` on your login shell's `PATH` | Codex binary to run. The command fails if the path has no program. |
| `--data` | folder | `~/.usine/computer/<hash>`, with a hash of the instance's scheme, host, and port and of the computer's ID | Folder for conversation folders, sources, and the home folder of usine's Codex. While another running link has the default folder, as with two accounts and one ID, the command uses `<hash>-2`, and so on. If another running link uses the folder that you set, the command fails. usine removes only files that it made there. With `--claude` or `--codex`, the command fails if programs can't run from this folder, or if its path contains `:`, or `;` on Windows. |
| `--id` | letters, digits, `-`, and `_`, up to 100 characters | created once, in the file `id` of the folder in `--data`, or in `~/.usine/computer/<hash>.id` with a hash of the instance's scheme, host, and port | ID of the computer on the instance. After you remove the computer, the instance refuses this ID. |
| `--report` | flag | off | Writes each change of the connection to standard output, as one JSON object per line: `Connected`, `Disconnected`, `Turns` with the number of open turns, and `Ended` with a `reason` and a `message`. The command also ends when its standard input closes. The desktop app uses it. |

```sh
printf '%s\n' "$USINE_TOKEN" | usine computer https://usine.example.com
```

Reads your device token from the first line of standard input, connects to the instance, and runs your supervisor turns with the Claude Code or Codex sign-in on this computer. It logs to standard error and runs until you stop it. After a lost connection, it connects again with increasing delays of up to 30 seconds. It then sends its last report of Claude Code and Codex if that is less than 10 minutes old, and checks both again once it's connected. Each check reads the `PATH` of your login shell again. It exits with an error when the instance refuses the token, when you removed the computer from the instance, when another process connects with the same ID, when you already have 20 computers on the instance, or when the two sides speak different protocol versions; the message then says which side to update. See [Run the supervisor on your computer](/guides/run-the-supervisor-on-your-computer/).

```sh
usine computer check
usine computer sign-in claude
```

`usine computer check` prints what usine finds about Claude Code and Codex on this computer, as one line of JSON: the path, the version, the minimum version, the kind of sign-in, the models, whether the agent can run (`available`), and what the apps show about it (`line`). It needs no instance and calls no model. `usine computer sign-in claude|codex` starts the sign-in of that agent in your terminal. Both take `--claude`, `--codex`, and `--data`.

## Configuration commands

See [`usine config`](/reference/configuration/config/) for `export`, `import`, `edit`, and `log`.

When a release has new migrations for the engine's or the configuration's tables, `usine config` exits without a change until `usine up` has migrated the database. Other migrations, such as those of conversations, don't stop it.

## usine plugin

Run these commands in the instance folder, while usine runs or while it is stopped. A change applies at the next start. When the plugin has an entry, `usine plugin add` prints the command that applies the change: `usine restart`, or `usine up` while usine is stopped. Without an entry, it prints the command that creates one. `usine plugin remove` prints `usine restart`, and only while usine runs. In a folder that installs the server itself, the commands are in the form that works there, such as `npm run usine -- restart` or `pnpm usine restart`. See [Install a plugin](/guides/install-a-plugin/).

When a release has new migrations for the engine's or the configuration's tables, `usine plugin remove` also exits without a change until `usine up` has migrated the database. So does `usine plugin add` when it would store an entry.

### usine plugin add

| Argument or option | Type | Default | Description |
| --- | --- | --- | --- |
| `<source>` | npm package or Git repository | required | `<package>`, `<package>@<version or tag>`, `github:<owner>/<name>`, `https://github.com/<owner>/<name>`, or `git+file://<absolute path>` for a repository on the same computer. A repository can end with `#<tag, branch, or commit>`. |
| `--entry` | file | omitted | YAML file with the plugin's settings and secrets, to use instead of the editor. Its path is relative to the instance folder. |
| `EDITOR` | environment command | required without `--entry` | Editor that opens the plugin's settings. Without a terminal, the command opens none. |

```sh
usine plugin add @usine/plugin-sentry
usine plugin add github:acme/usine-plugin-foo#v1.0.0
usine plugin add "git+file://$HOME/usine-plugin-foo#v1.0.0"
```

Installs the plugin in the `plugins` folder with npm, loads it once, and stores its settings. It doesn't change the instance's `package.json`. Without a version, it takes the newest release whose range on `@usine/plugin` accepts the server's version, or the newest prerelease when no release does. When the plugin has an entry, the command replaces its version and keeps the entry. For an npm package whose version is already installed, it writes the package's files again, which repairs damaged ones. For the same repository and ref, it installs the commit in the lockfile again. Another ref replaces the commit.

When the command refuses the plugin, the installed plugins stay as they were. When you leave the editor without saving, or the settings are invalid, the plugin is installed without an entry. `usine config edit plugin <name>` then adds one. A plugin that ships with usine, such as `@usine/plugin-github`, is never installed.

The first command that stores the configuration, such as `usine up` or `usine config`, imports the folder's configuration files. When storing an entry is that first import and the folder has a `usine.yaml`, `usine plugin add` prints `Stored usine.yaml.` Later edits of `usine.yaml` have no effect: change the configuration with [`usine config`](/reference/configuration/config/).

### usine plugin list

```text
NAME      PACKAGE                 VERSION  SOURCE   DECLARED
github    @usine/plugin-github    0.0.0    bundled  no
schedule  @usine/plugin-schedule  0.0.0    bundled  no
webhook   @usine/plugin-webhook   0.0.0    bundled  no
echo      usine-plugin-echo       0.1.0    npm      yes
```

`SOURCE` is `bundled`, `npm`, the repository that the plugin comes from, or `instance package.json` for a plugin that you installed in the instance folder with your package manager. `DECLARED` is `yes` when the configuration has an entry for the plugin. The server loads a bundled plugin without one. When the package of a plugin is missing, `VERSION` is `-`, and the command prints the `usine plugin add` command that installs it. To read the name of a plugin that only the instance's `package.json` lists, the command loads the plugin.

A row ends with `not loaded` when the plugin isn't loaded in the running instance. While the instance is stopped, the command loads the plugins itself, and marks each one that doesn't load.

```text
sentry    @usine/plugin-sentry    0.1.0    npm      yes       not loaded
```

### usine plugin remove

| Argument | Type | Default | Description |
| --- | --- | --- | --- |
| `<name>` | plugin name | required | Plugin to remove, as `usine plugin list` shows it. |

```sh
usine plugin remove echo
```

Removes the plugin's entry and its package. While a loop or a supervisor rule, paused or not, listens to one of the plugin's streams, the command names them and changes nothing. A package that the instance's `package.json` lists stays there. If the `plugins` folder doesn't also have the package, the command prints the one that removes it, such as `npm remove usine-plugin-echo`. Before the first import, the removal also imports the folder's configuration files.

## Environment variables

| Variable | Type | Default | Description |
| --- | --- | --- | --- |
| `USINE_LAUNCHD_SERVICE` | `gui/<uid>/<label>` | none | LaunchAgent target for supervised macOS lifecycle commands. |
| `USINE_PORT` | integer, 1–65535 | `7331` | HTTP port when `--port` is omitted. |
| `USINE_HOST` | address | `127.0.0.1` | Listen address when `--host` is omitted. |
| `USINE_ORIGIN` | origin | listen address or loopback for wildcard addresses | Public API address when `--origin` is omitted. |
| `USINE_UI_URL` | origin | server origin if serving the UI | Public UI address when `--ui-url` is omitted. |
| `USINE_WEB` | path | installed web package | Web build directory when `--web` is omitted. |
| `USINE_NO_WEB` | `1` | off | Equivalent to `--no-web`. |
| `USINE_ALLOW_INSECURE_HTTP` | `1` | off | Equivalent to `--allow-insecure-http`. |
| `USINE_LOG_LEVEL` | log level | `info` | Minimum log level when `--log-level` is omitted. |
| `USINE_ALLOW_VOLATILE_INSTANCE` | `1` | off | Equivalent to `--allow-volatile-instance`. |
| `USINE_TOKEN` | secret string | none | Bearer token sent by `usine mcp --origin`. |
| `TMPDIR` | path | OS default | Additional directory treated as temporary storage by the volatile-instance check. |
| `USINE_GITHUB_APP_ID` | positive integer | App secrets file | GitHub App ID. |
| `USINE_GITHUB_PRIVATE_KEY` | PEM string | App secrets file | GitHub App RSA private key (PEM). |
| `USINE_GITHUB_CLIENT_ID` | string | App secrets file | GitHub App OAuth client ID. |
| `USINE_GITHUB_CLIENT_SECRET` | secret string | App secrets file | GitHub App OAuth client secret. |
| `USINE_GITHUB_WEBHOOK_SECRET` | secret string | none | Conventional variable for the GitHub App's webhook secret. usine reads it when [`plugins.github.secrets.webhook_secret`](/reference/configuration/plugins/#github-plugin) names it. |
| Plugin secret variables | secret strings | required when mapped | Variables that a plugin entry's `secrets` names. See [Plugins](/reference/configuration/plugins/). |
| `USINE_GITHUB_TOKEN` | secret string | none | GitHub token of a [personal identity](/guides/use-your-github-login/); when unset, usine runs `gh auth token`. |
| `CLAUDE_CONFIG_DIR` | path | `~/.claude` | Configuration and credential directory for local Claude Code sessions. |
| `CODEX_HOME` | path | `~/.codex` | Configuration and credential directory for local Codex sessions. |
| `PI_CODING_AGENT_DIR` | path | `~/.pi/agent` | Configuration and credential directory for local Pi sessions. |
| `USINE_ANTIGRAVITY_HOME` | path | `~/.gemini` | Configuration and session state directory for local Antigravity sessions (`antigravity-cli/settings.json` and saved sessions). |
| `USINE_UPGRADE_BACKUP_DIR` | absolute path | `.usine/upgrade/` | Custom backup directory for the systemd or launchd upgrade helper service. |
| `USINE_UPGRADE_BACKUP_KEEP` | integer ≥ 1 | `3` | Number of successful managed-upgrade backups to keep. |
| `USINE_UPGRADE_BACKUP_HOOK` | absolute executable path | none | Optional post-upgrade hook invoked by the upgrade helper to archive backups off-host. |
| Worker credential variables | secret strings | required when configured | Provider tokens, API keys, gateway admin tokens, and Access credentials referenced by worker definitions. |
| `HTTPS_PROXY`, `HTTP_PROXY` | proxy URL | Pi's global `httpProxy` setting, then none | Proxy for the requests that `usine up` sends to GitHub, during setup and afterward. See [Proxy selection](#proxy-selection). Set these variables in the environment of the process; `usine up` doesn't read them from `.env`. |
| `NO_PROXY` | comma-separated hosts | none | Hosts that these requests reach without the proxy. The lowercase name takes precedence, even when it's empty. Set it in the environment of the process, not in `.env`. |
| `OTEL_RESOURCE_ATTRIBUTES` | percent-encoded `key=value` list | empty | Extra OpenTelemetry resource attributes when tracing is enabled. |

Child processes receive a restricted environment rather than all orchestrator secrets.

### Proxy selection

For the proxy variables, an empty value differs from an unset variable. `usine up` selects the proxy in this order:

1. If `HTTPS_PROXY` or `HTTP_PROXY` is unset, it takes the value of Pi's global `httpProxy` setting. An empty variable stays empty.
2. If the lowercase `https_proxy` or `http_proxy` is set, even to an empty value, it replaces the uppercase variable.
3. HTTPS requests, such as those to GitHub, use the resulting HTTPS value. If that value is empty or unset, they use the resulting HTTP value. If both are empty or unset, they use no proxy.

For example, with `HTTP_PROXY` and Pi's setting both set and the lowercase names unset, HTTPS requests use Pi's proxy when `HTTPS_PROXY` is unset, and `HTTP_PROXY` when `HTTPS_PROXY` is empty. To use no proxy, set both `HTTPS_PROXY` and `HTTP_PROXY` to an empty value, and leave the lowercase names unset or empty.

### Environment file

Every command reads `.env` in the instance folder, with shell environment variables taking precedence and empty values treated as unset, except for the [proxy variables](#proxy-selection). Lines use `KEY=value` (with optional `export` prefix); quote values containing `#`. Single, double, and backtick quotes are supported (`\n` expands to a newline in double quotes), and `$` substitutions stay literal. Keep `.env` at mode `0600` and excluded from Git; restart the orchestrator after editing it.

### Reload

Sending `SIGHUP` to the orchestrator requests a reread of stored configuration from `.usine/runtime.sqlite` (it does not import files or reread `.env`). See [Revision application](/reference/configuration/config/#revision-application).

## Exit status

| Status | Meaning |
| --- | --- |
| `0` | Command succeeded or help printed. |
| `1` | Invalid usage, refused operation, timeout, or operational error on stderr. |
| `3` | `usine status` found no running process owning the instance. |
| `130` | Foreground orchestrator stopped by `SIGINT` or `SIGTERM`. |

## usine-gateway

The `@usine/gateway` package provides the standalone `usine-gateway` binary (no arguments), logging one JSON object per line. Refused proxy requests include `x-usine-gateway-refusal` and strip `cookie` headers plus `key`, `$key`, and `access_token` query parameters before forwarding upstream; provider redirects return directly to the worker.

Environment files listed in `USINE_GATEWAY_ENVIRONMENT_FILES` override process variables (later files win). Upstream URLs must use `https://` (or `http://` on loopback).

| Variable | Type | Default | Description |
| --- | --- | --- | --- |
| `USINE_GATEWAY_ENVIRONMENT_FILES` | colon-separated paths | none | Environment files (`KEY=value` per line) read in order, overriding process environment variables. |
| `USINE_GATEWAY_DOMAIN` | string | required | Private DNS domain matching `gateway.domain` in worker configuration. |
| `USINE_GATEWAY_ADMIN_TOKEN` | string (≥ 32 chars) | required | Bearer token for the admin API, matching the orchestrator's `admin_token_env` variable. |
| `USINE_GATEWAY_CALLER_KEY` | string (≥ 32 chars) | required | HMAC signing key for caller tokens (kept exclusively on the gateway). |
| `USINE_GATEWAY_EGRESS_ALLOWLIST` | path | `/etc/usine-gateway/egress-allowlist` | Allowed forward-proxy hosts (`host` or `*.domain`, optional `:port`; defaults to ports 443 and 80; `#` comments). |
| `ANTHROPIC_API_KEY` | string | none | Anthropic API key for Claude Code (mutually exclusive with `USINE_GATEWAY_ANTHROPIC_SUBSCRIPTION_TOKEN`). |
| `USINE_GATEWAY_ANTHROPIC_SUBSCRIPTION_TOKEN` | string | none | Claude subscription token from `claude setup-token` (valid for one year). |
| `OPENAI_API_KEY` | string | none | OpenAI-compatible API key for Codex, Pi, and OpenCode (mutually exclusive with `USINE_GATEWAY_CHATGPT_AUTH_FILE`). |
| `GEMINI_API_KEY` | string | none | Google Gemini API key for Antigravity and OpenCode. |
| `OPENCODE_GO_API_KEY` | string | none | OpenCode Go API key for OpenCode. |
| `USINE_GATEWAY_CHATGPT_AUTH_FILE` | absolute path | none | Path to a writable Codex `auth.json` with a ChatGPT login that the gateway refreshes in place. |
| `USINE_GATEWAY_ANTHROPIC_UPSTREAM` | URL | `https://api.anthropic.com` | Base URL for Anthropic requests. |
| `USINE_GATEWAY_OPENAI_UPSTREAM` | URL | `https://api.openai.com` | Base URL for OpenAI API-key requests. |
| `USINE_GATEWAY_CHATGPT_UPSTREAM` | URL | `https://chatgpt.com/backend-api/codex` | Base URL for ChatGPT login requests. |
| `USINE_GATEWAY_GOOGLE_UPSTREAM` | URL | `https://generativelanguage.googleapis.com` | Base URL for Google Gemini API requests. |
| `USINE_GATEWAY_PROXY_HOST`, `USINE_GATEWAY_PROXY_PORT` | host, port `0`–`65535` | `127.0.0.1`, `80` | Reverse proxy listener for worker GitHub and model traffic. |
| `USINE_GATEWAY_EGRESS_HOST`, `USINE_GATEWAY_EGRESS_PORT` | host, port `0`–`65535` | `127.0.0.1`, `3128` | Forward proxy listener. |
| `USINE_GATEWAY_ADMIN_HOST`, `USINE_GATEWAY_ADMIN_PORT` | host, port `0`–`65535` | `127.0.0.1`, `7070` | Admin API listener (forwarded over SSH by the executor). |

`systemctl reload usine-gateway` (`SIGHUP`) reloads provider credentials, upstreams, and the egress allowlist without dropping active tunnels; domain, listener, admin-token, and caller-key changes require a restart. See [Configure a gateway](/guides/configure-a-gateway/).
