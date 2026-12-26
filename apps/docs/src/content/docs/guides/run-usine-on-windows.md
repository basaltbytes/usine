---
title: Run usine on Windows
description: Run an instance in WSL2 on a Windows computer and open it from the Windows browser.
---

On Windows, run usine inside an Ubuntu distribution of WSL2 (Windows Subsystem for Linux). The instance uses the local worker, and you open its web UI from your Windows browser. usine does not support native Windows.

## Prerequisites

- A Windows computer that meets Microsoft's [Install WSL](https://learn.microsoft.com/en-us/windows/wsl/install) requirements
- An administrator account on Windows for the WSL installation
- A GitHub account with push access to your repository
- One model login or API key, as listed in the [quickstart prerequisites](/get-started/quickstart/#prerequisites)

## Install WSL2 and Ubuntu

1. Open PowerShell as an administrator and install WSL with Ubuntu:

   ```powershell
   wsl --install
   ```

2. Restart Windows. When Ubuntu opens, create your Linux username and password.
3. In PowerShell, update WSL and verify the installed version:

   ```powershell
   wsl --update
   wsl --list --verbose
   ```

   Confirm that `Ubuntu` appears with `VERSION` `2`.

Run every command below in the Ubuntu terminal unless a step specifies PowerShell.

## Install Git, curl, and the GitHub CLI

```sh
sudo apt update && sudo apt install -y git curl
```

Install the GitHub CLI using the Debian and Ubuntu instructions in [GitHub CLI Linux installation](https://github.com/cli/cli/blob/trunk/docs/install_linux.md), then sign it in to your GitHub account inside Ubuntu, where usine reads its token:

```sh
gh auth login
gh auth status
```

## Install Node.js with nvm

Install nvm using Microsoft's [Node.js on WSL](https://learn.microsoft.com/en-us/windows/dev-environment/javascript/nodejs-on-wsl) guide, open a new Ubuntu terminal, and install Node.js 22:

```sh
nvm install 22
node --version
```

Confirm that `node --version` prints `v22.22.0` or later; Ubuntu's default `nodejs` package is too old.

Because WSL appends the Windows `PATH` to Ubuntu's, verify that Linux binaries run rather than Windows ones:

```sh
command -v node npm git gh
```

Confirm that none of the printed paths start with `/mnt/`. A `/mnt/` path runs a Windows program, which installs Windows builds of usine and the harnesses.

## Prepare the instance

Follow [quickstart](/get-started/quickstart/) steps 1 and 2 in the Ubuntu terminal to install usine and create the local instance files in essential mode. Make sure your coding agent (Claude Code, Codex, or Pi) is installed and signed in inside Ubuntu.

Keep the instance folder in the Linux filesystem (such as `~/usine-instance`). `usine up` refuses folders on a Windows drive (`/mnt/c/...`), because Windows drives cannot enforce `0600` permissions on credential files or safe SQLite locking.

Harness logins are also separate from Windows: usine reads `~/.claude`, `~/.codex`, and `~/.pi/agent` in your Linux home directory.

## Start usine

From `~/usine-instance`, run:

```sh
usine up
```

usine prints `usine is running in setup mode at http://127.0.0.1:7331` and a one-time sign-in link. Open that link in your Windows browser; WSL forwards `127.0.0.1:7331` to Windows.

Always use `http://127.0.0.1:7331`, not `http://localhost:7331`, because the GitHub App callback URL uses `127.0.0.1` and usine refuses other origins.

## Finish setup and connect the credential

Complete step 3 of the [quickstart](/get-started/quickstart/) in your Windows browser:

- **Connect Claude**: open the displayed authorization URL in your Windows browser, sign in, and paste the code into usine.
- **Connect ChatGPT**: open the sign-in URL in your Windows browser and enter the device code.
- **Pi**: run `/login` in the Ubuntu terminal. If the browser cannot redirect back to Pi, paste the final URL from the address bar into Pi.

## Keep the instance running

WSL stops idle distributions even with systemd enabled, so run usine in the foreground:

- Leave the Ubuntu terminal running `usine up` open while runs are active.
- Keep Windows awake on AC power, because system sleep suspends WSL.
- Stop usine with Ctrl+C (or `usine stop` from `~/usine-instance` in another Ubuntu terminal) before closing the terminal, and wait until it exits, so that the next start can resume the running attempts.
- After Windows wakes from sleep, compare `date -u` in Ubuntu against the Windows clock and run `sudo hwclock -s` if they drift.

For an always-on setup, [host usine on a Linux server](/guides/host-usine-on-linux/).

## Supervisor (optional)

On a local-worker instance, the [supervisor](/reference/configuration/settings/#supervisor) runs directly in Ubuntu using your local harness login and requires no container runtime.

If you remove the local worker and use only remote workers, the supervisor runs each turn in a sandbox container and needs systemd and Docker Engine inside Ubuntu:

1. Verify systemd with `systemctl is-system-running` (`running` or `degraded`). If systemd is off, add `[boot]` and `systemd=true` to `/etc/wsl.conf`, run `wsl --shutdown` in PowerShell, and reopen Ubuntu.
2. Install Docker Engine with Docker's [Ubuntu installation instructions](https://docs.docker.com/engine/install/ubuntu/).
3. Add your user to the `docker` group (this grants root-equivalent access inside Ubuntu), restart the distribution from PowerShell with `wsl --terminate Ubuntu`, and verify Docker and cgroup v2 in a new Ubuntu terminal:

   ```sh
   sudo usermod --append --groups docker "$USER"
   ```

   ```sh
   docker run --rm hello-world
   stat -fc %T /sys/fs/cgroup
   ```

   Confirm that `stat` prints `cgroup2fs`.

Do not run Docker Engine in Ubuntu alongside Docker Desktop, as they conflict and Docker Desktop's VMM cannot mount the instance source from the Linux filesystem. See the supervisor's [host requirements](/reference/configuration/settings/#host-requirements).

## Upgrade

Because no service manager runs this instance, follow [Upgrade a global installation without a service manager](/guides/upgrade-an-instance/#upgrade-a-global-installation-without-a-service-manager).

## Check the result

1. In a second Ubuntu terminal, run `usine status` from `~/usine-instance` and confirm it reports the PID and listener.
2. In PowerShell, verify readiness:

   ```powershell
   curl.exe --fail http://127.0.0.1:7331/api/ready
   ```

   Confirm it prints `{"ok":true}`.

3. Open `http://127.0.0.1:7331` in your Windows browser and verify that your project appears.

## Troubleshooting

- **`usine up did not start: ... is on the Windows drive`**: Move the instance folder into your Linux home directory (such as `~/usine-instance`) and run `usine up` there.
- **Setup refuses the page, or GitHub redirects fail**: Open `http://127.0.0.1:7331`, not `http://localhost:7331`.
- **`GitHub returned an installation token that is expired or exceeds the one-hour lifetime limit`**: Ubuntu's clock drifted after Windows slept; run `sudo hwclock -s` and compare `date -u` with Windows.
- **`worker "local" failed its memory check`**: WSL2 defaults to half of Windows RAM, and each concurrent attempt requires 1.5 GiB. Increase `memory` under `[wsl2]` in `%UserProfile%\.wslconfig` (then run `wsl --shutdown` in PowerShell), or lower `max_concurrent_attempts` on the [local worker](/reference/configuration/workers/).
