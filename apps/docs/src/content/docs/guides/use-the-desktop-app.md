---
title: Use the desktop app
description: Install and update the native usine desktop app, manage local and remote connections, sign in through your browser, and set up a local instance.
---

Operate local instance folders and remote usine instances from a native desktop window on macOS, Windows, and Linux. The desktop app (`apps/rune`, built with Rust and Rune) manages a local `@usine/server` process for local folders and connects to remote instances over HTTPS.

## Prerequisites

- **macOS**: macOS 14 (Sonoma) or later for packaged builds (Apple Silicon and Intel). Packaged installers bundle Node.js and a matching `@usine/server` runtime, so local instance folders work without installing Node.js or `@usine/server` separately.
- **Linux**: glibc 2.36 or later (Debian 12+, Ubuntu 24.04+, Fedora 38+) on `x64` or `arm64` for packaged builds. Packaged archives and `.deb`/`.rpm` packages bundle Node.js and `@usine/server` for zero-setup local mode.
- **Windows** requires an x64 or Arm64 PC. The installer includes Node.js and the matching `@usine/server` runtime.
- **Remote instances**: an instance [exposed over HTTPS](/guides/expose-an-instance/) and an enrolled member account (no local Node.js or CLI required).
- **Running from source with local instances**: Node.js 22.22 or later and `@usine/server` built from the repository with pnpm, installed on your login shell `PATH`, or passed with `--server-entry`.

## Install

During the beta, the desktop app is published as pre-releases, in the newest `desktop-v<version>` release on [GitHub Releases](https://github.com/basaltbytes/usine/releases), which has the **Pre-release** label instead of **Latest**.

### macOS (Apple Silicon and Intel)

1. From the newest `desktop-v<version>` release on [GitHub Releases](https://github.com/basaltbytes/usine/releases), download the signed and notarized disk image: `usine-<version>-macos-arm64.dmg` for Apple Silicon or `usine-<version>-macos-x64.dmg` for Intel.
2. Open the disk image and drag **Usine.app** into `/Applications`.

The app includes a bundled Node.js runtime and matching `@usine/server`, so you can open local instance folders or connect to remote instances immediately. When you open a local instance folder that installs a compatible `@usine/server` in its own `node_modules` (for example, one created with `npm create usine` or declaring plugins), the desktop app runs that instance's server with its bundled Node.js runtime so plugins share dependencies with the server; otherwise, it runs the bundled `@usine/server`. To override server discovery during development, pass `--server-entry <path>` or set `USINE_SERVER_ENTRY`.

### Linux (`x64` and `arm64`)

Install the newest pre-release with the user-local installer script (recommended for in-app automatic updates) or a distribution package from the newest `desktop-v<version>` release on [GitHub Releases](https://github.com/basaltbytes/usine/releases):

- **User-local installer (auto-updating)**:

  ```sh
  curl -fsSL https://github.com/basaltbytes/usine/releases/download/desktop-next/install-linux.sh | sh -s -- --channel next
  ```

  The installer verifies exact byte size, SHA-256 digest, and the Ed25519 signature, installs into `~/.local/share/usine-rune/versions/<version>`, links `~/.local/bin/usine-rune`, and registers desktop icons and the `usine-desktop://` handler.
- **Debian / Ubuntu (`.deb`)**: Download `usine-<version>-linux-<arch>.deb` from that release and install with `sudo apt install ./usine-<version>-linux-<arch>.deb`.
- **Fedora / RHEL (`.rpm`)**: Download `usine-<version>-linux-<arch>.rpm` from that release and install with `sudo dnf install ./usine-<version>-linux-<arch>.rpm`.

### Windows

1. In Windows **Settings > System > About**, check **System type**.
2. Open the newest `desktop-v<version>` release on [GitHub Releases](https://github.com/basaltbytes/usine/releases). Download `usine-<version>-windows-x64-setup.exe` for an x64 PC or `usine-<version>-windows-arm64-setup.exe` for an Arm64 PC.
3. Run the installer and open **Usine** from the Start menu. Setup installs the app for your Windows account in `%LOCALAPPDATA%\usine-rune` without administrator privileges.

The app checks for updates automatically. Select **Restart to update** when an update is ready. To remove the app, uninstall **Usine** from Windows **Settings > Apps**. Your settings, logs, and instance folders stay on disk.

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

   Without arguments, the app reopens your last active connection. On a clean first launch with no saved connections, it opens a welcome screen where you can connect to a remote instance or open a local instance folder (`~/usine` or a folder you choose).

Pass launch options after `--` when running through Cargo:

| Option | Description |
| --- | --- |
| `<instance-dir>` | Open a specific local instance folder instead of the last active connection. |
| `--origin <url>` | Connect directly to a remote `https://` instance (or an already running loopback `http://127.0.0.1:<port>` server). Cannot be combined with `<instance-dir>` or `--server-entry`. |
| `--allow-version-mismatch` | Bypass the pre-flight version check during development against a server running another version. |
| `--port <port>` | Preferred loopback port for the managed local server (defaults to `17332`; selects another free loopback port when busy). |
| `--server-entry <path>` | Explicit path to `@usine/server/dist/main.js` (also configurable with `USINE_SERVER_ENTRY`). |
| `--color-theme <theme>` | Use a [theme](#change-app-settings) for this launch, such as `catppuccin-latte`, and keep the saved one. |
| `--token-file <path>` | Read a bearer device token from a file for `--origin` and keep it in memory only (also configurable with `USINE_TOKEN`). |
| `--no-plugins` | Start without `init.js` and without desktop plugins. |
| `--plugin-dir <folder>` | Add one [desktop plugin](/guides/write-a-desktop-plugin/) folder for this launch. It replaces an installed plugin with the same ID. |

For example, to connect to a remote development server running a different version:

```sh
cargo run --manifest-path apps/rune/Cargo.toml --release -- \
  --origin https://usine.example.com \
  --allow-version-mismatch
```

## Manage connections

Select your account at the bottom of the sidebar and choose **Connections…**, or select the instance name in the status bar. From there, switch between saved local folders and remote instances, add connections, or remove old entries.

- **Local folders**: Select **Add local folder…** in **Connections…** and choose a directory. If `usine.yaml` is absent, the app writes a starter `usine.yaml`, creates `agents/` and `.gitignore`, and starts `@usine/server` on loopback. Switching connections or quitting the app stops the managed local server, which first [hands its runs over](#close-the-window-or-quit).
- **Remote instances**: Enter an `https://` origin URL (or a loopback `http://` URL with an explicit port) and an optional display name, then select **Add & connect**.

The app uses HTTP/2 when the remote server offers it and also supports HTTP/1.1. It requests Brotli or gzip compression for API responses. The live event stream stays uncompressed.

If a remote instance doesn't answer when the app connects, for example because it restarts for an upgrade, the app shows **Reconnecting to remote instance** and keeps trying for five minutes. It does this when the address refuses the connection, times out, or answers with HTTP 502, 503, or 504. You can open **Connections…** in the meantime. After five minutes, or at once for most other errors, the app shows the error and **Retry connection**. If the instance rejects the saved token, the app opens sign-in instead. If the app and the instance use incompatible APIs, the app shows which side to update. If an open app loses its connection, the page stays open, and the app reconnects and updates it when the instance is back.

Connection names, folder paths, and remote origins are saved in `usine-rune/config.json` under your platform's configuration directory. Bearer tokens are never written to `config.json`.

## Sign in to a remote instance

When you connect to a remote instance without a stored credential, select **Sign in in browser**:

1. The app opens the instance's authorization page in your default browser using PKCE.
2. Sign in on the instance, review the request details, and select **Approve** (see [Authorize an app or the CLI](/guides/sign-in/#authorize-an-app-or-the-cli)).
3. Your browser returns directly to the desktop app. When the desktop URL scheme is registered, the return uses `usine-desktop://auth`. When running an unbundled build without a registered scheme, the app listens on a temporary loopback HTTP address on `127.0.0.1` to receive the return.

The instance issues a device token so the app can reconnect without opening your browser. The app saves a separate token for each connection in Keychain on macOS, Credential Manager on Windows, or Secret Service on Linux. It saves each token with the server that issued it and sends it only there, so you sign in again after you change the `origin` of a connection in `config.json`. The app doesn't use a token that a version before this one saved, so sign in once after you update. If the app can't access the keychain, it shows a notice and keeps the token in memory until you quit. Sign in again the next time you open the app.

### Recognize a macOS Keychain prompt

When Usine reconnects, macOS may ask for permission to read **Usine – Remote instance sign-in**. An entry from an earlier version can have the label `dev.usine.desktop`. The app doesn't use the token in it, and your next sign-in to that connection replaces the token and updates the label.

This request covers only the device token for the remote instance shown in Usine. It doesn't give Usine access to your model provider credentials. If you recognize the connection, select **Allow** for this request or **Always Allow** for future requests from Usine for this item. If you don't recognize it, select **Deny** and check the instance URL in **Connections…**.

### Sign out

Select your account at the bottom of the sidebar and choose **Sign out** (or select **Sign out** next to the active device token in **Connections…**):

- **Sign out & revoke token** revokes the device token on the remote server, deletes it from the OS keychain, and returns to the sign-in screen.
- **Disconnect locally** deletes the stored token from the OS keychain and closes the local session while leaving the token active on the server.

Removing a saved remote connection in **Connections…** also deletes its stored token from the OS keychain.

## Set up a local instance

When a local instance folder has no GitHub identity, the app opens **Factory setup**. Choose a GitHub App or a personal login.

### Create a GitHub App

Enter an App name of up to 34 characters. If one organization owns all the repositories in the registry, the app fills in **GitHub organization**. For a personal account, leave the field blank and sign in to GitHub as the repository owner. One installation covers one account. If the registry lists several owners or GitHub can't find an account, [change the registry](/guides/fix-github-access/#change-the-registry) before creating the App.

Select **Create GitHub App** and confirm in your browser. The browser returns to the app through `usine-desktop://setup` or a temporary loopback callback. Install the App on the account that owns your repositories. The desktop app checks the installation automatically. Each access problem has its own row with the available actions. After fixing a problem, select **Check installation** to check immediately. Select **Sign in with GitHub** to enroll as the first instance admin.

If credentials are missing, paste the contents of your saved `github-app.json` into **Restore GitHub App credentials** and select **Restore credentials**. If GitHub rejects the credentials or the App belongs to another account, select **Create another App** before activation. Confirm **Set aside credentials** to move the old file to a backup. The old App stays on GitHub.

### Use a personal GitHub account

If every worker is local, select **Use personal GitHub account** to use your local `gh` login or `USINE_GITHUB_TOKEN`. If the login is unavailable, fix the reported problem and select **Check again**.

On the personal-login card, select **Create a GitHub App instead** to act on GitHub as an App. If the instance has no usable App credentials, setup then shows the form in [Create a GitHub App](#create-a-github-app). If it has them, setup continues with that App.

A token without the `workflow` scope can still sign in, but GitHub rejects pushes that change files in `.github/workflows`. For a `gh` login, run `gh auth refresh --scopes workflow`. For `USINE_GITHUB_TOKEN`, update the token's permissions. See [Use your GitHub login](/guides/use-your-github-login/).

### Connect model providers and activate the factory

Under **Model connections**, sign in to providers or save API keys for your worker targets.

Once GitHub setup is ready, you can turn on **Enable supervisor** under **Supervisor setup**. Choose a harness, select a model and effort or enter others, and save. Before activation, the status above the form says **Checked when usine opens**. Select **Activate factory** to finish setup. When the runtime is running, the status shows **Ready** or **Not ready** and any reason the server gives. You can also configure the supervisor later in instance settings.

## Navigate the app

The sidebar lists the connected instance as a tree:

- **New conversation** starts a conversation with the supervisor. Press **Command+N** on macOS or **Ctrl+N** on Windows and Linux. On a project page, the new conversation belongs to that project.
- **Overview** shows the number of entries that need attention.
- **Conversations** lists the five most recent conversations and the open one, across all projects. Select **Show more** to list 20 more. A dot marks a conversation with unread messages. If the instance has several projects, a project's mark identifies its conversations.
- **Projects** lists the runs of each project, then its **All tasks**, **Board**, **Loops**, and **Settings**. Runs that belong to no project come before the first project.
- **Instance** lists **Agents**, **Workers**, **Plugins**, **Members**, and **Settings**. It stays at the bottom while the rest of the sidebar scrolls. Each agent shows its harness, and each worker shows its status and slots. Select **Agents** or **Workers** to open the full list.

The runs of a project are the ones that wait for you, then the ones in progress. A run has the number and title of the issue that the work started from, also while a loop works on its pull request. A run on the item of a plugin, such as a Sentry issue, has the name that the plugin gives to the item, here and in **Running** on **Overview**. A run without an item, such as a scheduled run, has the name of its loop. The icon at the left is the harness that works on it, or the icon of the issue when its agent was deleted. The right side shows how long the newest attempt has been running, or what the run waits for, such as **Approval**, **Failed**, or **Budget used**. Rest the pointer on a run to see the current step or the reason, the loop, the model, and the worker. Select a run to open its page, or for a used budget, the page of its task.

A folded project shows how many entries need you and how many runs are in progress. An open project shows the first number only if it is higher than the number of its runs that wait for you, such as when GitHub access fails.

Select the arrow at the end of the row of **Conversations**, a project, **Instance**, **Agents**, or **Workers** to fold or unfold it. Selecting the name of **Agents** or **Workers** opens the page and never folds the group. With the keyboard, press **Tab** to reach the sidebar, **Up arrow** and **Down arrow** to move through its rows, **Left arrow** to fold one, and **Right arrow** to unfold it. The app saves what you folded in `usine-rune/config.json`.

Select your account at the bottom of the sidebar to open **Tokens**, **Connections…**, **Desktop plugins…**, **Settings…**, **Updates…**, or **Sign out**.

The path in the top bar, such as **Core › All tasks**, shows where the page is. Select an entry to open that page.

The window shows one page, and a page you open replaces it. If the page on screen has unsaved changes, or the name of an entity that you haven't created yet, the app asks before it discards them. When you restart the app or return to a saved connection, the page you had open comes back with its scroll position. To keep several pages open, [turn on tabs](#work-in-tabs).

When you open an item from a list and go back to the list, it shows the same place. This applies to **Overview**, **Board** and each of its lanes, **All tasks**, **Loops**, and the settings and administration lists. The app keeps these positions until you quit it or switch connections.

### Work in tabs

Tabs are an experimental feature, and they're off by default. They can change or go away in a later version. To turn them on, open the [settings of the app](#change-app-settings) and turn on **Tabs** under **Experimental**. The tabs show at once. You can also set `experimental.tabs` to `true` in `usine-rune/config.json` and run **Reload config.json** in the command palette:

```json
{
  "experimental": { "tabs": true }
}
```

When you turn tabs off, the page of the selected tab stays and the other tabs close. If one of them has unsaved changes, the app asks first. The closed tabs don't come back when you turn tabs on again.

While tabs are off, a click with **Command** or **Ctrl** and a click with the middle mouse button open a page as any click does. The [`tab` commands](#change-keyboard-shortcuts) don't run, and the app doesn't use their default shortcuts.

The rest of this section describes the app with tabs on. The app opens pages in tabs at the top of the window. The path moves to the first row of the page and has only the pages above it, such as **Core › All tasks** for a task. A page without a page above it, such as **Overview** or **Board**, has no path.

One tab at a time can be the _temporary tab_: the next page that you open with a click takes its place. Its title is in italics. Every other tab is a normal tab, which keeps its page until you close it.

- To open an item in the temporary tab, select it with a click, or press **Space** while it has the keyboard focus. An item is a row, a card, an entry of the sidebar, or a link to a page. The temporary tab moves to the right of the current tab. If the item is on the page of the temporary tab, that page stays in a normal tab, and the item opens in a new temporary tab after it.
- To open an item in a normal tab, double-click it, select it with the middle mouse button, or press **Enter** while it has the keyboard focus. You can also right-click it and select **Open in new tab**.
- To open an item in a normal tab and stay on the current page, hold **Command** on macOS or **Ctrl** on Windows and Linux while you select it. If a tab already shows the page, that tab flashes.
- To open a page of your choice in a normal tab, select **+**, or press **Command+T** on macOS or **Ctrl+T** on Windows and Linux. Then choose the page in the command palette. Every page that you open from the command palette gets a normal tab.
- To make the temporary tab a normal one, double-click it, drag it, press **Enter** while it has the keyboard focus, or right-click it and select **Keep open**. The app also keeps it when you type on its page or change a setting there. A filter, a folded lane, or an action such as **Merge** doesn't keep it.

If a tab already shows the page that you open, the app selects that tab. If a tab shows the task of a pull request, opening that pull request selects the tab. A pull request that you open before its task keeps its own tab, and the two tabs can then show the same task. **Loops**, **Conversations**, and the settings and administration pages use one tab each, whichever project, conversation, or entity you open in them.

A run opens on its own page. To open it in the drawer over the current page, right-click the run and select **Open in drawer**. The menu has this entry while the page on screen isn't a run.

To arrange, switch, and close tabs:

- To change the order of the tabs, drag one.
- To pin a tab, right-click it and select **Pin**, or drag it among the pinned tabs. Pinned tabs come first and show a pin in place of the close button. To unpin a tab, select its pin.
- To switch tabs, select one, or press **Command+1** to **Command+8** on macOS or **Ctrl+1** to **Ctrl+8** on Windows and Linux. **9** in place of the number selects the last tab. When a tab has the keyboard focus, the arrow keys select the tab beside it, and the menu key or **Shift+F10** opens its menu.
- To go back to the tab that you used before, press **Control+Tab**. If you hold **Control**, the app lists the tabs in the order of their last use. Press **Tab** to go down the list, or **Shift+Tab** to go up, and release **Control** to select a tab. **Esc** closes the list.
- If the tabs don't fit, scroll them sideways, or select the button with the number of tabs to list all of them. The command palette also lists them under **Tabs**.
- To close a tab, select its close button, select the tab with the middle mouse button, or press **Command+W** on macOS or **Ctrl+W** on Windows and Linux. The tab that you used last is then on screen. A pinned tab stays open: the shortcut selects the last used tab that isn't pinned. To close a pinned tab, right-click it and select **Close**.
- To close several tabs, right-click a tab and select **Close others** or **Close to the right**. Pinned tabs stay open.
- To open the last closed tab again, press **Shift+Command+T** on macOS or **Ctrl+Shift+T** on Windows and Linux. The app remembers 10 closed tabs for each connection.

To copy the address of a page in the web UI, right-click its tab and select **Copy link**. The menu leaves this entry out when the instance has no web UI. The web UI doesn't have the page **App settings**: its link opens the page when you select it in the desktop app, such as in a conversation.

Each tab keeps its scroll position, filters, folded files and lanes, and messages you haven't sent. An edit icon marks a tab with unsaved changes. The app asks before it discards the changes, for example when you close the tab, open another entity in it, or switch connections.

When you restart the app or return to a saved connection, its tabs come back with their scroll positions. The temporary tab is still temporary, and the pinned tabs are still pinned. Unsaved changes and messages you haven't sent don't come back after a restart.

While an instance is not set up yet, the app shows only the tab of the setup, and **+** is hidden. If this happens to an instance you already work in, your tabs return in their order, with their unsaved changes, when the setup is complete. If the **Supervisor setup** form has unsaved changes then, save or discard them first.

Every task and run that has a tab stays in memory, in addition to the [recent ones](#reopen-tasks-and-runs). If two tabs show the same walkthrough, a section or file that you mark as reviewed in one is also marked in the other. If two tabs show the same task, one opened from its issue and one from its pull request, each tab has its own [comments on lines](#comment-on-lines-of-a-diff).

### Right-click a row

Every row for a page, project, conversation, task, or run has a menu. This includes the entries of the sidebar, the cards of the **Board**, and links to tasks, runs, and other pages in a text. To open the menu, right-click the row. If the row has the keyboard focus, you can also press the menu key or **Shift+F10**. A right click doesn't open the page.

The menu lists only what you can do with that item now, such as **Approve**, **Move to**, or **Cancel run…** for a task. **Copy link** copies the address of the page in the web UI. The menu leaves it out when the instance has no web UI. With [tabs](#work-in-tabs) on, **Open in new tab** opens the page in a normal tab, and **Open in drawer** opens a run over the current page.

While the menu is open, press the letter beside an entry to select it. If you [set a shortcut](#change-keyboard-shortcuts) for an entry of that item, the menu shows it before the letter, for example `Ctrl+J or O`. The menu doesn't show a shortcut that it uses for something else, such as the letter of another entry.

### Select a conversation with the keyboard

In the supervisor inbox, press **Down arrow** or `J` to move down the list, and **Up arrow** or `K` to move up. When no conversation is selected, the first press selects the first conversation or the last one. Press **Enter** to open the selected conversation, and **Escape** to return to the inbox.

### Archive and filter conversations

To take a conversation out of your lists, hover over it in the sidebar or the supervisor inbox and select the archive button, or right-click it and select **Archive**. The conversation leaves the lists at once, and returns with an error if the server refuses. It is archived only for you and marked read. When someone posts a message or a later turn fails, it returns to your lists. To return it yourself, turn on the **Archived** filter, hover over the conversation, and select the unarchive button, or right-click it and select **Unarchive**.

When you select the copied link of a conversation in a message in the app, the app opens the conversation. On the open conversation, the menu also shows a shortcut that you set without a conversation ID. The filter menu shows only shortcuts with **Command**, **Ctrl**, or **Alt**, because it can use any other key itself, for example to move the highlight. If an entry has several shortcuts, the menu shows the first one with such a modifier.

To filter the conversations, select the filter button beside **Conversations** in the sidebar or in the supervisor inbox:

- **Unread** lists only unread conversations.
- **Archived** lists only archived conversations.
- **All projects**, **Instance**, or a project's name sets which scope to list.

Filters combine and apply to both lists. In the sidebar, **Conversations** then lists the five most recent matches, and **Show more** lists 20 more of them. While one is on, the button uses the accent color, and **Clear filters** in its menu turns them all off. Under **Unread**, a conversation you open stays listed until you change the filters. The app clears the filters when you switch connections or restart it.

### Read the status bar

The bar at the bottom of the window shows the state of the instance. Select an entry to open the related page:

- **Live** or **Idle** and the instance name open **Connections…**. **Idle** means the app is connected without live updates.
- The number of running runs and the number of entries that need you open **Overview**.
- The worker slots in use open **Workers**.
- The cost and tokens so far of the running runs open **Overview**. They count every attempt of each run that has a running attempt. The entry shows once one of these runs has reported tokens.
- The number of plugin errors opens **Desktop plugins**. It shows while a script has an error.

In a narrow window, the entries of your [scripts](/guides/customize-the-desktop-app/) get shorter. If they still don't fit, the bar leaves out the last ones. The details of each script in **Desktop plugins** list all its entries. If the app's own entries don't fit either, for example because the instance has a long name, scroll them sideways. The number of plugin errors stays in view.

A cost that starts with `~`, as in `~$3.42`, includes an estimate. A cost that starts with `at least` leaves out the runs that have no price. If no run has a price, the entry shows only the tokens.

While the instance is connected, the app's icon in the macOS Dock or on the Windows taskbar shows the number of entries that need you. To turn this badge off, see [Change app settings](#change-app-settings).

### Use usine from the menu bar or system tray

usine has an icon in the macOS menu bar, or in the system tray on Windows and Linux. While entries need you, the icon shows their number. On Windows and Linux, the number stops at `9+`, and the tooltip shows the exact one.

To open the menu, select the icon on macOS, or secondary-click it on Windows and Linux. A click on Windows and Linux opens the window. On some Linux desktops, it opens the menu instead. From top to bottom, the menu lists:

- **Needs attention**: the entries that need you, with approvals first. Select one to open it in the window.
- **Failed**: the failed runs.
- **Running**: the running runs and how long each has been running.
- **Open usine**, **Settings…**, and **Quit usine**.

Entries have the same number and title as in the sidebar: the issue that the work started from. If the instance has several repositories, the repository comes first. A run on the item of a plugin has the name of the item. Any other entry that needs you without a known issue or pull request has the title of its notice. The time of a running run also matches the sidebar and **Overview**: `40s` during the first minute, then `22m` or `1h 4m`.

A long group ends with **Show all** and the number of entries, which opens **Overview**. While the app isn't connected or you're signed out, the menu shows that state instead of the groups.

#### Approve a run from the menu

Under each approval, select **Approve** with the number of the entry. The run is approved without opening the window. The line reads **Approving…** until the server answers, and then the entry leaves the menu. The same happens when you approve the run in the window, for example on its page.

While **Overview** or the notification tray asks whether to cancel the same run, selecting **Approve** sends nothing. Instead, the window opens so that you can answer the question. **Approve** on the entry and on its item under **Stalled** is disabled until you answer.

If someone else approved or ended the run first, the entry leaves the menu without an error. If the approval fails for another reason, the menu shows the reason above **Approve**, and you can try again. If usine isn't in front, a system notification shows the reason too. If you can't select **Approve**, open the entry in the window to see why.

#### Close the window or quit

While the icon shows, closing the window only hides it. The app, its live updates, and the local server that it manages keep running. To bring the window back, select **Open usine** in the menu, or start usine again. On macOS, you can also select the Dock icon.

To quit, select **Quit usine** in the menu, or press **Command+Q** on macOS or **Ctrl+Q** on Windows and Linux. If the app manages a local server with runs or a conversation in progress, it asks first. They continue when you open usine again. It also asks while a conversation runs [on this computer for a remote instance](#run-conversations-on-this-computer). Quitting stops that conversation, and you can run it again later. **Restart to update** asks the same question.

Before the local server stops, it [finishes the short steps](/guides/upgrade-an-instance/#what-happens-to-running-attempts) of its runs, for five minutes at most, and its running conversations, for two. If that takes longer than a moment, a dialog says how many runs are in a short step, and the app quits once the server stopped. To interrupt the steps in progress instead, select **Quit now**. When you switch connections, the same dialog offers **Stop now**. When the system ends your session, the app interrupts the steps in progress, and quits within a few seconds.

Without the icon, closing the window quits the app, and the app asks first only while a conversation runs on this computer. This is the case when you [turn the icon off](#change-app-settings), and on a Linux desktop without a system tray. GNOME has none unless you install an extension that adds one, such as AppIndicator.

### Change app settings

The app has settings of its own. They apply only to the app on this computer, unlike the settings in **Instance > Settings**, which every member shares.

To open them, select your account at the bottom of the sidebar and choose **Settings…**, or press **Command+,** on macOS or **Ctrl+,** on Windows and Linux. The page **App settings** opens. You can also search for `App settings` in the command palette.

The shortcut also works before you sign in and while you choose a connection. The page then fills the window. To return to the screen that you came from, select **Back** or press **Esc**.

The page has the sections **General**, **Supervisor**, and **Experimental**. A change applies at once. **General** has these settings:

- **Open at login** starts usine when you sign in to your computer. It is off by default. Your system keeps this setting, so you can also change it there. If you turned usine off in the settings of the system, a line under the switch says so. The switch doesn't show in a Flatpak sandbox, or on macOS when you run the app outside its app bundle.
- **Show in menu bar** on macOS, or **Show in system tray** on Windows and Linux, shows the [icon with the menu](#use-usine-from-the-menu-bar-or-system-tray). It is on by default. While it is off, closing the window quits the app.
- **Theme** sets the colors of the window. See [Themes](#themes).
- **Show a badge on usine's icon** shows the number of entries that need you on the app's icon in the Dock or on the taskbar. It is on by default, on macOS and Windows only.

The app saves the last three settings of **General** in `usine-rune/config.json`, as `menu_bar`, `theme`, and `app_badge`. `menu_bar` and `app_badge` are `true` or `false`.

**Supervisor** sets up this computer for your conversations. It shows while you're signed in and conversations are available. See [Run conversations on this computer](#run-conversations-on-this-computer).

**Experimental** turns on features that are still being tried out. **Tabs** keeps several pages open. See [Work in tabs](#work-in-tabs). The app saves these switches under `experimental` in the same file.

#### Themes

The app saves the ID of your theme as `theme`:

| Theme | ID | Look |
| --- | --- | --- |
| **Catppuccin Mocha** (default) | `catppuccin-mocha` | Dark |
| **Tokyo Night** | `tokyo-night` | Dark |
| **Gruvbox Dark** | `gruvbox-dark` | Dark |
| **Nord** | `nord` | Dark |
| **Catppuccin Latte** | `catppuccin-latte` | Light |
| **Solarized Light** | `solarized-light` | Light |
| **Rosé Pine Dawn** | `rose-pine-dawn` | Light |

In a transcript, colored and dim terminal output takes the nearest shades that are readable in the theme, so they can differ from the colors in your terminal.

You can also search for `theme` in the command palette and choose one there. If no theme has the ID in the file, the app names it in an error message, uses the default theme, and keeps your value in the file.

### Edit an agent or worker beside its settings

An agent page shows the prompt in the middle of the window. A worker page shows the worker's status, machines, and last preflight. The settings appear in the inspector on the right. Drag the inspector's edge to resize it. To hide or show it, select the inspector button in the page header, or press **Option+Command+I** on macOS or **Ctrl+Alt+I** on Windows and Linux.

If no connected worker offers an agent's model, a warning mark follows the model in the **Agents** list. Hover over the mark to read which workers were checked. The agent's inspector shows the same text above the settings. See [Model warnings](/reference/configuration/agents/#model-warnings).

## Visible pages and essential mode

The desktop app reads `settings.web_pages` from the connected instance and shows the same set of screens as the browser UI:

- `essential` shows **Overview** (without **Statistics**), each project's **All tasks**, **Board**, and **Loops**, task and run pages, and **Conversations** while the supervisor is ready. Instance administration pages, project **Settings**, **Tokens**, and **Statistics** stay hidden. The exception is the instance upgrade: while an [update waits for it](#updates-that-need-an-instance-upgrade), the sidebar opens it for an admin, and it stays open until you leave the page.
- `all` shows every page permitted by your role bindings.

Changes to `settings.web_pages` apply live without restarting the app. See [Essential mode](/guides/open-the-web-ui/#essential-mode) and [Web pages](/reference/configuration/settings/#web-pages).

If you see **No project access**, ask an instance admin to grant you a role. You can still open **Tokens** to manage your tokens and **Connections…** to switch instances, even in essential mode.

If the app can't read the operations of the plugins, **Plugin operations** on **Tokens** shows the error. Select **Try again** to read them again.

## Reopen tasks and runs

Rest the pointer on a board card, task row, or run entry for 150 milliseconds to start loading its details. If you open it while it loads, the app uses the same request. The heading shows information from the list while the rest of the page loads.

The app keeps the eight most recent tasks and four most recent runs in memory. It also keeps every task and run with text that you haven't sent, such as a message, a prompt, or an open comment box, until you restart the app. When you return to one, you can read the saved copy while the app checks for changes. A run keeps up to 1,500 transcript events. Expand the drawer to continue reading on the run page.

Switching connections, restarting the app, or receiving a reset from the server clears these copies. While live updates stay connected, returning to **Overview**, **Board**, or **All tasks** reuses list data until the server reports a relevant change.

When you leave a run, the app saves your place in the transcript, the details you expanded, and how far you read. It keeps these positions on this device for up to 20 runs for 30 days. When you reopen a run, the app loads earlier transcript pages as needed to show the same entry. Updates after the last entry you read count as unread.

## Live updates

During a run, the app combines repeated updates. It refreshes the transcript and active conversation up to four times per second, the board and task details once per second, and statistics once every 10 seconds. Close **Details** under **Statistics** to stop updates to run statistics. Opening a page, requesting a refresh, or saving a change bypasses these intervals.

When you hide the window, only **Needs attention**, the unread conversation count, and the running runs in the [menu of the icon](#use-usine-from-the-menu-bar-or-system-tray) keep updating. While the icon is on, changes on the server update the running runs at most once every 10 seconds. An action of your own, such as an approval from the menu, updates them at once. Show the window to refresh each affected view once. Updates continue when you minimize the window or cover it with another window.

On a task page, the app checks each open pull request when you open the task and when the pull request’s head commit or state changes. To check an available pull request again, select **Re-check merge eligibility** beside it.

When a pull request can't merge, when you don't have permission to merge, or when a check fails, **Merge** is unavailable. Hover over it, focus it with the keyboard, or select it to open a card with the reason. When a run blocks the merge, the card links to the run. Select **Check again** in the card to check the pull request again. With the keyboard, press Tab to move into the card and Escape to close it.

If the head changes while you confirm a merge, the dialog closes and the task page shows the new commit’s short SHA. **Merge** stays disabled until the app checks the new commit. Review the new commits before you select **Merge** again. The dialog also closes when a new check changes the merge method, refuses the merge, or fails. If the method changes after the last check, the server refuses the merge. Check the pull request again, and then confirm the new method.

## Manage project repositories and lanes

Hover over a project in the sidebar to see its repository count when it has more than one repository.

In project **Settings**, **Project repositories** lists each repository's lane count, GitHub label status, and matching loops. **Proposed** means the repository has no configured lanes. The status includes declared labels and labels used by lanes. A label can count as both missing and failed.

Admins can select **New repository** to register a repository with the instance. Add it to the project under **Identity & repositories** and save the changes.

Under **Board lanes**, choose the labels and item states of each lane. **Add label** lists the labels of the project's repositories that the lane doesn't have. You can enter any other label.

To change the column order on the board, drag the handle beside a lane under **Board lanes**, or use the up and down buttons. Select **Save changes** to apply the new order.

On **Board**, scroll within a lane to load more cards. **Loading tasks…** appears as you approach the end of the list. If the next page fails to load, select **Retry** in that lane.

## Review a task

Open a task from **Board** or **All tasks**. If the project has several repositories, select a repository in the task header to open **All tasks** for that repository. Select **All** to see tasks across the project.

If a run opened the task's issue, for example from a Sentry issue, **All tasks** shows the item that the run came from under the task's title. **History** shows it beside the run. On **Board**, **Runs without a card** links such a run to the task. If that run fails, only the task of its own item needs attention. The card of the issue that it opened has no **Retry** or other action for it.

- On **Result**, select **Download JSON** beside a step output and choose where to save `<name>.json`. The app marks outputs removed by the retention policy as **Pruned**.
- If the server returned only part of an issue or pull request description, select **The rest is on GitHub** to read the full text.
- Under **History** on **Result**, each succeeded run shows the first paragraph of its result. To read the rest, select **Details**. If a result can't be read, select **Retry**.
- On **Walkthrough**, code excerpts and file diffs use syntax highlighting for recognized file types. In **Unified** and **Split** views, a stronger background marks the words that changed. Text in tables wraps. Scroll sideways to see the rest of a table or diagram that is wider than its card.
- On **Files**, compare the whole pull request or select an attempt that pushed commits. If only the whole pull request is available, the page tells you whether usine recorded any attempts for that pull request and whether they pushed new commits. The checks of the pull request have the color of their state here and on **Result**: green for passed, red for failed.

### Comment on lines of a diff

On **Files**, write comments on either side of a diff, then send them together to the supervisor or to a run that works on the task. You can comment when the supervisor is ready and you can post in the project, or when the task has a running run that you can message.

1. Click a line number. To select a range of up to 200 lines, drag across the line numbers or Shift-click the last one.
2. Select **+** beside the selection, or press **C**, and type your comment. To change the lines, select **+** beside another line or range. The box moves with your text.
3. To choose who gets the comment, select the name below the text. The box starts with the destination that you last used on the task. The first time, it starts with the newest run that changed the pull request, or with the supervisor.
4. Press **Enter** or select **Add comment**. The comment waits below its last line until you send it. To start a new line, press **Shift+Enter**.
5. To send all waiting comments, press **Command+Enter** on macOS or **Ctrl+Enter** on Windows and Linux, or select the send button above the diff. In the box, the shortcut adds the comment first. Outside the box, it leaves the text in the box unsent. If no comment is waiting, it moves the focus to the box. To send one comment, select **Send now** in its row.

Each destination gets one message with its comments in the order of the diff. A run gets the message as guidance and continues to work. If the run stops before you send a comment, the comment stays in the diff. To send it elsewhere, select **Edit** and choose another destination.

A note below the lines shows the status of a comment that you sent to the supervisor. Select the note to read the answer. Select **Open conversation** to see all comments and quoted lines for the task in **Review: &lt;task title&gt;**. Members who can read the conversation can see the notes. When new commits move the lines, the note moves with them. When new commits change or remove the lines, the comment and its answer stay in the conversation. For a comment that you sent to a run, the row shows **Sent to** and the name of the run. Select the row to open the run and read its transcript. The row disappears after 30 days or when the lines change.

If a message fails, its comments stay in the diff with the error. Select **Retry** to send one of them again. The app saves your comments on this computer before it sends them. If it can't save them, it doesn't send them, and the error says why. If the server's answer doesn't arrive, for example because the connection closes or a proxy answers instead, the app shows **Couldn't confirm that this was sent**. When the supervisor's conversation has the comment, a note replaces it. The send button leaves out the others, also after an edit that changes nothing. Before you select **Retry**, check the conversation or the run's transcript, because a comment that arrived would be sent again. If **Retry** fails, the comment keeps this status, and a notification shows the error.

To list the comments that you haven't sent, select the comment count above the diff. Select a comment to scroll to its lines. When new commits move the lines, their comments move with them. When new commits change or remove the lines, the comment is **Outdated** and shows only in the list, with all the lines that you selected. You can still edit, send, or delete it. While the box holds a change of a comment, **Delete** is unavailable for that comment. An open box whose lines are gone moves to the list too, with its text.

Comments that you haven't sent and the text of the open box stay on this computer. You find them again after you restart the app. Comments belong to the instance and to the member who wrote them, so the app shows them only while that member is signed in to that instance. When you remove the connection to an instance, the app deletes its comments. If the app can't read the saved comments, it keeps the file as `review-comments.json.bad` and starts a new one.

## Check when a page last updated

Look for **Last updated** at the bottom of the page header. It shows the local time when the app last received data for the page. If the server confirms the saved data is still current, the time stays the same. On **Loops**, it appears below the loop counts. **Setup**, **Conversations**, the pages of runs, and the pages for a project or task that is missing or failed to load omit this line. On every page, hover over the refresh button in the toolbar to see when the app last updated it. Select the button to read the page again.

While the app loads a task or run, placeholder lines show where the details will appear. An empty board, task list, or conversation list explains how to get started. If the app can't load a task, a red alert shows the error. Select **Retry** to request the task again.

If a read keeps failing for more than a minute, the header shows the latest error. The app keeps the last available data on screen. While live updates are disconnected, the app checks the active page every minute.

- If **Board** or **All tasks** can't load a project, select **Retry**. If you see **Project not found**, no project has the ID in the alert. Select **Back to Overview** to open **Overview**.
- If you see **Task not found**, select **Back to the board** to open the project's board. If only the description fails to load, you can still inspect the task and its run history.
- If you see **GitHub not connected**, select **Finish setup** to open **Setup**.

## Find page actions

Select **Search** in the toolbar, or press **Command+K** on macOS or **Ctrl+K** on Windows and Linux, to open the command palette. **On this page** lists actions for the current page and the open run drawer above the navigation shortcuts. Type to filter the list, use the arrow keys to select an action, and press **Enter**. Press **Esc** to close the palette. A command that has a [keyboard shortcut](#change-keyboard-shortcuts) shows it at the end of its row.

**Destinations** also lists the pages of your [scripts](/guides/customize-the-desktop-app/#add-a-page), each with the name of its plugin. If `This page isn't available` shows in place of a page, its plugin is off or doesn't have the page. Select **Desktop plugins** to check.

For example, on a task, search for **Move to** and select a lane. While a move saves, **Move to** is unavailable for other tasks in the project. On the **Result** tab, you can also run actions from the newest run in **History**. On **Overview**, search for the title of a notice, or for the number or title of the issue or pull request that an approval shows, to find its actions. The palette keeps the same confirmation steps as the page. If a permission blocks an action, the disabled entry shows the reason.

Look to the right of the page heading for actions such as **New loop**, **Merge**, or **Activate factory**. On a run page and in the run drawer, the heading is the issue that the work started from, and its facts appear below it. Actions that have no button are in the **⋯** menu.

If your permissions prevent all actions on a run, the run page and drawer show the server's explanation in place of the action buttons. The palette shows the same explanation under **Run actions**. While an agent works, you can [message, pause, or resume it](/guides/message-an-agent/) from the run page or the **Transcript** tab in the drawer.

On **Board** and **Loops**, a divider separates the fixed heading and actions from the content you can scroll.

If a table is wider than the window, a scroll bar at its lower edge stays visible. Drag the bar or scroll sideways to reach the other columns and their buttons.

In **Loops > Flow**, the canvas has the loops that start on a label, or that add or remove one through `labels` or a [`github.labels` effect](/reference/configuration/loops/#effects). Each label and loop shows the mark of where its items come from, such as GitHub or Sentry, beside the issue or pull request icon. An outcome that labels the issue that its run opened shows **Opened issue** beside its name. When a row has more label changes than fit, it ends with the number of the others, such as **+2**. Hover over the row to see all of them. Every other loop is listed below the canvas: loops that start on a schedule with their cron expression, and the rest with their stream, such as `sentry.issue`. They stay in view while a loop's drawer is open. The drawer lists the loop's effects of this kind under **github.labels**. To change them, edit the loop's YAML.

When you move a card on the **Board**, it appears in the destination lane immediately. You can move another card in the same project as soon as the server confirms the move, even while the board syncs. If the move fails, the card returns to its original lane. If you can't move a card, you can't drag it, and its menu has no **Move to**.

In project and instance settings, use the tabs below the heading to switch between **General**, **Access**, and **History**. Your permissions determine which tabs appear: everyone who can read a project gets its three tabs. Lists and editors use the full available width. The tabs stay in place when you switch views.

On a task, select **Result**, **Files**, **Issue**, or **Walkthrough** when available. The underline marks the active tab on task and settings pages.

Use the segmented controls to switch between **Flow** and **List** on **Loops**, choose a run drawer tab, or compare changes in **Unified** or **Split** view. In **History**, select a revision kind to filter the list. If the window is too narrow for all kinds in one row, they continue on the next. In statistics, select **7d**, **30d**, or **all** to change the reporting period.

A switch turns a setting on or off, and looks and works the same on every page. Click it, or press **Tab** to reach it and then **Space** or **Enter**. A screen reader reads the name of the setting and whether it is on.

In the settings of a worker and on **Tokens**, a screen reader calls each text field by the label above it, such as **SSH wait (s)** or **Expires (optional)**. The fields that add an entry to a list share one label, so each has its own name: **Provider ID** and **Environment variable name**, or **Label key** and **Label value**. On **Loops > Flow**, the zoom buttons are called **Zoom in**, **Zoom out**, and **Fit the flow in view**.

A menu opens with its first entry highlighted. Move through it with the arrow keys, select an entry with **Enter** or **Space**, and close the menu with **Escape**. On an entry with an arrow, such as **Move to** in the menu of a card, press **Right** to open its entries and **Left** to go back.

## Manage desktop plugins

[Customize the desktop app](/guides/customize-the-desktop-app/) with your own `init.js`, or [write a desktop plugin](/guides/write-a-desktop-plugin/). To see them, select your account at the bottom of the sidebar and choose **Desktop plugins…**. The dialog lists `init.js` first, then the plugins by name, each with its version and state.

- To create a plugin that works and that you can change, select **New desktop plugin…** and enter a name. The command is also in the command palette.
- To turn a script off or on, use its switch. This applies at once.
- To see the error, the commands, the status bar entries, and the log of a script, select it. **Copy ID** copies the ID of a command or an entry for `config.json`. A shortcut that is struck through runs another command on this page. To see which one, move the pointer over it. This can depend on what has the focus on the page: **Command+Enter** or **Ctrl+Enter** sends your comments while you use a diff, but not while a tab above it has the focus. If you set the shortcut to a command that can't run on this page, the details show no shortcut.
- To read and start a script again, select **Reload** in its details. To do this for all scripts, run **Reload plugins** in the command palette.

With the keyboard, press **Up arrow** and **Down arrow** to move between the scripts, **Enter** to open the details, **Space** to move the switch, and **Escape** to go back.

The app saves which scripts are off in `usine-rune/config.json`, under the ID of the plugin. `user` is `init.js`:

```json
{
  "plugins": {
    "builds": { "enabled": false }
  }
}
```

If you edit `plugins` in the file yourself, run **Reload config.json** in the command palette. To start the app without any script, use the launch option `--no-plugins`.

## Change keyboard shortcuts

To choose your own shortcuts, edit `usine-rune/config.json` under your platform's configuration directory. On macOS, the file is `~/Library/Application Support/usine-rune/config.json`. Add a `keymap` object that maps a shortcut to a command ID:

```json
{
  "keymap": {
    "mod+shift+p": "palette.open",
    "mod+m": "task.move:ready",
    "j": "view.refresh",
    "mod+9": null
  }
}
```

To apply your changes without restarting the app, open the command palette and run **Reload config.json**. Tooltips, buttons, and the palette show the new shortcuts, as do the account menu, the filter menu of the conversation lists, the menus of **Runs on** and the controls beside it, and the menus of conversations, loops, runs, and tasks.

- Write a shortcut as modifiers and one key, joined by `+`. Uppercase and lowercase are the same.
- The modifiers are `mod`, `ctrl`, `alt`, `shift`, and `cmd`. `mod` is **Command** on macOS and **Ctrl** on Windows and Linux.
- The key is a letter, a digit, a punctuation character, or a name: `enter`, `escape`, `space`, `tab`, `backspace`, `up`, `down`, `left`, `right`, or `f1` to `f24`.
- A shortcut you set stops running its default command. That command keeps its other shortcuts.
- A default shortcut can run different commands on different pages. For example, `mod+enter` saves the open editor in the settings and sends your comments on a diff. A shortcut that you set always runs the one command that you name.
- To remove a shortcut, set it to `null`.
- If several commands have the same shortcut, the one in `keymap` runs. Without one in `keymap`, the shortcut in your `init.js` runs. Without either, the first command that can run now does: those of the app come first, then those of the plugins in the order of their IDs.
- A shortcut without `mod`, `ctrl`, `alt`, or `cmd` does nothing while you type in a field.
- Holding a shortcut runs its command once. Only the zoom commands, `tab.next`, `tab.previous`, `tab.recent`, and `tab.recent-back` repeat while you hold the key.
- While a run drawer is open, shortcuts for the page beside it still work. The `run` and `session` commands act on the run in the drawer.

If an entry has an unknown key or command ID, or a target that the command can't use, the app skips it, names it in an error message, and applies the others. It does the same with a `tab` command while [tabs](#work-in-tabs) are off, and names those shortcuts again when you turn tabs off. If another value in the file is wrong, such as an unknown `update_channel`, the app names it in the same way, uses the default, and keeps your value in the file. One wrong connection or folded lane doesn't affect the other entries. If two connections have the same `id`, the app uses the first one. If you change the `id` of a connection while the app runs, you stay signed in. An error message shows a wrong key or value only when it looks like a chord or an ID. Otherwise, the message gives its place in the file.

If the file isn't valid JSON, the app keeps the current shortcuts and layout, and an alert shows the error. Until you correct the file, the app saves nothing to it, and you can't add, rename, or remove a connection or switch the update channel. To clear the alert, correct the file and select **Reload** in the alert.

The same alert shows when the app can't write the file, when another program has just emptied it, or when `connections` isn't a list and a connection waits to be saved. What you fold and the connection you select are saved once the problem is gone and you select **Reload**. If the file is still empty, **Reload** writes it again with the shortcuts and layout that the app last read.

These commands work on any page where they apply:

| Command ID | Action | Default shortcut |
| --- | --- | --- |
| `palette.open` | Open or close the command palette | `mod+k` |
| `conversation.new` | Start a conversation | `mod+n` |
| `view.refresh` | Refresh all data | `mod+r` |
| `sidebar.toggle` | Show or hide the sidebar | `mod+shift+b`, and `ctrl+cmd+s` on macOS |
| `inspector.toggle` | Show or hide the inspector on an agent or worker page | `mod+alt+i` |
| `config.reload` | Apply the changes that you made in `config.json` | None |
| `supervisor.toggle` | Show or hide the panel to ask the supervisor | None |
| `tray.toggle` | Show or hide the **Needs attention** list in the toolbar | None |
| `browser.open` | Open the web interface in your browser | None |
| `connections.open` | Open **Connections…** | None |
| `settings.open` | Open the page [**App settings**](#change-app-settings) | `mod+,` |
| `experimental.toggle:<feature>`, such as `experimental.toggle:tabs` | Turn an experimental feature on or off | None |
| `login-item.toggle` | Turn opening usine at login on or off | None |
| `menu-bar.toggle` | Show or hide the icon in the menu bar or system tray | None |
| `theme.select:<theme>`, such as `theme.select:catppuccin-latte` | Change the [theme](#change-app-settings) | None |
| `app-badge.toggle` | Show or hide the badge on the app's icon, on macOS and Windows | None |
| `window.show` | Show the window and bring it to the front | None |
| `app.quit` | Quit the app, after a confirmation if that interrupts runs or a conversation on this computer | `mod+q` |
| `app.keep-running` | Answer **Cancel** or **Keep running** when the app asks before it quits | None |
| `need.open:<entry ID>` | Open the page of an entry in **Needs attention** | None |
| `need.approve:<entry ID>` | Approve the run of an entry in **Needs attention** | None |
| `updates.open` | Open **Updates…** | None |
| `updates.open-instance-upgrade` | Open the instance's **Settings** page, which has its upgrade, while an [update waits for it](#updates-that-need-an-instance-upgrade) | None |
| `desktop-plugins.open[:<plugin>]` | Open **Desktop plugins**, or the details of a plugin. For `init.js`, use `user`. | None |
| `desktop-plugins.reload[:<plugin>]` | Read and start all scripts again, or one | None |
| `desktop-plugins.new` | Create a [desktop plugin](/guides/write-a-desktop-plugin/) from a name | None |
| `desktop-plugins.toggle:<plugin>` | Turn a plugin off or on | None |
| `desktop-plugins.reveal` | Show the plugins folder in the file manager | None |
| `init.reveal` | Show `init.js` in the file manager. If it doesn't exist, the command creates it. | None |
| `user.<command>` | Run a command of your `init.js` | Set in `init.js` |
| `<plugin>.<command>`, such as `builds.open` | Run a command of a desktop plugin | Set by the plugin |
| `update-channel.toggle` | Start or stop [getting pre-release versions](#get-pre-release-versions) of the app | None |
| `account.sign-out` | Sign out, after a confirmation | None |
| `tab.new` | Experimental: choose a page to open in a new tab | `mod+t` |
| `tab.open:<command>`, such as `tab.open:nav.board:core` | Experimental: open a page in a normal tab. The command is one that opens a page. | None |
| `tab.open-behind:<command>` | Experimental: open a page in a normal tab and stay on the current page | None |
| `tab.select:1` to `tab.select:8` | Experimental: select a tab by its position | `mod+1` to `mod+8` |
| `tab.select:last` | Experimental: select the last tab | `mod+9` |
| `tab.next` | Experimental: select the next tab | `mod+shift+]`, `mod+alt+right` |
| `tab.previous` | Experimental: select the previous tab | `mod+shift+[`, `mod+alt+left` |
| `tab.recent`, `tab.recent-back` | Experimental: select the tab that you used before, or go the other way in the list of recent tabs | `ctrl+tab`, `ctrl+shift+tab` |
| `tab.close[:<position>]` | Experimental: close a tab. Without a position, the command closes the selected tab. If that tab is pinned, it stays open and the command selects the last used tab that isn't pinned. | `mod+w` |
| `tab.close-others[:<position>]` | Experimental: close every other tab that isn't pinned. Without a position, the commands of this row and the next four act on the selected tab. | None |
| `tab.close-right[:<position>]` | Experimental: close the tabs to the right of a tab that aren't pinned | None |
| `tab.keep[:<position>]` | Experimental: make the temporary tab a normal one | None |
| `tab.pin[:<position>]`, `tab.unpin[:<position>]` | Experimental: pin or unpin a tab | None |
| `tab.move-left[:<position>]`, `tab.move-right[:<position>]` | Experimental: move a tab by one position | None |
| `tab.reopen` | Experimental: open the last closed tab again | `mod+shift+t` |
| `nav.overview` | Open **Overview** | `mod+shift+o` |
| `nav.conversations`, `nav.setup`, `nav.agents`, `nav.workers`, `nav.plugins`, `nav.members`, `nav.settings`, `nav.access`, `nav.history`, `nav.tokens` | Open a page of the instance | None |
| `nav.board:<project>`, `nav.tasks:<project>`, `nav.loops:<project>`, `nav.project-settings:<project>`, `nav.project-access:<project>`, `nav.project-history:<project>` | Open a page of a project | None |
| `project.new` | Open **New project** | None |
| `agent.open:<agent>`, `worker.open:<worker>` | Open the page of an agent or worker | None |
| `task.open:<project>/<owner>/<repository>#<number>`, `run.open:<run ID>` | Open a task or run. While [tabs](#work-in-tabs) are off, a run opens in the drawer. | None |
| `run.open-page[:<project>/<run ID>]` | Open a run on its own page. Without a run, the command opens the run in the drawer. The palette lists it as **Open run page**. | None |
| `run.open-drawer:<project>/<run ID>` | Open a run in the drawer, unless the page on screen is a run | None |
| `loop.open:<loop>`, such as `loop.open:core/implement` | Open a loop's drawer on its project's **Loops** page | None |
| `repository.open:<project>/<owner>/<repository>`, `repository.open:<owner>/<repository>` | Open the settings of a repository, from its project or from the instance | None |
| `binding.open:<project>/<binding>`, `binding.open:<binding>` | Open a role binding of a project or of the instance. If the name of an instance binding contains `/`, start the target with another `/`. | None |
| `binding.new[:<GitHub login>]` | Create a role binding of the instance, for a member if you name one | None |
| `rule.open:<rule>`, `rule.new` | Open or create a supervisor rule | None |
| `plugin.open:<plugin>` | Open the settings of a plugin | None |
| `page.open:<plugin>.<page>`, such as `page.open:builds.history` | Open a page of a desktop plugin. For a page of `init.js`, use `user.<page>`. | None |
| `conversation.open:<conversation ID>` | Open a conversation | None |
| `supervisor.open:<conversation ID>` | Open a conversation in the supervisor panel | None |
| `supervisor.open-page` | Open what the supervisor panel shows on **Conversations**. The palette lists it as **Open conversations page**. | None |
| `conversation.new-instance` | Start a conversation that belongs to no project | None |
| `conversation.refresh`, `conversation.show-more` | Reload the conversations in the sidebar, or list 20 more | None |
| `conversation.archive[:<conversation ID>]`, `conversation.unarchive[:<conversation ID>]` | Archive a conversation, or return it to your lists. Without an ID, the command acts on the open conversation. | None |
| `conversation.copy-link[:<conversation ID>]` | Copy the address of a conversation in the web UI. Without an ID, the command acts on the open conversation. | None |
| `conversation.toggle-filter:unread`, `conversation.toggle-filter:archived` | Turn a filter of the conversations on or off | None |
| `conversation.clear-filters` | Turn off every filter of the conversations | None |
| `conversation.filter-project:all`, `conversation.filter-project:instance`, `conversation.filter-project:<project>` | List the conversations of every scope, of the instance, or of a project. For a project whose ID is `all` or `instance`, use `project:all` or `project:instance` as the target. | None |
| `conversation.run-on:instance`, `conversation.run-on:computer:<computer ID>` | Choose [where the open conversation runs](#choose-where-a-conversation-runs) | None |
| `conversation.set-agent:<agent>`, `conversation.set-model:<model>`, `conversation.set-effort:<effort>` | Choose the agent (`claude` or `codex`), model, or effort, such as `high`, of the open conversation on a computer. The effort `default` leaves it to the agent. For an effort that is named `default`, use `effort:default`. | None |
| `turn.run-on-instance[:<turn ID>]`, `turn.try-again[:<turn ID>]`, `turn.cancel[:<turn ID>]` | Run a message that waits or failed on the instance, send it again, or cancel one that waits. Without an ID, the command acts on the latest one. | None |
| `computer.toggle` | Turn **Run conversations on this computer** on or off, and show **Supervisor** in **App settings**. If the page on screen has unsaved changes, the switch moves before the app asks about them. | None |
| `computer.accept` | Answer **Use this computer** to the offer, which turns **Run conversations on this computer** on | None |
| `computer.decline` | Answer **Not now** to the offer to use this computer | None |
| `computer.check` | Check the agents on this computer again | None |
| `computer.set-agent:<agent>`, `computer.set-model:<model>`, `computer.set-effort:<effort>` | Choose the defaults for new conversations on this computer. The effort `default` leaves it to the agent. For an effort that is named `default`, use `effort:default`. | None |
| `computer.save-name`, `computer.save-path:<agent>` | Save the name of this computer, or the path of an agent, that you typed in **App settings** | None |
| `computer.sign-in:<agent>`, `computer.cancel-sign-in` | Sign in to an agent on this computer and show **Supervisor** in **App settings**, or cancel the sign-in. If the page on screen has unsaved changes, the sign-in starts before the app asks about them. | None |
| `computer.install:<agent>`, `computer.terminal-sign-in:<agent>` | In **App settings**, show or hide the command that installs an agent or signs in to it | None |
| `computer.copy-command:<agent>`, `computer.open-install-page:<agent>` | Copy the command that installs, updates, or signs in to an agent, or open the page about its installation | None |
| `computer.remove:<computer ID>` | Remove one of your computers from the instance, after a confirmation in **App settings** | None |
| `computer.keep` | Keep the computer that the app asks about before it removes it | None |
| `link.copy:<command>`, such as `link.copy:nav.board:core` | Copy the address of a page in the web UI. The command is one that opens a page. It does nothing when the instance has no web UI. | None |
| `history.open:<kind>/<identifier>@<project>`, such as `history.open:loop/core/implement@core` | Open the history of a loop or of another entity in a project | None |
| `history.open:<kind>/<identifier>`, such as `history.open:agent/<agent>` or `history.open:worker/<worker>` | Open the history of an entity in the instance. If the identifier contains `@`, end the target with another `@`. | None |
| `sidebar.fold:<group>`, `sidebar.unfold:<group>` | Fold or unfold a group that the sidebar has: `conversations`, `instance`, `agents`, `workers`, `project:<project>`, or the full ID of a section of your [scripts](/guides/customize-the-desktop-app/#add-a-section-to-the-sidebar), such as `user.to-check` | None |
| `flow.save` | Save pending changes on **Loops** | `mod+s` |
| `flow.zoom-in` | Zoom in on **Loops > Flow** | `+`, `=`, `mod++`, `mod+=` |
| `flow.zoom-out` | Zoom out on **Loops > Flow** | `-`, `_`, `mod+-` |
| `flow.fit` | Fit the flow in view | `0`, `mod+0` |

In the target of `binding.open`, `rule.open`, or `history.open`, write a `%` in the name as `%25`. If the name starts or ends with `/`, or contains `//`, write each `/` in it as `%2F`. For example, `binding.open:%2Fops%2Fadmin` opens the instance binding `/ops/admin`.

These commands work while the page or run drawer offers the action. For a command in the form `command:<target>`, name the item to act on. Where the target is in brackets, you can leave it out to act on the first item on the page that allows the action. The palette shows such a shortcut on the row of that item, and the tooltip of a **Merge** button shows it when the shortcut merges that pull request. While an item on the page is still busy with one of these commands or asks you to confirm it, on the page or in the notification tray, the shortcut without a target does nothing, so a second press can't act on the next item.

| Command ID | Action | Default shortcut |
| --- | --- | --- |
| `editor.save` | Save the open editor or label form | `mod+enter` |
| `editor.edit`, `editor.delete` | Edit or delete the open entity | None |
| `task.move:<lane ID>` | Move the task to a lane | None |
| `task.merge[:<pull request number>]` | Merge the task's pull request | None |
| `diff.comment[:<destination>]` | Comment on the selected lines of a [diff](#comment-on-lines-of-a-diff). The destination is `supervisor` or a run ID. | `c` |
| `diff.add-comment`, `diff.cancel` | Add the comment in the open box, or close the box | None |
| `diff.send` | Send all comments that wait in the diff | `mod+enter` |
| `diff.send-comment:<comment ID>`, `diff.edit-comment:<comment ID>`, `diff.delete-comment:<comment ID>` | Send, edit, or delete one comment | None |
| `diff.undo-delete` | Bring back the comment that you just deleted | None |
| `diff.show-comments` | Show or hide the list of comments that you haven't sent | None |
| `diff.show-comment:<comment ID>` | Scroll to the lines of a comment | None |
| `run.approve`, `run.retry`, `run.retry-with-current-agent`, `run.edit-and-retry`, `run.run-again`, `run.edit-and-run-again`, `run.resolve`, `run.cancel`, `run.apply-ci-labels` | Act on the open run, or on the newest run of a task | None |
| `run.pick-outcome:<outcome>` | Pick the outcome of a run | None |
| `session.send` | Send the message to the agent of the open run | None |
| `session.pause`, `session.resume` | Pause or resume the agent of the open run | **Command+.** or **Ctrl+.** |
| `need.approve` | Approve the run of the first entry in **Needs attention** that allows it | None |
| `need.cancel[:<entry ID>]`, `need.reset-budget[:<entry ID>]` | Cancel a run, or reset a cycle budget, in **Needs attention** | None |
| `need.dismiss[:<entry ID>]`, `need.retry[:<entry ID>]`, `need.apply-ci-labels[:<entry ID>]` | Dismiss an entry, retry its run, or apply the CI labels of its run | None |
| `need.undo-dismiss[:<entry ID>]` | Bring back a dismissed entry. It works while Overview shows the entries under **Dismissed** | None |
| `need.pick-outcome:<outcome>/<entry ID>` | Pick the outcome of the run of an entry | None |
| `need.discard-leftovers:<entry ID>` | Discard what an unconfigured worker left behind, after a confirmation | None |
| `need.operate:<operation>/<entry ID>?<parameters>` | Run another action of a **Needs attention** entry. Write the parameters in alphabetical order, as in `usine.retry_effect/need-9?applicationId=17&runId=run-9`. If the action names a repository, end with `@<owner>/<repository>` as another parameter | None |
| `lane.fold:<lane ID>`, `lane.unfold:<lane ID>` | Fold or open a lane on **Board** | None |
| `loop.pause:<loop>`, `loop.resume:<loop>` | Pause or resume a loop, such as `core/implement` | None |
| `worker.preflight[:<worker>]`, `plugin.preflight[:<plugin>]` | Run a preflight | None |
| `provider.connect:<target>/<provider>`, `provider.disconnect:<target>/<provider>` | Connect or disconnect a model provider | None |
| `repository.new`, `member.new` | Register a repository or add a member | None |
| `upgrade.check` | Check for a server upgrade | None |
| `upgrade.start:now`, `upgrade.start:idle` | Upgrade the server now, or after the running attempts finish | None |

The shortcuts for sending a message, closing a dialog, moving in a list, and inserting a payload field don't change.

## Arrange the sidebar, status bar, inspector, and Overview

To choose what these parts of the app show and in which order, add a `layout` object to the same `config.json` file. Each key names a part of the app, and its value lists entry IDs in order:

```json
{
  "layout": {
    "status_bar": ["connection", "needs-you", "running"],
    "sidebar": ["new-conversation", "overview", "projects", "conversations"]
  }
}
```

A list is exact: an entry that you leave out doesn't show. In this example, the status bar doesn't show worker slots. An exact list also hides entries that a later version of the app adds, and nothing tells you about them. If you leave out a key, that part shows every entry in the default order.

To place some entries and keep the others, add `"..."` to the list. It stands for every entry that the list doesn't name, in the default order, including entries that a later version adds. For example, `["needs-you", "..."]` moves the entries that need you to the start of the status bar.

To apply your changes without restarting the app, open the command palette and run **Reload config.json**.

This table lists the entries in their default order:

| Key | Entry IDs |
| --- | --- |
| `sidebar` | `new-conversation`, `overview`, `setup`, `conversations`, `projects` |
| `sidebar.bottom` | `instance` |
| `status_bar` | `connection`, `running`, `needs-you`, `slots`, `usage`, `plugins` |
| `inspector.agent` | `model-warning`, `execution`, `used-by`, `history`, `delete` |
| `inspector.worker` | `settings`, `logins`, `history`, `delete` |
| `overview` | `statistics`, `no-projects`, `needs-attention`, `running`, `stalled`, `recent-runs`, `workers` |
| `app_settings` | `login-item`, `menu-bar`, `theme`, `app-badge`, `supervisor`, `experimental` |
| `menu_bar` | `needs-attention`, `failed`, `running` |

Some entries show only at certain times, even when you list them. For example, `setup` shows until the instance is set up, `needs-you` shows while an entry needs you, `usage` shows while a run is running, `model-warning` shows while no connected worker offers the agent's model, `app-badge` shows on macOS and Windows, `login-item` shows where the system can open the app at login, `supervisor` shows while you're signed in and conversations are available, and `instance` shows only the pages that you can open.

The `sidebar` key arranges the part of the sidebar that scrolls, and the `sidebar.bottom` key the part that stays at the bottom. An entry can't move from one to the other. To hide **Instance**, set `"sidebar.bottom": []`.

The `app_settings` key arranges the rows of [**App settings**](#change-app-settings). Each row stays in its section, and the first row of a section gives the section its place. If the list leaves no row to show, the app doesn't offer **Settings…**. If the list leaves out `supervisor`, `computer.toggle` and `computer.sign-in` still work but don't open the page, and `computer.install`, `computer.terminal-sign-in`, and `computer.remove` do nothing.

The status bar, the sidebar, both inspectors, and **Overview** also have the entries of your [scripts](/guides/customize-the-desktop-app/). An entry of `init.js` has the ID `user.<entry>`, and an entry of a plugin has the ID `<plugin>.<entry>`, as in `["connection", "builds.failed", "..."]`. `plugins` shows while a script has an error.

The `menu_bar` key arranges the groups in the [menu of the icon](#use-usine-from-the-menu-bar-or-system-tray). **Open usine**, **Settings…**, and **Quit usine** always come last, and you can't hide them.

If a list has an unknown entry ID, the app skips it, names it in an error message, and applies the rest.

## Inspect a run

The run page and the drawer have the same header. The heading is the number and title of the issue that the work started from, also when the run works on a pull request. A scheduled run has the name of its loop. The line below it shows:

- The state, and how long the newest attempt has been running or took. Hover over the state to see the agent, the start, the total time of all attempts, and the cost. If the run is waiting, the card says why. For example, it identifies the worker where an earlier attempt still needs to stop.
- What asks for an approval, such as **ready-for-agent added by octocat**, or why the run failed. Select what asks for the approval to open **Trigger**, which shows the condition and who set each label. A run that needed no approval says so only there.
- The worker, the pull request, the loop or its schedule, and the model with its effort.
- On the run page, the tokens. Select them for a breakdown by pool and session.

Pausing a loop holds new attempts and retries. An attempt already in progress keeps running.

To copy the ID of a run, select it in the card of the state, or select **⋯** and then **Copy run ID**. While [tabs](#work-in-tabs) are off, you can also select it in the path above the run page.

### Cancel a run

1. On the run page or in the drawer, select **⋯** and then **Cancel run**. The entry changes to **Confirm cancel**.
2. Select **Confirm cancel**.

To keep the run, press **Esc**, select elsewhere, or move the pointer out of the menu. The `run.cancel` [command](#change-keyboard-shortcuts) opens the menu at **Confirm cancel**.

### Read the details of a run

In a small window, the details below the run's heading scroll, so that the transcript keeps its space.

The run page shows one attempt at a time. As you scroll, the outline highlights the checkpoint for the first visible entry. Select a checkpoint to jump to it.

If the run is waiting for CI, select **Waiting for CI** in the task summary to open the pull request's checks on GitHub. The link stays available while an earlier attempt stops.

If you see **Personal token**, attempts use the named account's GitHub token. The token has access to every repository that account can access and has no expiry. With `permissions: read`, only the pre-push hook stops pushes. The token still allows writes through the GitHub API. On the run page, a warning at the top of the transcript, **Task**, and **Trigger** says so. In a live run, scroll up to see it.

- Expand a file edit in the transcript to see the diff. The app uses the file path to choose syntax colors for added, removed, and unchanged lines.
- In the transcript, tool output shows the first 16,000 characters. Select **Show all** to read the full output in the same block. **Copy** copies the full output even before you expand it.
- To inspect the event that opened the run, select **Trigger** and expand **Raw details**. Use **Copy code** on the highlighted JSON block to copy the payload.
- **Retry** uses the saved agent definition. **Retry with current agent** appears when the definition has changed since the run and the server allows the action. Hover over a button to see the harness and model that it uses, or what has changed.

## Review items that need attention

Open **Overview** or select the bell in the toolbar. **Needs attention** groups entries by kind and shows the count for each group. Hover over a relative time to see the exact timestamp. If the server supplies no time for the entry or its run, **First seen** shows when the desktop app first received the entry during this session.

Each entry shows the title, message, and buttons that the server supplies, the same as in the web app. An approval also shows the number and title of its issue or pull request, or the name that a plugin gives to its item, such as a Sentry issue. A button that you can't use is disabled, and its tooltip gives the reason. When nothing is waiting, the list says **Nothing needs attention**.

Select **Details** to read the full notice with Markdown formatting. Select a linked heading to open the issue, the pull request, or the item of a plugin in your browser.

Some actions, such as **Discard leftovers**, ask you to confirm before they run. If the entry disappears or stops offering the action while the confirmation is open, the confirmation closes.

**Removed workers** in **Instance > Workers** lists each worker that has running or recorded attempts but isn't in the configuration, even if you dismissed its entry. **Discard leftovers** asks for confirmation there too. It is available after the last attempt on the worker ends.

While an action runs, its button shows the moving usine mark, or its progress for **Return the answer now**, **Cancel run**, and **Dismiss**. Until the server responds, you can’t repeat the action or select another action on the same entry or run. This applies everywhere that the run has buttons: its entry, its item under **Stalled**, its card, its drawer, and its page. When you act on a run or reset a cycle budget, the entry disappears on success. If the action fails, the error appears beside the button, and the buttons become available again. If the server restarts during an action, the buttons also become available again. Check the result before you retry. To restore a dismissed entry, expand **Dismissed** and select **Undo**.

Each item under **Stalled**, and each stalled card on **Board**, shows the one action that the server picks to unblock it, such as **Resume** or **Reset cycle budget**. The action is disabled, with the reason in its tooltip, if you can't use it.

On **Overview**, **Running** and **Recent runs** show what asked for the approval of a run, such as **ready-for-agent added by octocat**. A run that needed no approval has no such line.

## Read tables

Tables on **Overview**, **All tasks**, and settings pages use the full width of their cards. In a narrow window, scroll horizontally inside a card to see the remaining columns.

On **All tasks**, hover over a shortened title to see the full title. The column headings stay visible as you scroll down the list.

## Configure the supervisor and loop access

As an instance admin, open **Instance > Settings**. Enter Markdown in **Supervisor persona** to give the supervisor [standing instructions](/reference/configuration/settings/#standing-instructions). Turning off the supervisor preserves the instructions. Clear the field and save to remove them.

Set **Supervisor event turns per day** to limit [turns started by events](/guides/ask-the-supervisor/#start-turns-from-events). Leave it blank for unlimited turns. **Supervisor rules** shows how many turns the instance has queued since midnight UTC.

Select **New rule**, enter a name, and choose an instance or project scope. Set the stream, CEL condition, instruction, and maximum turns per item. To narrow the scope, enter comma-separated repository names or tags. New rules start paused. Clear **Paused** and save to activate a rule with your access. Select **View history** beside a rule to see its revisions, or filter project or instance history by **Supervisor rule**.

For an issue or pull request loop, set [**Item access**](/reference/configuration/loops/#item-access) when creating the loop or under **More settings** in the loop editor. Keep **Exclusive** if the loop can change the branch. **Shared** lets read-only loops run together. When another run holds the item, the task stays pending and shows which loop must finish.

## Edit configuration

The server supplies the starting configuration for new entities. In an editor, select **Edit as text** to work in YAML or Markdown. The server checks your draft as you type. Use the line numbers beside the text to find a reported error. If a file fails to load, the editor explains what went wrong and shows the failing expression when the server supplies one. Correct any errors before selecting **Edit as form**.

When the entity has a revision, **Changed by** shows who made the last change and how long ago. Select **View history** to see revisions for the open entity. In **History**, each revision shows the diff of the entity's YAML or Markdown file, with syntax highlighting. An older revision without the text of the file shows the stored values as JSON. Select a changed entity to open its page. A loop that isn't loaded, because it needs a repair or waits for a restart, opens as text. A deleted entity is plain text. If you can't revert a revision, **Revert** is disabled with the reason. If someone else saves a change while you edit, the conflict diff uses the same YAML or Markdown highlighting as the source editor.

- To save from a configuration form or the source editor, press **Command+Enter** on macOS or **Ctrl+Enter** on Windows and Linux.
- In the label form, the same shortcut applies the label and saves pending Flow changes. To stage the label without saving, use the form button. **Command+S** on macOS or **Ctrl+S** on Windows and Linux saves pending changes on **Loops**.
- To insert a payload field, press **Ctrl+Space** in a loop condition, approval expression, priority, or prompt. This also works in the expanded prompt editor.

When you save a form, the app keeps settings it doesn't display, including nested settings added in newer server versions. Clear an optional field to remove it. Changing a worker's kind keeps shared settings such as the concurrency limit and pause status. For example, switching from **SSH** to **Local** removes the SSH destination, port, and identity file.

- In **Loops > Flow**, select a loop and open **Loop actions** (•••) beside **Preview**. Choose **Edit as text** to change the Markdown or YAML source, including [agent tools](/reference/configuration/loops/#agent-tools). If you have unsaved Flow changes, choose **Keep editing** to return and save them or **Discard** to open the saved source. **Save changes** reloads the loop in the form.
- To edit the source beside the canvas, switch the loop's drawer to **YAML**. Your edit stays when you switch back to **Form** and when the app reloads the project. On **Form**, **Save** writes the pending form changes and leaves your edit of the source unsaved. On **YAML**, it writes the source, or the pending form changes if the source has no edit. If another member changed the loop after you started, the save reports a conflict and leaves their change in place. When you close the drawer or open another loop, choose **Keep editing** to return to the source or **Discard** to drop your edit.
- If another member deletes a loop that you have unsaved changes to, a message above the canvas names it. Copy what you need, then select **Discard changes**. If the form can't show a loop's newest revision, the drawer says so. Select **YAML** to read or edit that revision. If you have an unsaved edit of an older revision, **YAML** keeps showing your edit: copy what you need, then select **Discard YAML edit** to see the new source.
- If you can't change a project's loops, **Loops** is read-only. Select a loop to read its settings and prompt, or switch its drawer to **YAML** to read and copy the source. In **List**, **View** takes the place of **Edit**. The page is also read-only while the app can't read the project's settings.
- When project history is available, choose **View history** from the same menu to see revisions for this loop. If you have permission to delete the loop, choose **Delete loop**, check the loop name, and confirm.
- In **Loops > List**, select **Open loop** under **Not loaded** to repair the YAML frontmatter or Markdown prompt. Save the correction, or select **Delete** and confirm to remove the loop.
- In the loop editor, choose a stream under **Runs on**. For **Schedule**, enter a cron expression and time zone. Plugin streams show their declared settings. For item streams, use **Backfill** to include or skip existing items, or keep the stream default.
- Select **Fields** beside a trigger condition, approval condition, or prompt to search the fields that the server provides for the selected stream, including plugin streams. Select a path to insert it at the cursor. In a prompt, the app adds `{{ }}` around a new expression. Replace `[0]` with the list index you need.
- To copy a path, select **Copy field** beside **Repositories**, or choose a stream under **Copy a loop field** in the label form. Select a path to copy it to the clipboard.
- In **Plugins**, open a plugin and edit its settings. For each secret, enter the name of the environment variable that holds it on the server. Keep secret values out of the configuration.

Hover over a board title, repository, loop, or worker name to read the full text. Hover over a label to read its GitHub description or over a machine's elapsed time to see the timestamp.

## Message the supervisor

Select **New conversation** in the sidebar to start a thread, or select a conversation under **Conversations** to reply. The conversation uses the full width of the window. To ask about a specific run, open the run drawer and use **Message the supervisor about this run**. Press **Enter** to send or **Shift+Enter** to start a new line. Your message stays visible while the thread refreshes. If the connection to the server is lost before it confirms a message from a run drawer, the app says so and keeps the text in the drawer. Look for the message in **Conversations** before you send it again.

The scope picker lists only the projects and instance where you can post. Posting requires **operate** access to the selected scope. If you lack access, the app shows a read-only notice in place of the message box and attachment controls.

Select **Attach files**, paste a screenshot or copied files, or drop files onto the message box. A message can include up to eight files totaling 2 MiB. Select a filename to remove it before sending. The thread shows image previews and captions. Select an attachment's filename in the thread to save a copy. Everyone who can read the thread can download its files.

While the supervisor replies, the status shows the latest reasoning line the harness provides. Expand a summary to read the reasoning and tool calls in order. A task lookup shows the task number, and a board move shows the destination lane. If the supervisor can't reopen its saved session, a line above the turn says that it started a new one and whether the [earlier messages were sent again](/guides/ask-the-supervisor/#continue-after-a-new-session).

The header shows cumulative token usage, reported cost, and the change since the preceding usage report. Select the token count for a breakdown. When the harness reports context usage, a small ring below the message box, at the right end of the line with the **Send** and **New line** keys, shows how much of the context window the latest request used. To see the token count and the window size, hover over the ring or move the keyboard focus to it.

The unread count refreshes when the desktop window regains focus, including after you read a thread in the web UI. For more about access, file limits, and permission requests, see [Ask the supervisor](/guides/ask-the-supervisor/).

## Run conversations on this computer

When you're connected to a remote instance, the supervisor can run on your computer, with your own Claude Code or Codex sign-in. The instance keeps the conversations and runs the tools. See [Run the supervisor on your computer](/guides/run-the-supervisor-on-your-computer/) for the requirements and for what an agent can do on your computer. On a local connection, **Supervisor** says **Conversations already run on this computer.**

### Set up this computer

1. Select your account at the bottom of the sidebar, choose **Settings…**, and go to **Supervisor**.
2. Under **This computer**, check the row of **Claude Code** or **Codex**. If it says **Signed in**, such as **Signed in · Claude Max**, continue with the next step. Otherwise, fix what the row says:
   - **Not installed**: select **Install**, run the command in a terminal, and select **Check again**.
   - **Not signed in**: select **Sign in** and finish in your browser. The row shows **Waiting for sign-in…** until you do. To use a terminal instead, select **Sign in from a terminal**, run the command, and select **Check again**.
   - **Update required**: the row shows the version that you have and the lowest version that works. Run the command and select **Check again**.
   - **No models available**: the agent is signed in, but offers no model. Check your plan, and select **Check again**.
   - **Can't be checked**: usine can't use the agent's folder on this computer. Make sure that you can write to it, and select **Check again**.

   **Check again** also finds an agent that you installed in a new folder of your login shell's `PATH`, or that moved to another one. It updates every connection whose switch is on, so **Runs on** soon shows the same in the app and in the web UI. In the app, you can choose this computer in **Runs on** as soon as the row says **Signed in**, while the instance still gets the result. If an instance doesn't answer, select **Check again** once more.
3. Turn on **Run conversations on this computer**. Below the switch, the app says **Connecting…**, **Connected**, or **Not connected** while it tries again.

Your computer runs your conversations while the app is open, for each connection whose switch is on, also while another connection is open. It goes on when you [close the window](#close-the-window-or-quit) and the app stays behind its icon. When you quit, conversations on this computer wait until you open the app again. If a conversation is running, the app asks before it quits: **Quit** stops it, and **Keep running** returns to the app.

The first time you start a conversation with a signed-in agent while the switch is off, the app asks whether to run your conversations with it. Select **Use this computer** to turn the switch on, or **Not now**. After you answer, the app doesn't ask again.

**Supervisor** also has these settings:

- **Name** is what the instance and your other apps call this computer. It follows a rename in the web UI or in another app.
- **Path** is the program to run for an agent. Leave it empty to use the one that your login shell finds, which the empty field shows. If a path that you enter has no program, the app says so. The app never runs another program instead.
- **Agent**, **Model**, and **Effort** are the defaults for new conversations. The model list has the models that the agent reports, then the other ones of the [model catalog](/reference/configuration/models/), which also has the efforts. You can type another model or effort. Until you choose an effort, the agent uses its own default for the model.
- **Computers** lists all of your computers on this instance, with the agent and sign-in that a connected one uses, such as **Connected · Claude Code · Claude Max**, or the time that it was last seen. **Remove** takes a computer off the list and stops its connection. If you remove this computer, its switch turns off too.

If you remove this computer in the web UI or in another app, the switch turns off, and **Supervisor** says that the instance removed it. The computer returns only when you turn the switch on again. It then has a new ID on that connection, and conversations that ran on it wait until you choose another place for them.

The app keeps the ID of this computer in `computer-id` in its data folder, and the new IDs in `computer-ids.json` beside it. If it can't use one of these files, or can't save a new ID, it doesn't connect this computer, and **Supervisor** shows the path of the file. Make sure that you can read and write the file and its folder, or restore the file from a backup, and select **Check again**. If the file is damaged, delete it and select **Check again**. The switch stays on, and this computer gets a new ID. After you delete `computer-ids.json`, it gets a new ID on every connection. While `computer-ids.json` is damaged, the app keeps that new ID in `computer-id.new` beside it. If **Supervisor** shows the path of `computer-id.new`, the app can't replace or delete that file. Keep the app open, delete the file, and select **Check again**. Conversations that ran on this computer under the old ID wait until you choose another place for them.

If you give a connection another `id` in `config.json` while the app can't read or save `computer-ids.json`, your keychain keeps the change, and the app saves it later, also after a restart. If the file has a different ID for the connection by then, the app doesn't change that ID, and doesn't connect this computer on the connection, even if you change the `id` back. To use the ID that the connection had, remove the entries of its old and new `id` from the file, and select **Check again**. To use the ID in the file, disconnect, and sign in again. If another connection got the old `id`, it waits until you do one of these, and then keeps its own ID.

If this computer can't connect, **Supervisor** shows why and what to do, such as which side to update. After you fix the cause, select **Check again**. The app also tries again when it reconnects to the instance. If the message is **This token has less access than your account**, see the [prerequisites](/guides/run-the-supervisor-on-your-computer/#prerequisites).

The app saves the switch, the name, and the defaults for each connection as `computer`, in its entry under `connections` in `usine-rune/config.json`. It saves the paths for all connections as `harnesses.claude.path` and `harnesses.codex.path`.

### Choose where a conversation runs

Select **Runs on** below the message box, and choose **Instance**, **This computer**, or another of your computers. The line under each place names the agent and sign-in that it uses, or says why it can't run your message, such as **Not connected**. On a computer, you can also choose the agent, model, and effort. The **Model** list has the models that the agent reports, then the other ones of the [model catalog](/reference/configuration/models/). The **Effort** list has **Default**, for the effort that the agent uses on its own, and the efforts of the model. Both accept another value that you type.

A new conversation starts on **This computer** when the switch is on and an agent can run, also while the computer connects, and otherwise on **Instance**. After a start, the send button waits until the app has checked the agents, and the message box says **Checking this computer's agents…**. The first time that you turn on the switch, it also waits until this computer connects to the instance. To send sooner, choose another place. A conversation keeps its place until you choose another one. If you removed its computer, or if the instance can't run it, choose another place under **Runs on**.

Under each answer, a line says where it ran, such as **Ran on MacBook Pro · Claude Max** or **Ran on the instance**. When an answer can't run or doesn't finish, the conversation says why:

- **Waiting for MacBook Pro to connect.** The message runs when the computer connects. Select **Run on the instance** to run only this message there now, or **Cancel**.
- **Waiting for MacBook Pro to finish another conversation.** The computer runs as many conversations as it can. The message runs when one ends, and has the same two buttons.
- **MacBook Pro disconnected before the answer was complete.** Select **Try again** to send the message again.
- **Usage limit reached. Resets at 3:45 PM.** Select **Try again** after the limit resets, or **Run on the instance**, which sends the message again and moves the conversation there.

You see **Try again** and **Run on the instance** only for your own messages, and **Run on the instance** only when the instance has a supervisor that you can use.

## Create a GitHub issue

If you have permission to create issues, open a project's **Board** and select **New issue**. Choose a repository, enter a title, and add an optional body. Choose a writable lane to apply its labels, or leave **No lane (no labels)** selected. Lane labels can start matching loops.

Select **Create issue** to publish as the instance's GitHub identity. If GitHub rejects the request, you can edit the draft and try again.

## Respond to Needs attention

Open **Needs attention** on **Overview** or in the notification tray.

- For a supervisor permission request, select **Open conversation**. When the supervisor proposes an issue, review the repository, title, full body, and lane before you approve it. After creation, select the issue number to open GitHub.
- When an agent has answered and is waiting for background work, select **Return the answer now** to stop the remaining work and use that answer. The run transcript shows when the wait starts and ends, and who requested the answer.

When a loop reaches its cycle budget, **Overview** shows charged and refunded runs separately if any runs were refunded. For a pull request, the entry also shows how much it grew since the first run of the cycle and links its latest review, as [Retry a run](/guides/retry-a-run/#procedure) describes. Saving a loop in the Flow editor preserves the outcome's `charge: false` setting.

## Check for a server upgrade

In **Instance > Settings**, select **Check** under **Server upgrades** to check the instance's configured release channel. This requires permission to check for upgrades. Checking leaves the running version in place. If the server can't manage its own upgrades, the section has no **Check** and links to [Upgrade an instance](/guides/upgrade-an-instance/), which has the steps for each installation type.

The app waits up to 120 seconds for the answer to **Check** or **Upgrade now**. If no answer comes, the app reads the upgrade status and shows an error only when no upgrade is waiting or installing.

## Updates and release channels

Packaged desktop builds check for updates automatically in the background:

- **Stable**: checks every 4 hours
- **Pre-release**: checks every 15 minutes

Select your account at the bottom of the sidebar and choose **Updates…** to view your installed version, check for updates manually, switch channels, or apply a staged update. A pre-release build has a **Pre-release** badge beside its version.

The app checks the download size and SHA-256 digest against the channel manifest. On macOS, it verifies the Apple Developer ID signature, Team ID, bundle identifier `dev.usine.desktop`, Hardened Runtime, and notarization. On Linux, it checks the Ed25519 signature. On Windows, it extracts the ZIP and checks the Authenticode signature and publisher of `usine-rune.exe`. Select **Restart to update** to launch the verified version. If a run or a conversation is in progress on this computer, the app [asks first](#close-the-window-or-quit): **Restart** goes on with the update, and **Keep running** or **Cancel** returns to the app.

On macOS and Linux, a helper installs the update after the app quits. It then starts the new version and checks that it runs. The helper tries up to five times to start the app, and waits up to three seconds each time to see that it runs. If the app still doesn't start on macOS, a notification asks you to open it from **Applications**. The helper writes its steps and errors to `updates/apply.log` in the app's cache folder, and keeps the last 200 lines:

- **macOS**: `~/Library/Caches/usine-rune/updates/apply.log`
- **Linux**: `~/.cache/usine-rune/updates/apply.log`, or under `$XDG_CACHE_HOME` if you set it

### Updates that need an instance upgrade

An update can use another API than the instance that you're connected to, so the new version couldn't connect to it. The app then doesn't install the update by itself, and the sidebar shows **Update needs an instance upgrade**. Select it to open the instance's **Settings** page, where an admin can [upgrade the instance](/guides/upgrade-an-instance/). In [essential mode](#visible-pages-and-essential-mode), that page shows only the upgrade. Members who aren't admins can't open that page. The app never upgrades the instance as part of its own update.

The update continues once the instance has the same API, or when you disconnect or switch to an instance that doesn't hold it. A release that is marked as required doesn't wait. To install the update anyway, open **Updates…** and select **Download update**, then **Restart to update**.

### Get pre-release versions

The desktop app publishes two release channels, each paired 1:1 with the matching `@usine/server` npm dist-tag:

- **Stable** tracks stable `@usine/server` releases (`latest`).
- **Pre-release** tracks prerelease `@usine/server` snapshots (`next`). After CI passes on `main`, changes to the desktop app, runtime bundling, macOS, Linux, or Windows packaging, or API contract trigger a new pre-release build. Maintainers can also publish one manually.

A pre-release build follows **Pre-release** until you switch channels. To switch channels, open **Updates…** from the account menu at the bottom of the sidebar, and turn **Get pre-release versions** on or off. You can also run **Get pre-release versions** or **Stop getting pre-release versions** from the command palette. The app checks the new channel at once, downloads its release if your installation updates in place, and installs it when you select **Restart to update**. The app saves your choice as `update_channel` in `usine-rune/config.json`, as `next` or `stable`.

The updater follows the active channel's current manifest rather than SemVer version ordering, so switching back from **Pre-release** to **Stable** installs the current stable release cleanly. A switch also discards an update that the previous channel downloaded, so the app never installs it, even after a restart.

### Install-source behavior

How updates apply depends on how you installed the app:

- **Writable macOS `.app` bundles** (including Homebrew cask installs in `/Applications`) and **Linux user-local installs** (`install-linux.sh`) download, verify, and swap in place.
- **Windows per-user installs** stage updates in a new version folder and switch the Start menu shortcut and `usine-desktop://` links to the new executable on launch.
- **Read-only or Gatekeeper App-Translocated bundles** (for example, launched directly from a mounted `.dmg` or `Downloads`) link to the download instead of updating in place. Move **Usine.app** to `/Applications` to enable in-place updates.
- **Package-managed installs** (such as Linux `.deb`, `.rpm`, or Nix installs) display **Updated by your package manager** and show upgrade instructions instead of mutating managed files.
- **Source builds** launched from a repository checkout or Cargo target directory display **Updated from your source checkout**.

### Disable automatic updates

Disable update checks with an environment variable or a macOS preference:

- **Environment variable**: set `USINE_DISABLE_UPDATES=1` (also accepts `true`, `yes`, or `on`).
- **macOS user or MDM managed preference**: set boolean `DisableUpdates` to `true` in domain `dev.usine.desktop` (checked in `/Library/Managed Preferences/dev.usine.desktop` and user defaults):

  ```sh
  defaults write dev.usine.desktop DisableUpdates -bool true
  ```

## Version compatibility

One app can connect to local and remote instances on different releases, including different **Pre-release** builds. When reconnecting with a saved token, the app checks the instance’s [API versions](/reference/operator-api/#paths-and-versions) and your session in parallel. It reports any version mismatch first. Once both checks pass, the app loads the overview and other instance data together.

For API 0.x, the app and instance compare fingerprints of the API and message catalog. An older instance without a fingerprint requires the exact same release of the app. Update both the app and the instance to use fingerprint matching.

If the app and instance use incompatible APIs, the app shows **App update required**, **Instance upgrade required**, or **Version mismatch** with both release versions highlighted by which side is behind. Select **Check for updates…**, **Switch to Stable…**, or **Switch to Pre-release…** when the app should update, or upgrade the instance when it's behind. You can also select **Switch connection…** to use another instance.

When the instance is behind and the app has a saved sign-in for it, an admin can upgrade it from the **Instance upgrade required** screen:

1. Select **Upgrade instance**. The app reads the available version and what the upgrade does to the running attempts, and changes nothing yet.
2. Select **Upgrade now**. The screen shows the progress, and the app connects when the instance is back on a compatible version. If the instance is then newer than the app, the screen shows **App update required**.

Without a saved sign-in, or when the instance has no newer release on its channel, the screen shows the command to run in the instance folder, such as `usine upgrade --channel next` on an instance that runs a **Pre-release** build. After you [upgrade the instance](/guides/upgrade-an-instance/) this way, select **Check again**.

From API v1 onward, a matching API major version connects normally unless the instance requires a newer minimum client revision. An instance one API major version behind connects with a compatibility warning banner at the top of the workspace. A wider version gap blocks the connection with **App update required** (with an **Updates…** button) or **Instance upgrade required**.

To connect to a server on a different version during local development, launch with `--allow-version-mismatch`.
