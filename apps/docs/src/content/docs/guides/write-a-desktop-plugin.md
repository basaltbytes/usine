---
title: Write a desktop plugin
description: Create a plugin of the usine desktop app, then give it a card, a sidebar section, and an inspector section, and find its errors.
---

A desktop plugin is a folder that adds commands, status bar entries, cards on **Overview**, and sections in the sidebar and the inspectors to the [desktop app](/guides/use-the-desktop-app/). You can copy the folder to another computer. In this guide, you create a plugin that works, then change it. The app applies each change when you save.

For changes that only you need, [write `init.js`](/guides/customize-the-desktop-app/) instead. To add streams to an instance, use a server plugin: [Server and desktop plugins](/get-started/plugins/) compares the two kinds.

## Prerequisites

- The desktop app
- A text editor

## Create the plugin

1. Open the command palette and run **New desktop plugin…**. The same button is in **Desktop plugins**, which you open from the account menu at the bottom of the sidebar.

2. Enter a name, such as `CI builds`. The ID of the plugin shows under the field: `ci-builds`.

3. Select **Create**. The app shows the new folder in the file manager and opens **Overview**, where the card says **Hello from CI builds**.

4. On the card, select **Say hello**. A message shows. The command **Say hello** in the palette and the entry **CI builds** in the status bar do the same.

The ID is the name of the folder in `plugins`, in the [configuration folder](/guides/customize-the-desktop-app/#prerequisites) of the app. It has lowercase letters, digits, and hyphens, and starts with a letter. You can't create a plugin with an ID that the app uses for its own commands, such as `nav`, or with the ID of a plugin that exists.

Your [layout](/guides/use-the-desktop-app/#arrange-the-sidebar-status-bar-inspector-and-overview) in `config.json` can hide the new plugin: when its `overview` list has neither `ci-builds.card` nor `"..."`, or its `status_bar` list has neither `ci-builds.item` nor `"..."`. The dialog then shows what to add to the list, and creates nothing. Change the file, run **Reload config.json** in the command palette, and create the plugin again.

The folder has these files:

| File | Content |
| --- | --- |
| `plugin.json` | The name of the plugin, and the commands and entries that it declares |
| `init.js` | One function for each command and each entry |
| `usine.d.ts` | What a script can import, with the types, the icons, and the colors |
| `usine.schema.json`, `jsconfig.json` | What your editor needs to complete and check `plugin.json` and `init.js` |
| `AGENTS.md` | Instructions for a coding agent that changes the plugin |

The [`hello` example](https://github.com/basaltbytes/usine/tree/main/examples/desktop-plugins/hello) has the same files, without the two that start with `usine`.

## Change the card

1. Open `init.js` in your editor and replace its content. Only the function of the card is different:

   ```js title="init.js"
   import { commands, data, definePlugin, toast } from "@usine/desktop";
   import * as ui from "@usine/desktop/ui";

   const name = "CI builds";

   const failedRuns = () =>
     data.overview()?.recentRuns.filter((run) => run.state === "failed") ?? [];

   export default definePlugin({
     commands: {
       greet: () => toast("Hello!"),
     },
     slots: {
       overview: {
         card: () => {
           const count = failedRuns().length;
           return ui.row({ align: "center", gap: 12 }, [
             ui.text("Recent runs", { grow: 1 }),
             ui.pill(`${count} failed`, { tone: count === 0 ? "good" : "bad" }),
             ui.button("Open tasks", { onPress: () => commands.run("nav.tasks") }),
           ]);
         },
       },
       status_bar: {
         item: () => ({ text: name, command: "ci-builds.greet" }),
       },
     },
   });
   ```

2. Save the file. The card shows how many recent runs failed.

[Desktop plugin nodes](/reference/desktop-plugins/ui/) lists what you can draw. If the function returns `null`, the heading of the card goes too. Until the plugin has started, the card shows a placeholder under its heading.

## Add a sidebar section and an inspector section

An entry needs a declaration in `plugin.json` and a function with the same ID in `init.js`.

1. In `plugin.json`, declare the two sections under `slots`:

   ```json title="plugin.json"
   {
     "$schema": "./usine.schema.json",
     "id": "ci-builds",
     "name": "CI builds",
     "version": "0.1.0",
     "contract": "0.11",
     "contributes": {
       "commands": [{ "id": "greet", "title": "Say hello" }],
       "slots": {
         "overview": [{ "id": "card", "title": "CI builds", "position": 5 }],
         "status_bar": [{ "id": "item" }],
         "sidebar": [{ "id": "to-check", "title": "To check", "position": 45 }],
         "inspector.agent": [{ "id": "agent-runs", "title": "Recent runs", "position": 15 }]
       }
     }
   }
   ```

   Save the file. A message says that `init.js` has no handler for `to-check`, and the plugin as it was keeps running.

2. In `init.js`, add a function for each section:

   ```js title="init.js"
   import { commands, data, definePlugin, toast } from "@usine/desktop";
   import * as ui from "@usine/desktop/ui";

   const name = "CI builds";

   const failedRuns = () =>
     data.overview()?.recentRuns.filter((run) => run.state === "failed") ?? [];

   export default definePlugin({
     commands: {
       greet: () => toast("Hello!"),
     },
     slots: {
       overview: {
         card: () => {
           const count = failedRuns().length;
           return ui.row({ align: "center", gap: 12 }, [
             ui.text("Recent runs", { grow: 1 }),
             ui.pill(`${count} failed`, { tone: count === 0 ? "good" : "bad" }),
             ui.button("Open tasks", { onPress: () => commands.run("nav.tasks") }),
           ]);
         },
       },
       status_bar: {
         item: () => ({ text: name, command: "ci-builds.greet" }),
       },
       sidebar: {
         "to-check": () => {
           const failed = failedRuns();
           if (failed.length === 0) return null;
           return {
             items: failed.map((run) => ({
               label: run.item?.title ?? run.loop,
               icon: "play",
               command: "run.open",
               target: run.id,
             })),
           };
         },
       },
       "inspector.agent": {
         "agent-runs": ({ agent }) => {
           const recent = data.overview()?.recentRuns ?? [];
           const runs = recent.filter((run) => run.agent === agent.id);
           if (runs.length === 0) return null;
           return ui.col(
             { gap: 8 },
             ui.each(runs, "id", "state", (run) =>
               ui.row({ align: "center", gap: 8 }, [
                 ui.text(run.item?.title ?? run.loop, { grow: 1, truncate: true }),
                 ui.status(run.state),
               ]),
             ),
           );
         },
       },
     },
   });
   ```

3. Save the file. If a recent run failed, the sidebar has the section **To check** with the runs that failed. Without one, the function returns `null` and the section doesn't show. Open an agent that ran recently: its inspector has the section **Recent runs**.

Both sections show nothing until the plugin has started. For a section on the page of a worker, use the slot `inspector.worker`. Its function gets `{ worker: { id } }`.

[Customize the desktop app](/guides/customize-the-desktop-app/#add-a-section-to-the-sidebar) describes what each section can show, and the positions of the app's own sections. Its examples call `addEntry`, which only `init.js` has. In a plugin, `id`, `title`, and `position` go in `plugin.json`, and the function goes in `definePlugin`.

To move or hide an entry or change a shortcut, use the full ID in `config.json`. It starts with the ID of the plugin, as in `ci-builds.card`.

## Show a table

`ui.table` draws rows in columns, like the tables of the app. The [`workers` example](https://github.com/basaltbytes/usine/tree/main/examples/desktop-plugins/workers) lists the workers on a card and on a page of its own. Both call this function:

```js title="init.js"
const workers = () => {
  const overview = data.overview();
  if (!overview) return null;
  if (overview.workers.length === 0) return ui.empty("No workers");
  return ui.table({
    columns: [
      { title: "Worker", grow: 1, w: 160 },
      { title: "Slots", w: 216 },
      { title: "State", w: 96 },
      { title: "Last preflight", w: 104 },
    ],
    rows: overview.workers.map((worker) => ({
      cells: [
        worker.name,
        slots(worker),
        state(worker),
        worker.preflightAt ? ui.relativeTime(worker.preflightAt) : "None",
      ],
      onPress: () => commands.run("worker.open", worker.name),
    })),
  });
};
```

- Each column has a title. Set `w` for a width in points, or `grow` for a share of the free space. With both, the column grows from `w`. To align a column to the right, set `align: "end"`.
- Each row has `cells`, one for each column. A cell is a text, a number, or a node, such as the result of `state`, which is a `ui.pill`. [Show charts and times](#show-charts-and-times) describes the other two functions.
- To make a row act like a button, give it `onPress`. In the example, it opens the worker.

To try the example, copy its folder to the plugins folder. To show a report, a file, or a patch, use [`ui.markdown`](/reference/desktop-plugins/ui/#markdown), [`ui.code`](/reference/desktop-plugins/ui/#code), or [`ui.diff`](/reference/desktop-plugins/ui/#diff). Each of them, like `ui.text`, shows at most 200,000 characters. When a text is longer, the log of the plugin says so.

## Show charts and times

In the table of the `workers` example, the column **Slots** has a meter beside the numbers:

```js title="init.js"
const slots = ({ used, capacity }) =>
  ui.row({ align: "center", gap: 8 }, [
    ui.meter({ value: used, max: capacity, label: `${used} of ${capacity} slots` }),
    ui.text(`${used} / ${capacity}`),
  ]);
```

- `ui.meter` shows how much of `max` is in use. With whole numbers and a `max` of up to 24, each unit has a bar of its own. Otherwise, a single bar shows the share. `label` is what a screen reader says.
- `ui.sparkline([3, 5, 4])` draws a line, and `ui.bars([3, 5, 4])` draws a bar for each number. Set `color` to one of the [colors](/reference/desktop-plugins/manifest/#colors), and `w` and `h` for the size. A sparkline has at most 500 values, and `ui.bars` has at most 100.

The column **Last preflight** shows an age with `ui.relativeTime`. For the time since a start, such as how long a run takes, use `ui.elapsed(run.startedAt)`. With `until`, as in `ui.elapsed(run.startedAt, { until: run.endedAt })`, it shows the whole duration once the run has ended.

Both take a number of milliseconds, such as `Date.now()`, or an ISO 8601 time. The app keeps them current and doesn't call your function again, so you need no timer.

## Keep a value

A variable of `init.js` starts again at each save. To keep what the user sets, call `state` with a key and the value to start from, which is a text, `true`, or `false`. Read and set the property `value` of what it returns.

`ui.switch` shows a state with `true` or `false`, and the user changes the value with it. In this `init.js`, a switch leaves only the failed runs on the card:

```js title="init.js"
import { commands, data, definePlugin, state, toast } from "@usine/desktop";
import * as ui from "@usine/desktop/ui";

const name = "CI builds";
const failed = state("only-failed", false);

const recentRuns = () => data.overview()?.recentRuns ?? [];

export default definePlugin({
  commands: {
    greet: () => toast("Hello!"),
  },
  slots: {
    overview: {
      card: () => {
        const shown = recentRuns().filter((run) => !failed.value || run.state === "failed");
        return ui.col({ gap: 12 }, [
          ui.switch(failed, { label: "Only failed" }),
          shown.length === 0
            ? ui.empty("No matching runs")
            : ui.col({ gap: 4 }, ui.each(shown, "id", "state", (run) => ui.text(run.loop))),
        ]);
      },
    },
    status_bar: {
      item: () => ({ text: name, command: "ci-builds.greet" }),
    },
    sidebar: {
      "to-check": () => {
        const runs = recentRuns().filter((run) => run.state === "failed");
        if (runs.length === 0) return null;
        return {
          items: runs.map((run) => ({
            label: run.item?.title ?? run.loop,
            icon: "play",
            command: "run.open",
            target: run.id,
          })),
        };
      },
    },
    "inspector.agent": {
      "agent-runs": ({ agent }) => {
        const runs = recentRuns().filter((run) => run.agent === agent.id);
        if (runs.length === 0) return null;
        return ui.col({ gap: 8 }, ui.each(runs, "id", "state", (run) => ui.text(run.loop)));
      },
    },
  },
});
```

Each function that reads `value` while it draws runs again when the value changes, so the switch needs no handler. To do something else after a change, give it `onChange: (on) => …`. Set `value` in a handler, a command, a timer, or a listener, but not in a function that draws. In `renderRow` of a `ui.virtualList`, you can't read a value: read it before the list.

The key tells the value from the others of the script. For a switch on each item of a list, put the ID of the item in the key, as in ``state(`on-${worker.name}`, false)``. Another plugin with the same key has its own value.

The value stays when you save the plugin, when a version has an error, and when the app starts the plugin again after a limit. It starts from the value in your code again in these cases:

- You select **Reload** for the plugin, or run **Reload plugins**.
- You turn the plugin off, or remove its folder.
- The app connects to another instance.
- The app restarts. It writes no value to disk.
- You change the value in your code from a text to `true` or `false`, or the other way.

[Customize the desktop app](/guides/customize-the-desktop-app/#functions) has the limits.

## Find an error

When a version that you save has an error, the version before it keeps running. Read the error in one of these places:

- A message shows when the app can't apply a save.
- The card or the section that failed shows the error in its place. A card has **Reload**, and names the file and the line when the error has them. An error that your code throws without a place, such as `throw "broken"`, shows only its text.
- The status bar shows how many plugins have an error. Select it to open **Desktop plugins**.
- In **Desktop plugins**, select your plugin. Its details show the whole error, and the log with what the plugin writes with `console.log`.

These are the errors that you can meet first:

| Error | Solution |
| --- | --- |
| `init.js has no handler for the section to-check` | Add a function with this ID to `definePlugin`, in the same slot as in `plugin.json`. |
| `plugin.json isn't JSON: …` | Correct the file at the line and column in the message. |
| `contributes.commands[0].title is missing` | Add the field. The message names its place in `plugin.json`. |
| `CI builds requires contract 0.10. This version of usine has 0.11.` | See [Contract version](#contract-version). |
| `id can't be page, because usine uses it` | Rename the plugin. For the ID `page`, see [Contract version](#contract-version). |
| `A plugin can't run run.retry` | Use a command that [plugins can run](#what-a-plugin-can-do). |

[Fix a script that fails](/guides/customize-the-desktop-app/#fix-a-script-that-fails) describes every case, and the limits on time and memory.

## What a plugin can do

A plugin can run its own commands and the commands of the app that open or arrange something, such as `nav.overview` or `sidebar.toggle`. It can't run a command that closes a tab or changes something on the instance, such as `tab.close` or `run.retry`. `init.js` can run every command.

A plugin can't send requests to other services. If it calls `http.fetch`, the app refuses with the code `not_allowed`. `init.js` [can send them](/guides/customize-the-desktop-app/#get-data-from-another-service).

The app reads `plugin.json` first, so it lists the commands and the entries before the code runs. The code starts when one of its entries is on screen or one of its commands runs. To give a command a shortcut, add `key` to its declaration, as in `"key": "mod+shift+y"`. [Desktop plugin manifest](/reference/desktop-plugins/manifest/) lists every field and slot.

To split your code, import other files of the folder. Only `plugin.json` and the files that the plugin imports count: the plugin restarts when one of them changes, but not when you save another file in its folder, such as `package.json`.

[Desktop plugin functions](/reference/desktop-plugins/functions/) lists what you can import, and [What the language has](/guides/customize-the-desktop-app/#what-the-language-has) says which parts of JavaScript don't exist.

## Contract version

`contract` in `plugin.json` is the version of the functions that the plugin uses. The app runs a plugin only when it has the same version. The [manifest reference](/reference/desktop-plugins/manifest/) has the current one. When an update of the app changes the version, **Desktop plugins** shows the plugin as not compatible. Check what changed, then set `contract` to the new version.

Since contract `0.5`, a plugin can't have the ID `page`, because the app's command `page.open` starts with it. To keep such a plugin, give it another ID:

1. Rename its folder, and set `id` in `plugin.json` to the new name.
2. In your scripts and in `config.json`, replace `page.` with the new ID and a period in the IDs of its commands, entries, and sections. For example, `page.failed` becomes `my-page.failed`.

The app doesn't update `usine.d.ts` and `usine.schema.json` in the folder of a plugin. To get the current ones, create another plugin, copy both files from its folder, and delete it.

## Make the folder yourself

To install a plugin that you got from someone, or to start without the template, put a folder with `plugin.json` and `init.js` in the plugins folder. To open it, run **Reveal plugins folder in Finder** in the command palette. On Windows, the command is **Reveal plugins folder in File Explorer**, and on Linux it's **Open plugins folder**. The name of the new folder must be the `id` in `plugin.json`.

The app leaves out a new folder that lacks `plugin.json` or `init.js`, so you can create one after the other. If your plugin isn't in **Desktop plugins**, run **Reload plugins** in the command palette to see what's missing.

### Try a plugin from another folder

Start the app with `--plugin-dir <folder>`. The folder can be a link, and it can appear after the start, for example when a build creates it. In such a plugin, an unknown field of a status bar entry or a sidebar section, or an unknown property in a card or an inspector section, is an error.
