---
title: Customize the desktop app
description: Add commands, keyboard shortcuts, and status bar entries to the usine desktop app with init.js or a plugin folder.
---

Write JavaScript to add commands, keyboard shortcuts, and status bar entries to the [desktop app](/guides/use-the-desktop-app/). Your own script is `init.js`. To share what you made, put it in a plugin folder. The app applies a change when you save the file.

These scripts change only your desktop app. To add streams to an instance, see [Install a plugin](/guides/install-a-plugin/).

## Prerequisites

- The desktop app
- A text editor

The app keeps your scripts in `usine-rune` under your platform's configuration directory, beside `config.json`. On macOS, the folder is `~/Library/Application Support/usine-rune`. This guide calls it the configuration folder.

## Write init.js

1. Open the command palette and run **Reveal init.js in Finder**. On Windows, the command is **Reveal init.js in File Explorer**, and on Linux it's **Open the folder of init.js**. If you have no `init.js`, the command creates one with an example in comments. It also creates `usine.d.ts` and `jsconfig.json`, so that your editor completes and checks the code. The command updates `usine.d.ts` after an update of the app, unless you edited the file.

2. Open `init.js` in your editor and add a command:

   ```js title="init.js"
   import { addCommand, addEntry, bindKey } from "@usine/desktop/init";
   import { commands, data } from "@usine/desktop";

   addCommand({
     id: "failed",
     title: "Show failed runs",
     key: "mod+shift+u",
     run: () => commands.run("nav.overview"),
   });
   ```

3. Add an entry to the status bar. It shows the number of failed runs, and a press runs your command:

   ```js title="init.js"
   addEntry("status_bar", {
     id: "failed",
     position: 35,
     show: () => {
       const failed = data.overview()?.recentRuns.filter((run) => run.state === "failed") ?? [];
       return failed.length === 0
         ? null
         : { text: `${failed.length} failed`, dot: true, tone: "bad", command: "user.failed" };
     },
   });
   ```

4. Give your command a second shortcut:

   ```js title="init.js"
   bindKey("mod+u", "user.failed");
   ```

5. Save the file. The palette lists **Show failed runs**, and the status bar shows the entry while a recent run has failed.

The app adds `user.` before each of your IDs, so the ID `failed` becomes `user.failed`. Use that ID to [change the shortcut](/guides/use-the-desktop-app/#change-keyboard-shortcuts) or [move the entry](/guides/use-the-desktop-app/#arrange-the-sidebar-status-bar-inspector-and-overview) in `config.json`.

`addCommand`, `addEntry`, and `bindKey` return a function that removes what they added. To free a shortcut, pass `null` as the command, as in `bindKey("mod+u", null)`.

To split your code, put modules in the `lib` folder beside `init.js` and import them, as in `import { failed } from "./lib/runs.js"`. You can also write TypeScript: when there is no `init.js`, the app runs `init.ts`.

Only the files that your script imports count, directly or through another file. An error in a file that nothing imports, such as a draft or a test, doesn't stop the script. The app restarts the script only when `init.js` or a file that it imports changes. Write the path of an import as text in quotes. If your code puts a path together, or calls `require` under another name, the app finds the file only when another import in your script names it, as in `import "./lib/runs.js"`.

## Make a plugin

A plugin is a folder that you can copy to another computer. It declares its commands and entries in `plugin.json`, so the app lists them before the plugin's code runs. The code starts when one of its entries is on screen or one of its commands runs.

1. Open the command palette and run **Reveal plugins folder in Finder**. On Windows, the command is **Reveal plugins folder in File Explorer**, and on Linux it's **Open plugins folder**. The command creates the folder if you have none.

2. Create a folder, such as `builds`. Its name is the ID of the plugin. Use lowercase letters, digits, and hyphens, and start with a letter.

3. In the folder, create `plugin.json`:

   ```json title="plugins/builds/plugin.json"
   {
     "id": "builds",
     "name": "Builds",
     "version": "0.1.0",
     "contract": "0.1",
     "contributes": {
       "commands": [{ "id": "open", "title": "Show failed runs", "key": "mod+shift+u" }],
       "slots": { "status_bar": [{ "id": "failed", "position": 35 }] }
     }
   }
   ```

   `contract` is the version of the functions that the plugin uses. The app runs a plugin only when it has the same version.

4. Create `init.js` with one function for each ID that you declared:

   ```js title="plugins/builds/init.js"
   import { commands, definePlugin } from "@usine/desktop";

   export default definePlugin({
     commands: { open: () => commands.run("nav.overview") },
     slots: { status_bar: { failed: () => ({ text: "Builds", command: "builds.open" }) } },
   });
   ```

5. Save the files. The full IDs are `builds.open` and `builds.failed`.

As for `init.js`, only the files that the plugin imports count. The plugin also restarts when `plugin.json` changes, but not when you save another file in its folder, such as `package.json`.

The app leaves out a new folder that lacks `plugin.json` or `init.js`, so you can create one after the other. If your plugin isn't in **Desktop plugins**, run **Reload plugins** in the command palette to see what's missing.

A plugin can run its own commands and the commands of the app that open or arrange something, such as `nav.overview` or `sidebar.toggle`. It can't run a command that closes a tab or changes something on the instance, such as `tab.close` or `run.retry`. `init.js` can run every command.

To try a plugin from another folder, start the app with `--plugin-dir <folder>`. In such a plugin, an unknown field of a status bar entry is an error.

For completion and checks of `plugin.json` in your editor, download the [JSON schema](https://github.com/basaltbytes/usine/blob/main/apps/rune/crates/plugin-contract/usine.schema.json) into the folder and add `"$schema": "./usine.schema.json"` to the file.

## Functions

Scripts import these from `@usine/desktop`:

| Function | Result |
| --- | --- |
| `definePlugin(plugin)` | The functions of a plugin. Export the result as the default export. |
| `commands.run(id, target?)` | Runs a [command](/guides/use-the-desktop-app/#change-keyboard-shortcuts), and returns a promise of `{ ran, reason }`. `reason` says why the command didn't run. A script runs at most 32 commands in one frame. |
| `data.overview()` | What **Overview** shows: `needs`, `running`, `recentRuns`, `stalled`, and `workers`. Returns `null` until the app has read it. |
| `data.projects()` | The projects that you can see, each with `id`, `name`, and `repositories` |
| `data.onChange(view, fn)` | Calls `fn` after `"overview"` or `"projects"` changes. Returns a function that stops this. |
| `toast(text, { tone })` | Shows a notice that starts with the script's name. The app cuts it after 200 characters. `tone` sets its icon and color, and takes the same values as for a status bar entry. A script shows at most three in ten seconds. The app has room for three messages, and its own, such as the error of a command, go before those of scripts. |
| `app.route()` | The open page, as `{ page, project }` |
| `app.onRoute(fn)` | Calls `fn` after another page opens. Returns a function that stops this. |
| `app.connection()` | The connected instance, as `{ name, url }` |
| `format.relativeTime(time)` | An age, such as `5m ago`, from an ISO 8601 time |
| `format.duration(milliseconds)` | A duration, such as `1 h 4 min` |
| `format.number(value)` | A number such as `12,500` |

`init.js` also imports `addCommand(command)`, `addEntry("status_bar", entry)`, and `bindKey(chord, command)` from `@usine/desktop/init`.

`init.js` can have at most 100 commands, 32 status bar entries, and 100 keyboard shortcuts at the same time. A plugin can declare at most 100 commands and 32 entries. A script can have at most 64 listeners from `data.onChange` and `app.onRoute` together. If `init.js` adds one more entry, or a script adds one more listener, the app leaves it out, and the script's log says so.

The function of a status bar entry returns `null` to show nothing, or an object with these fields. Only `text` is required:

| Field | Content |
| --- | --- |
| `text`, `detail` | The text, and muted text after it |
| `icon`, `dot`, `meter` | What goes before the text: the name of an icon, `true` for a dot, or `{ used, capacity }`. Give at most one. |
| `tone` | The color: `neutral`, `good`, `waiting`, `attention`, or `bad` |
| `label`, `tooltip` | The text for screen readers, and the text that shows on hover |
| `command`, `target` | The command that a press runs, and what it acts on |

This function can't call `commands.run`. To run a command from an entry, use `command`.

In a narrow window, the app shortens the entries of scripts to as little as 80 points, and then leaves out the last ones. An entry shows no `meter` there if the meter leaves too little room for the text. Put what matters first in `text`.

If a command of the app or of an earlier plugin has the key that `plugin.json` declares, the key runs that command whenever it can run. The details in **Desktop plugins** show the key struck through, and its tooltip names the command that has it. To give your command the key, or another one, [set it in `config.json`](/guides/use-the-desktop-app/#change-keyboard-shortcuts).

A command ID in a script has at most 512 bytes, with the target after its colon. A command that `tab.open` or `tab.open-behind` runs can't be one of these two. If `commands.run` or an entry names a command that can't run, or `bindKey` names one that doesn't exist, the script's log says so.

`setTimeout`, `setInterval`, and `console` work as in a browser. A delay of less than 50 ms counts as 50 ms, and a script has at most 100 timers. Scripts can't read files or make requests.

Scripts have no locales. On a `Date`, `toLocaleTimeString()` returns the local time as `HH:MM:SS`, `toLocaleDateString()` returns the local date as `YYYY-MM-DD`, and `toLocaleString()` returns both. They ignore a locale and options. For a number with separators, use `format.number`.

`usine.d.ts` has every type, and the names of the icons.

## Fix a script that fails

If a version that you save has an error, the version before it keeps running, and a message names the file, the line, and the error. Correct the file and save it again.

When you save or reload a plugin that hasn't started, the app checks that its code compiles, but doesn't start it. If the code has an error, the same message shows, and the plugin's state is **Error** until you correct the file.

To see what a script does, open **Desktop plugins…** from the account menu at the bottom of the sidebar and select the script. The details show its error, its commands and entries with their full IDs, and its log, which has what the script writes with `console.log`. An entry that repeats shows once, with the number of times and the time of the last one, such as `×89, last at 14:05:09`.

- If a script fails at its first start, the app applies nothing of it.
- If the function of a status bar entry fails, the entry shows the script's name in red. Select it to open the details.
- If a timer fails, its error is in the log, and the script stays on.
- If a script works for more than 100 ms in one frame, or uses more than 32 MiB of memory, the app stops it and starts it again after two seconds. The calls of one frame count together: up to 64 listeners, up to 32 status bar entries, the timers, and the commands that the script runs from code. Its start, and a command that you run, each have 100 ms of their own. Commands that you run while the script still starts share 100 ms. If this happens twice within five minutes, the script stays stopped until you save it or select **Reload**.
- If a script blocks the window for more than five seconds, the app turns it off at the next launch. Correct the script, then turn it on in **Desktop plugins**.

If the app doesn't start as expected, start it with `--no-plugins`. It then runs neither `init.js` nor any plugin.
