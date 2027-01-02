---
title: Run usine locally
description: Install usine, start a local instance in essential or full mode, and open its web UI.
---

Run an instance on your Mac or Linux machine. On Windows, [run usine in WSL2](/guides/run-usine-on-windows/). The orchestrator runs while your computer stays awake.

## Prerequisites

- macOS, Linux, or [Windows with WSL2](/guides/run-usine-on-windows/)
- Node.js 22.22 or later, npm, and Git
- [GitHub CLI](https://cli.github.com/) signed in to your GitHub account as the Unix user who runs the instance (`gh auth status` shows the account), with push access to your repositories; or a GitHub account that can create and install a GitHub App
- A coding agent installed and signed in as the same Unix user, if attempts run on this machine: Claude Code, Codex 0.164.0 or later, or Pi
- A folder on persistent storage for the instance

## Quick local setup with essential mode

For a single-developer local instance, **essential mode** (`settings.web_pages: essential`) hides multi-user and server administration pages (Instance settings, Members, Workers, Agents, Tokens, and Statistics). You see only **Overview**, each project's **All tasks**, **Board**, and **Loops** (including the Flow view to edit loops and labels), plus **Conversations** once the supervisor is ready.

1. Install the CLI as the Unix user who will run the instance:

   ```sh
   npm install --global @usine/server@next
   usine --version
   ```

   Confirm that `usine --version` prints a release number. The package includes the web UI. During the beta, usine is published as pre-releases, under the `next` tag on npm.

2. Copy the [`examples/essential`](https://github.com/basaltbytes/usine/tree/main/examples/essential) starter folder to persistent storage:

   ```sh
   npx --yes degit basaltbytes/usine/examples/essential ~/usine-instance
   cd ~/usine-instance
   ```

   Edit `usine.yaml` to replace `YOUR_ORG/YOUR_REPO` with your repository, and edit `agents/developer.md` if you use Codex or Pi instead of Claude Code. See the [quickstart](/get-started/quickstart/) for the full contents of each starter file. Omitting `workers` uses the default local worker, which runs attempts on your machine as your Unix user.

3. Start the orchestrator:

   ```sh
   usine up
   ```

   The first start imports your bootstrap files into `.usine/runtime.sqlite` and prints `usine is running in setup mode at http://127.0.0.1:7331` along with a one-time sign-in link. Keep this terminal open.

4. Open the printed sign-in link (if it expires, run `usine sign-in-link` in another terminal from the instance folder). Under **Connect GitHub**, keep **Use my GitHub login** selected and select **Continue as** followed by your login: setup checks that your account can push to each repository in `usine.yaml`, then signs you in as the instance admin. Connect your model provider under **Provider connections**, optionally save the **Supervisor** section, and select **Open usine**. To create a GitHub App instead, see [Use a GitHub App](#use-a-github-app).

5. Open **Main > Loops** to confirm that `implement-issue` is active, or add more loops in the Flow view. See the [quickstart](/get-started/quickstart/) to trigger and approve your first run.

To switch to the full web UI later (for editing agents, adding remote workers, managing members, or viewing statistics), run `usine config edit settings instance`, change `web_pages: essential` to `web_pages: all`, and save. Open browser tabs update without a reload. As an instance admin, you can also return to `/setup` in essential mode to update provider connections or configure the supervisor.

## Start with an empty instance

If you prefer to register repositories, projects, and agents through the full web UI instead of writing bootstrap files:

1. Create an empty instance folder and start the orchestrator:

   ```sh
   mkdir -p ~/usine-instance
   cd ~/usine-instance
   usine up
   ```

2. Open the printed sign-in link, select **Continue as** followed by your login under **Connect GitHub** (or [use a GitHub App](#use-a-github-app)), and select **Open usine**.
3. Register repositories and projects in the web UI, then [configure a worker](/guides/workers/) and [write an agent and loop](/guides/loops-and-agents/).

## Use a GitHub App

With **Use my GitHub login**, usine acts as your account, and every attempt gets your own token; [Use your GitHub login](/guides/use-your-github-login/) describes what that means. A GitHub App gives usine its own bot account, and each attempt gets a token that opens one repository and expires within an hour. An instance that other people sign in to, or that runs attempts on remote workers, needs the App.

1. Under **Connect GitHub**, select **Create a GitHub App**.
2. Enter a unique App name. Create the App on the account that owns your repository: when the repository in `usine.yaml` belongs to an organization, setup fills in **Organization** with its name, and only an owner of the organization or one of its GitHub App managers can create the App there. For a repository on your personal account, leave **Organization** blank. Select **Create App on GitHub** and confirm on GitHub. Setup requests read and write access to **Contents**, **Issues**, and **Pull requests**, read-only access to **Checks** and **Metadata**, and optional write access to **Workflows** (to push under `.github/workflows/`), **Checks** (to post GitHub check runs), and **Actions** (to [rerun incomplete workflows](/guides/review-fix-loops/#apply-the-ci-labels-after-a-rerun)). Setup also requests optional read access to **Commit statuses** for CI refunds on private repositories.
3. Select **Install App**, and install the App on the account that owns your repository, with access to the repository. In an organization, only an owner can install the App; other members can request the installation, and GitHub emails the owners.
4. Return to setup and select **Check installation**. Setup checks the App, its installation, and the repository in `usine.yaml`, and lists each problem with its cause, its fix, and a link to the GitHub page where you make the fix. See [Fix GitHub access](/guides/fix-github-access/) for each problem. Once the installation covers the repository, select **Sign in with GitHub** to become the instance admin.

## Stop the instance

Press Ctrl+C in the terminal running `usine up`, or run this command from the instance folder in another terminal:

```sh
usine stop
```

The orchestrator starts no other attempt and stops within a few minutes. Run `usine up` from the same folder to start it again with its saved configuration; attempts that were running resume. To let them finish first, run `usine stop --wait`.

## Check the result

While the instance runs, `usine status` from the instance folder reports the PID, version, uptime, and listener. Opening `http://127.0.0.1:7331` shows setup or your signed-in instance. After stopping, `usine status` reports that the instance is stopped and exits with code 3.

To close the terminal while the instance runs, [start it detached](/guides/keep-the-orchestrator-running/). For an always-on machine, [host usine on a Linux server](/guides/host-usine-on-linux/).

## Pin the version in the instance folder

To keep the server version inside the instance folder instead of installing globally, scaffold the folder with `create-usine`:

```sh
npm create --yes usine@next my-factory -- --template essential
cd my-factory
# Replace YOUR_ORG/YOUR_REPO in usine.yaml
npm run usine -- up
```

Omit `-- --template essential` to start with an empty folder instead. The command writes a `package.json` that pins an exact `@usine/server` version and installs it locally. Run CLI commands through the package manager (for example, `npm run usine -- status`). Use `usine upgrade` to update the pin; see [Upgrade an instance](/guides/upgrade-an-instance/).
