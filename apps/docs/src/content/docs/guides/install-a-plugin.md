---
title: Install a plugin
description: Install a plugin package in an instance, declare it under plugins, map its secrets, and check that it loads.
---

Install a plugin to give your loops the streams that it contributes. usine ships with the `github` and `schedule` plugins; this guide installs another one, such as the `echo` example plugin.

A plugin runs in the usine server process with the orchestrator's authority: it can read every environment variable, `.usine/github-app.json`, and `.usine/runtime.sqlite`, and reach any host. Install a plugin only when you trust its author as much as usine. See [Trust](/reference/configuration/plugins/#trust).

## Prerequisites

- An instance folder that installs `@usine/server` from its own `package.json`, as `npm create usine` creates it
- Instance admin access, and a shell in the instance folder
- A plugin version whose peer range on `@usine/plugin` accepts the version that your server ships (see [Compatibility](/reference/configuration/plugins/#compatibility))

## Procedure

1. In the instance folder, install the plugin's package with an exact version:

   ```sh
   npm install --save-exact usine-plugin-echo
   ```

   To install a package that you packed, give the path of its tarball instead of its name. usine loads a plugin only when the instance's `package.json` lists its package.

2. Declare the plugin under `plugins` in `usine.yaml`. The key is the plugin's name. `package` names the package, `secrets` maps each secret of the plugin to the environment variable that holds it, and every other key is one of the plugin's settings. The plugin's README lists its name, settings, and secrets.

   For an instance that has already started, export the configuration, add the entry, and import it:

   ```sh
   usine config export ./configuration
   ```

   ```yaml title="configuration/usine.yaml"
   plugins:
     echo:
       package: usine-plugin-echo
       secrets: { webhook_secret: ECHO_WEBHOOK_SECRET }
       greeting: hello
   ```

   ```sh
   usine config import ./configuration --message "Add the echo plugin"
   ```

   Before the first start, add the entry to the instance folder's `usine.yaml` instead. usine imports it at the first start.

3. Set each variable that `secrets` names in the instance's `.env`, or in the environment of `usine up`. Configuration holds the variable's name, never its value:

   ```sh
   ECHO_WEBHOOK_SECRET=<a long random string>
   ```

4. Restart usine, which loads plugins when it starts:

   ```sh
   usine restart
   ```

5. Add a loop on one of the plugin's streams, such as `echo.ping`. See [Write a loop](/guides/write-a-loop/).

## Check the result

Open **Instance > Plugins** in the web UI. The page lists each plugin with its package, its version, and its status: **Running** or **Stopped** for a plugin that loaded, or **Refused** or **Failed** for one that didn't. Select the plugin to see the following:

- Its settings form.
- Each secret with the variable that its entry maps it to and whether that variable is set. The page never shows a secret's value.
- The hosts that it can reach, and what it uses of the instance, such as **Uses this instance's GitHub identity**.
- Its streams.
- Its operations with the right that each needs. An agent can run one of these only when its token lists it.
- Its last preflight, with **Run preflight** to run it again now.

Open **Needs attention**. A plugin that loads shows no entry. When usine doesn't load the plugin, it shows an entry such as **Plugin echo not loaded**, with the reason and what to do:

| Reason | Fix |
| --- | --- |
| The package isn't in the instance's `package.json`, or isn't installed. | Run `npm install --save-exact <package>` in the instance folder. |
| The plugin's peer range on `@usine/plugin` doesn't accept the server's version. | Install a version of the plugin for your server, or upgrade usine to a release that the plugin accepts. |
| The plugin would load a second copy of `effect` or `@usine/plugin`. | Reinstall the plugin so that it uses the instance's copies, and ask its author to declare both as peer dependencies. |
| A setting or a secret of the entry is invalid. | Fix the entry with `usine config edit plugin <name>`, then restart. |

usine runs without a plugin that it doesn't load, and quarantines the loops on that plugin's streams while its entry stays in the configuration. A plugin whose preflight fails stays stopped and shows an entry such as **Plugin echo: preflight failed**, with the findings. usine checks it again after a delay, and at once when you change its entry, such as when you map a missing secret. See [Preflight](/reference/configuration/plugins/#preflight).

## Change a plugin's settings

In the web UI, open **Instance > Plugins**, select the plugin, change its settings, and select **Save settings**. The form shows the plugin's text, number, yes-or-no, and choice settings, and lists its other settings, such as a list. A setting that the entry doesn't set shows the default that the plugin uses. To change another setting, or the entry's `secrets`, select **Edit**, which opens the entry as text. A plugin without an entry, such as `github` on a new instance, has **Add entry** instead, which opens a new entry as text.

From a shell in the instance folder, edit the plugin's entry instead:

```sh
usine config edit plugin echo
```

A change of a setting or of a `secrets` mapping applies without a restart: usine checks the settings, then restarts that plugin only. A change of `package`, or adding or removing an entry that names a package, applies at the next start. To remove a plugin, remove its entry with `usine config export` and `usine config import`, restart, then run `npm uninstall <package>` in the instance folder.

When you upgrade usine, `usine upgrade` checks each declared plugin against the target release. See [Upgrade an instance that declares plugins](/guides/upgrade-an-instance/#upgrade-an-instance-that-declares-plugins).

## Write a plugin

The `examples/plugins/echo` folder of the [usine repository](https://github.com/basaltbytes/usine/tree/main/examples/plugins/echo) is a plugin built outside the usine workspace, and the template for plugin authors. Its README shows how to build, install, and adapt it. The `@usine/plugin` package README describes the plugin contract.
