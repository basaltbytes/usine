# usine-plugin-echo

An example [usine](https://github.com/basaltbytes/usine) plugin, and a template for plugin authors. It is a package outside the usine workspace that depends only on `@usine/plugin` and `effect`, as a plugin of any author does.

The plugin contributes:

- A `run.closed` listener that counts closed runs across all projects. The `closed-runs` cursor stores the count and sequence together so a repeated delivery counts once.
- The stream `echo.ping`. Each ping is one event, with `item.ping` = `{ id, greeting, message, origin, at }` in a loop's `if` and prompt. `origin` is `webhook` or `operation`.
- The setting `greeting`, `hello` by default, which every ping carries.
- The secret `webhook_secret`, which signs each delivery to its webhook.
- A webhook at `POST /webhooks/echo`. A delivery's body is empty or a JSON object with an optional `message`, signed with HMAC-SHA256 of the raw body as `sha256=<hex>` in the `x-echo-signature` header. Each delivery that usine verifies makes the source observe one ping.
- The operation `echo.ping_now` ("Ping now"), which needs the `operate` right on the instance and makes the source observe one ping.
- A preflight that ends `Failed` while the variable that `webhook_secret` names isn't set, since no delivery can be verified. The plugin stays stopped until the preflight passes.

The source observes each ping once for each repository that a loop on `echo.ping` selects. It uses `sourceItemKey` from `@usine/plugin/source` to identify the ping. Its `describe` handler returns the label “Echo ping” without a link.

## Build

Copy this folder out of the repository, then run these commands in the copy:

```sh
npm install --save-dev @usine/plugin@next
npm run build
```

The first command installs every dependency, and `@usine/plugin` from the pre-release channel. Use it instead of `npm install`: `package.json` has the version of the usine repository, `0.0.0`, which isn't on npm.

`npm run build` compiles `src/` to `dist/`, whose `plugin.js` exports the plugin as its default export. `npm pack` builds the package first.

## Install in an instance

Run these steps in the instance folder, the folder that holds `usine.yaml` and `.env`.

1. Install the plugin. This example isn't on npm, so install your copy from a Git repository. Add `"prepare": "npm run build"` to the `scripts` in `package.json`, so that the plugin is built during the install. Put `node_modules` and `dist` in `.gitignore`, commit the copy, and give the absolute path of its folder:

   ```sh
   usine plugin add "git+file://$HOME/usine-plugin-echo"
   ```

   For a published plugin, give its npm package, or its GitHub repository, such as `github:acme/usine-plugin-foo`. Instead of a `prepare` script, a repository can have the built files in Git.

1. Fill in the entry that opens in your editor, then save it. `secrets` maps each secret of the plugin to the variable that holds its value, and every other key is one of the plugin's settings:

   ```yaml
   package: usine-plugin-echo
   secrets: { webhook_secret: ECHO_WEBHOOK_SECRET }
   greeting: hello
   ```

1. Set the variable in the instance's `.env` or in the environment of `usine up`. Configuration holds the variable's name, never its value:

   ```sh
   ECHO_WEBHOOK_SECRET=<a long random string>
   ```

1. Restart usine with `usine restart`. A new plugin loads at startup.

1. Add a loop on `echo.ping`. A loop on this stream needs `if:`:

   ```markdown
   ---
   trigger:
     on: echo.ping
     if: item.ping.origin == "webhook"
   agent: developer
   ---

   Answer the ping {{ item.ping.id }}: {{ item.ping.greeting }}. {{ item.ping.message }}
   ```

To send a ping, sign the body with the secret:

```sh
body='{"message":"hi"}'
signature=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$ECHO_WEBHOOK_SECRET" -hex | sed 's/.* //')
curl -X POST http://127.0.0.1:7331/webhooks/echo \
  -H "content-type: application/json" \
  -H "x-echo-signature: sha256=$signature" \
  --data "$body"
```

usine answers 204 when the source took the delivery, 401 for a missing or invalid signature, and 503 when the secret isn't set or the plugin isn't running.

## Trust

A plugin runs in the usine server process, with the server's authority: it can read every environment variable, the instance's GitHub App credentials and runtime database, and reach any host. What the manifest declares, such as its secrets and egress hosts, is wiring and audit, not containment. Install a plugin only when you trust its author as much as you trust usine itself.

## Write your own plugin

[Write a server plugin](https://docs.usine.dev/guides/write-a-plugin/) builds a smaller plugin step by step. To start from this one, copy this folder and change it:

1. Rename the package, and the plugin in `definePlugin`. The plugin's name prefixes every stream, message code, and operation it contributes.
1. Keep `@usine/plugin` and `effect` as peer dependencies, so that the plugin uses the server's copies. usine refuses a plugin that would load a second copy of either. Keep both in `devDependencies` too, because usine installs no peer dependencies when it builds a plugin from Git.
1. Set the peer range on `@usine/plugin` to the contract level that you build against. During 0.x, a level is a minor version, and `^0.4.0` accepts 0.4.x only. `^0.0.1-next.0` accepts the pre-releases of 0.0.1, and 0.0.1. This example also accepts `^0.0.0`, the version in the usine repository, which your plugin doesn't need. usine refuses, before it runs any of the plugin's code, a plugin whose range doesn't accept the version of `@usine/plugin` that the server ships.
1. Import only from `@usine/plugin` and its subpaths, and from `effect`.

The `@usine/plugin` README describes the contract: the manifest, the handlers that the plugin's layer provides, the host services it receives, and `@usine/plugin/testing`, which builds the layer against fake host services.
