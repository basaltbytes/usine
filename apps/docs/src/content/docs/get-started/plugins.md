---
title: Server and desktop plugins
description: The two kinds of usine plugins, what each one can do and access, how usine loads them, and the guide for each task.
---

A plugin adds something to usine without a change to usine itself. There are two kinds:

- A **server plugin** connects an instance to a tool, such as GitHub or Sentry. It starts runs from what happens in the tool, and it can give agents functions that read or change the tool. Every project of the instance can use it.
- A **desktop plugin** adds commands, cards, and pages to the [desktop app](/guides/use-the-desktop-app/) on your computer. Other members of the instance don't get it.

The two kinds have nothing else in common. Each has its own format, its own way to install it, and its own contract version.

## Where to start

| I want to | Use |
| --- | --- |
| Start runs from GitHub issues or pull requests | The bundled `github` plugin: [Write an issue loop](/guides/write-a-loop/) |
| Start runs at fixed times | The bundled `schedule` plugin: [Write a schedule loop](/guides/write-a-schedule-loop/) |
| Notify another service when a run ends or needs an answer | The bundled `webhook` plugin: [Outgoing webhooks](/reference/configuration/plugins/#outgoing-webhooks) |
| Start runs from Sentry issues | `@usine/plugin-sentry`: [Install a plugin](/guides/install-a-plugin/), then [Sentry](/reference/configuration/plugins/#sentry) |
| Start runs from another tool, or let agents use it | Your own server plugin: [Write a server plugin](/guides/write-a-plugin/) |
| Add a command, a card, or a page to my own desktop app | Your `init.js` script: [Customize the desktop app](/guides/customize-the-desktop-app/) |
| Share what I added to the desktop app | A desktop plugin: [Write a desktop plugin](/guides/write-a-desktop-plugin/) |

## Comparison

| | Server plugin | Desktop plugin |
| --- | --- | --- |
| Adds | Streams, tools, effects, operations | Commands, status bar entries, sidebar and inspector sections, cards on **Overview**, pages |
| Doesn't add | Pages or sections in the apps | Anything on the instance, such as a stream for your loops |
| Format | npm package, written in TypeScript or JavaScript | Folder with `plugin.json` and `init.js` |
| Installed with | `usine plugin add`, from npm or GitHub | A copy of the folder in the app's `plugins` folder |
| Installed in | The `plugins` folder of the instance | The `plugins` folder beside the app's `config.json` |
| Runs in | The usine server | The desktop app |
| A change applies | When usine restarts. A change of its settings applies at once. | When you save the file |
| Contract version | Range on `@usine/plugin` in `package.json` | `contract` in `plugin.json` |

## Server plugins

A server plugin can have these parts:

| Part | What it does | Where you use it |
| --- | --- | --- |
| Stream | Gives usine the events of a tool, such as `sentry.issue`. | `trigger.on` of a [loop](/reference/configuration/loops/#trigger) |
| Tool | Lets an agent read or change something, as `sentry.get_issue` does. | [`tools`](/reference/configuration/loops/#agent-tools) of a loop |
| Effect | Does something at a moment of a run, such as its start or its failure. `webhook.post` sends a request. | [`effects`](/reference/configuration/loops/#effects) of a loop |
| Operation | Does something when a member asks for it. `sentry.recheck` checks the access to Sentry again. | Buttons in **Needs attention**, and [MCP clients](/guides/connect-an-mcp-client/) |
| Webhook | Receives requests from the tool at `/webhooks/<plugin>`, so that usine learns about a change sooner. | The settings of the tool |

The diagram shows how a stream, a tool, and an effect work together in one run:

```mermaid
flowchart TB
  accTitle: From an event in a tool to a run
  accDescr: The plugin reads events from your tool and gives them to usine on a stream. When an event matches the condition of a loop, usine opens a run, and an agent works on it. The agent can call the plugin's tools. At the moments that the loop lists, usine runs effects. The plugin sends the requests of both to your tool.

  event["Event in your tool"] -->|read by the plugin| stream["Stream of the plugin"]
  stream -->|matches a loop| run[Run]
  run -->|starts| agent[Agent]
  agent -->|calls| tools["Tools of the plugin"]
  run -->|at a moment of the run| effects["Effects of the plugin"]
  tools -->|request| service["Your tool"]
  effects -->|request| service
```

### Bundled plugins

These three plugins come with usine. They are always on, and work without any configuration:

| Plugin | What it does |
| --- | --- |
| `github` | Reads the issues and pull requests of your repositories, for the streams `github.issue` and `github.pr`. Its effect `github.labels` changes labels. |
| `schedule` | Starts runs at the times of a cron expression, with the stream `schedule`. |
| `webhook` | Sends a JSON request to an address that you configured, with the effect `webhook.post`. |

usine also publishes the `sentry` plugin, which you install yourself. It starts runs from Sentry issues with the stream `sentry.issue`, and has tools that read, archive, and resolve an issue.

### Installation and loading

`usine plugin add` installs the package and stores an entry for the plugin in the configuration. The entry has the name of the package, the settings, and the secrets. [Install a plugin](/guides/install-a-plugin/) describes each step.

At each start, usine does the following for every plugin:

1. Before it runs any code of the plugin, it checks that the package is installed and that the [contract version](#contract-version-of-a-server-plugin) matches.
2. It loads the code, and compares what the plugin declares with the plugin's entry. For example, a required setting must have a value.
3. It runs the checks that the plugin brings, such as a test of its access to the tool. Then it starts the plugin.

If step 1 or 2 fails for a plugin that you installed, the plugin isn't loaded, and usine runs without it. The loops on its streams stay in the configuration and start nothing until the plugin loads. If step 3 fails, or the plugin stops later because of an error, usine tries again after a delay or when you change the plugin's entry.

Instance admins see the state of each plugin in **Instance > Plugins**, in the web and desktop apps. The web UI has this page when [`web_pages`](/reference/configuration/settings/#web-pages) is `all`.

| State | Meaning |
| --- | --- |
| **Running** | The plugin is loaded and started. |
| **Stopped** | The plugin is loaded, but it isn't started or an error stopped it. |
| **Refused** | Step 1 failed. |
| **Failed** | Step 2 failed. |

The reason is in **Needs attention**, for example under **Plugin sentry not loaded**. `usine status` and `usine plugin list` also show which plugins aren't loaded.

### Access of a server plugin

| What | How the plugin gets it |
| --- | --- |
| Settings | From its entry. usine checks them before it saves them. |
| Secrets | The entry has the name of an environment variable, and the plugin gets its value. The value isn't in the configuration, and usine doesn't give it to agents: a tool runs on the server, and the agent gets only the result. |
| Network | The plugin declares its hosts, and the HTTP client that usine gives it refuses all others. The page of the plugin lists them under **External hosts**. |
| GitHub | A plugin that declares it can use the GitHub identity of the instance. Its page then says **Uses the instance GitHub identity.** |
| Events of the instance | A plugin that declares it gets an event when a run closes, or when an entry of **Needs attention** opens or closes, in every project. |

These declarations tell you what the plugin is made to use. They don't restrict its code. A server plugin runs in the same process as usine, so its code can read every file and environment variable that usine can read, and connect to any host. Install a plugin only if you trust its author as much as usine. See [Trust](/reference/configuration/plugins/#trust).

### Contract version of a server plugin

The contract is the package `@usine/plugin`, which a plugin is built with. Its version is the contract version. Each plugin says which versions it works with, and usine loads it only if the version of the server is one of them.

- `usine plugin add` installs the newest version of the plugin that works with your server. If there is none, it installs nothing and says which contract version the plugin needs.
- `usine upgrade` checks your plugins first, and refuses a release that one of them doesn't work with. See [Upgrade an instance that declares plugins](/guides/upgrade-an-instance/#upgrade-an-instance-that-declares-plugins).
- If a plugin still doesn't match at a start, it shows as **Refused**. Install another version of the plugin with `usine plugin add`, or upgrade usine.

See [Compatibility](/reference/configuration/plugins/#compatibility) for the exact rules.

## Desktop plugins

A desktop plugin is a folder of JavaScript files. To create one that works and that you can change, run **New desktop plugin…** from the command palette of the app. To install one that you got from someone, put its folder in the [plugins folder](/guides/write-a-desktop-plugin/#make-the-folder-yourself).

`init.js` is your own script, and isn't a plugin. It adds the same things, and it can do more: it can run every command of the app and [get data from another service](/guides/customize-the-desktop-app/#get-data-from-another-service).

### Loading of a desktop plugin

The app reads `plugin.json` first, so the commands and the sections show before any code runs. The code starts when one of them is on screen or runs. When you save a file, the app applies the change. If the new version has an error, the version before it keeps running.

**Desktop plugins…**, in the account menu at the bottom of the sidebar, lists the plugins with their errors and logs. You can turn each one off there.

### Access of a desktop plugin

A desktop plugin can read the data of the instance that the app shows you, such as the recent runs and your projects. It can run its own commands, and the commands of the app that open or arrange something. It can't do the following:

- Change something on the instance, such as retry a run
- Read files on your computer
- Send requests to other services

### Contract version of a desktop plugin

`contract` in `plugin.json` is the version of the functions that the plugin uses. The app runs a plugin only if it has exactly that version. Otherwise, **Desktop plugins** shows a message such as `CI builds requires contract 0.8. This version of usine has 0.9.` The [manifest reference](/reference/desktop-plugins/manifest/#contract-version) has the current version.

After an update of the app changes the version, check what changed for your plugin, then set `contract` to the new version.
