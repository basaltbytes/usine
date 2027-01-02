---
title: Host usine on a Mac
description: Run an always-on orchestrator with launchd, tailnet HTTPS, and managed upgrades.
---

Run one instance as a macOS LaunchAgent owned by your login user. launchd starts the orchestrator at login and restarts it if it exits, while a second LaunchAgent runs package upgrades and rollbacks while the orchestrator stops.

## Prerequisites

- An always-on Mac with Homebrew and persistent storage
- [GitHub CLI](https://cli.github.com/) signed in to your GitHub account as your login user, with push access to your repositories; or a GitHub account that can create and install a GitHub App
- A login session after each reboot (LaunchAgents stop when you log out; for unattended startup before login, [host usine on a Linux server](/guides/host-usine-on-linux/))

The examples below use `/Users/usine` and `/opt/homebrew`. Replace both with your home directory and the output of `brew --prefix` (Intel Macs commonly use `/usr/local`). Always use absolute paths in plists because launchd does not expand `~` or shell variables.

## Install

1. Install Node.js and the tools required by the upgrade helper:

   ```sh
   brew install node@22 coreutils findutils flock
   export PATH="$(brew --prefix node@22)/bin:$HOME/.local/bin:$(brew --prefix coreutils)/libexec/gnubin:$(brew --prefix findutils)/libexec/gnubin:$(brew --prefix)/bin:$PATH"
   npm install --global --prefix "$HOME/.local" @usine/server@next
   mkdir -p "$HOME/factory/.usine/upgrade" "$HOME/Library/LaunchAgents"
   chmod 700 "$HOME/factory/.usine" "$HOME/factory/.usine/upgrade"
   touch "$HOME/factory/.env"
   chmod 600 "$HOME/factory/.env"
   printf 'USINE_LAUNCHD_SERVICE=gui/%s/dev.usine\n' "$(id -u)" >> "$HOME/factory/.env"
   ```

   During the beta, usine is published as pre-releases, under the `next` tag on npm. Keep one instance per global npm prefix so managed upgrades affect only this instance. Both LaunchAgents require the `PATH` shown below, including the GNU `gnubin` directories.

2. Save `~/Library/LaunchAgents/dev.usine.plist`:

   ```xml
   <?xml version="1.0" encoding="UTF-8"?>
   <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
   <plist version="1.0">
   <dict>
     <key>Label</key><string>dev.usine</string>
     <key>ProgramArguments</key>
     <array>
       <string>/opt/homebrew/opt/node@22/bin/node</string>
       <string>/Users/usine/.local/lib/node_modules/@usine/server/dist/main.js</string>
       <string>up</string>
     </array>
     <key>WorkingDirectory</key><string>/Users/usine/factory</string>
     <key>EnvironmentVariables</key>
     <dict>
       <key>HOME</key><string>/Users/usine</string>
       <key>PATH</key><string>/opt/homebrew/opt/node@22/bin:/Users/usine/.local/bin:/opt/homebrew/opt/coreutils/libexec/gnubin:/opt/homebrew/opt/findutils/libexec/gnubin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
     </dict>
     <key>RunAtLoad</key><true/>
     <key>KeepAlive</key><true/>
     <key>ThrottleInterval</key><integer>10</integer>
     <key>ExitTimeOut</key><integer>420</integer>
     <key>StandardOutPath</key><string>/Users/usine/factory/.usine/usine.log</string>
     <key>StandardErrorPath</key><string>/Users/usine/factory/.usine/usine.log</string>
     <key>Umask</key><integer>63</integer>
   </dict>
   </plist>
   ```

   Keep `up` in the foreground so launchd tracks the process; `ExitTimeOut` allows 420 seconds for shutdown, which covers the [handover](/guides/upgrade-an-instance/#what-happens-to-running-attempts) of the running attempts. launchd kills usine when this time ends, so raise it before you use `usine stop --wait` or `usine restart --wait`. Because LaunchAgents do not inherit shell startup files, put worker credentials in `~/factory/.env` and include any local harness binaries in `PATH`.

3. Save `~/Library/LaunchAgents/dev.usine-upgrade.plist`:

   ```xml
   <?xml version="1.0" encoding="UTF-8"?>
   <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
   <plist version="1.0">
   <dict>
     <key>Label</key><string>dev.usine-upgrade</string>
     <key>ProgramArguments</key>
     <array>
       <string>/bin/bash</string>
       <string>/Users/usine/factory/.usine/upgrade/run.sh</string>
     </array>
     <key>WorkingDirectory</key><string>/Users/usine/factory</string>
     <key>EnvironmentVariables</key>
     <dict>
       <key>HOME</key><string>/Users/usine</string>
       <key>PATH</key><string>/opt/homebrew/opt/node@22/bin:/Users/usine/.local/bin:/opt/homebrew/opt/coreutils/libexec/gnubin:/opt/homebrew/opt/findutils/libexec/gnubin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
     </dict>
     <key>RunAtLoad</key><false/>
     <key>KeepAlive</key><false/>
     <key>StandardOutPath</key><string>/Users/usine/factory/.usine/upgrade/helper.log</string>
     <key>StandardErrorPath</key><string>/Users/usine/factory/.usine/upgrade/helper.log</string>
     <key>Umask</key><integer>63</integer>
   </dict>
   </plist>
   ```

   Keep `RunAtLoad` and `KeepAlive` set to `false` so login or helper exits do not trigger upgrades. If you change the orchestrator label, name the helper `<label>-upgrade`.

4. Validate and load both LaunchAgents from the owning user's session (without `sudo`):

   ```sh
   plutil -lint "$HOME/Library/LaunchAgents/dev.usine.plist" "$HOME/Library/LaunchAgents/dev.usine-upgrade.plist"
   chmod 600 "$HOME/Library/LaunchAgents/dev.usine.plist" "$HOME/Library/LaunchAgents/dev.usine-upgrade.plist"
   launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/dev.usine-upgrade.plist"
   launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/dev.usine.plist"
   cd "$HOME/factory"
   usine status
   usine sign-in-link
   ```

   Open the sign-in link locally to complete GitHub App setup and first-admin enrollment. Once running, `usine status` reports `gui/<uid>/dev.usine, managed with launchctl`.

## Prevent sleep and enable HTTPS

Keep the Mac on AC power and disable system sleep on AC power:

```sh
sudo pmset -c sleep 0
pmset -g custom
```

The display can still sleep, though closing a laptop lid may suspend the machine.

To publish the loopback listener over HTTPS on a Tailscale tailnet:

```sh
tailscale serve --bg http://127.0.0.1:7331
```

Set `USINE_ORIGIN` in `~/factory/.env` to the HTTPS URL Tailscale prints, update the GitHub App callback URL to `<origin>/api/auth/callback`, and run `usine restart` from `~/factory`. See [Expose an instance over HTTPS](/guides/expose-an-instance/).

## Lifecycle and upgrades

Run `usine stop`, `usine up --detach`, and `usine restart` as the owning user from `~/factory`. These commands manage the LaunchAgent via `launchctl` using the `USINE_LAUNCHD_SERVICE` value in `.env`, and launch arguments come from `dev.usine.plist`. To keep the service disabled across future logins, remove `dev.usine.plist` after stopping it.

`usine upgrade --check` and **Instance > Settings** use the same release channels and handover as Linux deployments. The helper backs up the runtime database of the stopped server, installs the target version, and restores the prior package and database if installation or readiness fails. See [Upgrade an instance](/guides/upgrade-an-instance/) for backup retention and recovery.

To customize backup storage or retention, set `USINE_UPGRADE_BACKUP_DIR` and `USINE_UPGRADE_BACKUP_KEEP` in `dev.usine-upgrade.plist`, then reload the helper while no upgrade is active:

```sh
launchctl bootout "gui/$(id -u)/dev.usine-upgrade"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/dev.usine-upgrade.plist"
```

## Check the result

```sh
launchctl print "gui/$(id -u)/dev.usine"
curl --fail http://127.0.0.1:7331/api/ready
tail -n 80 "$HOME/factory/.usine/usine.log"
tail -n 80 "$HOME/factory/.usine/upgrade/helper.log"
```

Confirm that `/api/ready` returns `{"ok":true}`. Test `usine stop`, `usine up --detach`, and `usine restart` to verify that the PID updates in `launchctl print` and `usine status`, and configure log rotation for both log files.
