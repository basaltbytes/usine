---
title: Customize the desktop app
description: Add commands, keyboard shortcuts, status bar entries, sidebar sections, cards, and inspector sections to the usine desktop app with init.js or a plugin folder.
---

Write JavaScript to add commands, keyboard shortcuts, status bar entries, sections in the sidebar, cards on **Overview**, and sections in the inspector of an agent or a worker to the [desktop app](/guides/use-the-desktop-app/). Your own script is `init.js`. To share what you made, put it in a plugin folder. The app applies a change when you save the file.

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

To split your code, put modules in the `lib` folder beside `init.js` and import them, as in `import { failed } from "./lib/runs.js"`.

You can also write TypeScript: when there is no `init.js`, the app runs `init.ts`. The app removes the types and doesn't check them, so only syntax that it can remove works. For an `enum`, the message is ``TypeScript `enum` requires runtime code generation; use `as const` objects instead (only erasable TypeScript syntax is supported)``. A `namespace` with code and a constructor parameter such as `private name: string` fail in the same way.

The app doesn't follow a link in place of a script, for example from a repository where you keep your configuration files. If `init.js` is a link, the script doesn't start, and the message is `init.js is a link. Move the file here.` The app leaves out a `lib` folder that is a link, and a link in a folder that leads out of it. It refuses a link in the plugins folder, but you can [start the app with `--plugin-dir`](#try-a-plugin-from-another-folder) to use the plugin that the link leads to.

The app starts every script again each time the connection changes, for example when you open another instance or sign out. Everything outside a function then runs again, so a toast at the top of `init.js` shows again.

Only the files that your script imports count, directly or through another file. An error in a file that nothing imports, such as a draft or a test, doesn't stop the script. The app restarts the script only when `init.js` or a file that it imports changes. Write the path of an import as text in quotes. If your code puts a path together, or calls `require` under another name, the app finds the file only when another import in your script names it, as in `import "./lib/runs.js"`.

## Add a section to the sidebar

A section is a heading in the sidebar with a list of items under it. Your function returns the items, and the app draws them like its own rows.

1. Add a section to `init.js`:

   ```js title="init.js"
   addEntry("sidebar", {
     id: "to-check",
     title: "To check",
     position: 45,
     show: () => {
       const failed = data.overview()?.recentRuns.filter((run) => run.state === "failed") ?? [];
       if (failed.length === 0) return null;
       return {
         items: [
           { label: "Failed runs", icon: "alert", count: failed.length, command: "nav.overview" },
           ...failed.map((run) => ({
             label: run.item?.title ?? run.id,
             icon: "play",
             detail: run.loop,
             command: "run.open",
             target: run.id,
           })),
         ],
       };
     },
   });
   ```

2. Save the file. While a recent run has failed, **To check** shows below **Running**. If the function returns `null`, the heading goes too.

The app's own sections have the positions 10, 20, 30, 40, 50, 60, and 70, and **Running** is at 40. To move or hide a section, [use its full ID in `config.json`](/guides/use-the-desktop-app/#arrange-the-sidebar-status-bar-inspector-and-overview), such as `user.to-check`.

The function returns `items`, and can also return a `title` that replaces the heading. An item has these fields. Only `label` is required:

| Field | Content |
| --- | --- |
| `label` | The text, on one line. The app cuts what doesn't fit. |
| `icon` | The name of an icon |
| `detail`, `count` | What shows at the end of the row: a short muted text, or a whole number. With both, only `count` shows, and the script's log says so. |
| `command`, `target` | The command that a press or **Enter** runs, and what it acts on. Without a command, a press does nothing. |

An item is highlighted while the page that its command opens is on screen. A section shows 50 items, and each press on **Show more** adds 50. It can have at most 500.

To fold the section, select its heading. The app saves the fold in `config.json`. The commands `sidebar.fold:<full ID>` and `sidebar.unfold:<full ID>` do the same, as in `sidebar.fold:user.to-check`.

The app calls the function again when data that it read changes, and after a timer or a listener of the script runs. The function can't call `commands.run`. To run a command from an item, use `command`.

A plugin declares the section in `plugin.json`, as in `"slots": { "sidebar": [{ "id": "to-check", "title": "To check", "position": 45 }] }`. The function goes under the same ID in `slots.sidebar` of `definePlugin`. The section shows nothing until the plugin has started.

## Draw a card on Overview

A card is a section of **Overview** that your script fills. The app draws the heading and the frame, and your function returns what goes inside.

1. Add a card to `init.js`:

   ```js title="init.js"
   import { format } from "@usine/desktop";
   import * as ui from "@usine/desktop/ui";

   addEntry("overview", {
     id: "failed-runs",
     title: "Failed runs",
     position: 45,
     draw: () => {
       const failed = data.overview()?.recentRuns.filter((run) => run.state === "failed") ?? [];
       if (failed.length === 0) return null;
       return ui.col({ gap: 12 }, [
         ui.row({ align: "center", gap: 8 }, [
           ui.pill(`${failed.length} failed`, { tone: "bad" }),
           ui.spacer(),
           ui.button("Open the board", { icon: "board", onPress: () => commands.run("nav.board") }),
         ]),
         ...ui.each(failed, "id", "state", (run) =>
           ui.row({ align: "center", gap: 12 }, [
             ui.text(run.item?.title ?? run.loop, { grow: 1, truncate: true }),
             ui.text(format.relativeTime(run.startedAt), { color: "text-muted" }),
           ]),
         ),
       ]);
     },
   });
   ```

2. Save the file. While a recent run has failed, **Failed runs** shows below **Running**. If the function returns `null`, the heading goes too.

The app's own sections have the positions 10, 20, 30, 40, 50, 60, and 70, and **Running** is at 40. To move or hide a card, [use its full ID in `config.json`](/guides/use-the-desktop-app/#arrange-the-sidebar-status-bar-inspector-and-overview), such as `user.failed-runs`.

The app draws the card again when data that it read changes, after a press in it, and after a timer or a listener of the script runs. Ages from `format.relativeTime` stay current. The function can't call `commands.run`, but `onPress` can.

A plugin declares the card in `plugin.json`, as in `"slots": { "overview": [{ "id": "failed-runs", "title": "Failed runs", "position": 45 }] }`. The function goes under the same ID in `slots.overview` of `definePlugin`. The heading and a placeholder show while the plugin starts.

### Parts of a card

Import these functions from `@usine/desktop/ui`, and call them only while a card or an [inspector section](#add-a-section-to-an-inspector) draws:

| Function | Result |
| --- | --- |
| `row(props?, children)`, `col(props?, children)` | Children side by side, or under one another |
| `box(props?, children)`, `spacer()` | A plain container, and the room that is left in a row or a column |
| `text(content, props?)` | A text in one style |
| `rich(parts, props?)` | A text whose parts have their own color, weight, or font |
| `each(items, key, version, draw)` | An array with one part for each item. The app draws an item again when its `version` changes. |
| `virtualList({ count, renderRow })` | A list that draws only the rows on screen |
| `icon(name)`, `pill(label)`, `status(state)` | An icon, a short label in a frame, and the label of a run's state |
| `heading(title)`, `callout(text)`, `empty(message)` | A heading inside the card or section, a notice, and the line for an empty list |
| `button(label, { onPress })`, `iconButton(icon, { label, onPress })` | A button with text, and one with only an icon |
| `link(label, { href })` | A link that opens in the browser. With `onPress` in place of `href`, it runs your function. |

`usine.d.ts` has the properties of each one, and the names of the colors and text styles. Colors have names, such as `text-muted`, so that a card follows the theme of the app. To change the fill under the pointer, set `hover` to a color.

Use `virtualList` for more than 200 items. Read the data before the list, because `renderRow` can't read `data`:

```js title="init.js"
addEntry("overview", {
  id: "projects",
  title: "Projects",
  position: 65,
  draw: () => {
    const projects = data.projects();
    return ui.virtualList({
      count: projects.length,
      renderRow: (index) => ui.text(projects[index].name),
    });
  },
});
```

## Add a section to an inspector

The inspector is the pane on the right of the page of an agent or a worker. Your function draws a section in it from the same [parts as a card](#parts-of-a-card), and the app draws the heading.

1. Add a section for agents to `init.js`:

   ```js title="init.js"
   addEntry("inspector.agent", {
     id: "agent-runs",
     title: "Recent runs",
     position: 15,
     draw: ({ agent }) => {
       const recent = data.overview()?.recentRuns ?? [];
       const runs = recent.filter((run) => run.agent === agent.id);
       if (runs.length === 0) return null;
       return ui.col(
         { gap: 8 },
         ui.each(runs, "id", "state", (run) =>
           ui.row({ align: "center", gap: 8 }, [
             ui.text(run.item?.title ?? run.loop, { style: "ui", grow: 1, truncate: true }),
             ui.status(run.state),
           ]),
         ),
       );
     },
   });
   ```

2. Save the file, and open an agent that ran recently. **Recent runs** shows below **Model & execution**. If the function returns `null`, the heading goes too.

For a section on the page of a worker, use the slot `"inspector.worker"`:

```js title="init.js"
addEntry("inspector.worker", {
  id: "load",
  title: "Load",
  position: 15,
  draw: ({ worker }) => {
    const found = data.overview()?.workers.find(({ name }) => name === worker.id);
    return found ? ui.text(`${found.used} of ${found.capacity} slots in use`) : null;
  },
});
```

The function gets the agent or worker of the open page, as `{ agent: { id } }` or `{ worker: { id } }`. `id` is its name. When you open another agent or worker, the app calls the function again. While neither page is open, it doesn't call the function.

The app's own sections have the positions 5, 10, 20, 90, and 100 for an agent, and 10, 20, 90, and 100 for a worker. To move or hide a section, [use its full ID in `config.json`](/guides/use-the-desktop-app/#arrange-the-sidebar-status-bar-inspector-and-overview), such as `user.agent-runs`.

The app draws the section again for the same reasons as a card. The inspector can be as narrow as 176 points, so truncate long texts, and set `wrap: true` on a `row` that can move its children to the next line.

A plugin declares the section in `plugin.json`, as in `"slots": { "inspector.agent": [{ "id": "agent-runs", "title": "Recent runs", "position": 15 }] }`. The function goes under the same ID in `slots["inspector.agent"]` of `definePlugin`. The section shows nothing until the plugin has started.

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
     "contract": "0.4",
     "contributes": {
       "commands": [{ "id": "open", "title": "Show running builds", "key": "mod+shift+y" }],
       "slots": { "status_bar": [{ "id": "running", "position": 45 }] }
     }
   }
   ```

   `contract` is the version of the functions that the plugin uses. The app runs a plugin only when it has the same version.

4. Create `init.js` with one function for each ID that you declared:

   ```js title="plugins/builds/init.js"
   import { commands, definePlugin } from "@usine/desktop";

   export default definePlugin({
     commands: { open: () => commands.run("nav.overview") },
     slots: { status_bar: { running: () => ({ text: "Builds", command: "builds.open" }) } },
   });
   ```

5. Save the files. The full IDs are `builds.open` and `builds.running`.

As for `init.js`, only the files that the plugin imports count. The plugin also restarts when `plugin.json` changes, but not when you save another file in its folder, such as `package.json`.

The app leaves out a new folder that lacks `plugin.json` or `init.js`, so you can create one after the other. If your plugin isn't in **Desktop plugins**, run **Reload plugins** in the command palette to see what's missing.

A plugin can run its own commands and the commands of the app that open or arrange something, such as `nav.overview` or `sidebar.toggle`. It can't run a command that closes a tab or changes something on the instance, such as `tab.close` or `run.retry`. `init.js` can run every command.

For completion and checks of `plugin.json` in your editor, download the [JSON schema](https://github.com/basaltbytes/usine/blob/main/apps/rune/crates/plugin-contract/usine.schema.json) into the folder and add `"$schema": "./usine.schema.json"` to the file.

### Try a plugin from another folder

Start the app with `--plugin-dir <folder>`. The folder can be a link, and it can appear after the start, for example when a build creates it. In such a plugin, an unknown field of a status bar entry or a sidebar section, or an unknown property in a card or an inspector section, is an error.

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

`init.js` also imports `addCommand(command)`, `addEntry(slot, entry)`, and `bindKey(chord, command)` from `@usine/desktop/init`. The slot is `"status_bar"`, `"sidebar"`, `"overview"`, `"inspector.agent"`, or `"inspector.worker"`.

`init.js` can have at most 100 commands, 32 entries in each slot, and 100 keyboard shortcuts at the same time. A plugin can declare at most 100 commands and 32 entries in each slot. A script can have at most 64 listeners from `data.onChange` and `app.onRoute` together. If `init.js` adds one more entry, section, or card, or a script adds one more listener, the app leaves it out, and the script's log says so.

The function of a status bar entry returns `null` to show nothing, or an object with these fields. Only `text` is required:

| Field | Content |
| --- | --- |
| `text`, `detail` | The text, and muted text after it |
| `icon`, `dot`, `meter` | What goes before the text: the name of an icon, `true` for a dot, or `{ used, capacity }`. Give at most one. |
| `tone` | The color: `neutral`, `good`, `waiting`, `attention`, or `bad` |
| `label`, `tooltip` | The text for screen readers, and the text that shows on hover |
| `command`, `target` | The command that a press runs, and what it acts on |

The app calls this function again when data that it read changes, and after a timer or a listener of the script runs. An entry can therefore show a value that the script keeps, as in this clock:

```js title="init.js"
let now = new Date();
setInterval(() => {
  now = new Date();
}, 1000);

addEntry("status_bar", {
  id: "clock",
  position: 60,
  show: () => ({ text: now.toLocaleTimeString() }),
});
```

This function can't call `commands.run`. To run a command from an entry, use `command`.

In a narrow window, the app shortens the entries of scripts to as little as 80 points, and then leaves out the last ones. An entry shows no `meter` there if the meter leaves too little room for the text. Put what matters first in `text`.

If a command of the app or of an earlier plugin has the key that `plugin.json` declares, the key runs that command whenever it can run. The details in **Desktop plugins** show the key struck through, and its tooltip names the command that has it. To give your command the key, or another one, [set it in `config.json`](/guides/use-the-desktop-app/#change-keyboard-shortcuts).

A command ID in a script has at most 512 bytes, with the target after its colon. A command that `tab.open` or `tab.open-behind` runs can't be one of these two. If `commands.run`, an entry, or an item of a section names a command that can't run, or `bindKey` names one that doesn't exist, the script's log says so.

`usine.d.ts` has every type, and the names of the icons.

## What the language has

Scripts are JavaScript modules in strict mode. The app runs them in an engine of its own, which isn't a browser or Node.js, so scripts can't read files or make requests.

`setTimeout` and `setInterval` work as in a browser, except that a delay of less than 50 ms counts as 50 ms. A script has at most 100 timers.

`console` writes to the script's log and has these methods:

| Method | What it writes |
| --- | --- |
| `log`, `info`, `debug`, `warn`, `error` | The values. The ones after a first text replace its `%s`, `%d`, and `%o`. |
| `dir(value)` | One value |
| `table(data, columns?)` | A row for each entry of an array or an object |
| `trace(...values)` | The values, and the places in your code that led there |
| `assert(condition, ...values)` | The values as an error, if `condition` doesn't hold |
| `count(label?)` | How often the script counted this label |
| `time(label?)`, `timeEnd(label?)` | The milliseconds between the two calls |
| `group(...values)`, `groupEnd()` | The values as a title. What the script writes before `groupEnd()` is indented. |

These parts of JavaScript don't exist:

- Private members of a class, such as `#count`, and `static` blocks
- `Intl`
- `eval` and `new Function`
- `Symbol()` and `Symbol.for`. Only `Symbol.iterator`, `Symbol.asyncIterator`, `Symbol.toPrimitive`, and `Symbol.toStringTag` exist.
- `Proxy`, `Reflect`, `WeakRef`, and `Object.setPrototypeOf`
- `new` with a function that isn't a class
- `await` outside a function

A library that you copy into `lib/` works only if it needs none of these. For example, `ms` works, but `marked`, `immer`, and `lodash.groupby` don't load.

Scripts have no locales. On a `Date`, `toLocaleTimeString()` returns the local time as `HH:MM:SS`, `toLocaleDateString()` returns the local date as `YYYY-MM-DD`, and `toLocaleString()` returns both. They ignore a locale and options. For a number with separators, use `format.number`.

## Fix a script that fails

If a version that you save has an error, the version before it keeps running, and a message names the file, the line, and the error. If the script runs for too long at its start, for example in a loop that never ends, the message names no place: `Couldn't reload init.js: it ran for too long`. Correct the file and save it again.

When you save or reload a plugin that hasn't started, the app checks that its code compiles, but doesn't start it. If the code has an error, the same message shows, and the plugin's state is **Error** until you correct the file.

To see what a script does, open **Desktop plugins…** from the account menu at the bottom of the sidebar and select the script. The details show its error, its commands and entries with their full IDs, and its log, which has what the script writes with [`console`](#what-the-language-has). An entry that repeats shows once, with the number of times and the time of the last one, such as `×89, last at 14:05:09`.

- If a script fails at its first start, the app applies nothing of it.
- If the function of a status bar entry fails, the entry shows the script's name in red. Select it to open the details.
- If the function of a sidebar section fails, the heading stays, with `Couldn't show` under it. Select that row to open **Desktop plugins**. The app calls the function again when data that it read changes or the script runs.
- If a card fails, `Couldn't show` and the title of the card take its place, with the file, the line, and the error. If your code throws a value that isn't an `Error`, such as a text, or an `Error` whose `stack` names no place in your script, the card shows only its text, without a file or a line. The place can also be missing if your code changes the message or the `stack` of an `Error` after it read or logged the error. The rest of **Overview** stays. The app draws the card again when data that it read changes or the script runs. To start the script again, select **Reload**.
- If a section of an inspector fails, the same error shows under its heading, and the app's own sections stay. The error goes when you open another agent or worker for which the function works.
- If a timer fails, its error is in the log, and the script stays on.
- If a script works for more than 100 ms in one frame, or uses more than 32 MiB of memory, the app stops it and starts it again after two seconds. The calls of one frame count together: up to 64 listeners, up to 32 status bar entries, up to 32 sidebar sections, the timers, and the commands that the script runs from code. Its cards and inspector sections together have another 100 ms in each frame. Its start, a command that you run, and a press in a card or an inspector section each have 100 ms of their own. Commands that you run while the script still starts share 100 ms. If this happens twice within five minutes, the script stays stopped until you save it or select **Reload**.
- If a script blocks the window for more than five seconds, the app turns it off at the next launch. Correct the script, then turn it on in **Desktop plugins**.

If the app doesn't start as expected, start it with `--no-plugins`. It then runs neither `init.js` nor any plugin.
