---
title: Fix GitHub access
description: Create the GitHub App on the account that owns your repositories, move an App that belongs to another account, and correct the registry.
---

usine reads and writes your repositories through one installation of its GitHub App. Setup creates a private App, and GitHub installs a private App only on the account that owns it. Create the App on the account that owns the repositories in the registry: your personal account, or the organization.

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

If the App belongs to your personal account and the repositories belong to an organization, the organization doesn't appear on the App's installation page, and GitHub answers usine's requests for those repositories with HTTP 404. **Needs attention** then shows **Poll failed** entries such as `list-repository-labels: GitHub returned HTTP status 404`.

Transfer the App to the organization, or create another App under the organization.

### Transfer the App

1. On GitHub, select your profile picture, then **Settings** > **Developer settings** > **GitHub Apps**, and select the App.
2. In the left sidebar, select **Advanced**, then **Transfer ownership**.
3. Enter the App's name and the organization's name, select the organization in the list, and select **Transfer this GitHub App**. If the transfer uninstalls the App from your account, GitHub shows a warning first.
4. Ask an owner of the organization to install the App on the repositories: in the App settings, select **Install App**, then **Install** next to the organization.
5. In setup, select **Check installation**.

### Create another App

1. Stop usine with Ctrl+C in the terminal that runs `usine up`, or run `usine stop` in the instance folder.
2. Move the saved credentials aside:

   ```sh
   mv .usine/github-app.json .usine/github-app.replaced.json
   ```

   If you set `USINE_GITHUB_APP_ID` and `USINE_GITHUB_PRIVATE_KEY`, unset them; they override the file.

3. Run `usine up` and open setup, which shows the form to create an App.
4. Check that **Organization** shows the organization, sign in to GitHub as an owner or a GitHub App manager of the organization, and select **Create App on GitHub**.
5. Ask an owner of the organization to install the new App, then select **Check installation**.
6. After the new App works, delete the old App on GitHub under **Advanced** in its settings, and delete `.usine/github-app.replaced.json`.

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

4. Reload setup.

If you scaffolded with `create-usine`, run the commands as `npm run usine -- config export ./config-export` and `npm run usine -- config import ./config-export`. See [Change the configuration](/guides/change-the-configuration/) for other ways to edit the configuration.
