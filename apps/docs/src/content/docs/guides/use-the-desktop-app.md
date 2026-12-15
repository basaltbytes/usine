---
title: Use the desktop app
description: Install and update the native usine desktop app, manage local and remote connections, sign in through your browser, and set up a local instance.
---

Operate local instance folders and remote usine instances from a native desktop window on macOS, Windows, and Linux. The desktop app (`apps/rune`, built with Rust and Rune) manages a local `@usine/server` process for local folders and connects to remote instances over HTTPS.

## Prerequisites

- **macOS**: macOS 14 (Sonoma) or later for packaged builds
- **Linux and Windows**: Rust (`cargo` and `rustc`) to build and run from source
- **Remote instances**: an instance [exposed over HTTPS](/guides/expose-an-instance/) and an enrolled member account (no local Node.js or CLI required)
- **Local instances**: Node.js 22.22 or later and `@usine/server` on your login shell `PATH` (`npm install -g @usine/server@<version>`), built from the repository with pnpm, or passed with `--server-entry`

## Install

### macOS (Apple Silicon and Intel)

Install the signed and notarized app with either a disk image or Homebrew:

- **Disk image (`.dmg`)**: Download `usine-<version>-macos-arm64.dmg` (Apple Silicon) or `usine-<version>-macos-x64.dmg` (Intel) from the [GitHub Releases](https://github.com/basaltbytes/usine/releases) page, open it, and drag **Usine.app** into `/Applications`.
- **Homebrew**:

  ```sh
  brew install --cask basaltbytes/tap/usine
  ```

Connecting to a remote usine instance requires no local Node.js or CLI installation. To open a local instance folder, install Node.js 22.22 or later and a [compatible](#version-compatibility) `@usine/server` release on your login shell `PATH` (or pass `--server-entry <path>`):

```sh
npm install -g @usine/server@<version>
```

### Linux and Windows

Build and [run the desktop app from source](#run-from-source) with Cargo. Native installers for Linux and Windows follow in upcoming releases.

## Run from source

1. If you connect to local instance folders, install dependencies and build `@usine/server` from the repository root:

   ```sh
   pnpm install
   pnpm exec turbo run build --filter=@usine/server
   ```

   For remote connections only, you can build just the API with `pnpm install` and `pnpm exec turbo run build --filter=@usine/api`. This generates the fingerprint that Cargo embeds in the app. A Cargo build without the fingerprint requires an exact release match.

2. Build and launch the desktop app:

   ```sh
   cargo run --manifest-path apps/rune/Cargo.toml --release
   ```

   Without arguments, the app reopens your last active connection or prepares a local instance in `~/usine` on first launch.

Pass launch options after `--` when running through Cargo:

| Option | Description |
| --- | --- |
| `<instance-dir>` | Open a specific local instance folder instead of the last active connection. |
| `--origin <url>` | Connect directly to a remote `https://` instance (or an already running loopback `http://127.0.0.1:<port>` server). Cannot be combined with `<instance-dir>` or `--server-entry`. |
| `--allow-version-mismatch` | Bypass the pre-flight version check during development against a server running another version. |
| `--port <port>` | Preferred loopback port for the managed local server (defaults to `17332`; selects another free loopback port when busy). |
| `--server-entry <path>` | Explicit path to `@usine/server/dist/main.js` (also configurable with `USINE_SERVER_ENTRY`). |
| `--token-file <path>` | Read a bearer device token from a file for `--origin` and keep it in memory only (also configurable with `USINE_TOKEN`). |

For example, to connect to a remote development server running a different version:

```sh
cargo run --manifest-path apps/rune/Cargo.toml --release -- \
  --origin https://usine.example.com \
  --allow-version-mismatch
```

## Manage connections

Select **Connections…** in the sidebar footer to switch between saved local folders and remote instances, add connections, or remove old entries.

- **Local folders**: Select **Add local folder…** in **Connections…** (or **Switch folder…** in the sidebar footer while connected to a local folder) and choose a directory. If `usine.yaml` is absent, the app writes a starter `usine.yaml`, creates `agents/` and `.gitignore`, and starts `@usine/server` on loopback. Switching connections or quitting the app stops the managed local server cleanly.
- **Remote instances**: Enter an `https://` origin URL (or a loopback `http://` URL with an explicit port) and an optional display name, then select **Add & connect**.

Connection names, folder paths, and remote origins are saved in `usine-rune/config.json` under your platform's configuration directory. Bearer tokens are never written to `config.json`.

## Sign in to a remote instance

When you connect to a remote instance without a stored credential, select **Sign in in browser**:

1. The app opens the instance's authorization page in your default browser using PKCE.
2. Sign in on the instance, review the request details, and select **Approve** (see [Authorize an app or the CLI](/guides/sign-in/#authorize-an-app-or-the-cli)).
3. Your browser returns directly to the desktop app. When the desktop URL scheme is registered, the return uses `usine-desktop://auth`. When running an unbundled build without a registered scheme, the app listens on a temporary loopback HTTP address on `127.0.0.1` to receive the return.

The app stores the issued device token in your OS keychain (Keychain on macOS, Credential Manager on Windows, or Secret Service on Linux) under service `dev.usine.desktop`. If no OS keychain is available on the system, the app displays a notice and holds the token in process memory only, so you sign in again on each launch.

### Sign out

Select **Sign out** in the sidebar footer (or next to the active device token in **Connections…**):

- **Sign out & revoke token** revokes the device token on the remote server, deletes it from the OS keychain, and returns to the sign-in screen.
- **Disconnect locally** deletes the stored token from the OS keychain and closes the local session while leaving the token active on the server.

Removing a saved remote connection in **Connections…** also deletes its stored token from the OS keychain.

## Set up a local instance

When a local instance folder has no GitHub identity configured, the app opens **Factory setup** natively:

- **Create a GitHub App**: Under **Create GitHub App**, enter an App name (up to 34 characters) and an optional organization, then select **Create GitHub App**. Confirm creation on GitHub in your browser; the browser returns to the app via `usine-desktop://setup` (or a temporary loopback callback when unbundled). Install the App on the account that owns your repositories, then select **Sign in with GitHub** to enroll as the first instance admin.
- **Use a personal GitHub account**: When a local `gh` login or `USINE_GITHUB_TOKEN` is detected and every configured worker is local, select **Use personal GitHub account** to run as your own GitHub account. See [Use your GitHub login](/guides/use-your-github-login/).
- **Connect model providers**: Under **Model connections**, sign in to providers or save API keys for your worker targets.

Select **Activate factory** when GitHub setup is ready.

## Visible pages and essential mode

The desktop app reads `settings.web_pages` from the connected instance and shows the same set of screens as the browser UI:

- `essential` shows **Overview** (without **Statistics**), each project's **Board**, **Tasks**, and **Loops**, task and run pages, and **Conversations** while the supervisor is ready. Instance administration pages, project **Settings**, **Tokens**, and **Statistics** stay hidden.
- `all` shows every page permitted by your role bindings.

Changes to `settings.web_pages` apply live without restarting the app. See [Essential mode](/guides/open-the-web-ui/#essential-mode) and [Web pages](/reference/configuration/settings/#web-pages).

## Updates and release channels

Packaged desktop builds check for updates automatically in the background:

- **Stable**: checks every 4 hours
- **Next**: checks every 15 minutes

Select **Updates…** in the sidebar footer to view your installed version and active channel, check for updates manually, switch channels, or apply a staged update.

Before staging an update, the app verifies the download's exact byte size and SHA-256 digest while streaming, then verifies the OS code signature (Apple Developer ID signature, expected Team ID, bundle identifier `dev.usine.desktop`, Hardened Runtime, and notarization on macOS). Verified updates stage beside the installed bundle on the same volume. Select **Restart to update** to swap the app bundle atomically and relaunch into the new version.

### Switch between Stable and Next

The desktop app publishes two release channels, each paired 1:1 with the matching `@usine/server` npm dist-tag:

- **Stable** tracks stable `@usine/server` releases (`latest`).
- **Next** tracks prerelease `@usine/server` snapshots (`next`). After CI passes on `main`, changes to the desktop app, Mac installer, or API contract trigger a new Next build. Maintainers can also publish a Next build manually.

To switch channels, open **Updates…** in the sidebar footer, select **Stable** or **Next**, and confirm the switch. Your channel preference is saved in `usine-rune/config.json`.

The updater follows the active channel's current manifest rather than SemVer version ordering, so switching back from **Next** to **Stable** installs the current stable release cleanly.

### Install-source behavior

How updates apply depends on how you installed the app:

- **Writable macOS `.app` bundles** (including Homebrew cask installs in `/Applications`) download, verify, and swap in place.
- **Read-only or Gatekeeper App-Translocated bundles** (for example, launched directly from a mounted `.dmg` or `Downloads`) link to the `.dmg` download instead of updating in place. Move **Usine.app** to `/Applications` to enable in-place updates.
- **Package-managed installs** display **Updated by your package manager** and show the package manager upgrade command when available.
- **Source builds** launched from a repository checkout or Cargo target directory display **Updated from your source checkout**.

### Disable automatic updates

Disable update checks with an environment variable or a macOS preference:

- **Environment variable**: set `USINE_DISABLE_UPDATES=1` (also accepts `true`, `yes`, or `on`).
- **macOS user or MDM managed preference**: set boolean `DisableUpdates` to `true` in domain `dev.usine.desktop` (checked in `/Library/Managed Preferences/dev.usine.desktop` and user defaults):

  ```sh
  defaults write dev.usine.desktop DisableUpdates -bool true
  ```

## Version compatibility

One app can connect to local and remote instances on different releases, including different **Next** builds. Before sending authenticated requests, the app checks each instance’s [API versions](/reference/operator-api/#paths-and-versions).

For API 0.x, the app and instance compare fingerprints of the API and message catalog. An older instance without a fingerprint requires the exact same release of the app. Update both the app and the instance to use fingerprint matching.

If you see **Version mismatch**, compare the two releases on the screen. If the app is older, select **Check for updates…**. If the instance is older, [upgrade the instance](/guides/upgrade-an-instance/). For example, on an instance that tracks **Next**, run `usine upgrade --channel next` in the instance folder. You can also select **Switch connection…** to use another instance.

From API v1 onward, a matching API major version connects normally unless the instance requires a newer minimum client revision. An instance one API major version behind connects with a compatibility warning banner at the top of the workspace. A wider version gap blocks the connection with **App update required** (with an **Updates…** button) or **Instance upgrade required**.

To connect to a server on a different version during local development, launch with `--allow-version-mismatch`.
