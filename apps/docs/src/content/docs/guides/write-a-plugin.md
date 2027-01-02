---
title: Write a server plugin
description: Build a plugin that starts runs from the failed builds of a build server, install it in your instance, and publish it.
---

A server plugin connects an instance to a tool. In this guide, you write one that reads the failed builds of a build server and starts a run for each of them. You build it, install it from a folder on your computer, and watch a run open. At the end, you publish it to npm or GitHub.

[Server and desktop plugins](/get-started/plugins/) explains what a server plugin can do and how usine loads it. To add interface to the desktop app instead, see [Write a desktop plugin](/guides/write-a-desktop-plugin/).

## Prerequisites

- An instance on your computer, with a project that has a repository, and an agent named `developer`. To get one, follow the [quickstart](/get-started/quickstart/).
- The `usine plugin` command. Run `usine plugin list` in the instance folder. If it prints the list of all commands, [upgrade the instance](/guides/upgrade-an-instance/) with `usine upgrade --channel next`.
- Node.js 22.22 or later, npm, and Git.
- Some TypeScript. Plugins use [Effect](https://effect.website/), and you can write this one without knowing it.

In a folder that installs the server itself, such as one from `npm create usine`, run each `usine <command>` on this page as `npm run usine -- <command>` or `pnpm usine <command>`.

## Create the package

1. Create a folder with a Git repository:

   ```sh
   mkdir -p ~/usine-plugin-builds/src
   cd ~/usine-plugin-builds
   git init
   ```

2. Create `package.json`. Use your own npm scope in place of `@acme`:

   ```json title="package.json"
   {
     "name": "@acme/usine-plugin-builds",
     "version": "0.1.0",
     "type": "module",
     "files": ["dist"],
     "exports": {
       ".": {
         "types": "./dist/plugin.d.ts",
         "default": "./dist/plugin.js"
       }
     },
     "scripts": {
       "build": "tsc",
       "prepare": "npm run build"
     },
     "peerDependencies": {
       "@usine/plugin": "^0.0.1-next.0",
       "effect": "^4.1.7"
     }
   }
   ```

   `prepare` builds the plugin when someone installs it from Git. `@usine/plugin` and `effect` are peer dependencies, because a plugin runs with the server's copies of both. The range on `@usine/plugin` is the plugin's [contract version](#contract-version).

3. Create `tsconfig.json`:

   ```json title="tsconfig.json"
   {
     "include": ["src"],
     "compilerOptions": {
       "target": "ES2022",
       "module": "NodeNext",
       "strict": true,
       "skipLibCheck": true,
       "types": [],
       "rootDir": "src",
       "outDir": "dist",
       "declaration": true
     }
   }
   ```

4. Create `.gitignore`:

   ```text title=".gitignore"
   node_modules
   dist
   ```

5. Install what the build needs:

   ```sh
   npm install --save-dev @usine/plugin@next effect@4.1.7 typescript
   ```

   `4.1.7` is the version of `effect` that the server uses. To check it, run `npm view @usine/server@next dependencies.effect`.

   Keep `@usine/plugin` and `effect` in `devDependencies` too. usine doesn't install peer dependencies when it builds a plugin from Git.

## Write the plugin

1. Create `src/plugin.ts`:

   ```ts title="src/plugin.ts"
   import { definePlugin, PluginError, PluginName, StreamName } from "@usine/plugin";
   import { PluginHttp, PluginSecrets, PluginSettings, SecretId } from "@usine/plugin/host";
   import { Operations } from "@usine/plugin/operation";
   import {
     CurrentItem,
     ItemRef,
     sourceItemKey,
     Sources,
     type TriggerSource,
   } from "@usine/plugin/source";
   import {
     Environment,
     ObjectField,
     ObjectType,
     type StreamDescriptor,
     TypeReference,
     Variable,
   } from "@usine/plugin/stream";
   import { DateTime, Effect, Layer, Option, Schema } from "effect";
   import { HttpClientRequest, HttpClientResponse } from "effect/http";

   const pluginName = PluginName.make("builds");
   const streamName = StreamName.make("builds.failed");
   const token = SecretId.make("token");

   // The settings of the plugin's entry.
   const Settings = Schema.Struct({
     base_url: Schema.String.annotate({ description: "URL of the build server" }),
     poll_minutes: Schema.Int.check(Schema.isGreaterThan(0))
       .annotate({ description: "Minutes between two reads", default: 5 })
       .pipe(Schema.withDecodingDefaultKey(Effect.succeed(5))),
   });

   // A failed build: what the build server returns, and what `item` is in a loop.
   const Build = Schema.Struct({
     id: Schema.String,
     branch: Schema.String,
     url: Schema.String,
     finished_at: Schema.String,
   });

   const keyOf = (id: string) => sourceItemKey(pluginName, [id]);

   const failedBuilds: StreamDescriptor = {
     name: streamName,
     label: "failed build",
     settings: Schema.Struct({}),
     settingFields: [],
     // The fields of `item`, so that usine can check a loop's condition and prompt.
     environment: Environment.make({
       types: [
         ObjectType.make({
           name: "Build",
           fields: Object.keys(Build.fields).map((name) =>
             ObjectField.make({ name, type: TypeReference.make("string") }),
           ),
         }),
       ],
       variables: [Variable.make({ name: "item", type: TypeReference.make("Build") })],
     }),
     condition: "required",
     repository: "none",
     subject: "item",
     labels: false,
     pullRequest: false,
     backfill: false,
     loopKeys: ["ci"],
   };

   const source = Layer.effect(
     Sources,
     Effect.gen(function* () {
       const settings = yield* PluginSettings<typeof Settings.Type>();
       const secrets = yield* PluginSecrets;
       const http = yield* PluginHttp;

       const readFailedBuilds = Effect.gen(function* () {
         const secret = yield* secrets.get(token);
         if (Option.isNone(secret)) {
           return yield* PluginError.make({ message: "the variable of the token isn't set" });
         }
         const request = HttpClientRequest.get(`${settings.base_url}/builds?status=failed`).pipe(
           HttpClientRequest.bearerToken(secret.value),
         );
         return yield* http.execute(request).pipe(
           Effect.flatMap(HttpClientResponse.filterStatusOk),
           Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Array(Build))),
           Effect.timeout("4 seconds"),
           Effect.mapError((cause) =>
             PluginError.make({ message: `can't read the builds: ${cause.message}`, cause }),
           ),
         );
       });

       const triggers: TriggerSource = {
         streams: [streamName],
         run: ({ subscriptions, changed, intake }) =>
           Effect.gen(function* () {
             const { loops } = yield* subscriptions;
             const builds = loops.length === 0 ? [] : yield* readFailedBuilds;
             for (const build of builds) {
               const item = keyOf(build.id);
               yield* intake.observe({
                 stream: streamName,
                 item,
                 payload: build,
                 fingerprint: [build.id],
                 changedAt: DateTime.make(build.finished_at),
                 repository: Option.none(),
                 cycleGeneration: yield* intake.generation(item),
                 ordinal: 0,
                 settledAt: Option.none(),
                 revision: Option.none(),
                 loops: Option.none(),
                 revokeScope: "all",
               });
             }
             // Wait for the next read, or until the configuration changes.
             yield* Effect.timeoutOption(changed, `${settings.poll_minutes} minutes`);
           }).pipe(Effect.forever),
         // Before usine opens a run, it asks whether the build is still in the list.
         current: Option.some(({ item }) =>
           readFailedBuilds.pipe(
             Effect.map((builds) => {
               const build = builds.find(({ id }) => keyOf(id) === item);
               return build === undefined
                 ? CurrentItem.Gone()
                 : CurrentItem.Present({ payload: build });
             }),
             Effect.catch(({ message }) => Effect.succeed(CurrentItem.Unknown({ reason: message }))),
           ),
         ),
         // The name and the link of a build in the apps.
         describe: (key, stream, payload) => {
           const build = Schema.decodeUnknownOption(Build)(payload);
           return ItemRef.make({
             key,
             source: pluginName,
             stream,
             label: Option.match(build, { onNone: () => "Build", onSome: ({ id }) => `Build ${id}` }),
             url: Option.flatMap(build, ({ url }) => Option.fromNullOr(URL.parse(url))),
           });
         },
         refresh: () => Effect.void,
         labels: Option.none(),
         approval: Option.none(),
         delivered: Option.none(),
       };
       return { source: Option.some(triggers) };
     }),
   );

   export default definePlugin({
     name: pluginName,
     settings: Settings,
     secrets: [{ id: token, description: "Token that can read the builds", required: true }],
     egress: [{ setting: "base_url" }],
     uses: [],
     streams: [failedBuilds],
     messages: [],
     webhook: Option.none(),
     operations: [],
     checkSettings: Option.none(),
     layer: Layer.merge(source, Operations.none),
   });
   ```

2. Build it:

   ```sh
   npm run build
   ```

   The build writes `dist/plugin.js`. A type error shows its file and line.

### Manifest

The object that you give to `definePlugin` is the manifest. usine reads it to check the plugin's entry and your loops, and to show the plugin in the apps.

| Field | In this plugin |
| --- | --- |
| `name` | `builds`. Every stream, tool, effect, operation, and message of the plugin starts with this name and a period. |
| `settings` | `base_url` and `poll_minutes`. Their descriptions show in the editor and in the settings form. |
| `secrets` | `token`. The instance's configuration says which environment variable has the value. |
| `egress` | The host in `base_url`. `PluginHttp` refuses a request to any other host. For a host that never changes, use `HostPattern.make("builds.example.com")` from `@usine/plugin/host`. |
| `streams` | `builds.failed`, the stream that loops use in `trigger.on`. |
| `layer` | The code that runs: the source of the stream, and no operations. |

The other fields are empty here. [Other contributions](#other-contributions) says what they are for.

### Stream

| Field | Meaning |
| --- | --- |
| `environment` | The type of `item`. With it, usine refuses a loop that reads a field that a build doesn't have. |
| `condition` | `"required"`: each loop on the stream needs an `if`. |
| `repository` | `"none"`: a build doesn't say which repository it is for, so each loop sets `repository`. Use `"source"` when your tool knows the repository, and give it with each event. |
| `subject` | `"item"`: each event is about a thing with a name and a link, here a build. The apps show both on its run. Use `"none"` for events without one, such as the ticks of a schedule. |
| `backfill` | `false`: a loop skips the builds that failed before you resumed it, unless it sets `backfill: true`. |
| `loopKeys` | `["ci"]`: a loop on this stream can have a [CI policy](/reference/configuration/loops/#ci-policy). |

### Source

The source has three functions that do the work:

- `run` never ends. It reads the failed builds, gives each one to `intake.observe`, and waits. usine then checks the condition of each loop on the stream.
- `current` tells usine whether a build is still in the list, before a run opens for it. It has five seconds to answer, so the request has a limit of four.
- `describe` returns the name and the link of a build.

These fields of an observation decide what usine does with it:

| Field | Meaning |
| --- | --- |
| `payload` | What a loop reads as `item`. |
| `fingerprint` | What makes the event unique. usine opens one run per loop for each fingerprint, so the plugin can return the same build at every read. |
| `changedAt` | When the event happened. With `backfill: false`, usine skips the event if this is before the time when you resumed the loop. |

If a read fails, `run` ends with a `PluginError`. usine then shows **Plugin builds stopped** in **Needs attention** with your message, and starts the plugin again after a delay. The delay starts at one second and doubles up to five minutes.

## Install the plugin

1. Commit the plugin, and give the commit a tag:

   ```sh
   git add .
   git commit -m "Add the builds plugin"
   git tag v0.1.0
   ```

2. In the instance folder, choose an editor and install the plugin from its repository on your computer:

   ```sh
   export EDITOR=nano
   usine plugin add "git+file://$HOME/usine-plugin-builds#v0.1.0"
   ```

   usine builds the plugin and loads it once. If that works, your editor opens the plugin's entry:

   ```yaml
   # The builds plugin. Uncomment the lines to set.
   package: "@acme/usine-plugin-builds"
   # base_url: # required: URL of the build server
   # poll_minutes: # Minutes between two reads
   # secrets: # environment variable names
   #   token: BUILDS_TOKEN # required: Token that can read the builds
   ```

3. Fill in the entry, save it, and close the editor. The address is that of a small server that you start later in this guide:

   ```yaml
   package: "@acme/usine-plugin-builds"
   base_url: http://127.0.0.1:4010
   poll_minutes: 1
   secrets:
     token: BUILDS_TOKEN
   ```

4. Add the variable to `.env` in the instance folder. The small server accepts any value:

   ```text title=".env"
   BUILDS_TOKEN=example
   ```

5. Restart usine, or run `usine up` if it is stopped:

   ```sh
   usine restart
   ```

6. Check that the plugin is loaded:

   ```sh
   usine plugin list
   ```

   The row of `builds` ends with `yes`. If it ends with `not loaded`, **Needs attention** shows the reason.

The page **Instance > Plugins** shows the plugin as **Running**. In the web UI, this page needs [`web_pages: all`](/reference/configuration/settings/#web-pages).

## Start a run from a failed build

1. Create a server that stands in for your build server. Each `POST` request adds a failed build:

   ```js title="build-server.mjs"
   import { createServer } from "node:http";

   const builds = [];

   createServer((request, response) => {
     if (request.method === "POST") {
       const id = String(Date.now());
       builds.push({
         id,
         branch: "main",
         url: `http://127.0.0.1:4010/builds/${id}`,
         finished_at: new Date().toISOString(),
       });
     }
     response.setHeader("content-type", "application/json");
     response.end(JSON.stringify(builds));
   }).listen(4010, "127.0.0.1");
   ```

2. Start it in another terminal, and keep it running:

   ```sh
   node build-server.mjs
   ```

3. In the web UI, open **Loops** under your project, switch to **List**, and select **New loop**. Enter `fix-build` and select **Continue**.

4. Select **Edit as text**, and replace the text with this loop. Set `repository` to a repository of the project:

   ```markdown title="fix-build"
   ---
   trigger:
     on: builds.failed
     if: item.branch == "main"
   repository: acme/api
   approval: required
   agent: developer
   ---

   Build {{ item.id }} failed on {{ item.branch }}: {{ item.url }}
   Find the cause in this repository and open a pull request with the fix.
   ```

5. Select **Save**. On the page of the loop, select **Resume**, and confirm with **Resume**.

6. Add a failed build:

   ```sh
   curl -X POST http://127.0.0.1:4010/builds
   ```

Within a minute, **Needs attention** on **Overview** has an entry under **Approval needed**, such as `Build 1798905535243`. The prompt of its run has the ID and the address of the build. This build doesn't exist, so cancel the run.

To use your own build server, change `base_url`, the path of the request, and the fields of `Build`.

## Change the plugin

usine keeps the commit that a tag had when you installed it, so each change needs another tag:

1. Commit your change, then create the next version. npm changes `package.json` and adds the tag `v0.1.1`:

   ```sh
   npm version patch
   ```

2. In the instance folder, install that version and restart. The entry stays as it is:

   ```sh
   usine plugin add "git+file://$HOME/usine-plugin-builds#v0.1.1"
   usine restart
   ```

## Publish the plugin

| Where | What you do | What a user runs |
| --- | --- | --- |
| npm | `npm publish --access public` | `usine plugin add @acme/usine-plugin-builds` |
| GitHub | Push the commit and its tag. The plugin must be at the root of the repository. | `usine plugin add github:acme/usine-plugin-builds#v0.1.0` |

From npm, a user gets the newest version that their server accepts. A private repository works for everyone whose Git can read it.

Describe the settings, the secrets, and the streams in your README, with one loop that a reader can copy. Say what the token must be allowed to do.

## Contract version

The version of `@usine/plugin` is the version of the contract between usine and its plugins. usine reads your peer range before it runs any of your code, and loads the plugin only if the range accepts the server's version.

`^0.0.1-next.0` accepts the pre-releases of 0.0.1, and 0.0.1. When usine moves to another minor version, such as 0.1.0, build the plugin with that version and add it to the range:

```json
"@usine/plugin": "^0.0.1-next.0 || ^0.1.0"
```

Then publish a new version of the plugin. See [Compatibility](/reference/configuration/plugins/#compatibility).

## Errors

| Message | Solution |
| --- | --- |
| `npm failed: git dep preparation failed` | The plugin doesn't build from a fresh copy. Clone it into another folder and run `npm ci --legacy-peer-deps` there to see the error. Often, `@usine/plugin`, `effect`, or `typescript` is missing in `devDependencies`. |
| `The repository can't be read.` | Check the path or the name of the repository, and that the tag exists. |
| `it accepts @usine/plugin ^0.9.0, and this server serves 0.0.1` | Change the peer range. See [Contract version](#contract-version). |
| `its default export isn't a plugin` | Export what `definePlugin` returns with `export default`. |
| `The stream failed of builds doesn't start with builds.` | Start the name of the stream with the name of the plugin, as in `builds.failed`. |
| `it would load a second copy of effect` | Remove `effect` and `@usine/plugin` from `dependencies`. They belong in `peerDependencies` and `devDependencies`. |

[Install a plugin](/guides/install-a-plugin/#check-the-result) lists the problems that a user of your plugin can see.

## Other contributions

A plugin can have any of these parts, with or without a stream. Each example is a plugin in the usine repository:

| Part | Module | Example |
| --- | --- | --- |
| Tools that an agent can call | `@usine/plugin/tool` | [`sentry`](https://github.com/basaltbytes/usine/blob/main/packages/plugin-sentry/src/tools.ts) |
| Effects, which usine runs at a moment of a run | `@usine/plugin/effect` | [`webhook`](https://github.com/basaltbytes/usine/blob/main/packages/plugin-webhook/src/plugin.ts) |
| A webhook, so that the tool tells the plugin about a change | `@usine/plugin/webhook` | [`echo`](https://github.com/basaltbytes/usine/blob/main/examples/plugins/echo/src/plugin.ts) |
| Operations, which a member can run | `@usine/plugin/operation` | [`echo`](https://github.com/basaltbytes/usine/blob/main/examples/plugins/echo/src/plugin.ts) |
| A preflight, which checks the access to the tool before the plugin starts | `@usine/plugin/preflight` | [`echo`](https://github.com/basaltbytes/usine/blob/main/examples/plugins/echo/src/plugin.ts) |
| A listener for closed runs and for entries of **Needs attention** | `@usine/plugin/factory-events` | [`echo`](https://github.com/basaltbytes/usine/blob/main/examples/plugins/echo/src/plugin.ts) |
| A check of the settings before they are saved | `@usine/plugin/settings-check` | [`sentry`](https://github.com/basaltbytes/usine/blob/main/packages/plugin-sentry/src/messages.ts) |
| Values that stay after a restart, and failures with repair buttons | `@usine/plugin/host` | [`sentry`](https://github.com/basaltbytes/usine/blob/main/packages/plugin-sentry/src/source.ts) |

To test a plugin without a server, `testLayer` from `@usine/plugin/testing` runs it with settings, secrets, and HTTP answers that you choose. The [tests of `sentry`](https://github.com/basaltbytes/usine/blob/main/packages/plugin-sentry/test/source.test.ts) use it.
