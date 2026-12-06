---
title: Run usine locally
description: Install usine, start a local instance in essential or full mode, and open its web UI.
---

Run an instance on your Mac or Linux machine. On Windows, [run usine in WSL2](/guides/run-usine-on-windows/). The orchestrator runs while your computer stays awake.

## Prerequisites

- macOS, Linux, or [Windows with WSL2](/guides/run-usine-on-windows/)
- Node.js 22.22 or later, npm, and Git
- A GitHub account that can create and install a GitHub App
- A folder on persistent storage for the instance

## Quick local setup with essential mode

For a single-developer local instance, **essential mode** (`settings.web_pages: essential`) hides multi-user and server administration pages (Instance settings, Members, Workers, Agents, Tokens, and Statistics). You see only **Overview**, each project's **Board**, **Tasks**, and **Loops** (including the Flow view to edit loops and labels), plus **Conversations** once the supervisor is ready.

1. Install the CLI as the Unix user who will run the instance:

   ```sh
   npm install --global @usine/server
   usine --version
   ```

   Confirm that `usine --version` prints a release number. The package includes the web UI.

2. Copy the [`examples/essential`](https://github.com/basaltbytes/usine/tree/main/examples/essential) starter folder to persistent storage, or create `usine.yaml` and `agents/developer.md` in a new folder:

   ```sh
   npx degit basaltbytes/usine/examples/essential ~/usine-instance
   cd ~/usine-instance
   ```

   Edit `usine.yaml` and replace `YOUR_ORG/YOUR_REPO` with your repository:

   ```yaml title="usine.yaml"
   version: 2
   settings:
     web_pages: essential
   repos:
     - name: YOUR_ORG/YOUR_REPO
   projects:
     - id: main
       name: Main
       repositories: [YOUR_ORG/YOUR_REPO]
       labels:
         - name: ready-for-agent
   ```

   `agents/developer.md` defaults to Claude Code (`harness: claude`, `model: sonnet`, `effort: medium`); edit it if you use Codex or Pi. Omitting `workers` uses the default local worker, which runs attempts on your machine as your Unix user.

3. Start the orchestrator:

   ```sh
   usine up
   ```

   The first start imports your bootstrap files into `.usine/runtime.sqlite` and prints `usine is running in setup mode at http://127.0.0.1:7331` along with a one-time sign-in link. Keep this terminal open.

4. Open the printed sign-in link (if it expires, run `usine sign-in-link` in another terminal from the instance folder). In setup, create the GitHub App, install it on your repository, sign in with GitHub, connect your model provider under **Provider connections**, optionally save the **Supervisor** section, and select **Open usine**.

5. Open `<Project> > Loops` to create your first loop in the Flow view, or follow the [quickstart](/get-started/quickstart/) to start with a ready-made `implement-issue` loop.

To switch to the full web UI later (for editing agents, adding remote workers, managing members, or viewing statistics), run `usine config edit settings instance`, change `web_pages: essential` to `web_pages: all`, and save. Open browser tabs update without a reload. As an instance admin, you can also return to `/setup` in essential mode to update provider connections or configure the supervisor.

## Start with an empty instance

If you prefer to register repositories, projects, and agents through the full web UI instead of writing bootstrap files:

1. Create an empty instance folder and start the orchestrator:

   ```sh
   mkdir -p ~/usine-instance
   cd ~/usine-instance
   usine up
   ```

2. Open the printed sign-in link, create and install the GitHub App, sign in with GitHub, and select **Open usine**.
3. Register repositories and projects in the web UI, then [configure a worker](/guides/workers/) and [write an agent and loop](/guides/loops-and-agents/).

## Stop the instance

Press Ctrl+C in the terminal running `usine up`, or run this command from the instance folder in another terminal:

```sh
usine stop
```

The orchestrator stops admitting work and waits for active attempts to finish. Run `usine up` from the same folder to start it again with its saved configuration.

## Check the result

While the instance runs, `usine status` from the instance folder reports the PID, version, uptime, and listener. Opening `http://127.0.0.1:7331` shows setup or your signed-in instance. After stopping, `usine status` reports that the instance is stopped and exits with code 3.

To close the terminal while the instance runs, [start it detached](/guides/keep-the-orchestrator-running/). For an always-on machine, [host usine on a Linux server](/guides/host-usine-on-linux/).

## Pin the version in the instance folder

To keep the server version inside the instance folder instead of installing globally, scaffold the folder with `create-usine`:

```sh
npm create usine@latest my-factory -- --template essential
cd my-factory
npm run usine -- up
```

Omit `-- --template essential` to start with an empty folder instead. The command writes a `package.json` that pins an exact `@usine/server` version and installs it locally. Run CLI commands through the package manager (for example, `npm run usine -- status`). Use `usine upgrade` to update the pin; see [Upgrade an instance](/guides/upgrade-an-instance/).
