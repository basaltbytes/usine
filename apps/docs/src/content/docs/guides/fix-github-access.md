---
title: Fix GitHub access
description: Create the GitHub App on the account that owns your repositories, fix each problem that setup or Needs attention shows, and correct the registry.
---

usine reads and writes your repositories through one installation of its GitHub App. Setup creates a private App, and GitHub installs a private App only on the account that owns it. Create the App on the account that owns the repositories in the registry: your personal account, or the organization.

usine checks the App, its installation, and each repository in the registry:

- In setup, each time the page opens after the App is created, and when you select **Check installation**.
- When `usine up` starts.
- Every 15 minutes while it finds no problem, and every minute while a problem remains.
- Within 30 seconds after GitHub refuses a poll request with HTTP 401, 403, or 404, when no problem is known and the last check is more than 5 minutes old.
- When an instance admin selects **Check GitHub access again** on the entry.

Setup and **Needs attention** show each problem with its cause, its fix, and a link that opens the GitHub page or the section of this guide where you make the fix in a new tab.

In setup, a problem that affects every repository, such as a suspended installation or rejected App credentials, stops setup, and so does an installation that covers no repository in the registry. Other problems, such as a repository missing from the installation, appear under **GitHub App access**, and **Open usine** stays available.

While usine runs, each problem appears in **Needs attention** under **GitHub access**. Select **Details** in the entry's menu to read the whole text. The entry disappears at the next check after the fix.

An entry marks the projects that it affects in the sidebar: the projects of the repositories that its problem names, or every project when the problem names no repository, such as rejected App credentials. **GitHub access checks failing** also marks every project. Only instance admins see an entry that names no repository, so a project member's projects aren't marked for it.

While usine runs, the same text, with the link, also appears in two other places:

- When the App can't read a repository of a conversation's scope, the supervisor's turn fails with the problem that names the repository. An attempt in that repository fails the same way. The text names only that repository, even when the problem covers other repositories in the registry. Unless the last check ended less than a minute ago, usine checks again first and waits up to 20 seconds for the result; turns and attempts that fail meanwhile share that check. When no problem names the repository, the failure says that the App installation has no access to it.
- `usine status` prints the problems of the last check under its `github` line. See [`usine status`](/reference/cli/#usine-status).

A **GitHub access** entry replaces the poll, CI and label entries, such as **Polling acme/api failed**, **CI of acme/api not read** and **Label ready not created in acme/api**, of GitHub's 401, 403, and 404 answers for the repositories that it names, or for every repository when the problem stops every request of the App, such as a suspended installation. A member who can't see the entry, such as a project member for a problem of the whole instance, still sees those entries.

When a check fails, for example because GitHub doesn't answer, usine keeps the last problems and checks again 1 minute later, then after 2, 4, and 8 minutes, and then every 15 minutes, or at the time that GitHub's rate limit gives. After three failed checks in a row, **Needs attention** shows **GitHub access checks failing** to instance admins. When checks have failed for 5 minutes since the last report with a problem, its **GitHub access** entries disappear, and the entries that they replaced show again.

## Who can create and install the App

| Repository owner | Create the App | Install the App |
| --- | --- | --- |
| Your personal account | You, signed in to GitHub as that user, with **Organization** blank in setup | You |
| An organization | An owner of the organization, or a GitHub App manager in the organization | An owner of the organization |

A member of the organization who isn't an owner can request the installation on the App's installation page; GitHub then emails the organization owners.

Before the App exists, setup looks up the owner of each repository in the registry on GitHub and shows the result under **Organization**:

- **One organization:** setup fills in the organization's name and says who can create and install the App there.
- **Your personal account:** the field stays blank. Sign in to GitHub as that user before you select **Create App on GitHub**.
- **No GitHub account with that name**, such as `YOUR_ORG` from the starter `usine.yaml`: correct the repository name first, as described in [Change the registry](#change-the-registry).
- **More than one account:** one installation covers one account, so keep the repositories of one account in the registry.

These lookups don't use credentials. If GitHub doesn't answer, setup asks you to enter the organization yourself.

## App on another account

If the App belongs to your personal account and the repositories belong to an organization, the organization doesn't appear on the App's installation page, and GitHub answers usine's requests for those repositories with HTTP 404. Setup and **Needs attention** show **GitHub App can't be installed on** followed by the organization's name.

Transfer the App to the organization, or create another App under the organization. On an instance whose attempts run on this machine, you can also drop the App and let usine act as your own GitHub account, as described in [Use your GitHub login](/guides/use-your-github-login/).

### Transfer the App

1. Select **Open advanced settings** in setup or on the entry, or on GitHub, select your profile picture, then **Settings** > **Developer settings** > **GitHub Apps**, select the App, and select **Advanced** in the left sidebar.
2. Select **Transfer ownership**.
3. Enter the App's name and the organization's name, select the organization in the list, and select **Transfer this GitHub App**. If the transfer uninstalls the App from your account, GitHub shows a warning first.
4. Ask an owner of the organization to install the App on the repositories: in the App settings, select **Install App**, then **Install** next to the organization.
5. In setup, select **Check installation**. While usine runs, select **Check GitHub access again** on the entry, or wait for the next check.

### Create another App

usine moves the saved credentials to `.usine/github-app.replaced-<UTC time>.json`, with mode `0600`, and setup offers a new App again. Unset `USINE_GITHUB_APP_ID` and `USINE_GITHUB_PRIVATE_KEY` first if you set them; they override the saved credentials, so usine refuses to replace the App while either is set.

1. Move the credentials aside:
   - In setup, before you select **Open usine**: select **Create another App** under the problem, then **Create another App** in the confirmation.
   - While usine runs: stop it with Ctrl+C in the terminal that runs `usine up`, or with `usine stop`, then run these commands in the instance folder:

     ```sh
     usine replace-github-app
     usine up
     ```

     `usine replace-github-app` prints the path of the backup file, and refuses while `usine up` runs. See [`usine replace-github-app`](/reference/cli/#usine-replace-github-app).

2. Setup shows **Connect GitHub** with **Create a GitHub App** selected. Check that **Organization** shows the organization, sign in to GitHub as an owner or a GitHub App manager of the organization, and select **Create App on GitHub**. To use your own GitHub account instead of an App, select **Use my GitHub login**.
3. Ask an owner of the organization to install the new App, then select **Check installation**.
4. After the new App works, delete the old App on GitHub under **Advanced** in its settings, and delete the backup file, which contains the old App's private key.

## App not installed

The App has no installation on the account that owns the repositories. Select **Install App** in setup or on the entry, choose the account, and give the installation access to the repositories that the entry lists: **All repositories**, or **Only select repositories** with each of them.

On an organization, only an owner of the organization can install the App. Other members see **Request** instead of **Install**, and GitHub emails the owners.

## Installation request

A member of the organization requested the installation, and no owner has approved it yet. The entry names the member and the date. Ask an owner of the organization to open the App's installation page with **Open installation page**, or the link in GitHub's email, and install the App on the repositories.

## Repository not in the installation

The installation has access to selected repositories only, and the repository isn't one of them.

1. Select **Open installation** on the entry.
2. Under **Repository access**, select **Select repositories**, add the repository, and select **Save**.

On an organization, an owner of the organization or an admin of the repository can add it.

## More than one installation

usine works with one installation, which covers one account. If the App is installed on an account that has no repository in the registry, select **Open installation** on the entry and uninstall the App from that account. If the registry has repositories on more than one account, keep the repositories of one account in the registry, as described in [Change the registry](#change-the-registry), and uninstall the App from the other accounts.

## Suspended installation

Someone suspended the installation, and GitHub refuses every request of the App until it's unsuspended. Select **Open installation** on the entry, then select **Unsuspend**. If the App's owner suspended the installation through the API, only the App's owner can unsuspend it.

## Missing permissions

usine needs these repository permissions:

| Permission | Access |
| --- | --- |
| Contents | Read and write |
| Issues | Read and write |
| Pull requests | Read and write |
| Checks | Read-only, or Read and write to post check runs |
| Metadata | Read-only |

When the entry says **GitHub App permissions missing**, the App settings don't request a permission. Select **Open permissions** on the entry, set the permission under **Repository permissions**, and select **Save changes**. GitHub then asks each installation to accept the change.

When the entry says **Permission change not accepted**, the App settings request the permission, and the installation doesn't grant it yet. An owner of the account selects **Open installation** on the entry, reviews the requested permissions, and accepts them.

### Optional access for workflow reruns

If a rerun reports that the App lacks `actions: write`, open the GitHub App settings. Under **Permissions & events > Repository permissions**, set **Actions** to **Read and write** and select **Save changes**. Ask the installation owner to approve the change. The orchestrator uses the grant on its next installation token. Attempt tokens omit it. Without this grant, usine still starts and polls repositories.

## Renamed, transferred, or deleted repository

When the entry says that a repository is now another one, GitHub redirects the old name to the new one after a rename or a transfer. Replace the old name with the new one in the registry, as described in [Change the registry](#change-the-registry). If the repository moved to another account, the installation must cover that account too.

When the entry says that a repository isn't found, GitHub returns no repository with that name to usine. Check the name on GitHub: the repository was deleted, renamed, or transferred, or the name in the registry has a typo. Correct the name in the registry, or remove the repository from it.

## Rejected App credentials

GitHub refuses the token that usine signs with the App's private key. The entry quotes GitHub's answer. The causes are:

- This computer's clock is wrong, so the token's time is wrong too. Turn on automatic time on this computer, then select **Check GitHub access again**.
- The private key was revoked. Generate a new private key and save it, as described in the steps below.
- The App was deleted. Create another App, as described in [Create another App](#create-another-app), or let usine act as your own GitHub account, as described in [Use your GitHub login](/guides/use-your-github-login/).

To save a new private key:

1. On GitHub, open the App settings, and under **Private keys**, select **Generate a private key**. GitHub downloads a `.pem` file.
2. Move the saved credentials aside: in setup, select **Create another App** under the problem and confirm; while usine runs, stop it, then run `usine replace-github-app` and `usine up` in the instance folder.
3. Print the App's credentials with the new key. Replace the backup path with the one that usine printed or that is in `.usine`, and the key path with the path of your `.pem` file:

   ```sh
   node -e 'const fs = require("node:fs"); const secrets = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); secrets.private_key = fs.readFileSync(process.argv[2], "utf8"); console.log(JSON.stringify(secrets));' .usine/github-app.replaced-20261208T143005Z.json ~/Downloads/your-app.private-key.pem
   ```

4. In setup, under **Connect GitHub**, open **I already have an App**, paste the printed JSON under **Credential JSON**, and select **Save credentials**. Setup then checks the App with the new key.
5. Delete the backup file and the `.pem` file.

If you set `USINE_GITHUB_PRIVATE_KEY`, set it to the new key and restart usine instead.

## Change the registry

The first `usine up` imports `usine.yaml` into the instance database, and usine reads the registry from the database after that, so editing `usine.yaml` in the instance folder changes nothing. To replace a repository name, run these commands in the instance folder; they work while `usine up` runs, including during setup:

1. Export the configuration:

   ```sh
   usine config export ./config-export
   ```

2. In `config-export/usine.yaml`, replace the name under `repos` and in the `repositories` list of its project.
3. Import the folder:

   ```sh
   usine config import ./config-export --message "Correct the repository name"
   ```

4. Reload setup. While usine runs, the **GitHub access** entry disappears at the next check.

If you scaffolded with `create-usine`, run the commands as `npm run usine -- config export ./config-export` and `npm run usine -- config import ./config-export`. With `web_pages: all`, you can also edit the repositories of a project under `<Project> > Settings`. See [Change the configuration](/guides/change-the-configuration/) for other ways to edit the configuration.
