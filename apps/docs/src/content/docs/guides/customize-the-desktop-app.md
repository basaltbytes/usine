---
title: Customize the desktop app
description: Add commands, keyboard shortcuts, status bar entries, sidebar sections, cards, inspector sections, and pages to the usine desktop app with init.js.
---

Write JavaScript to add commands, keyboard shortcuts, status bar entries, sections in the sidebar, cards on **Overview**, sections in the inspector of an agent or a worker, and pages to the [desktop app](/guides/use-the-desktop-app/). Your own script is `init.js`. The app applies a change when you save the file. To share what you made, [write a desktop plugin](/guides/write-a-desktop-plugin/).

These scripts change only your desktop app. To add streams to an instance, use a server plugin: [Server and desktop plugins](/get-started/plugins/) compares the two kinds.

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

The app doesn't follow a link in place of a script, for example from a repository where you keep your configuration files. If `init.js` is a link, the script doesn't start, and the message is `init.js is a link. Move the file here.` The app leaves out a `lib` folder that is a link, and a link in a folder that leads out of it. It refuses a link in the plugins folder, but you can [start the app with `--plugin-dir`](/guides/write-a-desktop-plugin/#try-a-plugin-from-another-folder) to use the plugin that the link leads to.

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

2. Save the file. While a recent run has failed, **To check** shows above **Conversations**. If the function returns `null`, the heading goes too.

The app's own entries have the positions 10, 20, 30, 50, and 60, and **Conversations** is at 50. A section can't go below **Instance**, which stays at the bottom of the sidebar. To move or hide a section, [use its full ID in `config.json`](/guides/use-the-desktop-app/#arrange-the-sidebar-status-bar-inspector-and-overview), such as `user.to-check`.

The function returns `items`, and can also return a `title` that replaces the heading. [`RowsItem`](/reference/desktop-plugins/functions/#rowsitem) lists the fields of an item. Only `label` is required. If an item has both `detail` and `count`, only `count` shows, and the script's log says so. A press on an item or **Enter** runs its `command`. Without one, nothing happens.

An item is highlighted while the page that its command opens is on screen. A section shows 50 items, and each press on **Show more** adds 50. It can have at most 500.

To fold the section, select its heading. The app saves the fold in `config.json`. The commands `sidebar.fold:<full ID>` and `sidebar.unfold:<full ID>` do the same, as in `sidebar.fold:user.to-check`.

The app calls the function again when data that it read changes, and after a timer or a listener of the script runs. The function can't call `commands.run`. To run a command from an item, use `command`.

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

### Parts of a card

Import the functions of the parts from `@usine/desktop/ui`, and call them only while a card, an [inspector section](#add-a-section-to-an-inspector), or a [page](#add-a-page) draws. [Desktop plugin nodes](/reference/desktop-plugins/ui/) lists each part with its properties.

Colors have names, such as `text-muted`, so that a card follows the theme of the app. The manifest reference lists the [colors](/reference/desktop-plugins/manifest/#colors) and the [text styles](/reference/desktop-plugins/manifest/#text-styles). To change the fill under the pointer, set `hover` to a color.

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

## Add a page

A page has the full width of the window beside the sidebar. The app draws the title above it, and your function returns what goes below, from the same [parts as a card](#parts-of-a-card).

1. Add a page to `init.js`:

   ```js title="init.js"
   import { addPage } from "@usine/desktop/init";

   addPage({
     id: "runs",
     title: "All recent runs",
     icon: "history",
     draw: () => {
       const runs = data.overview()?.recentRuns ?? [];
       return ui.virtualList({
         count: runs.length,
         renderRow: (index) => {
           const run = runs[index];
           return ui.row({ align: "center", gap: 12, h: 40 }, [
             ui.text(run.item?.title ?? run.loop, { grow: 1, truncate: true }),
             ui.status(run.state),
           ]);
         },
       });
     },
   });
   ```

2. Save the file, open the command palette, and search for `All recent runs`.

To open the page from a keyboard shortcut, an item of the sidebar, or a button, run the command `page.open:user.runs`. An item of the sidebar with this command is highlighted while the page is on screen.

If the function returns a `virtualList`, the title stays in place and the list scrolls in the room below it, so `h`, `maxH`, and `grow` of this list have no effect. Otherwise, the whole page scrolls.

The app calls the function only while the page is on screen, and again for the same reasons as a card.

A plugin declares its pages in `plugin.json`. Each page needs a function with the same ID in `pages` of `definePlugin`, such as `definePlugin({ pages: { runs: () => ui.text("No runs") } })`:

```json title="plugin.json"
{
  "id": "ci-builds",
  "name": "CI builds",
  "version": "0.1.0",
  "contract": "0.11",
  "contributes": {
    "pages": [{ "id": "runs", "title": "All recent runs", "icon": "history" }]
  }
}
```

The command for this page is `page.open:ci-builds.runs`.

## Get data from another service

`init.js` can send requests to other services, such as a status page or a build server, with `http.fetch`. A [plugin](/guides/write-a-desktop-plugin/) can't.

`init.js` is a plain text file, so don't put a token or a password in it.

1. Add a card to `init.js` that reads the status of GitHub:

   ```js title="init.js"
   import { http } from "@usine/desktop";

   let github = { text: "Reading the status…", color: "text-muted" };

   /** @param {any} page @returns {page is { status: { description: string } }} */
   const hasStatus = (page) => typeof page?.status?.description === "string";

   const readGitHub = async () => {
     try {
       const answer = await http.fetch("https://www.githubstatus.com/api/v2/status.json");
       if (!answer.ok) throw new Error(`The status page answered ${answer.status}`);
       const page = answer.json();
       if (!hasStatus(page)) throw new Error("The status page answered without a status");
       github = { text: page.status.description, color: "text" };
     } catch (error) {
       github = { text: error.message, color: "run-failed" };
     }
     setTimeout(readGitHub, 60000);
   };
   readGitHub();

   addEntry("overview", {
     id: "github",
     title: "GitHub",
     position: 46,
     draw: () => ui.text(github.text, { color: github.color }),
   });
   ```

2. Save the file. **Overview** shows the card **GitHub** with a text such as `All Systems Operational`. The script reads the status again one minute after each answer. If the request fails, the card shows the error.

The functions that draw a card, an inspector section, a page, or an entry can't call `http.fetch`, because each answer would make them draw and ask again. Send the request from a timer, a command, or `onPress`, keep the answer in a variable, and draw from the variable.

`http.fetch` takes an address and [`FetchOptions`](/reference/desktop-plugins/functions/#fetchoptions) with `method`, `headers`, and `body`. To send JSON, give `body` a text from `JSON.stringify`. The promise resolves to a [`FetchResponse`](/reference/desktop-plugins/functions/#fetchresponse) for every status, also 404 and 500, so check `ok`. What `json()` returns can have any shape, so check it before you read its fields, as `hasStatus` does.

These rules apply to each request:

- The address starts with `https://`. `http://` works only for a service on this computer: `localhost`, `127.0.0.1`, or `[::1]`.
- The address can't be a usine instance that the app is connected to or has a saved connection for. To read the data of the instance, use `data`.
- The app never adds a token or a cookie, and keeps no cookie of an answer.
- Requests use the proxy of the environment variables, such as `HTTPS_PROXY`. Without one, they use the HTTPS proxy in the settings of macOS or Windows, which the app reads once, at the first request. The exceptions in these settings apply, also the one for hosts without a dot, such as `https://build/`. The app doesn't read automatic proxy configuration. Requests to this computer use no proxy.
- The app follows at most 10 redirects, but none from `https` to `http`. Your headers stay with the request only while the scheme, the host, and the port are the same.
- A script has four requests in progress at the same time. The next ones wait. A script can send 60 requests in a minute, and a reload doesn't reset this count.
- While the window is hidden, no new request goes out. The ones that wait go out when the window shows again.

When a script stops or reloads, or the app connects to another instance, the script gets no more answers to the requests it sent before.

If the app refuses a request, or the request fails, the promise rejects with an [`HttpError`](/reference/desktop-plugins/functions/#httperror). Its `message` also goes to the script's log, and its `code` is one of these:

| Code | Reason |
| --- | --- |
| `not_allowed` | A plugin sent the request. |
| `invalid_request` | The address, the method, a header, or the body isn't valid, or the options or `headers` aren't a plain object. `GET` and `HEAD` can't have a body. |
| `header_not_allowed` | The request has a header that a script can't set: `Host`, `Cookie`, `Connection`, `Content-Length`, `Transfer-Encoding`, `Upgrade`, or one that starts with `Proxy-` or `X-Usine-`. |
| `request_too_large` | The address, the headers, and the body have more than 1 MiB together, or the request has more than 1,000 headers. |
| `too_many_requests` | The script sent 60 requests in the last minute. |
| `not_secure` | The address starts with `http://` and isn't on this computer, or a redirect leads from `https` to `http`. |
| `instance_not_allowed` | The address is a usine instance. |
| `too_many_redirects` | The request has more than 10 redirects. |
| `timeout` | The whole answer didn't arrive within 15 seconds, with all redirects. |
| `response_too_large` | The body of the answer has more than 2 MiB after decompression. |
| `connection_failed` | The host doesn't exist, the app got no connection, the certificate isn't valid, or the answer ended early. |

## Functions

[Desktop plugin functions](/reference/desktop-plugins/functions/) lists what scripts can import from `@usine/desktop`, with the types of what each function takes and returns. The IDs for `commands.run` are those of the [commands of the app](/guides/use-the-desktop-app/#change-keyboard-shortcuts).

The app has room for three messages, and its own, such as the error of a command, go before those of a script's `toast`.

`init.js` also imports `addCommand(command)`, `addEntry(slot, entry)`, `addPage(page)`, and `bindKey(chord, command)` from `@usine/desktop/init`. The slot is `"status_bar"`, `"sidebar"`, `"overview"`, `"inspector.agent"`, or `"inspector.worker"`.

`init.js` can have at most 100 commands, 32 entries in each slot, 32 pages, and 100 keyboard shortcuts at the same time. A plugin can declare at most 100 commands, 32 entries in each slot, and 32 pages. A script can have at most 64 listeners from `data.onChange` and `app.onRoute` together. If `init.js` adds one more entry, section, card, or page, or a script adds one more listener, the app leaves it out, and the script's log says so.

With `state`, a script [keeps a value](/guides/write-a-desktop-plugin/#keep-a-value) when you save it. A script can have at most 1,000 states, and a text in one has at most 10,000 characters. The app cuts a longer text, and the script's log says so.

The function of a status bar entry returns `null` to show nothing, or an object with the fields of [`StatusItem`](/reference/desktop-plugins/functions/#statusitem). Only `text` is required. Give at most one of `icon`, `dot`, and `meter`.

The app calls this function again when data or a state that it read changes, and after a timer or a listener of the script runs. An entry can therefore show a value that the script keeps, as in this clock:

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

`usine.d.ts` has every type for your editor. The manifest reference lists the names of the [icons](/reference/desktop-plugins/manifest/#icons).

## What the language has

Scripts are JavaScript modules in strict mode. The app runs them in an engine of its own, which isn't a browser or Node.js, so scripts can't read files.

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
- If a page fails, the same error shows below its title.
- If a timer fails, its error is in the log, and the script stays on.
- If a script works for more than 100 ms in one frame, or uses more than 32 MiB of memory, the app stops it and starts it again after two seconds. The calls of one frame count together: up to 64 listeners, up to 32 status bar entries, up to 32 sidebar sections, the timers, and the commands that the script runs from code. Its cards, inspector sections, and page together have another 100 ms in each frame. Its start, a command that you run, and a press in a card, an inspector section, or a page each have 100 ms of their own. Commands that you run while the script still starts share 100 ms. If this happens twice within five minutes, the script stays stopped until you save it or select **Reload**.
- If a script blocks the window for more than five seconds, the app turns it off at the next launch. Correct the script, then turn it on in **Desktop plugins**.

If the app doesn't start as expected, start it with `--no-plugins`. It then runs neither `init.js` nor any plugin.
