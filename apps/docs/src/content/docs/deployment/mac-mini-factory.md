---
title: A Mac mini as a software factory
description: Set up a Mac mini that stays on, takes GitHub issues, runs coding agents, and opens pull requests.
---

Start with an empty Mac mini and end with an instance that works all day. You add a label to a GitHub issue and approve the run. An agent on the Mac writes the change and opens a pull request, which you review from your usual computer.

```mermaid
---
config:
  flowchart:
    nodeSpacing: 24
    rankSpacing: 36
    padding: 8
---
flowchart TB
  accTitle: Parts of the setup
  accDescr: A laptop or a phone opens usine on the Mac mini over Tailscale. usine reads issues from GitHub and starts a coding agent on the same Mac. The agent pushes a branch and opens a pull request on GitHub.

  laptop["Laptop or phone"] -->|"HTTPS over Tailscale"| usine
  subgraph mac["Mac mini"]
    usine["usine"] -->|starts| agent["Coding agent"]
  end
  usine -->|"reads issues"| github["GitHub repository"]
  agent -->|"opens pull requests"| github
```

The examples use the repository `acme/core`, the GitHub account `octocat`, a Mac named `mini`, and the instance folder `~/factory`. Replace the first three with yours.

## Prerequisites

- A Mac mini with a display and a keyboard for the setup. usine needs at least 1.5 GiB of memory for each agent that works at the same time, and warns below 3 GiB. The builds and tests of your repository can need more.
- A GitHub account that can push to the repository.
- A subscription or an API key for the coding agent that you want to run.
- A [Tailscale](https://tailscale.com/download) account, to open the instance from your other devices.

The agents run as the macOS user that runs usine. They can read that user's files and use that user's logins, so give the factory its own macOS account, and sign in there only to what the agents need.

## Prepare the Mac

1. In **System Settings > Users & Groups**, create an administrator account for the factory, such as `usine`. Log in to it, and do the rest of this tutorial there.
2. Turn off system sleep, and make the Mac start again after a power cut:

   ```sh
   sudo pmset -c sleep 0 autorestart 1
   ```

   To check the result, run `pmset -g custom`. Under **AC Power**, it shows `sleep` with `0` and `autorestart` with `1`. The display can still sleep.

3. In **System Settings > Users & Groups**, set **Automatically log in as** to the factory account. usine starts when this account logs in. Without this setting, it doesn't run after a restart until you log in on the Mac.

   macOS [doesn't offer automatic login while FileVault is on](https://support.apple.com/en-us/102316). If you keep FileVault on, log in yourself after each restart. With automatic login, anyone who can restart the Mac gets into the account, so keep the Mac in a place that you trust.

4. In **System Settings > General > Sharing**, turn on **Remote Login** for the factory account. You connect over SSH later to print sign-in links from your other devices.

## Install the tools

1. Install [Homebrew](https://brew.sh), and run the commands that its installer prints at the end.
2. Install Node.js, Git, the GitHub CLI, and the three packages that usine's upgrade helper needs:

   ```sh
   brew install node@22 git gh coreutils findutils flock
   ```

3. Put Node.js and the folder for usine on your `PATH`:

   ```sh
   echo 'export PATH="$(brew --prefix node@22)/bin:$HOME/.local/bin:$PATH"' >> ~/.zprofile
   ```

   Open a new terminal window for the rest of the tutorial. There, `node --version` prints `v22.22.0` or later.

4. Sign in to GitHub. The `workflow` scope lets agents change files in `.github/workflows`:

   ```sh
   gh auth login --scopes workflow
   ```

   Afterward, `gh auth status` shows your account.

5. Install what the checks of your repository need, such as a package manager or a database. Use Homebrew, or install into `~/.local/bin`: the background service finds commands only in these two places and in the system folders.

## Install a coding agent

1. Install the agent that you have a subscription or an API key for, and sign in to it.

   For Claude Code, follow [Set up Claude Code](https://code.claude.com/docs/en/setup), then sign in:

   ```sh
   claude auth login
   ```

   To check the sign-in, run `claude auth status`.

   For Codex, install version 0.164.0 or later of the [Codex CLI](https://developers.openai.com/codex/cli), then sign in:

   ```sh
   codex -c 'cli_auth_credentials_store="file"' login --device-auth
   ```

   The option saves the login in a file, because usine can't read it from the macOS keychain. To check the sign-in, run `codex login status`.

   To use an API key instead, skip the sign-in, and enter the key under **Provider connections** when you [connect GitHub](#connect-github). For Pi and Antigravity, see [Harness requirements](/reference/configuration/agents/#harness-requirements).

2. Check where the command is, for example for Claude Code:

   ```sh
   command -v claude
   ```

   The path must start with `/Users/usine/.local/bin`, with your account in place of `usine`, or with the folder that `brew --prefix` prints, followed by `/bin`.

## Install usine

```sh
npm install --global --prefix "$HOME/.local" @usine/server@next
usine --version
```

The beta has the npm tag `next`. Without the tag, npm installs the latest stable release, which doesn't match this page. `usine --version` prints a pre-release number, such as `0.10.1-next.1442.g599efbb.1.1`.

## Register a repository

1. Copy the starter folder:

   ```sh
   npx --yes degit basaltbytes/usine/examples/essential ~/factory
   cd ~/factory
   ```

2. Replace the content of `usine.yaml` with this configuration, and both `acme/core` with your repository:

   ```yaml title="usine.yaml"
   version: 2
   settings:
     upgrade_channel: next
   repos:
     - name: acme/core
   projects:
     - id: main
       name: Main
       repositories: [acme/core]
       labels:
         - name: ready-for-agent
   workers:
     - name: local
       kind: local
       max_concurrent_attempts: 2
   ```

   `upgrade_channel: next` keeps the instance on the beta. `max_concurrent_attempts` is the number of agents that work at the same time.

3. If you use Codex, change the first lines of `agents/developer.md`, and keep the instructions below them:

   ```yaml title="agents/developer.md"
   ---
   harness: codex
   model: gpt-6-astra
   options:
     effort: medium
   ---
   ```

4. Create the file for the service's settings and credentials, which only your account can read:

   ```sh
   mkdir -p .usine/upgrade
   chmod 700 .usine .usine/upgrade
   touch .env
   chmod 600 .env
   printf 'USINE_LAUNCHD_SERVICE=gui/%s/dev.usine\n' "$(id -u)" >> .env
   ```

The starter folder has one loop, `projects/main/loops/implement-issue.md`. It opens a run for each open issue with the label `ready-for-agent`, waits for your approval, and tells the agent to open a pull request without merging it. usine imports these files at its first start. After that, change the configuration in the web UI or with [`usine config`](/reference/configuration/config/).

## Start usine at login

macOS starts background programs with launchd, which reads one file for each service. You need two: one that runs usine and starts it again if it stops, and one that installs upgrades while usine is stopped. [Host usine on a Mac](/guides/host-usine-on-macos/) explains their settings.

1. Write the file of the main service. Paste the whole block; your shell fills in the paths:

   ```sh
   mkdir -p ~/Library/LaunchAgents
   BREW="$(brew --prefix)"
   SERVICE_PATH="$BREW/opt/node@22/bin:$HOME/.local/bin:$BREW/opt/coreutils/libexec/gnubin:$BREW/opt/findutils/libexec/gnubin:$BREW/bin:/usr/bin:/bin:/usr/sbin:/sbin"

   cat > ~/Library/LaunchAgents/dev.usine.plist <<EOF
   <?xml version="1.0" encoding="UTF-8"?>
   <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
   <plist version="1.0">
   <dict>
     <key>Label</key><string>dev.usine</string>
     <key>ProgramArguments</key>
     <array>
       <string>$BREW/opt/node@22/bin/node</string>
       <string>$HOME/.local/lib/node_modules/@usine/server/dist/main.js</string>
       <string>up</string>
     </array>
     <key>WorkingDirectory</key><string>$HOME/factory</string>
     <key>EnvironmentVariables</key>
     <dict>
       <key>HOME</key><string>$HOME</string>
       <key>PATH</key><string>$SERVICE_PATH</string>
     </dict>
     <key>RunAtLoad</key><true/>
     <key>KeepAlive</key><true/>
     <key>ThrottleInterval</key><integer>10</integer>
     <key>ExitTimeOut</key><integer>420</integer>
     <key>StandardOutPath</key><string>$HOME/factory/.usine/usine.log</string>
     <key>StandardErrorPath</key><string>$HOME/factory/.usine/usine.log</string>
     <key>Umask</key><integer>63</integer>
   </dict>
   </plist>
   EOF
   ```

2. In the same terminal, write the file of the upgrade service:

   ```sh
   cat > ~/Library/LaunchAgents/dev.usine-upgrade.plist <<EOF
   <?xml version="1.0" encoding="UTF-8"?>
   <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
   <plist version="1.0">
   <dict>
     <key>Label</key><string>dev.usine-upgrade</string>
     <key>ProgramArguments</key>
     <array>
       <string>/bin/bash</string>
       <string>$HOME/factory/.usine/upgrade/run.sh</string>
     </array>
     <key>WorkingDirectory</key><string>$HOME/factory</string>
     <key>EnvironmentVariables</key>
     <dict>
       <key>HOME</key><string>$HOME</string>
       <key>PATH</key><string>$SERVICE_PATH</string>
     </dict>
     <key>RunAtLoad</key><false/>
     <key>KeepAlive</key><false/>
     <key>StandardOutPath</key><string>$HOME/factory/.usine/upgrade/helper.log</string>
     <key>StandardErrorPath</key><string>$HOME/factory/.usine/upgrade/helper.log</string>
     <key>Umask</key><integer>63</integer>
   </dict>
   </plist>
   EOF
   ```

3. Check both files and load them:

   ```sh
   cd ~/Library/LaunchAgents
   chmod 600 dev.usine.plist dev.usine-upgrade.plist
   plutil -lint dev.usine.plist dev.usine-upgrade.plist
   launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/dev.usine-upgrade.plist
   launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/dev.usine.plist
   ```

   `plutil` prints `OK` for each file, and `launchctl` prints nothing.

4. Check that usine answers:

   ```sh
   curl http://127.0.0.1:7331/api/ready
   ```

   The answer is `{"ok":true}`. The first start can take a few seconds. If there is still no answer after a minute, read the log with `tail -n 80 ~/factory/.usine/usine.log`.

## Connect GitHub

1. Print a sign-in link, and open it in a browser on the Mac. It works once, for ten minutes:

   ```sh
   cd ~/factory
   usine sign-in-link
   ```

   ```text
   http://127.0.0.1:7331/sign-in#link=…
   ```

2. Under **Connect GitHub**, keep **Use my GitHub login** selected. Setup shows the account and what the choice means:

   > Uses octocat with the token from gh. Agents can access every repository you can, and commits, comments, and pull requests appear under your account. Local workers only.

3. Select **Continue as octocat**, with your login in place of `octocat`. Setup checks that the account can push to the repository and signs you in as the instance admin. If it can't use the repository, the message **usine can't use these repositories** gives the reason and the fix.
4. Under **Provider connections**, check that the row of your coding agent shows a green check.
5. Select **Open usine**.
6. Back in the terminal, check the instance:

   ```sh
   usine status
   ```

   ```text
   usine is running in /Users/usine/factory.
     pid       1187
     address   http://127.0.0.1:7331
     engine    @usine/server 0.10.1-next.1442.g599efbb.1.1, from /Users/usine/.local/lib/node_modules/@usine/server/dist/main.js
     github    octocat, personal identity, token from gh
     started   2027-01-04T08:12:31.204Z (2m 10s ago)
     service   gui/501/dev.usine, managed with launchctl
     runs      none open
   ```

   The `service` line confirms that launchd runs the instance. With Node.js 22, some commands first print `ExperimentalWarning: SQLite is an experimental feature and might change at any time`. You can ignore it.

With your own login, only you can sign in, and agents get a token for every repository that you can open. To give usine its own bot account, with a token for one repository at a time, select **Create a GitHub App** in step 2 and follow [Use a GitHub App](/guides/run-usine-locally/#use-a-github-app). Other people can then sign in too. [Use your GitHub login](/guides/use-your-github-login/) compares both.

## Run the first issue

1. Create an issue with the label. Describe the current behavior, the result that you want, and how to check it:

   ```sh
   gh issue create --repo acme/core --label ready-for-agent \
     --title 'Return 404 for an unknown order' \
     --body 'GET /orders/:id answers 500 when no order has the ID.

   Answer 404 with the body {"error":"order_not_found"}.
   Add a test that requests an unknown ID.'
   ```

   usine creates the label in the repository at its first poll. If `gh` answers that it can't find the label, wait a minute and run the command again.

2. Within about a minute, the run waits for approval. In the web UI, open **Main > All tasks**, select the task of the issue, then select the `implement-issue` run under **History**.
3. Read the **Prompt** tab, which has the text that the agent gets, and select **Approve**.
4. Follow the work in the **Transcript** tab. When the run ends, **Result** has the agent's report and the pull request.
5. Review and merge the pull request. With your own login, GitHub shows you as its author, so you can merge it but not approve it.

When you trust the results, let issues start without approval: open **Main > Loops**, select `implement-issue`, set **Approval** to **Not required**, and select **Save**. Anyone who can add the label then starts an agent on your Mac with the text of the issue as its task, so read an issue before you label it.

## Open the instance from another computer

usine listens only on the Mac itself. Tailscale gives it an HTTPS address that your own devices can open, and no one else. [Tailscale: when to use it](/deployment/tailscale/) explains the alternatives.

1. On the Mac, [install Tailscale](https://tailscale.com/docs/install/mac) and sign in. In its settings, install the [command-line tool](https://tailscale.com/docs/reference/tailscale-cli), so that `tailscale` works in the terminal.
2. Publish the instance in your tailnet:

   ```sh
   tailscale serve --bg http://127.0.0.1:7331
   ```

   If HTTPS is off in your tailnet, the command first prints a link to the page where you turn it on. Then it prints the address:

   ```text
   Available within your tailnet:

   https://mini.example-tailnet.ts.net/
   |-- proxy http://127.0.0.1:7331

   Serve started and running in the background.
   To disable the proxy, run: tailscale serve --https=443 off
   ```

   The setting stays after a restart of the Mac.

3. Give usine the address, without the last slash, and restart it:

   ```sh
   cd ~/factory
   echo 'USINE_ORIGIN=https://mini.example-tailnet.ts.net' >> .env
   usine restart
   ```

   If you created a GitHub App, also set its callback URL to `https://mini.example-tailnet.ts.net/api/auth/callback` in the App's settings on GitHub.

4. On the [Machines page](https://login.tailscale.com/admin/machines) of Tailscale, open the menu of the Mac and select **Disable Key Expiry**. Otherwise its key expires, [by default after 180 days](https://tailscale.com/kb/1028/key-expiry), and the address stops working.
5. Install Tailscale on your other computer or your phone, and sign in with the same account.

From now on, use the new address on the Mac too. Sessions of `http://127.0.0.1:7331` don't apply to it, so sign in again.

### Web UI

1. From your other computer, connect to the Mac:

   ```sh
   ssh usine@mini.example-tailnet.ts.net
   ```

2. On the Mac, print a sign-in link:

   ```sh
   cd ~/factory
   usine sign-in-link
   ```

   The link now starts with `https://mini.example-tailnet.ts.net/sign-in`.

3. Open the link on your other computer. The browser stays signed in for 30 days.

### Desktop app

1. Install the app from the newest `desktop-v<version>` release, as in [Use the desktop app](/guides/use-the-desktop-app/#install). During the beta, it has the **Pre-release** label.
2. Open the app. Under **Connect to a remote instance**, enter `https://mini.example-tailnet.ts.net` as **Origin URL** and select **Connect**. If the app already has a connection, select your account at the bottom of the sidebar, then **Connections…**.
3. Select **Sign in in browser**. If the browser isn't signed in to the instance, the page **Sign in to authorize an app** opens: paste a new link from `usine sign-in-link` and select **Sign in**.
4. On the page **Authorize this app?**, check that **Instance** is your address, and select **Approve**. The browser returns to the app.

## Test a restart

1. Restart the Mac from the Apple menu, and don't touch it until it has started.
2. On your other computer, open `https://mini.example-tailnet.ts.net`. The instance answers, and you are still signed in.
3. Connect to the Mac with `ssh`, and run `usine status` in `~/factory`. The `started` line has the time of the restart.

An agent that was working when you restarted the Mac continues in the same checkout. See [What happens to running attempts](/guides/upgrade-an-instance/#what-happens-to-running-attempts).

## Upgrade

1. Compare the running version with the newest one:

   ```sh
   cd ~/factory
   usine upgrade --check
   ```

   ```text
   Running 0.10.1-next.1434.gf45e503.1.1; next: 0.10.1-next.1442.g599efbb.1.1.
   ```

2. Install it:

   ```sh
   usine upgrade
   ```

   ```text
   Upgrade to 0.10.1-next.1442.g599efbb.1.1 requested. Follow progress in Settings or .usine/upgrade/helper.log.
   ```

The upgrade service backs up the database, installs the version, and starts usine again. If the new version doesn't start, it restores the earlier version and its database. You can do the same from **Server upgrades** in **Instance > Settings**. See [Upgrade an instance](/guides/upgrade-an-instance/).

usine doesn't update the coding agent on the Mac. Update it with its own command or with Homebrew.

## Back up

1. Write a copy of the database, which has the configuration and the history of the runs. usine can keep running:

   ```sh
   mkdir -p ~/usine-backups
   chmod 700 ~/usine-backups
   cd ~/factory
   usine backup ~/usine-backups/2027-01-04.sqlite
   ```

   The last line of the output is `Backed up the runtime store to /Users/usine/usine-backups/2027-01-04.sqlite`. Use a new file name each time, because the command doesn't replace a file.

2. Copy the files that the database doesn't have:

   ```sh
   cp -p .env .usine/instance-id ~/usine-backups/
   ```

   With a GitHub App, also copy `.usine/github-app.json`.

3. From your other computer, copy the folder off the Mac:

   ```sh
   scp -rp usine@mini.example-tailnet.ts.net:usine-backups ~/
   ```

The backup contains credentials and the output of your agents. Protect it like your source code. See [Back up instance state](/guides/back-up-instance-state/) and [Restore instance state](/guides/restore-instance-state/).

## Troubleshooting

| Problem | Fix |
| --- | --- |
| Setup or **Needs attention** shows `gh isn't signed in to github.com. Run gh auth login as the user that runs usine.`, but `gh auth status` shows your account. | The service can't read the login of `gh`. Create a classic personal access token with the scopes `repo` and `workflow`, add it to `~/factory/.env` as `USINE_GITHUB_TOKEN`, and run `usine restart`. |
| **Provider connections** shows `Claude Code not found on PATH. Install it to connect Claude.` | The command isn't in a folder that the service searches. See [Install a coding agent](#install-a-coding-agent). |
| The instance doesn't answer after a restart of the Mac. | Check that the factory account is logged in. On the Mac, run `usine status`, then read `~/factory/.usine/usine.log`. |
| The instance answers on the Mac, but not on your other computer. | Check that Tailscale is connected on both, and run `tailscale serve status` on the Mac. |
| The desktop app shows **Instance upgrade required** or **App update required**. | The app and the instance have incompatible versions. [Upgrade the instance](#upgrade) or update the app. |

## Next steps

- [Connect review and fix loops](/guides/review-fix-loops/), so that a second agent reviews each pull request.
- [Ask the supervisor](/guides/ask-the-supervisor/) about runs, tasks, and code.
- [Write a loop](/guides/write-a-loop/) for other labels, or [on a schedule](/guides/write-a-schedule-loop/).
