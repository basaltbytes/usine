---
title: Install a plugin
description: Install a plugin from npm or GitHub, fill in its settings and secrets, and check that it loads.
---

Install a plugin to give your loops the streams that it contributes. usine ships with the `github`, `schedule`, and `webhook` plugins. This guide installs another one, such as the `echo` example plugin. It works the same with a global server and in a folder from `npm create usine`.

[Server and desktop plugins](/get-started/plugins/) explains what plugins can do and how usine loads them.

A plugin runs in the usine server process with the orchestrator's authority: it can read every environment variable, `.usine/github-app.json`, and `.usine/runtime.sqlite`, and reach any host. Installing it runs its install scripts. Install a plugin only when you trust its author as much as usine. See [Trust](/reference/configuration/plugins/#trust).

## Prerequisites

- A shell in the instance folder
- The `usine plugin` command. If `usine plugin list` prints the list of all commands, [upgrade the instance](/guides/upgrade-an-instance/) with `usine upgrade --channel next`.
- npm, also when you installed the instance folder with pnpm
- For a plugin on GitHub, Git with access to the repository

## Procedure

In a folder that installs the server itself, such as one from `npm create usine`, run each `usine <command>` on this page as `npm run usine -- <command>` or `pnpm usine <command>`.

1. Choose an editor. usine opens the plugin's settings in it:

   ```sh
   export EDITOR=nano
   ```

2. In the instance folder, install the plugin from npm:

   ```sh
   usine plugin add usine-plugin-echo
   ```

   `usine-plugin-echo` stands for the package of your plugin; `@usine/plugin-sentry` is one that is published.

   Without a version, you get the newest version for your server. To choose one, add it: `usine-plugin-echo@1.2.0`.

   To install a plugin from GitHub, give its repository, with a tag, a branch, or a commit if you want one:

   ```sh
   usine plugin add github:acme/usine-plugin-foo#v1.0.0
   ```

   The plugin must be at the root of the repository.

3. Fill in the plugin's settings. The editor shows one commented line for each setting and secret:

   ```yaml
   # The echo plugin. Uncomment the lines to set.
   package: "usine-plugin-echo"
   # greeting: # string
   # secrets: # environment variable names
   #   webhook_secret: ECHO_WEBHOOK_SECRET # required: Signs each delivery to /webhooks/echo with HMAC-SHA256
   ```

   Uncomment the lines that you need, and each one marked `required`. Under `secrets`, write the name of an environment variable, never the secret. Save and close the file.

   If you close it without saving, the plugin stays installed. To fill it in later, run `usine config edit plugin echo`.

4. Set the variables that the command names in the instance's `.env`, or in the environment of `usine up`:

   ```sh
   ECHO_WEBHOOK_SECRET=<a long random string>
   ```

5. Restart usine:

   ```sh
   usine restart
   ```

   If usine is stopped, run `usine up` instead.

6. Add a loop on one of the plugin's streams, such as `echo.ping`. See [Write a loop](/guides/write-a-loop/).

## Check the result

Open **Instance > Plugins** in the web UI. If it shows **Page not shown**, set [`web_pages: all`](/reference/configuration/settings/#web-pages) with `usine config edit settings instance`. The page lists each plugin with its package, its version, and its status: **Running** or **Stopped** for a plugin that loaded, or **Refused** or **Failed** for one that didn't. Select the plugin to see the following:

- Its settings form.
- Each secret with the variable that its entry maps it to and whether that variable is set. The page never shows a secret's value.
- The hosts that it can reach, and what it uses of the instance, such as **Uses the instance GitHub identity.**
- Its streams.
- Its operations with the right that each needs. An agent can run one of these only when its token lists it.
- Its last preflight, with **Run preflight** to run it again now.

Open **Needs attention**. A plugin that loads shows no entry. When usine doesn't load the plugin, it shows an entry such as **Plugin echo not loaded**, with the reason and what to do:

| Reason | Fix |
| --- | --- |
| The package isn't installed. | Run the `usine plugin add` command that the reason names. |
| `plugins/package.json isn't valid JSON` | Correct `plugins/package.json` in the instance folder, or restore it from version control, then restart. |
| The plugin's peer range on `@usine/plugin` doesn't accept the server's version. | Install a version of the plugin for your server, or upgrade usine to a release that the plugin accepts. |
| The plugin would load a second copy of `effect` or `@usine/plugin`. | Run `usine plugin add <package>`. If the reason stays, ask the plugin's author to declare both as peer dependencies. |
| A setting or a secret of the entry is invalid. | Fix the entry with `usine config edit plugin <name>`, then restart. |

usine runs without a plugin that it doesn't load, and quarantines the loops and supervisor rules on that plugin's streams while its entry stays in the configuration. A plugin whose preflight fails stays stopped and shows an entry such as **Plugin echo: preflight failed**, with the findings. usine checks it again after a delay, and at once when you change its entry, such as when you map a missing secret. See [Preflight](/reference/configuration/plugins/#preflight).

## When the plugin isn't installed

`usine plugin add` loads the plugin once before it installs it. When it refuses the plugin, your instance is as it was. The message names the reason:

| Message | Fix |
| --- | --- |
| `1.1.0 needs @usine/plugin ^0.5.0, and this server has 0.4.0.` | No version is for your server. Upgrade usine, or wait for a version of the plugin for it. |
| `The root of the repository has no usine plugin.` | Ask the plugin's author to publish it to npm, or to its own repository. |
| `github ships with usine.` | Nothing to install. To change the plugin's settings, open it under **Instance > Plugins**. If it has no entry, select **Add entry**. |
| `The repository can't be read.` | Check the repository's name. For a private repository, check that `git clone` works. |
| `its package is new-plugin, not old-plugin.` | The repository has another plugin at this ref. Remove the old plugin with the command in the message, then add the new one. |
| `another command changed it` | Another `usine plugin` command finished first. Run yours again. |
| `its default export isn't a plugin`, or another reason of the plugin | Report it to the plugin's author. |

## Install a plugin without a terminal

In a script, give the plugin's entry in a file:

```yaml title="echo.yaml"
secrets: { webhook_secret: ECHO_WEBHOOK_SECRET }
greeting: hello
```

```sh
usine plugin add usine-plugin-echo --entry echo.yaml
```

When the entry is invalid, the plugin stays installed without one, and the message names the problem in `echo.yaml`. Fix the file, then run the command again.

The first command that stores the configuration, such as `usine up` or `usine config`, also imports the folder's `usine.yaml`. If `usine plugin add` is that command, it prints `Stored usine.yaml.` After the import, change the configuration with `usine config`, not in the file.

## Update or remove a plugin

To change a plugin's version, install it again, then restart. Its settings stay:

```sh
usine plugin add usine-plugin-echo@1.3.0
usine restart
```

A plugin from GitHub stays at the commit that you installed, also when its branch moves. To change it, give another tag, branch, or commit.

`usine plugin list` shows the plugins that are installed, with their versions, and marks those that aren't loaded.

To remove a plugin, first remove the loops and supervisor rules on its streams, or change their triggers. Then run:

```sh
usine plugin remove echo
usine restart
```

## Move a plugin out of package.json

A plugin that you installed earlier with `npm install` in the instance folder keeps working. To manage it with `usine plugin`, install it again at its version, then remove the npm package (with `pnpm remove` in a pnpm folder). Its settings stay:

```sh
usine plugin add usine-plugin-echo@1.2.0
npm uninstall usine-plugin-echo
usine restart
```

## Change a plugin's settings

In the web UI, open **Instance > Plugins**, select the plugin, change its settings, and select **Save settings**. The form shows the plugin's text, number, yes-or-no, and choice settings, and lists its other settings, such as a list. A setting that the entry doesn't set shows the default that the plugin uses. To change another setting, or the entry's `secrets`, select **Edit**, which opens the entry as text. A plugin without an entry, such as `github` on a new instance, has **Add entry** instead, which opens a new entry as text.

From a shell in the instance folder, edit the plugin's entry instead:

```sh
usine config edit plugin echo
```

A change of a setting or of a `secrets` mapping applies without a restart: usine checks the settings, then restarts that plugin only. A change of `package`, or adding or removing an entry that names a package, applies at the next start.

When you upgrade usine, `usine upgrade` checks each declared plugin against the target release. See [Upgrade an instance that declares plugins](/guides/upgrade-an-instance/#upgrade-an-instance-that-declares-plugins).

## Write a plugin

[Write a server plugin](/guides/write-a-plugin/) builds a small plugin from an empty folder, installs it, and publishes it. The [`echo` example](https://github.com/basaltbytes/usine/tree/main/examples/plugins/echo) in the usine repository also has a webhook, an operation, and a preflight. The `@usine/plugin` package README describes the plugin contract.
